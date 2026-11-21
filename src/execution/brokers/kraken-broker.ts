/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'crypto';
import { BaseBroker } from './base-broker.ts';
import { OrderRequest, ExecutionResult } from '../types.ts';
import {
  ExchangeId,
  PositionInfo,
  TickerInfo,
  OrderQueryInfo,
  ProtectiveOrderRequest,
  ProtectiveOrdersResult,
  ProtectiveOrderIds,
  ProtectiveCancellationResult,
  PositionQueryResult
} from './types.ts';
import { mapKrakenSymbol, getKrakenBaseUrl, getKrakenPublicMarketUrl, formatKrakenContracts } from './kraken-utils.ts';
import { db } from '../../db/index.ts';
import { trades, positions, orders } from '../../db/schema.ts';
import { eq, and } from 'drizzle-orm';
import { KrakenExecutionListener } from '../reconciliation/kraken-execution-listener.ts';
import { PositionProtectionManager } from '../protection/position-protection-manager.ts';

interface SimulatedPosition {
  id?: number;
  symbol: string;
  size: number;
  entryPrice: number;
  side: 'long' | 'short';
  timestamp: number;
  nominal: number;
  margin: number;
  leverage: number;
  clientOid?: string;
  stopLoss?: number;
  takeProfit?: number;
  realizedPnl?: number;
  protectionStatus?: string;
  slOrderId?: string;
  tpOrderId?: string;
}

/**
 * Adaptador de Corretaje Oficial para Kraken Futures (KrakenFuturesBroker).
 * 
 * Implementa la interfaz BaseBroker interactuando con la API REST v3 de Kraken Futures.
 * Soporta dos modos:
 * 1. MODO REAL / LIVE: Conexión firmada con HMAC-SHA512 a `https://futures.kraken.com/derivatives/api/v3`.
 * 2. MODO DEMO / PAPER TRADING: Ejecución en simulación local con feed de precios de mercado
 *    en tiempo real desde Kraken Futures y persistencia forense en PostgreSQL.
 */
export class KrakenFuturesBroker extends BaseBroker {
  public readonly exchangeId: ExchangeId = 'kraken';
  public readonly nombreBroker: string = 'Kraken Futures';

  // Memoria de simulación local cuando se opera en Paper Trading
  private simBalance: number = 0;
  private simPositions: Map<string, SimulatedPosition> = new Map();
  private simOrders: Map<string, any> = new Map();
  private lastKnownPrice: number = 0;
  private executionListener: KrakenExecutionListener = KrakenExecutionListener.getInstance();
  private hydrated: boolean = false;

  /**
   * Hidrata las posiciones abiertas desde PostgreSQL al reiniciar o instanciar el broker.
   * Evita la pérdida de posiciones activas en memoria RAM tras reinicios.
   */
  public async hydrateFromDb(): Promise<number> {
    if (this.isReal()) {
      this.hydrated = true;
      return 0;
    }

    try {
      const openPositions = await db
        .select()
        .from(positions)
        .where(and(eq(positions.exchange, 'kraken'), eq(positions.status, 'OPEN')));

      for (const p of openPositions) {
        const mapped = mapKrakenSymbol(p.symbol);
        this.simPositions.set(mapped, {
          id: p.id,
          symbol: mapped,
          size: parseFloat(p.contracts),
          entryPrice: parseFloat(p.entryPrice),
          side: p.side.toLowerCase() === 'short' ? 'short' : 'long',
          timestamp: p.openedAt.getTime(),
          nominal: parseFloat(p.nominal),
          margin: parseFloat(p.margin),
          leverage: p.leverage,
          clientOid: p.clientOid || undefined,
          stopLoss: p.stopLoss ? parseFloat(p.stopLoss) : undefined,
          takeProfit: p.takeProfit ? parseFloat(p.takeProfit) : undefined,
          realizedPnl: parseFloat(p.realizedPnl || '0'),
          protectionStatus: p.protectionStatus || 'UNPROTECTED',
          slOrderId: p.slOrderId || undefined,
          tpOrderId: p.tpOrderId || undefined
        });

        if (p.stopLoss || p.takeProfit) {
          PositionProtectionManager.getInstance().registerProtection({
            positionId: p.id,
            exchange: 'kraken',
            symbol: p.symbol,
            side: p.side.toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG',
            entryPrice: parseFloat(p.entryPrice),
            stopLoss: p.stopLoss ? parseFloat(p.stopLoss) : 0,
            takeProfit: p.takeProfit ? parseFloat(p.takeProfit) : 0,
            calculationMethod: (p.protectionMethod as any) || 'ATR_DYNAMIC',
            timestamp: p.openedAt.getTime(),
            status: (p.protectionStatus as any) || 'UNPROTECTED',
            lastValidated: p.lastProtectionValidation ? p.lastProtectionValidation.getTime() : Date.now(),
            slOrderId: p.slOrderId || undefined,
            tpOrderId: p.tpOrderId || undefined
          });
        }
      }
      this.hydrated = true;
      console.log(`[KrakenFuturesBroker] [HYDRATION] ${openPositions.length} posiciones abiertas de Kraken recuperadas de PostgreSQL.`);
      return openPositions.length;
    } catch (err: any) {
      console.warn(`[KrakenFuturesBroker] [HYDRATION] Aviso al hidratar posiciones desde DB: ${err.message || err}`);
      this.hydrated = true;
      return 0;
    }
  }

  /**
   * Valida si las credenciales de API de Kraken están presentes en el entorno.
   */
  public isConfigured(): boolean {
    return !!(process.env.KRAKEN_API_KEY && process.env.KRAKEN_API_SECRET);
  }

  /**
   * Determina si se está operando en entorno Real o Paper Trading / Demo.
   */
  public isReal(): boolean {
    return process.env.KRAKEN_MODO_REAL === 'true';
  }

  /**
   * Retorna la URL base correspondiente (Real vs Demo).
   */
  private getBaseUrl(): string {
    return getKrakenBaseUrl(this.isReal());
  }

  /**
   * Genera las cabeceras de autenticación oficiales de Kraken Futures API v3:
   * 1. Message = postData + nonce + endpointPath
   * 2. SHA256 digest del mensaje
   * 3. HMAC-SHA512 firmado con el API Secret decodificado de Base64
   */
  private getAuthHeaders(endpointPath: string, postDataStr: string = ''): Record<string, string> {
    const apiKey = process.env.KRAKEN_API_KEY;
    const apiSecret = process.env.KRAKEN_API_SECRET;

    if (!apiKey || !apiSecret) {
      throw new Error(`[KrakenFuturesBroker] Faltan credenciales KRAKEN_API_KEY o KRAKEN_API_SECRET en el entorno.`);
    }

    const nonce = Date.now().toString();

    // Normalizar la ruta del endpoint para la firma de Kraken Futures
    let signPath = endpointPath;
    if (signPath.startsWith('/derivatives')) {
      signPath = signPath.substring('/derivatives'.length);
    }
    if (!signPath.startsWith('/api/v3')) {
      signPath = `/api/v3${signPath.startsWith('/') ? '' : '/'}${signPath}`;
    }

    const message = postDataStr + nonce + signPath;

    // 1. Hash binario SHA-256
    const sha256Hash = crypto.createHash('sha256').update(message).digest();

    // 2. Decodificar la clave secreta de Base64 a binario
    const secretBuffer = Buffer.from(apiSecret, 'base64');

    // 3. Firma HMAC-SHA512 y codificación final en Base64
    const signature = crypto.createHmac('sha512', secretBuffer).update(sha256Hash).digest('base64');

    return {
      'APIKey': apiKey,
      'Authent': signature,
      'Nonce': nonce,
      'User-Agent': 'Atlas-AI-Trading/2.1',
      'Content-Type': 'application/x-www-form-urlencoded'
    };
  }

  /**
   * Realiza una solicitud HTTP autenticada a Kraken Futures API v3.
   */
  private async sendSignedRequest(
    method: 'GET' | 'POST',
    endpointPath: string,
    params: Record<string, any> = {}
  ): Promise<any> {
    const isGet = method === 'GET';
    const formParams = new URLSearchParams();

    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) {
        formParams.append(k, String(v));
      }
    }

    const postDataStr = formParams.toString();
    const headers = this.getAuthHeaders(endpointPath, postDataStr);

    let url = `${this.getBaseUrl()}${endpointPath}`;
    const fetchOptions: RequestInit = {
      method,
      headers
    };

    if (isGet) {
      if (postDataStr) {
        url += `?${postDataStr}`;
      }
    } else {
      fetchOptions.body = postDataStr;
    }

    const response = await fetch(url, fetchOptions);

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Kraken Futures HTTP Error [${response.status}]: ${errText}`);
    }

    const json = await response.json();
    if (json.result && json.result !== 'success') {
      throw new Error(`Kraken Futures API Error: ${json.error || JSON.stringify(json)}`);
    }

    return json;
  }

  /**
   * Configura o valida el apalancamiento objetivo para el contrato en Kraken Futures.
   */
  public async setLeverage(symbol: string, leverage: number, _holdSide?: 'long' | 'short'): Promise<boolean> {
    const krakenSym = mapKrakenSymbol(symbol);
    if (!this.isReal()) {
      return true;
    }

    try {
      const endpoint = '/derivatives/api/v3/setleverage';
      await this.sendSignedRequest('POST', endpoint, {
        symbol: krakenSym,
        leverage: leverage.toString()
      });
      return true;
    } catch (err: any) {
      console.warn(`[KrakenFuturesBroker] Aviso setLeverage para ${krakenSym}: ${err.message || err}`);
      return true;
    }
  }

  /**
   * Obtiene el precio más reciente de mercado de forma pública (con fallback de memoria).
   */
  public async getMarketPrice(symbol: string): Promise<number> {
    const krakenSym = mapKrakenSymbol(symbol);
    const url = `${getKrakenPublicMarketUrl()}/tickers`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);

    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const json = await res.json();
      if (json.tickers && Array.isArray(json.tickers)) {
        const found = json.tickers.find((t: any) => t.symbol?.toUpperCase() === krakenSym.toUpperCase());
        if (found) {
          const price = parseFloat(found.last || found.markPrice);
          if (!isNaN(price) && price > 0) {
            this.lastKnownPrice = price;
            return price;
          }
        }
      }
      throw new Error(`Símbolo ${krakenSym} no encontrado en la respuesta de tickers.`);
    } catch (err: any) {
      clearTimeout(timeoutId);
      if (this.lastKnownPrice > 0) {
        console.warn(`[KrakenFuturesBroker] Fallo al obtener precio en vivo para ${symbol} (${err.message}). Usando último precio conocido: $${this.lastKnownPrice}`);
        return this.lastKnownPrice;
      }
      throw new Error(`[FAIL CLOSED] No fue posible obtener el precio de mercado real para ${symbol} (${krakenSym}) en Kraken Futures: ${err.message}`);
    }
  }

  /**
   * Obtiene estadísticas de Ticker en tiempo real para un símbolo.
   */
  public async getTicker(symbol: string): Promise<TickerInfo | null> {
    try {
      const krakenSym = mapKrakenSymbol(symbol);
      const url = `${getKrakenPublicMarketUrl()}/tickers`;
      const res = await fetch(url);
      if (!res.ok) return null;

      const json = await res.json();
      if (json.tickers && Array.isArray(json.tickers)) {
        const t = json.tickers.find((item: any) => item.symbol?.toUpperCase() === krakenSym.toUpperCase());
        if (t) {
          const price = parseFloat(t.last || t.markPrice || '0');
          if (price > 0) this.lastKnownPrice = price;
          return {
            symbol,
            price,
            volume24h: parseFloat(t.vol24h || t.volume || '0'),
            high24h: parseFloat(t.high24h || t.last || '0'),
            low24h: parseFloat(t.low24h || t.last || '0'),
            timestamp: Date.now()
          };
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Ejecuta una orden en Kraken Futures (Mercado o Límite).
   */
  public async executeOrder(request: OrderRequest): Promise<ExecutionResult> {
    const isReal = this.isReal();
    const mappedSymbol = mapKrakenSymbol(request.simbolo);
    const leverageToUse = request.leverage || 10;
    const clientOrderId = request.clientOid || `kraken_${mappedSymbol.toLowerCase()}_${Date.now()}`;

    // A) MODO PAPER TRADING / SIMULACIÓN LOCAL CON PRECIOS REALES EN VIVO
    if (!isReal) {
      if (!this.hydrated) {
        await this.hydrateFromDb();
      }

      // 1. Verificación de Idempotencia estricta en memoria
      const cachedSimOrder = this.simOrders.get(clientOrderId);
      if (cachedSimOrder) {
        console.log(`[KrakenFuturesBroker] [IDEMPOTENCIA] Orden con clientOrderId ${clientOrderId} ya ejecutada.`);
        return {
          exitoso: true,
          orderId: cachedSimOrder.orderId,
          clientOrderId: cachedSimOrder.cliOrdId,
          precioEjecutado: parseFloat(cachedSimOrder.priceAvg || '0'),
          tamanoEjecutado: parseFloat(cachedSimOrder.size || '0'),
          mensajeRespuesta: `[IDEMPOTENCIA] Orden ya procesada previamente en simulación.`,
          timestamp: Date.now(),
          reintentosRealizados: 0
        };
      }

      console.log(
        `[KrakenFuturesBroker] Preparando orden en Kraken Futures (PAPER TRADING / DEMO) para ${mappedSymbol} (${request.lado}) [${leverageToUse}x]...`
      );

      const currentPrice = await this.getMarketPrice(request.simbolo);
      const rawTargetSize = request.tamano ?? (request as any).cantidad ?? 0;
      let contractCount = formatKrakenContracts(request.simbolo, rawTargetSize, currentPrice);
      if (contractCount <= 0) contractCount = 1;
      const targetQuantity = currentPrice > 0 ? Number((contractCount / currentPrice).toFixed(4)) : 0.01;

      const sideRaw = request.lado || (request as any).side || 'BUY';
      const side = String(sideRaw).toUpperCase() as 'BUY' | 'SELL';
      const posSide = side === 'BUY' ? 'long' : 'short';

      const existing = this.simPositions.get(mappedSymbol);

      if (existing) {
        // Reducción o Cierre de posición opuesta
        if ((existing.side === 'long' && side === 'SELL') || (existing.side === 'short' && side === 'BUY')) {
          const closedContracts = Math.min(existing.size, contractCount);
          const closedQuantity = currentPrice > 0 ? Number((closedContracts / currentPrice).toFixed(4)) : targetQuantity;
          const closedNominal = closedContracts;
          const closedMargin = closedNominal / leverageToUse;

          // Cálculo institucional de Gross PnL
          const grossPnl = existing.side === 'long'
            ? (currentPrice - existing.entryPrice) * closedQuantity
            : (existing.entryPrice - currentPrice) * closedQuantity;

          // Metodología de Comisiones en Futuros Kraken (PF_XBTUSD: 1 contrato = 1 USD nocional)
          // Taker fee rate: 0.05% (0.0005) por tramo ejecutado a mercado.
          // Comisión de apertura proporcional + Comisión de cierre a mercado = 0.10% total round-trip
          const takerFeeRate = 0.0005;
          const entryFeeUSD = Number((closedNominal * takerFeeRate).toFixed(4));
          const exitFeeUSD = Number((closedNominal * takerFeeRate).toFixed(4));
          const feeUSD = Number((entryFeeUSD + exitFeeUSD).toFixed(4));

          // Funding acumulado:
          // Si el exchange o request reporta tasa de funding verificable, se calcula sobre el tiempo de tenencia.
          // Si no se dispone de una fuente verificada, se declara EXPLÍCITAMENTE null (NO se confunde con cero).
          let fundingUSD: number | null = null;
          if ((request as any).fundingRate !== undefined && typeof (request as any).fundingRate === 'number') {
            const elapsedHours = Math.max(0, (Date.now() - existing.timestamp) / 3600000);
            fundingUSD = Number((closedNominal * (request as any).fundingRate * (elapsedHours / 8)).toFixed(4));
          }

          const netPnl = Number((grossPnl - feeUSD - (fundingUSD !== null ? fundingUSD : 0)).toFixed(4));
          const pnlPercentage = closedMargin > 0 ? Number(((netPnl / closedMargin) * 100).toFixed(2)) : 0;

          const initialBalance = Number(process.env.PAPER_TRADING_BALANCE || 1000);
          if (!this.simBalance || this.simBalance <= 0) this.simBalance = initialBalance;
          this.simBalance = Number((this.simBalance + netPnl).toFixed(2));

          const isFullClose = contractCount >= existing.size;
          const remainingContracts = Math.max(0, existing.size - contractCount);
          const remainingQuantity = currentPrice > 0 ? Number((remainingContracts / currentPrice).toFixed(4)) : 0;
          const remainingNominal = remainingContracts;
          const remainingMargin = remainingNominal / leverageToUse;
          const closeReason = request.closeReason || (isFullClose ? 'NORMAL_CLOSE' : 'PARTIAL_CLOSE');

          // Persistir atómicamente en PostgreSQL
          try {
            await db.transaction(async (tx) => {
              if (isFullClose) {
                if (existing.id) {
                  await tx.update(positions).set({
                    status: 'CLOSED',
                    exitPrice: currentPrice.toString(),
                    realizedPnl: (Number(existing.realizedPnl || 0) + netPnl).toString(),
                    closeReason,
                    updatedAt: new Date(),
                    closedAt: new Date()
                  }).where(eq(positions.id, existing.id));

                  await tx.update(trades).set({
                    status: 'CLOSED',
                    exitPrice: currentPrice.toString(),
                    grossPnl: grossPnl.toFixed(4),
                    fee: feeUSD.toFixed(4),
                    funding: fundingUSD !== null ? fundingUSD.toFixed(4) : null,
                    pnl: netPnl.toFixed(4),
                    netPnl: netPnl.toFixed(4),
                    pnlPercentage: pnlPercentage.toFixed(2),
                    closeReason,
                    exitTime: new Date()
                  }).where(and(eq(trades.positionId, existing.id), eq(trades.status, 'OPEN')));
                } else {
                  await tx.insert(trades).values({
                    userId: 1,
                    symbol: request.simbolo,
                    exchange: 'kraken',
                    side: existing.side === 'long' ? 'LONG' : 'SHORT',
                    positionType: 'futures',
                    leverage: leverageToUse,
                    entryPrice: existing.entryPrice.toString(),
                    exitPrice: currentPrice.toString(),
                    contracts: closedContracts.toString(),
                    quantity: closedQuantity.toString(),
                    nominal: closedNominal.toString(),
                    margin: closedMargin.toString(),
                    status: 'CLOSED',
                    grossPnl: grossPnl.toFixed(4),
                    fee: feeUSD.toFixed(4),
                    funding: fundingUSD !== null ? fundingUSD.toFixed(4) : null,
                    pnl: netPnl.toFixed(4),
                    netPnl: netPnl.toFixed(4),
                    pnlPercentage: pnlPercentage.toFixed(2),
                    closeReason,
                    clientOid: clientOrderId,
                    entryTime: new Date(existing.timestamp),
                    exitTime: new Date()
                  });
                }
              } else {
                // Cierre parcial
                if (existing.id) {
                  await tx.update(positions).set({
                    contracts: remainingContracts.toString(),
                    quantity: remainingQuantity.toString(),
                    nominal: remainingNominal.toString(),
                    margin: remainingMargin.toString(),
                    realizedPnl: (Number(existing.realizedPnl || 0) + netPnl).toString(),
                    updatedAt: new Date()
                  }).where(eq(positions.id, existing.id));
                }

                await tx.insert(trades).values({
                  userId: 1,
                  symbol: request.simbolo,
                  exchange: 'kraken',
                  side: existing.side === 'long' ? 'LONG' : 'SHORT',
                  positionType: 'futures',
                  leverage: leverageToUse,
                  entryPrice: existing.entryPrice.toString(),
                  exitPrice: currentPrice.toString(),
                  contracts: closedContracts.toString(),
                  quantity: closedQuantity.toString(),
                  nominal: closedNominal.toString(),
                  margin: closedMargin.toString(),
                  status: 'CLOSED',
                  grossPnl: grossPnl.toFixed(4),
                  fee: feeUSD.toFixed(4),
                  funding: fundingUSD !== null ? fundingUSD.toFixed(4) : null,
                  pnl: netPnl.toFixed(4),
                  netPnl: netPnl.toFixed(4),
                  pnlPercentage: pnlPercentage.toFixed(2),
                  closeReason: 'PARTIAL_CLOSE',
                  clientOid: clientOrderId,
                  positionId: existing.id,
                  entryTime: new Date(existing.timestamp),
                  exitTime: new Date()
                });
              }
            });
          } catch (err: any) {
            console.error(`[KrakenFuturesBroker] Error al persistir cierre en DB: ${err.message || err}`);
            if (process.env.STRICT_DB_PERSISTENCE === 'true') {
              throw err;
            }
          }

          // Actualizar memoria RAM y emitir eventos
          if (isFullClose) {
            this.simPositions.delete(mappedSymbol);
            await this.cancelProtectiveOrders(request.simbolo, {
              slOrderId: existing.slOrderId,
              tpOrderId: existing.tpOrderId
            });
            await PositionProtectionManager.getInstance().onPositionClosed(request.simbolo, this);
            this.executionListener.emitExecutionEvent({
              eventType: 'POSITION_CLOSED',
              exchange: 'kraken',
              symbol: request.simbolo,
              side: existing.side === 'long' ? 'LONG' : 'SHORT',
              clientOid: clientOrderId,
              fillPrice: currentPrice,
              contracts: closedContracts,
              quantity: closedQuantity,
              nominal: closedNominal,
              margin: closedMargin,
              grossPnl,
              fee: feeUSD,
              funding: fundingUSD !== null ? fundingUSD : undefined,
              netPnl,
              closeReason,
              timestamp: Date.now()
            });
          } else {
            existing.size = remainingContracts;
            existing.nominal = remainingNominal;
            existing.margin = remainingMargin;
            existing.realizedPnl = Number(existing.realizedPnl || 0) + netPnl;

            // En cierre parcial, actualizar tamaño de las órdenes protectoras simuladas al tamaño remanente
            if (existing.slOrderId && this.simOrders.has(existing.slOrderId)) {
              const slOrd = this.simOrders.get(existing.slOrderId)!;
              slOrd.size = remainingContracts.toString();
            }
            if (existing.tpOrderId && this.simOrders.has(existing.tpOrderId)) {
              const tpOrd = this.simOrders.get(existing.tpOrderId)!;
              tpOrd.size = remainingContracts.toString();
            }

            this.executionListener.emitExecutionEvent({
              eventType: 'POSITION_UPDATED',
              exchange: 'kraken',
              symbol: request.simbolo,
              side: existing.side === 'long' ? 'LONG' : 'SHORT',
              clientOid: clientOrderId,
              fillPrice: currentPrice,
              contracts: remainingContracts,
              quantity: remainingQuantity,
              nominal: remainingNominal,
              margin: remainingMargin,
              grossPnl,
              fee: feeUSD,
              funding: fundingUSD !== null ? fundingUSD : undefined,
              netPnl,
              closeReason: 'PARTIAL_CLOSE',
              timestamp: Date.now()
            });
          }
        } else {
          // Aumento o stacking de posición existente
          const newContracts = existing.size + contractCount;
          const newQuantity = currentPrice > 0 ? Number((newContracts / currentPrice).toFixed(4)) : targetQuantity;
          const newNominal = newContracts;
          const newMargin = newNominal / leverageToUse;
          const newAvgPrice = ((existing.entryPrice * existing.size) + (currentPrice * contractCount)) / newContracts;

          existing.size = newContracts;
          existing.entryPrice = newAvgPrice;
          existing.nominal = newNominal;
          existing.margin = newMargin;

          if (existing.id) {
            try {
              await db.update(positions).set({
                contracts: newContracts.toString(),
                quantity: newQuantity.toString(),
                nominal: newNominal.toString(),
                margin: newMargin.toString(),
                entryPrice: newAvgPrice.toString(),
                updatedAt: new Date()
              }).where(eq(positions.id, existing.id));
            } catch (err: any) {
              console.warn(`[KrakenFuturesBroker] Aviso al actualizar tamaño de posición en DB: ${err.message || err}`);
            }
          }
        }
      } else {
        // Apertura de NUEVA posición
        const nominal = contractCount;
        const margin = nominal / leverageToUse;
        let insertedPosId: number | undefined;

        const slOrderId = request.stopLoss ? `sl_sim_${clientOrderId}` : undefined;
        const tpOrderId = request.takeProfit ? `tp_sim_${clientOrderId}` : undefined;
        const protStatus = (slOrderId && tpOrderId) ? 'PROTECTED' : (slOrderId || tpOrderId) ? 'PARTIALLY_PROTECTED' : 'UNPROTECTED';

        try {
          await db.transaction(async (tx) => {
            const [insertedPos] = await tx.insert(positions).values({
              userId: 1,
              symbol: request.simbolo,
              exchange: 'kraken',
              side: posSide === 'long' ? 'LONG' : 'SHORT',
              status: 'OPEN',
              contracts: contractCount.toString(),
              quantity: targetQuantity.toString(),
              nominal: nominal.toString(),
              margin: margin.toString(),
              leverage: leverageToUse,
              entryPrice: currentPrice.toString(),
              stopLoss: request.stopLoss ? request.stopLoss.toString() : null,
              takeProfit: request.takeProfit ? request.takeProfit.toString() : null,
              protectionStatus: protStatus,
              protectionMethod: 'ATR_DYNAMIC',
              slOrderId,
              tpOrderId,
              lastProtectionValidation: new Date(),
              unrealizedPnl: '0',
              realizedPnl: '0',
              clientOid: clientOrderId,
              openedAt: new Date()
            }).returning();

            insertedPosId = insertedPos.id;

            await tx.insert(trades).values({
              userId: 1,
              symbol: request.simbolo,
              exchange: 'kraken',
              side: posSide === 'long' ? 'LONG' : 'SHORT',
              positionType: 'futures',
              leverage: leverageToUse,
              entryPrice: currentPrice.toString(),
              contracts: contractCount.toString(),
              quantity: targetQuantity.toString(),
              nominal: nominal.toString(),
              margin: margin.toString(),
              stopLoss: request.stopLoss ? request.stopLoss.toString() : null,
              takeProfit: request.takeProfit ? request.takeProfit.toString() : null,
              status: 'OPEN',
              clientOid: clientOrderId,
              positionId: insertedPosId,
              entryTime: new Date()
            });
          });
        } catch (err: any) {
          console.error(`[KrakenFuturesBroker] Error al persistir apertura en DB: ${err.message || err}`);
          if (process.env.STRICT_DB_PERSISTENCE === 'true') {
            throw err;
          }
        }

        // Registrar protección en PositionProtectionManager
        if (insertedPosId) {
          try {
            await PositionProtectionManager.getInstance().registerProtection({
              positionId: insertedPosId,
              exchange: 'kraken',
              symbol: request.simbolo,
              side: posSide === 'long' ? 'LONG' : 'SHORT',
              entryPrice: currentPrice,
              stopLoss: request.stopLoss || 0,
              takeProfit: request.takeProfit || 0,
              calculationMethod: 'ATR_DYNAMIC',
              timestamp: Date.now(),
              status: protStatus as any,
              lastValidated: Date.now(),
              slOrderId,
              tpOrderId
            });
          } catch {}
        }

        // Registrar órdenes protectoras simuladas
        if (slOrderId) {
          this.simOrders.set(slOrderId, {
            orderId: slOrderId,
            cliOrdId: slOrderId,
            symbol: mappedSymbol,
            status: 'open',
            price: request.stopLoss?.toString(),
            size: contractCount.toString()
          });
        }
        if (tpOrderId) {
          this.simOrders.set(tpOrderId, {
            orderId: tpOrderId,
            cliOrdId: tpOrderId,
            symbol: mappedSymbol,
            status: 'open',
            price: request.takeProfit?.toString(),
            size: contractCount.toString()
          });
        }

        this.simPositions.set(mappedSymbol, {
          id: insertedPosId,
          symbol: mappedSymbol,
          size: contractCount,
          entryPrice: currentPrice,
          side: posSide,
          timestamp: Date.now(),
          nominal,
          margin,
          leverage: leverageToUse,
          clientOid: clientOrderId,
          stopLoss: request.stopLoss,
          takeProfit: request.takeProfit,
          protectionStatus: protStatus,
          slOrderId,
          tpOrderId,
          realizedPnl: 0
        });

        this.executionListener.emitExecutionEvent({
          eventType: 'POSITION_OPENED',
          exchange: 'kraken',
          symbol: request.simbolo,
          side: posSide === 'long' ? 'LONG' : 'SHORT',
          clientOid: clientOrderId,
          fillPrice: currentPrice,
          contracts: contractCount,
          quantity: targetQuantity,
          nominal,
          margin,
          leverage: leverageToUse,
          stopLoss: request.stopLoss,
          takeProfit: request.takeProfit,
          timestamp: Date.now()
        });
      }

      const orderId = `sim_kraken_${Date.now()}`;
      const comisionUSD = Number((contractCount * 0.0005).toFixed(4));

      this.simOrders.set(clientOrderId, {
        orderId,
        cliOrdId: clientOrderId,
        symbol: mappedSymbol,
        status: 'filled',
        priceAvg: currentPrice.toString(),
        size: contractCount.toString()
      });

      console.log(`[KrakenFuturesBroker] [PAPER TRADING] Orden simulada de Kraken Futures ejecutada a $${currentPrice.toLocaleString()} USD. Contratos: ${contractCount}.`);

      return {
        exitoso: true,
        orderId,
        clientOrderId,
        precioEjecutado: currentPrice,
        tamanoEjecutado: contractCount,
        comisionUSD,
        mensajeRespuesta: `[PAPER TRADING KRAKEN] Orden simulada ejecutada a $${currentPrice.toLocaleString()} USD (${contractCount} contratos).`,
        timestamp: Date.now(),
        reintentosRealizados: 0
      };
    }

    // B) MODO REAL / LIVE (Conexión firmada con credenciales institucionales)
    console.log(
      `[KrakenFuturesBroker] Preparando orden en Kraken Futures REAL para ${mappedSymbol} (${request.lado}) [${leverageToUse}x]...`
    );

    const transaccion = async (): Promise<ExecutionResult> => {
      const currentPrice = await this.getMarketPrice(request.simbolo);
      const contractCount = formatKrakenContracts(request.simbolo, request.tamano, currentPrice);

      const endpoint = '/sendorder';
      const payload: Record<string, any> = {
        orderType: request.tipo.toLowerCase() === 'market' ? 'mkt' : 'lmt',
        symbol: mappedSymbol,
        side: request.lado.toLowerCase(),
        size: contractCount,
        cliOrdId: clientOrderId.substring(0, 100)
      };

      if (request.tipo.toLowerCase() === 'limit' && request.precioLimite) {
        payload.limitPrice = request.precioLimite;
      }

      console.log(`[KrakenFuturesBroker] [POST ${endpoint}] Despachando a API Kraken:`, JSON.stringify(payload));
      const res = await this.sendSignedRequest('POST', endpoint, payload);

      const sendStatus = res.sendStatus || {};
      const orderId = sendStatus.order_id || `kraken_ord_${clientOrderId}`;
      const priceExecuted = parseFloat(sendStatus.price || currentPrice.toString());
      const sizeExecuted = parseFloat(sendStatus.size || contractCount.toString());
      // Utilizar la comisión reportada por Kraken si está disponible; si no, calcular sobre el nocional real (1 contrato = 1 USD en PF_)
      const reportedFee = sendStatus.fee !== undefined ? parseFloat(sendStatus.fee) : undefined;
      const comisionUSD = (reportedFee !== undefined && !isNaN(reportedFee))
        ? reportedFee
        : Number((sizeExecuted * 0.0005).toFixed(4));

      return {
        exitoso: true,
        orderId,
        clientOrderId,
        precioEjecutado: priceExecuted,
        tamanoEjecutado: sizeExecuted,
        comisionUSD,
        mensajeRespuesta: `Orden en Kraken Futures (REAL) colocada exitosamente. ID: ${orderId}, Símbolo: ${mappedSymbol}, Tamaño: ${sizeExecuted} contratos.`,
        timestamp: Date.now(),
        reintentosRealizados: 0
      };
    };

    const resultado = await this.runWithExponentialBackoff(transaccion);

    if (resultado.exito && resultado.resultado) {
      // Configurar órdenes protectoras nativas independientes (reduceOnly)
      if (request.stopLoss || request.takeProfit) {
        try {
          const protResult = await this.setupProtectiveOrders({
            symbol: request.simbolo,
            side: request.lado,
            contracts: resultado.resultado.tamanoEjecutado || 1,
            stopLoss: request.stopLoss || 0,
            takeProfit: request.takeProfit || 0,
            clientOid: clientOrderId
          });

          await PositionProtectionManager.getInstance().registerProtection({
            positionId: resultado.resultado.orderId || clientOrderId,
            exchange: 'kraken',
            symbol: request.simbolo,
            side: request.lado === 'BUY' ? 'LONG' : 'SHORT',
            entryPrice: resultado.resultado.precioEjecutado || 0,
            stopLoss: request.stopLoss || 0,
            takeProfit: request.takeProfit || 0,
            calculationMethod: 'ATR_DYNAMIC',
            timestamp: Date.now(),
            status: protResult.status as any,
            lastValidated: Date.now(),
            slOrderId: protResult.slOrderId,
            tpOrderId: protResult.tpOrderId
          });
        } catch (protErr: any) {
          console.error(`[KrakenFuturesBroker] Error al configurar órdenes protectoras en Kraken: ${protErr.message || protErr}`);
        }
      }

      return {
        ...resultado.resultado,
        reintentosRealizados: resultado.intentos - 1
      };
    } else {
      const errorMsg = resultado.error?.message || 'Error de API o red de Kraken Futures';
      console.error(`[KrakenFuturesBroker] Falla crítica tras reintentos: ${errorMsg}`);
      return {
        exitoso: false,
        mensajeRespuesta: `No se pudo ejecutar la orden en Kraken Futures: ${errorMsg}`,
        timestamp: Date.now(),
        error: errorMsg,
        reintentosRealizados: resultado.intentos - 1
      };
    }
  }

  /**
   * Consulta el balance disponible en el monedero de futuros de Kraken.
   */
  public async getBalance(asset: string = 'USDT'): Promise<number> {
    if (!this.isReal()) {
      const initialBalance = Number(process.env.PAPER_TRADING_BALANCE || 1000);
      const balance = this.simBalance > 0 ? this.simBalance : initialBalance;
      console.log(`[KrakenFuturesBroker] Paper Trading: Saldo de simulación Kraken Futures: $${balance.toFixed(2)} USD`);
      return balance;
    }

    try {
      console.log(`[KrakenFuturesBroker] [GET /accounts] Solicitando balance de margen en Kraken Futures...`);
      const res = await this.sendSignedRequest('GET', '/accounts');

      if (res.accounts) {
        const flex = res.accounts.flex;
        if (flex && flex.availableMargin !== undefined) {
          const avail = parseFloat(flex.availableMargin);
          if (!isNaN(avail)) {
            console.log(`[KrakenFuturesBroker] Balance disponible Flex Margin: $${avail.toFixed(2)} USD`);
            return avail;
          }
        }

        const cash = res.accounts.cash;
        if (cash && cash.balances) {
          const targetKey = asset.toLowerCase();
          const targetBal = parseFloat(cash.balances[targetKey] || cash.balances['usd'] || '0');
          if (!isNaN(targetBal)) {
            return targetBal;
          }
        }
      }
      return 0;
    } catch (err: any) {
      console.warn(`[KrakenFuturesBroker] Aviso al consultar balance: ${err.message}. Retornando 0 como salvaguarda.`);
      return 0;
    }
  }

  /**
   * Consulta fehacientemente las posiciones abiertas en Kraken Futures, distinguiendo
   * claramente entre un error de conexión/API y una cuenta verificada sin posiciones.
   */
  public async getVerifiedPosition(symbol: string): Promise<PositionQueryResult> {
    const mappedSymbol = mapKrakenSymbol(symbol);

    if (!this.isReal()) {
      if (!this.hydrated) {
        await this.hydrateFromDb();
      }
      const simPos = this.simPositions.get(mappedSymbol);
      if (simPos && simPos.size > 0) {
        let currentPrice = simPos.entryPrice;
        try {
          currentPrice = await this.getMarketPrice(symbol);
        } catch {
          currentPrice = simPos.entryPrice;
        }

        const coinQty = currentPrice > 0 ? Number((simPos.size / currentPrice).toFixed(4)) : 0.01;
        const pnl = simPos.side === 'long'
          ? (currentPrice - simPos.entryPrice) * coinQty
          : (simPos.entryPrice - currentPrice) * coinQty;

        const protection = PositionProtectionManager.getInstance().getProtection(symbol);

        return {
          verified: true,
          position: {
            size: simPos.size,
            entryPrice: simPos.entryPrice,
            unrealizedPnl: Number(pnl.toFixed(2)),
            holdSide: simPos.side,
            rawSymbol: mappedSymbol,
            stopLoss: simPos.stopLoss || protection?.stopLoss,
            takeProfit: simPos.takeProfit || protection?.takeProfit,
            protectionStatus: (simPos.protectionStatus || protection?.status || (simPos.stopLoss && simPos.takeProfit ? 'PROTECTED' : 'UNPROTECTED')) as any,
            protectionMethod: (protection?.calculationMethod || 'ATR_DYNAMIC') as any,
            slOrderId: simPos.slOrderId || protection?.slOrderId,
            tpOrderId: simPos.tpOrderId || protection?.tpOrderId,
            lastValidated: protection?.lastValidated || Date.now(),
            queryVerified: true
          }
        };
      }
      return {
        verified: true,
        position: null
      };
    }

    try {
      console.log(`[KrakenFuturesBroker] [GET /openpositions] Consultando y verificando posiciones abiertas para ${mappedSymbol}...`);
      const res = await this.sendSignedRequest('GET', '/openpositions');

      if (!res || !res.openPositions || !Array.isArray(res.openPositions)) {
        return {
          verified: false,
          position: null,
          error: `Respuesta de Kraken Futures malformada o sin campo openPositions`
        };
      }

      const pos = res.openPositions.find((p: any) => p.symbol?.toUpperCase() === mappedSymbol.toUpperCase());
      if (pos) {
        const size = parseFloat(pos.size || '0');
        const entryPrice = parseFloat(pos.price || '0');
        const unrealizedPnl = parseFloat(pos.unrealizedPnl || '0');
        const holdSide = (pos.side || '').toLowerCase() === 'short' ? 'short' : 'long';
        const protection = PositionProtectionManager.getInstance().getProtection(symbol);

        return {
          verified: true,
          position: {
            size,
            entryPrice,
            unrealizedPnl,
            holdSide,
            rawSymbol: pos.symbol,
            stopLoss: protection?.stopLoss,
            takeProfit: protection?.takeProfit,
            protectionStatus: (protection?.status || 'UNPROTECTED') as any,
            protectionMethod: (protection?.calculationMethod || 'ATR_DYNAMIC') as any,
            slOrderId: protection?.slOrderId,
            tpOrderId: protection?.tpOrderId,
            lastValidated: protection?.lastValidated || Date.now(),
            queryVerified: true
          }
        };
      }

      // Consulta verificada con éxito y sin posición para este símbolo
      return {
        verified: true,
        position: null
      };
    } catch (err: any) {
      console.error(`[KrakenFuturesBroker] [FALLA CONSULTA KRAKEN] Error al consultar /openpositions: ${err.message || err}`);
      return {
        verified: false,
        position: null,
        error: err.message || String(err)
      };
    }
  }

  /**
   * Consulta posiciones activas en Kraken Futures. Lanza excepción si la consulta falla para evitar
   * asumir falsamente una posición cerrada (Fail-Closed).
   */
  public async getPosition(symbol: string): Promise<PositionInfo | null> {
    const verifiedResult = await this.getVerifiedPosition(symbol);
    if (!verifiedResult.verified) {
      throw new Error(`[KRAKEN_QUERY_FAILED] ${verifiedResult.error || 'Falla de consulta al exchange'}`);
    }
    return verifiedResult.position;
  }

  /**
   * Cierra de forma inmediata cualquier posición abierta para un símbolo en Kraken Futures.
   */
  public async closePosition(symbol: string): Promise<ExecutionResult> {
    const mappedSymbol = mapKrakenSymbol(symbol);
    const isReal = this.isReal();

    if (!isReal) {
      const pos = await this.getPosition(symbol);
      if (!pos || pos.size <= 0) {
        return {
          exitoso: true,
          orderId: 'no_pos_to_close',
          clientOrderId: 'no_pos_to_close',
          precioEjecutado: 0,
          tamanoEjecutado: 0,
          mensajeRespuesta: `Sin posición abierta que cerrar en ${mappedSymbol}.`,
          timestamp: Date.now(),
          reintentosRealizados: 0
        };
      }

      const closeSide = pos.holdSide === 'long' ? 'SELL' : 'BUY';
      console.log(`[KrakenFuturesBroker] Cerrando posición simulada de ${pos.size} contratos (${pos.holdSide}) a mercado...`);

      return this.executeOrder({
        simbolo: symbol,
        temporalidad: '15m',
        lado: closeSide,
        tipo: 'MARKET',
        tamano: pos.size,
        timestamp: Date.now()
      } as any);
    }

    try {
      const pos = await this.getPosition(symbol);
      if (!pos || pos.size === 0) {
        return {
          exitoso: true,
          mensajeRespuesta: `Sin posición abierta que cerrar en ${mappedSymbol}.`,
          timestamp: Date.now(),
          reintentosRealizados: 0
        };
      }

      const oppositeSide = pos.holdSide === 'long' ? 'sell' : 'buy';
      const endpoint = '/sendorder';
      const payload = {
        orderType: 'mkt',
        symbol: mappedSymbol,
        side: oppositeSide,
        size: Math.abs(pos.size),
        reduceOnly: true
      };

      console.log(`[KrakenFuturesBroker] Cerrando posición con orden de reducción:`, payload);
      const res = await this.sendSignedRequest('POST', endpoint, payload);

      // Cancelar exclusivamente las órdenes protectoras individuales de esta posición
      const protection = PositionProtectionManager.getInstance().getProtection(symbol);
      if (protection) {
        await this.cancelProtectiveOrders(symbol, {
          slOrderId: protection.slOrderId,
          tpOrderId: protection.tpOrderId
        });
      }
      await PositionProtectionManager.getInstance().onPositionClosed(symbol, this);

      return {
        exitoso: true,
        orderId: res.sendStatus?.order_id || `close_${Date.now()}`,
        mensajeRespuesta: `Posición en ${mappedSymbol} cerrada exitosamente en Kraken Futures.`,
        timestamp: Date.now(),
        reintentosRealizados: 0
      };
    } catch (err: any) {
      return {
        exitoso: false,
        mensajeRespuesta: `Error al cerrar posición en Kraken Futures: ${err.message}`,
        timestamp: Date.now(),
        error: err.message,
        reintentosRealizados: 0
      };
    }
  }

  /**
   * Consulta una orden por su clientOid idempotente.
   */
  public async getOrderByClientOid(symbol: string, clientOid: string): Promise<OrderQueryInfo | null> {
    if (!this.isReal()) {
      const cached = this.simOrders.get(clientOid);
      if (cached) return cached;
      try {
        const dbOrders = await db.select().from(orders).where(eq(orders.clientOid, clientOid)).limit(1);
        if (dbOrders && dbOrders.length > 0) {
          const ord = dbOrders[0];
          return {
            orderId: ord.exchangeOrderId || `sim_kraken_${ord.clientOid}`,
            clientOid: ord.clientOid,
            symbol: ord.symbol,
            state: ord.status.toLowerCase(),
            status: ord.status.toLowerCase(),
            price: ord.fillPrice ? ord.fillPrice.toString() : '0',
            priceAvg: ord.fillPrice ? ord.fillPrice.toString() : '0',
            size: ord.size ? ord.size.toString() : '0'
          };
        }
      } catch {}
      return null;
    }

    try {
      console.log(`[KrakenFuturesBroker] Consultando estado de orden por cliOrdId (${clientOid})...`);
      const res = await this.sendSignedRequest('GET', '/orders/status', { cliOrdId: clientOid });

      if (res.order) {
        return {
          orderId: res.order.orderId,
          clientOid: res.order.cliOrdId,
          symbol: res.order.symbol,
          state: res.order.status,
          status: res.order.status,
          price: res.order.price?.toString(),
          priceAvg: res.order.avgPrice?.toString() || res.order.price?.toString(),
          size: res.order.size?.toString()
        };
      }
      return null;
    } catch (err: any) {
      console.warn(`[KrakenFuturesBroker] Orden con cliOrdId (${clientOid}) no encontrada: ${err.message}`);
      return null;
    }
  }

  /**
   * Ajusta las preferencias de apalancamiento objetivo para un símbolo en Kraken Futures.
   */
  /**
   * Configura órdenes protectoras independientes para Kraken Futures.
   * En Kraken Futures (/sendorder):
   * - Stop Loss: orderType: 'stp', side: oppositeSide, size: contracts, stopPrice: stopLoss, reduceOnly: true, triggerSignal: 'mark'
   * - Take Profit: orderType: 'take_profit', side: oppositeSide, size: contracts, stopPrice: takeProfit, reduceOnly: true, triggerSignal: 'mark'
   *
   * reduceOnly: true garantiza que la orden no pueda abrir accidentalmente una posición contraria.
   */
  public async setupProtectiveOrders(request: ProtectiveOrderRequest): Promise<ProtectiveOrdersResult> {
    const isReal = this.isReal();
    const mappedSymbol = mapKrakenSymbol(request.symbol);
    const oppositeSide = (request.side.toUpperCase() === 'BUY' || request.side.toUpperCase() === 'LONG') ? 'sell' : 'buy';
    const contractCount = request.contracts;
    const baseClientOid = request.clientOid || `kraken_${Date.now()}`;

    const slClientOid = `sl_${baseClientOid}`.substring(0, 100);
    const tpClientOid = `tp_${baseClientOid}`.substring(0, 100);

    // MODO PAPER TRADING / SIMULACIÓN
    if (!isReal) {
      let slOrderId: string | undefined;
      let tpOrderId: string | undefined;

      if (request.stopLoss && request.stopLoss > 0) {
        slOrderId = `sl_sim_${baseClientOid}`;
        this.simOrders.set(slOrderId, {
          orderId: slOrderId,
          cliOrdId: slClientOid,
          symbol: mappedSymbol,
          status: 'open',
          price: request.stopLoss.toString(),
          size: contractCount.toString()
        });
      }

      if (request.takeProfit && request.takeProfit > 0) {
        tpOrderId = `tp_sim_${baseClientOid}`;
        this.simOrders.set(tpOrderId, {
          orderId: tpOrderId,
          cliOrdId: tpClientOid,
          symbol: mappedSymbol,
          status: 'open',
          price: request.takeProfit.toString(),
          size: contractCount.toString()
        });
      }

      const status = (slOrderId && tpOrderId)
        ? 'PROTECTED'
        : (slOrderId || tpOrderId)
          ? 'PARTIALLY_PROTECTED'
          : 'UNPROTECTED';

      const simPos = this.simPositions.get(mappedSymbol);
      if (simPos) {
        simPos.stopLoss = request.stopLoss;
        simPos.takeProfit = request.takeProfit;
        simPos.slOrderId = slOrderId;
        simPos.tpOrderId = tpOrderId;
        simPos.protectionStatus = status;
      }

      console.log(`[KrakenFuturesBroker] [PAPER TRADING] Órdenes protectoras configuradas: SL=${request.stopLoss} (${slOrderId}), TP=${request.takeProfit} (${tpOrderId}) -> Estado: ${status}`);

      return {
        success: true,
        status,
        slOrderId,
        tpOrderId
      };
    }

    // MODO REAL
    let slOrderId: string | undefined;
    let tpOrderId: string | undefined;
    const errors: string[] = [];

    // 1. Colocar orden Stop Loss en Kraken Futures
    if (request.stopLoss && request.stopLoss > 0) {
      try {
        const slPayload = {
          orderType: 'stp',
          symbol: mappedSymbol,
          side: oppositeSide,
          size: contractCount,
          stopPrice: request.stopLoss,
          reduceOnly: true,
          triggerSignal: 'mark',
          cliOrdId: slClientOid
        };
        console.log(`[KrakenFuturesBroker] [REAL] Enviando Stop Loss reduce-only a Kraken Futures:`, JSON.stringify(slPayload));
        const res = await this.sendSignedRequest('POST', '/sendorder', slPayload);
        if (res.sendStatus && res.sendStatus.status !== 'placed') {
          errors.push(`Stop Loss rechazado por Kraken: ${res.sendStatus.status}`);
        } else {
          slOrderId = res.sendStatus?.order_id || slClientOid;
        }
      } catch (err: any) {
        errors.push(`Fallo al enviar Stop Loss: ${err.message || err}`);
      }
    }

    // 2. Colocar orden Take Profit en Kraken Futures
    if (request.takeProfit && request.takeProfit > 0) {
      try {
        const tpPayload = {
          orderType: 'take_profit',
          symbol: mappedSymbol,
          side: oppositeSide,
          size: contractCount,
          stopPrice: request.takeProfit,
          reduceOnly: true,
          triggerSignal: 'mark',
          cliOrdId: tpClientOid
        };
        console.log(`[KrakenFuturesBroker] [REAL] Enviando Take Profit reduce-only a Kraken Futures:`, JSON.stringify(tpPayload));
        const res = await this.sendSignedRequest('POST', '/sendorder', tpPayload);
        if (res.sendStatus && res.sendStatus.status !== 'placed') {
          errors.push(`Take Profit rechazado por Kraken: ${res.sendStatus.status}`);
        } else {
          tpOrderId = res.sendStatus?.order_id || tpClientOid;
        }
      } catch (err: any) {
        errors.push(`Fallo al enviar Take Profit: ${err.message || err}`);
      }
    }

    let status: 'PROTECTED' | 'PARTIALLY_PROTECTED' | 'UNPROTECTED' | 'UNKNOWN' = 'UNPROTECTED';
    if (slOrderId && tpOrderId) {
      status = 'PROTECTED';
    } else if (slOrderId || tpOrderId) {
      status = 'PARTIALLY_PROTECTED';
    } else {
      status = errors.length > 0 ? 'UNKNOWN' : 'UNPROTECTED';
    }

    return {
      success: status === 'PROTECTED',
      status,
      slOrderId,
      tpOrderId,
      error: errors.length > 0 ? errors.join('; ') : undefined
    };
  }

  /**
   * Cancela una orden individual en Kraken Futures mediante su order_id o cliOrdId.
   * Evita tocar órdenes manuales u órdenes de otras estrategias.
   */
  public async cancelIndividualOrder(symbol: string, orderIdOrClientOid: string): Promise<boolean> {
    const isReal = this.isReal();

    if (!isReal) {
      let found = false;
      if (this.simOrders.has(orderIdOrClientOid)) {
        this.simOrders.delete(orderIdOrClientOid);
        found = true;
      }
      for (const [key, ord] of this.simOrders.entries()) {
        if (ord.orderId === orderIdOrClientOid || ord.cliOrdId === orderIdOrClientOid) {
          this.simOrders.delete(key);
          found = true;
        }
      }
      console.log(`[KrakenFuturesBroker] [PAPER TRADING] Orden individual ${orderIdOrClientOid} cancelada (${found ? 'encontrada y eliminada' : 'no estaba en memoria'}).`);
      return true;
    }

    try {
      console.log(`[KrakenFuturesBroker] [REAL] Cancelando orden individual ${orderIdOrClientOid} en Kraken Futures...`);
      const payload: Record<string, string> = (orderIdOrClientOid.startsWith('sl_') || orderIdOrClientOid.startsWith('tp_') || orderIdOrClientOid.startsWith('kraken_'))
        ? { cliOrdId: orderIdOrClientOid }
        : { order_id: orderIdOrClientOid };

      const res = await this.sendSignedRequest('POST', '/cancelorder', payload);
      if (res.result === 'success' || res.status === 'cancelled' || res.sendStatus?.status === 'cancelled') {
        console.log(`[KrakenFuturesBroker] Orden individual ${orderIdOrClientOid} cancelada exitosamente en Kraken.`);
        return true;
      }
      if (res.sendStatus?.error?.includes('notFound') || res.sendStatus?.error?.includes('alreadyCancelled')) {
        console.log(`[KrakenFuturesBroker] Orden individual ${orderIdOrClientOid} ya no estaba activa en Kraken.`);
        return true;
      }
      console.warn(`[KrakenFuturesBroker] Aviso al cancelar orden individual ${orderIdOrClientOid}:`, res);
      return false;
    } catch (err: any) {
      if (err.message?.includes('notFound') || err.message?.includes('alreadyCancelled') || err.message?.includes('order_not_found')) {
        return true;
      }
      console.error(`[KrakenFuturesBroker] Error al cancelar orden individual ${orderIdOrClientOid}: ${err.message || err}`);
      return false;
    }
  }

  /**
   * Cancela exclusivamente las órdenes protectoras (slOrderId y tpOrderId) de la posición dada.
   * Jamás utiliza /cancelallorders para no perjudicar órdenes manuales o de otros bots.
   */
  public async cancelProtectiveOrders(symbol: string, orderIds?: ProtectiveOrderIds): Promise<ProtectiveCancellationResult> {
    const errors: string[] = [];
    let slCancelled: boolean | undefined = undefined;
    let tpCancelled: boolean | undefined = undefined;

    let targetSl = orderIds?.slOrderId;
    let targetTp = orderIds?.tpOrderId;

    if (!targetSl && !targetTp) {
      const protection = PositionProtectionManager.getInstance().getProtection(symbol);
      targetSl = protection?.slOrderId;
      targetTp = protection?.tpOrderId;
    }

    if (targetSl) {
      const ok = await this.cancelIndividualOrder(symbol, targetSl);
      slCancelled = ok;
      if (!ok) errors.push(`No se pudo cancelar Stop Loss individual (${targetSl})`);
    }

    if (targetTp) {
      const ok = await this.cancelIndividualOrder(symbol, targetTp);
      tpCancelled = ok;
      if (!ok) errors.push(`No se pudo cancelar Take Profit individual (${targetTp})`);
    }

    const success = errors.length === 0;
    return {
      slCancelled,
      tpCancelled,
      success,
      errors: errors.length > 0 ? errors : undefined
    };
  }
}

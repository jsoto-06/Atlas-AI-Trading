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
  PositionQueryResult,
  BrokerAccountState
} from './types.ts';
import {
  mapKrakenSymbol,
  getKrakenBaseUrl,
  getKrakenPublicMarketUrl,
  formatKrakenContracts,
  formatKrakenRealOrderSize,
  formatKrakenRealPrice
} from './kraken-utils.ts';
import { db } from '../../db/index.ts';
import { trades, positions, orders } from '../../db/schema.ts';
import { eq, and } from 'drizzle-orm';
import { KrakenExecutionListener } from '../reconciliation/kraken-execution-listener.ts';
import { PositionProtectionManager } from '../protection/position-protection-manager.ts';
import { CooldownManager } from '../cooldown-manager.ts';
import { PaperAccountLedger } from '../paper-account-ledger.ts';
import { ExperimentCohortManager } from '../../core/experiment-cohort-manager.ts';
import {
  PositionFillSummary,
  aggregateFills,
  inferExitReason,
  computeCloseAccounting,
} from '../close-accounting.ts';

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
  cohortId?: string;
  entryIsMaker?: boolean;
  entryFeeRate?: number;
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

  // Tarifas oficiales de Kraken Futures (Maker 0.02% / Taker 0.05%) y offset Stop-Limit
  public static readonly MAKER_FEE_RATE = 0.0002;
  public static readonly TAKER_FEE_RATE = 0.0005;
  public static readonly SL_STOP_LIMIT_OFFSET_PCT = 0.0008;

  /**
   * Probabilidad conservadora de fill para órdenes maker en simulación/backtest P2:
   * 0% si cruzaría el spread, 50% en alta volatilidad (>3.5%), 80% en régimen normal.
   */
  public static simulateMakerFillProbability(volatilityPct: number, wouldCross: boolean): number {
    if (wouldCross) return 0;
    if (volatilityPct > 0.035) return 0.5;
    return 0.8;
  }

  // Memoria de simulación local cuando se opera en Paper Trading
  private simBalance: number = 0;
  private simPositions: Map<string, SimulatedPosition> = new Map();
  private simOrders: Map<string, any> = new Map();
  private lastKnownPrice: number = 0;
  private executionListener: KrakenExecutionListener = KrakenExecutionListener.getInstance();
  private hydrated: boolean = false;
  private leverageApplied: Map<string, number> = new Map(); // símbolo Kraken -> maxLeverage verificado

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
          tpOrderId: p.tpOrderId || undefined,
          cohortId: p.cohortId || undefined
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
      const accountState = await PaperAccountLedger.getOrReconstructBalance('kraken', 'demo', 'USDT');
      if (accountState.source !== 'default_unpersisted') {
        this.simBalance = accountState.availableBalanceUsd;
      }

      this.hydrated = true;
      console.log(
        `[KrakenFuturesBroker] [HYDRATION] ${openPositions.length} posiciones abiertas de Kraken recuperadas de PostgreSQL. Balance reconstruido: $${(this.simBalance > 0 ? this.simBalance : accountState.availableBalanceUsd).toFixed(4)} USD (${accountState.source}).`
      );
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
    method: 'GET' | 'POST' | 'PUT',
    endpointPath: string,
    params: Record<string, any> = {}
  ): Promise<any> {
    // GET y PUT de Kraken Futures llevan los parámetros en la query string (que también se firma).
    const isGet = method !== 'POST';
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
  /**
   * Fija el apalancamiento máximo del contrato en Kraken Futures (PUT /leveragepreferences).
   * En Kraken, fijar maxLeverage pone el contrato en margen aislado con ese tope; sin preferencia,
   * opera en margen cruzado contra todo el saldo. Primero se lee la preferencia actual y sólo se
   * cambia si difiere. Devuelve false si no se pudo fijar o verificar (el llamador debe bloquear la entrada).
   */
  public async setLeverage(symbol: string, leverage: number, _holdSide?: 'long' | 'short'): Promise<boolean> {
    const krakenSym = mapKrakenSymbol(symbol);
    if (!this.isReal()) {
      return true;
    }
    const target = Math.max(1, Math.round(leverage));
    if (this.leverageApplied.get(krakenSym) === target) {
      return true;
    }

    const readCurrent = async (): Promise<number | null> => {
      const res = await this.sendSignedRequest('GET', '/leveragepreferences');
      const prefs: any[] = Array.isArray(res?.leveragePreferences) ? res.leveragePreferences : [];
      const pref = prefs.find((p) => String(p.symbol || '').toUpperCase() === krakenSym.toUpperCase());
      const v = pref ? Number(pref.maxLeverage) : NaN;
      return Number.isFinite(v) ? v : null;
    };

    try {
      if ((await readCurrent()) !== target) {
        console.log(`[KrakenFuturesBroker] Fijando apalancamiento máximo ${target}x (margen aislado) en ${krakenSym}...`);
        await this.sendSignedRequest('PUT', '/leveragepreferences', { symbol: krakenSym, maxLeverage: target });
        const confirmed = await readCurrent();
        if (confirmed !== target) {
          console.error(`[KrakenFuturesBroker] Kraken no confirma maxLeverage=${target} en ${krakenSym} (actual: ${confirmed ?? 'sin preferencia'}).`);
          return false;
        }
      }
      this.leverageApplied.set(krakenSym, target);
      return true;
    } catch (err: any) {
      console.error(`[KrakenFuturesBroker] No se pudo fijar el apalancamiento de ${krakenSym}: ${err.message || err}`);
      return false;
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

      const marketPrice = await this.getMarketPrice(request.simbolo);
      const sideRaw = request.lado || (request as any).side || 'BUY';
      const side = String(sideRaw).toUpperCase() as 'BUY' | 'SELL';
      const posSide = side === 'BUY' ? 'long' : 'short';

      const isPostOnlyMaker =
        request.tipo === 'LIMIT' &&
        (request.postOnly === true || request.timeInForce === 'POST_ONLY' || request.executionMode === 'MAKER');
      const isLimitExecution = request.tipo === 'LIMIT' && typeof request.precioLimite === 'number' && request.precioLimite > 0;

      // Validación Post-Only realista: rechazar si la orden limit cruzaría el libro de inmediato
      if (isPostOnlyMaker && isLimitExecution) {
        const limitPx = request.precioLimite!;
        const refAsk = request.bestAsk && request.bestAsk > 0 ? request.bestAsk : undefined;
        const refBid = request.bestBid && request.bestBid > 0 ? request.bestBid : undefined;
        const crosses =
          (side === 'BUY' && refAsk !== undefined && limitPx >= refAsk) ||
          (side === 'SELL' && refBid !== undefined && limitPx <= refBid);
        if (crosses) {
          console.warn(
            `[KrakenFuturesBroker] [P2 POST-ONLY REJECTED] Orden ${side} @ $${limitPx} cruzaría top-of-book (bid=${refBid ?? 'N/A'}, ask=${refAsk ?? 'N/A'}).`
          );
          return {
            exitoso: false,
            clientOrderId,
            executionMode: 'MAKER',
            isMaker: false,
            mensajeRespuesta: `Orden Post-Only cancelada para evitar pago de comisión taker (precio $${limitPx} cruzaría el spread).`,
            timestamp: Date.now(),
            error: 'POST_ONLY_WOULD_CROSS',
            reintentosRealizados: 0,
          };
        }
      }

      const currentPrice = isLimitExecution ? request.precioLimite! : marketPrice;
      const rawTargetSize = request.tamano ?? (request as any).cantidad ?? 0;
      let contractCount = formatKrakenContracts(request.simbolo, rawTargetSize, currentPrice);
      if (contractCount <= 0) contractCount = 1;
      const targetQuantity = currentPrice > 0 ? Number((contractCount / currentPrice).toFixed(4)) : 0.01;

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

          // Metodología realista de Comisiones Maker/Taker en Futuros Kraken (PF_XBTUSD: 1 contrato = 1 USD nocional)
          // Maker = 0.02% (0.0002), Taker = 0.05% (0.0005)
          const entryFeeRate = existing.entryFeeRate ?? KrakenFuturesBroker.TAKER_FEE_RATE;
          const exitIsMaker =
            request.tipo === 'LIMIT' &&
            (request.postOnly === true ||
              request.timeInForce === 'POST_ONLY' ||
              request.executionMode === 'MAKER' ||
              request.reduceOnly === true);
          const exitFeeRate = exitIsMaker ? KrakenFuturesBroker.MAKER_FEE_RATE : KrakenFuturesBroker.TAKER_FEE_RATE;
          const entryFeeUSD = Number((closedNominal * entryFeeRate).toFixed(4));
          const exitFeeUSD = Number((closedNominal * exitFeeRate).toFixed(4));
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

          const isFullClose = contractCount >= existing.size;
          const remainingContracts = Math.max(0, existing.size - contractCount);
          const remainingQuantity = currentPrice > 0 ? Number((remainingContracts / currentPrice).toFixed(4)) : 0;
          const remainingNominal = remainingContracts;
          const remainingMargin = remainingNominal / leverageToUse;
          const closeReason = request.closeReason || (isFullClose ? 'NORMAL_CLOSE' : 'PARTIAL_CLOSE');
          const tradeCohortId = existing.cohortId || ExperimentCohortManager.getActiveCohortId();
          const releasedMargin = isFullClose ? existing.margin : closedMargin;

          let txLedgerResult: Awaited<ReturnType<typeof PaperAccountLedger.applyTradeCloseTx>> = null;
          let txCohortResult: Awaited<ReturnType<typeof ExperimentCohortManager.recordTradeCloseTx>> = null;

          // Persistir atómicamente en PostgreSQL (libro de operaciones + estado de cuenta + cohorte)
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
                    cohortId: tradeCohortId,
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
                  cohortId: tradeCohortId,
                  entryTime: new Date(existing.timestamp),
                  exitTime: new Date()
                });
              }

              txLedgerResult = await PaperAccountLedger.applyTradeCloseTx(tx, {
                exchange: 'kraken',
                mode: 'demo',
                asset: 'USDT',
                netPnlDeltaUsd: netPnl,
                releasedMarginUsd: releasedMargin,
                activeCohortId: tradeCohortId,
              });

              txCohortResult = await ExperimentCohortManager.recordTradeCloseTx(tx, {
                cohortId: tradeCohortId,
                netPnlUsd: netPnl,
                nominalUsd: closedNominal,
                feeUsd: feeUSD,
                isPartial: !isFullClose,
                positionNetPnlUsd: isFullClose ? Number(existing.realizedPnl || 0) + netPnl : undefined,
              });
            });
          } catch (err: any) {
            console.error(`[KrakenFuturesBroker] Error al persistir cierre en DB: ${err.message || err}`);
            if (process.env.STRICT_DB_PERSISTENCE === 'true') {
              throw err;
            }
          }

          if (txLedgerResult) {
            this.simBalance = txLedgerResult.availableBalanceUsd;
          } else {
            const initialBalance = Number(process.env.PAPER_TRADING_BALANCE || 1000);
            if (!this.simBalance || this.simBalance <= 0) this.simBalance = initialBalance;
            this.simBalance = Number((this.simBalance + netPnl + releasedMargin).toFixed(4));
          }

          if (txCohortResult && txCohortResult.closedTradesCount >= 20 && txCohortResult.pauseReason === 'KELLY_EVALUATION_READY_20_TRADES') {
            try {
              await ExperimentCohortManager.generateKellyAuditReport(tradeCohortId);
            } catch {
              // No interrumpir flujo tras cierre ya persistido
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
            await CooldownManager.getInstance().recordFullClosure({
              exchange: 'kraken',
              symbol: request.simbolo,
              positionId: existing.id ?? null,
              closeReason,
              closedAt: Date.now()
            });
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
        const activeCohortId = ExperimentCohortManager.getActiveCohortId();
        let insertedPosId: number | undefined;
        let openLedgerRes: Awaited<ReturnType<typeof PaperAccountLedger.applyPositionOpenTx>> = null;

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
              cohortId: activeCohortId,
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
              cohortId: activeCohortId,
              entryTime: new Date()
            });

            openLedgerRes = await PaperAccountLedger.applyPositionOpenTx(tx, {
              exchange: 'kraken',
              mode: 'demo',
              asset: 'USDT',
              marginDeltaUsd: margin,
              activeCohortId,
            });
          });
        } catch (err: any) {
          console.error(`[KrakenFuturesBroker] Error al persistir apertura en DB: ${err.message || err}`);
          if (process.env.STRICT_DB_PERSISTENCE === 'true') {
            throw err;
          }
        }

        if (openLedgerRes) {
          this.simBalance = openLedgerRes.availableBalanceUsd;
        } else {
          const initialBalance = Number(process.env.PAPER_TRADING_BALANCE || 1000);
          if (!this.simBalance || this.simBalance <= 0) this.simBalance = initialBalance;
          this.simBalance = Number(Math.max(0, this.simBalance - margin).toFixed(4));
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
          realizedPnl: 0,
          cohortId: activeCohortId,
          entryIsMaker: isPostOnlyMaker,
          entryFeeRate: isPostOnlyMaker ? KrakenFuturesBroker.MAKER_FEE_RATE : KrakenFuturesBroker.TAKER_FEE_RATE,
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
      const isMakerExec = isPostOnlyMaker || (request.tipo === 'LIMIT' && !!request.reduceOnly);
      const feeRateApplied = isMakerExec ? KrakenFuturesBroker.MAKER_FEE_RATE : KrakenFuturesBroker.TAKER_FEE_RATE;
      const comisionUSD = Number((contractCount * feeRateApplied).toFixed(4));
      const executionMode = request.executionMode || (isMakerExec ? 'MAKER' : request.timeInForce === 'IOC' ? 'LIMIT_IOC' : 'TAKER');

      this.simOrders.set(clientOrderId, {
        orderId,
        cliOrdId: clientOrderId,
        symbol: mappedSymbol,
        status: 'filled',
        priceAvg: currentPrice.toString(),
        size: contractCount.toString()
      });

      console.log(`[KrakenFuturesBroker] [PAPER TRADING] Orden simulada de Kraken Futures ejecutada a $${currentPrice.toLocaleString()} USD (${executionMode}). Contratos: ${contractCount}.`);

      return {
        exitoso: true,
        orderId,
        clientOrderId,
        precioEjecutado: currentPrice,
        tamanoEjecutado: contractCount,
        comisionUSD,
        isMaker: isMakerExec,
        executionMode,
        mensajeRespuesta: `[PAPER TRADING KRAKEN] Orden ${executionMode} simulada ejecutada a $${currentPrice.toLocaleString()} USD (${contractCount} contratos).`,
        timestamp: Date.now(),
        reintentosRealizados: 0
      };
    }

    // B) MODO REAL / LIVE (Conexión firmada con credenciales institucionales)
    console.log(
      `[KrakenFuturesBroker] Preparando orden en Kraken Futures REAL para ${mappedSymbol} (${request.lado}) [${leverageToUse}x]...`
    );

    // Las entradas exigen que el apalancamiento calculado esté fijado en el exchange (fail-closed).
    // Las órdenes reduce-only (salidas) nunca se bloquean por esto.
    if (!request.reduceOnly) {
      const leverageOk = await this.setLeverage(request.simbolo, leverageToUse);
      if (!leverageOk) {
        return {
          exitoso: false,
          clientOrderId,
          mensajeRespuesta: `Entrada bloqueada: no se pudo fijar/verificar el apalancamiento ${leverageToUse}x en Kraken Futures.`,
          timestamp: Date.now(),
          error: 'LEVERAGE_NOT_SET',
          reintentosRealizados: 0
        };
      }
    }

    const transaccion = async (): Promise<ExecutionResult> => {
      const currentPrice = await this.getMarketPrice(request.simbolo);
      // Entradas: redondeo hacia abajo (nunca superar el nocional aprobado por el RiskManager).
      // Salidas reduce-only: al paso más cercano para cubrir la posición.
      const realOrderSize = formatKrakenRealOrderSize(
        request.simbolo,
        request.tamano,
        currentPrice,
        Boolean(request.tamanoEnBase),
        request.reduceOnly ? 'nearest' : 'floor'
      );

      if (!(realOrderSize > 0)) {
        const minNotional = (mappedSymbol.startsWith('PI_') ? 1 : 0.0001 * currentPrice).toFixed(2);
        console.warn(
          `[KrakenFuturesBroker] [REAL] Entrada rechazada: nocional aprobado $${Number(request.tamano).toFixed(2)} ` +
          `inferior al tamaño mínimo del contrato (~$${minNotional}).`
        );
        return {
          exitoso: false,
          clientOrderId,
          mensajeRespuesta: `Tamaño aprobado ($${Number(request.tamano).toFixed(2)}) inferior al mínimo del contrato (~$${minNotional}). No se infla el tamaño por encima del riesgo aprobado.`,
          timestamp: Date.now(),
          error: 'ORDER_BELOW_MIN_SIZE',
          reintentosRealizados: 0
        };
      }

      const endpoint = '/sendorder';
      const resolvedOrderType =
        request.tipo.toLowerCase() === 'market'
          ? 'mkt'
          : request.postOnly
            ? 'post'
            : request.timeInForce === 'IOC'
              ? 'ioc'
              : 'lmt';
      const snappedLimitPrice =
        request.tipo.toLowerCase() === 'limit' && request.precioLimite
          ? formatKrakenRealPrice(request.simbolo, request.precioLimite)
          : undefined;

      const payload: Record<string, any> = {
        orderType: resolvedOrderType,
        symbol: mappedSymbol,
        side: request.lado.toLowerCase(),
        size: realOrderSize,
        cliOrdId: clientOrderId.substring(0, 100)
      };

      if (snappedLimitPrice && snappedLimitPrice > 0) {
        payload.limitPrice = snappedLimitPrice;
      }
      if (request.reduceOnly) {
        payload.reduceOnly = true;
      }

      console.log(`[KrakenFuturesBroker] [POST ${endpoint}] Despachando a API Kraken:`, JSON.stringify(payload));
      const res = await this.sendSignedRequest('POST', endpoint, payload);

      const sendStatus = res.sendStatus || {};
      const rawStatus = String(sendStatus.status || '').toLowerCase();
      const orderId = sendStatus.order_id || `kraken_ord_${clientOrderId}`;

      if (rawStatus === 'postwouldexecute') {
        console.warn(`[KrakenFuturesBroker] [REAL P2 POST-ONLY] Orden ${clientOrderId} cruzaría spread (postWouldExecute).`);
        return {
          exitoso: false,
          orderId,
          clientOrderId,
          executionMode: 'MAKER',
          isMaker: false,
          mensajeRespuesta: 'Orden Post-Only cancelada por Kraken (postWouldExecute) para evitar fee taker.',
          timestamp: Date.now(),
          error: 'POST_ONLY_WOULD_CROSS',
          reintentosRealizados: 0
        };
      }

      let finalStatus = rawStatus;
      let priceExecuted = parseFloat(sendStatus.price || (snappedLimitPrice ?? currentPrice).toString());
      let sizeExecuted = parseFloat(sendStatus.size || realOrderSize.toString());

      // Kraken /sendorder suele retornar status='placed' junto con orderEvents=[{type:'EXECUTION',...}] en órdenes ejecutadas al instante (mkt/ioc/lmt)
      const orderEvents: any[] = Array.isArray(sendStatus.orderEvents) ? sendStatus.orderEvents : [];
      const execEvents = orderEvents.filter((ev) => String(ev?.type || '').toUpperCase() === 'EXECUTION');
      if (execEvents.length > 0) {
        const totalExecAmt = execEvents.reduce((sum, ev) => sum + Number(ev.amount || 0), 0);
        const totalNotional = execEvents.reduce(
          (sum, ev) => sum + Number(ev.amount || 0) * Number(ev.price || priceExecuted || 0),
          0
        );
        if (totalExecAmt > 0) {
          sizeExecuted = totalExecAmt;
          priceExecuted = totalNotional > 0 ? totalNotional / totalExecAmt : priceExecuted;
          finalStatus = 'filled';
        }
      }

      // Si una orden LIMIT/POST queda 'placed' sin EXECUTION inmediata, esperar brevemente confirmación de fill antes de colocar SL/TP reduceOnly
      if (finalStatus === 'placed' && (resolvedOrderType === 'post' || resolvedOrderType === 'lmt')) {
        const pollDelayMs = process.env.NODE_ENV === 'test' ? 5 : 1500;
        for (let attempt = 0; attempt < 3; attempt++) {
          await new Promise((r) => setTimeout(r, pollDelayMs));
          let check: Awaited<ReturnType<typeof this.getOrderByClientOid>> = null;
          try {
            check = await this.getOrderByClientOid(request.simbolo, clientOrderId, orderId);
          } catch (checkErr: any) {
            // Un fallo de consulta NO debe escapar: el reintento externo reenviaría la orden.
            console.warn(`[KrakenFuturesBroker] Consulta de estado fallida (intento ${attempt + 1}): ${checkErr.message}`);
            continue;
          }
          const checkState = String(check?.state || check?.status || '').toLowerCase();
          if (checkState === 'partiallyfilled') {
            // Ejecución parcial: cancelar el resto para que no se ejecute más tarde sin protección
            // y tomar el tamaño real de los fills.
            await this.cancelOrderDetailed(orderId || clientOrderId, clientOrderId);
            let fills: { size: number; avgPrice: number } | null = null;
            try {
              fills = await this.findFillsForOrder(clientOrderId, orderId);
            } catch {}
            finalStatus = 'filled';
            priceExecuted = fills?.avgPrice ?? (check?.priceAvg ? parseFloat(check.priceAvg) : priceExecuted);
            sizeExecuted = fills?.size ?? (check?.size ? parseFloat(check.size) : sizeExecuted);
            break;
          }
          if (checkState === 'filled') {
            finalStatus = checkState;
            if (check?.priceAvg && parseFloat(check.priceAvg) > 0) {
              priceExecuted = parseFloat(check.priceAvg);
            }
            if (check?.size && parseFloat(check.size) > 0) {
              sizeExecuted = parseFloat(check.size);
            }
            break;
          }
        }

        // Verificación de salvaguarda final contra /fills antes de declarar timeout
        if (finalStatus === 'placed') {
          try {
            const fill = await this.findFillsForOrder(clientOrderId, orderId);
            if (fill) {
              finalStatus = 'filled';
              priceExecuted = fill.avgPrice;
              sizeExecuted = fill.size;
            }
          } catch (fillErr: any) {
            console.warn(`[KrakenFuturesBroker] Error en verificación de salvaguarda de fills: ${fillErr.message}`);
          }
        }

        if (finalStatus === 'placed') {
          // Kraken responde result=success también cuando la orden ya no existe (notFound/filled), así que el resultado
          // de la cancelación NO prueba que no hubo ejecución. Siempre se re-verifica /fills tras cancelar: una orden
          // que se llenó entre el último sondeo y la cancelación debe tratarse como ejecutada y recibir SL/TP.
          const cancelOutcome = await this.cancelOrderDetailed(orderId || clientOrderId, clientOrderId);
          const recheckAttempts = cancelOutcome === 'CANCELLED' ? 1 : 3;
          let lateFill: { size: number; avgPrice: number } | null = null;
          for (let attempt = 0; attempt < recheckAttempts; attempt++) {
            try {
              lateFill = await this.findFillsForOrder(clientOrderId, orderId);
            } catch (fillErr: any) {
              console.warn(`[KrakenFuturesBroker] Error al re-verificar fills tras cancelar ${clientOrderId}: ${fillErr.message}`);
            }
            if (lateFill) break;
            if (attempt < recheckAttempts - 1) {
              await new Promise((r) => setTimeout(r, pollDelayMs));
            }
          }

          if (lateFill) {
            console.warn(
              `[KrakenFuturesBroker] [REAL POST-ONLY LATE FILL] Orden ${clientOrderId} se ejecutó antes de la cancelación ` +
              `(${lateFill.size} @ $${lateFill.avgPrice}, cancelación=${cancelOutcome}). Se trata como ejecutada para colocar protecciones.`
            );
            finalStatus = 'filled';
            priceExecuted = lateFill.avgPrice;
            sizeExecuted = lateFill.size;
          } else if (cancelOutcome !== 'CANCELLED') {
            console.error(
              `[KrakenFuturesBroker] [REAL POST-ONLY CANCEL UNCONFIRMED] Orden ${clientOrderId}: cancelación=${cancelOutcome} y sin fill visible. ` +
              `Estado incierto; el monitor de protección del motor cubrirá cualquier posición huérfana.`
            );
            return {
              exitoso: false,
              orderId,
              clientOrderId,
              executionMode: 'MAKER',
              isMaker: false,
              mensajeRespuesta: `Orden Post-Only en estado incierto (cancelación=${cancelOutcome}, sin fill visible). Verificación de posición pendiente.`,
              timestamp: Date.now(),
              error: 'POST_ONLY_CANCEL_UNCONFIRMED',
              reintentosRealizados: 0
            };
          }
        }

        if (finalStatus === 'placed') {
          console.warn(`[KrakenFuturesBroker] [REAL POST-ONLY TIMEOUT] Orden ${clientOrderId} no se llenó en ventana de espera; cancelación confirmada y sin fills.`);
          return {
            exitoso: false,
            orderId,
            clientOrderId,
            executionMode: 'MAKER',
            isMaker: false,
            mensajeRespuesta: 'Orden Post-Only no se ejecutó dentro del timeout y fue cancelada sin abrir posición.',
            timestamp: Date.now(),
            error: 'POST_ONLY_UNFILLED_TIMEOUT',
            reintentosRealizados: 0
          };
        }
      }

      if (finalStatus !== 'filled' && finalStatus !== 'partiallyfilled') {
        const reason = sendStatus.error || rawStatus || 'ORDER_NOT_FILLED';
        console.warn(`[KrakenFuturesBroker] [REAL] Orden ${clientOrderId} no ejecutada (status=${rawStatus}, reason=${reason}).`);
        return {
          exitoso: false,
          orderId,
          clientOrderId,
          executionMode: resolvedOrderType === 'post' ? 'MAKER' : resolvedOrderType === 'ioc' ? 'LIMIT_IOC' : 'TAKER',
          isMaker: false,
          mensajeRespuesta: `Orden en Kraken no ejecutada (${reason}).`,
          timestamp: Date.now(),
          error: `KRAKEN_ORDER_${String(reason).toUpperCase()}`,
          reintentosRealizados: 0
        };
      }

      const isMakerReal = resolvedOrderType === 'post';
      const isLinearBase = !mappedSymbol.startsWith('PI_');
      const notionalExecuted = isLinearBase ? sizeExecuted * priceExecuted : sizeExecuted;
      const reportedFee = sendStatus.fee !== undefined ? parseFloat(sendStatus.fee) : undefined;
      const fallbackRate = isMakerReal ? KrakenFuturesBroker.MAKER_FEE_RATE : KrakenFuturesBroker.TAKER_FEE_RATE;
      const comisionUSD = (reportedFee !== undefined && !isNaN(reportedFee))
        ? reportedFee
        : Number((notionalExecuted * fallbackRate).toFixed(4));

      return {
        exitoso: true,
        orderId,
        clientOrderId,
        precioEjecutado: priceExecuted,
        tamanoEjecutado: sizeExecuted,
        comisionUSD,
        isMaker: isMakerReal,
        executionMode: request.executionMode || (isMakerReal ? 'MAKER' : resolvedOrderType === 'ioc' ? 'LIMIT_IOC' : 'TAKER'),
        mensajeRespuesta: `Orden en Kraken Futures (REAL) ejecutada. ID: ${orderId}, Símbolo: ${mappedSymbol}, Tamaño: ${sizeExecuted} ${isLinearBase ? 'BTC' : 'contratos'} (~$${notionalExecuted.toFixed(2)} USD).`,
        timestamp: Date.now(),
        reintentosRealizados: 0
      };
    };

    const resultado = await this.runWithExponentialBackoff(transaccion);

    if (resultado.exito && resultado.resultado?.exitoso) {
      const execRes = resultado.resultado;
      const execPrice = execRes.precioEjecutado || 0;
      const execSize = execRes.tamanoEjecutado || 0;
      const isLinearBase = !mappedSymbol.startsWith('PI_');
      const notionalUsd = isLinearBase ? execSize * execPrice : execSize;
      const marginUsd = notionalUsd / leverageToUse;
      const snappedSl = request.stopLoss ? formatKrakenRealPrice(request.simbolo, request.stopLoss) : 0;
      const snappedTp = request.takeProfit ? formatKrakenRealPrice(request.simbolo, request.takeProfit) : 0;

      // Persistir posición/trade real en PostgreSQL para panel, reconciliación y cohorte
      let dbPositionId: number | undefined;
      if (!request.reduceOnly && execPrice > 0 && execSize > 0) {
        try {
          const activeCohortId = ExperimentCohortManager.getActiveCohortId();
          await db.transaction(async (tx) => {
            const [insertedPos] = await tx.insert(positions).values({
              userId: 1,
              symbol: request.simbolo,
              exchange: 'kraken',
              side: request.lado === 'BUY' ? 'LONG' : 'SHORT',
              status: 'OPEN',
              contracts: execSize.toString(),
              quantity: execSize.toString(),
              nominal: notionalUsd.toFixed(2),
              margin: marginUsd.toFixed(2),
              leverage: leverageToUse,
              entryPrice: execPrice.toString(),
              stopLoss: snappedSl > 0 ? snappedSl.toString() : null,
              takeProfit: snappedTp > 0 ? snappedTp.toString() : null,
              protectionStatus: 'UNPROTECTED',
              protectionMethod: 'ATR_DYNAMIC',
              unrealizedPnl: '0',
              realizedPnl: '0',
              clientOid: clientOrderId,
              cohortId: activeCohortId,
              openedAt: new Date()
            }).returning();
            dbPositionId = insertedPos?.id;

            await tx.insert(trades).values({
              userId: 1,
              symbol: request.simbolo,
              exchange: 'kraken',
              side: request.lado === 'BUY' ? 'LONG' : 'SHORT',
              positionType: 'futures',
              leverage: leverageToUse,
              entryPrice: execPrice.toString(),
              contracts: execSize.toString(),
              quantity: execSize.toString(),
              nominal: notionalUsd.toFixed(2),
              margin: marginUsd.toFixed(2),
              stopLoss: snappedSl > 0 ? snappedSl.toString() : null,
              takeProfit: snappedTp > 0 ? snappedTp.toString() : null,
              status: 'OPEN',
              clientOid: clientOrderId,
              positionId: dbPositionId,
              cohortId: activeCohortId,
              entryTime: new Date()
            });
          });
        } catch (dbErr: any) {
          console.warn(`[KrakenFuturesBroker] [REAL] Aviso al persistir posición real en DB: ${dbErr.message || dbErr}`);
        }
      }

      // Configurar órdenes protectoras nativas independientes (reduceOnly)
      if (snappedSl > 0 || snappedTp > 0) {
        try {
          const protResult = await this.setupProtectiveOrders({
            symbol: request.simbolo,
            side: request.lado,
            contracts: execSize,
            stopLoss: snappedSl,
            takeProfit: snappedTp,
            clientOid: clientOrderId
          });

          if (dbPositionId) {
            try {
              await db.update(positions).set({
                protectionStatus: protResult.status,
                slOrderId: protResult.slOrderId || null,
                tpOrderId: protResult.tpOrderId || null,
                lastProtectionValidation: new Date(),
                updatedAt: new Date()
              }).where(eq(positions.id, dbPositionId));
            } catch {}
          }

          await PositionProtectionManager.getInstance().registerProtection({
            positionId: dbPositionId ?? execRes.orderId ?? clientOrderId,
            exchange: 'kraken',
            symbol: request.simbolo,
            side: request.lado === 'BUY' ? 'LONG' : 'SHORT',
            entryPrice: execPrice,
            stopLoss: snappedSl,
            takeProfit: snappedTp,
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
        ...execRes,
        reintentosRealizados: resultado.intentos - 1
      };
    } else if (resultado.exito && resultado.resultado) {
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
      if (!this.hydrated) {
        await this.hydrateFromDb();
      }
      const initialBalance = Number(process.env.PAPER_TRADING_BALANCE || 1000);
      const balance = this.simBalance > 0 ? this.simBalance : initialBalance;
      console.log(`[KrakenFuturesBroker] Paper Trading: Saldo de simulación Kraken Futures: $${balance.toFixed(4)} USD`);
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
      throw new Error('Respuesta de /accounts sin saldo flex ni cash reconocible');
    } catch (err: any) {
      // Un error de consulta NO es un saldo de 0: se propaga para que el llamador bloquee (fail-closed)
      // en lugar de confundirlo con "cuenta vacía" o mostrar un saldo falso.
      console.error(`[KrakenFuturesBroker] Error al consultar balance real: ${err.message || err}`);
      throw new Error(`[KRAKEN_BALANCE_QUERY_FAILED] ${err.message || err}`);
    }
  }

  /**
   * Consulta el estado contable completo (balance disponible, margen bloqueado, PnL flotante y equity total).
   * Regla contable: equity = availableBalance + lockedMargin + unrealizedPnl.
   * El margen bloqueado NUNCA se contabiliza como pérdida.
   */
  public override async getAccountState(asset: string = 'USDT'): Promise<BrokerAccountState> {
    if (!this.isReal()) {
      if (!this.hydrated) {
        await this.hydrateFromDb();
      }
      let availableBalance = this.simBalance;
      let lockedMargin = 0;
      let unrealizedPnl = 0;

      for (const pos of this.simPositions.values()) {
        if (pos && pos.size > 0) {
          if (pos.margin && Number.isFinite(pos.margin)) {
            lockedMargin += pos.margin;
          }
          let currentPrice = pos.entryPrice;
          try {
            currentPrice = await this.getMarketPrice(pos.symbol);
          } catch {
            currentPrice = pos.entryPrice;
          }
          const coinQty = currentPrice > 0 ? Number((pos.size / currentPrice).toFixed(4)) : 0.01;
          const pnl = pos.side === 'long'
            ? (currentPrice - pos.entryPrice) * coinQty
            : (pos.entryPrice - currentPrice) * coinQty;
          if (Number.isFinite(pnl)) {
            unrealizedPnl += pnl;
          }
        }
      }

      if (!availableBalance || availableBalance <= 0) {
        try {
          const ledgerState = await PaperAccountLedger.getOrReconstructBalance('kraken', 'demo', asset);
          if (ledgerState.source !== 'default_unpersisted') {
            availableBalance = ledgerState.availableBalanceUsd;
            if (lockedMargin === 0) lockedMargin = ledgerState.lockedMarginUsd;
          }
        } catch {}
      }

      const initialBalance = Number(process.env.PAPER_TRADING_BALANCE || 1000);
      if (!availableBalance || availableBalance <= 0) {
        availableBalance = initialBalance;
      }

      availableBalance = Number(availableBalance.toFixed(4));
      lockedMargin = Number(lockedMargin.toFixed(4));
      unrealizedPnl = Number(unrealizedPnl.toFixed(4));
      const totalEquity = Number((availableBalance + lockedMargin + unrealizedPnl).toFixed(4));

      return {
        availableBalance,
        lockedMargin,
        unrealizedPnl,
        totalEquity,
        asset,
      };
    }

    // Modo REAL
    try {
      const res = await this.sendSignedRequest('GET', '/accounts');
      if (res?.accounts?.flex) {
        const flex = res.accounts.flex;
        const availableBalance = parseFloat(flex.availableMargin || '0');
        const lockedMargin = parseFloat(flex.initialMargin || '0');
        // La cuenta flex de Kraken no expone `unrealizedPnl`: el PnL abierto llega como `totalUnrealized`
        // (pnl + funding no realizado). Leer un campo inexistente daba 0 y la equity "realizada" incluía
        // el beneficio abierto, lo que disparaba falsas discrepancias de capital con posición abierta.
        const unrealizedPnl = krakenFlexUnrealizedPnl(flex);
        const totalEquity = parseFloat(
          flex.portfolioValue || flex.marginEquity || (availableBalance + lockedMargin + unrealizedPnl).toString()
        );
        return {
          availableBalance: Number(availableBalance.toFixed(4)),
          lockedMargin: Number(lockedMargin.toFixed(4)),
          unrealizedPnl: Number(unrealizedPnl.toFixed(4)),
          totalEquity: Number(totalEquity.toFixed(4)),
          asset,
        };
      }
      const available = await this.getBalance(asset);
      return {
        availableBalance: available,
        lockedMargin: 0,
        unrealizedPnl: 0,
        totalEquity: available,
        asset,
      };
    } catch (err: any) {
      // Sin fallback a un saldo inventado: el error se propaga y los llamadores bloquean nuevas entradas.
      console.error(`[KrakenFuturesBroker] Error al obtener estado de cuenta real: ${err.message || err}`);
      throw err;
    }
  }

  public override async getEquity(asset: string = 'USDT'): Promise<number> {
    const state = await this.getAccountState(asset);
    return state.totalEquity;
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
            stopLoss: protection?.stopLoss || simPos.stopLoss,
            takeProfit: protection?.takeProfit || simPos.takeProfit,
            protectionStatus: (simPos.protectionStatus || protection?.status || (simPos.stopLoss && simPos.takeProfit ? 'PROTECTED' : 'UNPROTECTED')) as any,
            protectionMethod: (protection?.calculationMethod || 'ATR_DYNAMIC') as any,
            slOrderId: simPos.slOrderId || protection?.slOrderId,
            tpOrderId: simPos.tpOrderId || protection?.tpOrderId,
            lastValidated: protection?.lastValidated || Date.now(),
            queryVerified: true,
            openedAt: simPos.timestamp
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
  /**
   * Precio de salida estimado de una orden a mercado: media de los eventos EXECUTION de la respuesta
   * o, si no vienen, el precio de mercado actual. Sólo se usa si los fills reales no están disponibles.
   */
  private async estimateMarketExitPrice(symbol: string, sendRes: any): Promise<number> {
    const events: any[] = Array.isArray(sendRes?.sendStatus?.orderEvents) ? sendRes.sendStatus.orderEvents : [];
    const execs = events.filter((ev) => String(ev?.type || '').toUpperCase() === 'EXECUTION');
    const qty = execs.reduce((s, ev) => s + Number(ev.amount || 0), 0);
    if (qty > 0) {
      const notional = execs.reduce((s, ev) => s + Number(ev.amount || 0) * Number(ev.price || 0), 0);
      if (notional > 0) return notional / qty;
    }
    const reported = parseFloat(sendRes?.sendStatus?.price || '');
    if (reported > 0) return reported;
    return this.getMarketPrice(symbol);
  }

  /**
   * Registra en PostgreSQL el cierre de las posiciones OPEN de un símbolo en modo REAL, calculando el PnL con los
   * fills reales de Kraken (entrada + todas las salidas). Si los fills aún no reflejan la salida completa, reintenta
   * brevemente y, en último caso, usa la estimación de respaldo marcada como tal en los logs.
   * Devuelve el número de posiciones cerradas.
   */
  public async persistRealClose(
    symbol: string,
    opts: {
      closeReason: string;
      fallbackExitPrice: number;
      fallbackExitFeeRate: number;
      protectiveIds?: { slOrderId?: string | null; tpOrderId?: string | null };
      /** Cierre detectado a posteriori: usar el motivo deducido de la orden que cerró (cliOrdId) si existe. */
      preferInferredReason?: boolean;
      onTx?: (tx: any, info: { positionId: number; netPnl: number; closeReason: string }) => Promise<void>;
    }
  ): Promise<number> {
    const openRows = await db
      .select()
      .from(positions)
      .where(and(eq(positions.symbol, symbol), eq(positions.exchange, 'kraken'), eq(positions.status, 'OPEN')));
    if (openRows.length === 0) return 0;

    const activeCohortId = ExperimentCohortManager.getActiveCohortId();
    const retryDelayMs = process.env.NODE_ENV === 'test' ? 1 : 1000;

    for (const openPos of openRows) {
      const side = String(openPos.side || '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
      const entryPrice = Number(openPos.entryPrice || 0);
      const quantity = Number(openPos.quantity || 0);
      const openedAtMs = openPos.openedAt ? new Date(openPos.openedAt).getTime() : Date.now();

      let summary: PositionFillSummary | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          summary = await this.summarizePositionFills({
            symbol,
            side,
            openedAtMs,
            entryClientOid: openPos.clientOid,
            slOrderId: opts.protectiveIds?.slOrderId ?? openPos.slOrderId,
            tpOrderId: opts.protectiveIds?.tpOrderId ?? openPos.tpOrderId,
          });
        } catch (err: any) {
          console.warn(`[KrakenFuturesBroker] No se pudieron leer los fills para el cierre de #${openPos.id}: ${err.message || err}`);
          summary = null;
        }
        if (summary?.exit && quantity > 0 && summary.exit.size >= quantity * 0.999) break;
        if (attempt < 2) await new Promise((r) => setTimeout(r, retryDelayMs));
      }

      const acc = computeCloseAccounting(
        { side, entryPrice, quantity },
        summary,
        {
          exitPrice: opts.fallbackExitPrice,
          entryFeeRate: KrakenFuturesBroker.MAKER_FEE_RATE,
          exitFeeRate: opts.fallbackExitFeeRate,
          closeReason: opts.closeReason,
        }
      );
      // El motivo explícito del llamador (time-stop, stop de software, flip, manual) prevalece sobre el inferido,
      // salvo que la orden que cerró fuera un SL/TP nativo o una liquidación del exchange.
      const inferred = summary?.exitReason || null;
      const nativeExit = ['STOP_LOSS', 'TAKE_PROFIT', 'LIQUIDATION'].includes(inferred || '');
      const closeReason = nativeExit || (opts.preferInferredReason && inferred)
        ? (inferred as string)
        : opts.closeReason;
      if (acc.source === 'ESTIMATED') {
        console.warn(
          `[KrakenFuturesBroker] [CIERRE ESTIMADO] Posición #${openPos.id}: fills de salida incompletos en Kraken; ` +
          `PnL calculado con precio estimado $${acc.exitPrice}. Revisar con la reconciliación de capital.`
        );
      }

      const positionNetPnl = Number((Number(openPos.realizedPnl || 0) + acc.netPnl).toFixed(4));
      const pnlPct = Number(openPos.margin || 0) > 0 ? ((acc.netPnl / Number(openPos.margin)) * 100).toFixed(2) : null;

      await db.transaction(async (tx) => {
        await tx.update(positions).set({
          status: 'CLOSED',
          exitPrice: acc.exitPrice.toString(),
          realizedPnl: positionNetPnl.toFixed(4),
          closeReason,
          closedAt: new Date(),
          updatedAt: new Date()
        }).where(eq(positions.id, openPos.id));

        await tx.update(trades).set({
          status: 'CLOSED',
          entryPrice: acc.entryPrice.toString(),
          exitPrice: acc.exitPrice.toString(),
          grossPnl: acc.grossPnl.toString(),
          fee: acc.feeUsd.toString(),
          funding: null, // Kraken /fills no informa funding: se deja explícitamente sin verificar
          netPnl: acc.netPnl.toString(),
          pnl: acc.netPnl.toString(),
          ...(pnlPct !== null ? { pnlPercentage: pnlPct } : {}),
          closeReason,
          exitTime: new Date()
        }).where(and(eq(trades.positionId, openPos.id), eq(trades.status, 'OPEN')));

        const cohortRes = await ExperimentCohortManager.recordTradeCloseTx(tx, {
          cohortId: openPos.cohortId || activeCohortId,
          netPnlUsd: acc.netPnl,
          nominalUsd: acc.nominalUsd,
          feeUsd: acc.feeUsd,
          positionNetPnlUsd: positionNetPnl,
        });

        if (opts.onTx) {
          await opts.onTx(tx, { positionId: openPos.id, netPnl: acc.netPnl, closeReason });
        }

        if (cohortRes?.pauseReason === 'KELLY_EVALUATION_READY_20_TRADES' && cohortRes.pausedTriggered) {
          // El informe se genera fuera de la transacción (lee la tabla trades ya actualizada).
          setTimeout(() => {
            ExperimentCohortManager.generateKellyAuditReport(openPos.cohortId || activeCohortId).catch(() => {});
          }, 0);
        }
      });

      console.log(
        `[KrakenFuturesBroker] [CIERRE REAL] Posición #${openPos.id} (${side}) cerrada: ${closeReason} @ $${acc.exitPrice} ` +
        `| bruto ${acc.grossPnl} | comisiones ${acc.feeUsd} | neto ${acc.netPnl} USD (${acc.source}).`
      );
    }

    return openRows.length;
  }

  public async closePosition(symbol: string, closeReason: string = 'NORMAL_CLOSE'): Promise<ExecutionResult> {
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
        closeReason,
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
      const closeSize = formatKrakenRealOrderSize(symbol, Math.abs(pos.size), pos.entryPrice, Math.abs(pos.size) < 1);
      const endpoint = '/sendorder';
      const reasonTag = closeReason.toLowerCase().replace(/[^a-z0-9_]/g, '_');
      const closeClientOid = `close_${reasonTag}_${Date.now()}`.substring(0, 100);
      const payload = {
        orderType: 'mkt',
        symbol: mappedSymbol,
        side: oppositeSide,
        size: closeSize,
        reduceOnly: true,
        cliOrdId: closeClientOid
      };

      console.log(`[KrakenFuturesBroker] Cerrando posición con orden de reducción (${closeReason}):`, payload);
      const res = await this.sendSignedRequest('POST', endpoint, payload);

      // Cerrar registro en PostgreSQL + actualizar cohorte activa con los fills reales del exchange
      try {
        await this.persistRealClose(symbol, {
          closeReason,
          fallbackExitPrice: await this.estimateMarketExitPrice(symbol, res),
          fallbackExitFeeRate: KrakenFuturesBroker.TAKER_FEE_RATE,
        });
      } catch (dbCloseErr: any) {
        console.warn(`[KrakenFuturesBroker] [REAL] Aviso al registrar cierre en DB/cohorte: ${dbCloseErr.message || dbCloseErr}`);
      }

      // Cancelar exclusivamente las órdenes protectoras individuales de esta posición
      const protection = PositionProtectionManager.getInstance().getProtection(symbol);
      if (protection) {
        await this.cancelProtectiveOrders(symbol, {
          slOrderId: protection.slOrderId,
          tpOrderId: protection.tpOrderId
        });
      }
      await PositionProtectionManager.getInstance().onPositionClosed(symbol, this);
      await CooldownManager.getInstance().recordFullClosure({
        exchange: 'kraken',
        symbol,
        positionId: typeof protection?.positionId === 'number' ? protection.positionId : null,
        closeReason,
        closedAt: Date.now()
      });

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
   * Consulta una orden por su clientOid idempotente o orderId.
   */
  public async getOrderByClientOid(symbol: string, clientOid: string, orderId?: string): Promise<OrderQueryInfo | null> {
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

    // Sólo endpoints verificados contra la API real: /fills (ejecutada) y /openorders (viva en el libro).
    // /orders/status no devuelve órdenes ya ejecutadas, por eso no se usa.
    const matches = (o: { cliOrdId?: string; order_id?: string; orderId?: string }) =>
      (!!clientOid && o.cliOrdId === clientOid) || (!!orderId && (o.order_id === orderId || o.orderId === orderId));

    try {
      console.log(`[KrakenFuturesBroker] Consultando estado de orden ${clientOid || orderId} (fills / openorders)...`);
      const fill = await this.findFillsForOrder(clientOid, orderId);
      if (fill) {
        // La ejecución puede ser parcial: si además sigue viva en el libro, se informa como parcial.
        const open = (await this.getOpenOrders(symbol)).find((o) => matches(o as any));
        const filledFully = !open;
        const fillsRes = await this.sendSignedRequest('GET', '/fills');
        const anyFill = (fillsRes?.fills || []).find((f: any) => matches(f));
        return {
          orderId: anyFill?.order_id || orderId || clientOid,
          clientOid: anyFill?.cliOrdId || clientOid,
          symbol: anyFill?.symbol || symbol,
          state: filledFully ? 'filled' : 'partiallyfilled',
          status: filledFully ? 'filled' : 'partiallyfilled',
          price: fill.avgPrice.toString(),
          priceAvg: fill.avgPrice.toString(),
          size: fill.size.toString()
        };
      }

      const open = (await this.getOpenOrders(symbol)).find((o) => matches(o as any));
      if (open) {
        return {
          orderId: open.orderId,
          clientOid: open.cliOrdId || clientOid,
          symbol: open.symbol,
          state: 'open',
          status: 'open',
          price: (open.limitPrice ?? open.stopPrice)?.toString(),
          priceAvg: undefined,
          size: undefined
        };
      }

      return null;
    } catch (err: any) {
      // Error de red/API: se propaga para que el llamador no lo confunda con "orden inexistente".
      console.warn(`[KrakenFuturesBroker] No se pudo consultar la orden ${clientOid || orderId}: ${err.message}`);
      throw err;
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
    const slOrderType = request.slOrderType || 'STOP_LIMIT';
    const tpOrderType = request.tpOrderType || 'LIMIT_POST_ONLY';
    const slLimitPrice =
      request.stopLoss && request.stopLoss > 0
        ? request.slLimitPrice ||
          (oppositeSide === 'sell'
            ? Number((request.stopLoss * (1 - KrakenFuturesBroker.SL_STOP_LIMIT_OFFSET_PCT)).toFixed(2))
            : Number((request.stopLoss * (1 + KrakenFuturesBroker.SL_STOP_LIMIT_OFFSET_PCT)).toFixed(2)))
        : undefined;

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
          orderType: slOrderType,
          price: request.stopLoss.toString(),
          limitPrice: slLimitPrice?.toString(),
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
          orderType: tpOrderType,
          reduceOnly: true,
          postOnly: tpOrderType === 'LIMIT_POST_ONLY',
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

      console.log(`[KrakenFuturesBroker] [PAPER TRADING] Órdenes protectoras P2 configuradas: SL=${request.stopLoss} (${slOrderType}, limit=${slLimitPrice ?? 'N/A'}), TP=${request.takeProfit} (${tpOrderType}) -> Estado: ${status}`);

      return {
        success: true,
        status,
        slOrderId,
        tpOrderId,
        slOrderType,
        tpOrderType,
        slLimitPrice
      };
    }

    // MODO REAL
    let slOrderId: string | undefined;
    let tpOrderId: string | undefined;
    const errors: string[] = [];
    const realContractCount = formatKrakenRealOrderSize(
      request.symbol,
      contractCount,
      request.stopLoss || request.takeProfit || 1,
      contractCount > 0 && contractCount < 1
    );
    const snappedStopLoss = request.stopLoss ? formatKrakenRealPrice(request.symbol, request.stopLoss) : 0;
    const snappedSlLimit = slLimitPrice ? formatKrakenRealPrice(request.symbol, slLimitPrice) : undefined;
    const snappedTakeProfit = request.takeProfit ? formatKrakenRealPrice(request.symbol, request.takeProfit) : 0;

    // 1. Colocar orden Stop-Limit reduce-only en Kraken Futures (offset contra slippage extremo)
    if (snappedStopLoss > 0) {
      try {
        const slPayload = this.buildRealStopLossPayload(
          mappedSymbol,
          oppositeSide,
          realContractCount,
          snappedStopLoss,
          slClientOid,
          slOrderType === 'STOP_LIMIT' ? snappedSlLimit : undefined
        );
        console.log(`[KrakenFuturesBroker] [REAL] Enviando Stop-Limit reduce-only a Kraken Futures:`, JSON.stringify(slPayload));
        const res = await this.sendSignedRequest('POST', '/sendorder', slPayload);
        if (!res?.sendStatus || (res.sendStatus.status !== 'placed' && res.sendStatus.status !== 'filled')) {
          errors.push(`Stop Loss rechazado o no confirmado por Kraken: ${res?.sendStatus?.status || 'SIN_RESPUESTA'}`);
        } else {
          slOrderId = res.sendStatus.order_id || slClientOid;
        }
      } catch (err: any) {
        errors.push(`Fallo al enviar Stop Loss: ${err.message || err}`);
      }
    }

    // 2. Colocar orden Take Profit pasivo Post-Only reduce-only (Maker 0.02%) en Kraken Futures
    if (snappedTakeProfit > 0) {
      try {
        const tpPayload: Record<string, any> =
          tpOrderType === 'LIMIT_POST_ONLY'
            ? {
                orderType: 'post',
                symbol: mappedSymbol,
                side: oppositeSide,
                size: realContractCount,
                limitPrice: snappedTakeProfit,
                reduceOnly: request.tpReduceOnly ?? true,
                cliOrdId: tpClientOid
              }
            : {
                orderType: 'take_profit',
                symbol: mappedSymbol,
                side: oppositeSide,
                size: realContractCount,
                stopPrice: snappedTakeProfit,
                reduceOnly: request.tpReduceOnly ?? true,
                triggerSignal: 'mark',
                cliOrdId: tpClientOid
              };
        console.log(`[KrakenFuturesBroker] [REAL] Enviando Take Profit ${tpOrderType} reduce-only a Kraken Futures:`, JSON.stringify(tpPayload));
        const res = await this.sendSignedRequest('POST', '/sendorder', tpPayload);
        if (!res?.sendStatus || (res.sendStatus.status !== 'placed' && res.sendStatus.status !== 'filled')) {
          errors.push(`Take Profit rechazado o no confirmado por Kraken: ${res?.sendStatus?.status || 'SIN_RESPUESTA'}`);
        } else {
          tpOrderId = res.sendStatus.order_id || tpClientOid;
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
      slOrderType,
      tpOrderType,
      slLimitPrice,
      error: errors.length > 0 ? errors.join('; ') : undefined
    };
  }

  /**
   * Cancela una orden individual en Kraken Futures mediante su order_id o cliOrdId.
   * Evita tocar órdenes manuales u órdenes de otras estrategias.
   */
  /**
   * Payload de Stop reduce-only para Kraken Futures (compartido por la colocación inicial y el reemplazo del SL).
   */
  private buildRealStopLossPayload(
    mappedSymbol: string,
    oppositeSide: 'buy' | 'sell',
    size: number,
    stopPrice: number,
    cliOrdId: string,
    limitPrice?: number
  ): Record<string, any> {
    const payload: Record<string, any> = {
      orderType: 'stp',
      symbol: mappedSymbol,
      side: oppositeSide,
      size,
      stopPrice,
      reduceOnly: true,
      triggerSignal: 'mark',
      cliOrdId: cliOrdId.substring(0, 100)
    };
    if (limitPrice && limitPrice > 0) {
      payload.limitPrice = limitPrice;
    }
    return payload;
  }

  /**
   * Suma todos los fills de Kraken asociados a una orden (por cliOrdId u order_id).
   * Devuelve null si no hay ninguno. Lanza excepción si /fills no responde.
   */
  private async findFillsForOrder(
    clientOrderId?: string,
    orderId?: string
  ): Promise<{ size: number; avgPrice: number } | null> {
    const fillsRes = await this.sendSignedRequest('GET', '/fills');
    const matches: any[] = (fillsRes?.fills || []).filter(
      (f: any) =>
        (clientOrderId && f.cliOrdId === clientOrderId) ||
        (orderId && f.order_id === orderId)
    );
    if (matches.length === 0) return null;

    let size = 0;
    let notional = 0;
    for (const f of matches) {
      const s = parseFloat(f.size || '0');
      const p = parseFloat(f.price || '0');
      if (s > 0 && p > 0) {
        size += s;
        notional += s * p;
      }
    }
    if (size <= 0) return null;
    return { size: Number(size.toFixed(8)), avgPrice: Number((notional / size).toFixed(2)) };
  }

  /**
   * Resume los fills reales de una posición: entrada (por cliOrdId de la orden de entrada) y todas las salidas
   * (fills del lado opuesto desde la apertura, incluidas parciales, SL/TP nativos, time-stop y cierres a mercado).
   * Sólo en modo real; en paper devuelve null. Lanza excepción si /fills falla.
   * Limitación: /fills devuelve los últimos 100 fills, suficiente para posiciones intradía.
   */
  public async summarizePositionFills(params: {
    symbol: string;
    side: 'LONG' | 'SHORT';
    openedAtMs: number;
    entryClientOid?: string | null;
    slOrderId?: string | null;
    tpOrderId?: string | null;
  }): Promise<PositionFillSummary | null> {
    if (!this.isReal()) return null;

    const mappedSymbol = mapKrakenSymbol(params.symbol).toUpperCase();
    const res = await this.sendSignedRequest('GET', '/fills');
    if (!res || !Array.isArray(res.fills)) {
      throw new Error('Respuesta de Kraken /fills malformada o sin campo fills');
    }
    const symbolFills = res.fills
      .filter((f: any) => String(f.symbol || '').toUpperCase() === mappedSymbol)
      .map((f: any) => ({ ...f, _ts: new Date(f.fillTime).getTime() }))
      .sort((a: any, b: any) => a._ts - b._ts);

    const entrySide = params.side === 'LONG' ? 'buy' : 'sell';
    const exitSide = params.side === 'LONG' ? 'sell' : 'buy';
    // Margen de 5 s: openedAt se fija al persistir la posición, justo después del fill de entrada.
    const since = params.openedAtMs - 5000;

    const entryFills = params.entryClientOid
      ? symbolFills.filter((f: any) => f.cliOrdId === params.entryClientOid)
      : symbolFills.filter((f: any) => f.side === entrySide && f._ts >= since - 55000 && f._ts <= params.openedAtMs + 5000);
    const exitFills = symbolFills.filter((f: any) => f.side === exitSide && f._ts >= since);

    return {
      entry: aggregateFills(entryFills),
      exit: aggregateFills(exitFills),
      exitReason: inferExitReason(exitFills[exitFills.length - 1], {
        slOrderId: params.slOrderId,
        tpOrderId: params.tpOrderId,
      }),
    };
  }

  /**
   * Cancela una orden y devuelve el resultado real informado por Kraken (cancelStatus.status),
   * en lugar de asumir éxito con result=success.
   */
  private async cancelOrderDetailed(
    orderIdOrClientOid: string,
    fallbackClientOid?: string
  ): Promise<'CANCELLED' | 'NOT_FOUND' | 'FILLED' | 'FAILED'> {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderIdOrClientOid);
    const payload: Record<string, string> = isUuid
      ? { order_id: orderIdOrClientOid }
      : { cliOrdId: (fallbackClientOid || orderIdOrClientOid).substring(0, 100) };
    try {
      const res = await this.sendSignedRequest('POST', '/cancelorder', payload);
      const status = String(res?.cancelStatus?.status || res?.sendStatus?.status || res?.status || '').toLowerCase();
      if (status === 'cancelled') return 'CANCELLED';
      if (status === 'filled') return 'FILLED';
      if (status === 'notfound' || status === 'alreadycancelled') return 'NOT_FOUND';
      console.warn(`[KrakenFuturesBroker] Respuesta de cancelación no concluyente para ${orderIdOrClientOid}: ${JSON.stringify(res)}`);
      return 'FAILED';
    } catch (err: any) {
      const msg = String(err?.message || err);
      if (msg.includes('notFound') || msg.includes('order_not_found')) return 'NOT_FOUND';
      console.error(`[KrakenFuturesBroker] Error al cancelar ${orderIdOrClientOid}: ${msg}`);
      return 'FAILED';
    }
  }

  /**
   * Lista las órdenes abiertas (incluidas las stop/take-profit pendientes de disparo).
   * Lanza excepción si la consulta falla, para que el llamador no confunda error de red con "sin órdenes".
   */
  public async getOpenOrders(symbol?: string): Promise<Array<{
    orderId: string;
    cliOrdId?: string;
    symbol: string;
    side?: string;
    orderType?: string;
    status?: string;
    stopPrice?: number;
    limitPrice?: number;
    reduceOnly?: boolean;
  }>> {
    const mappedSymbol = symbol ? mapKrakenSymbol(symbol).toUpperCase() : undefined;

    if (!this.isReal()) {
      return Array.from(this.simOrders.values())
        .filter((o: any) => String(o.status || 'open').toLowerCase() === 'open')
        .filter((o: any) => !mappedSymbol || String(o.symbol || '').toUpperCase() === mappedSymbol)
        .map((o: any) => ({
          orderId: o.orderId,
          cliOrdId: o.cliOrdId,
          symbol: o.symbol,
          orderType: o.orderType,
          status: 'open',
          stopPrice: o.price !== undefined ? parseFloat(o.price) : undefined,
          limitPrice: o.limitPrice !== undefined ? parseFloat(o.limitPrice) : undefined,
          reduceOnly: o.reduceOnly
        }));
    }

    const res = await this.sendSignedRequest('GET', '/openorders');
    if (!res || !Array.isArray(res.openOrders)) {
      throw new Error('Respuesta de Kraken /openorders malformada o sin campo openOrders');
    }
    return res.openOrders
      .filter((o: any) => !mappedSymbol || String(o.symbol || '').toUpperCase() === mappedSymbol)
      .map((o: any) => ({
        orderId: o.order_id,
        cliOrdId: o.cliOrdId,
        symbol: o.symbol,
        side: o.side,
        orderType: o.orderType,
        status: o.status,
        stopPrice: o.stopPrice !== undefined ? parseFloat(o.stopPrice) : undefined,
        limitPrice: o.limitPrice !== undefined ? parseFloat(o.limitPrice) : undefined,
        reduceOnly: o.reduceOnly
      }));
  }

  /**
   * Mueve el Stop Loss en el exchange: primero coloca el nuevo stop reduce-only y, sólo si Kraken lo acepta,
   * cancela el anterior. Así nunca hay un intervalo sin stop. Si la colocación falla, el stop anterior se conserva.
   */
  public async replaceStopLossOrder(params: {
    symbol: string;
    side: 'LONG' | 'SHORT';
    size: number;
    newStopLoss: number;
    oldSlOrderId?: string;
    clientOidBase: string;
  }): Promise<{ success: boolean; slOrderId?: string; stopPrice?: number; oldCancelled?: boolean; error?: string }> {
    const mappedSymbol = mapKrakenSymbol(params.symbol);
    const oppositeSide: 'buy' | 'sell' = params.side === 'LONG' ? 'sell' : 'buy';
    const newCliOrdId = `sl_${params.clientOidBase}_r${Date.now()}`.substring(0, 100);
    const rawLimit = oppositeSide === 'sell'
      ? params.newStopLoss * (1 - KrakenFuturesBroker.SL_STOP_LIMIT_OFFSET_PCT)
      : params.newStopLoss * (1 + KrakenFuturesBroker.SL_STOP_LIMIT_OFFSET_PCT);

    if (!this.isReal()) {
      const slOrderId = `sl_sim_${params.clientOidBase}_r${Date.now()}`;
      this.simOrders.set(slOrderId, {
        orderId: slOrderId,
        cliOrdId: newCliOrdId,
        symbol: mappedSymbol,
        status: 'open',
        orderType: 'STOP_LIMIT',
        price: params.newStopLoss.toString(),
        limitPrice: Number(rawLimit.toFixed(2)).toString(),
        size: params.size.toString()
      });
      if (params.oldSlOrderId) {
        this.simOrders.delete(params.oldSlOrderId);
      }
      const simPos = this.simPositions.get(mappedSymbol);
      if (simPos) {
        simPos.stopLoss = params.newStopLoss;
        simPos.slOrderId = slOrderId;
      }
      return { success: true, slOrderId, stopPrice: params.newStopLoss, oldCancelled: true };
    }

    const size = formatKrakenRealOrderSize(params.symbol, params.size, params.newStopLoss, params.size > 0 && params.size < 1);
    const stopPrice = formatKrakenRealPrice(params.symbol, params.newStopLoss);
    const limitPrice = formatKrakenRealPrice(params.symbol, rawLimit);
    const payload = this.buildRealStopLossPayload(mappedSymbol, oppositeSide, size, stopPrice, newCliOrdId, limitPrice);

    let slOrderId: string | undefined;
    try {
      console.log(`[KrakenFuturesBroker] [REAL] Reemplazando Stop Loss en Kraken (nuevo stop primero):`, JSON.stringify(payload));
      const res = await this.sendSignedRequest('POST', '/sendorder', payload);
      const st = res?.sendStatus?.status;
      if (st !== 'placed' && st !== 'filled') {
        return { success: false, error: `Nuevo Stop Loss rechazado por Kraken: ${st || 'SIN_RESPUESTA'}` };
      }
      slOrderId = res.sendStatus.order_id || newCliOrdId;
    } catch (err: any) {
      return { success: false, error: `Fallo al enviar nuevo Stop Loss: ${err.message || err}` };
    }

    let oldCancelled = true;
    if (params.oldSlOrderId) {
      const outcome = await this.cancelOrderDetailed(params.oldSlOrderId);
      oldCancelled = outcome === 'CANCELLED' || outcome === 'NOT_FOUND';
      if (!oldCancelled) {
        console.warn(
          `[KrakenFuturesBroker] Stop Loss anterior ${params.oldSlOrderId} no se pudo cancelar (${outcome}). ` +
          `Queda un stop reduce-only adicional; no puede abrir posición contraria.`
        );
      }
    }

    return { success: true, slOrderId, stopPrice, oldCancelled };
  }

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

/**
 * PnL no realizado de una cuenta flex (multi-collateral) de Kraken Futures:
 * `totalUnrealized`, o `pnl + unrealizedFunding`, o el legado `unrealizedPnl`.
 */
export function krakenFlexUnrealizedPnl(flex: any): number {
  const num = (v: any) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
  };
  const total = num(flex?.totalUnrealized);
  if (total !== null) return total;
  const pnl = num(flex?.pnl);
  const funding = num(flex?.unrealizedFunding);
  if (pnl !== null || funding !== null) return (pnl ?? 0) + (funding ?? 0);
  return num(flex?.unrealizedPnl) ?? 0;
}

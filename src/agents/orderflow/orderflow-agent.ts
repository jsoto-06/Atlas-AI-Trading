/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAgent } from '../base-agent.ts';
import { AgentName, AgentAssessment } from '../../types.ts';
import { OrderFlowAnalystOutput, CVDSlopeType, OpenInterestTrendType } from './types.ts';
import { MarketDataFactory } from '../../providers/market-data-factory.ts';
import { UnifiedOrderBook, UnifiedTicker } from '../../providers/types.ts';
import { db } from '../../db/index.ts';
import { marketTickers } from '../../db/schema.ts';
import { eq, desc, lt } from 'drizzle-orm';

interface MemoryCacheEntry {
  orderBook: UnifiedOrderBook;
  ticker: UnifiedTicker;
  timestamp: number;
}

/**
 * Agente de Flujo de Órdenes e Inteligencia de Microestructura (Order Flow Agent).
 * Opera en modo Fast-Loop procesando el flujo de transacciones, desequilibrios en el DOM,
 * Cumulative Volume Delta (CVD) y la dinámica del Open Interest (Interés Abierto)
 * para detectar trampas de mercado (Stop Hunting, Fake Outs) en milisegundos.
 * Totalmente desacoplado de exchanges concretos mediante MarketDataFactory.
 */
export class OrderFlowAgent extends BaseAgent {
  public readonly name: AgentName = 'OrderFlow';
  public readonly isFastLoop: boolean = true;

  private memoryCache: Map<string, MemoryCacheEntry> = new Map();
  private prevHoldingAmounts: Map<string, { amount: number; timestamp: number }> = new Map();
  private readonly CACHE_TTL_MS = 30000;

  /**
   * Poda los registros antiguos de la tabla de tickers para evitar un crecimiento ilimitado de la base de datos.
   */
  private async pruneOldTickers(): Promise<void> {
    try {
      const retentionCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      await db
        .delete(marketTickers)
        .where(lt(marketTickers.timestamp, retentionCutoff));
    } catch (error) {
      console.error(`[OrderFlowAgent] Error al podar registros históricos de market_tickers:`, error);
    }
  }

  /**
   * Ejecuta la confluencia analítica del Agente de Flujo de Órdenes de manera determinista y rápida.
   */
  public async analyze(symbol: string, timeframe: string): Promise<void> {
    const provider = MarketDataFactory.getProvider();
    console.log(`[OrderFlowAgent] Analizando microestructura con proveedor ${provider.exchange.toUpperCase()} para ${symbol} en ${timeframe}...`);
    const now = Date.now();

    let orderBook: UnifiedOrderBook;
    let ticker: UnifiedTicker;
    let isFreshFetch = false;

    // 1. Intentar recuperar desde caché de memoria o llamar al proveedor unificado
    const cached = this.memoryCache.get(symbol);
    if (cached && (now - cached.timestamp < this.CACHE_TTL_MS)) {
      orderBook = cached.orderBook;
      ticker = cached.ticker;
      isFreshFetch = false;
    } else {
      try {
        [orderBook, ticker] = await Promise.all([
          provider.getOrderBook(symbol, 50),
          provider.getTicker(symbol)
        ]);
        this.memoryCache.set(symbol, {
          orderBook,
          ticker,
          timestamp: now
        });
        isFreshFetch = true;
      } catch (error: any) {
        console.error(`[OrderFlowAgent] Error crítico al obtener datos de ${provider.exchange}:`, error);

        const assessment: AgentAssessment = {
          agentName: this.name,
          timestamp: Date.now(),
          score: 0,
          confidence: 0,
          data: { 
            dataSource: 'UNAVAILABLE',
            exchange: provider.exchange,
            error: error instanceof Error ? error.message : String(error)
          },
          justification: `El agente OrderFlow no pudo recuperar datos de profundidad y ticker en tiempo real de ${provider.exchange.toUpperCase()}.`
        };

        this.blackboard.writeAssessment(symbol, timeframe, assessment);
        return;
      }
    }

    // 2. Validación estricta de estado de validación (stale, crossed book, etc.)
    if (orderBook.metadata.validationStatus !== 'VALID' || ticker.metadata.validationStatus !== 'VALID') {
      const status = orderBook.metadata.validationStatus !== 'VALID'
        ? orderBook.metadata.validationStatus
        : ticker.metadata.validationStatus;
      console.warn(`[OrderFlowAgent] Datos no válidos recibidos de ${provider.exchange}: ${status}`);

      const assessment: AgentAssessment = {
        agentName: this.name,
        timestamp: Date.now(),
        score: 0,
        confidence: 0,
        data: {
          dataSource: status === 'ERROR' || status === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'INVALID_DATA',
          validationStatus: status,
          metadata: orderBook.metadata,
          error: `Rechazado por validación de seguridad: ${status}`
        },
        justification: `El agente OrderFlow rechazó los datos de ${provider.exchange.toUpperCase()} debido a estado de validación: ${status}.`
      };

      this.blackboard.writeAssessment(symbol, timeframe, assessment);
      return;
    }

    // 3. Validación de datos insuficientes (mínimo 5 niveles en DOM)
    const asks = orderBook.asks || [];
    const bids = orderBook.bids || [];

    if (asks.length < 5 || bids.length < 5) {
      console.warn(`[OrderFlowAgent] Datos insuficientes de profundidad en el DOM para ${symbol}. Asks: ${asks.length}, Bids: ${bids.length}`);

      const assessment: AgentAssessment = {
        agentName: this.name,
        timestamp: Date.now(),
        score: 0,
        confidence: 0,
        data: { 
          dataSource: 'INSUFFICIENT_DATA',
          asksCount: asks.length,
          bidsCount: bids.length,
          metadata: orderBook.metadata
        },
        justification: `El agente OrderFlow no tiene profundidad suficiente en el libro de órdenes de ${provider.exchange.toUpperCase()} (mínimo 5 niveles requeridos).`
      };

      this.blackboard.writeAssessment(symbol, timeframe, assessment);
      return;
    }

    // 4. Procesar métricas en base a datos reales del libro de órdenes y el ticker
    const lastPrice = ticker.price;
    if (isNaN(lastPrice) || lastPrice <= 0) {
      console.error(`[OrderFlowAgent] Precio actual inválido para ${symbol}: ${ticker.price}`);
      const assessment: AgentAssessment = {
        agentName: this.name,
        timestamp: Date.now(),
        score: 0,
        confidence: 0,
        data: { 
          dataSource: 'UNAVAILABLE',
          metadata: ticker.metadata,
          error: `Precio actual inválido o no disponible para ${symbol}`
        } as any,
        justification: `El agente OrderFlow no pudo proceder debido a que el precio de mercado no es válido o es menor o igual a cero (${ticker.price}).`
      };
      this.blackboard.writeAssessment(symbol, timeframe, assessment);
      return;
    }

    // Calcular confianza dinámica basada en la presencia de campos del ticker
    let confianza = 0.95;
    const fieldsSourced = {
      fundingRate: 'REAL' as 'REAL' | 'DEFAULT',
      bidSz: 'REAL' as 'REAL' | 'DEFAULT',
      askSz: 'REAL' as 'REAL' | 'DEFAULT',
      holdingAmount: 'REAL' as 'REAL' | 'DEFAULT',
    };

    const fundingRate = ticker.fundingRate ?? 0;
    if (ticker.fundingRate === undefined || isNaN(ticker.fundingRate)) {
      fieldsSourced.fundingRate = 'DEFAULT';
      confianza -= 0.15;
    }

    const bidSize = bids[0] ? bids[0][1] : 1.0;
    const askSize = asks[0] ? asks[0][1] : 1.0;

    const currentHoldingAmount = ticker.openInterest ?? 0;
    if (ticker.openInterest === undefined || isNaN(ticker.openInterest) || ticker.openInterest === 0) {
      fieldsSourced.holdingAmount = 'DEFAULT';
      confianza -= 0.15;
    }

    confianza = Math.max(0.1, Math.min(0.95, parseFloat(confianza.toFixed(2))));

    // Calcular DOM Liquidity Ratio: Suma de la profundidad total bids vs asks
    let totalBidVolume = 0;
    let totalAskVolume = 0;
    bids.forEach((b) => totalBidVolume += b[1]);
    asks.forEach((a) => totalAskVolume += a[1]);

    const domLiquidityRatio = totalAskVolume > 0 ? Number((totalBidVolume / totalAskVolume).toFixed(2)) : 1.0;

    // Calcular Imbalance Ratio de los primeros 10 niveles del DOM
    let bidVolumeClose = 0;
    let askVolumeClose = 0;
    for (let i = 0; i < Math.min(10, bids.length, asks.length); i++) {
      bidVolumeClose += bids[i][1];
      askVolumeClose += asks[i][1];
    }
    const imbalanceRatio = askVolumeClose > 0 ? Number((bidVolumeClose / askVolumeClose).toFixed(2)) : 1.0;

    // Calcular Point of Control (POC) de Liquidez Real
    let maxVolume = 0;
    let precioPOC = lastPrice;
    let volumenPOC = 0;

    bids.forEach((b) => {
      const vol = b[1];
      if (vol > maxVolume) {
        maxVolume = vol;
        precioPOC = b[0];
        volumenPOC = vol;
      }
    });
    asks.forEach((a) => {
      const vol = a[1];
      if (vol > maxVolume) {
        maxVolume = vol;
        precioPOC = a[0];
        volumenPOC = vol;
      }
    });

    const skewRatio = Number((bidSize / Math.max(0.0001, askSize)).toFixed(2));

    // Persistir lectura si fue obtenida de red
    if (isFreshFetch) {
      try {
        await db.insert(marketTickers).values({
          symbol,
          lastPrice: lastPrice.toString(),
          holdingAmount: currentHoldingAmount.toString(),
          fundingRate: fundingRate.toString(),
        });
      } catch (insertError) {
        // Log silencioso si DB no está activa
      }

      if (Math.random() < 0.10) {
        this.pruneOldTickers().catch(() => {});
      }
    }

    // Tendencia de Open Interest
    let openInterestTrend: OpenInterestTrendType = 'FLAT';
    let prevOI = this.prevHoldingAmounts.get(symbol);

    if (!prevOI) {
      try {
        const records = await db
          .select()
          .from(marketTickers)
          .where(eq(marketTickers.symbol, symbol))
          .orderBy(desc(marketTickers.timestamp))
          .limit(2);

        if (records.length >= 2) {
          prevOI = {
            amount: parseFloat(records[1].holdingAmount),
            timestamp: records[1].timestamp.getTime()
          };
          this.prevHoldingAmounts.set(symbol, prevOI);
        }
      } catch (dbError) {
        // Fallback
      }
    }

    if (prevOI && prevOI.amount > 0) {
      const pctChange = ((currentHoldingAmount - prevOI.amount) / prevOI.amount) * 100;
      if (pctChange > 0.02) openInterestTrend = 'UPWARD';
      else if (pctChange < -0.02) openInterestTrend = 'DOWNWARD';
    }
    this.prevHoldingAmounts.set(symbol, { amount: currentHoldingAmount, timestamp: now });

    // Delta volumen acumulado estimado
    const deltaVolume = Math.round((totalBidVolume - totalAskVolume) * lastPrice * 0.01);

    let cvdSlope: CVDSlopeType = 'NEUTRAL';
    if (deltaVolume > 50000) cvdSlope = 'ACCUMULATING';
    else if (deltaVolume < -50000) cvdSlope = 'DISTRIBUTING';

    const stopHuntingDetected = openInterestTrend === 'DOWNWARD' && (imbalanceRatio > 2.0 || imbalanceRatio < 0.5);

    // Score consolidado (-100 a +100)
    let scoreFlow = 0;
    if (cvdSlope === 'ACCUMULATING') scoreFlow += 30;
    else if (cvdSlope === 'DISTRIBUTING') scoreFlow -= 30;

    if (imbalanceRatio > 1.25) scoreFlow += 20;
    else if (imbalanceRatio < 0.8) scoreFlow -= 20;

    if (openInterestTrend === 'UPWARD') {
      if (deltaVolume > 0) scoreFlow += 30;
      else scoreFlow -= 30;
    } else if (openInterestTrend === 'DOWNWARD') {
      if (deltaVolume > 0) scoreFlow += 10;
      else scoreFlow -= 10;
    }

    if (domLiquidityRatio > 1.2) scoreFlow += 15;
    else if (domLiquidityRatio < 0.8) scoreFlow -= 15;

    if (stopHuntingDetected) {
      scoreFlow = Math.round(scoreFlow * 0.5);
    }

    const scoreConsolidado = Math.max(-100, Math.min(100, scoreFlow));

    let justificacion = `Análisis de Microestructura Real (${provider.exchange.toUpperCase()}) Finalizado. `;
    if (cvdSlope === 'ACCUMULATING') {
      justificacion += `Se detecta acumulación en el CVD (Delta neto estimado: $${deltaVolume.toLocaleString()}). `;
    } else if (cvdSlope === 'DISTRIBUTING') {
      justificacion += `Se observa distribución en el CVD (Delta neto estimado: $${deltaVolume.toLocaleString()}). `;
    } else {
      justificacion += `El CVD se mantiene balanceado. `;
    }

    justificacion += `El Open Interest presenta tendencia ${openInterestTrend === 'UPWARD' ? 'alcista' : openInterestTrend === 'DOWNWARD' ? 'bajista' : 'lateral'} (OI actual: ${currentHoldingAmount.toFixed(2)}). `;
    justificacion += `DOM presenta un ratio de profundidad total de ${domLiquidityRatio} y un imbalance a corto plazo de ${imbalanceRatio}. `;
    justificacion += `Tasa de financiación real: ${(fundingRate * 100).toFixed(4)}%. `;

    if (stopHuntingDetected) {
      justificacion += `¡ALERTA! Detectado posible barrido de liquidez y Stop Hunting (caída del OI con desequilibrio del libro). `;
    }

    const output: OrderFlowAnalystOutput = {
      simbolo: symbol,
      temporalidad: timeframe,
      timestamp: Date.now(),
      imbalanceRatio,
      cvdSlope,
      deltaVolume,
      openInterestTrend,
      fundingRate,
      pocVolume: { precioPOC, volumenPOC },
      domLiquidityRatio,
      stopHuntingDetected,
      skewRatio,
      scoreConsolidado,
      confianza,
      justificacionConsolidada: justificacion,
      dataSource: isFreshFetch ? `${provider.exchange.toUpperCase()}_REALTIME` : `${provider.exchange.toUpperCase()}_CACHED`,
      fieldsSourced,
      metadata: orderBook.metadata
    };

    const assessment: AgentAssessment = {
      agentName: this.name,
      timestamp: Date.now(),
      score: scoreConsolidado,
      confidence: confianza,
      data: output,
      justification: justificacion
    };

    this.blackboard.writeAssessment(symbol, timeframe, assessment);
    console.log(`[OrderFlowAgent] Registro exitoso en Blackboard para ${symbol}:${timeframe} con score: ${scoreConsolidado} (${provider.exchange})`);
  }
}

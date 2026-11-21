/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ExchangeId,
  MarketDataMetadata,
  MarketDataValidationStatus,
  UnifiedCandle,
  OrderBookLevel,
  IMarketDataProvider,
  UnifiedCandlesResult,
  UnifiedTicker,
  UnifiedOrderBook,
  UnifiedSpreadInfo,
  UnifiedLiquidationPool
} from './types.ts';

export abstract class BaseMarketDataProvider implements IMarketDataProvider {
  public abstract readonly exchange: ExchangeId;

  // Umbrales de obsolescencia (Stale Data Limits)
  protected readonly MAX_TICKER_AGE_MS = 30000;      // 30 segundos
  protected readonly MAX_ORDERBOOK_AGE_MS = 20000;   // 20 segundos
  protected readonly MAX_CANDLE_AGE_MULTIPLIER = 2.5; // 2.5 veces la duración de la vela

  /**
   * Valida la compatibilidad del símbolo solicitado.
   */
  protected validateSymbol(symbol: string): { valid: boolean; clean: string; error?: string } {
    if (!symbol || typeof symbol !== 'string' || symbol.trim() === '') {
      return { valid: false, clean: '', error: 'Símbolo vacío o no definido.' };
    }
    const clean = symbol.trim().toUpperCase();
    if (!clean.includes('BTC') && !clean.includes('XBT') && !clean.includes('ETH') && !clean.includes('SOL')) {
      return { valid: false, clean, error: `Símbolo no soportado por el ecosistema: ${clean}` };
    }
    return { valid: true, clean };
  }

  /**
   * Valida la temporalidad de velas solicitada.
   */
  protected validateTimeframe(timeframe: string): { valid: boolean; normalized: string; ms: number; error?: string } {
    const tf = (timeframe || '').toLowerCase().trim();
    const map: Record<string, number> = {
      '1m': 60000,
      '5m': 300000,
      '15m': 900000,
      '30m': 1800000,
      '1h': 3600000,
      '4h': 14400000,
      '1d': 86400000
    };

    if (!map[tf]) {
      return { valid: false, normalized: tf, ms: 0, error: `Temporalidad no soportada: '${timeframe}'. Soportadas: 1m, 5m, 15m, 30m, 1h, 4h, 1d` };
    }

    return { valid: true, normalized: tf, ms: map[tf] };
  }

  /**
   * Genera el objeto de metadatos forenses con cálculo automático de antigüedad y estatus.
   */
  protected createMetadata(
    symbol: string,
    rawSymbol: string,
    source: string,
    timestamp: number,
    initialStatus: MarketDataValidationStatus,
    maxAllowedAgeMs: number = this.MAX_TICKER_AGE_MS,
    errors: string[] = []
  ): MarketDataMetadata {
    const now = Date.now();
    const ageMs = Math.max(0, now - timestamp);
    let status = initialStatus;

    if (status === 'VALID' && ageMs > maxAllowedAgeMs) {
      status = 'STALE';
      errors.push(`Dato obsoleto detectado: Antigüedad de ${ageMs}ms supera el límite permitido de ${maxAllowedAgeMs}ms.`);
    }

    return {
      exchange: this.exchange,
      symbol,
      rawSymbol,
      source,
      timestamp,
      fetchedAt: now,
      ageMs,
      validationStatus: status,
      validationErrors: errors.length > 0 ? errors : undefined
    };
  }

  /**
   * Valida exhaustivamente un libro de órdenes L2.
   * Verifica:
   * 1. Cantidad mínima de niveles (minDepth).
   * 2. Precios positivos y coherentes.
   * 3. Libro no cruzado (bestBid < bestAsk).
   * 4. Ordenamiento monotónico estricto.
   */
  protected validateOrderBookLevels(
    bids: OrderBookLevel[],
    asks: OrderBookLevel[],
    minDepth: number = 3
  ): { status: MarketDataValidationStatus; errors: string[] } {
    const errors: string[] = [];

    if (!Array.isArray(bids) || !Array.isArray(asks)) {
      return { status: 'INCOMPLETE', errors: ['El libro de órdenes no contiene arreglos válidos de bids o asks.'] };
    }

    if (bids.length < minDepth || asks.length < minDepth) {
      return {
        status: 'INCOMPLETE',
        errors: [`Profundidad insuficiente en libro L2: Bids (${bids.length}) o Asks (${asks.length}) menor al mínimo requerido (${minDepth}).`]
      };
    }

    const bestBid = bids[0][0];
    const bestAsk = asks[0][0];

    if (isNaN(bestBid) || isNaN(bestAsk) || bestBid <= 0 || bestAsk <= 0) {
      return { status: 'INCOMPLETE', errors: [`Mejor bid (${bestBid}) o ask (${bestAsk}) inválido o menor a cero.`] };
    }

    if (bestBid >= bestAsk) {
      return {
        status: 'CROSSED_BOOK',
        errors: [`Libro de órdenes cruzado o bloqueado: Mejor Bid ($${bestBid}) >= Mejor Ask ($${bestAsk}). Posible fallo de liquidez o datos inconsistentes.`]
      };
    }

    // Verificar ordenamiento descendente de bids
    for (let i = 1; i < Math.min(10, bids.length); i++) {
      if (bids[i][0] > bids[i - 1][0]) {
        return {
          status: 'INCOMPLETE',
          errors: [`Bids no están ordenados descendentemente en índice ${i}: ${bids[i][0]} > ${bids[i - 1][0]}`]
        };
      }
    }

    // Verificar ordenamiento ascendente de asks
    for (let i = 1; i < Math.min(10, asks.length); i++) {
      if (asks[i][0] < asks[i - 1][0]) {
        return {
          status: 'INCOMPLETE',
          errors: [`Asks no están ordenados ascendentemente en índice ${i}: ${asks[i][0]} < ${asks[i - 1][0]}`]
        };
      }
    }

    return { status: 'VALID', errors: [] };
  }

  /**
   * Valida la secuencia de velas OHLCV.
   */
  protected validateCandlesSequence(
    candles: UnifiedCandle[],
    timeframeMs: number
  ): { status: MarketDataValidationStatus; errors: string[] } {
    const errors: string[] = [];

    if (!Array.isArray(candles) || candles.length === 0) {
      return { status: 'INCOMPLETE', errors: ['Secuencia de velas vacía.'] };
    }

    const lastCandle = candles[candles.length - 1];
    const maxAgeAllowed = timeframeMs * this.MAX_CANDLE_AGE_MULTIPLIER;
    const now = Date.now();
    const ageMs = now - lastCandle.timestamp;

    if (ageMs > maxAgeAllowed) {
      errors.push(`Última vela recibida (${new Date(lastCandle.timestamp).toISOString()}) tiene una antigüedad de ${Math.round(ageMs / 1000)}s, superando el umbral de ${Math.round(maxAgeAllowed / 1000)}s.`);
      return { status: 'STALE', errors };
    }

    return { status: 'VALID', errors: [] };
  }

  public abstract getCandles(symbol: string, timeframe: string, limit?: number): Promise<UnifiedCandlesResult>;
  public abstract getTicker(symbol: string): Promise<UnifiedTicker>;
  public abstract getOrderBook(symbol: string, limit?: number): Promise<UnifiedOrderBook>;
  public abstract getSpread(symbol: string): Promise<UnifiedSpreadInfo>;
  public abstract getLiquidations(symbol: string): Promise<UnifiedLiquidationPool>;
  public abstract getHistoricalCandles(symbol: string, timeframe: string, startTime: number, endTime: number): Promise<UnifiedCandle[]>;
}

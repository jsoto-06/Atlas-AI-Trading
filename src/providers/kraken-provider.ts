/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseMarketDataProvider } from './base-provider.ts';
import {
  ExchangeId,
  UnifiedCandle,
  UnifiedCandlesResult,
  UnifiedTicker,
  UnifiedOrderBook,
  UnifiedSpreadInfo,
  UnifiedLiquidationPool,
  OrderBookLevel
} from './types.ts';
import { mapKrakenSymbol } from '../execution/brokers/kraken-utils.ts';

/**
 * Adaptador oficial de datos de mercado para Kraken Futures.
 * Consume endpoints oficiales de Kraken Derivatives v3 / Charts v1 sin llamadas cruzadas.
 */
export class KrakenMarketDataProvider extends BaseMarketDataProvider {
  public readonly exchange: ExchangeId = 'kraken';

  private readonly BASE_DERIVATIVES_URL = 'https://futures.kraken.com/derivatives/api/v3';
  private readonly BASE_CHARTS_URL = 'https://futures.kraken.com/api/charts/v1/trade';

  /**
   * Mapea un símbolo universal a la nomenclatura de contratos perpetuos de Kraken Futures.
   */
  public getNativeSymbol(symbol: string): string {
    return mapKrakenSymbol(symbol);
  }

  /**
   * Mapea temporalidad canónica a la resolución aceptada por la API de charts de Kraken.
   */
  private mapTimeframe(tf: string): string {
    const clean = tf.toLowerCase().trim();
    const allowed = ['1m', '5m', '15m', '30m', '1h', '4h', '1d'];
    return allowed.includes(clean) ? clean : '15m';
  }

  /**
   * Obtiene velas de Kraken Futures (`/api/charts/v1/trade/{symbol}/{resolution}`).
   */
  public async getCandles(symbol: string, timeframe: string, limit: number = 100): Promise<UnifiedCandlesResult> {
    const symCheck = this.validateSymbol(symbol);
    if (!symCheck.valid) {
      const meta = this.createMetadata(symbol, symbol, this.BASE_CHARTS_URL, Date.now(), 'INVALID_SYMBOL', 0, [symCheck.error!]);
      return { symbol, timeframe, candles: [], metadata: meta };
    }

    const tfCheck = this.validateTimeframe(timeframe);
    if (!tfCheck.valid) {
      const meta = this.createMetadata(symbol, this.getNativeSymbol(symbol), this.BASE_CHARTS_URL, Date.now(), 'INVALID_TIMEFRAME', 0, [tfCheck.error!]);
      return { symbol, timeframe, candles: [], metadata: meta };
    }

    const nativeSymbol = this.getNativeSymbol(symbol);
    const nativeTf = this.mapTimeframe(timeframe);
    const url = `${this.BASE_CHARTS_URL}/${nativeSymbol}/${nativeTf}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);

    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} al consultar velas de Kraken Futures`);
      }

      const json = await res.json();
      if (!json.candles || !Array.isArray(json.candles) || json.candles.length === 0) {
        const meta = this.createMetadata(symbol, nativeSymbol, url, Date.now(), 'INCOMPLETE', tfCheck.ms, ['Respuesta sin velas de Kraken.']);
        return { symbol, timeframe, candles: [], metadata: meta };
      }

      // Convertir a UnifiedCandle y ordenar cronológicamente
      const allCandles: UnifiedCandle[] = json.candles.map((c: any) => ({
        timestamp: parseInt(c.time, 10),
        open: parseFloat(c.open),
        high: parseFloat(c.high),
        low: parseFloat(c.low),
        close: parseFloat(c.close),
        volume: parseFloat(c.volume || '0')
      })).sort((a: UnifiedCandle, b: UnifiedCandle) => a.timestamp - b.timestamp);

      // Recortar al límite solicitado
      const selected = allCandles.slice(-limit);
      const validation = this.validateCandlesSequence(selected, tfCheck.ms);
      const lastTs = selected[selected.length - 1]?.timestamp || Date.now();

      const metadata = this.createMetadata(
        symbol,
        nativeSymbol,
        url,
        lastTs,
        validation.status,
        tfCheck.ms * this.MAX_CANDLE_AGE_MULTIPLIER,
        validation.errors
      );

      return {
        symbol,
        timeframe,
        candles: selected,
        metadata
      };
    } catch (err: any) {
      clearTimeout(timeoutId);
      const meta = this.createMetadata(
        symbol,
        nativeSymbol,
        url,
        Date.now(),
        'ERROR',
        0,
        [`Error de red o API al obtener velas de Kraken: ${err.message || err}`]
      );
      return { symbol, timeframe, candles: [], metadata: meta };
    }
  }

  /**
   * Obtiene Ticker oficial en vivo de Kraken Futures (`/derivatives/api/v3/tickers`).
   */
  public async getTicker(symbol: string): Promise<UnifiedTicker> {
    const nativeSymbol = this.getNativeSymbol(symbol);
    const url = `${this.BASE_DERIVATIVES_URL}/tickers`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (!res.ok) throw new Error(`HTTP ${res.status} al consultar tickers de Kraken`);
      const json = await res.json();

      if (!json.tickers || !Array.isArray(json.tickers)) {
        throw new Error('Estructura de respuesta inválida en tickers de Kraken Futures');
      }

      const t = json.tickers.find((item: any) => item.symbol?.toUpperCase() === nativeSymbol.toUpperCase());
      if (!t) {
        throw new Error(`Contrato ${nativeSymbol} no localizado en lista de tickers de Kraken Futures`);
      }

      const price = parseFloat(t.last || t.markPrice || '0');
      const markPrice = parseFloat(t.markPrice || t.last || '0');
      const bid = parseFloat(t.bid || t.last || '0');
      const ask = parseFloat(t.ask || t.last || '0');
      const spread = Math.max(0, ask - bid);
      const spreadPct = bid > 0 ? (spread / bid) : 0;
      const high24h = parseFloat(t.high24h || t.last || '0');
      const low24h = parseFloat(t.low24h || t.last || '0');
      const volume24h = parseFloat(t.vol24h || t.volume || '0');
      const openInterest = t.openInterest !== undefined ? parseFloat(t.openInterest) : undefined;
      const fundingRate = t.fundingRate !== undefined ? parseFloat(t.fundingRate) : undefined;
      let tickerTs = Date.now();
      if (t.lastTime) {
        tickerTs = typeof t.lastTime === 'number' ? t.lastTime : new Date(t.lastTime).getTime();
      } else if (t.lastUpdateTimestamp) {
        tickerTs = typeof t.lastUpdateTimestamp === 'number' ? t.lastUpdateTimestamp : new Date(t.lastUpdateTimestamp).getTime();
      } else if (t.time) {
        tickerTs = typeof t.time === 'number' ? t.time : new Date(t.time).getTime();
      }

      const metadata = this.createMetadata(
        symbol,
        nativeSymbol,
        url,
        tickerTs,
        'VALID',
        this.MAX_TICKER_AGE_MS
      );

      return {
        symbol,
        price,
        markPrice,
        bid,
        ask,
        spread,
        spreadPct,
        high24h,
        low24h,
        volume24h,
        openInterest,
        fundingRate,
        metadata
      };
    } catch (err: any) {
      clearTimeout(timeoutId);
      const meta = this.createMetadata(symbol, nativeSymbol, url, Date.now(), 'ERROR', 0, [err.message || String(err)]);
      return {
        symbol,
        price: 0,
        bid: 0,
        ask: 0,
        spread: 0,
        spreadPct: 0,
        high24h: 0,
        low24h: 0,
        volume24h: 0,
        metadata: meta
      };
    }
  }

  /**
   * Obtiene y normaliza el libro de órdenes L2 de Kraken Futures (`/derivatives/api/v3/orderbook`).
   * NOTA DE ARQUITECTURA: Kraken retorna los bids ordenados ascendentemente (precio menor a mayor).
   * Este adaptador normaliza e invierte los bids para garantizar el contrato canónico (mejor bid primero).
   */
  public async getOrderBook(symbol: string, limit: number = 50): Promise<UnifiedOrderBook> {
    const nativeSymbol = this.getNativeSymbol(symbol);
    const url = `${this.BASE_DERIVATIVES_URL}/orderbook?symbol=${nativeSymbol}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (!res.ok) throw new Error(`HTTP ${res.status} al consultar orderbook de Kraken`);
      const json = await res.json();

      const rawBids = json.orderBook?.bids || [];
      const rawAsks = json.orderBook?.asks || [];

      // Parsear niveles
      const parsedBids: OrderBookLevel[] = rawBids.map((b: any[]) => [parseFloat(b[0]), parseFloat(b[1])]);
      const parsedAsks: OrderBookLevel[] = rawAsks.map((a: any[]) => [parseFloat(a[0]), parseFloat(a[1])]);

      // CRITICAL NORMALIZATION: Kraken returns bids ascending (e.g. $1 ... $60,000).
      // We sort bids DESCENDING (highest price first = best bid)
      parsedBids.sort((a, b) => b[0] - a[0]);

      // Asks sorted ASCENDING (lowest price first = best ask)
      parsedAsks.sort((a, b) => a[0] - b[0]);

      const slicedBids = parsedBids.slice(0, limit);
      const slicedAsks = parsedAsks.slice(0, limit);

      const validation = this.validateOrderBookLevels(slicedBids, slicedAsks, 3);
      const bestBid = slicedBids[0]?.[0] || 0;
      const bestAsk = slicedAsks[0]?.[0] || 0;
      const spread = Math.max(0, bestAsk - bestBid);
      const spreadPct = bestBid > 0 ? (spread / bestBid) : 0;
      const serverTime = json.serverTime ? new Date(json.serverTime).getTime() : Date.now();

      const metadata = this.createMetadata(
        symbol,
        nativeSymbol,
        url,
        serverTime,
        validation.status,
        this.MAX_ORDERBOOK_AGE_MS,
        validation.errors
      );

      return {
        symbol,
        bids: slicedBids,
        asks: slicedAsks,
        bestBid,
        bestAsk,
        spread,
        spreadPct,
        metadata
      };
    } catch (err: any) {
      clearTimeout(timeoutId);
      const meta = this.createMetadata(symbol, nativeSymbol, url, Date.now(), 'ERROR', 0, [err.message || String(err)]);
      return {
        symbol,
        bids: [],
        asks: [],
        bestBid: 0,
        bestAsk: 0,
        spread: 0,
        spreadPct: 0,
        metadata: meta
      };
    }
  }

  /**
   * Obtiene spread normalizado a partir de los mejores niveles de libro.
   */
  public async getSpread(symbol: string): Promise<UnifiedSpreadInfo> {
    const ob = await this.getOrderBook(symbol, 5);
    return {
      symbol,
      spread: ob.spread,
      spreadPct: ob.spreadPct,
      bestBid: ob.bestBid,
      bestAsk: ob.bestAsk,
      metadata: ob.metadata
    };
  }

  /**
   * Declara explícitamente la indisponibilidad de piscinas de liquidación en Kraken Futures.
   * REGLA ARQUITECTÓNICA: Jamás invoca Bitget ni inventa números simulados silenciosamente.
   */
  public async getLiquidations(symbol: string): Promise<UnifiedLiquidationPool> {
    const nativeSymbol = this.getNativeSymbol(symbol);
    const meta = this.createMetadata(
      symbol,
      nativeSymbol,
      'https://futures.kraken.com/derivatives/api/v3',
      Date.now(),
      'UNAVAILABLE',
      0,
      ['Kraken Futures public REST API does not provide a native liquidation heatmap feed.']
    );

    return {
      symbol,
      isAvailable: false,
      unavailabilityReason: 'Kraken Futures no proporciona endpoint nativo de piscinas de liquidación en su API REST pública.',
      longLiquidationZones: [],
      shortLiquidationZones: [],
      metadata: meta
    };
  }

  /**
   * Velas históricas de Kraken para backtesting / análisis de largo plazo.
   */
  public async getHistoricalCandles(
    symbol: string,
    timeframe: string,
    startTime: number,
    endTime: number
  ): Promise<UnifiedCandle[]> {
    const res = await this.getCandles(symbol, timeframe, 2000);
    return res.candles.filter(c => c.timestamp >= startTime && c.timestamp <= endTime);
  }
}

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
  OrderBookLevel,
  LiquidationZone
} from './types.ts';
import { mapSymbol, getProductType, mapTimeframeToGranularity } from '../execution/brokers/bitget-utils.ts';

/**
 * Adaptador oficial de datos de mercado para Bitget Futures.
 * Consume endpoints oficiales de Bitget v2 REST API (USDT-FUTURES).
 */
export class BitgetMarketDataProvider extends BaseMarketDataProvider {
  public readonly exchange: ExchangeId = 'bitget';

  private readonly BASE_API_URL = 'https://api.bitget.com/api/v2/mix/market';

  /**
   * Mapea un símbolo universal a la nomenclatura de mercado de Bitget Futures (ej. "BTC/USDT" -> "BTCUSDT").
   */
  public getNativeSymbol(symbol: string): string {
    const clean = symbol.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    if (clean.includes('BTC') || clean.includes('XBT')) return 'BTCUSDT';
    if (clean.includes('ETH')) return 'ETHUSDT';
    if (clean.includes('SOL')) return 'SOLUSDT';
    if (!clean.endsWith('USDT') && !clean.endsWith('USDC')) return `${clean}USDT`;
    return clean;
  }

  private getProductType(): string {
    return getProductType();
  }

  /**
   * Obtiene velas OHLCV de Bitget Futures (`/api/v2/mix/market/candles`).
   */
  public async getCandles(symbol: string, timeframe: string, limit: number = 100): Promise<UnifiedCandlesResult> {
    const symCheck = this.validateSymbol(symbol);
    if (!symCheck.valid) {
      const meta = this.createMetadata(symbol, symbol, this.BASE_API_URL, Date.now(), 'INVALID_SYMBOL', 0, [symCheck.error!]);
      return { symbol, timeframe, candles: [], metadata: meta };
    }

    const tfCheck = this.validateTimeframe(timeframe);
    if (!tfCheck.valid) {
      const meta = this.createMetadata(symbol, this.getNativeSymbol(symbol), this.BASE_API_URL, Date.now(), 'INVALID_TIMEFRAME', 0, [tfCheck.error!]);
      return { symbol, timeframe, candles: [], metadata: meta };
    }

    const nativeSymbol = this.getNativeSymbol(symbol);
    const productType = this.getProductType();
    const granularity = mapTimeframeToGranularity(timeframe);
    const clampedLimit = Math.min(1000, Math.max(10, limit));
    const url = `${this.BASE_API_URL}/candles?symbol=${nativeSymbol}&productType=${productType}&granularity=${granularity}&limit=${clampedLimit}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);

    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (!res.ok) throw new Error(`HTTP ${res.status} al consultar velas de Bitget`);
      const json = await res.json();

      if (json.code !== '00000' || !Array.isArray(json.data) || json.data.length === 0) {
        const meta = this.createMetadata(symbol, nativeSymbol, url, Date.now(), 'INCOMPLETE', tfCheck.ms, [json.msg || 'Sin velas devueltas']);
        return { symbol, timeframe, candles: [], metadata: meta };
      }

      // Bitget retorna: [timestamp, open, high, low, close, volume, ...]
      const candles: UnifiedCandle[] = json.data.map((item: any[]) => ({
        timestamp: parseInt(item[0], 10),
        open: parseFloat(item[1]),
        high: parseFloat(item[2]),
        low: parseFloat(item[3]),
        close: parseFloat(item[4]),
        volume: parseFloat(item[5] || '0')
      })).sort((a: UnifiedCandle, b: UnifiedCandle) => a.timestamp - b.timestamp);

      const validation = this.validateCandlesSequence(candles, tfCheck.ms);
      const lastTs = candles[candles.length - 1]?.timestamp || Date.now();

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
        candles,
        metadata
      };
    } catch (err: any) {
      clearTimeout(timeoutId);
      const meta = this.createMetadata(symbol, nativeSymbol, url, Date.now(), 'ERROR', 0, [err.message || String(err)]);
      return { symbol, timeframe, candles: [], metadata: meta };
    }
  }

  /**
   * Obtiene Ticker oficial en vivo de Bitget Futures (`/api/v2/mix/market/ticker`).
   */
  public async getTicker(symbol: string): Promise<UnifiedTicker> {
    const nativeSymbol = this.getNativeSymbol(symbol);
    const productType = this.getProductType();
    const url = `${this.BASE_API_URL}/ticker?symbol=${nativeSymbol}&productType=${productType}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (!res.ok) throw new Error(`HTTP ${res.status} al consultar ticker de Bitget`);
      const json = await res.json();

      if (json.code !== '00000' || !Array.isArray(json.data) || json.data.length === 0) {
        throw new Error(`Bitget ticker error: ${json.msg || 'Sin datos de ticker'}`);
      }

      const t = json.data[0];
      const price = parseFloat(t.lastPr || '0');
      const bid = parseFloat(t.bidPr || t.lastPr || '0');
      const ask = parseFloat(t.askPr || t.lastPr || '0');
      const spread = Math.max(0, ask - bid);
      const spreadPct = bid > 0 ? (spread / bid) : 0;
      const high24h = parseFloat(t.high24h || t.lastPr || '0');
      const low24h = parseFloat(t.low24h || t.lastPr || '0');
      const volume24h = parseFloat(t.baseVolume || t.usdtVolume || '0');
      const openInterest = t.holdingAmount ? parseFloat(t.holdingAmount) : undefined;
      const fundingRate = t.fundingRate ? parseFloat(t.fundingRate) : undefined;
      const tickerTs = t.ts ? parseInt(t.ts, 10) : Date.now();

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
        markPrice: t.markPrice ? parseFloat(t.markPrice) : price,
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
   * Obtiene y normaliza el libro de órdenes L2 de Bitget Futures (`/api/v2/mix/market/merge-depth`).
   */
  public async getOrderBook(symbol: string, limit: number = 50): Promise<UnifiedOrderBook> {
    const nativeSymbol = this.getNativeSymbol(symbol);
    const productType = this.getProductType();
    const clampedLimit = Math.min(100, Math.max(5, limit));
    const url = `${this.BASE_API_URL}/merge-depth?symbol=${nativeSymbol}&productType=${productType}&limit=${clampedLimit}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (!res.ok) throw new Error(`HTTP ${res.status} al consultar profundidad de Bitget`);
      const json = await res.json();

      if (json.code !== '00000' || !json.data) {
        throw new Error(`Bitget depth API error: ${json.msg || json.code}`);
      }

      const rawBids = json.data.bids || [];
      const rawAsks = json.data.asks || [];

      // Bitget bids vienen ordenados descendente; asks ascendente
      const bids: OrderBookLevel[] = rawBids.map((b: any[]) => [parseFloat(b[0]), parseFloat(b[1])]);
      const asks: OrderBookLevel[] = rawAsks.map((a: any[]) => [parseFloat(a[0]), parseFloat(a[1])]);

      const validation = this.validateOrderBookLevels(bids, asks, 3);
      const bestBid = bids[0]?.[0] || 0;
      const bestAsk = asks[0]?.[0] || 0;
      const spread = Math.max(0, bestAsk - bestBid);
      const spreadPct = bestBid > 0 ? (spread / bestBid) : 0;
      const bookTs = json.data.ts ? parseInt(json.data.ts, 10) : Date.now();

      const metadata = this.createMetadata(
        symbol,
        nativeSymbol,
        url,
        bookTs,
        validation.status,
        this.MAX_ORDERBOOK_AGE_MS,
        validation.errors
      );

      return {
        symbol,
        bids,
        asks,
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
   * Obtiene piscinas de liquidación deducidas de la densidad de órdenes del libro profundo de Bitget.
   */
  public async getLiquidations(symbol: string): Promise<UnifiedLiquidationPool> {
    const nativeSymbol = this.getNativeSymbol(symbol);
    const ob = await this.getOrderBook(symbol, 50);

    if (ob.metadata.validationStatus !== 'VALID' || ob.bids.length === 0 || ob.asks.length === 0) {
      const meta = this.createMetadata(
        symbol,
        nativeSymbol,
        ob.metadata.source,
        Date.now(),
        'INCOMPLETE',
        0,
        ['Libro L2 de Bitget no disponible para estimar piscinas de liquidación.']
      );
      return {
        symbol,
        isAvailable: false,
        unavailabilityReason: 'Profundidad de Bitget insuficiente para estimación de liquidaciones.',
        longLiquidationZones: [],
        shortLiquidationZones: [],
        metadata: meta
      };
    }

    // Identificar zonas de acumulación en bids (zonas de riesgo para Longs en caídas)
    const longZones: LiquidationZone[] = [];
    const shortZones: LiquidationZone[] = [];

    // Bids -> Soporte / Liquidación de Longs si se rompen
    for (let i = 0; i < Math.min(20, ob.bids.length); i += 5) {
      const chunk = ob.bids.slice(i, i + 5);
      if (chunk.length > 0) {
        const pMin = Math.min(...chunk.map(c => c[0]));
        const pMax = Math.max(...chunk.map(c => c[0]));
        const volUsd = chunk.reduce((sum, c) => sum + (c[0] * c[1]), 0);
        longZones.push({
          priceMin: pMin,
          priceMax: pMax,
          estimatedVolUsd: Math.round(volUsd),
          intensity: Math.min(100, Math.round(volUsd / 10000))
        });
      }
    }

    // Asks -> Resistencia / Liquidación de Shorts si se superan
    for (let i = 0; i < Math.min(20, ob.asks.length); i += 5) {
      const chunk = ob.asks.slice(i, i + 5);
      if (chunk.length > 0) {
        const pMin = Math.min(...chunk.map(c => c[0]));
        const pMax = Math.max(...chunk.map(c => c[0]));
        const volUsd = chunk.reduce((sum, c) => sum + (c[0] * c[1]), 0);
        shortZones.push({
          priceMin: pMin,
          priceMax: pMax,
          estimatedVolUsd: Math.round(volUsd),
          intensity: Math.min(100, Math.round(volUsd / 10000))
        });
      }
    }

    const meta = this.createMetadata(
      symbol,
      nativeSymbol,
      ob.metadata.source,
      ob.metadata.timestamp,
      'VALID',
      this.MAX_ORDERBOOK_AGE_MS
    );

    return {
      symbol,
      isAvailable: true,
      longLiquidationZones: longZones,
      shortLiquidationZones: shortZones,
      metadata: meta
    };
  }

  /**
   * Obtiene velas históricas con paginación para backtests de Bitget.
   */
  public async getHistoricalCandles(
    symbol: string,
    timeframe: string,
    startTime: number,
    endTime: number
  ): Promise<UnifiedCandle[]> {
    const clean = symbol.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    let candleSymbol = clean;
    if (clean.includes('BTC') || clean.includes('XBT')) candleSymbol = 'BTCUSDT';
    else if (clean.includes('ETH')) candleSymbol = 'ETHUSDT';
    else if (clean.includes('SOL')) candleSymbol = 'SOLUSDT';
    else if (!candleSymbol.endsWith('USDT') && !candleSymbol.endsWith('USDC')) candleSymbol = `${candleSymbol}USDT`;

    const productType = 'USDT-FUTURES';
    const granularity = mapTimeframeToGranularity(timeframe);
    const granularityMs = timeframe.toLowerCase() === '1h' ? 3600000 : 900000;

    let allCandles: UnifiedCandle[] = [];
    let currentEnd = endTime;
    let page = 0;
    // /candles sólo cubre el pasado reciente (~30 días en 15m). Cuando deja de devolver velas antes de
    // cubrir el rango, se continúa con /history-candles (200 velas por página) desde ese punto hacia atrás.
    let useHistory = false;
    const MAX_PAGES = 300;

    while (currentEnd > startTime && page < MAX_PAGES) {
      page++;
      const pageSize = useHistory ? 200 : 1000;
      const chunkStart = Math.max(startTime, currentEnd - (pageSize * granularityMs));
      const endpoint = useHistory ? 'history-candles' : 'candles';
      const url = `https://api.bitget.com/api/v2/mix/market/${endpoint}?symbol=${candleSymbol}&productType=${productType}&granularity=${granularity}&startTime=${chunkStart}&endTime=${currentEnd}&limit=${pageSize}`;

      let res: Response;
      try {
        res = await fetch(url);
      } catch (err: any) {
        throw new Error(`BACKTEST_DATA_ERROR: Error de red al solicitar velas históricas: ${err.message || err}`);
      }

      if (!res.ok) {
        throw new Error(`BACKTEST_DATA_ERROR: HTTP ${res.status} al solicitar velas de Bitget.`);
      }

      const json = await res.json();
      const rows = json.code === '00000' && Array.isArray(json.data) ? json.data : [];

      const pageCandles: UnifiedCandle[] = rows.map((item: any[]) => ({
        timestamp: parseInt(item[0], 10),
        open: parseFloat(item[1]),
        high: parseFloat(item[2]),
        low: parseFloat(item[3]),
        close: parseFloat(item[4]),
        volume: parseFloat(item[5] || '0')
      })).filter((c: UnifiedCandle) => c.timestamp >= startTime && c.timestamp <= endTime);

      if (pageCandles.length === 0) {
        if (!useHistory && json.code === '00000') {
          useHistory = true; // /candles agotado: seguir con el histórico
          continue;
        }
        if (allCandles.length === 0) {
          throw new Error(`BACKTEST_DATA_ERROR: Respuesta vacía o errónea de Bitget API (${json.msg || 'sin datos'}).`);
        }
        break;
      }

      allCandles = [...pageCandles, ...allCandles];

      const oldestInPage = Math.min(...pageCandles.map(c => c.timestamp));
      if (oldestInPage <= startTime || oldestInPage >= currentEnd) {
        break;
      }

      currentEnd = oldestInPage - 1;
    }

    // Deduplicar y ordenar ascendentemente
    const uniqueMap = new Map<number, UnifiedCandle>();
    for (const c of allCandles) {
      uniqueMap.set(c.timestamp, c);
    }
    const result = Array.from(uniqueMap.values()).sort((a, b) => a.timestamp - b.timestamp);

    if (result.length === 0) {
      throw new Error(`BACKTEST_DATA_ERROR: No se recuperaron velas válidas para el rango especificado.`);
    }

    return result;
  }
}

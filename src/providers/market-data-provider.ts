/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { MarketStateSnapshot } from '../types.ts';
import { db } from '../db/index.ts';
import { marketCandles } from '../db/schema.ts';
import { eq, and, gte, lte, asc } from 'drizzle-orm';
import { MarketDataFactory } from './market-data-factory.ts';
import { UnifiedCandle } from './types.ts';

export interface CandleData {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  timestamp: number;
}

export interface IMarketDataProvider {
  getCandles(symbol: string, timeframe: string, startTime: number, endTime: number): Promise<CandleData[]>;
  getTicker(symbol: string): Promise<MarketStateSnapshot>;
}

export class RealMarketDataProvider implements IMarketDataProvider {
  public async getCandles(symbol: string, timeframe: string, startTime: number, endTime: number): Promise<CandleData[]> {
    const provider = MarketDataFactory.getProvider();
    const unified = await provider.getHistoricalCandles(symbol, timeframe, startTime, endTime);
    return unified.map((c: UnifiedCandle) => ({
      timestamp: c.timestamp,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume
    }));
  }

  public async getTicker(symbol: string): Promise<MarketStateSnapshot> {
    const provider = MarketDataFactory.getProvider();
    const t = await provider.getTicker(symbol);
    return {
      symbol: t.symbol,
      price: t.price,
      volume24h: t.volume24h,
      high24h: t.high24h,
      low24h: t.low24h,
      timestamp: t.metadata.timestamp
    };
  }
}

export class HistoricalMarketDataProvider implements IMarketDataProvider {
  public async getCandles(symbol: string, timeframe: string, startTime: number, endTime: number): Promise<CandleData[]> {
    const granularityMs = timeframe.toLowerCase() === '1h' ? 3600000 : 900000;
    const expectedCount = Math.floor((endTime - startTime) / granularityMs);

    try {
      const rows = await db
        .select()
        .from(marketCandles)
        .where(
          and(
            eq(marketCandles.symbol, symbol),
            eq(marketCandles.timeframe, timeframe),
            gte(marketCandles.timestamp, new Date(startTime)),
            lte(marketCandles.timestamp, new Date(endTime))
          )
        )
        .orderBy(asc(marketCandles.timestamp));

      // Solo utilizar la base de datos si cubre al menos el 75% de las velas requeridas (mínimo 50)
      if (rows && rows.length >= Math.max(50, Math.floor(expectedCount * 0.75))) {
        return rows.map(r => ({
          open: parseFloat(r.open),
          high: parseFloat(r.high),
          low: parseFloat(r.low),
          close: parseFloat(r.close),
          volume: parseFloat(r.volume),
          timestamp: r.timestamp.getTime()
        }));
      }
    } catch (e) {
      // Fallback a API pública si DB no está disponible
    }

    const realProvider = new RealMarketDataProvider();
    return realProvider.getCandles(symbol, timeframe, startTime, endTime);
  }

  public async getTicker(symbol: string): Promise<MarketStateSnapshot> {
    const realProvider = new RealMarketDataProvider();
    return realProvider.getTicker(symbol);
  }
}

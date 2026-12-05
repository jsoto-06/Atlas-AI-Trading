/**
 * Datos públicos de Kraken Futures (solo GET, sin credenciales): ticker, velas de trade y de mark, funding.
 */
import type { Candle } from './features.ts';
import type { Ticker } from './variant-engine.ts';

const BASE = 'https://futures.kraken.com';

async function getJson(url: string, timeoutMs = 8000): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url.split('?')[0]}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

export interface FullTicker extends Ticker { relativeFundingRate: number }

export async function fetchTicker(): Promise<FullTicker> {
  const j = await getJson(`${BASE}/derivatives/api/v3/tickers/PF_XBTUSD`);
  const t = j?.ticker;
  if (!t || !(t.bid > 0) || !(t.ask > 0) || !(t.markPrice > 0)) throw new Error('ticker incompleto');
  return {
    bid: Number(t.bid), ask: Number(t.ask), last: Number(t.last), mark: Number(t.markPrice),
    lastTime: Date.parse(t.lastTime) || Date.now(), relativeFundingRate: Number(t.relativeFundingRate) || 0,
  };
}

export async function fetchCandles(kind: 'trade' | 'mark', resolution: '1m' | '15m', fromSec: number, toSec?: number): Promise<Candle[]> {
  const q = `from=${Math.floor(fromSec)}${toSec ? `&to=${Math.floor(toSec)}` : ''}`;
  const j = await getJson(`${BASE}/api/charts/v1/${kind}/PF_XBTUSD/${resolution}?${q}`);
  return (j?.candles || []).map((c: any) => ({ t: Number(c.time), o: +c.open, h: +c.high, l: +c.low, c: +c.close, v: +(c.volume || 0) }))
    .sort((a: Candle, b: Candle) => a.t - b.t);
}

/** Velas de 15m (trade) de los últimos `days` días, paginadas. */
export async function fetch15mHistory(days: number, nowMs = Date.now()): Promise<Candle[]> {
  const out = new Map<number, Candle>();
  const chunk = 5 * 86400; // 480 velas por petición
  for (let from = Math.floor(nowMs / 1000) - days * 86400; from < nowMs / 1000; from += chunk) {
    for (const c of await fetchCandles('trade', '15m', from, Math.min(from + chunk, Math.floor(nowMs / 1000)))) out.set(c.t, c);
  }
  return Array.from(out.values()).sort((a, b) => a.t - b.t);
}

/** Tasa de funding relativa (por hora) publicada para la hora `hourTs`, o null si aún no está. */
export async function fetchFundingRate(hourTs: number): Promise<number | null> {
  const j = await getJson(`${BASE}/derivatives/api/v4/historicalfundingrates?symbol=PF_XBTUSD`);
  const row = (j?.rates || []).find((r: any) => Date.parse(r.timestamp) === hourTs);
  return row ? Number(row.relativeFundingRate) : null;
}

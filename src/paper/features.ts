/**
 * Indicadores de los filtros B/D, calculados solo con velas de 15m CERRADAS (sin mirar al futuro).
 */
import { PAPER } from './config.ts';

export interface Candle { t: number; o: number; h: number; l: number; c: number; v: number }

/** Mismo ATR que el agente técnico real: EMA (k = 2/15) del True Range sobre una ventana de 100 velas. */
export function agentAtr(candles: Candle[], endIdx: number = candles.length - 1): number {
  const start = Math.max(0, endIdx - 99);
  let ema: number | null = null;
  const k = 2 / 15;
  for (let j = start + 1; j <= endIdx; j++) {
    const tr = Math.max(candles[j].h - candles[j].l, Math.abs(candles[j].h - candles[j - 1].c), Math.abs(candles[j].l - candles[j - 1].c));
    ema = ema === null ? tr : tr * k + ema * (1 - k);
  }
  return ema ?? 0;
}

/** Solo velas cuyo periodo ya terminó en `nowMs`. */
export function closedCandles(candles: Candle[], nowMs: number, periodMs = 15 * 60 * 1000): Candle[] {
  return candles.filter((c) => c.t + periodMs <= nowMs);
}

/** Volumen de la última vela cerrada / media de las `lookback` anteriores. null si no hay datos suficientes. */
export function relativeVolume(closed: Candle[], lookback: number = PAPER.relVolLookbackCandles): number | null {
  if (closed.length < lookback + 1) return null;
  const last = closed[closed.length - 1];
  const prev = closed.slice(-(lookback + 1), -1);
  const mean = prev.reduce((s, c) => s + c.v, 0) / prev.length;
  return mean > 0 ? last.v / mean : null;
}

/** Serie de ATR% (ATR del agente / cierre * 100) para cada vela cerrada con historial suficiente. */
export function atrPctSeries(closed: Candle[]): { t: number; atrPct: number }[] {
  const out: { t: number; atrPct: number }[] = [];
  for (let i = 20; i < closed.length; i++) {
    const atr = agentAtr(closed, i);
    if (closed[i].c > 0) out.push({ t: closed[i].t, atrPct: (atr / closed[i].c) * 100 });
  }
  return out;
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Mediana del ATR% de las velas cerradas de los últimos `days` días. Exige al menos 7 días de historia. */
export function rollingAtrPctMedian(closed: Candle[], nowMs: number, days: number = PAPER.atrMedianLookbackDays): number | null {
  const from = nowMs - days * 86400000;
  const series = atrPctSeries(closed).filter((p) => p.t >= from);
  if (series.length < 7 * 96) return null;
  return median(series.map((p) => p.atrPct));
}

export function inSession(tsMs: number): boolean {
  const h = new Date(tsMs).getUTCHours();
  return h >= PAPER.sessionStartUtcHour && h < PAPER.sessionEndUtcHour;
}

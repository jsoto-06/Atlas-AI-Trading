/**
 * Métricas de una variante a partir de sus operaciones cerradas (y la curva de equity por operación).
 */
import type { ClosedTrade } from './variant-engine.ts';

export interface Metrics {
  trades: number; wins: number; losses: number; winRatePct: number | null;
  netUsd: number; returnPct: number; profitFactor: number | null;
  expectancyR: number | null; sdR: number | null; tStat: number | null;
  maxDrawdownPct: number; feesUsd: number; fundingUsd: number; slippageUsd: number;
  avgMfeR: number | null; avgMaeR: number | null; avgDurationMin: number | null;
  pctReached1R: number | null; pctReached2R: number | null;
  liveExecutablePct: number | null;
  exits: Record<string, { n: number; avgR: number }>;
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const avg = (xs: number[]) => (xs.length ? sum(xs) / xs.length : null);
const r4 = (x: number | null) => (x === null ? null : Number(x.toFixed(4)));

export function computeMetrics(trades: ClosedTrade[], initialCapitalUsd: number): Metrics {
  const n = trades.length;
  const Rs = trades.map((t) => t.rMultiple);
  const mean = avg(Rs);
  const sd = n > 1 && mean !== null ? Math.sqrt(sum(Rs.map((r) => (r - mean) ** 2)) / (n - 1)) : null;
  const gw = sum(trades.filter((t) => t.netUsd > 0).map((t) => t.netUsd));
  const gl = -sum(trades.filter((t) => t.netUsd <= 0).map((t) => t.netUsd));
  let eq = initialCapitalUsd, peak = initialCapitalUsd, dd = 0;
  for (const t of [...trades].sort((a, b) => a.exitTime - b.exitTime)) {
    eq += t.netUsd; peak = Math.max(peak, eq); dd = Math.max(dd, (peak - eq) / peak);
  }
  const exits: Metrics['exits'] = {};
  for (const t of trades) {
    const e = (exits[t.exitReason] ??= { n: 0, avgR: 0 });
    e.avgR = (e.avgR * e.n + t.rMultiple) / (e.n + 1); e.n++;
  }
  for (const k of Object.keys(exits)) exits[k].avgR = Number(exits[k].avgR.toFixed(3));
  const netUsd = sum(trades.map((t) => t.netUsd));
  return {
    trades: n, wins: trades.filter((t) => t.netUsd > 0).length, losses: trades.filter((t) => t.netUsd <= 0).length,
    winRatePct: n ? Number(((trades.filter((t) => t.netUsd > 0).length / n) * 100).toFixed(1)) : null,
    netUsd: Number(netUsd.toFixed(2)), returnPct: Number(((netUsd / initialCapitalUsd) * 100).toFixed(2)),
    profitFactor: gl > 0 ? Number((gw / gl).toFixed(3)) : null,
    expectancyR: r4(mean), sdR: r4(sd), tStat: mean !== null && sd && n > 1 ? Number((mean / (sd / Math.sqrt(n))).toFixed(2)) : null,
    maxDrawdownPct: Number((dd * 100).toFixed(2)),
    feesUsd: Number(sum(trades.map((t) => t.feesUsd)).toFixed(4)),
    fundingUsd: Number(sum(trades.map((t) => t.fundingUsd)).toFixed(4)),
    slippageUsd: Number(sum(trades.map((t) => t.slippageUsd)).toFixed(4)),
    avgMfeR: r4(avg(trades.map((t) => t.mfeR))), avgMaeR: r4(avg(trades.map((t) => t.maeR))),
    avgDurationMin: avg(trades.map((t) => t.durationMin)) === null ? null : Math.round(avg(trades.map((t) => t.durationMin))!),
    pctReached1R: n ? Number(((trades.filter((t) => t.minsTo1R !== null).length / n) * 100).toFixed(1)) : null,
    pctReached2R: n ? Number(((trades.filter((t) => t.minsTo2R !== null).length / n) * 100).toFixed(1)) : null,
    liveExecutablePct: n ? Number(((trades.filter((t) => t.live?.executable).length / n) * 100).toFixed(1)) : null,
    exits,
  };
}

export function metricsBySide(trades: ClosedTrade[], initialCapitalUsd: number) {
  return {
    ALL: computeMetrics(trades, initialCapitalUsd),
    LONG: computeMetrics(trades.filter((t) => t.side === 'LONG'), initialCapitalUsd),
    SHORT: computeMetrics(trades.filter((t) => t.side === 'SHORT'), initialCapitalUsd),
    LIVE_EXECUTABLE_ONLY: computeMetrics(trades.filter((t) => t.live?.executable), initialCapitalUsd),
  };
}

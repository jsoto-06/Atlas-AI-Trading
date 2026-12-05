/**
 * Proceso PAPER de Atlas: observa las señales del bot real (solo lectura) y simula 4 variantes con datos públicos.
 * No contiene ni importa código capaz de enviar órdenes. Arranque:
 *   PAPER_TELEMETRY_URL=http://host:3002 TELEMETRY_READ_TOKEN=... PAPER_DATA_DIR=./paper-data npx tsx src/paper/main.ts
 */
import { PAPER, VARIANTS, allowedUrlPrefixes } from './config.ts';
import { installNetworkGuard } from './network-guard.ts';
import { assertSafeEnvironment } from './startup-guard.ts';
import { closedCandles, relativeVolume, rollingAtrPctMedian, agentAtr, inSession, type Candle } from './features.ts';
import { fetch15mHistory, fetchCandles, fetchFundingRate, fetchTicker, type FullTicker } from './market-feed.ts';
import { fetchObservedState } from './signal-source.ts';
import { VariantEngine, initialState, type Features } from './variant-engine.ts';
import { VariantStore, appendLog } from './store.ts';

assertSafeEnvironment();
const telemetryUrl = process.env.PAPER_TELEMETRY_URL || 'http://127.0.0.1:3002';
const readToken = process.env.TELEMETRY_READ_TOKEN || '';
const dataDir = process.env.PAPER_DATA_DIR || './paper-data';
if (!readToken) throw new Error('[PAPER] Falta TELEMETRY_READ_TOKEN (token de solo lectura).');
installNetworkGuard(allowedUrlPrefixes(telemetryUrl));

const stores = new Map(VARIANTS.map((v) => [v.id, new VariantStore(dataDir, v.id)]));
const engines = VARIANTS.map((rules) => {
  const store = stores.get(rules.id)!;
  const state = store.loadState() ?? initialState(rules.id);
  return new VariantEngine(rules, state, (e) => store.appendEvent(e));
});
const persist = () => engines.forEach((e) => stores.get(e.rules.id)!.saveState(e.state));

let candles15: Candle[] = [];
let lastTicker: FullTicker | null = null;
let lastAtr: number | null = null;
let lastMinuteCheck = Date.now() - 120000;
let lastFundingHour = Math.floor(Date.now() / 3600000) * 3600000;
const log = (entry: Record<string, unknown>) => appendLog(dataDir, entry);

async function refresh15m(): Promise<void> {
  candles15 = await fetch15mHistory(PAPER.atrMedianLookbackDays + 2);
  log({ msg: 'velas 15m actualizadas', n: candles15.length });
}

function features(now: number, signalTs: number): Features {
  const closed = closedCandles(candles15, now);
  const lastClosed = closed.length ? closed.length - 1 : -1;
  const atrPct = lastClosed > 20 ? (agentAtr(closed, lastClosed) / closed[lastClosed].c) * 100 : null;
  return { relVol: relativeVolume(closed), atrPct, atrPctMedian: rollingAtrPctMedian(closed, now), inSession: inSession(signalTs) };
}

async function tickerLoop(): Promise<void> {
  try {
    lastTicker = await fetchTicker();
    const now = Date.now();
    for (const e of engines) e.onTicker(lastTicker, now);
    persist();
  } catch (err: any) {
    log({ level: 'WARN', msg: 'ticker', err: String(err?.message || err) });
  }
}

async function signalLoop(): Promise<void> {
  try {
    const obs = await fetchObservedState(telemetryUrl, readToken);
    if (obs.atr) lastAtr = obs.atr;
    if (obs.signal && lastTicker) {
      const now = Date.now();
      const f = features(now, obs.signal.ts);
      for (const e of engines) e.onSignal(obs.signal, lastTicker, f, now);
      persist();
    }
  } catch (err: any) {
    log({ level: 'WARN', msg: 'telemetría no disponible (cobertura)', err: String(err?.message || err) });
  }
}

async function ladderLoop(): Promise<void> {
  try {
    const now = Date.now();
    if (engines.some((e) => e.state.position)) {
      const from = Math.floor(lastMinuteCheck / 1000) - 60;
      const [mark, trade] = await Promise.all([fetchCandles('mark', '1m', from), fetchCandles('trade', '1m', from)]);
      for (const e of engines) e.onMinuteCandles(mark, trade, now);
    }
    lastMinuteCheck = now;
    if (lastTicker) for (const e of engines) e.onLadderStep(lastTicker, lastAtr ?? undefined, now);
    // Funding: aplicar cada hora cerrada con la tasa publicada por Kraken
    const hour = Math.floor(now / 3600000) * 3600000;
    if (hour > lastFundingHour && engines.some((e) => e.state.position)) {
      const rate = (await fetchFundingRate(hour)) ?? lastTicker?.relativeFundingRate ?? 0;
      for (const e of engines) e.onFunding(hour, rate, lastTicker?.mark ?? 0);
    }
    if (hour > lastFundingHour) lastFundingHour = hour;
    persist();
  } catch (err: any) {
    log({ level: 'WARN', msg: 'ladder', err: String(err?.message || err) });
  }
}

async function main(): Promise<void> {
  log({ msg: 'PAPER arrancado', variants: VARIANTS.map((v) => v.id), capital: PAPER.initialCapitalUsd, riskPct: PAPER.riskPct });
  await refresh15m();
  await tickerLoop();
  setInterval(tickerLoop, PAPER.tickerPollMs);
  setInterval(signalLoop, PAPER.signalPollMs);
  setInterval(ladderLoop, PAPER.ladderStepMs);
  setInterval(() => refresh15m().catch((err) => log({ level: 'WARN', msg: 'velas 15m', err: String(err?.message || err) })), PAPER.candles15mRefreshMs);
  const stop = () => { persist(); log({ msg: 'PAPER detenido' }); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err) => { log({ level: 'ERROR', msg: 'arranque', err: String(err?.message || err) }); process.exit(1); });

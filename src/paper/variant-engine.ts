/**
 * Motor de una variante PAPER. Determinista: el tiempo y los datos de mercado se inyectan.
 * Una posición como máximo, 15 min de cooldown tras cada cierre, salidas idénticas al bot real (modo micro).
 * Nunca habla con un exchange: solo consume datos y emite eventos para el almacenamiento.
 */
import { PAPER, VariantRules } from './config.ts';
import { LadderState, ladderStep, newLadderState } from './ladder.ts';
import { LiveExecutability, liveExecutability, paperQuantity } from './sizing.ts';

export interface Ticker { bid: number; ask: number; last: number; mark: number; lastTime: number }
export interface Signal {
  id: string; // timestamp del RiskManager real (deduplicación)
  ts: number;
  side: 'BUY' | 'SELL';
  price: number;
  stopLoss: number;
  takeProfit: number;
  atr: number;
  supervisorScore: number;
  sessionMultiplier: number;
  liveRejection: string | null;
}
export interface Features { relVol: number | null; atrPct: number | null; atrPctMedian: number | null; inSession: boolean }

export interface PendingEntry { signal: Signal; side: 'LONG' | 'SHORT'; limit: number; placedAt: number; refLastTime: number; qty: number; features: Features; live: LiveExecutability }
export interface OpenPosition {
  signalId: string;
  side: 'LONG' | 'SHORT';
  qty: number;
  entryPrice: number;
  signalPrice: number;
  entryTime: number;
  stopLoss: number;
  takeProfit: number;
  ladder: LadderState;
  riskUsd: number;
  entryFeeUsd: number;
  fundingUsd: number;
  slippageUsd: number;
  slTriggeredAt: number | null; // stop-limit disparado pero sin llenar (gap más allá del límite)
  mfePrice: number;
  maePrice: number;
  t05: number | null; t1: number | null; t2: number | null;
  features: Features;
  live: LiveExecutability;
  exitAttempt: { reason: string; limit: number; placedAt: number; refLastTime: number } | null;
}
export interface VariantState {
  variant: VariantRules['id'];
  equityUsd: number;
  pending: PendingEntry | null;
  position: OpenPosition | null;
  cooldownUntil: number;
  lastSignalId: string | null;
  fundedHours: number[];
}

export type EngineEvent =
  | { type: 'SIGNAL'; variant: string; ts: number; signalId: string; side: string; accepted: boolean; reason: string; features: Features; live?: LiveExecutability }
  | { type: 'ENTRY'; variant: string; ts: number; signalId: string; side: string; price: number; qty: number }
  | { type: 'ENTRY_EXPIRED'; variant: string; ts: number; signalId: string }
  | { type: 'STOP_MOVED'; variant: string; ts: number; signalId: string; action: string; stopLoss: number }
  | { type: 'TRADE'; variant: string; trade: ClosedTrade };

export interface ClosedTrade {
  variant: string; signalId: string; side: 'LONG' | 'SHORT';
  entryTime: number; exitTime: number; durationMin: number;
  signalPrice: number; entryPrice: number; exitPrice: number; qty: number;
  initialStopLoss: number; takeProfit: number; exitReason: string; ladderStage: string;
  grossUsd: number; feesUsd: number; fundingUsd: number; slippageUsd: number; netUsd: number;
  riskUsd: number; rMultiple: number;
  mfeR: number; maeR: number; minsTo05R: number | null; minsTo1R: number | null; minsTo2R: number | null;
  equityAfterUsd: number;
  features: Features; live: LiveExecutability;
}

export function initialState(variant: VariantRules['id']): VariantState {
  return { variant, equityUsd: PAPER.initialCapitalUsd, pending: null, position: null, cooldownUntil: 0, lastSignalId: null, fundedHours: [] };
}

export function passesVariant(rules: VariantRules, f: Features): { ok: boolean; reason: string } {
  if (rules.requireSession && !f.inSession) return { ok: false, reason: 'FUERA_DE_SESION' };
  if (rules.requireVolume) {
    if (f.relVol === null) return { ok: false, reason: 'FILTRO_SIN_DATOS' };
    if (f.relVol < PAPER.relVolMin) return { ok: false, reason: 'VOLUMEN_RELATIVO_BAJO' };
  }
  if (rules.requireAtr) {
    if (f.atrPct === null || f.atrPctMedian === null) return { ok: false, reason: 'FILTRO_SIN_DATOS' };
    if (f.atrPct < f.atrPctMedian) return { ok: false, reason: 'ATR_BAJO_MEDIANA' };
  }
  return { ok: true, reason: 'OK' };
}

export class VariantEngine {
  constructor(public readonly rules: VariantRules, public state: VariantState, private emit: (e: EngineEvent) => void) {}

  // ---------------- Señales ----------------
  onSignal(sig: Signal, tick: Ticker, f: Features, now: number): void {
    const s = this.state;
    if (s.lastSignalId === sig.id) return;
    s.lastSignalId = sig.id;
    const base = { type: 'SIGNAL' as const, variant: this.rules.id, ts: now, signalId: sig.id, side: sig.side, features: f };
    const reject = (reason: string, live?: LiveExecutability) => this.emit({ ...base, accepted: false, reason, live });
    if (s.position || s.pending) return reject('POSICION_O_ENTRADA_ACTIVA');
    if (now < s.cooldownUntil) return reject('COOLDOWN');
    const v = passesVariant(this.rules, f);
    if (!v.ok) return reject(v.reason);
    const long = sig.side === 'BUY';
    const limit = long ? tick.bid : tick.ask; // post-only en el mejor precio pasivo, como el bot real
    if (!(limit > 0)) return reject('SIN_PRECIO');
    if (long ? !(sig.stopLoss < limit && sig.takeProfit > limit) : !(sig.stopLoss > limit && sig.takeProfit < limit)) return reject('NIVELES_INCOHERENTES');
    const live = liveExecutability(limit, sig.stopLoss, sig.takeProfit, sig.sessionMultiplier);
    const qty = paperQuantity(s.equityUsd, limit, sig.stopLoss, sig.sessionMultiplier);
    if (qty <= 0) return reject('TAMANO_INSUFICIENTE', live);
    s.pending = { signal: sig, side: long ? 'LONG' : 'SHORT', limit, placedAt: now, refLastTime: tick.lastTime, qty, features: f, live };
    this.emit({ ...base, accepted: true, reason: 'ENTRADA_PUESTA', live });
  }

  // ---------------- Ticker (cada ~5 s) ----------------
  onTicker(tick: Ticker, now: number): void {
    this.processPendingEntry(tick, now);
    const p = this.state.position;
    if (!p) return;
    this.track(p, tick.last, now);
    const long = p.side === 'LONG';
    // Intento de cierre maker en curso (time-stop): mismo modelo que la entrada
    if (p.exitAttempt) {
      const ea = p.exitAttempt;
      const traded = tick.lastTime > ea.refLastTime && (long ? tick.last >= ea.limit : tick.last <= ea.limit);
      if (traded) return this.close(ea.limit, PAPER.makerFee, ea.reason, now, 0);
      if (now - ea.placedAt >= PAPER.entryWindowMs) {
        const px = long ? tick.bid : tick.ask;
        return this.close(px, PAPER.takerFee, ea.reason, now, (long ? ea.limit - px : px - ea.limit) * p.qty);
      }
    }
    // Stop-limit disparado por mark
    const markHit = long ? tick.mark <= p.stopLoss : tick.mark >= p.stopLoss;
    if (markHit || p.slTriggeredAt !== null) {
      if (p.slTriggeredAt === null) p.slTriggeredAt = now;
      const limit = long ? p.stopLoss * (1 - PAPER.slLimitOffsetPct) : p.stopLoss * (1 + PAPER.slLimitOffsetPct);
      const px = long ? tick.bid : tick.ask; // la orden límite cruza el libro: taker
      const fillable = long ? px >= limit : px <= limit;
      if (fillable) {
        const fill = long ? Math.min(px, p.stopLoss) : Math.max(px, p.stopLoss);
        return this.close(fill, PAPER.takerFee, this.stopReason(), now, (long ? p.stopLoss - fill : fill - p.stopLoss) * p.qty);
      }
      return; // gap: el respaldo por software lo cerrará en el siguiente paso del ladder
    }
    // Take profit maker: hace falta negociar a través del nivel
    const tpThrough = tick.lastTime > p.entryTime && (long ? tick.last > p.takeProfit : tick.last < p.takeProfit);
    if (tpThrough) return this.close(p.takeProfit, PAPER.makerFee, 'TAKE_PROFIT', now, 0);
  }

  // ---------------- Velas de 1 minuto (mechas entre sondeos) ----------------
  onMinuteCandles(markCandles: { t: number; h: number; l: number }[], tradeCandles: { t: number; h: number; l: number }[], now: number): void {
    const p = this.state.position;
    if (!p) return;
    const long = p.side === 'LONG';
    const after = (c: { t: number }) => c.t + 60000 > p.entryTime && c.t <= now;
    for (const c of tradeCandles.filter(after)) {
      this.observeExtreme(p, long ? c.h : c.l, Math.max(c.t, p.entryTime));
      this.observeAdverse(p, long ? c.l : c.h);
    }
    const slByMark = markCandles.filter(after).some((c) => (long ? c.l <= p.stopLoss : c.h >= p.stopLoss));
    const tpByTrade = tradeCandles.filter(after).some((c) => (long ? c.h > p.takeProfit : c.l < p.takeProfit));
    if (slByMark) {
      // Disparo detectado solo por la mecha: se asume el peor llenado dentro del límite (conservador)
      const fill = long ? p.stopLoss * (1 - PAPER.slLimitOffsetPct) : p.stopLoss * (1 + PAPER.slLimitOffsetPct);
      return this.close(fill, PAPER.takerFee, this.stopReason(), now, Math.abs(fill - p.stopLoss) * p.qty);
    }
    if (tpByTrade) return this.close(p.takeProfit, PAPER.makerFee, 'TAKE_PROFIT', now, 0);
  }

  // ---------------- Paso del ladder (cada 60 s, como el ciclo del bot real) ----------------
  onLadderStep(tick: Ticker, atr: number | undefined, now: number): void {
    const p = this.state.position;
    if (!p || p.exitAttempt) return;
    const long = p.side === 'LONG';
    // Respaldo por software del bot real: si el último precio cruzó SL/TP, cierre a mercado
    if (long ? tick.last <= p.stopLoss : tick.last >= p.stopLoss) {
      const px = long ? tick.bid : tick.ask;
      return this.close(px, PAPER.takerFee, `${this.stopReason()}_SOFTWARE`, now, (long ? p.stopLoss - px : px - p.stopLoss) * p.qty);
    }
    if (long ? tick.last >= p.takeProfit : tick.last <= p.takeProfit) {
      const px = long ? tick.bid : tick.ask;
      return this.close(px, PAPER.takerFee, 'TAKE_PROFIT_SOFTWARE', now, (long ? p.takeProfit - px : px - p.takeProfit) * p.qty);
    }
    const step = ladderStep(p.ladder, tick.last, now, atr);
    if (step.newStopLoss !== undefined) {
      p.stopLoss = step.newStopLoss;
      this.emit({ type: 'STOP_MOVED', variant: this.rules.id, ts: now, signalId: p.signalId, action: step.action, stopLoss: p.stopLoss });
    }
    if (step.action === 'TIME_STOP') {
      p.exitAttempt = { reason: 'TIME_STOP_12H', limit: tick.last, placedAt: now, refLastTime: tick.lastTime };
    }
  }

  // ---------------- Funding (una vez por hora con la posición abierta) ----------------
  onFunding(hourTs: number, relativeRate: number, markPrice: number): void {
    const p = this.state.position;
    if (!p || hourTs <= p.entryTime || this.state.fundedHours.includes(hourTs)) return;
    this.state.fundedHours.push(hourTs);
    if (this.state.fundedHours.length > 48) this.state.fundedHours.shift();
    // relativeFundingRate > 0: los largos pagan a los cortos
    p.fundingUsd += (p.side === 'LONG' ? -1 : 1) * relativeRate * p.qty * markPrice;
  }

  // ---------------- Internos ----------------
  private processPendingEntry(tick: Ticker, now: number): void {
    const pe = this.state.pending;
    if (!pe) return;
    const long = pe.side === 'LONG';
    // Post-only: se llena si se negocia en o a través de nuestro precio después de colocarla
    const traded = tick.lastTime > pe.refLastTime && (long ? tick.last <= pe.limit : tick.last >= pe.limit);
    if (traded) {
      const s = this.state;
      const entry = pe.limit;
      const fee = entry * pe.qty * PAPER.makerFee;
      const riskUsd = Math.abs(entry - pe.signal.stopLoss) * pe.qty;
      s.position = {
        signalId: pe.signal.id, side: pe.side, qty: pe.qty, entryPrice: entry, signalPrice: pe.signal.price, entryTime: now,
        stopLoss: pe.signal.stopLoss, takeProfit: pe.signal.takeProfit,
        ladder: newLadderState(pe.side, entry, pe.signal.stopLoss, now),
        riskUsd, entryFeeUsd: fee, fundingUsd: 0, slippageUsd: (long ? entry - pe.signal.price : pe.signal.price - entry) * pe.qty,
        slTriggeredAt: null, mfePrice: entry, maePrice: entry, t05: null, t1: null, t2: null,
        features: pe.features, live: pe.live, exitAttempt: null,
      };
      s.pending = null;
      this.emit({ type: 'ENTRY', variant: this.rules.id, ts: now, signalId: pe.signal.id, side: pe.side, price: entry, qty: pe.qty });
      return;
    }
    if (now - pe.placedAt >= PAPER.entryWindowMs) {
      this.state.pending = null;
      this.emit({ type: 'ENTRY_EXPIRED', variant: this.rules.id, ts: now, signalId: pe.signal.id });
    }
  }

  private stopReason(): string {
    const st = this.state.position?.ladder.stage;
    return st === 'CHAND_LADDER' ? 'TRAILING_STOP' : st === 'BE_LOCKED' ? 'BREAKEVEN_STOP' : 'STOP_LOSS';
  }

  private track(p: OpenPosition, price: number, now: number): void {
    this.observeExtreme(p, price, now);
    this.observeAdverse(p, price);
  }

  private observeExtreme(p: OpenPosition, price: number, at: number): void {
    const long = p.side === 'LONG';
    if (long ? price > p.mfePrice : price < p.mfePrice) p.mfePrice = price;
    const r = Math.abs(p.entryPrice - p.ladder.initialStopLoss);
    const fav = r > 0 ? (long ? p.mfePrice - p.entryPrice : p.entryPrice - p.mfePrice) / r : 0;
    const mins = Math.max(0, Math.round((at - p.entryTime) / 60000));
    if (fav >= 0.5 && p.t05 === null) p.t05 = mins;
    if (fav >= 1 && p.t1 === null) p.t1 = mins;
    if (fav >= 2 && p.t2 === null) p.t2 = mins;
  }

  private observeAdverse(p: OpenPosition, price: number): void {
    const long = p.side === 'LONG';
    if (long ? price < p.maePrice : price > p.maePrice) p.maePrice = price;
  }

  private close(exitPrice: number, feeRate: number, reason: string, now: number, extraSlippageUsd: number): void {
    const s = this.state;
    const p = s.position!;
    const long = p.side === 'LONG';
    this.observeAdverse(p, exitPrice);
    const grossUsd = (long ? exitPrice - p.entryPrice : p.entryPrice - exitPrice) * p.qty;
    const exitFee = exitPrice * p.qty * feeRate;
    const feesUsd = p.entryFeeUsd + exitFee;
    const netUsd = grossUsd - feesUsd + p.fundingUsd;
    s.equityUsd += netUsd;
    const r = Math.abs(p.entryPrice - p.ladder.initialStopLoss);
    const trade: ClosedTrade = {
      variant: this.rules.id, signalId: p.signalId, side: p.side,
      entryTime: p.entryTime, exitTime: now, durationMin: Math.round((now - p.entryTime) / 60000),
      signalPrice: p.signalPrice, entryPrice: p.entryPrice, exitPrice, qty: p.qty,
      initialStopLoss: p.ladder.initialStopLoss, takeProfit: p.takeProfit, exitReason: reason, ladderStage: p.ladder.stage,
      grossUsd: round(grossUsd), feesUsd: round(feesUsd), fundingUsd: round(p.fundingUsd), slippageUsd: round(p.slippageUsd + extraSlippageUsd),
      netUsd: round(netUsd), riskUsd: round(p.riskUsd), rMultiple: p.riskUsd > 0 ? round(netUsd / p.riskUsd) : 0,
      mfeR: r > 0 ? round((long ? p.mfePrice - p.entryPrice : p.entryPrice - p.mfePrice) / r) : 0,
      maeR: r > 0 ? round((long ? p.entryPrice - p.maePrice : p.maePrice - p.entryPrice) / r) : 0,
      minsTo05R: p.t05, minsTo1R: p.t1, minsTo2R: p.t2,
      equityAfterUsd: round(s.equityUsd), features: p.features, live: p.live,
    };
    s.position = null;
    s.cooldownUntil = now + PAPER.cooldownMs;
    this.emit({ type: 'TRADE', variant: this.rules.id, trade });
  }
}

function round(x: number): number {
  return Number(x.toFixed(6));
}

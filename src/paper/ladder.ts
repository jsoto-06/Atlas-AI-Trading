/**
 * Réplica pura de las reglas de salida del bot real en modo micro (0.0001 BTC, cuenta de 20 USD):
 * - P0/P1: a +0.8R el SL pasa a breakeven (entrada ±0.12%), sin cierre parcial.
 * - P2: a +2R se activa el Chandelier (1.5×ATR desde el extremo), sin cierre parcial.
 * - P3: el Chandelier se ajusta solo si mejora el SL en más de 0.5 USD (nunca retrocede).
 * - T: time-stop a los 720 min si nunca alcanzó +0.5R.
 * Paridad verificada contra PositionProtectionManager.evaluateLadderStep en tests/paper/ladder-parity.test.ts.
 */
import { PAPER } from './config.ts';

export type Stage = 'INITIAL' | 'BE_LOCKED' | 'CHAND_LADDER';
export interface LadderState {
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  initialStopLoss: number;
  stopLoss: number;
  stage: Stage;
  highest: number;
  lowest: number;
  maxFavorableR: number;
  openedAt: number;
}
export type LadderAction = 'NONE' | 'BREAKEVEN' | 'CHANDELIER_START' | 'CHANDELIER_TRAIL' | 'TIME_STOP';

export function newLadderState(side: 'LONG' | 'SHORT', entryPrice: number, stopLoss: number, openedAt: number): LadderState {
  return { side, entryPrice, initialStopLoss: stopLoss, stopLoss, stage: 'INITIAL', highest: entryPrice, lowest: entryPrice, maxFavorableR: 0, openedAt };
}

/** Un paso del ladder con el precio del ciclo (cada 60 s, igual que el motor real). Muta `s` y devuelve la acción. */
export function ladderStep(s: LadderState, price: number, nowMs: number, atr: number | undefined): { action: LadderAction; newStopLoss?: number; currentR: number } {
  const r = Math.abs(s.entryPrice - s.initialStopLoss);
  if (!(r > 0) || !(price > 0)) return { action: 'NONE', currentR: 0 };
  const long = s.side === 'LONG';
  const currentR = (long ? price - s.entryPrice : s.entryPrice - price) / r;
  s.highest = Math.max(s.highest, price);
  s.lowest = Math.min(s.lowest, price);
  s.maxFavorableR = Math.max(s.maxFavorableR, currentR);
  const a = atr && atr > 0 ? atr : r / 2;
  const better = (x: number, y: number) => (long ? Math.max(x, y) : Math.min(x, y));
  const round2 = (x: number) => Number(x.toFixed(2));
  const beLevel = long ? s.entryPrice * (1 + PAPER.breakevenOffsetPct) : s.entryPrice * (1 - PAPER.breakevenOffsetPct);
  const chandRaw = long ? s.highest - PAPER.chandelierAtrMult * a : s.lowest + PAPER.chandelierAtrMult * a;

  if ((s.stage === 'INITIAL' || s.stage === 'BE_LOCKED') && currentR >= PAPER.chandelierTriggerR) {
    s.stopLoss = round2(better(better(s.stopLoss, beLevel), chandRaw));
    s.stage = 'CHAND_LADDER';
    return { action: 'CHANDELIER_START', newStopLoss: s.stopLoss, currentR };
  }
  if (s.stage === 'INITIAL' && currentR >= PAPER.breakevenTriggerR) {
    s.stopLoss = round2(better(s.stopLoss, beLevel));
    s.stage = 'BE_LOCKED';
    return { action: 'BREAKEVEN', newStopLoss: s.stopLoss, currentR };
  }
  if (s.stage === 'CHAND_LADDER') {
    const tightened = long ? chandRaw > s.stopLoss + PAPER.chandelierMinStep : chandRaw < s.stopLoss - PAPER.chandelierMinStep;
    if (tightened) {
      s.stopLoss = round2(chandRaw);
      return { action: 'CHANDELIER_TRAIL', newStopLoss: s.stopLoss, currentR };
    }
  }
  if (nowMs - s.openedAt >= PAPER.timeStopMinutes * 60000 && s.maxFavorableR < PAPER.timeStopMinR) {
    return { action: 'TIME_STOP', currentR };
  }
  return { action: 'NONE', currentR };
}

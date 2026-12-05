import { describe, it, expect } from 'vitest';
import { VARIANTS, PAPER } from '../../src/paper/config.ts';
import { VariantEngine, initialState, passesVariant, type EngineEvent, type Features, type Signal, type Ticker } from '../../src/paper/variant-engine.ts';
import { liveExecutability, paperQuantity } from '../../src/paper/sizing.ts';
import { computeMetrics, metricsBySide } from '../../src/paper/metrics.ts';
import { parseTelemetryState } from '../../src/paper/signal-source.ts';
import { closedCandles, relativeVolume, rollingAtrPctMedian, inSession, type Candle } from '../../src/paper/features.ts';

const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const goodF: Features = { relVol: 1.5, atrPct: 0.5, atrPctMedian: 0.3, inSession: true };
const rules = (id: string) => VARIANTS.find((v) => v.id === id)!;
const tick = (last: number, t: number, spread = 1, mark = last): Ticker => ({ bid: last - spread / 2, ask: last + spread / 2, last, mark, lastTime: t });
const shortSignal = (id = 's1'): Signal => ({ id, ts: T0, side: 'SELL', price: 42000, stopLoss: 42800, takeProfit: 40200, atr: 400, supervisorScore: -40, sessionMultiplier: 1, liveRejection: null });

function engine(id = 'A') {
  const events: EngineEvent[] = [];
  const e = new VariantEngine(rules(id), initialState(rules(id).id), (ev) => events.push(ev));
  return { e, events, trades: () => events.filter((x) => x.type === 'TRADE').map((x: any) => x.trade) };
}
function openShort(id = 'A') {
  const h = engine(id);
  h.e.onSignal(shortSignal(), tick(42000, T0 - 1000), goodF, T0);
  h.e.onTicker(tick(42001, T0 + 1000), T0 + 1000); // se negocia a través del ask: entrada maker
  return h;
}

describe('PAPER: entrada post-only', () => {
  it('se llena solo si se negocia en o a través del precio tras colocarla', () => {
    const h = engine();
    h.e.onSignal(shortSignal(), tick(42000, T0 - 1000), goodF, T0);
    expect(h.e.state.pending?.limit).toBe(42000.5); // ask
    h.e.onTicker(tick(41990, T0 + 1000), T0 + 1000); // precio se aleja: no llena
    expect(h.e.state.position).toBeNull();
    h.e.onTicker(tick(42001, T0 + 2000), T0 + 2000);
    expect(h.e.state.position?.entryPrice).toBe(42000.5);
    expect(h.e.state.position?.entryFeeUsd).toBeCloseTo(42000.5 * h.e.state.position!.qty * PAPER.makerFee, 8);
  });
  it('caduca tras la ventana sin llenarse', () => {
    const h = engine();
    h.e.onSignal(shortSignal(), tick(42000, T0 - 1000), goodF, T0);
    h.e.onTicker(tick(41990, T0 + 6000), T0 + 6000);
    expect(h.e.state.pending).toBeNull();
    expect(h.events.some((x) => x.type === 'ENTRY_EXPIRED')).toBe(true);
  });
  it('una sola posición: ignora señales con posición abierta', () => {
    const h = openShort();
    h.e.onSignal(shortSignal('s2'), tick(41900, T0 + 3000), goodF, T0 + 3000);
    const sig = h.events.filter((x: any) => x.type === 'SIGNAL' && x.signalId === 's2')[0] as any;
    expect(sig.accepted).toBe(false);
    expect(sig.reason).toBe('POSICION_O_ENTRADA_ACTIVA');
  });
  it('tamaño: 1% de 1.000 USD con la fórmula bootstrap y tope 1.5× equity', () => {
    const qty = paperQuantity(1000, 42000, 42800);
    const notional = qty * 42000;
    expect(notional).toBeLessThanOrEqual(1500);
    expect(notional).toBeGreaterThan(400);
    // riesgo al SL ≈ 10 USD como máximo (la fórmula reserva comisiones y deslizamiento)
    expect(qty * 800).toBeLessThanOrEqual(10.0001);
  });
});

describe('PAPER: salidas', () => {
  it('stop loss: stop-limit disparado por mark, llenado taker con deslizamiento', () => {
    const h = openShort();
    h.e.onTicker({ bid: 42805, ask: 42812, last: 42810, mark: 42801, lastTime: T0 + 5000 }, T0 + 5000);
    const t = h.trades()[0];
    expect(t.exitReason).toBe('STOP_LOSS');
    expect(t.exitPrice).toBe(42812);
    expect(t.slippageUsd).toBeGreaterThan(0);
    expect(t.rMultiple).toBeLessThan(-1);
    expect(h.e.state.cooldownUntil).toBe(T0 + 5000 + PAPER.cooldownMs);
  });
  it('gap más allá del límite del stop: no llena y el respaldo por software cierra a mercado', () => {
    const h = openShort();
    const gap = 42800 * (1 + PAPER.slLimitOffsetPct) + 50;
    h.e.onTicker({ bid: gap - 1, ask: gap, last: gap, mark: gap, lastTime: T0 + 5000 }, T0 + 5000);
    expect(h.trades()).toHaveLength(0);
    expect(h.e.state.position?.slTriggeredAt).toBe(T0 + 5000);
    h.e.onLadderStep({ bid: gap + 9, ask: gap + 10, last: gap + 10, mark: gap + 10, lastTime: T0 + 60000 }, 400, T0 + 60000);
    expect(h.trades()[0].exitReason).toBe('STOP_LOSS_SOFTWARE');
  });
  it('take profit maker: hace falta negociar a través del nivel', () => {
    const h = openShort();
    h.e.onTicker(tick(40200, T0 + 9000), T0 + 9000); // toca, no atraviesa (ni el software, que va cada 60 s)
    expect(h.trades()).toHaveLength(0);
    h.e.onTicker(tick(40199, T0 + 10000), T0 + 10000);
    const t = h.trades()[0];
    expect(t.exitReason).toBe('TAKE_PROFIT');
    expect(t.exitPrice).toBe(40200);
    expect(t.rMultiple).toBeGreaterThan(2);
  });
  it('breakeven a +0.8R y Chandelier a +2R mueven el SL a favor y nunca hacia atrás', () => {
    const h = openShort();
    const r = 42800 - 42000.5;
    h.e.onLadderStep(tick(42000.5 - 0.85 * r, T0 + 60000), 400, T0 + 60000);
    expect(h.e.state.position!.stopLoss).toBeCloseTo(42000.5 * (1 - PAPER.breakevenOffsetPct), 2);
    h.e.onLadderStep(tick(42000.5 - 2.1 * r, T0 + 120000), 400, T0 + 120000);
    const slChand = h.e.state.position!.stopLoss;
    expect(h.e.state.position!.ladder.stage).toBe('CHAND_LADDER');
    h.e.onLadderStep(tick(42000.5 - 1.9 * r, T0 + 180000), 400, T0 + 180000); // retrocede algo, sin tocar el stop
    expect(h.e.state.position!.stopLoss).toBe(slChand); // el SL no retrocede
    h.e.onLadderStep(tick(42000.5 - 1.0 * r, T0 + 240000), 400, T0 + 240000); // retrocede hasta cruzar el trailing
    expect(h.trades()[0].exitReason).toBe('TRAILING_STOP_SOFTWARE');
    expect(h.trades()[0].rMultiple).toBeGreaterThan(0);
  });
  it('time-stop de 12 h si nunca alcanzó +0.5R: intento maker y, si no, mercado', () => {
    const h = openShort();
    const t12 = T0 + 1000 + 720 * 60000;
    h.e.onLadderStep(tick(42100, t12), 400, t12);
    expect(h.e.state.position!.exitAttempt?.reason).toBe('TIME_STOP_12H');
    h.e.onTicker(tick(42150, t12 + 6000), t12 + 6000);
    expect(h.trades()[0].exitReason).toBe('TIME_STOP_12H');
  });
  it('mecha de 1 minuto que toca el SL por mark entre sondeos: cierre conservador al límite del stop', () => {
    const h = openShort();
    h.e.onMinuteCandles([{ t: T0 + 60000, h: 42850, l: 41900 }], [{ t: T0 + 60000, h: 42840, l: 41900 }], T0 + 120000);
    const t = h.trades()[0];
    expect(t.exitReason).toBe('STOP_LOSS');
    expect(t.exitPrice).toBeCloseTo(42800 * (1 + PAPER.slLimitOffsetPct), 6);
  });
  it('funding: con tasa positiva los cortos cobran', () => {
    const h = openShort();
    h.e.onFunding(T0 + 3600000, 0.00001, 42000);
    expect(h.e.state.position!.fundingUsd).toBeGreaterThan(0);
    h.e.onFunding(T0 + 3600000, 0.00001, 42000); // misma hora: no se duplica
    expect(h.e.state.position!.fundingUsd).toBeCloseTo(0.00001 * h.e.state.position!.qty * 42000, 10);
  });
  it('MFE/MAE y tiempos hasta +R se registran', () => {
    const h = openShort();
    const r = 42800 - 42000.5;
    h.e.onTicker(tick(42000.5 + 0.3 * r, T0 + 60000), T0 + 60000);
    h.e.onTicker(tick(42000.5 - 1.2 * r, T0 + 30 * 60000), T0 + 30 * 60000);
    h.e.onTicker(tick(40199, T0 + 60 * 60000), T0 + 60 * 60000);
    const t = h.trades()[0];
    expect(t.maeR).toBeGreaterThanOrEqual(0.3 - 1e-6);
    expect(t.minsTo1R).toBe(30);
    expect(t.minsTo2R).toBe(60);
  });
});

describe('PAPER: filtros de las variantes (todas operan 24 h)', () => {
  const night: Features = { ...goodF, inSession: false };
  it('ninguna variante filtra por horario', () => {
    for (const id of ['A', 'B', 'C', 'D']) expect(passesVariant(rules(id), night).ok).toBe(true);
    expect(inSession(Date.UTC(2026, 11, 5, 7, 0))).toBe(true);
    expect(inSession(Date.UTC(2026, 11, 5, 21, 0))).toBe(false);
  });
  it('B: volumen relativo >= 1 y ATR% >= mediana', () => {
    expect(passesVariant(rules('B'), { ...goodF, relVol: 0.9 }).reason).toBe('VOLUMEN_RELATIVO_BAJO');
    expect(passesVariant(rules('B'), { ...goodF, atrPct: 0.2 }).reason).toBe('ATR_BAJO_MEDIANA');
    expect(passesVariant(rules('B'), { ...goodF, relVol: null }).reason).toBe('FILTRO_SIN_DATOS');
    expect(passesVariant(rules('B'), goodF).ok).toBe(true);
  });
  it('C: solo el filtro de volumen', () => {
    expect(passesVariant(rules('C'), { ...goodF, relVol: 0.9 }).reason).toBe('VOLUMEN_RELATIVO_BAJO');
    expect(passesVariant(rules('C'), { ...goodF, atrPct: 0.01 }).ok).toBe(true);
    expect(passesVariant(rules('C'), { ...goodF, atrPctMedian: null }).ok).toBe(true);
  });
  it('D: solo el filtro de volatilidad', () => {
    expect(passesVariant(rules('D'), { ...goodF, atrPct: 0.2 }).reason).toBe('ATR_BAJO_MEDIANA');
    expect(passesVariant(rules('D'), { ...goodF, relVol: 0.1 }).ok).toBe(true);
    expect(passesVariant(rules('D'), { ...goodF, relVol: null }).ok).toBe(true);
  });
  it('A acepta cualquier señal', () => {
    expect(passesVariant(rules('A'), { relVol: 0.1, atrPct: 0.1, atrPctMedian: 1, inSession: false }).ok).toBe(true);
  });
  it('cada variante mantiene su propio estado', () => {
    const a = engine('A'), c = engine('C');
    const lowVol: Features = { ...goodF, relVol: 0.5 };
    a.e.onSignal(shortSignal(), tick(42000, T0), lowVol, T0);
    c.e.onSignal(shortSignal(), tick(42000, T0), lowVol, T0);
    expect(a.e.state.pending).not.toBeNull();
    expect(c.e.state.pending).toBeNull();
  });
});

describe('PAPER: indicadores sin mirar al futuro', () => {
  const mk = (n: number, base = Date.UTC(2026, 10, 1)): Candle[] => Array.from({ length: n }, (_, i) => ({ t: base + i * 900000, o: 100, h: 101 + (i % 5), l: 99, c: 100 + (i % 3), v: 10 + (i % 7) }));
  it('la vela en formación no cuenta para el volumen relativo', () => {
    const cs = mk(100);
    const now = cs[99].t + 60000; // la última vela aún no ha cerrado
    const closed = closedCandles(cs, now);
    expect(closed).toHaveLength(99);
    const withSpike = [...cs.slice(0, 99), { ...cs[99], v: 1e9 }];
    expect(relativeVolume(closedCandles(withSpike, now))).toBe(relativeVolume(closed));
  });
  it('la mediana de ATR% solo usa velas pasadas y exige 7 días', () => {
    const cs = mk(30 * 96);
    const now = cs.at(-1)!.t + 900000;
    expect(rollingAtrPctMedian(cs.slice(0, 6 * 96), cs[6 * 96].t)).toBeNull();
    const m1 = rollingAtrPctMedian(cs, now);
    const future = [...cs, ...mk(10, now).map((c) => ({ ...c, h: c.h * 50 }))];
    expect(rollingAtrPctMedian(closedCandles(future, now), now)).toBe(m1);
  });
});

describe('PAPER: ¿ejecutable con los 20 USD reales?', () => {
  it('stop muy ancho (6%): con 1% de 20 USD el nocional aprobado no alcanza el mínimo de 0.0001 BTC', () => {
    const r = liveExecutability(42000, 42000 * 1.06, 42000 * 0.865);
    expect(r.executable).toBe(false);
    expect(r.reason).toMatch(/^MIN_SIZE/);
  });
  it('stop del 4.5%: con 1% de riesgo sí es ejecutable (0.20 USD / 4.65% ≈ 4.30 USD >= 4.20 USD)', () => {
    const r = liveExecutability(42000, 42000 * 1.045, 42000 * 0.9);
    expect(r.executable).toBe(true);
  });
  it('stop estrecho: ejecutable y con el riesgo real calculado al tamaño mínimo', () => {
    const r = liveExecutability(42000, 42000 * 1.01, 42000 * 0.977);
    expect(r.executable).toBe(true);
    expect(r.riskAtMinSizeUsd).toBeGreaterThan(0);
    expect(r.riskAtMinSizeUsd).toBeLessThan(0.21);
  });
});

describe('PAPER: telemetría del bot real', () => {
  const state = (dec: string, sl: number, tp: number, safe = true, rej: string | null = null, dt = 200) => ({
    slots: { 'BTC/USDT:15m': {
      marketData: { value: { price: 42000 } },
      assessments: {
        TechnicalAnalyst: { value: { data: { indicadores: { atr: 400 } } } },
        Supervisor: { value: { data: { timestamp: 1000, final_decision: dec, composite_score: -40 } } },
        RiskManager: { value: { data: { timestamp: 1000 + dt, safe_to_operate: safe, calculated_stop_loss: sl, calculated_take_profit: tp, atr_value: 400, rejection_reason: rej, confluence_details: { f7_session_multiplier: 1 } } } },
      },
    } },
  });
  it('HOLD o sin niveles: no hay señal', () => {
    expect(parseTelemetryState(state('HOLD', 0, 0)).signal).toBeNull();
    expect(parseTelemetryState(state('SELL', 0, 0, false, '[F1 HTF] bloqueada')).signal).toBeNull();
  });
  it('SELL con niveles: señal; un rechazo por tamaño mínimo de la cuenta real sigue siendo señal', () => {
    const s = parseTelemetryState(state('SELL', 42800, 40200, false, '[MIN SIZE] Tamaño aprobado $2.6 < mínimo'));
    expect(s.signal?.side).toBe('SELL');
    expect(s.signal?.liveRejection).toMatch(/MIN SIZE/);
  });
  it('Supervisor y RiskManager de ciclos distintos: se descarta', () => {
    expect(parseTelemetryState(state('SELL', 42800, 40200, true, null, 60000)).signal).toBeNull();
  });
});

describe('PAPER: métricas', () => {
  it('PF, expectativa en R, drawdown y desglose LONG/SHORT', () => {
    const base = { variant: 'A', signalId: 'x', entryTime: 0, durationMin: 10, signalPrice: 1, entryPrice: 1, exitPrice: 1, qty: 1, initialStopLoss: 1, takeProfit: 1, exitReason: 'X', ladderStage: 'INITIAL', grossUsd: 0, feesUsd: 0.1, fundingUsd: 0, slippageUsd: 0, riskUsd: 10, mfeR: 1, maeR: 0.5, minsTo05R: 1, minsTo1R: null, minsTo2R: null, equityAfterUsd: 0, features: goodF, live: { executable: true } as any };
    const trades = [
      { ...base, side: 'LONG' as const, exitTime: 1, netUsd: 20, rMultiple: 2 },
      { ...base, side: 'SHORT' as const, exitTime: 2, netUsd: -10, rMultiple: -1 },
      { ...base, side: 'SHORT' as const, exitTime: 3, netUsd: -10, rMultiple: -1 },
    ];
    const m = computeMetrics(trades, 1000);
    expect(m.profitFactor).toBe(1);
    expect(m.expectancyR).toBe(0);
    expect(m.maxDrawdownPct).toBeCloseTo((20 / 1020) * 100, 2);
    const by = metricsBySide(trades, 1000);
    expect(by.LONG.trades).toBe(1);
    expect(by.SHORT.netUsd).toBe(-20);
  });
});

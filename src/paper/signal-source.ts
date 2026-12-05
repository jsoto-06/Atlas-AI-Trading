/**
 * Observador de solo lectura: lee la última decisión del bot real desde GET /api/v1/telemetry/state
 * (token de LECTURA). Una señal válida = Supervisor BUY/SELL y RiskManager con SL/TP calculados (> 0).
 * Si el RiskManager rechazó solo por motivos de la cuenta real (p. ej. tamaño mínimo), la señal sigue siendo válida
 * para PAPER y el motivo se registra en `liveRejection`.
 */
import type { Signal } from './variant-engine.ts';

export interface ObservedState { signal: Signal | null; atr: number | null; supervisorDecision: string | null; observedAt: number }

export function parseTelemetryState(json: any, symbolKey = 'BTC/USDT:15m', now = Date.now()): ObservedState {
  const slot = json?.slots?.[symbolKey];
  const rm = slot?.assessments?.RiskManager?.value?.data;
  const sup = slot?.assessments?.Supervisor?.value?.data;
  const tech = slot?.assessments?.TechnicalAnalyst?.value?.data;
  const atr = Number(tech?.indicadores?.atr) || Number(rm?.atr_value) || null;
  const decision = sup?.final_decision ?? null;
  const base = { atr, supervisorDecision: decision, observedAt: now };
  if (!rm || !sup) return { ...base, signal: null };
  if (decision !== 'BUY' && decision !== 'SELL') return { ...base, signal: null };
  const sl = Number(rm.calculated_stop_loss), tp = Number(rm.calculated_take_profit);
  if (!(sl > 0) || !(tp > 0)) return { ...base, signal: null };
  // Supervisor y RiskManager deben pertenecer al mismo ciclo (el RiskManager se ejecuta justo después)
  const rmTs = Number(rm.timestamp), supTs = Number(sup.timestamp);
  if (!(rmTs > 0) || !(supTs > 0) || Math.abs(rmTs - supTs) > 30000) return { ...base, signal: null };
  const price = Number(slot?.marketData?.value?.price) || 0;
  return {
    ...base,
    signal: {
      id: String(rmTs), ts: rmTs, side: decision, price, stopLoss: sl, takeProfit: tp,
      atr: Number(rm.atr_value) || atr || 0,
      supervisorScore: Number(sup.composite_score) || 0,
      sessionMultiplier: Number(rm.confluence_details?.f7_session_multiplier ?? rm.session_multiplier ?? 1) || 1,
      liveRejection: rm.safe_to_operate ? null : String(rm.rejection_reason || 'RECHAZO_CUENTA_REAL').slice(0, 200),
    },
  };
}

export async function fetchObservedState(telemetryBaseUrl: string, readToken: string): Promise<ObservedState> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(`${telemetryBaseUrl.replace(/\/+$/, '')}/api/v1/telemetry/state`, {
      headers: { Authorization: `Bearer ${readToken}` },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`telemetría HTTP ${res.status}`);
    return parseTelemetryState(await res.json());
  } finally {
    clearTimeout(t);
  }
}

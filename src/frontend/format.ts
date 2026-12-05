/** Formateadores del panel (es-ES). Devuelven "—" cuando el dato no existe. */

const DASH = '—';

export function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : null;
}

export function usd(v: unknown, decimals = 2): string {
  const n = num(v);
  if (n === null) return DASH;
  return `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('es-ES', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

export function signedUsd(v: unknown, decimals = 2): string {
  const n = num(v);
  if (n === null) return DASH;
  if (n === 0) return usd(0, decimals);
  return `${n > 0 ? '+' : '−'}$${Math.abs(n).toLocaleString('es-ES', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

export function pct(v: unknown, decimals = 2, signed = false): string {
  const n = num(v);
  if (n === null) return DASH;
  const s = Math.abs(n).toLocaleString('es-ES', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  if (!signed) return `${n < 0 ? '−' : ''}${s}%`;
  return `${n > 0 ? '+' : n < 0 ? '−' : ''}${s}%`;
}

export function price(v: unknown): string {
  const n = num(v);
  if (n === null) return DASH;
  return n.toLocaleString('es-ES', { minimumFractionDigits: n >= 1000 ? 0 : 2, maximumFractionDigits: 2 });
}

export function dateTime(v: unknown): string {
  if (!v) return DASH;
  const d = new Date(v as any);
  if (Number.isNaN(d.getTime())) return DASH;
  return d.toLocaleString('es-ES', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function time(v: unknown): string {
  if (!v) return DASH;
  const d = new Date(v as any);
  if (Number.isNaN(d.getTime())) return DASH;
  return d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function ago(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return DASH;
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `hace ${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `hace ${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `hace ${h} h`;
  return `hace ${Math.round(h / 24)} d`;
}

export function duration(from: unknown, to: unknown): string {
  const a = from ? new Date(from as any).getTime() : NaN;
  const b = to ? new Date(to as any).getTime() : NaN;
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return DASH;
  const min = Math.round((b - a) / 60000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return `${h} h ${min % 60} min`;
}

/** Nombres legibles para los motivos de cierre y estados que guarda el motor. */
export const CLOSE_REASON_LABEL: Record<string, string> = {
  TAKE_PROFIT: 'Take profit',
  STOP_LOSS: 'Stop loss',
  TIME_STOP_90M: 'Time-stop (sin avance)',
  MAX_HOLD_12H: 'Tope de duración',
  PARTIAL_CLOSE: 'Cierre parcial',
  SIGNAL_FLIP: 'Giro de señal',
  MANUAL_CLOSE: 'Cierre manual',
  NORMAL_CLOSE: 'Cierre',
  EXTERNAL_EXCHANGE_CLOSE: 'Cierre en exchange',
  LIQUIDATION: 'Liquidación',
  STARTUP_RECONCILIATION_DRIFT: 'Conciliación al arrancar',
};

export const PAUSE_REASON_LABEL: Record<string, string> = {
  KELLY_EVALUATION_READY_20_TRADES: 'Alcanzó 20 trades: requiere revisión antes de seguir',
};

export function pauseReasonLabel(reason: string | null | undefined): string {
  if (!reason) return 'Sin motivo registrado';
  if (PAUSE_REASON_LABEL[reason]) return PAUSE_REASON_LABEL[reason];
  if (reason.startsWith('DAILY_LOSS_LIMIT_EXCEEDED')) return `Límite de pérdida diaria superado ${reason.replace('DAILY_LOSS_LIMIT_EXCEEDED', '').trim()}`;
  if (reason.startsWith('BOOTSTRAP_CONSECUTIVE_LOSSES')) return `Demasiadas pérdidas seguidas ${reason.replace('BOOTSTRAP_CONSECUTIVE_LOSSES', '').trim()}`;
  if (reason.includes('DRAWDOWN')) return `Drawdown máximo superado ${reason.replace(/^[A-Z_]+/, '').trim()}`;
  return reason;
}

export const AGENT_LABEL: Record<string, string> = {
  TechnicalAnalyst: 'Análisis técnico',
  OrderFlow: 'Flujo de órdenes',
  Divergence: 'Divergencias',
  Correlation: 'Correlación',
  Liquidation: 'Liquidaciones',
  Sentiment: 'Sentimiento',
  OnChain: 'On-chain',
  Learning: 'Aprendizaje',
  Supervisor: 'Supervisor',
  RiskManager: 'Gestor de riesgo',
};

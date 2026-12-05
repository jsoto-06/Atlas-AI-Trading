import { AtlasData } from './hooks/useAtlasData.ts';
import { CohortInfo, TradeRow } from './types/atlas.ts';
import { num, pauseReasonLabel } from './format.ts';

export type Severity = 'critical' | 'warning' | 'info';

export interface StatusItem {
  severity: Severity;
  title: string;
  detail?: string;
}

export function activeCohort(data: AtlasData): CohortInfo | null {
  const id = data.activeCohortId || data.engine?.activeCohortId;
  return data.cohorts.find((c) => c.cohortId === id) ?? null;
}

/**
 * Motivos por los que el bot no puede abrir operaciones ahora, y alertas de riesgo,
 * deducidos sólo de datos reales del motor. Lista vacía = puede abrir si hay señal.
 */
export function tradingBlockers(data: AtlasData): StatusItem[] {
  const items: StatusItem[] = [];
  if (!hasEngineData(data)) {
    // Sin datos no se puede afirmar nada (ni "motor parado" ni "sin bloqueos").
    return [noDataItem(data)];
  }
  const engine = data.engine;
  const cohort = activeCohort(data);
  const position = data.balances?.position;

  if (position && ['UNPROTECTED', 'UNKNOWN'].includes(position.protectionStatus)) {
    items.push({
      severity: 'critical',
      title: `Posición abierta ${position.protectionStatus === 'UNKNOWN' ? 'con protección no verificable' : 'sin protección confirmada'}`,
      detail: 'El motor debe colocar o verificar el Stop Loss en el exchange. Comprueba las órdenes abiertas en Kraken.',
    });
  }
  if (engine?.state === 'FAILED_SAFE') {
    items.push({ severity: 'critical', title: 'Motor en modo seguro (FAILED_SAFE)', detail: 'Falló la conciliación al arrancar. Revisa el registro.' });
  }
  if (engine?.lastCycleError) {
    items.push({ severity: 'warning', title: 'Error en el último ciclo', detail: engine.lastCycleError });
  }
  if (data.balances?.balanceError) {
    items.push({ severity: 'warning', title: 'No se pudo leer el saldo del exchange', detail: data.balances.balanceError });
  }
  if (engine && !engine.running) {
    items.push({ severity: 'info', title: 'Motor parado', detail: 'No analiza el mercado ni vigila posiciones hasta que se arranque.' });
  }
  if (cohort?.status === 'PAUSED') {
    items.push({ severity: 'warning', title: 'Cohorte en pausa', detail: pauseReasonLabel(cohort.pauseReason) });
  } else if (cohort?.status === 'COMPLETED_LOCKED') {
    items.push({ severity: 'warning', title: 'Cohorte cerrada', detail: 'La cohorte activa está cerrada; no se abrirán operaciones nuevas.' });
  }
  if (engine?.cooldown?.active) {
    items.push({
      severity: 'info',
      title: `Pausa tras cierre: ${engine.cooldown.remainingSeconds} s`,
      detail: 'Tras cada cierre el motor espera 15 min antes de abrir otra posición.',
    });
  }
  return items;
}

/** ¿Tenemos el estado real del motor? Sin token (401) o con el servidor caído, no. */
export function hasEngineData(data: AtlasData): boolean {
  return !!data.engine && typeof data.engine.running === 'boolean';
}

export function noDataItem(data: AtlasData): StatusItem {
  if (data.unauthorized) {
    return {
      severity: 'info',
      title: 'Sin datos: falta el token de acceso',
      detail: 'El estado del motor está protegido. Introduce el token en Ajustes para verlo en este navegador.',
    };
  }
  return {
    severity: 'warning',
    title: 'Sin datos del motor',
    detail: data.error || 'Todavía no se ha podido leer el estado del motor.',
  };
}

/** Última decisión del gestor de riesgo (lo que habría impedido una entrada en el último ciclo). */
export function riskDecision(data: AtlasData): { safe: boolean; reason: string | null; at: number | null } | null {
  const rm = data.slot?.assessments?.RiskManager;
  if (!rm?.data) return null;
  return {
    safe: rm.data.safe_to_operate === true,
    reason: rm.data.rejection_reason ?? null,
    at: rm.timestamp || null,
  };
}

export interface PositionStats {
  positions: number;
  wins: number;
  losses: number;
  winRate: number | null;
  netPnl: number;
  grossPnl: number;
  fees: number;
  profitFactor: number | null;
  avgWin: number | null;
  avgLoss: number | null;
}

/** Estadísticas por posición (una posición = un trade aunque tenga salidas parciales). */
export function positionStats(trades: TradeRow[]): PositionStats {
  const closed = trades.filter((t) => t.status === 'CLOSED');
  const byPos = new Map<string, { net: number; gross: number; fee: number }>();
  for (const t of closed) {
    const key = t.positionId !== null && t.positionId !== undefined ? `p${t.positionId}` : `t${t.id}`;
    const agg = byPos.get(key) || { net: 0, gross: 0, fee: 0 };
    agg.net += num(t.netPnl ?? t.pnl) ?? 0;
    agg.gross += num(t.grossPnl) ?? 0;
    agg.fee += num(t.fee) ?? 0;
    byPos.set(key, agg);
  }
  const rows = Array.from(byPos.values());
  const wins = rows.filter((r) => r.net > 0);
  const losses = rows.filter((r) => r.net < 0);
  const grossWin = wins.reduce((s, r) => s + r.net, 0);
  const grossLoss = Math.abs(losses.reduce((s, r) => s + r.net, 0));
  return {
    positions: rows.length,
    wins: wins.length,
    losses: losses.length,
    winRate: rows.length ? (wins.length / rows.length) * 100 : null,
    netPnl: rows.reduce((s, r) => s + r.net, 0),
    grossPnl: rows.reduce((s, r) => s + r.gross, 0),
    fees: rows.reduce((s, r) => s + r.fee, 0),
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
    avgWin: wins.length ? grossWin / wins.length : null,
    avgLoss: losses.length ? -grossLoss / losses.length : null,
  };
}

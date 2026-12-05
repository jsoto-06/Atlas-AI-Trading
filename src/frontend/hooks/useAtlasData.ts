import { useCallback, useEffect, useRef, useState } from 'react';
import { apiRequest } from '../api.ts';
import {
  BalancesInfo,
  BlackboardSlot,
  CohortInfo,
  EngineStatus,
  HealthInfo,
  OrderRow,
  TradeRow,
} from '../types/atlas.ts';

export interface AtlasData {
  health: HealthInfo | null;
  engine: EngineStatus | null;
  balances: BalancesInfo | null;
  cohorts: CohortInfo[];
  activeCohortId: string | null;
  slot: BlackboardSlot | null;
  trades: TradeRow[];
  orders: OrderRow[];
  /** El servidor rechazó el token (o no hay token): sólo /health es visible. */
  unauthorized: boolean;
  /** Error de red o del servidor en el último refresco (no de autorización). */
  error: string | null;
  lastUpdated: number | null;
  loading: boolean;
}

const EMPTY: AtlasData = {
  health: null,
  engine: null,
  balances: null,
  cohorts: [],
  activeCohortId: null,
  slot: null,
  trades: [],
  orders: [],
  unauthorized: false,
  error: null,
  lastUpdated: null,
  loading: true,
};

function parseSlot(state: any, symbol: string | undefined, timeframe: string | undefined): BlackboardSlot | null {
  const slots = state?.slots;
  if (!slots || typeof slots !== 'object') return null;
  const key = symbol && timeframe ? `${symbol}:${timeframe}` : '';
  const raw: any = (key && slots[key]) || Object.values(slots)[0];
  if (!raw) return null;

  const assessments: BlackboardSlot['assessments'] = {};
  for (const [name, item] of Object.entries<any>(raw.assessments || {})) {
    const v = item?.value;
    if (!v) continue;
    assessments[name] = {
      agentName: v.agentName || name,
      timestamp: Number(v.timestamp) || 0,
      score: Number(v.score) || 0,
      confidence: Number(v.confidence) || 0,
      justification: v.justification || v.data?.justificacionConsolidada,
      data: v.data,
    };
  }
  return {
    price: raw.marketData?.value?.price ?? null,
    priceTimestamp: raw.marketData?.value?.timestamp ?? null,
    assessments,
  };
}

/**
 * Sondea los endpoints reales del motor. No genera ni simula datos:
 * si un endpoint falla, el valor queda en null y la interfaz lo muestra como no disponible.
 */
export function useAtlasData(token: string, intervalMs = 5000) {
  const [data, setData] = useState<AtlasData>(EMPTY);
  const busy = useRef(false);

  const refresh = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const health = await apiRequest<HealthInfo>('/health', '');
      const [engine, balances, cohorts, trades, orders] = await Promise.all([
        apiRequest<EngineStatus>('/api/v1/engine/status', token),
        apiRequest<BalancesInfo>('/api/v1/telemetry/balances', token),
        apiRequest<{ activeCohortId: string; cohorts: CohortInfo[] }>('/api/v1/telemetry/cohorts', token),
        apiRequest<TradeRow[]>('/api/v1/telemetry/trades?limit=50', token),
        apiRequest<OrderRow[]>('/api/v1/telemetry/orders?limit=50', token),
      ]);
      const state = await apiRequest<any>('/api/v1/telemetry/state', token);

      const results = [engine, balances, cohorts, trades, orders, state];
      // Una respuesta de error (p. ej. 401 sin token) trae un cuerpo {error, message}: no es un dato
      // del motor. Antes se usaba tal cual y el panel mostraba "Motor parado" o "Sin posición".
      const ok = <T,>(r: { ok: boolean; data: T | null }): T | null => (r.ok ? r.data : null);
      const unauthorized = results.some((r) => r.status === 401);
      const failed = results.find((r) => !r.ok && r.status !== 401);
      const healthError = !health.ok ? `Servidor no disponible (${health.error})` : null;

      setData({
        health: health.data,
        engine: ok(engine),
        balances: ok(balances),
        cohorts: ok(cohorts)?.cohorts ?? [],
        activeCohortId: ok(cohorts)?.activeCohortId ?? ok(engine)?.activeCohortId ?? null,
        slot: parseSlot(ok(state), ok(engine)?.symbol, ok(engine)?.timeframe),
        trades: Array.isArray(ok(trades)) ? (ok(trades) as TradeRow[]) : [],
        orders: Array.isArray(ok(orders)) ? (ok(orders) as OrderRow[]) : [],
        unauthorized,
        error: healthError || (failed ? failed.error : null),
        lastUpdated: Date.now(),
        loading: false,
      });
    } finally {
      busy.current = false;
    }
  }, [token]);

  useEffect(() => {
    setData((d) => ({ ...d, loading: true }));
    refresh();
    const id = setInterval(refresh, intervalMs);
    return () => clearInterval(id);
  }, [refresh, intervalMs]);

  return { data, refresh };
}

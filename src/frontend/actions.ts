import { apiRequest } from './api.ts';

export interface ActionResult {
  ok: boolean;
  message: string;
}

export type Timeframe = '15m' | '1h';
export const SYMBOLS = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'] as const;
export type SymbolCode = (typeof SYMBOLS)[number];

function confirmReal(isReal: boolean, action: string, exchange: string): boolean {
  if (!isReal) return true;
  return window.confirm(
    `MODO REAL — ${exchange}\n\n${action}\n\nEl motor podrá enviar órdenes con dinero real. ¿Confirmas?`
  );
}

/**
 * Arranca el motor o cambia su par/temporalidad en caliente (mismo endpoint).
 * En modo real sólo se envía confirmLive=true si la persona acepta el diálogo.
 */
export async function startEngine(
  token: string,
  opts: { symbol: string; timeframe: string; isReal: boolean; exchange: string; actionLabel: string }
): Promise<ActionResult> {
  if (!confirmReal(opts.isReal, opts.actionLabel, opts.exchange)) {
    return { ok: false, message: 'Cancelado: no se confirmó la operación en modo real.' };
  }
  const r = await apiRequest<any>('/api/v1/engine/start', token, {
    method: 'POST',
    body: { symbol: opts.symbol, timeframe: opts.timeframe, intervalMs: 60000, confirmLive: opts.isReal },
  });
  return { ok: r.ok && r.data?.ok !== false, message: r.data?.message || r.error || (r.ok ? 'Motor actualizado.' : 'Error') };
}

export async function stopEngine(token: string): Promise<ActionResult> {
  const r = await apiRequest<any>('/api/v1/engine/stop', token, { method: 'POST', body: {} });
  return { ok: r.ok, message: r.data?.message || r.error || (r.ok ? 'Motor detenido.' : 'Error') };
}

export async function closePosition(
  token: string,
  opts: { symbol: string; isReal: boolean; exchange: string }
): Promise<ActionResult> {
  const ok = window.confirm(
    `${opts.isReal ? 'MODO REAL — ' : ''}${opts.exchange}\n\n` +
      `Cerrar la posición de ${opts.symbol} con una orden a mercado.\n\n¿Confirmas?`
  );
  if (!ok) return { ok: false, message: 'Cierre cancelado.' };
  const r = await apiRequest<any>('/api/v1/engine/close-position', token, { method: 'POST', body: { symbol: opts.symbol } });
  const success = r.ok && r.data?.exitoso === true;
  return {
    ok: success,
    message: r.data?.resultado?.mensajeRespuesta || r.data?.message || r.error || (success ? 'Posición cerrada.' : 'No se pudo cerrar.'),
  };
}

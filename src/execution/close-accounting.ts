/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Contabilidad de cierre de posiciones a partir de los fills reales del exchange.
 *
 * Antes, los cierres ejecutados por el exchange (SL/TP nativos) se registraban con el precio de mercado
 * del ciclo y una comisión taker fija sobre la salida, y los cierres a mercado con una estimación.
 * Eso infló el PnL de la cohorte real respecto al saldo de Kraken. Aquí el PnL se calcula con el
 * precio medio y el tipo (maker/taker) de cada fill.
 */

export interface FillAggregate {
  size: number;
  avgPrice: number;
  notionalUsd: number;
  feeUsd: number;
  makerNotionalUsd: number;
  fillCount: number;
}

export interface PositionFillSummary {
  entry: FillAggregate | null;
  exit: FillAggregate | null;
  /** Motivo inferido de la orden que dejó la posición plana (último fill de salida). */
  exitReason: string | null;
}

export interface CloseAccountingInput {
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  quantity: number;
}

export interface CloseAccountingFallback {
  exitPrice: number;
  entryFeeRate: number;
  exitFeeRate: number;
  closeReason: string;
}

export interface CloseAccounting {
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  grossPnl: number;
  feeUsd: number;
  netPnl: number;
  nominalUsd: number;
  closeReason: string;
  source: 'EXCHANGE_FILLS' | 'ESTIMATED';
}

export const KRAKEN_MAKER_FEE_RATE = 0.0002;
export const KRAKEN_TAKER_FEE_RATE = 0.0005;

const round4 = (n: number) => Number(n.toFixed(4));

/**
 * Agrega fills de Kraken (/fills). La API no devuelve la comisión, así que se calcula con la tarifa
 * del tipo de fill (maker 0.02% / taker 0.05%, nivel base).
 */
export function aggregateFills(fills: any[]): FillAggregate | null {
  let size = 0;
  let notional = 0;
  let fee = 0;
  let makerNotional = 0;
  let count = 0;
  for (const f of fills) {
    const s = parseFloat(f?.size ?? '0');
    const p = parseFloat(f?.price ?? '0');
    if (!(s > 0) || !(p > 0)) continue;
    const n = s * p;
    const isMaker = String(f?.fillType || '').toLowerCase() === 'maker';
    size += s;
    notional += n;
    fee += n * (isMaker ? KRAKEN_MAKER_FEE_RATE : KRAKEN_TAKER_FEE_RATE);
    if (isMaker) makerNotional += n;
    count++;
  }
  if (size <= 0) return null;
  return {
    size: Number(size.toFixed(8)),
    avgPrice: Number((notional / size).toFixed(2)),
    notionalUsd: round4(notional),
    feeUsd: Number(fee.toFixed(6)),
    makerNotionalUsd: round4(makerNotional),
    fillCount: count,
  };
}

/**
 * Motivo de cierre a partir del fill que cerró la posición.
 * Los prefijos de cliOrdId los asigna Atlas al enviar cada orden.
 */
export function inferExitReason(
  lastExitFill: any | undefined,
  protectiveIds: { slOrderId?: string | null; tpOrderId?: string | null } = {}
): string | null {
  if (!lastExitFill) return null;
  const cli = String(lastExitFill.cliOrdId || '');
  const oid = String(lastExitFill.order_id || '');
  if (String(lastExitFill.fillType || '').toLowerCase() === 'liquidation') return 'LIQUIDATION';
  if (cli.startsWith('sl_') || (protectiveIds.slOrderId && oid === protectiveIds.slOrderId)) return 'STOP_LOSS';
  if (cli.startsWith('tp_') || (protectiveIds.tpOrderId && oid === protectiveIds.tpOrderId)) return 'TAKE_PROFIT';
  if (cli.startsWith('timestop_')) return 'TIME_STOP_90M';
  if (cli.startsWith('maxhold_')) return 'MAX_HOLD_12H';
  if (cli.startsWith('ladder_')) return 'PARTIAL_CLOSE';
  const m = cli.match(/^close_([a-z0-9_]+?)_\d+$/i);
  if (m) return m[1].toUpperCase();
  return null;
}

/**
 * Calcula el resultado de cierre. Usa los fills reales cuando la salida está completa
 * (≥ 99.9% de la cantidad de la posición); si no, aplica la estimación de respaldo.
 */
export function computeCloseAccounting(
  position: CloseAccountingInput,
  summary: PositionFillSummary | null,
  fallback: CloseAccountingFallback
): CloseAccounting {
  const dir = position.side === 'LONG' ? 1 : -1;
  const exitComplete =
    !!summary?.exit && position.quantity > 0 && summary.exit.size >= position.quantity * 0.999;

  if (summary && summary.exit && exitComplete) {
    const entryPrice = summary.entry && summary.entry.avgPrice > 0 ? summary.entry.avgPrice : position.entryPrice;
    const qty = summary.exit.size;
    const grossPnl = round4((summary.exit.avgPrice - entryPrice) * qty * dir);
    const entryFee = summary.entry
      ? summary.entry.feeUsd * Math.min(1, qty / summary.entry.size)
      : entryPrice * qty * fallback.entryFeeRate;
    const feeUsd = round4(entryFee + summary.exit.feeUsd);
    return {
      entryPrice,
      exitPrice: summary.exit.avgPrice,
      quantity: qty,
      grossPnl,
      feeUsd,
      netPnl: round4(grossPnl - feeUsd),
      nominalUsd: round4(summary.exit.notionalUsd),
      closeReason: summary.exitReason || fallback.closeReason,
      source: 'EXCHANGE_FILLS',
    };
  }

  const qty = position.quantity;
  const grossPnl = round4((fallback.exitPrice - position.entryPrice) * qty * dir);
  const feeUsd = round4(
    position.entryPrice * qty * fallback.entryFeeRate + fallback.exitPrice * qty * fallback.exitFeeRate
  );
  return {
    entryPrice: position.entryPrice,
    exitPrice: fallback.exitPrice,
    quantity: qty,
    grossPnl,
    feeUsd,
    netPnl: round4(grossPnl - feeUsd),
    nominalUsd: round4(fallback.exitPrice * qty),
    closeReason: fallback.closeReason,
    source: 'ESTIMATED',
  };
}

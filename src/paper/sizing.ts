/**
 * Dimensionamiento con la misma fórmula bootstrap que la cohorte real:
 *   nocional = presupuesto de riesgo / (SL% + comisión ida/vuelta estimada + reserva de deslizamiento)
 * con tope de nocional = 1.5 × equity y multiplicador de sesión (F7) del RiskManager real.
 * En PAPER el presupuesto es 1% de la equity virtual (sin el tope de 1 USD de la cuenta real).
 */
import { PAPER } from './config.ts';

export function floorToStep(x: number, step: number = PAPER.sizeStep): number {
  return Math.floor(x / step + 1e-9) * step;
}

export function bootstrapNotional(budgetUsd: number, equityUsd: number, entry: number, stopLoss: number, sessionMult = 1): number {
  const slPct = entry > 0 ? Math.abs(entry - stopLoss) / entry : 0;
  if (!(slPct > 0) || !(budgetUsd > 0)) return 0;
  const eff = slPct + PAPER.sizingRoundTripFeeRate + PAPER.sizingSlippageReserveRate;
  const notional = Math.min(budgetUsd / eff, equityUsd * PAPER.maxNotionalMult);
  return notional * (sessionMult > 0 && sessionMult < 1 ? sessionMult : 1);
}

export function paperQuantity(equityUsd: number, entry: number, stopLoss: number, sessionMult = 1): number {
  const notional = bootstrapNotional(equityUsd * PAPER.riskPct, equityUsd, entry, stopLoss, sessionMult);
  const qty = Number(floorToStep(notional / entry).toFixed(4));
  return qty >= PAPER.minBaseSize ? qty : 0;
}

export interface LiveExecutability {
  executable: boolean;
  approvedNotionalUsd: number;
  minNotionalUsd: number;
  /** Riesgo real en USD si se ejecutara con el tamaño mínimo (pérdida al SL + comisiones maker/taker). */
  riskAtMinSizeUsd: number;
  /** Beneficio neto si llega al TP con el tamaño mínimo (comisión maker en ambos lados). */
  netAtTpMinSizeUsd: number;
  reason: string;
}

/** ¿Se habría podido ejecutar con la cuenta real de 20 USD al 1%? (mínimo de contrato y costes de Kraken). */
export function liveExecutability(entry: number, stopLoss: number, takeProfit: number, sessionMult = 1): LiveExecutability {
  const budget = Math.min(PAPER.liveCapitalUsd * PAPER.liveRiskPct, PAPER.liveMaxRiskUsd);
  const approved = bootstrapNotional(budget, PAPER.liveCapitalUsd, entry, stopLoss, sessionMult);
  const minNotional = PAPER.minBaseSize * entry;
  const q = PAPER.minBaseSize;
  const riskAtMin = q * Math.abs(entry - stopLoss) + q * entry * PAPER.makerFee + q * stopLoss * PAPER.takerFee;
  const netAtTp = q * Math.abs(takeProfit - entry) - q * entry * PAPER.makerFee - q * takeProfit * PAPER.makerFee;
  const executable = approved >= minNotional && netAtTp > 0;
  return {
    executable,
    approvedNotionalUsd: Number(approved.toFixed(2)),
    minNotionalUsd: Number(minNotional.toFixed(2)),
    riskAtMinSizeUsd: Number(riskAtMin.toFixed(4)),
    netAtTpMinSizeUsd: Number(netAtTp.toFixed(4)),
    reason: executable
      ? 'OK'
      : approved < minNotional
        ? `MIN_SIZE: nocional aprobado $${approved.toFixed(2)} < mínimo $${minNotional.toFixed(2)}`
        : 'TP_NO_CUBRE_COSTES',
  };
}

export type SizeUnit = 'BASE' | 'USD_CONTRACTS';

export interface ExchangePositionInput {
  exchange?: string;
  side: 'LONG' | 'SHORT';
  rawSize: number;
  entryPrice: number;
  currentPrice: number;
  leverage: number;
  stopLoss?: number | null;
  takeProfit?: number | null;
  protectionStatus?: string;
  sizeUnit?: SizeUnit;
  contracts?: number | null;
  notionalUsd?: number | null;
  marginUsd?: number | null;
  unrealizedPnl?: number | null;
}

export interface NormalizedPositionMetrics {
  baseQty: number;
  notionalUsd: number;
  contracts: number | null;
  marginUsd: number;
  markPrice: number;
  pnlUsd: number;
  roePct: number;
  liqPrice: number | null;
  tpSlProgressPct: number | null;
  isBreakEvenProtected: boolean;
}

export interface ProtectionBadgeConfig {
  label: string;
  tone: 'be' | 'protected' | 'partial' | 'unprotected';
}

const DEFAULT_MAINTENANCE_MARGIN_RATE = 0.005;

/**
 * Normaliza unidades entre exchanges basados en contratos USD (p.ej. Kraken PF_XBTUSD)
 * y exchanges basados en moneda base (Bitget, Hyperliquid), calculando uPnL, ROE%,
 * margen, liquidación estimada y progreso entre SL y TP.
 */
export function computeExchangePositionMetrics(input: ExchangePositionInput): NormalizedPositionMetrics {
  const leverage = input.leverage > 0 ? input.leverage : 10;
  const entryPrice = input.entryPrice > 0 ? input.entryPrice : 0;
  const markPrice = input.currentPrice > 0 ? input.currentPrice : entryPrice;
  const dirMult = input.side === 'LONG' ? 1 : -1;

  const isUsdContracts =
    input.sizeUnit === 'USD_CONTRACTS' ||
    (input.exchange === 'kraken' && input.sizeUnit !== 'BASE' && input.rawSize >= 1);

  let contracts: number | null = input.contracts ?? null;
  let notionalUsd = 0;
  let baseQty = 0;

  if (isUsdContracts) {
    const rawContracts = Math.abs(contracts ?? input.rawSize);
    contracts = rawContracts;
    notionalUsd = input.notionalUsd && input.notionalUsd > 0 ? input.notionalUsd : rawContracts;
    baseQty = entryPrice > 0 ? notionalUsd / entryPrice : 0;
  } else {
    baseQty = Math.abs(input.rawSize);
    notionalUsd =
      input.notionalUsd && input.notionalUsd > 0
        ? input.notionalUsd
        : entryPrice > 0
          ? baseQty * entryPrice
          : 0;
  }

  const marginUsd =
    input.marginUsd && input.marginUsd > 0
      ? input.marginUsd
      : leverage > 0
        ? notionalUsd / leverage
        : notionalUsd;

  const pnlUsd =
    entryPrice > 0 && markPrice > 0 && baseQty > 0
      ? Number(((markPrice - entryPrice) * baseQty * dirMult).toFixed(2))
      : Number((input.unrealizedPnl ?? 0).toFixed(2));

  const roePct =
    marginUsd > 0
      ? Number(((pnlUsd / marginUsd) * 100).toFixed(2))
      : entryPrice > 0 && markPrice > 0
        ? Number((((markPrice - entryPrice) / entryPrice) * 100 * leverage * dirMult).toFixed(2))
        : 0;

  let liqPrice: number | null = null;
  if (entryPrice > 0 && leverage > 1) {
    const liqFactor =
      input.side === 'LONG'
        ? 1 - 1 / leverage + DEFAULT_MAINTENANCE_MARGIN_RATE
        : 1 + 1 / leverage - DEFAULT_MAINTENANCE_MARGIN_RATE;
    liqPrice = liqFactor > 0 ? Number((entryPrice * liqFactor).toFixed(2)) : null;
  }

  const sl = input.stopLoss ?? 0;
  const tp = input.takeProfit ?? 0;
  const isBreakEvenProtected =
    entryPrice > 0 && sl > 0 && (input.side === 'LONG' ? sl >= entryPrice : sl <= entryPrice);

  let tpSlProgressPct: number | null = null;
  if (sl > 0 && tp > 0 && markPrice > 0) {
    const span = input.side === 'LONG' ? tp - sl : sl - tp;
    if (span > 0) {
      const rawPct = input.side === 'LONG' ? ((markPrice - sl) / span) * 100 : ((sl - markPrice) / span) * 100;
      tpSlProgressPct = Math.min(100, Math.max(0, Number(rawPct.toFixed(1))));
    }
  }

  return {
    baseQty: Number(baseQty.toFixed(6)),
    notionalUsd: Number(notionalUsd.toFixed(2)),
    contracts,
    marginUsd: Number(marginUsd.toFixed(2)),
    markPrice,
    pnlUsd,
    roePct,
    liqPrice,
    tpSlProgressPct,
    isBreakEvenProtected
  };
}

/**
 * Resuelve la etiqueta visual de protección, corrigiendo el falso positivo
 * "UNPROTECTED" cuando el SL ya está movido a break-even o ganancia asegurada.
 */
export function getProtectionBadgeConfig(
  protectionStatus: string | undefined,
  isBreakEvenProtected: boolean
): ProtectionBadgeConfig {
  if (isBreakEvenProtected) {
    return { label: 'BE LOCKED', tone: 'be' };
  }
  if (protectionStatus === 'PROTECTED') {
    return { label: 'PROTECTED', tone: 'protected' };
  }
  if (protectionStatus === 'PARTIALLY_PROTECTED') {
    return { label: 'PARTIAL SL/TP', tone: 'partial' };
  }
  return { label: protectionStatus || 'UNPROTECTED', tone: 'unprotected' };
}

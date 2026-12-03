/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { db } from '../db/index.ts';
import { settings } from '../db/schema.ts';
import { inArray, eq } from 'drizzle-orm';

export interface UnifiedRiskSettings {
  userId: number | null;
  maxDailyDrawdown: number;
  maxTotalDrawdown: number;
  maxDailyDrawdownUSD: number;
  maxTotalDrawdownUSD: number;
  accountSizeUSD: number;
  maxAtrVolatility: number;
  maxBitgetSpread: number;
  defaultWinRate: number;
  maxRiskPerTradePct: number;
  kellyMultiplierFraction: number;
  rawSettings: Record<string, any>;
}

export const DEFAULT_UNIFIED_RISK_SETTINGS: Omit<UnifiedRiskSettings, 'userId' | 'rawSettings'> = {
  maxDailyDrawdown: 0.05,
  maxTotalDrawdown: 0.10,
  maxDailyDrawdownUSD: 500,
  maxTotalDrawdownUSD: 1000,
  accountSizeUSD: 10000,
  maxAtrVolatility: 0.05,
  maxBitgetSpread: 0.002,
  defaultWinRate: 0.55,
  maxRiskPerTradePct: 0.02,
  kellyMultiplierFraction: 0.25,
};

/**
 * Unifies reading `global_risk_limits`, `global_risk_limit`, and `kelly_multiplier`
 * from PostgreSQL so snake_case legacy keys and camelCase adaptive settings never diverge.
 */
export async function loadUnifiedRiskSettings(): Promise<UnifiedRiskSettings> {
  try {
    const rows = await db
      .select()
      .from(settings)
      .where(inArray(settings.key, ['global_risk_limits', 'global_risk_limit', 'kelly_multiplier']))
      .limit(5);

    const pluralRow = rows.find((r) => r.key === 'global_risk_limits');
    const singularRow = rows.find((r) => r.key === 'global_risk_limit');
    const kellyRow = rows.find((r) => r.key === 'kelly_multiplier');

    const pluralVal = (pluralRow?.value as Record<string, any>) || {};
    const singularVal = (singularRow?.value as Record<string, any>) || {};
    const kellyVal = (kellyRow?.value as Record<string, any>) || {};

    const merged = { ...singularVal, ...pluralVal };

    const totalDdFromSingular =
      typeof singularVal.max_drawdown_pct === 'number'
        ? singularVal.max_drawdown_pct / 100
        : undefined;
    const riskPerTradeFromSingular =
      typeof singularVal.max_risk_per_trade_pct === 'number'
        ? singularVal.max_risk_per_trade_pct / 100
        : undefined;

    return {
      userId: pluralRow?.userId ?? singularRow?.userId ?? kellyRow?.userId ?? null,
      maxDailyDrawdown: merged.maxDailyDrawdown ?? DEFAULT_UNIFIED_RISK_SETTINGS.maxDailyDrawdown,
      maxTotalDrawdown:
        merged.maxTotalDrawdown ?? totalDdFromSingular ?? DEFAULT_UNIFIED_RISK_SETTINGS.maxTotalDrawdown,
      maxDailyDrawdownUSD: merged.maxDailyDrawdownUSD ?? DEFAULT_UNIFIED_RISK_SETTINGS.maxDailyDrawdownUSD,
      maxTotalDrawdownUSD: merged.maxTotalDrawdownUSD ?? DEFAULT_UNIFIED_RISK_SETTINGS.maxTotalDrawdownUSD,
      accountSizeUSD: merged.accountSizeUSD ?? DEFAULT_UNIFIED_RISK_SETTINGS.accountSizeUSD,
      maxAtrVolatility: merged.maxAtrVolatility ?? DEFAULT_UNIFIED_RISK_SETTINGS.maxAtrVolatility,
      maxBitgetSpread: merged.maxBitgetSpread ?? DEFAULT_UNIFIED_RISK_SETTINGS.maxBitgetSpread,
      defaultWinRate: merged.defaultWinRate ?? DEFAULT_UNIFIED_RISK_SETTINGS.defaultWinRate,
      maxRiskPerTradePct: riskPerTradeFromSingular ?? DEFAULT_UNIFIED_RISK_SETTINGS.maxRiskPerTradePct,
      kellyMultiplierFraction:
        typeof kellyVal.fraction === 'number'
          ? kellyVal.fraction
          : DEFAULT_UNIFIED_RISK_SETTINGS.kellyMultiplierFraction,
      rawSettings: merged,
    };
  } catch {
    return {
      userId: null,
      ...DEFAULT_UNIFIED_RISK_SETTINGS,
      rawSettings: {},
    };
  }
}

/**
 * Synchronizes `global_risk_limits` and `global_risk_limit` in PostgreSQL on settings update.
 */
export async function syncRiskLimitSettings(
  userId: number,
  mergedLimitsPayload: Record<string, any>
): Promise<void> {
  const rows = await db
    .select()
    .from(settings)
    .where(inArray(settings.key, ['global_risk_limits', 'global_risk_limit']));

  const pluralRow = rows.find((r) => r.key === 'global_risk_limits');
  if (pluralRow) {
    await db
      .update(settings)
      .set({ value: mergedLimitsPayload, updatedAt: new Date() })
      .where(eq(settings.id, pluralRow.id));
  } else {
    await db.insert(settings).values({
      userId,
      key: 'global_risk_limits',
      value: mergedLimitsPayload,
      updatedAt: new Date(),
    });
  }
}

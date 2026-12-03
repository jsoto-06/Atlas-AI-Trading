import { describe, expect, it } from 'vitest';
import {
  computeExchangePositionMetrics,
  getProtectionBadgeConfig
} from '../../src/frontend/utils/position-metrics.ts';

describe('computeExchangePositionMetrics', () => {
  it('converts Kraken USD contracts (424 ct) into BTC quantity and accurate USD PnL instead of inflating by 424 BTC', () => {
    const metrics = computeExchangePositionMetrics({
      exchange: 'kraken',
      side: 'SHORT',
      rawSize: 424,
      entryPrice: 59547,
      currentPrice: 59185,
      leverage: 10,
      stopLoss: 59475.54,
      takeProfit: 58851.17,
      protectionStatus: 'UNPROTECTED',
      sizeUnit: 'USD_CONTRACTS',
      contracts: 424,
      notionalUsd: 424,
      marginUsd: 42.4
    });

    expect(metrics.contracts).toBe(424);
    expect(metrics.notionalUsd).toBe(424);
    expect(metrics.marginUsd).toBe(42.4);
    expect(metrics.baseQty).toBeCloseTo(0.00712, 4);
    expect(metrics.pnlUsd).toBeCloseTo(2.58, 1);
    expect(metrics.pnlUsd).toBeLessThan(10);
    expect(metrics.roePct).toBeCloseTo(6.08, 1);
    expect(metrics.isBreakEvenProtected).toBe(true);
    expect(metrics.tpSlProgressPct).toBeCloseTo(46.5, 0);
  });

  it('handles base-coin exchanges (Bitget/Hyperliquid) and manual orders cleanly', () => {
    const metrics = computeExchangePositionMetrics({
      exchange: 'hyperliquid',
      side: 'LONG',
      rawSize: 0.01,
      entryPrice: 60000,
      currentPrice: 60600,
      leverage: 10,
      stopLoss: 59400,
      takeProfit: 61200,
      sizeUnit: 'BASE'
    });

    expect(metrics.contracts).toBeNull();
    expect(metrics.baseQty).toBe(0.01);
    expect(metrics.notionalUsd).toBe(600);
    expect(metrics.marginUsd).toBe(60);
    expect(metrics.pnlUsd).toBe(6);
    expect(metrics.roePct).toBe(10);
    expect(metrics.isBreakEvenProtected).toBe(false);
    expect(metrics.tpSlProgressPct).toBe(66.7);
  });

  it('marks BE LOCKED badge when SHORT stopLoss is below entryPrice even if legacy status says UNPROTECTED', () => {
    const beBadge = getProtectionBadgeConfig('UNPROTECTED', true);
    expect(beBadge).toEqual({ label: 'BE LOCKED', tone: 'be' });

    const regularBadge = getProtectionBadgeConfig('PROTECTED', false);
    expect(regularBadge).toEqual({ label: 'PROTECTED', tone: 'protected' });
  });
});

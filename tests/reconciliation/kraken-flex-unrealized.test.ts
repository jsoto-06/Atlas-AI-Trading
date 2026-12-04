import { describe, it, expect, vi, afterEach } from 'vitest';
import { KrakenFuturesBroker, krakenFlexUnrealizedPnl } from '../../src/execution/brokers/kraken-broker.ts';

// Respuesta real de /accounts (flex) con un SHORT abierto en beneficio (valores del 2026-12-04).
const flex = {
  initialMargin: 0.48212, availableMargin: 19.64848, balanceValue: 20.2299,
  portfolioValue: 20.253512446719473, pnl: 0.02350870085253191,
  unrealizedFunding: 0.00010374586693879459, totalUnrealized: 0.023612446719470704,
  marginEquity: 20.154212446719473, type: 'multiCollateralMarginAccount',
};

describe('PnL no realizado de la cuenta flex de Kraken', () => {
  afterEach(() => vi.restoreAllMocks());

  it('usa totalUnrealized (Kraken no envía unrealizedPnl)', () => {
    expect(krakenFlexUnrealizedPnl(flex)).toBeCloseTo(0.0236, 4);
  });

  it('si falta totalUnrealized suma pnl + funding; si no hay nada, 0', () => {
    expect(krakenFlexUnrealizedPnl({ pnl: '0.02', unrealizedFunding: '0.001' })).toBeCloseTo(0.021, 6);
    expect(krakenFlexUnrealizedPnl({ unrealizedPnl: '-0.05' })).toBeCloseTo(-0.05, 6);
    expect(krakenFlexUnrealizedPnl({})).toBe(0);
  });

  it('getAccountState real: equity realizada = portfolioValue − PnL abierto ≈ balanceValue', async () => {
    const prev = process.env.KRAKEN_MODO_REAL;
    process.env.KRAKEN_MODO_REAL = 'true';
    try {
      const b: any = new KrakenFuturesBroker();
      vi.spyOn(b, 'isReal').mockReturnValue(true);
      vi.spyOn(b, 'sendSignedRequest').mockResolvedValue({ accounts: { flex } });
      const st = await b.getAccountState('USD');
      expect(st.unrealizedPnl).toBeCloseTo(0.0236, 4);
      expect(st.totalEquity).toBeCloseTo(20.2535, 4);
      // Antes del fix: 20.2535 − 0 vs cohorte 20.2302 → Δ 0.0233 > 0.02 (entradas bloqueadas).
      expect(Math.abs(st.totalEquity - st.unrealizedPnl - 20.2302)).toBeLessThan(0.02);
    } finally {
      process.env.KRAKEN_MODO_REAL = prev;
    }
  });
});

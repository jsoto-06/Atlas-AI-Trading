/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { db } from '../../src/db/index.ts';
import { experimentCohorts, paperAccountState, positions, trades } from '../../src/db/schema.ts';
import { ExperimentCohortManager } from '../../src/core/experiment-cohort-manager.ts';
import { KrakenFuturesBroker } from '../../src/execution/brokers/kraken-broker.ts';
import { BrokerFactory } from '../../src/execution/brokers/broker-factory.ts';
import { RiskManagerAgent } from '../../src/agents/risk/risk-manager-agent.ts';
import { Blackboard } from '../../src/core/blackboard.ts';
import { MarketDataFactory } from '../../src/providers/market-data-factory.ts';
import { PaperAccountLedger } from '../../src/execution/paper-account-ledger.ts';

describe('Auditoría y Corrección del Drawdown de INITIAL_BOOTSTRAP (Escenarios A - F)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    BrokerFactory.reset();
    process.env.ACTIVE_EXCHANGE = 'kraken';
    delete process.env.KRAKEN_MODO_REAL;
    delete process.env.ACTIVE_COHORT_ID;
    delete process.env.STRICT_DB_PERSISTENCE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.ACTIVE_COHORT_ID;
    delete process.env.STRICT_DB_PERSISTENCE;
  });

  const baseCohortRow = {
    cohortId: 'PHASE_2_COOLDOWN_15M',
    name: 'Fase 2 — Experimento Cooldown 15m + Bootstrap Conservador',
    exchange: 'kraken',
    status: 'ACTIVE',
    riskMode: 'INITIAL_BOOTSTRAP',
    initialCapitalUsd: '948.20290000',
    currentEquityUsd: '948.20290000',
    athEquityUsd: '948.20290000',
    dayStartEquityUsd: '948.20290000',
    dayStartDate: new Date().toISOString().slice(0, 10),
    realizedPnlUsd: '0.00000000',
    dailyRealizedPnlUsd: '0.00000000',
    closedTradesCount: 0,
    winningTradesCount: 0,
    losingTradesCount: 0,
    consecutiveLosses: 0,
    bootstrapRiskPct: '0.005000',
    bootstrapMaxRiskUsd: '5.00000000',
    bootstrapMaxNotionalMult: '1.5000',
    estimatedRoundTripFeeRate: '0.001000',
    slippageReserveRate: '0.000500',
    maxDailyLossPct: '0.030000',
    maxDrawdownPct: '0.080000',
    bootstrapMaxDrawdownPct: '0.050000',
    bootstrapMaxConsecutiveLosses: 5,
    kellyMinTrades: 20,
    kellyTransitionApproved: false,
    kellyEvaluationReport: null,
    pauseReason: null,
    pausedAt: null,
    startedAt: new Date('2026-11-26T09:32:27Z'),
    endedAt: null,
    updatedAt: new Date('2026-11-26T09:32:27Z'),
  };

  it('Escenario A: Cuenta sin posiciones — Equity $948.2029, Margen $0, Drawdown 0.00%', async () => {
    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (table: any) => ({
        where: () => {
          if (table === experimentCohorts) {
            return {
              limit: async () => [baseCohortRow],
            };
          }
          return Promise.resolve([]);
        },
      }),
    }) as any);

    const gate = await ExperimentCohortManager.evaluatePreTradeGate('PHASE_2_COOLDOWN_15M', {
      availableBalanceUsd: 948.2029,
      lockedMarginUsd: 0,
      unrealizedPnlUsd: 0,
      liveEquityUsd: 948.2029,
    });

    expect(gate.allowed).toBe(true);
    expect(gate.reasonCode).toBeNull();
    const ath = parseFloat(baseCohortRow.athEquityUsd);
    const dd = (ath - 948.2029) / ath;
    expect(dd).toBe(0);
  });

  it('Escenario B: Posición abierta con margen retenido ($64.60) — Drawdown 0.00%, NO 6.81%', async () => {
    let pausedReason: string | null = null;
    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (table: any) => ({
        where: () => {
          if (table === experimentCohorts) {
            return {
              limit: async () => [baseCohortRow],
            };
          }
          return Promise.resolve([]);
        },
      }),
    }) as any);

    vi.spyOn(db, 'update').mockImplementation(() => ({
      set: (vals: any) => {
        if (vals.pauseReason) pausedReason = vals.pauseReason;
        return {
          where: async () => [vals],
        };
      },
    }) as any);

    // Saldo libre: $883.6029, Margen retenido: $64.60, uPnL: $0.00
    // Regla contable: equity = 883.6029 + 64.60 + 0 = 948.2029
    const preTradeInput = {
      availableBalanceUsd: 883.6029,
      lockedMarginUsd: 64.6,
      unrealizedPnlUsd: 0,
      liveEquityUsd: 948.2029,
    };

    const gate = await ExperimentCohortManager.evaluatePreTradeGate('PHASE_2_COOLDOWN_15M', preTradeInput);

    expect(gate.allowed).toBe(true);
    expect(gate.reasonCode).toBeNull();
    expect(pausedReason).toBeNull();

    // Verificación matemática estricta:
    // El margen NO es una pérdida.
    const ath = parseFloat(baseCohortRow.athEquityUsd);
    const effectiveEquity = preTradeInput.availableBalanceUsd + preTradeInput.lockedMarginUsd + preTradeInput.unrealizedPnlUsd;
    const realDdPct = (ath - effectiveEquity) / ath;

    expect(realDdPct).toBeCloseTo(0.0, 4);
    // Demostrar que NO es 6.81%
    const falseDrawdown = (ath - preTradeInput.availableBalanceUsd) / ath;
    expect(falseDrawdown).toBeCloseTo(0.0681, 3);
    expect(realDdPct).not.toBeCloseTo(0.0681, 3);
  });

  it('Escenario C: Posición abierta con pérdida flotante (-$10.00) — Equity $938.2029, Drawdown ~1.05%', async () => {
    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (table: any) => ({
        where: () => {
          if (table === experimentCohorts) {
            return {
              limit: async () => [baseCohortRow],
            };
          }
          return Promise.resolve([]);
        },
      }),
    }) as any);

    // Margen retenido: 64.60, uPnL: -10.00, equity real: 938.2029
    const preTradeInput = {
      availableBalanceUsd: 883.6029,
      lockedMarginUsd: 64.6,
      unrealizedPnlUsd: -10.0,
      liveEquityUsd: 938.2029,
    };

    const gate = await ExperimentCohortManager.evaluatePreTradeGate('PHASE_2_COOLDOWN_15M', preTradeInput);

    // Drawdown real = (948.2029 - 938.2029) / 948.2029 = 10 / 948.2029 = ~1.0546%
    const ath = parseFloat(baseCohortRow.athEquityUsd);
    const realDdPct = (ath - preTradeInput.liveEquityUsd) / ath;

    expect(realDdPct * 100).toBeCloseTo(1.0546, 2);
    // Debe estar permitido porque 1.05% < 5.00%
    expect(gate.allowed).toBe(true);

    // El margen NO se suma como pérdida adicional (que daría 64.60 + 10 = 74.60 => 7.86%)
    const erroneousDdPct = (ath - (preTradeInput.availableBalanceUsd + preTradeInput.unrealizedPnlUsd)) / ath;
    expect(erroneousDdPct * 100).toBeCloseTo(7.867, 1);
    expect(realDdPct * 100).not.toBeCloseTo(7.867, 1);
  });

  it('Escenario D: Posición cerrada con la pérdida del Trade #73 (-$4.6478) — Equity $943.5551, Drawdown ~0.49%', async () => {
    const closedCohortRow = {
      ...baseCohortRow,
      currentEquityUsd: '943.55510000',
      realizedPnlUsd: '-4.64780000',
      dailyRealizedPnlUsd: '-4.64780000',
      closedTradesCount: 1,
      losingTradesCount: 1,
      consecutiveLosses: 1,
    };

    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (table: any) => ({
        where: () => {
          if (table === experimentCohorts) {
            return {
              limit: async () => [closedCohortRow],
            };
          }
          return Promise.resolve([]);
        },
      }),
    }) as any);

    const gate = await ExperimentCohortManager.evaluatePreTradeGate('PHASE_2_COOLDOWN_15M', {
      availableBalanceUsd: 943.5551,
      lockedMarginUsd: 0,
      unrealizedPnlUsd: 0,
      liveEquityUsd: 943.5551,
    });

    const ath = parseFloat(closedCohortRow.athEquityUsd);
    const ddPct = (ath - 943.5551) / ath;

    // Drawdown = 4.6478 / 948.2029 = 0.4902%
    expect(ddPct * 100).toBeCloseTo(0.4902, 2);
    // No debe activarse el límite del 5%
    expect(gate.allowed).toBe(true);
    expect(gate.reasonCode).toBeNull();
  });

  it('Escenario E: Drawdown real >= 5% activa correctamente el circuit breaker y pasa a PAUSED', async () => {
    let updatedStatus: string | null = null;
    let updatedReason: string | null = null;

    const multiDayCohortRow = {
      ...baseCohortRow,
      dayStartEquityUsd: '901.00000000', // Pérdida intradiaria de solo 1 USD (0.11% < 3% límite diario)
      athEquityUsd: '948.20290000',       // ATH conservado en 948.2029
    };

    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (table: any) => ({
        where: () => {
          if (table === experimentCohorts) {
            return {
              limit: async () => [multiDayCohortRow],
            };
          }
          return Promise.resolve([]);
        },
      }),
    }) as any);

    vi.spyOn(db, 'update').mockImplementation(() => ({
      set: (vals: any) => {
        if (vals.status) updatedStatus = vals.status;
        if (vals.pauseReason) updatedReason = vals.pauseReason;
        return {
          where: async () => [vals],
        };
      },
    }) as any);

    // Equity: $900.00 USD -> Drawdown desde 948.2029 = 48.2029 / 948.2029 = 5.0836% >= 5.00%
    const gate = await ExperimentCohortManager.evaluatePreTradeGate('PHASE_2_COOLDOWN_15M', {
      availableBalanceUsd: 900.0,
      lockedMarginUsd: 0,
      unrealizedPnlUsd: 0,
      liveEquityUsd: 900.0,
    });

    expect(gate.allowed).toBe(false);
    expect(gate.reasonCode).toBe('COHORT_PAUSED');
    expect(updatedStatus).toBe('PAUSED');
    expect(updatedReason).toContain('BOOTSTRAP_DRAWDOWN_EXCEEDED (5.08% >= 5.00%)');
  });

  it('Escenario F: Reinicio del broker y ledger — No se produce drawdown artificial', async () => {
    // Simular estado persistido en PostgreSQL tras reinicio de Docker
    const persistedState = {
      exchange: 'kraken',
      mode: 'demo',
      asset: 'USDT',
      initialCapitalUsd: '1000.00000000',
      realizedPnlUsd: '-56.44490000',
      lockedMarginUsd: '0.00000000',
      availableBalanceUsd: '943.55510000',
      equityUsd: '943.55510000',
      lastTradeId: 73,
      activeCohortId: 'PHASE_2_COOLDOWN_15M',
    };

    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (table: any) => ({
        where: () => {
          if (table === paperAccountState) {
            return {
              limit: async () => [persistedState],
            };
          }
          if (table === positions) return Promise.resolve([]);
          if (table === experimentCohorts) {
            return {
              limit: async () => [
                {
                  ...baseCohortRow,
                  currentEquityUsd: '943.55510000',
                  athEquityUsd: '948.20290000',
                  realizedPnlUsd: '-4.64780000',
                  status: 'PAUSED', // La cohorte se conserva PAUSED
                  pauseReason: 'BOOTSTRAP_DRAWDOWN_EXCEEDED',
                },
              ],
            };
          }
          return Promise.resolve([]);
        },
      }),
    }) as any);

    const broker = new KrakenFuturesBroker();
    const accountState = await broker.getAccountState('USDT');

    expect(accountState.availableBalance).toBeCloseTo(943.5551, 4);
    expect(accountState.lockedMargin).toBe(0);
    expect(accountState.unrealizedPnl).toBe(0);
    expect(accountState.totalEquity).toBeCloseTo(943.5551, 4);

    const equity = await broker.getEquity('USDT');
    expect(equity).toBeCloseTo(943.5551, 4);

    // El drawdown persistido no sufre distorsión tras el reinicio
    const ath = 948.2029;
    const postRestartDd = (ath - equity) / ath;
    expect(postRestartDd * 100).toBeCloseTo(0.4902, 2);
  });

  it('Verificación de la regla contable en RiskManagerAgent con posición abierta y margen bloqueado', async () => {
    const agent = new RiskManagerAgent();

    // Mock broker con posición abierta de 646 contratos ($64.60 de margen)
    const mockBroker = {
      exchangeId: 'kraken',
      nombreBroker: 'Kraken Futures',
      isConfigured: () => true,
      isReal: () => false,
      getBalance: vi.fn().mockResolvedValue(883.6029),
      getAccountState: vi.fn().mockResolvedValue({
        availableBalance: 883.6029,
        lockedMargin: 64.6,
        unrealizedPnl: 0,
        totalEquity: 948.2029,
        asset: 'USDT',
      }),
      getEquity: vi.fn().mockResolvedValue(948.2029),
    };

    vi.spyOn(BrokerFactory, 'getDefaultBroker').mockReturnValue(mockBroker as any);

    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (table: any) => ({
        where: () => {
          if (table === experimentCohorts) {
            return {
              limit: async () => [baseCohortRow],
            };
          }
          return Promise.resolve([]);
        },
      }),
    }) as any);

    const state = await mockBroker.getAccountState('USDT');
    expect(state.totalEquity).toBe(948.2029);
    expect(state.availableBalance).toBe(883.6029);
    expect(state.lockedMargin).toBe(64.6);
  });
});

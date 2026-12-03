import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { db } from '../../src/db/index.ts';
import {
  experimentCohorts,
  paperAccountState,
  positions,
  settings,
  trades,
} from '../../src/db/schema.ts';
import { KrakenFuturesBroker } from '../../src/execution/brokers/kraken-broker.ts';
import { HyperliquidBroker } from '../../src/execution/brokers/hyperliquid-broker.ts';
import { BrokerFactory } from '../../src/execution/brokers/broker-factory.ts';
import { ReconciliationEngine } from '../../src/execution/reconciliation-engine.ts';
import { OrderRouter } from '../../src/execution/order-router.ts';
import { ExperimentCohortManager } from '../../src/core/experiment-cohort-manager.ts';
import { loadUnifiedRiskSettings } from '../../src/core/risk-settings.ts';
import { RiskManagerAgent } from '../../src/agents/risk/risk-manager-agent.ts';
import { Blackboard } from '../../src/core/blackboard.ts';
import { MarketDataFactory } from '../../src/providers/market-data-factory.ts';
import { CooldownManager } from '../../src/execution/cooldown-manager.ts';

describe('ATLAS FASE 2 — Cohorts, Reconciliación Contable ($948.2029), Bootstrap y Gate Kelly 20 Trades', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    CooldownManager.getInstance().reset();
    BrokerFactory.reset();
    process.env.ACTIVE_EXCHANGE = 'kraken';
    delete process.env.KRAKEN_MODO_REAL;
    delete process.env.HYPERLIQUID_MODO_REAL;
    delete process.env.ACTIVE_COHORT_ID;
    delete process.env.STRICT_DB_PERSISTENCE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.ACTIVE_COHORT_ID;
    delete process.env.STRICT_DB_PERSISTENCE;
  });

  it('1. Reconstrucción de simBalance en Kraken y Hyperliquid tras reinicio desde PostgreSQL (sin reset a 1000)', async () => {
    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (table: any) => ({
        where: () => {
          if (table === positions) return Promise.resolve([]);
          if (table === paperAccountState) {
            return {
              limit: async () => [
                {
                  exchange: 'kraken',
                  mode: 'demo',
                  asset: 'USDT',
                  initialCapitalUsd: '1000.00000000',
                  realizedPnlUsd: '-51.79710000',
                  lockedMarginUsd: '0.00000000',
                  availableBalanceUsd: '948.20290000',
                  equityUsd: '948.20290000',
                  lastTradeId: 52,
                  activeCohortId: 'PHASE_2_COOLDOWN_15M',
                },
              ],
            };
          }
          return Promise.resolve([]);
        },
      }),
    }) as any);

    const kraken = new KrakenFuturesBroker();
    const krakenBalance = await kraken.getBalance('USDT');
    expect(krakenBalance).toBeCloseTo(948.2029, 4);

    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (table: any) => ({
        where: () => {
          if (table === positions) return Promise.resolve([]);
          if (table === paperAccountState) {
            return {
              limit: async () => [
                {
                  exchange: 'hyperliquid',
                  mode: 'demo',
                  asset: 'USDC',
                  initialCapitalUsd: '1000.00000000',
                  realizedPnlUsd: '-35.50000000',
                  lockedMarginUsd: '0.00000000',
                  availableBalanceUsd: '964.50000000',
                  equityUsd: '964.50000000',
                  lastTradeId: 10,
                  activeCohortId: 'PHASE_2_COOLDOWN_15M',
                },
              ],
            };
          }
          return Promise.resolve([]);
        },
      }),
    }) as any);

    const hl = new HyperliquidBroker();
    const hlBalance = await hl.getBalance('USDC');
    expect(hlBalance).toBeCloseTo(964.5, 4);
  });

  it('2. verifyCapitalIntegrity() aprueba <= $0.02 USD y OrderRouter bloquea nuevas órdenes si hay discrepancia', async () => {
    process.env.STRICT_DB_PERSISTENCE = 'true';
    process.env.ACTIVE_COHORT_ID = 'PHASE_2_COOLDOWN_15M';

    const broker: any = {
      exchangeId: 'kraken',
      nombreBroker: 'Kraken Futures',
      isConfigured: () => false,
      isReal: () => false,
      getBalance: vi.fn().mockResolvedValue(948.2029),
      getPosition: vi.fn().mockResolvedValue(null),
    };

    const closed52 = [
      {
        id: 1,
        exchange: 'kraken',
        status: 'CLOSED',
        cohortId: 'PHASE_1_BASELINE',
        grossPnl: '10.7459',
        fee: '62.5430',
        funding: '0',
        netPnl: '-51.7971',
        pnl: '-51.7971',
      },
    ];

    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (table: any) => ({
        where: () => {
          if (table === paperAccountState) {
            return {
              limit: async () => [
                {
                  exchange: 'kraken',
                  mode: 'demo',
                  asset: 'USDT',
                  initialCapitalUsd: '1000.00000000',
                  realizedPnlUsd: '-51.79710000',
                  lockedMarginUsd: '0',
                  availableBalanceUsd: '948.20290000',
                  equityUsd: '948.20290000',
                },
              ],
            };
          }
          if (table === trades) return Promise.resolve(closed52);
          if (table === positions) return Promise.resolve([]);
          if (table === experimentCohorts) {
            return {
              limit: async () => [
                {
                  cohortId: 'PHASE_2_COOLDOWN_15M',
                  name: 'Fase 2',
                  exchange: 'kraken',
                  status: 'ACTIVE',
                  riskMode: 'INITIAL_BOOTSTRAP',
                  initialCapitalUsd: '948.2029',
                  currentEquityUsd: '948.2029',
                  athEquityUsd: '948.2029',
                  dayStartEquityUsd: '948.2029',
                  dayStartDate: new Date().toISOString().slice(0, 10),
                  realizedPnlUsd: '0',
                  dailyRealizedPnlUsd: '0',
                  closedTradesCount: 0,
                  winningTradesCount: 0,
                  losingTradesCount: 0,
                  consecutiveLosses: 0,
                  bootstrapRiskPct: '0.005',
                  bootstrapMaxRiskUsd: '5',
                  bootstrapMaxNotionalMult: '1.5',
                  estimatedRoundTripFeeRate: '0.001',
                  slippageReserveRate: '0.0005',
                  maxDailyLossPct: '0.03',
                  maxDrawdownPct: '0.08',
                  bootstrapMaxDrawdownPct: '0.05',
                  bootstrapMaxConsecutiveLosses: 5,
                  kellyMinTrades: 20,
                  kellyTransitionApproved: false,
                },
              ],
            };
          }
          return { limit: async () => [] };
        },
      }),
    }) as any);

    vi.spyOn(db, 'insert').mockReturnValue({ values: async () => ({}) } as any);

    const recon = ReconciliationEngine.getInstance();
    const okReport = await recon.verifyCapitalIntegrity(broker, 0.02);
    expect(okReport.ok).toBe(true);
    expect(okReport.ledgerEquityUsd).toBeCloseTo(948.2029, 4);

    // Ahora simular discrepancia: broker dice 1000 cuando ledger/persistido dicen 948.2029
    broker.getBalance.mockResolvedValue(1000);
    const badReport = await recon.verifyCapitalIntegrity(broker, 0.02);
    expect(badReport.ok).toBe(false);
    expect(badReport.reasonCode).toBe('CAPITAL_RECONCILIATION_MISMATCH');
    expect(badReport.deltas.brokerVsLedger).toBeGreaterThan(50);

    // OrderRouter debe rechazar despacho y NO llamar orderManager.submitOrder
    const orderManagerMock: any = { submitOrder: vi.fn() };
    const router = new OrderRouter(broker, orderManagerMock);
    const now = Date.now();
    Blackboard.getInstance().writeAssessment('BTC/USDT', '15m', {
      agentName: 'Supervisor',
      timestamp: now,
      score: 60,
      confidence: 0.9,
      data: { final_decision: 'BUY' },
      justification: 'Test BUY',
    });

    const dispatchRes = await router.dispatchOrder({
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      timestamp: now,
      safe_to_operate: true,
      max_position_size: 500,
      calculated_stop_loss: 59000,
      calculated_take_profit: 62000,
      trailing_stop_activation: 61000,
      kelly_fraction: 0,
      risk_reward_ratio: 2.25,
      rejection_reason: null,
      justificacionConsolidada: 'Test',
    });

    expect(dispatchRes.exitoso).toBe(false);
    expect(dispatchRes.error).toBe('CAPITAL_RECONCILIATION_MISMATCH');
    expect(orderManagerMock.submitOrder).not.toHaveBeenCalled();
  });

  it('3. Fórmula Bootstrap (0.50%, tope $5 incl. fee 0.10% + slippage 0.05%, cap 1.5x equity) y unificación global_risk_limit/limits', async () => {
    const boot = ExperimentCohortManager.calculateBootstrapSizing({
      cohort: {
        bootstrapRiskPct: 0.005,
        bootstrapMaxRiskUsd: 5,
        bootstrapMaxNotionalMult: 1.5,
        estimatedRoundTripFeeRate: 0.001,
        slippageReserveRate: 0.0005,
      },
      currentEquityUsd: 948.2029,
      entryPrice: 60828,
      atrVal: 183.77,
    });

    expect(boot.sizingMode).toBe('INITIAL_BOOTSTRAP');
    expect(boot.allowed).toBe(true);
    expect(boot.riskBudgetUsd).toBeCloseTo(4.741, 3);
    expect(boot.expectedNetLossUsd).toBeLessThanOrEqual(5.0);
    expect(boot.notionalUsd).toBeLessThanOrEqual(948.2029 * 1.5);
    expect(boot.netRiskRewardRatio).toBeGreaterThanOrEqual(1.5);

    // Cuando ATR es demasiado estrecho frente a comisiones/slippage, debe bloquear por R:R neto < 1.5
    const narrowAtr = ExperimentCohortManager.calculateBootstrapSizing({
      cohort: {
        bootstrapRiskPct: 0.005,
        bootstrapMaxRiskUsd: 5,
        bootstrapMaxNotionalMult: 1.5,
        estimatedRoundTripFeeRate: 0.001,
        slippageReserveRate: 0.0005,
      },
      currentEquityUsd: 948.2029,
      entryPrice: 60000,
      atrVal: 20, // SL=40 (0.067%), TP=90 (0.15%) -> igual a comisiones+slippage (0.15%) => netProfit <= 0
    });
    expect(narrowAtr.allowed).toBe(false);
    expect(narrowAtr.notionalUsd).toBe(0);

    // Unificación de settings `global_risk_limit` y `global_risk_limits`
    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [
            { userId: 1, key: 'global_risk_limit', value: { max_drawdown_pct: 8.0, max_risk_per_trade_pct: 2.0 } },
            { userId: 1, key: 'kelly_multiplier', value: { fraction: 0.25 } },
          ],
        }),
      }),
    }) as any);

    const unified = await loadUnifiedRiskSettings();
    expect(unified.maxTotalDrawdown).toBeCloseTo(0.08, 4);
    expect(unified.maxRiskPerTradePct).toBeCloseTo(0.02, 4);
    expect(unified.kellyMultiplierFraction).toBeCloseTo(0.25, 4);
  });

  it('4. Circuit breakers (5 pérdidas consecutivas y DD 5% Bootstrap) pasan la fase a PAUSED y bloquean nuevas entradas', async () => {
    const updateCalls: any[] = [];
    vi.spyOn(db, 'update').mockImplementation(() => ({
      set: (val: any) => {
        updateCalls.push(val);
        return { where: async () => ({}) };
      },
    }) as any);
    vi.spyOn(db, 'insert').mockReturnValue({ values: async () => ({}) } as any);

    const txMock: any = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                cohortId: 'PHASE_2_COOLDOWN_15M',
                name: 'Fase 2',
                exchange: 'kraken',
                status: 'ACTIVE',
                riskMode: 'INITIAL_BOOTSTRAP',
                initialCapitalUsd: '948.2029',
                currentEquityUsd: '930.0000',
                athEquityUsd: '948.2029',
                dayStartEquityUsd: '948.2029',
                dayStartDate: new Date().toISOString().slice(0, 10),
                realizedPnlUsd: '-18.2029',
                dailyRealizedPnlUsd: '-18.2029',
                closedTradesCount: 4,
                winningTradesCount: 0,
                losingTradesCount: 4,
                consecutiveLosses: 4,
                bootstrapRiskPct: '0.005',
                bootstrapMaxRiskUsd: '5',
                bootstrapMaxNotionalMult: '1.5',
                estimatedRoundTripFeeRate: '0.001',
                slippageReserveRate: '0.0005',
                maxDailyLossPct: '0.03',
                maxDrawdownPct: '0.08',
                bootstrapMaxDrawdownPct: '0.05',
                bootstrapMaxConsecutiveLosses: 5,
                kellyMinTrades: 20,
                kellyTransitionApproved: false,
              },
            ],
          }),
        }),
      }),
      update: (tbl: any) => ({
        set: (val: any) => {
          if (tbl === experimentCohorts) updateCalls.push(val);
          return { where: async () => ({}) };
        },
      }),
      insert: () => ({ values: async () => ({}) }),
    };

    const res = await ExperimentCohortManager.recordTradeCloseTx(txMock, {
      cohortId: 'PHASE_2_COOLDOWN_15M',
      netPnlUsd: -4.5,
      nominalUsd: 650,
      feeUsd: 0.65,
      tradeId: 105,
    });

    expect(res?.pausedTriggered).toBe(true);
    expect(res?.pauseReason).toContain('BOOTSTRAP_CONSECUTIVE_LOSSES');
    expect(updateCalls[0].status).toBe('PAUSED');
    expect(updateCalls[0].consecutiveLosses).toBe(5);
  });

  it('5. Al llegar a 20 trades genera auditoría de payoff neto vs teórico 2.25 y NO activa Kelly sin aprobación', async () => {
    const twentyTrades = Array.from({ length: 20 }, (_, i) => ({
      id: 100 + i,
      cohortId: 'PHASE_2_COOLDOWN_15M',
      status: 'CLOSED',
      grossPnl: i < 8 ? '12.00' : '-5.00',
      fee: '1.00',
      funding: '0.00',
      netPnl: i < 8 ? '11.00' : '-6.00',
      pnl: i < 8 ? '11.00' : '-6.00',
      nominal: '1000',
    }));

    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (tbl: any) => ({
        where: () => {
          if (tbl === trades) return Promise.resolve(twentyTrades);
          if (tbl === experimentCohorts) {
            return {
              limit: async () => [
                {
                  cohortId: 'PHASE_2_COOLDOWN_15M',
                  name: 'Fase 2',
                  exchange: 'kraken',
                  status: 'ACTIVE',
                  riskMode: 'INITIAL_BOOTSTRAP',
                  initialCapitalUsd: '948.2029',
                  currentEquityUsd: '964.2029',
                  athEquityUsd: '964.2029',
                  dayStartEquityUsd: '948.2029',
                  dayStartDate: new Date().toISOString().slice(0, 10),
                  realizedPnlUsd: '16.0000',
                  dailyRealizedPnlUsd: '16.0000',
                  closedTradesCount: 20,
                  winningTradesCount: 8,
                  losingTradesCount: 12,
                  consecutiveLosses: 0,
                  bootstrapRiskPct: '0.005',
                  bootstrapMaxRiskUsd: '5',
                  bootstrapMaxNotionalMult: '1.5',
                  estimatedRoundTripFeeRate: '0.001',
                  slippageReserveRate: '0.0005',
                  maxDailyLossPct: '0.03',
                  maxDrawdownPct: '0.08',
                  bootstrapMaxDrawdownPct: '0.05',
                  bootstrapMaxConsecutiveLosses: 5,
                  kellyMinTrades: 20,
                  kellyTransitionApproved: false,
                },
              ],
            };
          }
          return { orderBy: () => ({ limit: async () => [] }) };
        },
      }),
    }) as any);

    const persistedReports: any[] = [];
    vi.spyOn(db, 'update').mockImplementation(() => ({
      set: (val: any) => {
        persistedReports.push(val);
        return { where: async () => ({}) };
      },
    }) as any);
    vi.spyOn(db, 'insert').mockReturnValue({ values: async () => ({}) } as any);

    const gate = await ExperimentCohortManager.evaluatePreTradeGate('PHASE_2_COOLDOWN_15M', 964.2029);
    expect(gate.allowed).toBe(false);
    expect(gate.reasonCode).toBe('KELLY_REVIEW_REQUIRED');
    expect(gate.cohort?.status).toBe('PAUSED');
    expect(gate.cohort?.kellyEvaluationReport).not.toBeNull();
    // Gross payoff = 12/5 = 2.40, pero Net payoff = 11/6 = 1.8333 (< 2.25)
    expect(gate.cohort?.kellyEvaluationReport?.observedNetPayoffRatio).toBeCloseTo(1.8333, 3);
    expect(gate.cohort?.kellyEvaluationReport?.rrDiscrepancy).toBeGreaterThan(0.4);
    expect(gate.cohort?.kellyEvaluationReport?.requiresManualApproval).toBe(true);
    expect(persistedReports.some((p) => p.riskMode === 'KELLY_REVIEW_REQUIRED' && p.status === 'PAUSED')).toBe(true);
  });

  it('6. RiskManagerAgent mantiene kelly_fraction=0 en INITIAL_BOOTSTRAP (<20) y bloquea si cohorte está PAUSED', async () => {
    process.env.STRICT_DB_PERSISTENCE = 'true';
    process.env.ACTIVE_COHORT_ID = 'PHASE_2_COOLDOWN_15M';

    vi.spyOn(MarketDataFactory, 'getProvider').mockReturnValue({
      exchange: 'kraken',
      getSpread: async () => ({
        symbol: 'BTC/USDT',
        bid: 60827,
        ask: 60828,
        spreadPct: 0.000016,
        metadata: { validationStatus: 'VALID', timestamp: Date.now(), exchange: 'kraken', source: 'LIVE' },
      }),
    } as any);

    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (tbl: any) => ({
        where: () => {
          if (tbl === paperAccountState) {
            return {
              limit: async () => [
                {
                  exchange: 'kraken',
                  mode: 'demo',
                  asset: 'USDT',
                  initialCapitalUsd: '1000.00000000',
                  realizedPnlUsd: '-51.79710000',
                  lockedMarginUsd: '0',
                  availableBalanceUsd: '948.20290000',
                  equityUsd: '948.20290000',
                },
              ],
            };
          }
          if (tbl === trades) {
            return Promise.resolve([
              {
                id: 1,
                exchange: 'kraken',
                status: 'CLOSED',
                cohortId: 'PHASE_1_BASELINE',
                grossPnl: '10.7459',
                fee: '62.5430',
                funding: '0',
                netPnl: '-51.7971',
                pnl: '-51.7971',
              },
            ]);
          }
          if (tbl === positions) return Promise.resolve([]);
          if (tbl === settings) {
            return {
              limit: async () => [
                { userId: 1, key: 'global_risk_limit', value: { max_drawdown_pct: 10.0, max_risk_per_trade_pct: 2.0 } },
              ],
            };
          }
          if (tbl === experimentCohorts) {
            return {
              limit: async () => [
                {
                  cohortId: 'PHASE_2_COOLDOWN_15M',
                  name: 'Fase 2',
                  exchange: 'kraken',
                  status: 'PAUSED',
                  riskMode: 'INITIAL_BOOTSTRAP',
                  initialCapitalUsd: '948.2029',
                  currentEquityUsd: '948.2029',
                  athEquityUsd: '948.2029',
                  dayStartEquityUsd: '948.2029',
                  dayStartDate: new Date().toISOString().slice(0, 10),
                  realizedPnlUsd: '0',
                  dailyRealizedPnlUsd: '0',
                  closedTradesCount: 0,
                  winningTradesCount: 0,
                  losingTradesCount: 0,
                  consecutiveLosses: 0,
                  bootstrapRiskPct: '0.005',
                  bootstrapMaxRiskUsd: '5',
                  bootstrapMaxNotionalMult: '1.5',
                  estimatedRoundTripFeeRate: '0.001',
                  slippageReserveRate: '0.0005',
                  maxDailyLossPct: '0.03',
                  maxDrawdownPct: '0.08',
                  bootstrapMaxDrawdownPct: '0.05',
                  bootstrapMaxConsecutiveLosses: 5,
                  kellyMinTrades: 20,
                  kellyTransitionApproved: false,
                  pauseReason: 'AWAITING_USER_AUTHORIZATION',
                },
              ],
            };
          }
          return { limit: async () => [] };
        },
      }),
    }) as any);

    const bb = Blackboard.getInstance();
    const now = Date.now();
    bb.writeMarketData('BTC/USDT', '15m', {
      symbol: 'BTC/USDT',
      price: 60828,
      volume24h: 10000,
      high24h: 61500,
      low24h: 59000,
      timestamp: now,
    });
    bb.writeAssessment('BTC/USDT', '15m', {
      agentName: 'TechnicalAnalyst',
      timestamp: now,
      score: 60,
      confidence: 0.9,
      data: { indicadores: { atr: 183.77 } },
      justification: 'ATR OK',
    });
    bb.writeAssessment('BTC/USDT', '15m', {
      agentName: 'Supervisor',
      timestamp: now,
      score: 60,
      confidence: 0.9,
      data: { final_decision: 'BUY' },
      justification: 'BUY signal',
    });

    const riskAgent = new RiskManagerAgent();
    await riskAgent.analyze('BTC/USDT', '15m');

    const out = bb.getSnapshot('BTC/USDT', '15m').assessments['RiskManager']?.value?.data as any;
    expect(out.capital_integrity_ok).toBe(true);
    expect(out.safe_to_operate).toBe(false);
    expect(out.kelly_fraction).toBe(0);
    expect(out.rejection_reason).toContain('PAUSED');
  });

  it('7. RiskManagerAgent con cohorte ACTIVE (<20 trades) aplica INITIAL_BOOTSTRAP conservador sin activar Kelly (kelly_fraction=0)', async () => {
    process.env.STRICT_DB_PERSISTENCE = 'true';
    process.env.ACTIVE_COHORT_ID = 'PHASE_2_COOLDOWN_15M';

    vi.spyOn(MarketDataFactory, 'getProvider').mockReturnValue({
      exchange: 'kraken',
      getSpread: async () => ({
        symbol: 'BTC/USDT',
        bid: 60827,
        ask: 60828,
        spreadPct: 0.000016,
        metadata: { validationStatus: 'VALID', timestamp: Date.now(), exchange: 'kraken', source: 'LIVE' },
      }),
    } as any);

    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (tbl: any) => ({
        where: () => {
          if (tbl === paperAccountState) {
            return {
              limit: async () => [
                {
                  exchange: 'kraken',
                  mode: 'demo',
                  asset: 'USDT',
                  initialCapitalUsd: '1000.00000000',
                  realizedPnlUsd: '-51.79710000',
                  lockedMarginUsd: '0',
                  availableBalanceUsd: '948.20290000',
                  equityUsd: '948.20290000',
                },
              ],
            };
          }
          if (tbl === trades) {
            return Promise.resolve([
              {
                id: 1,
                exchange: 'kraken',
                status: 'CLOSED',
                cohortId: 'PHASE_1_BASELINE',
                grossPnl: '10.7459',
                fee: '62.5430',
                funding: '0',
                netPnl: '-51.7971',
                pnl: '-51.7971',
              },
            ]);
          }
          if (tbl === positions) return Promise.resolve([]);
          if (tbl === settings) {
            return {
              limit: async () => [
                { userId: 1, key: 'global_risk_limit', value: { max_drawdown_pct: 10.0, max_risk_per_trade_pct: 2.0 } },
              ],
            };
          }
          if (tbl === experimentCohorts) {
            return {
              limit: async () => [
                {
                  cohortId: 'PHASE_2_COOLDOWN_15M',
                  name: 'Fase 2',
                  exchange: 'kraken',
                  status: 'ACTIVE',
                  riskMode: 'INITIAL_BOOTSTRAP',
                  initialCapitalUsd: '948.2029',
                  currentEquityUsd: '948.2029',
                  athEquityUsd: '948.2029',
                  dayStartEquityUsd: '948.2029',
                  dayStartDate: new Date().toISOString().slice(0, 10),
                  realizedPnlUsd: '0',
                  dailyRealizedPnlUsd: '0',
                  closedTradesCount: 0,
                  winningTradesCount: 0,
                  losingTradesCount: 0,
                  consecutiveLosses: 0,
                  bootstrapRiskPct: '0.005',
                  bootstrapMaxRiskUsd: '5',
                  bootstrapMaxNotionalMult: '1.5',
                  estimatedRoundTripFeeRate: '0.001',
                  slippageReserveRate: '0.0005',
                  maxDailyLossPct: '0.03',
                  maxDrawdownPct: '0.08',
                  bootstrapMaxDrawdownPct: '0.05',
                  bootstrapMaxConsecutiveLosses: 5,
                  kellyMinTrades: 20,
                  kellyTransitionApproved: false,
                },
              ],
            };
          }
          return { limit: async () => [] };
        },
      }),
    }) as any);

    const bb = Blackboard.getInstance();
    const now = Date.now();
    bb.writeMarketData('BTC/USDT', '15m', {
      symbol: 'BTC/USDT',
      price: 60828,
      volume24h: 10000,
      high24h: 61500,
      low24h: 59000,
      timestamp: now,
    });
    bb.writeAssessment('BTC/USDT', '15m', {
      agentName: 'TechnicalAnalyst',
      timestamp: now,
      score: 60,
      confidence: 0.9,
      data: { indicadores: { atr: 183.77 } },
      justification: 'ATR OK',
    });
    bb.writeAssessment('BTC/USDT', '15m', {
      agentName: 'Supervisor',
      timestamp: now,
      score: 60,
      confidence: 0.9,
      data: { final_decision: 'BUY' },
      justification: 'BUY signal',
    });

    const riskAgent = new RiskManagerAgent();
    await riskAgent.analyze('BTC/USDT', '15m');

    const out = bb.getSnapshot('BTC/USDT', '15m').assessments['RiskManager']?.value?.data as any;
    expect(out.capital_integrity_ok).toBe(true);
    expect(out.safe_to_operate).toBe(true);
    expect(out.sizing_mode).toBe('INITIAL_BOOTSTRAP');
    expect(out.kelly_fraction).toBe(0);
    expect(out.max_position_size).toBeGreaterThan(0);
    expect(out.max_position_size).toBeLessThanOrEqual(948.2029 * 1.5);
    expect(out.bootstrap_details.risk_budget_usd).toBeCloseTo(4.741, 3);
    expect(out.bootstrap_details.risk_budget_usd).toBeLessThanOrEqual(5);
    expect(out.bootstrap_details.net_risk_reward_ratio).toBeGreaterThanOrEqual(1.5);
  });
});

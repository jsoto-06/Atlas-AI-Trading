import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PositionProtectionManager } from '../../src/execution/protection/position-protection-manager.ts';
import { RiskManagerAgent } from '../../src/agents/risk/risk-manager-agent.ts';
import { RiskManagerAnalystOutput } from '../../src/agents/risk/types.ts';
import { Blackboard } from '../../src/core/blackboard.ts';
import { MarketDataFactory } from '../../src/providers/market-data-factory.ts';
import { BrokerFactory } from '../../src/execution/brokers/broker-factory.ts';
import { ExperimentCohortManager } from '../../src/core/experiment-cohort-manager.ts';
import { ReconciliationEngine } from '../../src/execution/reconciliation-engine.ts';
import { krakenMinOrderNotionalUsd } from '../../src/execution/brokers/kraken-utils.ts';
import { db } from '../../src/db/index.ts';

describe('Time-stop configurable (TIME_STOP_MINUTES)', () => {
  const pm = PositionProtectionManager.getInstance();
  const opened = Date.UTC(2026, 11, 4, 10, 0, 0);

  beforeEach(async () => {
    vi.restoreAllMocks();
    pm.reset();
    vi.spyOn(db, 'update').mockReturnValue({ set: () => ({ where: () => Promise.resolve() }) } as any);
    await pm.registerProtection({
      positionId: 'ts', exchange: 'kraken', symbol: 'BTC/USDT', side: 'LONG',
      entryPrice: 50000, stopLoss: 48000, takeProfit: 54500, calculationMethod: 'ATR_DYNAMIC',
      timestamp: opened, status: 'PROTECTED', lastValidated: opened,
    });
  });
  afterEach(() => {
    delete process.env.TIME_STOP_MINUTES;
  });

  it('por defecto cierra a los 90 min si nunca alcanzó +0.5R', () => {
    const step = pm.evaluateLadderStep('BTC/USDT', 50100, opened + 91 * 60000, 1000, 0.0001);
    expect(step.action).toBe('TIME_STOP_90M');
  });

  it('con TIME_STOP_MINUTES=0 no cierra por tiempo', () => {
    process.env.TIME_STOP_MINUTES = '0';
    const step = pm.evaluateLadderStep('BTC/USDT', 50100, opened + 24 * 60 * 60000, 1000, 0.0001);
    expect(step.action).toBe('NONE');
  });

  it('acepta otra duración (p. ej. 240 min)', () => {
    process.env.TIME_STOP_MINUTES = '240';
    expect(pm.evaluateLadderStep('BTC/USDT', 50100, opened + 200 * 60000, 1000, 0.0001).action).toBe('NONE');
    expect(pm.evaluateLadderStep('BTC/USDT', 50100, opened + 241 * 60000, 1000, 0.0001).action).toBe('TIME_STOP_90M');
  });
});

describe('Gestor de riesgo: tamaño mínimo del contrato en Kraken real', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.ACTIVE_EXCHANGE = 'kraken';
  });

  async function analyzeWithAtr(atr: number): Promise<RiskManagerAnalystOutput> {
    const price = 50623;
    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: () => ({ where: () => ({ limit: async () => [], then: (r: any) => r([]) }), limit: async () => [] }),
    }) as any);
    vi.spyOn(BrokerFactory, 'getDefaultBroker').mockReturnValue({
      exchangeId: 'kraken',
      nombreBroker: 'Kraken Futures',
      isConfigured: () => true,
      isReal: () => true,
      getAccountState: vi.fn().mockResolvedValue({ availableBalance: 19.95, lockedMargin: 0, unrealizedPnl: 0, totalEquity: 20.05, asset: 'USD' }),
    } as any);
    vi.spyOn(ReconciliationEngine.getInstance(), 'verifyCapitalIntegrity').mockResolvedValue({ ok: true } as any);
    vi.spyOn(ExperimentCohortManager, 'getCohort').mockResolvedValue({
      cohortId: 'LIVE_KRAKEN_V2_1H', status: 'ACTIVE', riskMode: 'INITIAL_BOOTSTRAP',
      closedTradesCount: 0, kellyMinTrades: 20, kellyTransitionApproved: false,
      bootstrapRiskPct: 0.005, bootstrapMaxRiskUsd: 1, bootstrapMaxNotionalMult: 1.5,
      estimatedRoundTripFeeRate: 0.001, slippageReserveRate: 0.0005,
    } as any);
    vi.spyOn(ExperimentCohortManager, 'evaluatePreTradeGate').mockResolvedValue({ allowed: true, reasonCode: null, message: 'ok', cohort: null } as any);
    vi.spyOn(MarketDataFactory, 'getProvider').mockReturnValue({
      exchange: 'kraken',
      getSpread: async () => ({
        symbol: 'BTC/USDT', bid: price - 1, ask: price, spreadPct: 0.00002,
        metadata: { validationStatus: 'VALID', timestamp: Date.now(), exchange: 'kraken', source: 'TEST' },
      }),
    } as any);

    const bb = Blackboard.getInstance();
    const now = Date.now();
    bb.writeMarketData('BTC/USDT', '1h', { symbol: 'BTC/USDT', price, volume24h: 1, high24h: price, low24h: price, timestamp: now });
    bb.writeAssessment('BTC/USDT', '1h', {
      agentName: 'TechnicalAnalyst', timestamp: now, score: 50, confidence: 0.9,
      data: { indicadores: { atr, adx: { valor: 28 }, htf: { timeframe: '1h', close: price, ema20: price - 500, tendencia: 'ALCISTA' } } },
      justification: 'mock',
    });
    bb.writeAssessment('BTC/USDT', '1h', {
      agentName: 'Supervisor', timestamp: now, score: 55, confidence: 0.9, data: { final_decision: 'BUY' }, justification: 'BUY',
    });

    await new RiskManagerAgent().analyze('BTC/USDT', '1h');
    return bb.getSnapshot('BTC/USDT', '1h').assessments['RiskManager']?.value?.data as RiskManagerAnalystOutput;
  }

  it('con $20, 0.5% de riesgo y ATR 1h de $1,069 rechaza la entrada con motivo claro', async () => {
    const out = await analyzeWithAtr(1069);
    expect(out.safe_to_operate).toBe(false);
    expect(out.rejection_reason).toMatch(/^\[MIN SIZE\]/);
    expect(out.max_position_size).toBe(0);
  });

  it('con un stop más corto (ATR $300) el tamaño alcanza el mínimo y aprueba', async () => {
    const out = await analyzeWithAtr(300);
    expect(out.safe_to_operate).toBe(true);
    expect(out.max_position_size).toBeGreaterThanOrEqual(krakenMinOrderNotionalUsd('BTC/USDT', 50623));
  });

  it('nocional mínimo por contrato', () => {
    expect(krakenMinOrderNotionalUsd('BTC/USDT', 50000)).toBe(5);
    expect(krakenMinOrderNotionalUsd('ETH/USDT', 3000)).toBe(3);
    expect(krakenMinOrderNotionalUsd('SOL/USDT', 150)).toBeCloseTo(1.5);
  });
});

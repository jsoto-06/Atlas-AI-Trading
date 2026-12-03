import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OrderRouter } from '../../src/execution/order-router.ts';
import { OrderManager } from '../../src/execution/order-manager.ts';
import { KrakenFuturesBroker } from '../../src/execution/brokers/kraken-broker.ts';
import { PositionProtectionManager } from '../../src/execution/protection/position-protection-manager.ts';
import { PositionStateMachine } from '../../src/execution/position-state-machine.ts';
import { RiskManagerAgent } from '../../src/agents/risk/risk-manager-agent.ts';
import { Blackboard } from '../../src/core/blackboard.ts';
import { MarketDataFactory } from '../../src/providers/market-data-factory.ts';
import { CooldownManager } from '../../src/execution/cooldown-manager.ts';
import { FlipGuard } from '../../src/execution/flip-guard.ts';
import { RiskManagerAnalystOutput } from '../../src/agents/risk/types.ts';
import { db } from '../../src/db/index.ts';
import { trades, positions, settings, experimentCohorts, paperAccountState } from '../../src/db/schema.ts';

function mockDbClean() {
  vi.spyOn(db, 'insert').mockReturnValue({
    values: () => ({
      onConflictDoNothing: async () => ({}),
      returning: async () => [{ id: 1001 }],
    }),
  } as any);
  vi.spyOn(db, 'update').mockReturnValue({
    set: () => ({
      where: async () => ({}),
    }),
  } as any);
  vi.spyOn(db, 'select').mockImplementation(() => ({
    from: (tbl: any) => ({
      where: () => {
        if (tbl === positions) return Promise.resolve([]);
        if (tbl === paperAccountState) {
          return {
            limit: async () => [
              {
                exchange: 'kraken',
                mode: 'demo',
                asset: 'USDT',
                initialCapitalUsd: '1000.00000000',
                realizedPnlUsd: '0.00000000',
                lockedMarginUsd: '0.00000000',
                availableBalanceUsd: '1000.00000000',
                equityUsd: '1000.00000000',
              },
            ],
          };
        }
        if (tbl === trades) return Promise.resolve([]);
        if (tbl === settings) {
          return {
            limit: async () => [
              { userId: 1, key: 'global_risk_limit', value: { max_drawdown_pct: 10.0, max_risk_per_trade_pct: 2.0 } },
            ],
          };
        }
        if (tbl === experimentCohorts) {
          return {
            limit: async () => [],
          };
        }
        return { limit: async () => [] };
      },
    }),
  }) as any);
  vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [],
          }),
        }),
      }),
      insert: () => ({
        values: (val: any) => ({
          returning: async () => [{ id: 888, ...val }],
          onConflictDoNothing: async () => ({}),
        }),
      }),
      update: () => ({
        set: () => ({
          where: async () => ({}),
        }),
      }),
    };
    return cb(tx);
  });
}

describe('P2 & P3 — Maker Execution Stack, Stop-Limit SL, Confluence Filters & Ladder', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete process.env.KRAKEN_MODO_REAL;
    delete process.env.STRICT_DB_PERSISTENCE;
    CooldownManager.getInstance().reset();
    FlipGuard.getInstance().reset();
    PositionProtectionManager.getInstance().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('P2.1: OrderRouter bloquea Post-Only si la profundidad L2 top-3 < 10x tamaño de orden', async () => {
    mockDbClean();
    const broker = new KrakenFuturesBroker();
    vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(60000);

    // Profundidad L2 muy delgada: 0.02 BTC * 60,000 = $1,200 (< 10 * $500 = $5,000)
    vi.spyOn(MarketDataFactory, 'getProvider').mockReturnValue({
      exchange: 'kraken',
      getOrderBook: async () => ({
        symbol: 'BTC/USDT',
        bids: [[59999, 0.01], [59998, 0.005], [59997, 0.005]],
        asks: [[60001, 2.0], [60002, 2.0], [60003, 2.0]],
        bestBid: 59999,
        bestAsk: 60001,
        spread: 2,
        spreadPct: 0.000033,
        metadata: { validationStatus: 'VALID', timestamp: Date.now() } as any,
      }),
    } as any);

    const ts = Date.now();
    Blackboard.getInstance().writeAssessment('BTC/USDT', '15m', {
      agentName: 'Supervisor',
      timestamp: ts,
      score: 45,
      confidence: 0.85,
      data: { final_decision: 'BUY' },
      justification: 'BUY test',
    });

    const router = new OrderRouter(broker, new OrderManager(broker));
    const res = await router.dispatchOrder(
      {
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        timestamp: ts,
        safe_to_operate: true,
        max_position_size: 500,
        calculated_stop_loss: 59000,
        calculated_take_profit: 62250,
        trailing_stop_activation: 60750,
        kelly_fraction: 0.01,
        risk_reward_ratio: 2.25,
        rejection_reason: null,
        justificacionConsolidada: 'OK',
      },
      10,
      'cycle_l2_thin'
    );

    expect(res.exitoso).toBe(false);
    expect(res.error).toBe('L2_INSUFFICIENT_DEPTH');
    expect(res.l2DepthChecked).toBe(true);
  });

  it('P2.2: OrderRouter coloca entrada Post-Only en bestBid y Kraken aplica tarifa Maker 0.02% entrada + 0.02% salida', async () => {
    mockDbClean();
    const broker = new KrakenFuturesBroker();
    vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(60000);

    // Profundidad L2 sana (>= 10x $1,000 = $10,000)
    vi.spyOn(MarketDataFactory, 'getProvider').mockReturnValue({
      exchange: 'kraken',
      getOrderBook: async () => ({
        symbol: 'BTC/USDT',
        bids: [[59995, 0.5], [59994, 0.5], [59993, 0.5]], // ~$90k USD
        asks: [[60005, 0.5], [60006, 0.5], [60007, 0.5]],
        bestBid: 59995,
        bestAsk: 60005,
        spread: 10,
        spreadPct: 0.00016,
        metadata: { validationStatus: 'VALID', timestamp: Date.now() } as any,
      }),
    } as any);

    const ts = Date.now();
    Blackboard.getInstance().writeAssessment('BTC/USDT', '15m', {
      agentName: 'Supervisor',
      timestamp: ts,
      score: 50,
      confidence: 0.9,
      data: { final_decision: 'BUY' },
      justification: 'BUY maker',
    });

    const router = new OrderRouter(broker, new OrderManager(broker));
    const entryRes = await router.dispatchOrder(
      {
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        timestamp: ts,
        safe_to_operate: true,
        max_position_size: 1000,
        calculated_stop_loss: 59000,
        calculated_take_profit: 62250,
        trailing_stop_activation: 60750,
        kelly_fraction: 0.01,
        risk_reward_ratio: 2.25,
        rejection_reason: null,
        justificacionConsolidada: 'OK',
      },
      10,
      'cycle_maker_ok'
    );

    expect(entryRes.exitoso).toBe(true);
    expect(entryRes.isMaker).toBe(true);
    expect(entryRes.executionMode).toBe('MAKER');
    expect(entryRes.precioEjecutado).toBe(59995);
    expect(entryRes.comisionUSD).toBeCloseTo(0.2, 4); // 1000 * 0.0002 = $0.20

    // Salida pasiva Maker TP reduceOnly -> 0.02% + 0.02% = $0.40 total round-trip
    let closedTradeFee = '';
    vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
      const tx = {
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
        insert: () => ({ values: () => ({ returning: async () => [{ id: 889 }] }) }),
        update: (tbl: any) => ({
          set: (val: any) => ({
            where: async () => {
              if (tbl === trades && val.fee) closedTradeFee = val.fee;
              return {};
            },
          }),
        }),
      };
      return cb(tx);
    });

    const exitRes = await broker.executeOrder({
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      lado: 'SELL',
      tipo: 'LIMIT',
      precioLimite: 62250,
      postOnly: true,
      reduceOnly: true,
      tamano: 1000,
      closeReason: 'TAKE_PROFIT',
      clientOid: 'tp_maker_exit_1',
      timestamp: Date.now(),
    });

    expect(exitRes.exitoso).toBe(true);
    expect(exitRes.isMaker).toBe(true);
    expect(closedTradeFee).toBe('0.4000'); // 0.04% round-trip
  });

  it('P2.3: setupProtectiveOrders configura STOP_LIMIT con offset y TP LIMIT_POST_ONLY; escalamiento de SL funciona tras timeout', async () => {
    mockDbClean();
    const broker = new KrakenFuturesBroker();

    const prot = await broker.setupProtectiveOrders({
      symbol: 'BTC/USDT',
      side: 'BUY',
      contracts: 1000,
      stopLoss: 60000,
      takeProfit: 62250,
      clientOid: 'prot_p2_test',
    });

    expect(prot.success).toBe(true);
    expect(prot.slOrderType).toBe('STOP_LIMIT');
    expect(prot.tpOrderType).toBe('LIMIT_POST_ONLY');
    expect(prot.slLimitPrice).toBeCloseTo(60000 * (1 - 0.0008), 2);

    // Simular orden Stop-Limit sin llenar y verificar escalamiento a MARKET reduceOnly tras 10s
    const orderManager = new OrderManager(broker);
    vi.spyOn(broker, 'getOrderByClientOid').mockResolvedValue({
      orderId: prot.slOrderId,
      status: 'open',
      state: 'open',
    });
    const cancelSpy = vi.spyOn(broker, 'cancelIndividualOrder').mockResolvedValue(true);
    const execSpy = vi.spyOn(broker, 'executeOrder').mockResolvedValue({
      exitoso: true,
      orderId: 'mkt_esc_1',
      mensajeRespuesta: 'Escalado',
      timestamp: Date.now(),
      reintentosRealizados: 0,
    });

    const waitRes = await orderManager.escalateStopLossIfUnfilled({
      symbol: 'BTC/USDT',
      side: 'BUY',
      contracts: 1000,
      slOrderId: prot.slOrderId!,
      triggeredAtMs: 100_000,
      nowMs: 105_000,
    });
    expect(waitRes.status).toBe('WAITING');
    expect(cancelSpy).not.toHaveBeenCalled();

    const escRes = await orderManager.escalateStopLossIfUnfilled({
      symbol: 'BTC/USDT',
      side: 'BUY',
      contracts: 1000,
      slOrderId: prot.slOrderId!,
      triggeredAtMs: 100_000,
      nowMs: 112_000,
    });
    expect(escRes.escalated).toBe(true);
    expect(escRes.status).toBe('ESCALATED_MARKET');
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(execSpy).toHaveBeenCalledWith(expect.objectContaining({
      lado: 'SELL',
      tipo: 'MARKET',
      reduceOnly: true,
    }));

    expect(KrakenFuturesBroker.simulateMakerFillProbability(0.02, true)).toBe(0);
    expect(KrakenFuturesBroker.simulateMakerFillProbability(0.04, false)).toBe(0.5);
    expect(KrakenFuturesBroker.simulateMakerFillProbability(0.02, false)).toBe(0.8);
  });

  it('P3.1: Filtros de confluencia F1 (HTF 1h), F2 (ADX>=20), F3 (OrderFlow), F6 (MinTarget) y F7 (Sesión UTC)', async () => {
    vi.useFakeTimers();
    process.env.ACTIVE_EXCHANGE = 'kraken';
    mockDbClean();
    vi.spyOn(MarketDataFactory, 'getProvider').mockReturnValue({
      exchange: 'kraken',
      getSpread: async () => ({
        symbol: 'BTC/USDT',
        bid: 60000,
        ask: 60001,
        spreadPct: 0.000017,
        metadata: { validationStatus: 'VALID', timestamp: Date.now(), exchange: 'kraken', source: 'TEST' },
      }),
    } as any);

    const bb = Blackboard.getInstance();
    const riskAgent = new RiskManagerAgent();
    const morningUtc = Date.UTC(2026, 10, 26, 8, 0, 0); // 08:00 UTC (100% size)

    const seedMarket = (opts: {
      ts?: number;
      atr?: number;
      adx?: number;
      htfClose?: number;
      htfEma20?: number;
      cvdSlope?: 'ACCUMULATING' | 'DISTRIBUTING' | 'NEUTRAL';
      imbalanceRatio?: number;
      score?: number;
    }) => {
      const ts = opts.ts ?? morningUtc;
      vi.setSystemTime(ts);
      bb.writeMarketData('BTC/USDT', '15m', {
        symbol: 'BTC/USDT',
        price: 60000,
        volume24h: 10000,
        high24h: 61000,
        low24h: 59000,
        timestamp: ts,
      });
      bb.writeAssessment('BTC/USDT', '15m', {
        agentName: 'TechnicalAnalyst',
        timestamp: ts,
        score: 50,
        confidence: 0.9,
        data: {
          indicadores: {
            atr: opts.atr ?? 200,
            adx: { valor: opts.adx ?? 28, tendenciaFuerte: true, direccionalidad: 'ALCISTA' },
            htf: {
              timeframe: '1h',
              close: opts.htfClose ?? 60100,
              ema20: opts.htfEma20 ?? 59800,
              tendencia: (opts.htfClose ?? 60100) > (opts.htfEma20 ?? 59800) ? 'ALCISTA' : 'BAJISTA',
            },
          },
        },
        justification: 'Tech mock',
      });
      bb.writeAssessment('BTC/USDT', '15m', {
        agentName: 'OrderFlow',
        timestamp: ts,
        score: 30,
        confidence: 0.9,
        data: {
          cvdSlope: opts.cvdSlope ?? 'ACCUMULATING',
          imbalanceRatio: opts.imbalanceRatio ?? 1.3,
        },
        justification: 'Flow mock',
      });
      bb.writeAssessment('BTC/USDT', '15m', {
        agentName: 'Supervisor',
        timestamp: ts,
        score: opts.score ?? 55,
        confidence: 0.9,
        data: { final_decision: 'BUY' },
        justification: 'BUY signal',
      });
    };

    // F1: Bloquea BUY si cierre 1h < EMA20 1h
    seedMarket({ htfClose: 59500, htfEma20: 60000 });
    await riskAgent.analyze('BTC/USDT', '15m');
    let out = bb.getSnapshot('BTC/USDT', '15m').assessments['RiskManager']?.value?.data as RiskManagerAnalystOutput;
    expect(out.safe_to_operate).toBe(false);
    expect(out.rejection_reason).toContain('[F1 HTF]');

    // F2: Bloquea si ADX < 20
    seedMarket({ adx: 16 });
    await riskAgent.analyze('BTC/USDT', '15m');
    out = bb.getSnapshot('BTC/USDT', '15m').assessments['RiskManager']?.value?.data as RiskManagerAnalystOutput;
    expect(out.safe_to_operate).toBe(false);
    expect(out.rejection_reason).toContain('[F2 ADX]');

    // F3: Bloquea BUY si OrderFlow distribuye con imbalance < 0.85
    seedMarket({ cvdSlope: 'DISTRIBUTING', imbalanceRatio: 0.7 });
    await riskAgent.analyze('BTC/USDT', '15m');
    out = bb.getSnapshot('BTC/USDT', '15m').assessments['RiskManager']?.value?.data as RiskManagerAnalystOutput;
    expect(out.safe_to_operate).toBe(false);
    expect(out.rejection_reason).toContain('[F3 ORDERFLOW]');

    // F6: Bloquea objetivo micro (< 0.20% del precio, e.g. ATR=20 -> TP=90 = 0.15%)
    seedMarket({ atr: 20 });
    await riskAgent.analyze('BTC/USDT', '15m');
    out = bb.getSnapshot('BTC/USDT', '15m').assessments['RiskManager']?.value?.data as RiskManagerAnalystOutput;
    expect(out.safe_to_operate).toBe(false);
    expect(out.rejection_reason).toContain('[F6 MIN TARGET]');

    // F7: BTC opera 24/7 sin bloqueo nocturno ni recorte horario (session_multiplier = 1.0 en todas las franjas)
    const nightUtc = Date.UTC(2026, 10, 26, 20, 0, 0);
    seedMarket({ ts: nightUtc, score: 30 });
    await riskAgent.analyze('BTC/USDT', '15m');
    out = bb.getSnapshot('BTC/USDT', '15m').assessments['RiskManager']?.value?.data as RiskManagerAnalystOutput;
    expect(out.safe_to_operate).toBe(true);
    expect(out.session_multiplier).toBe(1.0);

    // Caso aprobado 08:00 UTC vs 14:00 UTC (ambos 1.0x en operativa 24h)
    seedMarket({ ts: morningUtc, score: 55 });
    await riskAgent.analyze('BTC/USDT', '15m');
    const morningOut = bb.getSnapshot('BTC/USDT', '15m').assessments['RiskManager']?.value?.data as RiskManagerAnalystOutput;
    expect(morningOut.safe_to_operate).toBe(true);
    expect(morningOut.session_multiplier).toBe(1.0);
    expect(morningOut.partial_tp_1r).toBe(60400); // 60000 + 2*200
    expect(morningOut.partial_tp_2r).toBe(60800); // 60000 + 4*200

    const afternoonUtc = Date.UTC(2026, 10, 26, 14, 0, 0);
    seedMarket({ ts: afternoonUtc, score: 55 });
    await riskAgent.analyze('BTC/USDT', '15m');
    const afternoonOut = bb.getSnapshot('BTC/USDT', '15m').assessments['RiskManager']?.value?.data as RiskManagerAnalystOutput;
    expect(afternoonOut.safe_to_operate).toBe(true);
    expect(afternoonOut.session_multiplier).toBe(1.0);
    expect(afternoonOut.max_position_size).toBeCloseTo(morningOut.max_position_size, 1);
  });

  it('P3.2: Ladder P0-P3+T (parciales +1R/+2R, BE+fees, Chandelier y Time-Stop 90m) y PositionStateMachine', async () => {
    const sm = new PositionStateMachine('OPEN');
    sm.transitionTo('PARTIAL_1', '+1R');
    sm.transitionTo('BE_LOCKED', 'SL moved to BE+fees');
    sm.transitionTo('CHAND_LADDER', '+2R runner');
    expect(sm.getState()).toBe('CHAND_LADDER');

    const pm = PositionProtectionManager.getInstance();
    pm.reset();
    const openedAt = 1_700_000_000_000;
    await pm.registerProtection({
      positionId: 999,
      exchange: 'kraken',
      symbol: 'BTC/USDT',
      side: 'LONG',
      entryPrice: 60000,
      stopLoss: 59600, // R = $400 (ATR = $200)
      takeProfit: 60900,
      calculationMethod: 'ATR_DYNAMIC',
      timestamp: openedAt,
      status: 'PROTECTED',
      lastValidated: openedAt,
      atrValue: 200,
      initialContracts: 1000,
    });

    // +1R ($60,400): cierra 40% (400 contratos) y mueve SL a BE + 0.12% ($60,072)
    const step1 = pm.evaluateLadderStep('BTC/USDT', 60400, openedAt + 20 * 60_000, 200, 1000);
    expect(step1.action).toBe('PARTIAL_1R');
    expect(step1.partialContracts).toBe(400);
    expect(step1.newStopLoss).toBeCloseTo(60000 * 1.0012, 2);
    await pm.updateStopLoss('BTC/USDT', step1.newStopLoss!, step1.stage, 600);

    // +2R ($60,800): cierra otro 40% (400 contratos -> quedan 200) y activa Chandelier (60800 - 1.5*200 = 60500)
    const step2 = pm.evaluateLadderStep('BTC/USDT', 60800, openedAt + 40 * 60_000, 200, 600);
    expect(step2.action).toBe('PARTIAL_2R');
    expect(step2.partialContracts).toBe(400);
    expect(step2.newStopLoss).toBe(60500);
    await pm.updateStopLoss('BTC/USDT', step2.newStopLoss!, step2.stage, 200);

    // Chandelier sube de forma monotónica si precio sube a $61,100 -> 61100 - 300 = 60800
    const step3 = pm.evaluateLadderStep('BTC/USDT', 61100, openedAt + 55 * 60_000, 200, 200);
    expect(step3.action).toBe('CHANDELIER_TRAIL');
    expect(step3.newStopLoss).toBe(60800);

    // Time-Stop 90m en posición plana (< +0.5R)
    pm.reset();
    await pm.registerProtection({
      positionId: 1000,
      exchange: 'kraken',
      symbol: 'ETH/USDT',
      side: 'LONG',
      entryPrice: 3000,
      stopLoss: 2940, // R = 60
      takeProfit: 3135,
      calculationMethod: 'ATR_DYNAMIC',
      timestamp: openedAt,
      status: 'PROTECTED',
      lastValidated: openedAt,
      atrValue: 30,
      initialContracts: 500,
    });
    const tsStep = pm.evaluateLadderStep('ETH/USDT', 3010, openedAt + 91 * 60_000, 30, 500);
    expect(tsStep.action).toBe('TIME_STOP_90M');
  });
});

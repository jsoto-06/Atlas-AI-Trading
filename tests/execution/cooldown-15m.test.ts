import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CooldownManager } from '../../src/execution/cooldown-manager.ts';
import { KrakenFuturesBroker } from '../../src/execution/brokers/kraken-broker.ts';
import { OrderRouter } from '../../src/execution/order-router.ts';
import { OrderManager } from '../../src/execution/order-manager.ts';
import { Blackboard } from '../../src/core/blackboard.ts';
import { RiskManagerAgent } from '../../src/agents/risk/risk-manager-agent.ts';
import { RiskManagerAnalystOutput } from '../../src/agents/risk/types.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { EngineScheduler } from '../../src/core/engine-scheduler.ts';
import { MarketDataFactory } from '../../src/providers/market-data-factory.ts';
import { BaseAgent } from '../../src/agents/base-agent.ts';
import { AgentName } from '../../src/types.ts';
import { db } from '../../src/db/index.ts';
import { positions, trades, settings } from '../../src/db/schema.ts';
import { FlipGuard } from '../../src/execution/flip-guard.ts';

function mockDbInMemory(persistedCooldownRows: any[] = []) {
  vi.spyOn(db, 'execute').mockImplementation((async () => ({ rows: [] })) as any);
  vi.spyOn(db, 'select').mockImplementation(() => ({
    from: () => {
      const chain: any = {
        where: () => ({
          limit: async () => persistedCooldownRows,
        }),
        then: (resolve: any) => resolve(persistedCooldownRows),
      };
      return chain;
    },
  }) as any);
  vi.spyOn(db, 'insert').mockReturnValue({
    values: () => ({
      onConflictDoNothing: async () => ({}),
    }),
  } as any);
  vi.spyOn(db, 'update').mockReturnValue({
    set: () => ({
      where: async () => ({}),
    }),
  } as any);
}

describe('EXPERIMENTO COOLDOWN 15M — Regla Independiente, Persistencia, Análisis Continuo y Validación Post-Cooldown', () => {
  let cooldownManager: CooldownManager;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete process.env.KRAKEN_API_KEY;
    delete process.env.KRAKEN_API_SECRET;
    delete process.env.KRAKEN_MODO_REAL;
    delete process.env.STRICT_DB_PERSISTENCE;
    delete process.env.KILL_SWITCH;

    cooldownManager = CooldownManager.getInstance();
    cooldownManager.reset();
    Blackboard.getInstance().clearAll();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('1. Sin operaciones previas no aplica espera inicial artificial y permite operar en Kraken Paper Trading', async () => {
    mockDbInMemory([]);
    const broker = new KrakenFuturesBroker();
    expect(broker.isReal()).toBe(false);
    expect(broker.exchangeId).toBe('kraken');

    const status = await cooldownManager.getCooldownStatusAsync('kraken', 'BTC/USDT');
    expect(status.active).toBe(false);
    expect(status.hasPreviousClosure).toBe(false);
    expect(status.remainingSeconds).toBe(0);

    const validation = await cooldownManager.validateNewEntry({
      exchange: 'kraken',
      symbol: 'BTC/USDT',
      signalTimestamp: Date.now(),
    });
    expect(validation.allowed).toBe(true);
    expect(validation.reasonCode).toBe('OK');
  });

  it('2. Temporizador fijo de 15 minutos (900s): bloquea nuevas entradas durante la espera incluso con alta confianza', async () => {
    mockDbInMemory([]);
    const baseTime = 1_795_700_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    await cooldownManager.recordFullClosure({
      exchange: 'kraken',
      symbol: 'BTC/USDT',
      positionId: 53,
      closeReason: 'STOP_LOSS',
      closedAt: baseTime,
    });

    // A los 5 minutos: sigue bloqueado (600s restantes)
    vi.setSystemTime(baseTime + 5 * 60 * 1000);
    const status5m = cooldownManager.getCooldownStatus('kraken', 'BTC/USDT');
    expect(status5m.active).toBe(true);
    expect(status5m.durationSeconds).toBe(900);
    expect(status5m.remainingSeconds).toBe(600);

    // Intentar despachar orden con confianza 0.99 via OrderRouter debe ser bloqueado
    const broker = new KrakenFuturesBroker();
    const orderManager = new OrderManager(broker);
    const router = new OrderRouter(broker, orderManager);
    const execSpy = vi.spyOn(broker, 'executeOrder');

    Blackboard.getInstance().writeAssessment('BTC/USDT', '15m', {
      agentName: 'Supervisor',
      timestamp: Date.now(),
      score: 95,
      confidence: 0.99,
      data: { final_decision: 'BUY' },
      justification: 'Alta confianza simulada durante cooldown',
    });

    const riskOutput: RiskManagerAnalystOutput = {
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      timestamp: Date.now(),
      safe_to_operate: true,
      max_position_size: 500,
      calculated_stop_loss: 59000,
      calculated_take_profit: 62250,
      trailing_stop_activation: 61500,
      kelly_fraction: 0.01,
      risk_reward_ratio: 2.25,
      rejection_reason: null,
      justificacionConsolidada: 'Aprobado por riesgo',
      dataSource: 'REAL_TIME_VERIFIED',
    };

    const resDuringCooldown = await router.dispatchOrder(riskOutput, 10, 'cycle_cd_5m');
    expect(resDuringCooldown.exitoso).toBe(false);
    expect(resDuringCooldown.error).toBe('COOLDOWN_ACTIVE');
    expect(execSpy).not.toHaveBeenCalled();

    // A los 14m59s: todavía bloqueado (1s restante)
    vi.setSystemTime(baseTime + 900_000 - 1000);
    const status14m59s = cooldownManager.getCooldownStatus('kraken', 'BTC/USDT');
    expect(status14m59s.active).toBe(true);
    expect(status14m59s.remainingSeconds).toBe(1);
  });

  it('3. Cierres parciales NO inician el cooldown; el cierre completo SÍ inicia los 15 minutos', async () => {
    mockDbInMemory([]);
    const broker = new KrakenFuturesBroker();
    vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(60000);
    vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
      const tx = {
        insert: () => ({ values: (val: any) => ({ returning: async () => [{ id: 701, ...val }] }) }),
        update: () => ({ set: () => ({ where: async () => ({}) }) }),
      };
      return cb(tx);
    });

    // Abrir posición de 1000 contratos
    await broker.executeOrder({
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      lado: 'BUY',
      tipo: 'MARKET',
      tamano: 1000,
      leverage: 10,
      stopLoss: 59000,
      takeProfit: 62250,
      clientOid: 'cd_partial_open_1',
      timestamp: Date.now(),
    });

    // Cierre parcial de 500 contratos (quedan 500 abiertos)
    await broker.executeOrder({
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      lado: 'SELL',
      tipo: 'MARKET',
      tamano: 500,
      leverage: 10,
      clientOid: 'cd_partial_close_1',
      timestamp: Date.now(),
    });

    // Verificar que el cooldown NO ha comenzado
    const statusAfterPartial = cooldownManager.getCooldownStatus('kraken', 'BTC/USDT');
    expect(statusAfterPartial.active).toBe(false);
    expect(statusAfterPartial.hasPreviousClosure).toBe(false);

    // Ahora cerrar los 500 contratos restantes (cierre COMPLETO)
    await broker.executeOrder({
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      lado: 'SELL',
      tipo: 'MARKET',
      tamano: 500,
      leverage: 10,
      closeReason: 'TAKE_PROFIT',
      clientOid: 'cd_full_close_2',
      timestamp: Date.now(),
    });

    const statusAfterFull = cooldownManager.getCooldownStatus('kraken', 'BTC/USDT');
    expect(statusAfterFull.active).toBe(true);
    expect(statusAfterFull.hasPreviousClosure).toBe(true);
    expect(statusAfterFull.lastCloseReason).toBe('TAKE_PROFIT');
    expect(statusAfterFull.durationSeconds).toBe(900);
  });

  it('4a. GATE ANTI-FLIP (P1): señal contraria sobre posición fresca (<15 min) se BLOQUEA — la posición se mantiene abierta y NO se inicia cooldown', async () => {
    mockDbInMemory([]);
    FlipGuard.getInstance().reset();
    const broker = new KrakenFuturesBroker();
    vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(60000);
    vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
      const tx = {
        insert: () => ({ values: (val: any) => ({ returning: async () => [{ id: 703, ...val }] }) }),
        update: () => ({ set: () => ({ where: async () => ({}) }) }),
      };
      return cb(tx);
    });

    // Abrir posición LONG inicial (recién abierta => hold mínimo no cumplido)
    await broker.executeOrder({
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      lado: 'BUY',
      tipo: 'MARKET',
      tamano: 1000,
      leverage: 10,
      stopLoss: 59000,
      takeProfit: 62250,
      clientOid: 'cd_opp_open_block_1',
      timestamp: Date.now(),
    });

    const orderManager = new OrderManager(broker);
    const router = new OrderRouter(broker, orderManager);
    const now = Date.now();

    // Llega señal contraria SELL fuerte (pero posición lleva <15 min)
    Blackboard.getInstance().writeAssessment('BTC/USDT', '15m', {
      agentName: 'Supervisor',
      timestamp: now,
      score: -60,
      confidence: 0.85,
      data: { final_decision: 'SELL' },
      justification: 'Giro bajista detectado',
    });

    const riskSell: RiskManagerAnalystOutput = {
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      timestamp: now,
      safe_to_operate: true,
      max_position_size: 800,
      calculated_stop_loss: 61000,
      calculated_take_profit: 57750,
      trailing_stop_activation: 58500,
      kelly_fraction: 0.01,
      risk_reward_ratio: 2.25,
      rejection_reason: null,
      justificacionConsolidada: 'Short aprobado',
      dataSource: 'REAL_TIME_VERIFIED',
    };

    const res = await router.dispatchOrder(riskSell, 10, 'cycle_opp_block');

    // P1: el flip se bloquea por hold mínimo — NO se cierra la posición ni se inicia cooldown
    expect(res.exitoso).toBe(false);
    expect(res.error).toBe('FLIP_GUARD_BLOCKED');

    // La posición LONG debe seguir ABIERTA (no se cerró)
    const posAfter = await broker.getPosition('BTC/USDT');
    expect(posAfter).not.toBeNull();
    expect(posAfter?.holdSide).toBe('long');

    // No debe existir cooldown previo activo (el flip no cerró nada)
    const cd = cooldownManager.getCooldownStatus('kraken', 'BTC/USDT');
    expect(cd.active).toBe(false);
  });

  it('4b. GATE ANTI-FLIP (P1): posición >=15 min + 2 velas de 15m consecutivas del Supervisor en sentido opuesto (|score|>=35) AUTORIZA el giro, cierra posición e inicia cooldown', async () => {
    mockDbInMemory([]);
    const flipGuard = FlipGuard.getInstance();
    flipGuard.reset();
    vi.useFakeTimers();
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);

    const broker = new KrakenFuturesBroker();
    vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(60000);
    vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
      const tx = {
        insert: () => ({ values: (val: any) => ({ returning: async () => [{ id: 704, ...val }] }) }),
        update: () => ({ set: () => ({ where: async () => ({}) }) }),
      };
      return cb(tx);
    });

    // Abrir posición LONG inicial
    await broker.executeOrder({
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      lado: 'BUY',
      tipo: 'MARKET',
      tamano: 1000,
      leverage: 10,
      stopLoss: 59000,
      takeProfit: 62250,
      clientOid: 'cd_opp_open_allow_1',
      timestamp: baseTime,
    });

    const CANDLE_MS = 15 * 60 * 1000;

    // Envejecer la posición: su apertura queda a 20 min atrás (>= hold mínimo de 15 min)
    for (const p of (broker as any).simPositions.values()) {
      p.timestamp = baseTime - 20 * 60 * 1000;
    }

    // Alimentar el histórico del gate: los 2 cierres de vela de 15m más recientes COMPLETOS en SELL (>= 35).
    // El router evalúa en t = baseTime (reloj congelado) => la vela en curso arranca en currentCandleStart.
    const currentCandleStart = Math.floor(baseTime / CANDLE_MS) * CANDLE_MS;
    // Vela i=1 (la completa más reciente): punto medio de [currentCandleStart - CANDLE, currentCandleStart)
    flipGuard.recordScore('BTC/USDT', -60, currentCandleStart - 600_000);
    // Vela i=2: punto medio de [currentCandleStart - 2*CANDLE, currentCandleStart - CANDLE)
    flipGuard.recordScore('BTC/USDT', -70, currentCandleStart - 1_500_000);

    const orderManager = new OrderManager(broker);
    const router = new OrderRouter(broker, orderManager);

    // Llega señal contraria SELL
    Blackboard.getInstance().writeAssessment('BTC/USDT', '15m', {
      agentName: 'Supervisor',
      timestamp: baseTime,
      score: -60,
      confidence: 0.85,
      data: { final_decision: 'SELL' },
      justification: 'Giro bajista confirmado por 2 velas',
    });

    const riskSell: RiskManagerAnalystOutput = {
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      timestamp: baseTime,
      safe_to_operate: true,
      max_position_size: 800,
      calculated_stop_loss: 61000,
      calculated_take_profit: 57750,
      trailing_stop_activation: 58500,
      kelly_fraction: 0.01,
      risk_reward_ratio: 2.25,
      rejection_reason: null,
      justificacionConsolidada: 'Short aprobado',
      dataSource: 'REAL_TIME_VERIFIED',
    };

    const res = await router.dispatchOrder(riskSell, 10, 'cycle_opp_allow');
    expect(res.exitoso).toBe(false);
    expect(res.error).toBe('COOLDOWN_ACTIVE');

    // La posición LONG debe estar completamente cerrada (FLAT)
    const posAfter = await broker.getPosition('BTC/USDT');
    expect(posAfter).toBeNull();

    // El cooldown debe estar activo durante 15 minutos
    const cd = cooldownManager.getCooldownStatus('kraken', 'BTC/USDT');
    expect(cd.active).toBe(true);
    expect(cd.remainingSeconds).toBeGreaterThan(890);

    vi.useRealTimers();
  });

  it('5. Persistencia en PostgreSQL: sobrevive a reinicios restaurando el tiempo restante exacto', async () => {
    const closeTime = 1_795_700_000_000;
    const expiresTime = closeTime + 900_000;

    vi.useFakeTimers();
    vi.setSystemTime(closeTime);

    const persistedRows = [
      {
        exchange: 'kraken',
        symbol: 'BTC/USDT',
        lastPositionId: 88,
        lastCloseReason: 'STOP_LOSS',
        lastClosedAt: new Date(closeTime),
        cooldownExpiresAt: new Date(expiresTime),
        durationSeconds: 900,
      },
    ];

    const executeSpy = vi.spyOn(db, 'execute').mockImplementation((async () => ({ rows: [] })) as any);
    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: async () => persistedRows,
    }) as any);

    await cooldownManager.recordFullClosure({
      exchange: 'kraken',
      symbol: 'BTC/USDT',
      positionId: 88,
      closeReason: 'STOP_LOSS',
      closedAt: closeTime,
    });
    expect(executeSpy).toHaveBeenCalled();

    // Simular reinicio limpiando toda la memoria RAM
    cooldownManager.reset();
    expect(cooldownManager.getCooldownStatus('kraken', 'BTC/USDT').hasPreviousClosure).toBe(false);

    // Avanzar reloj 6 minutos tras el reinicio y rehidratar desde PostgreSQL
    vi.setSystemTime(closeTime + 6 * 60 * 1000);
    const hydratedCount = await cooldownManager.hydrateFromDb();
    expect(hydratedCount).toBe(1);

    const restoredStatus = cooldownManager.getCooldownStatus('kraken', 'BTC/USDT');
    expect(restoredStatus.active).toBe(true);
    expect(restoredStatus.lastPositionId).toBe(88);
    expect(restoredStatus.lastCloseReason).toBe('STOP_LOSS');
    expect(restoredStatus.remainingSeconds).toBe(540); // Quedan exactamente 9 minutos (540s)
  });

  it('6. Análisis continuo durante la espera: los agentes siguen evaluando y actualizando el Blackboard durante el cooldown', async () => {
    mockDbInMemory([]);
    const baseTime = 1_795_700_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    await cooldownManager.recordFullClosure({
      exchange: 'kraken',
      symbol: 'BTC/USDT',
      closeReason: 'STOP_LOSS',
      closedAt: baseTime,
    });

    // Avanzar 3 minutos dentro del cooldown
    vi.setSystemTime(baseTime + 3 * 60 * 1000);
    expect(cooldownManager.getCooldownStatus('kraken', 'BTC/USDT').active).toBe(true);

    // Simular agente analista + Supervisor corriendo durante el cooldown
    const orchestrator = Orchestrator.getInstance();
    let analystRuns = 0;
    class MockFastAnalyst extends BaseAgent {
      public readonly name: AgentName = 'TechnicalAnalyst';
      public readonly isFastLoop = true;
      public async analyze(symbol: string, timeframe: string): Promise<void> {
        analystRuns++;
        this.blackboard.writeAssessment(symbol, timeframe, {
          agentName: 'TechnicalAnalyst',
          timestamp: Date.now(),
          score: 42,
          confidence: 0.88,
          data: { indicadores: { atr: 450 } },
          justification: 'Análisis actualizado durante cooldown',
        });
      }
    }

    orchestrator.registerAgent(new MockFastAnalyst());
    await orchestrator.triggerWorkflow(
      'BTC/USDT',
      '15m',
      { symbol: 'BTC/USDT', price: 60500, volume24h: 10000, high24h: 61000, low24h: 59800, timestamp: Date.now() },
      'cycle_during_cd'
    );

    expect(analystRuns).toBe(1);
    const snap = Blackboard.getInstance().getSnapshot('BTC/USDT', '15m');
    expect(snap.assessments['TechnicalAnalyst']?.value?.score).toBe(42);
  });

  it('7. Prohibido reutilizar señal previa al fin del cooldown; al terminar exige evaluación nueva y autoridad intacta de RiskManagerAgent', async () => {
    mockDbInMemory([]);
    const closeTime = 1_795_700_000_000;
    const expiresTime = closeTime + 900_000;
    vi.useFakeTimers();
    vi.setSystemTime(closeTime);

    await cooldownManager.recordFullClosure({
      exchange: 'kraken',
      symbol: 'BTC/USDT',
      closeReason: 'NORMAL_CLOSE',
      closedAt: closeTime,
    });

    // Señal antigua generada al minuto 14 (antes de expirar el cooldown)
    const preCooldownSignalTime = expiresTime - 60_000;
    vi.setSystemTime(preCooldownSignalTime);

    Blackboard.getInstance().writeAssessment('BTC/USDT', '15m', {
      agentName: 'Supervisor',
      timestamp: preCooldownSignalTime,
      score: 65,
      confidence: 0.90,
      data: { final_decision: 'BUY' },
      justification: 'Señal generada durante cooldown',
    });

    // Ahora expira el cooldown (minuto 15 + 5 segundos)
    vi.setSystemTime(expiresTime + 5_000);
    expect(cooldownManager.getCooldownStatus('kraken', 'BTC/USDT').active).toBe(false);

    const broker = new KrakenFuturesBroker();
    const orderManager = new OrderManager(broker);
    const router = new OrderRouter(broker, orderManager);

    const staleRiskOutput: RiskManagerAnalystOutput = {
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      timestamp: preCooldownSignalTime,
      safe_to_operate: true,
      max_position_size: 500,
      calculated_stop_loss: 59000,
      calculated_take_profit: 62250,
      trailing_stop_activation: 61500,
      kelly_fraction: 0.01,
      risk_reward_ratio: 2.25,
      rejection_reason: null,
      justificacionConsolidada: 'Aprobado previo al fin del cooldown',
      dataSource: 'REAL_TIME_VERIFIED',
    };

    // Intentar reutilizar señal generada antes de finalizar el cooldown -> DEBE ser rechazada
    const staleRes = await router.dispatchOrder(staleRiskOutput, 10, 'cycle_stale_reuse');
    expect(staleRes.exitoso).toBe(false);
    expect(staleRes.error).toBe('STALE_PRE_COOLDOWN_SIGNAL');

    // Si RiskManagerAgent mantiene autoridad para rechazar después del cooldown (ej. Kelly <= 0), NO abre
    const rejectedRiskOutput: RiskManagerAnalystOutput = {
      ...staleRiskOutput,
      timestamp: Date.now(),
      safe_to_operate: false,
      kelly_fraction: 0,
      max_position_size: 0,
      rejection_reason: 'Estrategia con expectativa matemática no positiva (Kelly=0.0000).',
    };
    const riskRejectRes = await router.dispatchOrder(rejectedRiskOutput, 10, 'cycle_risk_reject');
    expect(riskRejectRes.exitoso).toBe(false);
    expect(riskRejectRes.error).toBe('BLOCKED_BY_RISK_MANAGER');

    // Solo con señal NUEVA post-cooldown Y autorización expresa de RiskManagerAgent se permite abrir en Paper Trading
    vi.setSystemTime(expiresTime + 6_000);
    const freshTime = Date.now();
    Blackboard.getInstance().writeAssessment('BTC/USDT', '15m', {
      agentName: 'Supervisor',
      timestamp: freshTime,
      score: 70,
      confidence: 0.91,
      data: { final_decision: 'BUY' },
      justification: 'Evaluación fresca post-cooldown',
    });

    vi.spyOn(broker, 'getBalance').mockResolvedValue(1000);
    const execSpy = vi.spyOn(broker, 'executeOrder').mockResolvedValue({
      exitoso: true,
      orderId: 'sim_fresh_post_cd_1',
      clientOrderId: 'client_fresh_1',
      precioEjecutado: 60500,
      tamanoEjecutado: 450,
      mensajeRespuesta: 'OK Paper Trading',
      timestamp: freshTime,
      reintentosRealizados: 0,
    });

    const freshRiskOutput: RiskManagerAnalystOutput = {
      ...staleRiskOutput,
      timestamp: freshTime,
      safe_to_operate: true,
      rejection_reason: null,
    };

    const freshRes = await router.dispatchOrder(freshRiskOutput, 10, 'cycle_fresh_post_cd');
    expect(freshRes.exitoso).toBe(true);
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(broker.isReal()).toBe(false); // Confirmar Paper Trading
  });

  it('8. RiskManagerAgent conserva autoridad total de Kelly: con 16 aciertos de 52 trades bloquea entradas (kellyRaw <= 0)', async () => {
    const mockClosedTrades = Array.from({ length: 52 }, (_, idx) => ({
      id: idx + 1,
      userId: 1,
      status: 'CLOSED',
      pnl: idx < 16 ? '15.0' : '-8.0',
      exitTime: new Date(Date.now() - (idx + 1) * 3600_000),
    }));

    vi.spyOn(db, 'select').mockImplementation(() => ({
      from: (table: any) => ({
        where: () => {
          if (table === settings) {
            return {
              limit: async () => [
                {
                  userId: 1,
                  key: 'global_risk_limits',
                  value: { maxDailyDrawdown: 0.25, maxTotalDrawdown: 0.25, accountSizeUSD: 1000 },
                },
              ],
            };
          }
          if (table === trades) {
            return Promise.resolve(mockClosedTrades);
          }
          return { limit: async () => [] };
        },
      }),
    }) as any);

    vi.spyOn(MarketDataFactory, 'getProvider').mockReturnValue({
      exchange: 'kraken',
      getSpread: async () => ({
        symbol: 'BTC/USDT',
        bid: 60000,
        ask: 60001,
        spreadPct: 0.000017,
        metadata: { validationStatus: 'VALID', timestamp: Date.now(), exchange: 'kraken', source: 'LIVE' },
      }),
    } as any);

    const bb = Blackboard.getInstance();
    const now = Date.now();
    bb.writeMarketData('BTC/USDT', '15m', {
      symbol: 'BTC/USDT',
      price: 60000,
      volume24h: 12000,
      high24h: 60800,
      low24h: 59500,
      timestamp: now,
    });
    bb.writeAssessment('BTC/USDT', '15m', {
      agentName: 'TechnicalAnalyst',
      timestamp: now,
      score: 40,
      confidence: 0.9,
      data: { indicadores: { atr: 450 } },
      justification: 'ATR válido',
    });
    bb.writeAssessment('BTC/USDT', '15m', {
      agentName: 'Supervisor',
      timestamp: now,
      score: 60,
      confidence: 0.9,
      data: { final_decision: 'BUY' },
      justification: 'Señal alcista',
    });

    const riskAgent = new RiskManagerAgent();
    await riskAgent.analyze('BTC/USDT', '15m');

    const snap = bb.getSnapshot('BTC/USDT', '15m');
    const riskData = snap.assessments['RiskManager']?.value?.data as RiskManagerAnalystOutput;
    expect(riskData).toBeDefined();
    expect(riskData.safe_to_operate).toBe(false);
    expect(riskData.kelly_fraction).toBe(0);
    expect(riskData.rejection_reason).toContain('nula o negativa');
  });

  it('9. EngineScheduler ejecuta todo el pipeline de agentes en runCycle() durante el cooldown sin despachar órdenes', async () => {
    mockDbInMemory([]);
    const baseTime = 1_795_700_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    const scheduler = EngineScheduler.getInstance() as any;
    const schedulerExch = scheduler.broker?.exchangeId || 'kraken';

    await cooldownManager.recordFullClosure({
      exchange: schedulerExch,
      symbol: 'BTC/USDT',
      closeReason: 'STOP_LOSS',
      closedAt: baseTime,
    });

    vi.setSystemTime(baseTime + 4 * 60 * 1000); // Minuto 4 del cooldown

    const prevState = scheduler.state;
    scheduler.state = 'TRADING';
    scheduler.cycleInProgress = false;

    vi.spyOn(scheduler, 'fetchMarketSnapshot').mockResolvedValue({
      symbol: 'BTC/USDT',
      price: 60500,
      volume24h: 10000,
      high24h: 61000,
      low24h: 59800,
      timestamp: Date.now(),
    });
    vi.spyOn(scheduler.broker, 'getPosition').mockResolvedValue(null);
    const workflowSpy = vi.spyOn(scheduler.orchestrator, 'triggerWorkflow').mockImplementation(async () => {
      const now = Date.now();
      Blackboard.getInstance().writeAssessment('BTC/USDT', '15m', {
        agentName: 'Supervisor',
        timestamp: now,
        score: 80,
        confidence: 0.92,
        data: { final_decision: 'BUY' },
        justification: 'Señal BUY durante espera',
      });
      Blackboard.getInstance().writeAssessment('BTC/USDT', '15m', {
        agentName: 'RiskManager',
        timestamp: now,
        score: 80,
        confidence: 0.9,
        data: {
          simbolo: 'BTC/USDT',
          temporalidad: '15m',
          timestamp: now,
          safe_to_operate: true,
          max_position_size: 500,
          calculated_stop_loss: 59500,
          calculated_take_profit: 62750,
          trailing_stop_activation: 62000,
          kelly_fraction: 0.01,
          risk_reward_ratio: 2.25,
          rejection_reason: null,
          justificacionConsolidada: 'Aprobado por RiskManager',
        },
        justification: 'OK',
      });
    });

    const brokerExecSpy = vi.spyOn(scheduler.broker, 'executeOrder');
    const dispatchesBefore = scheduler.totalDispatches;

    await scheduler.runCycle();

    expect(workflowSpy).toHaveBeenCalledTimes(1); // El análisis SÍ se ejecutó durante la espera
    expect(brokerExecSpy).not.toHaveBeenCalled();  // NO se abrió ninguna posición
    expect(scheduler.totalDispatches).toBe(dispatchesBefore); // No contabiliza despacho efectivo

    scheduler.state = prevState;
  });
});

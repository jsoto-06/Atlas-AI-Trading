import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import { KrakenFuturesBroker } from '../../src/execution/brokers/kraken-broker.ts';
import { formatKrakenRealOrderSize } from '../../src/execution/brokers/kraken-utils.ts';
import { telemetryRoutes } from '../../src/api/routes/telemetry.ts';
import { engineRoutes } from '../../src/api/routes/engine.ts';
import { BacktestEngine } from '../../src/backtesting/engine.ts';
import { TechnicalAnalystAgent } from '../../src/agents/technical/technical-agent.ts';
import { MarketDataFactory } from '../../src/providers/market-data-factory.ts';
import { resolveCommitteeDecision } from '../../src/agents/supervisor/supervisor-agent.ts';
import { RiskManagerAgent } from '../../src/agents/risk/risk-manager-agent.ts';
import { BrokerFactory } from '../../src/execution/brokers/broker-factory.ts';
import { Blackboard } from '../../src/core/blackboard.ts';

function enableRealKraken() {
  process.env.KRAKEN_MODO_REAL = 'true';
  process.env.KRAKEN_API_KEY = 'test_key';
  process.env.KRAKEN_API_SECRET = Buffer.from('test_secret').toString('base64');
}

function resetEnv() {
  for (const k of ['KRAKEN_MODO_REAL', 'KRAKEN_API_KEY', 'KRAKEN_API_SECRET', 'ADMIN_API_TOKEN', 'TELEMETRY_READ_TOKEN', 'STRICT_DB_PERSISTENCE']) {
    delete process.env[k];
  }
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetEnv();
});
afterEach(() => {
  vi.restoreAllMocks();
  resetEnv();
});

// -----------------------------------------------------------------------------------------------
describe('Punto 8 — Apalancamiento fijado en Kraken antes de cada entrada', () => {
  it('fija maxLeverage con PUT /leveragepreferences, lo verifica y lo cachea', async () => {
    enableRealKraken();
    const broker = new KrakenFuturesBroker();
    let pref: number | null = null;
    const calls: Array<{ method: string; endpoint: string; params: any }> = [];
    vi.spyOn(broker as any, 'sendSignedRequest').mockImplementation(async (method: string, endpoint: string, params: any) => {
      calls.push({ method, endpoint, params });
      if (endpoint === '/leveragepreferences' && method === 'GET') {
        return { leveragePreferences: pref === null ? [] : [{ symbol: 'PF_XBTUSD', maxLeverage: pref }] };
      }
      if (endpoint === '/leveragepreferences' && method === 'PUT') {
        pref = Number(params.maxLeverage);
        return { result: 'success' };
      }
      return {};
    });

    expect(await broker.setLeverage('BTC/USDT', 10)).toBe(true);
    expect(calls.map((c) => `${c.method} ${c.endpoint}`)).toEqual([
      'GET /leveragepreferences',
      'PUT /leveragepreferences',
      'GET /leveragepreferences',
    ]);
    expect(calls[1].params).toEqual({ symbol: 'PF_XBTUSD', maxLeverage: 10 });

    expect(await broker.setLeverage('BTC/USDT', 10)).toBe(true);
    expect(calls).toHaveLength(3); // cacheado: sin nuevas llamadas
  });

  it('bloquea la entrada si no se puede fijar el apalancamiento, pero nunca una salida reduce-only', async () => {
    enableRealKraken();
    const broker = new KrakenFuturesBroker();
    const sent: any[] = [];
    vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(60000);
    vi.spyOn(broker as any, 'sendSignedRequest').mockImplementation(async (method: string, endpoint: string, payload: any) => {
      if (endpoint === '/leveragepreferences') throw new Error('Kraken Futures HTTP Error [500]');
      sent.push({ method, endpoint, payload });
      return { sendStatus: { status: 'placed', order_id: 'x', orderEvents: [{ type: 'EXECUTION', amount: 0.0001, price: 60000 }] } };
    });

    const entry = await broker.executeOrder({
      simbolo: 'BTC/USDT', temporalidad: '15m', lado: 'BUY', tipo: 'MARKET', tamano: 12, leverage: 10,
      clientOid: 'lev_entry', timestamp: Date.now(),
    });
    expect(entry.exitoso).toBe(false);
    expect(entry.error).toBe('LEVERAGE_NOT_SET');
    expect(sent).toHaveLength(0);

    const exit = await broker.executeOrder({
      simbolo: 'BTC/USDT', temporalidad: '15m', lado: 'SELL', tipo: 'MARKET', tamano: 0.0001, tamanoEnBase: true,
      reduceOnly: true, leverage: 10, clientOid: 'lev_exit', timestamp: Date.now(),
    } as any);
    expect(exit.exitoso).toBe(true);
    expect(sent[0].payload.reduceOnly).toBe(true);
  });
});

// -----------------------------------------------------------------------------------------------
describe('Punto 9 — Telemetría y estado del motor exigen token', () => {
  async function buildApp() {
    const app = Fastify();
    await app.register(telemetryRoutes, { prefix: '/api/v1/telemetry' });
    await app.register(engineRoutes, { prefix: '/api/v1/engine' });
    await app.ready();
    return app;
  }

  it('rechaza sin token los endpoints con datos de la cuenta y deja público sólo el ticker', async () => {
    process.env.ADMIN_API_TOKEN = 'admin-secret';
    const app = await buildApp();
    for (const url of [
      '/api/v1/telemetry/balances',
      '/api/v1/telemetry/trades?limit=5',
      '/api/v1/telemetry/orders',
      '/api/v1/telemetry/logs',
      '/api/v1/telemetry/state',
      '/api/v1/telemetry/cohorts',
      '/api/v1/engine/status',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(401);
    }
    const ticker = await app.inject({ method: 'GET', url: '/api/v1/telemetry/ticker?symbol=BTC/USDT' });
    expect(ticker.statusCode).not.toBe(401);
    await app.close();
  });

  it('acepta el token de administración y el token de sólo lectura; éste no controla el motor', async () => {
    process.env.ADMIN_API_TOKEN = 'admin-secret';
    process.env.TELEMETRY_READ_TOKEN = 'read-only';
    const app = await buildApp();

    const asAdmin = await app.inject({ method: 'GET', url: '/api/v1/engine/status', headers: { authorization: 'Bearer admin-secret' } });
    expect(asAdmin.statusCode).toBe(200);
    const asReader = await app.inject({ method: 'GET', url: '/api/v1/engine/status', headers: { authorization: 'Bearer read-only' } });
    expect(asReader.statusCode).toBe(200);
    const readerState = await app.inject({ method: 'GET', url: '/api/v1/telemetry/state', headers: { authorization: 'Bearer read-only' } });
    expect(readerState.statusCode).toBe(200);

    const readerStop = await app.inject({ method: 'POST', url: '/api/v1/engine/stop', headers: { authorization: 'Bearer read-only' } });
    expect(readerStop.statusCode).toBe(401);
    const wrong = await app.inject({ method: 'GET', url: '/api/v1/engine/status', headers: { authorization: 'Bearer nope' } });
    expect(wrong.statusCode).toBe(401);
    await app.close();
  });

  it('sin ningún token configurado rechaza todo (fail-safe)', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/engine/status', headers: { authorization: 'Bearer anything' } });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

// -----------------------------------------------------------------------------------------------
describe('Punto 11 — Errores de saldo y de datos de riesgo bloquean en lugar de inventar valores', () => {
  it('Kraken real: un fallo de /accounts lanza error en lugar de devolver saldo 0', async () => {
    enableRealKraken();
    const broker = new KrakenFuturesBroker();
    vi.spyOn(broker as any, 'sendSignedRequest').mockRejectedValue(new Error('Kraken Futures HTTP Error [502]'));
    await expect(broker.getBalance('USD')).rejects.toThrow(/KRAKEN_BALANCE_QUERY_FAILED/);
    await expect(broker.getAccountState('USD')).rejects.toThrow();
  });

  it('el RiskManager bloquea si no puede leer el capital real (antes dimensionaba con el capital por defecto)', async () => {
    process.env.STRICT_DB_PERSISTENCE = 'true';
    vi.spyOn(BrokerFactory, 'getDefaultBroker').mockReturnValue({
      exchangeId: 'kraken',
      nombreBroker: 'Kraken Futures',
      isConfigured: () => true,
      getAccountState: vi.fn().mockRejectedValue(new Error('502 Bad Gateway')),
    } as any);
    const bb = Blackboard.getInstance();
    vi.spyOn(bb, 'getActiveCycle').mockReturnValue('cycle_live_1');

    await new RiskManagerAgent().analyze('BTC/USDT', '15m');

    const risk = bb.getSnapshot('BTC/USDT', '15m').assessments['RiskManager']?.value?.data as any;
    expect(risk.safe_to_operate).toBe(false);
    expect(risk.rejection_reason).toMatch(/saldo\/equity real/);
  });
});

// -----------------------------------------------------------------------------------------------
describe('Punto 12 — Backtester sin look-ahead y con salidas realistas', () => {
  function mockSignalOnce(engine: any, side: 'BUY' | 'SELL', sl: number, tp: number) {
    let sent = false;
    vi.spyOn(engine.supervisorAgent, 'execute').mockImplementation(async (symbol: string, timeframe: string) => {
      engine.blackboard.writeAssessment(symbol, timeframe, {
        agentName: 'Supervisor', timestamp: Date.now(), score: sent ? 0 : 80, confidence: 0.9,
        data: { final_decision: sent ? 'HOLD' : side }, justification: 'mock',
      });
    });
    vi.spyOn(engine.riskAgent, 'execute').mockImplementation(async (symbol: string, timeframe: string) => {
      engine.blackboard.writeAssessment(symbol, timeframe, {
        agentName: 'RiskManager', timestamp: Date.now(), score: 80, confidence: 0.9,
        data: { safe_to_operate: !sent, max_position_size: 6000, calculated_stop_loss: sl, calculated_take_profit: tp },
        justification: 'mock',
      });
      sent = true;
    });
  }

  const flat = (n: number, over: Record<number, Partial<{ open: number; high: number; low: number; close: number }>> = {}) =>
    Array.from({ length: n }).map((_, i) => ({
      timestamp: 1700000000000 + i * 900000,
      open: 60000, high: 60050, low: 59950, close: 60000, volume: 1000,
      ...(over[i] || {}),
    }));

  it('el SL se ejecuta en su nivel (más deslizamiento), no en el mínimo de la vela', async () => {
    const engine: any = new BacktestEngine();
    // Señal al cierre de la vela 10 -> entrada en la apertura de la 11. La vela 12 perfora el SL hasta 58000.
    vi.spyOn(engine.marketProvider, 'getCandles').mockResolvedValue(flat(20, { 12: { low: 58000, close: 58500 } }));
    mockSignalOnce(engine, 'BUY', 59500, 62000);

    const result = await engine.runBacktest({
      symbol: 'BTC/USDT', start_time: 0, end_time: 1, initial_balance: 10000, leverage: 10,
      fee_rate: 0, slippage_simulation_factor: 0.0005,
    });

    const sl = result.trades.find((t: any) => t.exitReason === 'STOP_LOSS');
    expect(sl).toBeDefined();
    expect(sl.exitPrice).toBeCloseTo(59500 * (1 - 0.0005), 2); // antes: 58000 (mínimo de la vela)
  });

  it('aplica el time-stop de 90 min y comisiones maker/taker separadas', async () => {
    const engine: any = new BacktestEngine();
    vi.spyOn(engine.marketProvider, 'getCandles').mockResolvedValue(flat(30));
    mockSignalOnce(engine, 'BUY', 59000, 62250);

    const result = await engine.runBacktest({
      symbol: 'BTC/USDT', start_time: 0, end_time: 1, initial_balance: 10000, leverage: 10,
      slippage_simulation_factor: 0, maker_fee_rate: 0.0002, taker_fee_rate: 0.0005,
    });

    const t = result.trades[0];
    expect(t.exitReason).toBe('TIME_STOP_90M');
    expect((t.exitTime - t.entryTime) / 60000).toBe(75); // la vela que completa 90 min se cierra a su cierre
    expect(t.fee).toBeCloseTo(t.notional * 0.0002 + t.exitPrice * t.quantity * 0.0005, 4);
  });

  it('el régimen 1h del filtro HTF se reconstruye con velas pasadas, sin descargar datos actuales', async () => {
    const agent: any = new TechnicalAnalystAgent();
    const providerSpy = vi.spyOn(MarketDataFactory, 'getProvider');
    const candles = Array.from({ length: 100 }).map((_, i) => ({
      time: 1700000000000 + i * 900000, open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i, volume: 1,
    }));

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production'; // en producción antes se llamaba a la API en vivo
    try {
      const htf = await agent.getHtf1hRegime('BTC/USDT', '15m', candles, true);
      expect(providerSpy).not.toHaveBeenCalled();
      expect(htf.close).toBeCloseTo(100.5 + 99, 6); // último cierre disponible, no un precio futuro
      expect(htf.tendencia).toBe('ALCISTA');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }

    const hourly = agent.resampleToHourly(candles.slice(0, 8));
    expect(hourly.length).toBeGreaterThanOrEqual(2);
    expect(hourly[0].high).toBeGreaterThanOrEqual(hourly[0].open);
  });
});

// -----------------------------------------------------------------------------------------------
describe('Punto 13 — Tamaño de entrada sin inflar el riesgo', () => {
  it('las entradas redondean hacia abajo y rechazan tamaños bajo el mínimo', () => {
    expect(formatKrakenRealOrderSize('BTC/USDT', 15, 59310, false, 'floor')).toBe(0.0002);
    expect(formatKrakenRealOrderSize('BTC/USDT', 4.5, 59300, false, 'floor')).toBe(0); // antes: 0.0001 (~$5.93)
    expect(formatKrakenRealOrderSize('BTC/USDT', 17.79, 59300, false, 'floor')).toBe(0.0003);
  });

  it('un nocional en USD menor que 1 ya no se interpreta como BTC', () => {
    // Antes: 0.98 USD -> 0.98 BTC (~$58,000)
    expect(formatKrakenRealOrderSize('BTC/USDT', 0.98, 59300, false, 'floor')).toBe(0);
    expect(formatKrakenRealOrderSize('BTC/USDT', 0.98, 59300)).toBe(0.0001);
    expect(formatKrakenRealOrderSize('BTC/USDT', 0.0003, 59300, true, 'floor')).toBe(0.0003);
  });

  it('executeOrder real rechaza la entrada en lugar de inflarla al mínimo del contrato', async () => {
    enableRealKraken();
    const broker = new KrakenFuturesBroker();
    vi.spyOn(broker, 'setLeverage').mockResolvedValue(true);
    vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(59300);
    const send = vi.spyOn(broker as any, 'sendSignedRequest').mockResolvedValue({});

    const res = await broker.executeOrder({
      simbolo: 'BTC/USDT', temporalidad: '15m', lado: 'BUY', tipo: 'MARKET', tamano: 4.5, leverage: 10,
      clientOid: 'too_small', timestamp: Date.now(),
    });
    expect(res.exitoso).toBe(false);
    expect(res.error).toBe('ORDER_BELOW_MIN_SIZE');
    expect(send).not.toHaveBeenCalled();
  });
});

// -----------------------------------------------------------------------------------------------
describe('Punto 15 — El comité de Gemini sólo puede vetar', () => {
  it('no crea operaciones ni invierte la dirección', () => {
    expect(resolveCommitteeDecision('HOLD', 'BUY', false)).toBe('HOLD');
    expect(resolveCommitteeDecision('BUY', 'SELL', false)).toBe('HOLD');
    expect(resolveCommitteeDecision('SELL', 'HOLD', false)).toBe('HOLD');
    expect(resolveCommitteeDecision('BUY', 'BUY', true)).toBe('HOLD');
    expect(resolveCommitteeDecision('BUY', 'BUY', false)).toBe('BUY');
    expect(resolveCommitteeDecision('SELL', 'SELL', false)).toBe('SELL');
  });
});

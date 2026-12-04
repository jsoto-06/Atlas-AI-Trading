import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { KrakenFuturesBroker } from '../../src/execution/brokers/kraken-broker.ts';
import { PositionProtectionManager } from '../../src/execution/protection/position-protection-manager.ts';
import { ReconciliationEngine } from '../../src/execution/reconciliation-engine.ts';
import { ExperimentCohortManager } from '../../src/core/experiment-cohort-manager.ts';
import { EngineScheduler } from '../../src/core/engine-scheduler.ts';
import { db } from '../../src/db/index.ts';

const OLD_SL_UUID = 'a35fcfff-c57f-48b0-8c3a-87ad61625559';
const TP_UUID = 'a35fcfff-dc72-4144-9b55-e1c885f29460';

function enableRealKraken() {
  process.env.KRAKEN_MODO_REAL = 'true';
  process.env.KRAKEN_API_KEY = 'test_key';
  process.env.KRAKEN_API_SECRET = Buffer.from('test_secret').toString('base64');
}

describe('Correcciones críticas v2.3.1', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    PositionProtectionManager.getInstance().reset();
    delete process.env.KRAKEN_MODO_REAL;
    delete process.env.KRAKEN_API_KEY;
    delete process.env.KRAKEN_API_SECRET;
  });

  afterEach(() => {
    delete process.env.KRAKEN_MODO_REAL;
    delete process.env.KRAKEN_API_KEY;
    delete process.env.KRAKEN_API_SECRET;
  });

  // ---------------------------------------------------------------------------------------------
  describe('Bug 1 — Post-Only ejecutada durante la ventana de cancelación', () => {
    const postOnlyRequest = {
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      lado: 'SELL' as const,
      tipo: 'LIMIT' as const,
      precioLimite: 58269,
      postOnly: true,
      executionMode: 'MAKER' as const,
      tamano: 0.0002,
      tamanoEnBase: true,
      stopLoss: 58700,
      takeProfit: 57300,
      leverage: 10,
      clientOid: 'atlas_btcusdt_cycle_late_fill',
      timestamp: Date.now()
    };

    function mockKraken(opts: { cancelStatus: string; fillAfterCancel: boolean }) {
      const calls: Array<{ method: string; endpoint: string; payload: any }> = [];
      let cancelSent = false;
      const broker = new KrakenFuturesBroker();
      vi.spyOn(broker, 'setLeverage').mockResolvedValue(true);
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(58270);
      vi.spyOn(broker as any, 'sendSignedRequest').mockImplementation(
        async (method: string, endpoint: string, payload: any) => {
          calls.push({ method, endpoint, payload });
          if (endpoint === '/sendorder') {
            if (payload.orderType === 'post' && payload.cliOrdId === postOnlyRequest.clientOid) {
              return { sendStatus: { status: 'placed', order_id: 'a3572a12-2dca-4994-9b09-390e9240a2ee' } };
            }
            return { sendStatus: { status: 'placed', order_id: `prot_${payload.orderType}` } };
          }
          if (endpoint === '/orders/status') return { result: 'success', orders: [] };
          if (endpoint === '/cancelorder') {
            cancelSent = true;
            return { result: 'success', cancelStatus: { status: opts.cancelStatus } };
          }
          if (endpoint === '/fills') {
            if (opts.fillAfterCancel && cancelSent) {
              return {
                fills: [
                  { cliOrdId: postOnlyRequest.clientOid, order_id: 'a3572a12-2dca-4994-9b09-390e9240a2ee', price: 58269, size: 0.0001, fillType: 'maker' },
                  { cliOrdId: postOnlyRequest.clientOid, order_id: 'a3572a12-2dca-4994-9b09-390e9240a2ee', price: 58271, size: 0.0001, fillType: 'maker' }
                ]
              };
            }
            return { fills: [] };
          }
          return {};
        }
      );
      return { broker, calls };
    }

    it('trata como ejecutada una orden que se llenó antes de la cancelación y le coloca SL/TP', async () => {
      enableRealKraken();
      const { broker, calls } = mockKraken({ cancelStatus: 'notFound', fillAfterCancel: true });

      const res = await broker.executeOrder(postOnlyRequest);

      expect(res.exitoso).toBe(true);
      expect(res.tamanoEjecutado).toBeCloseTo(0.0002, 8);
      expect(res.precioEjecutado).toBe(58270); // media ponderada de los dos fills
      const protective = calls.filter((c) => c.endpoint === '/sendorder' && c.payload.reduceOnly === true);
      expect(protective.map((c) => c.payload.orderType)).toEqual(['stp', 'post']);
      expect(protective[0].payload.stopPrice).toBe(58700);
    });

    it('declara timeout sólo si la cancelación se confirma y no hay fills', async () => {
      enableRealKraken();
      const { broker, calls } = mockKraken({ cancelStatus: 'cancelled', fillAfterCancel: false });

      const res = await broker.executeOrder(postOnlyRequest);

      expect(res.exitoso).toBe(false);
      expect(res.error).toBe('POST_ONLY_UNFILLED_TIMEOUT');
      expect(calls.some((c) => c.endpoint === '/sendorder' && c.payload.reduceOnly === true)).toBe(false);
    });

    it('marca el estado como incierto si la cancelación no se confirma y no aparece fill', async () => {
      enableRealKraken();
      const { broker } = mockKraken({ cancelStatus: 'notFound', fillAfterCancel: false });

      const res = await broker.executeOrder(postOnlyRequest);

      expect(res.exitoso).toBe(false);
      expect(res.error).toBe('POST_ONLY_CANCEL_UNCONFIRMED');
    });

    it('el motor coloca protección de emergencia en una posición del exchange sin SL registrado', async () => {
      const engine: any = EngineScheduler.getInstance();
      const setupProtectiveOrders = vi.fn().mockResolvedValue({
        success: true,
        status: 'PROTECTED',
        slOrderId: 'sl-uuid-emergency',
        tpOrderId: 'tp-uuid-emergency'
      });
      const originalBroker = engine.broker;
      engine.broker = { exchangeId: 'kraken', isReal: () => true, setupProtectiveOrders };
      vi.spyOn(engine, 'logCycle').mockResolvedValue(undefined);
      vi.spyOn(db, 'select').mockImplementation(() => { throw new Error('db offline'); });

      try {
        await engine.ensureExchangeStopLoss(null, { size: 0.0002, entryPrice: 58269, holdSide: 'short' }, 58300, 100);
      } finally {
        engine.broker = originalBroker;
      }

      expect(setupProtectiveOrders).toHaveBeenCalledTimes(1);
      const req = setupProtectiveOrders.mock.calls[0][0];
      expect(req.side).toBe('SELL');
      expect(req.contracts).toBe(0.0002);
      expect(req.stopLoss).toBe(58300 + 200); // peor de (entrada, precio) + 2×ATR
      expect(req.takeProfit).toBe(58269 - 450);
      const prot = PositionProtectionManager.getInstance().getProtection('BTC/USDT');
      expect(prot?.slOrderId).toBe('sl-uuid-emergency');
      expect(prot?.side).toBe('SHORT');
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('Bug 2 — Validación de protección contra órdenes reales', () => {
    async function registerShort(overrides: Record<string, any> = {}) {
      await PositionProtectionManager.getInstance().registerProtection({
        positionId: 'pos_test',
        exchange: 'kraken',
        symbol: 'BTC/USDT',
        side: 'SHORT',
        entryPrice: 53451,
        stopLoss: 54200,
        takeProfit: 50798,
        calculationMethod: 'ATR_DYNAMIC',
        timestamp: Date.now(),
        status: 'PROTECTED',
        lastValidated: Date.now(),
        slOrderId: OLD_SL_UUID,
        tpOrderId: TP_UUID,
        ...overrides
      });
    }

    it('reconoce como PROTECTED las órdenes guardadas por order_id de Kraken', async () => {
      await registerShort();
      const broker = {
        exchangeId: 'kraken',
        isReal: () => true,
        getOpenOrders: vi.fn().mockResolvedValue([
          { orderId: OLD_SL_UUID, cliOrdId: 'sl_atlas_x', orderType: 'stp' },
          { orderId: TP_UUID, cliOrdId: 'tp_atlas_x', orderType: 'lmt' }
        ]),
        getOrderByClientOid: vi.fn()
      };

      const validated = await PositionProtectionManager.getInstance().validatePositionProtection('BTC/USDT', broker);

      expect(validated?.status).toBe('PROTECTED');
      expect(broker.getOrderByClientOid).not.toHaveBeenCalled();
    });

    it('marca el SL como desaparecido si no está entre las órdenes abiertas', async () => {
      await registerShort();
      const broker = {
        exchangeId: 'kraken',
        isReal: () => true,
        getOpenOrders: vi.fn().mockResolvedValue([{ orderId: TP_UUID }])
      };

      const validated = await PositionProtectionManager.getInstance().validatePositionProtection('BTC/USDT', broker);

      expect(validated?.status).toBe('PARTIALLY_PROTECTED');
      expect(validated?.slStatus).toBe('CANCELLED');
      expect(validated?.tpStatus).toBe('ACTIVE');
    });

    it('devuelve UNKNOWN si /openorders falla (no lo confunde con "sin órdenes")', async () => {
      await registerShort();
      const broker = {
        exchangeId: 'kraken',
        isReal: () => true,
        getOpenOrders: vi.fn().mockRejectedValue(new Error('ETIMEDOUT'))
      };

      const validated = await PositionProtectionManager.getInstance().validatePositionProtection('BTC/USDT', broker);

      expect(validated?.status).toBe('UNKNOWN');
    });

    it('no marca como inválido un SL en breakeven recuperado de la base de datos', async () => {
      const row = {
        id: 82,
        exchange: 'kraken',
        symbol: 'BTC/USDT',
        side: 'SHORT',
        status: 'OPEN',
        entryPrice: '53451',
        stopLoss: '53386.86', // breakeven + fees en SHORT (por debajo de la entrada)
        takeProfit: '50798',
        protectionMethod: 'ATR_DYNAMIC',
        protectionStatus: 'PROTECTED',
        openedAt: new Date(),
        lastProtectionValidation: new Date(),
        slOrderId: OLD_SL_UUID,
        tpOrderId: TP_UUID
      };
      vi.spyOn(db, 'select').mockReturnValue({
        from: () => ({ where: () => Promise.resolve([row]) })
      } as any);
      vi.spyOn(db, 'update').mockReturnValue({ set: () => ({ where: () => Promise.resolve() }) } as any);
      vi.spyOn(db, 'insert').mockReturnValue({ values: () => Promise.resolve() } as any);

      const pm = PositionProtectionManager.getInstance();
      await pm.hydrateFromDb();
      const validated = await pm.validatePositionProtection('BTC/USDT');

      expect(validated?.validationErrors ?? []).toHaveLength(0);
      expect(validated?.status).toBe('PROTECTED');
      expect(validated?.ladderStage).toBeUndefined(); // la lógica del ladder no cambia
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('Bug 3 — El Stop Loss del ladder se mueve en el exchange', () => {
    it('coloca el nuevo stop antes de cancelar el anterior y actualiza el slOrderId', async () => {
      enableRealKraken();
      const broker = new KrakenFuturesBroker();
      const calls: Array<{ endpoint: string; payload: any }> = [];
      vi.spyOn(broker as any, 'sendSignedRequest').mockImplementation(async (_m: string, endpoint: string, payload: any) => {
        calls.push({ endpoint, payload });
        if (endpoint === '/sendorder') return { sendStatus: { status: 'placed', order_id: 'new-sl-uuid' } };
        if (endpoint === '/cancelorder') return { result: 'success', cancelStatus: { status: 'cancelled' } };
        return {};
      });

      const pm = PositionProtectionManager.getInstance();
      await pm.registerProtection({
        positionId: 'pos_ladder',
        exchange: 'kraken',
        symbol: 'BTC/USDT',
        side: 'SHORT',
        entryPrice: 53451,
        stopLoss: 54200,
        takeProfit: 50798,
        calculationMethod: 'ATR_DYNAMIC',
        timestamp: Date.now(),
        status: 'PROTECTED',
        lastValidated: Date.now(),
        slOrderId: OLD_SL_UUID,
        tpOrderId: TP_UUID
      });
      expect(pm.getProtection('BTC/USDT')?.exchangeStopLoss).toBe(54200);

      await pm.updateStopLoss('BTC/USDT', 53386.86, 'BE_LOCKED');
      const res = await pm.syncStopLossToExchange('BTC/USDT', broker, 0.0001);

      expect(res.synced).toBe(true);
      expect(calls.map((c) => c.endpoint)).toEqual(['/sendorder', '/cancelorder']);
      expect(calls[0].payload).toMatchObject({ orderType: 'stp', side: 'buy', reduceOnly: true, stopPrice: 53387, size: 0.0001 });
      expect(calls[1].payload).toEqual({ order_id: OLD_SL_UUID });
      const prot = pm.getProtection('BTC/USDT');
      expect(prot?.slOrderId).toBe('new-sl-uuid');
      expect(prot?.exchangeStopLoss).toBe(53387);

      // Un segundo ajuste al mismo nivel no genera nuevas órdenes.
      const again = await pm.syncStopLossToExchange('BTC/USDT', broker, 0.0001);
      expect(again.reason).toBe('ALREADY_SYNCED');
      expect(calls).toHaveLength(2);
    });

    it('si Kraken rechaza el nuevo stop, conserva el anterior sin cancelarlo', async () => {
      enableRealKraken();
      const broker = new KrakenFuturesBroker();
      const calls: string[] = [];
      vi.spyOn(broker as any, 'sendSignedRequest').mockImplementation(async (_m: string, endpoint: string) => {
        calls.push(endpoint);
        if (endpoint === '/sendorder') return { sendStatus: { status: 'invalidPrice' } };
        return { result: 'success', cancelStatus: { status: 'cancelled' } };
      });
      vi.spyOn(db, 'insert').mockReturnValue({ values: () => Promise.resolve() } as any);

      const pm = PositionProtectionManager.getInstance();
      await pm.registerProtection({
        positionId: 'pos_ladder_fail',
        exchange: 'kraken',
        symbol: 'BTC/USDT',
        side: 'LONG',
        entryPrice: 60000,
        stopLoss: 59000,
        takeProfit: 62250,
        calculationMethod: 'ATR_DYNAMIC',
        timestamp: Date.now(),
        status: 'PROTECTED',
        lastValidated: Date.now(),
        slOrderId: OLD_SL_UUID
      });
      await pm.updateStopLoss('BTC/USDT', 60072, 'BE_LOCKED');

      const res = await pm.syncStopLossToExchange('BTC/USDT', broker, 0.0001);

      expect(res.synced).toBe(false);
      expect(calls).toEqual(['/sendorder']);
      expect(pm.getProtection('BTC/USDT')?.slOrderId).toBe(OLD_SL_UUID);
      expect(pm.getProtection('BTC/USDT')?.exchangeStopLoss).toBe(59000);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('Bug 4 — Integridad de capital en modo REAL', () => {
    const cohort = (currentEquityUsd: number) => ({ cohortId: 'LIVE_KRAKEN_20USD', currentEquityUsd } as any);
    const realBroker = (state: any) => ({
      exchangeId: 'kraken',
      isReal: () => true,
      getAccountState: typeof state === 'function' ? state : vi.fn().mockResolvedValue(state),
      getBalance: vi.fn()
    });

    beforeEach(() => {
      vi.spyOn(db, 'insert').mockReturnValue({ values: () => Promise.resolve() } as any);
    });

    it('bloquea entradas si la equity de Kraken difiere de la cohorte en la DB (caso real: Δ = −$0.0561)', async () => {
      vi.spyOn(ExperimentCohortManager, 'getCohort').mockResolvedValue(cohort(20.1033));
      const report = await ReconciliationEngine.getInstance().verifyCapitalIntegrity(
        realBroker({ totalEquity: 20.0472, unrealizedPnl: 0, availableBalance: 19.9479, lockedMargin: 0 }),
        0.02
      );
      expect(report.ok).toBe(false);
      expect(report.reasonCode).toBe('CAPITAL_RECONCILIATION_MISMATCH');
      expect(report.deltas.brokerVsPersisted).toBeCloseTo(-0.0561, 4);
    });

    it('aprueba si coinciden, descontando el PnL no realizado de la posición abierta', async () => {
      vi.spyOn(ExperimentCohortManager, 'getCohort').mockResolvedValue(cohort(20.1033));
      const report = await ReconciliationEngine.getInstance().verifyCapitalIntegrity(
        realBroker({ totalEquity: 20.2633, unrealizedPnl: 0.16 }),
        0.02
      );
      expect(report.ok).toBe(true);
    });

    it('bloquea si no se puede leer la equity del exchange', async () => {
      vi.spyOn(ExperimentCohortManager, 'getCohort').mockResolvedValue(cohort(20.1033));
      const failing = realBroker(vi.fn().mockRejectedValue(new Error('502 Bad Gateway')));
      const report = await ReconciliationEngine.getInstance().verifyCapitalIntegrity(failing, 0.02);
      expect(report.ok).toBe(false);

      const zero = await ReconciliationEngine.getInstance().verifyCapitalIntegrity(
        realBroker({ totalEquity: 0, unrealizedPnl: 0 }),
        0.02
      );
      expect(zero.ok).toBe(false);
    });

    it('bloquea en modo estricto si la cohorte activa no existe en la DB', async () => {
      process.env.STRICT_DB_PERSISTENCE = 'true';
      vi.spyOn(ExperimentCohortManager, 'getCohort').mockResolvedValue(null);
      try {
        const report = await ReconciliationEngine.getInstance().verifyCapitalIntegrity(
          realBroker({ totalEquity: 20.0472, unrealizedPnl: 0 }),
          0.02
        );
        expect(report.ok).toBe(false);
      } finally {
        delete process.env.STRICT_DB_PERSISTENCE;
      }
    });
  });
});

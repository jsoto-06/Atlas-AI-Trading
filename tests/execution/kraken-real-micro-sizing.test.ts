import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  formatKrakenRealOrderSize,
  formatKrakenRealPrice
} from '../../src/execution/brokers/kraken-utils.ts';
import { KrakenFuturesBroker } from '../../src/execution/brokers/kraken-broker.ts';
import { PositionProtectionManager } from '../../src/execution/protection/position-protection-manager.ts';

describe('Kraken Futures REAL micro-account sizing & protections ($20 account)', () => {
  afterEach(() => {
    delete process.env.KRAKEN_MODO_REAL;
    delete process.env.KRAKEN_API_KEY;
    delete process.env.KRAKEN_API_SECRET;
    PositionProtectionManager.getInstance().reset();
    vi.restoreAllMocks();
  });

  it('converts USD notional ($14.85) to PF_XBTUSD 4-decimal BTC size instead of raw USD contracts', () => {
    expect(formatKrakenRealOrderSize('BTC/USDT', 14.85, 59300)).toBe(0.0003);
    expect(formatKrakenRealOrderSize('BTC/USDT', 11.86, 59300)).toBe(0.0002);
    expect(formatKrakenRealOrderSize('BTC/USDT', 4.5, 59300)).toBe(0.0001);
    expect(formatKrakenRealOrderSize('BTC/USDT', 0.0002, 59300, true)).toBe(0.0002);
    expect(formatKrakenRealOrderSize('PI_XBTUSD', 14.85, 59300)).toBe(15);
  });

  it('snaps PF_XBTUSD prices to whole dollar tickSize=1', () => {
    expect(formatKrakenRealPrice('BTC/USDT', 59310.74)).toBe(59311);
    expect(formatKrakenRealPrice('BTC/USDT', 58851.17)).toBe(58851);
  });

  it('executeOrder REAL sends BTC size + integer limitPrice and handles postWouldExecute fail-closed', async () => {
    process.env.KRAKEN_MODO_REAL = 'true';
    process.env.KRAKEN_API_KEY = 'real_key';
    process.env.KRAKEN_API_SECRET = Buffer.from('real_secret').toString('base64');

    const broker = new KrakenFuturesBroker();
    vi.spyOn(broker, 'setLeverage').mockResolvedValue(true);
    vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(59310);

    const payloads: any[] = [];
    vi.spyOn(broker as any, 'sendSignedRequest').mockImplementation(async (_m: string, endpoint: string, payload: any) => {
      payloads.push({ endpoint, payload });
      if (endpoint === '/sendorder') {
        return { sendStatus: { status: 'postWouldExecute', order_id: 'rej_1' } };
      }
      return {};
    });

    const res = await broker.executeOrder({
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      lado: 'SELL',
      tipo: 'LIMIT',
      precioLimite: 59310.45,
      postOnly: true,
      timeInForce: 'POST_ONLY',
      executionMode: 'MAKER',
      tamano: 15,
      stopLoss: 59620.4,
      takeProfit: 58610.8,
      leverage: 10,
      clientOid: 'test_real_post_cross',
      timestamp: Date.now()
    });

    expect(res.exitoso).toBe(false);
    expect(res.error).toBe('POST_ONLY_WOULD_CROSS');
    // Only the entry /sendorder should have been sent (no SL/TP attached)
    expect(payloads).toHaveLength(1);
    // $15 aprobados / $59310 = 0.000253 BTC -> entrada redondeada hacia abajo (0.0003 BTC serían $17.79, +19% de riesgo)
    expect(payloads[0].payload.size).toBe(0.0002);
    expect(payloads[0].payload.limitPrice).toBe(59310);
    expect(payloads[0].payload.orderType).toBe('post');
  });

  it('executeOrder REAL treats sendStatus.status=placed with EXECUTION orderEvents as filled and attaches integer SL/TP', async () => {
    process.env.KRAKEN_MODO_REAL = 'true';
    process.env.KRAKEN_API_KEY = 'real_key';
    process.env.KRAKEN_API_SECRET = Buffer.from('real_secret').toString('base64');

    const broker = new KrakenFuturesBroker();
    vi.spyOn(broker, 'setLeverage').mockResolvedValue(true);
    vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(59400);

    const payloads: any[] = [];
    vi.spyOn(broker as any, 'sendSignedRequest').mockImplementation(async (_m: string, endpoint: string, payload: any) => {
      payloads.push({ endpoint, payload });
      if (endpoint === '/sendorder') {
        if (payload.orderType === 'mkt') {
          return {
            sendStatus: {
              status: 'placed',
              order_id: 'mkt_exec_1',
              orderEvents: [{ type: 'EXECUTION', amount: 0.0001, price: 59398 }]
            }
          };
        }
        return { sendStatus: { status: 'placed', order_id: `prot_${payload.orderType}` } };
      }
      return {};
    });

    const res = await broker.executeOrder({
      simbolo: 'BTC/USDT',
      temporalidad: '15m',
      lado: 'SELL',
      tipo: 'MARKET',
      tamano: 6,
      stopLoss: 59700.45,
      takeProfit: 58725.25,
      leverage: 10,
      clientOid: 'test_real_mkt_exec',
      timestamp: Date.now()
    });

    expect(res.exitoso).toBe(true);
    expect(res.precioEjecutado).toBe(59398);
    expect(res.tamanoEjecutado).toBe(0.0001);
    expect(payloads).toHaveLength(3); // Entry mkt + SL stp + TP post
    expect(payloads[1].payload.stopPrice).toBe(59700);
    expect(payloads[2].payload.limitPrice).toBe(58725);
  });

  it('evaluateLadderStep handles 0.0002 BTC without sub-minimum partial order and locks BE without UNPROTECTED false positive', async () => {
    const pm = PositionProtectionManager.getInstance();
    pm.reset();
    await pm.registerProtection({
      positionId: 901,
      exchange: 'kraken',
      symbol: 'BTC/USDT',
      side: 'SHORT',
      entryPrice: 59500,
      stopLoss: 59800,
      takeProfit: 58825,
      calculationMethod: 'ATR_DYNAMIC',
      timestamp: Date.now(),
      status: 'PROTECTED',
      lastValidated: Date.now()
    });

    // Move +1R in SHORT -> 59200
    const step = pm.evaluateLadderStep('BTC/USDT', 59200, Date.now(), 150, 0.0002);
    expect(step.action).toBe('PARTIAL_1R');
    expect(step.partialContracts).toBe(0);
    expect(step.newStopLoss).toBeLessThan(59500);

    await pm.updateStopLoss('BTC/USDT', step.newStopLoss!, step.stage);
    const validated = await pm.validatePositionProtection('BTC/USDT');
    expect(validated?.status).toBe('PROTECTED');
  });

  it('getOrderByClientOid reports a resting order from /openorders (not filled)', async () => {
    process.env.KRAKEN_MODO_REAL = 'true';
    process.env.KRAKEN_API_KEY = 'real_key';
    process.env.KRAKEN_API_SECRET = Buffer.from('real_secret').toString('base64');

    const broker = new KrakenFuturesBroker();
    vi.spyOn(broker as any, 'sendSignedRequest').mockImplementation(async (_m: string, endpoint: string) => {
      if (endpoint === '/fills') return { result: 'success', fills: [] };
      if (endpoint === '/openorders') {
        return {
          result: 'success',
          openOrders: [
            { order_id: 'ord_rest_123', cliOrdId: 'atlas_test_client_oid', symbol: 'PF_XBTUSD', side: 'sell', orderType: 'lmt', limitPrice: 58269, unfilledSize: 0.0002 }
          ]
        };
      }
      return {};
    });

    const info = await broker.getOrderByClientOid('BTC/USDT', 'atlas_test_client_oid');
    expect(info).not.toBeNull();
    expect(info?.state).toBe('open');
    expect(info?.orderId).toBe('ord_rest_123');
  });

  it('getOrderByClientOid reports a filled order from /fills (aggregating partial fills)', async () => {
    process.env.KRAKEN_MODO_REAL = 'true';
    process.env.KRAKEN_API_KEY = 'real_key';
    process.env.KRAKEN_API_SECRET = Buffer.from('real_secret').toString('base64');

    const broker = new KrakenFuturesBroker();
    vi.spyOn(broker as any, 'sendSignedRequest').mockImplementation(async (_m: string, endpoint: string) => {
      if (endpoint === '/fills') {
        return {
          result: 'success',
          fills: [
            { order_id: 'ord_fill_456', cliOrdId: 'atlas_fill_oid', symbol: 'PF_XBTUSD', price: 58268, size: 0.0001, fillType: 'maker' },
            { order_id: 'ord_fill_456', cliOrdId: 'atlas_fill_oid', symbol: 'PF_XBTUSD', price: 58270, size: 0.0001, fillType: 'maker' }
          ]
        };
      }
      if (endpoint === '/openorders') return { result: 'success', openOrders: [] };
      return {};
    });

    const info = await broker.getOrderByClientOid('BTC/USDT', 'atlas_fill_oid');
    expect(info?.state).toBe('filled');
    expect(info?.orderId).toBe('ord_fill_456');
    expect(info?.priceAvg).toBe('58269');
    expect(info?.size).toBe('0.0002');
  });

  it('getOrderByClientOid propagates API errors instead of reporting "not found"', async () => {
    process.env.KRAKEN_MODO_REAL = 'true';
    process.env.KRAKEN_API_KEY = 'real_key';
    process.env.KRAKEN_API_SECRET = Buffer.from('real_secret').toString('base64');

    const broker = new KrakenFuturesBroker();
    vi.spyOn(broker as any, 'sendSignedRequest').mockRejectedValue(new Error('Kraken Futures HTTP Error [502]'));
    await expect(broker.getOrderByClientOid('BTC/USDT', 'x')).rejects.toThrow(/502/);
  });

  it('onPositionClosed with forcePurge=true purges stale memory protection even if SL/TP cancel reports already filled', async () => {
    const pm = PositionProtectionManager.getInstance();
    pm.reset();
    await pm.registerProtection({
      positionId: 902,
      exchange: 'kraken',
      symbol: 'BTC/USDT',
      side: 'LONG',
      entryPrice: 60608,
      stopLoss: 60236,
      takeProfit: 61500,
      slOrderId: 'sl_already_executed',
      tpOrderId: 'tp_remaining',
      calculationMethod: 'ATR_DYNAMIC',
      timestamp: Date.now(),
      status: 'PROTECTED',
      lastValidated: Date.now()
    });

    const mockBroker = {
      cancelProtectiveOrders: vi.fn().mockResolvedValue({
        slCancelled: false,
        tpCancelled: true,
        success: false,
        errors: ['No se pudo cancelar Stop Loss individual (sl_already_executed)']
      })
    };

    const purged = await pm.onPositionClosed('BTC/USDT', mockBroker, true);
    expect(purged).toBe(true);
    expect(pm.getProtection('BTC/USDT')).toBeNull();
  });
});

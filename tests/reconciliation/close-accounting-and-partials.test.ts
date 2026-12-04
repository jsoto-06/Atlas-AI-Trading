import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  aggregateFills,
  computeCloseAccounting,
  inferExitReason,
} from '../../src/execution/close-accounting.ts';
import { KrakenFuturesBroker } from '../../src/execution/brokers/kraken-broker.ts';
import { ExperimentCohortManager } from '../../src/core/experiment-cohort-manager.ts';

function enableRealKraken() {
  process.env.KRAKEN_MODO_REAL = 'true';
  process.env.KRAKEN_API_KEY = 'test_key';
  process.env.KRAKEN_API_SECRET = Buffer.from('test_secret').toString('base64');
}

describe('Punto 5 — PnL de cierre con fills reales del exchange', () => {
  it('reproduce el trade real #105: TP maker a $54354 (no el precio de mercado del ciclo, $54033)', () => {
    const entry = aggregateFills([{ price: 56826, size: 0.0001, fillType: 'maker' }]);
    const exitFill = { price: 54354, size: 0.0001, fillType: 'maker', cliOrdId: 'tp_atlas_btcusdt_cycle_1' };
    const exit = aggregateFills([exitFill]);

    const acc = computeCloseAccounting(
      { side: 'SHORT', entryPrice: 56826, quantity: 0.0001 },
      { entry, exit, exitReason: inferExitReason(exitFill) },
      { exitPrice: 54033, entryFeeRate: 0.0002, exitFeeRate: 0.0005, closeReason: 'EXTERNAL_EXCHANGE_CLOSE' }
    );

    expect(acc.source).toBe('EXCHANGE_FILLS');
    expect(acc.exitPrice).toBe(54354);
    expect(acc.grossPnl).toBeCloseTo(0.2472, 4); // la DB registró +0.2793 con el precio del ciclo
    expect(acc.feeUsd).toBeCloseTo(0.0022, 4); // maker en entrada y salida (antes: 0.0027, sólo taker de salida)
    expect(acc.netPnl).toBeCloseTo(0.245, 3);
    expect(acc.closeReason).toBe('TAKE_PROFIT');
  });

  it('usa la estimación de respaldo (marcada) si los fills de salida no cubren la posición', () => {
    const acc = computeCloseAccounting(
      { side: 'LONG', entryPrice: 60000, quantity: 0.0002 },
      { entry: null, exit: aggregateFills([{ price: 60100, size: 0.0001, fillType: 'taker' }]), exitReason: null },
      { exitPrice: 60120, entryFeeRate: 0.0002, exitFeeRate: 0.0005, closeReason: 'STOP_LOSS' }
    );
    expect(acc.source).toBe('ESTIMATED');
    expect(acc.exitPrice).toBe(60120);
    expect(acc.grossPnl).toBeCloseTo(0.024, 4);
    expect(acc.feeUsd).toBeCloseTo(60000 * 0.0002 * 0.0002 + 60120 * 0.0002 * 0.0005, 4);
  });

  it('summarizePositionFills agrupa entrada y todas las salidas (parciales incluidas) del lado opuesto', async () => {
    enableRealKraken();
    const broker = new KrakenFuturesBroker();
    const openedAt = Date.parse('2026-12-03T05:43:06.500Z');
    vi.spyOn(broker as any, 'sendSignedRequest').mockResolvedValue({
      fills: [
        // posición anterior (no debe contar)
        { fillTime: '2026-12-03T05:20:57.057Z', side: 'buy', price: 58207, size: 0.0002, fillType: 'maker', symbol: 'PF_XBTUSD', cliOrdId: 'tp_prev' },
        // entrada
        { fillTime: '2026-12-03T05:43:06.396Z', side: 'sell', price: 57351, size: 0.0003, fillType: 'maker', symbol: 'PF_XBTUSD', cliOrdId: 'atlas_entry_1' },
        // parcial del ladder + cierre por time-stop a mercado
        { fillTime: '2026-12-03T06:10:00.000Z', side: 'buy', price: 57000, size: 0.0001, fillType: 'maker', symbol: 'PF_XBTUSD', cliOrdId: 'ladder_partial_1r_cycle_1' },
        { fillTime: '2026-12-03T07:14:00.000Z', side: 'buy', price: 57303, size: 0.0002, fillType: 'taker', symbol: 'PF_XBTUSD', cliOrdId: 'close_time_stop_90m_1796' },
        // otro contrato (no debe contar)
        { fillTime: '2026-12-03T06:00:00.000Z', side: 'buy', price: 3000, size: 0.01, fillType: 'taker', symbol: 'PF_ETHUSD' },
      ],
    });

    const s = await broker.summarizePositionFills({
      symbol: 'BTC/USDT',
      side: 'SHORT',
      openedAtMs: openedAt,
      entryClientOid: 'atlas_entry_1',
    });

    expect(s?.entry?.size).toBeCloseTo(0.0003, 8);
    expect(s?.exit?.size).toBeCloseTo(0.0003, 8);
    expect(s?.exit?.avgPrice).toBeCloseTo((57000 * 0.0001 + 57303 * 0.0002) / 0.0003, 1);
    expect(s?.exitReason).toBe('TIME_STOP_90M');
  });

  it('persistRealClose registra el cierre externo con el fill real, motivo inferido y PnL total de la posición', async () => {
    enableRealKraken();
    const broker = new KrakenFuturesBroker();
    const { db } = await import('../../src/db/index.ts');
    const openRow = {
      id: 78, side: 'SHORT', entryPrice: '56826', quantity: '0.0001', margin: '0.57', realizedPnl: '0',
      openedAt: new Date('2026-12-03T06:50:07.000Z'), clientOid: 'atlas_btcusdt_cycle_1796280603945_1796280605481',
      cohortId: 'LIVE_KRAKEN_20USD', slOrderId: null, tpOrderId: null,
    };
    vi.spyOn(db, 'select').mockReturnValue({ from: () => ({ where: () => Promise.resolve([openRow]) }) } as any);
    const sets: any[] = [];
    vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) =>
      cb({ update: () => ({ set: (v: any) => { sets.push(v); return { where: () => Promise.resolve() }; } }) })
    );
    const cohortSpy = vi.spyOn(ExperimentCohortManager, 'recordTradeCloseTx').mockResolvedValue(null);
    vi.spyOn(broker as any, 'sendSignedRequest').mockResolvedValue({
      fills: [
        { fillTime: '2026-12-03T06:50:06.854Z', side: 'sell', price: 56826, size: 0.0001, fillType: 'maker', symbol: 'PF_XBTUSD', cliOrdId: 'atlas_btcusdt_cycle_1796280603945_1796280605481' },
        { fillTime: '2026-12-03T09:39:22.895Z', side: 'buy', price: 54354, size: 0.0001, fillType: 'maker', symbol: 'PF_XBTUSD', cliOrdId: 'tp_atlas_btcusdt_cycle_1796280603945_1796280605481' },
      ],
    });

    const n = await broker.persistRealClose('BTC/USDT', {
      closeReason: 'EXTERNAL_EXCHANGE_CLOSE',
      preferInferredReason: true,
      fallbackExitPrice: 54033,
      fallbackExitFeeRate: 0.0005,
    });

    expect(n).toBe(1);
    const tradeSet = sets.find((s) => 'grossPnl' in s);
    expect(tradeSet.exitPrice).toBe('54354');
    expect(Number(tradeSet.grossPnl)).toBeCloseTo(0.2472, 4);
    expect(tradeSet.closeReason).toBe('TAKE_PROFIT');
    expect(tradeSet.funding).toBeNull();
    expect(cohortSpy.mock.calls[0][1]).toMatchObject({ cohortId: 'LIVE_KRAKEN_20USD', positionNetPnlUsd: expect.closeTo(0.245, 3) });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.KRAKEN_MODO_REAL;
    delete process.env.KRAKEN_API_KEY;
    delete process.env.KRAKEN_API_SECRET;
  });
});

describe('Punto 7 — Motivo de cierre según la orden que cerró', () => {
  it('reconoce SL/TP nativos, time-stop, cierres del bot y liquidaciones', () => {
    expect(inferExitReason({ cliOrdId: 'sl_atlas_btcusdt_cycle_1' })).toBe('STOP_LOSS');
    expect(inferExitReason({ cliOrdId: 'sl_82_r1796' })).toBe('STOP_LOSS'); // stop reemplazado por el ladder
    expect(inferExitReason({ order_id: 'uuid-tp' }, { tpOrderId: 'uuid-tp' })).toBe('TAKE_PROFIT');
    expect(inferExitReason({ cliOrdId: 'timestop_cycle_1796' })).toBe('TIME_STOP_90M');
    expect(inferExitReason({ cliOrdId: 'close_time_stop_90m_1796379' })).toBe('TIME_STOP_90M');
    expect(inferExitReason({ cliOrdId: 'close_signal_flip_1796379' })).toBe('SIGNAL_FLIP');
    expect(inferExitReason({ fillType: 'liquidation' })).toBe('LIQUIDATION');
    expect(inferExitReason({})).toBeNull();
    expect(inferExitReason(undefined)).toBeNull();
  });

  it('closePosition envía el motivo en el cliOrdId de la orden a mercado', async () => {
    enableRealKraken();
    const broker = new KrakenFuturesBroker();
    const sent: any[] = [];
    vi.spyOn(broker, 'getPosition').mockResolvedValue({ size: 0.0001, entryPrice: 53451, holdSide: 'short' } as any);
    vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(53402);
    vi.spyOn(broker, 'persistRealClose').mockResolvedValue(1);
    vi.spyOn(broker, 'cancelProtectiveOrders').mockResolvedValue({ success: true } as any);
    vi.spyOn(broker as any, 'sendSignedRequest').mockImplementation(async (_m: string, endpoint: string, payload: any) => {
      sent.push({ endpoint, payload });
      return { sendStatus: { status: 'placed', order_id: 'mkt-close' } };
    });

    await broker.closePosition('BTC/USDT', 'STOP_LOSS');

    expect(sent[0].payload).toMatchObject({ orderType: 'mkt', side: 'buy', reduceOnly: true });
    expect(sent[0].payload.cliOrdId).toMatch(/^close_stop_loss_\d+$/);
    expect((broker.persistRealClose as any).mock.calls[0][1].closeReason).toBe('STOP_LOSS');
    vi.restoreAllMocks();
    delete process.env.KRAKEN_MODO_REAL;
  });
});

describe('Punto 6 — Una posición es un trade (las parciales no cuentan aparte)', () => {
  const baseRow = {
    cohortId: 'TEST_COHORT',
    name: 'test',
    exchange: 'kraken',
    status: 'ACTIVE',
    riskMode: 'INITIAL_BOOTSTRAP',
    initialCapitalUsd: '1000',
    currentEquityUsd: '1000',
    athEquityUsd: '1000',
    dayStartEquityUsd: '1000',
    dayStartDate: new Date().toISOString().slice(0, 10),
    realizedPnlUsd: '0',
    dailyRealizedPnlUsd: '0',
    closedTradesCount: 19,
    winningTradesCount: 9,
    losingTradesCount: 10,
    consecutiveLosses: 2,
    bootstrapRiskPct: '0.005',
    bootstrapMaxRiskUsd: '5',
    bootstrapMaxNotionalMult: '1.5',
    estimatedRoundTripFeeRate: '0.001',
    slippageReserveRate: '0.0005',
    maxDailyLossPct: '0.05',
    maxDrawdownPct: '0.15',
    bootstrapMaxDrawdownPct: '0.12',
    bootstrapMaxConsecutiveLosses: 10,
    kellyMinTrades: 20,
    kellyTransitionApproved: false,
  };

  function fakeTx(row: any) {
    const updates: any[] = [];
    const tx = {
      select: () => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve([row]) }) }) }),
      update: () => ({ set: (v: any) => { updates.push(v); return { where: () => Promise.resolve() }; } }),
      insert: () => ({ values: () => Promise.resolve() }),
    };
    return { tx, updates };
  }

  it('una salida parcial actualiza equity pero no suma trade ni dispara el gate de 20 trades', async () => {
    const { tx, updates } = fakeTx({ ...baseRow });
    const res = await ExperimentCohortManager.recordTradeCloseTx(tx, {
      cohortId: 'TEST_COHORT', netPnlUsd: 4, nominalUsd: 400, feeUsd: 0.4, isPartial: true,
    });
    expect(res?.closedTradesCount).toBe(19);
    expect(res?.pausedTriggered).toBe(false);
    expect(updates[0]).toMatchObject({ closedTradesCount: 19, winningTradesCount: 9, consecutiveLosses: 2, status: 'ACTIVE' });
    expect(updates[0].currentEquityUsd).toBe((1004).toFixed(8));
  });

  it('el cierre final cuenta un trade y gana/pierde según el PnL total de la posición', async () => {
    // Parcial +4 ya registrada; el resto cierra en breakeven con −0.5 → la posición es ganadora (+3.5).
    const { tx, updates } = fakeTx({ ...baseRow, currentEquityUsd: '1004', realizedPnlUsd: '4', athEquityUsd: '1004' });
    const res = await ExperimentCohortManager.recordTradeCloseTx(tx, {
      cohortId: 'TEST_COHORT', netPnlUsd: -0.5, nominalUsd: 600, feeUsd: 0.6, positionNetPnlUsd: 3.5,
    });
    expect(res?.closedTradesCount).toBe(20);
    expect(updates[0]).toMatchObject({ winningTradesCount: 10, losingTradesCount: 10, consecutiveLosses: 0 });
    expect(res?.pauseReason).toBe('KELLY_EVALUATION_READY_20_TRADES');
  });

  it('las estadísticas Kelly agrupan las filas por posición', () => {
    const agg = ExperimentCohortManager.aggregateClosedTradesByPosition([
      { id: 1, positionId: 53, netPnl: '4.0', grossPnl: '4.2', fee: '0.2', nominal: '400' },
      { id: 2, positionId: 53, netPnl: '-0.5', grossPnl: '-0.2', fee: '0.3', nominal: '600' },
      { id: 3, positionId: 54, netPnl: '-2.0', grossPnl: '-1.7', fee: '0.3', nominal: '500' },
      { id: 4, positionId: null, pnl: '1.0', grossPnl: '1.1', fee: '0.1', nominal: '100' },
    ]);
    expect(agg).toHaveLength(3);
    const p53 = agg.find((a) => a.key === 'pos_53')!;
    expect(p53.net).toBeCloseTo(3.5, 6);
    expect(p53.exits).toBe(2);
    expect(p53.nominal).toBe(1000);
    expect(agg.find((a) => a.key === 'trade_4')!.net).toBe(1);
  });
});

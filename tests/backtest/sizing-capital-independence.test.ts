import { describe, it, expect, vi } from 'vitest';
import { BacktestEngine } from '../../src/backtesting/engine.ts';

/** El dimensionado del backtest usa la fracción de riesgo aprobada y el saldo simulado. */
async function run(balance: number) {
  const engine: any = new BacktestEngine();
  const candles = Array.from({ length: 40 }).map((_, i) => ({
    timestamp: 1700000000000 + i * 900000,
    open: 60000, high: 60050, low: 59950, close: 60000, volume: 1000,
    ...(i === 13 ? { high: 61500, close: 61400 } : {}),
  }));
  vi.spyOn(engine.marketProvider, 'getCandles').mockResolvedValue(candles);
  let sent = false;
  vi.spyOn(engine.supervisorAgent, 'execute').mockImplementation(async (symbol: string, timeframe: string) => {
    engine.blackboard.writeAssessment(symbol, timeframe, {
      agentName: 'Supervisor', timestamp: Date.now(), score: sent ? 0 : 80, confidence: 0.9,
      data: { final_decision: sent ? 'HOLD' : 'BUY' }, justification: 'mock',
    });
  });
  vi.spyOn(engine.riskAgent, 'execute').mockImplementation(async (symbol: string, timeframe: string) => {
    engine.blackboard.writeAssessment(symbol, timeframe, {
      agentName: 'RiskManager', timestamp: Date.now(), score: 80, confidence: 0.9,
      data: {
        safe_to_operate: !sent,
        kelly_fraction: 0.01,
        max_position_size: 999999, // ignorado cuando hay fracción de riesgo
        calculated_stop_loss: 59400, // 1% del precio
        calculated_take_profit: 61350,
      },
      justification: 'mock',
    });
    sent = true;
  });
  return engine.runBacktest({
    symbol: 'BTC/USDT', start_time: 0, end_time: 1, initial_balance: balance, leverage: 10,
    fee_rate: 0, slippage_simulation_factor: 0, live_exit_rules: false,
  });
}

describe('Backtest: dimensionado independiente del capital', () => {
  it('arriesga el 1% del saldo simulado con $1,000 y con $10,000 (sin rechazos por margen)', async () => {
    const small = await run(1000);
    const large = await run(10000);

    expect(small.rejected_trades_count).toBe(0);
    expect(small.trades).toHaveLength(1);
    // 1% de riesgo con SL al 1% => nocional = saldo
    expect(small.trades[0].notional).toBeCloseTo(1000, 0);
    expect(large.trades[0].notional).toBeCloseTo(10000, 0);
    expect(small.net_profit_usd / 1000).toBeCloseTo(large.net_profit_usd / 10000, 6);
  });
});

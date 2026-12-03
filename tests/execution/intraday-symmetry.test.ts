import { describe, expect, it } from 'vitest';
import { DivergenceAgent } from '../../src/agents/divergence/divergence-agent.ts';
import { SupervisorAgent } from '../../src/agents/supervisor/supervisor-agent.ts';
import { Blackboard } from '../../src/core/blackboard.ts';

describe('Intraday BTC-Centric & Symmetric LONG/SHORT Calibration', () => {
  it('DivergenceAgent selects the most recent pivot divergence (bearish wins if more recent than bullish)', () => {
    const agent = new DivergenceAgent();
    // Construct a series of 24 points:
    // Valley 1 at idx 4 (price 95, ind 25), Valley 2 at idx 9 (price 92, ind 30) -> Bullish Regular
    // Peak 1 at idx 13 (price 105, ind 75), Peak 2 at idx 19 (price 108, ind 65) -> Bearish Regular (more recent!)
    const precios = [
      100, 99, 98, 97, 95, 97, 99, 98, 95, 92, 96, 100, 103, 105, 102, 101, 103, 105, 106, 108, 104, 102, 100, 99
    ];
    const indicador = [
      50, 45, 40, 35, 25, 32, 38, 36, 33, 30, 42, 55, 68, 75, 62, 58, 60, 62, 64, 65, 55, 50, 45, 42
    ];

    const res = (agent as any).escanearDivergencia(precios, indicador, 'RSI');
    expect(res.confirmado).toBe(true);
    expect(res.tipo).toBe('BEARISH_REGULAR');
    expect(res.precioPuntoB.indice).toBe(19);
  });

  it('SupervisorAgent ignores OnChain fixed +50 bias and emits SELL cleanly on BTC intraday weakness', async () => {
    const bb = Blackboard.getInstance();
    const symbol = 'BTC/USDT';
    const tf = '15m';
    const now = Date.now();

    bb.writeMarketData(symbol, tf, {
      symbol,
      price: 59682,
      volume24h: 10000,
      high24h: 61000,
      low24h: 59500,
      timestamp: now
    });

    bb.writeAssessment(symbol, tf, {
      agentName: 'TechnicalAnalyst',
      timestamp: now,
      score: -75,
      confidence: 0.85,
      data: { indicadores: { atr: 220 } },
      justification: 'Bearish technicals'
    });
    bb.writeAssessment(symbol, tf, {
      agentName: 'OrderFlow',
      timestamp: now,
      score: -35,
      confidence: 0.95,
      data: {},
      justification: 'Selling pressure'
    });
    bb.writeAssessment(symbol, tf, {
      agentName: 'Divergence',
      timestamp: now,
      score: -25,
      confidence: 0.75,
      data: {},
      justification: 'Bearish divergence'
    });
    bb.writeAssessment(symbol, tf, {
      agentName: 'Correlation',
      timestamp: now,
      score: -20,
      confidence: 0.95,
      data: {},
      justification: 'ETH intraday weak'
    });
    bb.writeAssessment(symbol, tf, {
      agentName: 'OnChain',
      timestamp: now,
      score: 50,
      confidence: 0.6,
      data: {},
      justification: 'Static daily tx bullish'
    });
    bb.writeAssessment(symbol, tf, {
      agentName: 'Sentiment',
      timestamp: now,
      score: -50,
      confidence: 0.75,
      data: {},
      justification: 'Fear'
    });

    const supervisor = new SupervisorAgent();
    await supervisor.analyze(symbol, tf);

    const supSlot = bb.getSnapshot(symbol, tf).assessments['Supervisor']?.value?.data as any;
    expect(supSlot.weight_distribution['OnChain']).toBeUndefined();
    expect(supSlot.composite_score).toBeLessThanOrEqual(-25);
    expect(supSlot.final_decision).toBe('SELL');
  });
});

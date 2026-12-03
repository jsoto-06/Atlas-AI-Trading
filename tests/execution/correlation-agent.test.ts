import { describe, expect, it } from 'vitest';
import { CorrelationAgent } from '../../src/agents/correlation/correlation-agent.ts';

describe('CorrelationAgent - Directional Macro Benchmark Scoring', () => {
  it('calcularMomentumScore scales returns correctly by asset class', () => {
    const agent = new CorrelationAgent();

    // Crypto (ETH/BTC): 4% is 1.0 scale
    // Prices dropping 4%: 100 -> 96
    const ethDrop = [100, 100, 100, 100, 96];
    const momDrop = agent.calcularMomentumScore(ethDrop, 'eth');
    expect(momDrop).toBeLessThan(-0.5);

    // Prices pumping 4%: 100 -> 104
    const ethPump = [100, 100, 100, 100, 104];
    const momPump = agent.calcularMomentumScore(ethPump, 'eth');
    expect(momPump).toBeGreaterThan(0.5);

    // NASDAQ: 2.5% is 1.0 scale
    const nasdaqDrop = [10000, 10000, 10000, 10000, 9750];
    expect(agent.calcularMomentumScore(nasdaqDrop, 'nasdaq')).toBeLessThan(-0.5);

    // Flat prices -> momentum 0
    const flat = [100, 100, 100, 100, 100];
    expect(agent.calcularMomentumScore(flat, 'dxy')).toBe(0);
  });

  it('maps symbols with XBT and BTC to BTC-USD correctly', () => {
    const agent = new CorrelationAgent();
    expect((agent as any).mapSymbolToYahooTicker('PF_XBTUSD')).toBe('BTC-USD');
    expect((agent as any).mapSymbolToYahooTicker('BTC/USDT')).toBe('BTC-USD');
    expect((agent as any).mapSymbolToYahooTicker('ETH/USDT')).toBe('ETH-USD');
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PositionProtectionManager } from '../../src/execution/protection/position-protection-manager.ts';
import { db } from '../../src/db/index.ts';
import { ladderStep, newLadderState } from '../../src/paper/ladder.ts';

// Paridad: el ladder de PAPER debe decidir exactamente lo mismo que el bot real (cuenta micro de 0.0001 BTC).
function rng(seed: number) {
  let x = seed;
  return () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
}

describe('PAPER: paridad del ladder con PositionProtectionManager real', () => {
  const pm = PositionProtectionManager.getInstance();
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(db, 'update').mockReturnValue({ set: () => ({ where: () => Promise.resolve() }) } as any);
    process.env.TIME_STOP_MINUTES = '720';
  });
  afterEach(() => {
    delete process.env.TIME_STOP_MINUTES;
    pm.reset();
  });

  for (let seed = 1; seed <= 300; seed++) {
    it(`trayectoria aleatoria #${seed}`, async () => {
      pm.reset();
      const rand = rng(seed);
      const side = rand() < 0.5 ? 'LONG' : 'SHORT';
      const entry = 40000 + rand() * 20000;
      const atr = 50 + rand() * 900;
      const sl = side === 'LONG' ? entry - 2 * atr : entry + 2 * atr;
      const tp = side === 'LONG' ? entry + 4.5 * atr : entry - 4.5 * atr;
      const opened = Date.UTC(2026, 11, 1);
      await pm.registerProtection({
        positionId: `p${seed}`, exchange: 'kraken', symbol: 'BTC/USDT', side, entryPrice: entry, stopLoss: sl, takeProfit: tp,
        calculationMethod: 'ATR_DYNAMIC', timestamp: opened, status: 'PROTECTED', lastValidated: opened,
      } as any);
      const paper = newLadderState(side, entry, sl, opened);
      let price = entry;
      const drift = (rand() - 0.5) * 0.4 * atr;
      for (let m = 1; m <= 900; m++) {
        price = Math.max(1, price + drift + (rand() - 0.5) * 0.8 * atr);
        const now = opened + m * 60000;
        const stepAtr = atr * (0.7 + rand() * 0.6);
        const live = pm.evaluateLadderStep('BTC/USDT', price, now, stepAtr, 0.0001);
        const sim = ladderStep(paper, price, now, stepAtr);
        const map: Record<string, string> = { PARTIAL_1R: 'BREAKEVEN', PARTIAL_2R: 'CHANDELIER_START', CHANDELIER_TRAIL: 'CHANDELIER_TRAIL', TIME_STOP_90M: 'TIME_STOP', NONE: 'NONE' };
        expect(sim.action).toBe(map[live.action]);
        expect(live.partialContracts ?? 0).toBe(0); // en cuenta micro no hay parciales
        if (live.newStopLoss !== undefined) {
          expect(sim.newStopLoss).toBeCloseTo(live.newStopLoss, 2);
          await pm.updateStopLoss('BTC/USDT', live.newStopLoss, live.stage);
        }
        // El SL nunca retrocede
        const prot = pm.getProtection('BTC/USDT')!;
        if (side === 'LONG') expect(prot.stopLoss).toBeGreaterThanOrEqual(sl - 1e-9);
        else expect(prot.stopLoss).toBeLessThanOrEqual(sl + 1e-9);
        // El precio que cruza SL/TP cierra la posición en el bot real: la trayectoria termina
        const crossedSl = side === 'LONG' ? price <= prot.stopLoss : price >= prot.stopLoss;
        const crossedTp = side === 'LONG' ? price >= tp : price <= tp;
        if (sim.action === 'TIME_STOP' || crossedSl || crossedTp) break;
      }
    });
  }
});

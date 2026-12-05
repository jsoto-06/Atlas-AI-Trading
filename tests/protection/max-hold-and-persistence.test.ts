import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PositionProtectionManager } from '../../src/execution/protection/position-protection-manager.ts';
import { inferExitReason } from '../../src/execution/close-accounting.ts';
import { db } from '../../src/db/index.ts';

const opened = Date.UTC(2026, 11, 5, 0, 0, 0);
const row = (over: Record<string, unknown> = {}) => ({
  id: 501, exchange: 'kraken', symbol: 'BTC/USDT', side: 'SHORT', status: 'OPEN',
  entryPrice: '42000', stopLoss: '41000', takeProfit: '37500', protectionMethod: 'ATR_DYNAMIC',
  protectionStatus: 'PROTECTED', openedAt: new Date(opened), lastProtectionValidation: new Date(opened),
  slOrderId: 'sl-1', tpOrderId: 'tp-1', ladderStage: 'CHAND_LADDER', initialStopLoss: '43000',
  highestPriceSinceEntry: '42100', lowestPriceSinceEntry: '39500', maxFavorableR: '2.5',
  ...over,
});

async function hydrate(r: any) {
  vi.spyOn(db, 'select').mockReturnValue({ from: () => ({ where: () => Promise.resolve([r]) }) } as any);
  const pm = PositionProtectionManager.getInstance();
  await pm.hydrateFromDb();
  return pm;
}

describe('Tope duro de duración (MAX_HOLD_MINUTES)', () => {
  const pm = PositionProtectionManager.getInstance();
  beforeEach(async () => {
    vi.restoreAllMocks();
    pm.reset();
    vi.spyOn(db, 'update').mockReturnValue({ set: () => ({ where: () => Promise.resolve() }) } as any);
    process.env.TIME_STOP_MINUTES = '720';
    await pm.registerProtection({
      positionId: 'mh', exchange: 'kraken', symbol: 'BTC/USDT', side: 'LONG', entryPrice: 50000, stopLoss: 49000,
      takeProfit: 54500, calculationMethod: 'ATR_DYNAMIC', timestamp: opened, status: 'PROTECTED', lastValidated: opened,
    } as any);
  });
  afterEach(() => {
    delete process.env.MAX_HOLD_MINUTES;
    delete process.env.TIME_STOP_MINUTES;
  });

  it('desactivado por defecto: desplegar no cambia el comportamiento actual', () => {
    expect(PositionProtectionManager.maxHoldMinutes()).toBe(0);
    pm.evaluateLadderStep('BTC/USDT', 50800, opened + 60000, 500, 0.0001); // llega a +0.8R
    const step = pm.evaluateLadderStep('BTC/USDT', 50300, opened + 30 * 3600000, 500, 0.0001);
    expect(step.action).not.toBe('MAX_HOLD');
  });

  it('con MAX_HOLD_MINUTES=720 cierra a las 12 h aunque vaya ganando', () => {
    process.env.MAX_HOLD_MINUTES = '720';
    pm.evaluateLadderStep('BTC/USDT', 52100, opened + 60000, 500, 0.0001); // +2.1R: Chandelier
    expect(pm.evaluateLadderStep('BTC/USDT', 52200, opened + 719 * 60000, 500, 0.0001).action).not.toBe('MAX_HOLD');
    const step = pm.evaluateLadderStep('BTC/USDT', 52200, opened + 720 * 60000, 500, 0.0001);
    expect(step.action).toBe('MAX_HOLD');
    expect(step.reason).toMatch(/720m/);
  });

  it('valores no válidos lo dejan desactivado', () => {
    for (const v of ['', '0', '-5', 'abc']) {
      process.env.MAX_HOLD_MINUTES = v;
      expect(PositionProtectionManager.maxHoldMinutes()).toBe(0);
    }
  });

  it('el cierre por tope se identifica en la contabilidad', () => {
    expect(inferExitReason({ cliOrdId: 'maxhold_cycle_123' })).toBe('MAX_HOLD_12H');
    expect(inferExitReason({ cliOrdId: 'close_max_hold_12h_1796' })).toBe('MAX_HOLD_12H');
    expect(inferExitReason({ cliOrdId: 'timestop_cycle_1' })).toBe('TIME_STOP_90M');
  });
});

describe('Persistencia del seguimiento del trailing tras reinicios', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    PositionProtectionManager.getInstance().reset();
    process.env.TIME_STOP_MINUTES = '720';
  });
  afterEach(() => {
    delete process.env.TIME_STOP_MINUTES;
  });

  it('al recargar se recuperan los extremos y el máximo R: el Chandelier no se reinicia desde la entrada', async () => {
    const pm = await hydrate(row());
    const prot = pm.getProtection('BTC/USDT')!;
    expect(prot.lowestPriceSinceEntry).toBe(39500);
    expect(prot.maxFavorableR).toBe(2.5);
    // SL actual 41000; el mínimo guardado es 39500 → Chandelier 39500 + 1.5×400 = 40100 (aprieta)
    const step = pm.evaluateLadderStep('BTC/USDT', 40500, opened + 3600000, 400, 0.0001);
    expect(step.action).toBe('CHANDELIER_TRAIL');
    expect(step.newStopLoss).toBe(40100);
  });

  it('sin persistencia (filas antiguas) el extremo volvería a la entrada y el trailing no apretaría', async () => {
    const pm = await hydrate(row({ highestPriceSinceEntry: null, lowestPriceSinceEntry: null, maxFavorableR: null }));
    const step = pm.evaluateLadderStep('BTC/USDT', 40500, opened + 3600000, 400, 0.0001);
    expect(step.action).toBe('NONE'); // 40500 + 600 = 41100 no mejora el SL de 41000: comportamiento antiguo
  });

  it('tras un reinicio, una posición que ya alcanzó +0.5R no se cierra por el time-stop', async () => {
    const pm = await hydrate(row({ ladderStage: 'BE_LOCKED', stopLoss: '41950', lowestPriceSinceEntry: '41450', maxFavorableR: '0.55', highestPriceSinceEntry: '42010' }));
    const step = pm.evaluateLadderStep('BTC/USDT', 41980, opened + 13 * 3600000, 400, 0.0001);
    expect(step.action).not.toBe('TIME_STOP_90M');
    const legacy = await hydrate(row({ ladderStage: 'BE_LOCKED', stopLoss: '41950', lowestPriceSinceEntry: null, maxFavorableR: null, highestPriceSinceEntry: null }));
    expect(legacy.evaluateLadderStep('BTC/USDT', 41980, opened + 13 * 3600000, 400, 0.0001).action).toBe('TIME_STOP_90M');
  });

  it('persistTracking escribe solo cuando cambian los valores', async () => {
    const pm = await hydrate(row());
    const sets: any[] = [];
    vi.spyOn(db, 'update').mockReturnValue({ set: (v: any) => { sets.push(v); return { where: () => Promise.resolve() }; } } as any);
    expect(await pm.persistTracking('BTC/USDT')).toBe(false); // igual que lo cargado
    pm.evaluateLadderStep('BTC/USDT', 39300, opened + 3600000, 400, 0.0001); // nuevo mínimo
    expect(await pm.persistTracking('BTC/USDT')).toBe(true);
    expect(sets[0]).toMatchObject({ lowestPriceSinceEntry: '39300', highestPriceSinceEntry: '42100' });
    expect(Number(sets[0].maxFavorableR)).toBeCloseTo(2.7, 6);
    expect(await pm.persistTracking('BTC/USDT')).toBe(false);
  });

  it('un fallo al guardar no rompe el ciclo', async () => {
    const pm = await hydrate(row());
    pm.evaluateLadderStep('BTC/USDT', 39300, opened + 3600000, 400, 0.0001);
    vi.spyOn(db, 'update').mockReturnValue({ set: () => ({ where: () => Promise.reject(new Error('db caída')) }) } as any);
    await expect(pm.persistTracking('BTC/USDT')).resolves.toBe(false);
  });
});

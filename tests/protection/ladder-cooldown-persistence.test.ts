import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PositionProtectionManager } from '../../src/execution/protection/position-protection-manager.ts';
import { CooldownManager } from '../../src/execution/cooldown-manager.ts';
import { db } from '../../src/db/index.ts';

describe('Etapa del ladder y SL inicial sobreviven a un reinicio', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    PositionProtectionManager.getInstance().reset();
  });

  it('se guardan en PostgreSQL al mover el SL a breakeven', async () => {
    const sets: any[] = [];
    vi.spyOn(db, 'update').mockReturnValue({ set: (v: any) => { sets.push(v); return { where: () => Promise.resolve() }; } } as any);
    const pm = PositionProtectionManager.getInstance();
    await pm.registerProtection({
      positionId: 90, exchange: 'kraken', symbol: 'BTC/USDT', side: 'LONG',
      entryPrice: 60000, stopLoss: 59000, takeProfit: 62250, calculationMethod: 'ATR_DYNAMIC',
      timestamp: Date.now(), status: 'PROTECTED', lastValidated: Date.now(),
    });
    expect(sets[0]).toMatchObject({ ladderStage: 'INITIAL', initialStopLoss: '59000' });

    await pm.updateStopLoss('BTC/USDT', 60072, 'BE_LOCKED');
    expect(sets[1]).toMatchObject({ stopLoss: '60072', ladderStage: 'BE_LOCKED', initialStopLoss: '59000' });
  });

  it('al recargar desde la base de datos se recupera la etapa y la R se calcula con el SL inicial', async () => {
    const row = {
      id: 91, exchange: 'kraken', symbol: 'BTC/USDT', side: 'LONG', status: 'OPEN',
      entryPrice: '60000', stopLoss: '60072', takeProfit: '62250', protectionMethod: 'ATR_DYNAMIC',
      protectionStatus: 'PROTECTED', openedAt: new Date(), lastProtectionValidation: new Date(),
      slOrderId: 'sl-uuid', tpOrderId: 'tp-uuid', ladderStage: 'BE_LOCKED', initialStopLoss: '59000',
    };
    vi.spyOn(db, 'select').mockReturnValue({ from: () => ({ where: () => Promise.resolve([row]) }) } as any);
    const pm = PositionProtectionManager.getInstance();
    await pm.hydrateFromDb();

    const prot = pm.getProtection('BTC/USDT')!;
    expect(prot.ladderStage).toBe('BE_LOCKED');
    expect(prot.initialStopLoss).toBe(59000);
    expect(prot.inferredProfitLock).toBeUndefined();

    // Precio a +2R sobre el SL inicial (R = 1000): debe pasar al trailing, no repetir el breakeven.
    const step = pm.evaluateLadderStep('BTC/USDT', 62000, Date.now(), 300, 0.0001);
    expect(step.action).toBe('PARTIAL_2R');
    expect(step.currentR).toBe(2);
  });

  it('las filas antiguas sin etapa guardada siguen funcionando', async () => {
    const legacy = {
      id: 92, exchange: 'kraken', symbol: 'BTC/USDT', side: 'SHORT', status: 'OPEN',
      entryPrice: '53451', stopLoss: '53386.86', takeProfit: '50798', protectionMethod: 'ATR_DYNAMIC',
      protectionStatus: 'PROTECTED', openedAt: new Date(), lastProtectionValidation: new Date(),
      slOrderId: null, tpOrderId: null, ladderStage: null, initialStopLoss: null,
    };
    vi.spyOn(db, 'select').mockReturnValue({ from: () => ({ where: () => Promise.resolve([legacy]) }) } as any);
    const pm = PositionProtectionManager.getInstance();
    await pm.hydrateFromDb();
    const prot = pm.getProtection('BTC/USDT')!;
    expect(prot.ladderStage).toBeUndefined();
    expect(prot.inferredProfitLock).toBe(true);
  });
});

describe('Cooldown: si no se puede verificar, no se abre posición', () => {
  const cm = CooldownManager.getInstance();

  beforeEach(() => {
    vi.restoreAllMocks();
    cm.reset();
  });
  afterEach(() => {
    delete process.env.STRICT_DB_PERSISTENCE;
  });

  it('bloquea la entrada si PostgreSQL no responde y no hay registro en memoria', async () => {
    process.env.STRICT_DB_PERSISTENCE = 'true';
    vi.spyOn(db, 'select').mockImplementation(() => { throw new Error('ECONNREFUSED'); });

    const r = await cm.validateNewEntry({ exchange: 'kraken', symbol: 'BTC/USDT', signalTimestamp: Date.now() });

    expect(r.allowed).toBe(false);
    expect(r.reasonCode).toBe('COOLDOWN_UNVERIFIABLE');
  });

  it('con PostgreSQL disponible y sin cierres previos, permite la entrada', async () => {
    process.env.STRICT_DB_PERSISTENCE = 'true';
    vi.spyOn(db, 'select').mockReturnValue({ from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }) } as any);

    const r = await cm.validateNewEntry({ exchange: 'kraken', symbol: 'BTC/USDT', signalTimestamp: Date.now() });

    expect(r.allowed).toBe(true);
  });
});

import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { BlockedRequestError, checkRequest, installNetworkGuard } from '../../src/paper/network-guard.ts';
import { assertSafeEnvironment, findForbiddenEnv } from '../../src/paper/startup-guard.ts';
import { allowedUrlPrefixes } from '../../src/paper/config.ts';

const PAPER_DIR = path.resolve(__dirname, '../../src/paper');
const allowed = allowedUrlPrefixes('http://127.0.0.1:3002');

describe('PAPER aislamiento: el código no puede alcanzar brokers, base de datos ni el motor real', () => {
  const files = fs.readdirSync(PAPER_DIR).filter((f) => f.endsWith('.ts'));
  it('hay módulos PAPER', () => expect(files.length).toBeGreaterThan(5));
  for (const f of files) {
    it(`${f}: solo importa módulos de src/paper o node:*`, () => {
      const src = fs.readFileSync(path.join(PAPER_DIR, f), 'utf8');
      const specs = [...src.matchAll(/(?:import|export)[^'"]*from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1] || m[2]);
      for (const s of specs) {
        const ok = s.startsWith('node:') || (s.startsWith('./') && !s.includes('..'));
        expect(ok, `${f} importa ${s}`).toBe(true);
      }
      expect(src).not.toMatch(/sendorder|cancelorder|editorder|\/accounts|child_process|require\(/i);
    });
  }
});

describe('PAPER aislamiento: cortafuegos de red', () => {
  it('permite GET a datos públicos de Kraken y a la telemetría de lectura', () => {
    expect(() => checkRequest('https://futures.kraken.com/derivatives/api/v3/tickers/PF_XBTUSD', undefined, allowed)).not.toThrow();
    expect(() => checkRequest('https://futures.kraken.com/api/charts/v1/mark/PF_XBTUSD/1m?from=1', { method: 'GET' }, allowed)).not.toThrow();
    expect(() => checkRequest('http://127.0.0.1:3002/api/v1/telemetry/state', { headers: { Authorization: 'Bearer x' } }, allowed)).not.toThrow();
  });
  it('bloquea cualquier método distinto de GET', () => {
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      expect(() => checkRequest('https://futures.kraken.com/derivatives/api/v3/tickers/PF_XBTUSD', { method: m }, allowed)).toThrow(BlockedRequestError);
    }
  });
  it('bloquea endpoints privados y de órdenes aunque sean GET', () => {
    for (const u of [
      'https://futures.kraken.com/derivatives/api/v3/sendorder',
      'https://futures.kraken.com/derivatives/api/v3/accounts',
      'https://futures.kraken.com/derivatives/api/v3/openpositions',
      'https://api.bitget.com/api/v2/mix/order/place-order',
      'http://127.0.0.1:3002/api/v1/engine/start',
      'http://127.0.0.1:3002/api/v1/engine/close-position',
      'http://127.0.0.1:3002/api/v1/telemetry/balances',
    ]) expect(() => checkRequest(u, undefined, allowed)).toThrow(BlockedRequestError);
  });
  it('bloquea cabeceras de firma de Kraken y cuerpos', () => {
    const u = 'https://futures.kraken.com/derivatives/api/v3/tickers/PF_XBTUSD';
    expect(() => checkRequest(u, { headers: { APIKey: 'k', Authent: 'a' } }, allowed)).toThrow(/firma/);
    expect(() => checkRequest(u, { body: '{}' }, allowed)).toThrow(/cuerpo/);
  });
  describe('instalado sobre fetch', () => {
    const original = globalThis.fetch;
    afterEach(() => { globalThis.fetch = original; });
    it('una petición bloqueada nunca llega a la red', async () => {
      const spy = vi.fn().mockResolvedValue(new Response('{}'));
      globalThis.fetch = spy as any;
      installNetworkGuard(allowed);
      await expect(fetch('https://futures.kraken.com/derivatives/api/v3/sendorder', { method: 'POST', body: 'x' })).rejects.toThrow(BlockedRequestError);
      expect(spy).not.toHaveBeenCalled();
      await fetch('https://futures.kraken.com/derivatives/api/v3/tickers/PF_XBTUSD');
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });
});

describe('PAPER aislamiento: entorno sin credenciales', () => {
  it('rechaza claves de exchanges, token de admin, base de datos y modo real (sin mostrar valores)', () => {
    const env = { KRAKEN_API_KEY: 'secret-1', KRAKEN_API_SECRET: 's', BITGET_PASSPHRASE: 'p', HYPERLIQUID_PRIVATE_KEY: 'pk', ADMIN_API_TOKEN: 'a', DATABASE_URL: 'pg', KRAKEN_MODO_REAL: 'true', TELEMETRY_READ_TOKEN: 'ok' };
    const found = findForbiddenEnv(env);
    expect(found).toEqual(expect.arrayContaining(['KRAKEN_API_KEY', 'KRAKEN_API_SECRET', 'BITGET_PASSPHRASE', 'HYPERLIQUID_PRIVATE_KEY', 'ADMIN_API_TOKEN', 'DATABASE_URL', 'KRAKEN_MODO_REAL=true']));
    expect(found).not.toContain('TELEMETRY_READ_TOKEN');
    try { assertSafeEnvironment(env); } catch (e: any) { expect(e.message).not.toContain('secret-1'); }
    expect(() => assertSafeEnvironment(env)).toThrow(/Arranque bloqueado/);
  });
  it('arranca con solo el token de lectura y la URL de telemetría', () => {
    expect(() => assertSafeEnvironment({ TELEMETRY_READ_TOKEN: 't', PAPER_TELEMETRY_URL: 'http://127.0.0.1:3002', KRAKEN_MODO_REAL: 'false' })).not.toThrow();
  });
});

describe('PAPER aislamiento: contenedor', () => {
  const root = path.resolve(__dirname, '../..');
  it('la imagen PAPER solo copia src/paper y el script de informe', () => {
    const df = fs.readFileSync(path.join(root, 'Dockerfile.paper'), 'utf8');
    const copies = df.split('\n').filter((l) => l.startsWith('COPY'));
    expect(copies).toEqual(['COPY package*.json ./', 'COPY src/paper ./src/paper', 'COPY scripts/paper-report.ts ./scripts/paper-report.ts']);
  });
  it('el compose PAPER no carga el .env del bot real ni toca su contenedor', () => {
    const dc = fs.readFileSync(path.join(root, 'docker-compose.paper.yml'), 'utf8');
    expect(dc).toMatch(/env_file: \.env\.paper/);
    expect(dc).not.toMatch(/env_file: \.env\s*$/m);
    expect(dc).not.toMatch(/atlas_ai_trading|atlas_postgres/);
  });
});

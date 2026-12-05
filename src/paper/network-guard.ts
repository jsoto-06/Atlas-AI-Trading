/**
 * Cortafuegos de red del proceso PAPER.
 * - Solo GET.
 * - Solo URLs de la lista blanca (datos públicos de Kraken y la telemetría de solo lectura del bot real).
 * - Rechaza cualquier cabecera de firma de Kraken (APIKey / Authent) aunque la URL estuviera permitida.
 * Se instala sobre globalThis.fetch antes de cualquier otra cosa.
 */

export class BlockedRequestError extends Error {
  constructor(message: string) {
    super(`[PAPER NETWORK GUARD] ${message}`);
    this.name = 'BlockedRequestError';
  }
}

const SIGNING_HEADERS = ['apikey', 'authent', 'nonce'];

function headerNames(headers: any): string[] {
  if (!headers) return [];
  if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
    const names: string[] = [];
    headers.forEach((_v: string, k: string) => names.push(k.toLowerCase()));
    return names;
  }
  if (Array.isArray(headers)) return headers.map(([k]) => String(k).toLowerCase());
  return Object.keys(headers).map((k) => k.toLowerCase());
}

export function checkRequest(url: string, init: { method?: string; headers?: any; body?: any } | undefined, allowed: string[]): void {
  const method = (init?.method || 'GET').toUpperCase();
  if (method !== 'GET') throw new BlockedRequestError(`método ${method} bloqueado (${url.split('?')[0]})`);
  if (init?.body !== undefined && init?.body !== null) throw new BlockedRequestError('peticiones con cuerpo bloqueadas');
  const signing = headerNames(init?.headers).filter((h) => SIGNING_HEADERS.includes(h));
  if (signing.length) throw new BlockedRequestError(`cabeceras de firma bloqueadas: ${signing.join(', ')}`);
  if (!allowed.some((p) => url.startsWith(p))) throw new BlockedRequestError(`URL fuera de la lista blanca: ${url.split('?')[0]}`);
}

export function installNetworkGuard(allowed: string[]): void {
  const realFetch = globalThis.fetch;
  if ((realFetch as any).__paperGuard) return;
  const guarded = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    const effectiveInit = typeof input === 'object' && input && !init ? { method: input.method, headers: input.headers, body: input.body } : init;
    checkRequest(url, effectiveInit, allowed);
    return realFetch(input, init);
  }) as typeof fetch;
  (guarded as any).__paperGuard = true;
  globalThis.fetch = guarded;
}

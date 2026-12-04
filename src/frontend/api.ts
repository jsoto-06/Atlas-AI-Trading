/**
 * Cliente HTTP del panel. Añade el token Bearer guardado y distingue
 * "no autorizado" (401) de un error de red o del servidor.
 */

const TOKEN_KEY = 'atlas_admin_token';

export function getStoredToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function storeToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem('ADMIN_API_TOKEN');
  } catch {
    // Almacenamiento no disponible (modo privado): el token sólo vive en memoria.
  }
}

export interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error: string | null;
}

export async function apiRequest<T = any>(
  path: string,
  token: string,
  init: { method?: 'GET' | 'POST'; body?: unknown } = {}
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';

  try {
    const res = await fetch(path, {
      method: init.method || 'GET',
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const msg = data?.message || data?.error || `HTTP ${res.status}`;
      return { ok: false, status: res.status, data, error: msg };
    }
    return { ok: true, status: res.status, data, error: null };
  } catch (err: any) {
    return { ok: false, status: 0, data: null, error: err?.message || 'Error de red' };
  }
}

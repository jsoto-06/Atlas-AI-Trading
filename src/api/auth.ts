/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'crypto';

/**
 * Autenticación Bearer compartida por las rutas de la API.
 *
 * - ADMIN_API_TOKEN: acceso completo (control del motor, configuración y lectura).
 * - TELEMETRY_READ_TOKEN (opcional): sólo lectura de telemetría, pensado para dispositivos de
 *   visualización (p. ej. móvil) que no deben poder arrancar el motor ni cambiar la configuración.
 *
 * Fail-safe: sin ningún token configurado se rechaza todo acceso protegido.
 */

function constantTimeEquals(expected: string, provided: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function bearerToken(request: any): string | null {
  const header = request?.headers?.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const token = header.substring(7).trim();
  return token.length > 0 ? token : null;
}

function configuredToken(name: 'ADMIN_API_TOKEN' | 'TELEMETRY_READ_TOKEN'): string | null {
  const v = process.env[name];
  return v && v.trim() !== '' ? v.trim() : null;
}

function deny(reply: any): void {
  reply.status(401).send({ error: 'Unauthorized', message: 'Acceso denegado.' });
}

/** Exige ADMIN_API_TOKEN. */
export async function adminAuthHook(request: any, reply: any): Promise<void> {
  const admin = configuredToken('ADMIN_API_TOKEN');
  const provided = bearerToken(request);
  if (!admin) {
    request?.log?.warn?.('ADMIN_API_TOKEN no está configurado. Rechazando petición de forma preventiva (fail-safe).');
    return deny(reply);
  }
  if (!provided || !constantTimeEquals(admin, provided)) {
    return deny(reply);
  }
}

/** Exige ADMIN_API_TOKEN o TELEMETRY_READ_TOKEN. */
export async function readAuthHook(request: any, reply: any): Promise<void> {
  const provided = bearerToken(request);
  const accepted = [configuredToken('ADMIN_API_TOKEN'), configuredToken('TELEMETRY_READ_TOKEN')].filter(
    (t): t is string => !!t
  );
  if (accepted.length === 0) {
    request?.log?.warn?.('Ningún token de API configurado. Rechazando lectura de telemetría (fail-safe).');
    return deny(reply);
  }
  if (!provided || !accepted.some((t) => constantTimeEquals(t, provided))) {
    return deny(reply);
  }
}

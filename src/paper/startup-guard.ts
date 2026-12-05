/**
 * El proceso PAPER se niega a arrancar si encuentra cualquier credencial de exchange, token de administración,
 * acceso a la base de datos del bot real o un indicador de modo real.
 */

const FORBIDDEN_EXACT = [
  'KRAKEN_API_KEY', 'KRAKEN_API_SECRET',
  'BITGET_API_KEY', 'BITGET_API_SECRET', 'BITGET_PASSPHRASE',
  'HYPERLIQUID_PRIVATE_KEY',
  'ADMIN_API_TOKEN',
  'DATABASE_URL', 'SQL_USER', 'SQL_PASSWORD',
  'GEMINI_API_KEY',
];
const FORBIDDEN_PATTERNS = [/^KRAKEN_.*(KEY|SECRET)/, /^BITGET_/, /^HYPERLIQUID_/, /PRIVATE_KEY/, /API_SECRET/];
const REAL_MODE_FLAGS = ['KRAKEN_MODO_REAL', 'BITGET_MODO_REAL', 'HYPERLIQUID_MODO_REAL'];

export function findForbiddenEnv(env: Record<string, string | undefined>): string[] {
  const problems: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || v === '') continue;
    if (FORBIDDEN_EXACT.includes(k) || FORBIDDEN_PATTERNS.some((re) => re.test(k))) problems.push(k);
    if (REAL_MODE_FLAGS.includes(k) && String(v).toLowerCase() === 'true') problems.push(`${k}=true`);
  }
  return Array.from(new Set(problems)).sort();
}

export function assertSafeEnvironment(env: Record<string, string | undefined> = process.env): void {
  const problems = findForbiddenEnv(env);
  if (problems.length) {
    // Solo nombres de variables, nunca valores.
    throw new Error(`[PAPER STARTUP GUARD] Arranque bloqueado: variables no permitidas en el entorno PAPER: ${problems.join(', ')}`);
  }
}

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { sql } from 'drizzle-orm';
import { db } from './index.ts';

/**
 * Migraciones idempotentes que se aplican al arrancar el servidor, antes de aceptar peticiones.
 * Cada sentencia debe poder ejecutarse repetidamente sin efecto (IF NOT EXISTS).
 * init-db/01-init.sql sólo se ejecuta al crear el volumen de PostgreSQL por primera vez.
 */
const MIGRATIONS: Array<{ id: string; statement: ReturnType<typeof sql> }> = [
  {
    id: 'positions.ladder_stage',
    statement: sql`ALTER TABLE IF EXISTS positions ADD COLUMN IF NOT EXISTS ladder_stage TEXT`,
  },
  {
    id: 'positions.initial_stop_loss',
    statement: sql`ALTER TABLE IF EXISTS positions ADD COLUMN IF NOT EXISTS initial_stop_loss NUMERIC(20, 8)`,
  },
  {
    id: 'positions.highest_price_since_entry',
    statement: sql`ALTER TABLE IF EXISTS positions ADD COLUMN IF NOT EXISTS highest_price_since_entry NUMERIC(20, 8)`,
  },
  {
    id: 'positions.lowest_price_since_entry',
    statement: sql`ALTER TABLE IF EXISTS positions ADD COLUMN IF NOT EXISTS lowest_price_since_entry NUMERIC(20, 8)`,
  },
  {
    id: 'positions.max_favorable_r',
    statement: sql`ALTER TABLE IF EXISTS positions ADD COLUMN IF NOT EXISTS max_favorable_r NUMERIC(12, 6)`,
  },
];

export async function runRuntimeMigrations(): Promise<{ applied: string[]; failed: Array<{ id: string; error: string }> }> {
  const applied: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  for (const m of MIGRATIONS) {
    try {
      await db.execute(m.statement);
      applied.push(m.id);
    } catch (err: any) {
      failed.push({ id: m.id, error: err?.message || String(err) });
    }
  }
  return { applied, failed };
}

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { db } from '../db/index.ts';
import { tradeCooldowns } from '../db/schema.ts';
import { and, eq, sql } from 'drizzle-orm';

export interface CooldownRecord {
  exchange: string;
  symbol: string;
  lastPositionId: number | null;
  lastCloseReason: string | null;
  lastClosedAt: number;       // Epoch ms
  cooldownExpiresAt: number;  // Epoch ms
  durationSeconds: number;
}

export interface CooldownStatus {
  active: boolean;
  hasPreviousClosure: boolean;
  exchange: string;
  symbol: string;
  durationSeconds: number;
  lastPositionId: number | null;
  lastCloseReason: string | null;
  lastClosedAt: number | null;
  cooldownExpiresAt: number | null;
  remainingMs: number;
  remainingSeconds: number;
  /** true si no hay registro en memoria y PostgreSQL no respondió: el estado real es desconocido. */
  unverified?: boolean;
}

export interface SignalValidationResult {
  allowed: boolean;
  reasonCode: 'OK' | 'COOLDOWN_ACTIVE' | 'COOLDOWN_UNVERIFIABLE' | 'STALE_PRE_COOLDOWN_SIGNAL' | 'STALE_SIGNAL_EXPIRED';
  message: string;
  cooldownStatus: CooldownStatus;
}

/**
 * CooldownManager — Regla independiente de enfriamiento obligatorio de 15 minutos (900 segundos)
 * tras el cierre COMPLETO de cada posición.
 *
 * Reglas garantizadas:
 * - Duración fija: 900 segundos (15 minutos).
 * - Se activa únicamente cuando la posición queda completamente cerrada (no en cierres parciales).
 * - Persiste en PostgreSQL (`trade_cooldowns`) para sobrevivir a reinicios.
 * - Si no existen cierres previos registrados, no aplica espera inicial artificial.
 * - No bloquea el análisis continuo del mercado; únicamente bloquea nuevas aperturas y
 *   prohíbe reutilizar señales generadas antes o durante el periodo de espera.
 */
export class CooldownManager {
  public static readonly COOLDOWN_DURATION_SECONDS = 900; // 15 minutos
  public static readonly COOLDOWN_DURATION_MS = CooldownManager.COOLDOWN_DURATION_SECONDS * 1000;
  public static readonly DEFAULT_MAX_SIGNAL_AGE_MS = 90_000;

  private static instance: CooldownManager | null = null;
  private records: Map<string, CooldownRecord> = new Map();
  private schemaEnsured = false;

  public static getInstance(): CooldownManager {
    if (!CooldownManager.instance) {
      CooldownManager.instance = new CooldownManager();
    }
    return CooldownManager.instance;
  }

  private makeKey(exchange: string, symbol: string): string {
    return `${exchange.toLowerCase().trim()}:${symbol.toUpperCase().trim()}`;
  }

  /**
   * Garantiza de forma idempotente la existencia de la tabla `trade_cooldowns` en PostgreSQL.
   */
  public async ensureSchema(): Promise<void> {
    if (this.schemaEnsured) return;
    try {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS trade_cooldowns (
          id SERIAL PRIMARY KEY,
          exchange TEXT DEFAULT 'kraken' NOT NULL,
          symbol TEXT NOT NULL,
          last_position_id INTEGER,
          last_close_reason TEXT,
          last_closed_at TIMESTAMP NOT NULL,
          cooldown_expires_at TIMESTAMP NOT NULL,
          duration_seconds INTEGER DEFAULT 900 NOT NULL,
          updated_at TIMESTAMP DEFAULT NOW() NOT NULL
        );
      `);
      await db.execute(sql`
        CREATE UNIQUE INDEX IF NOT EXISTS trade_cooldowns_exchange_symbol_uidx
        ON trade_cooldowns (exchange, symbol);
      `);
      this.schemaEnsured = true;
    } catch (err: any) {
      console.warn(`[CooldownManager] Aviso al verificar esquema DB de cooldowns: ${err?.message || err}`);
    }
  }

  /**
   * Recupera el estado de cooldowns persistido en PostgreSQL tras un reinicio del motor.
   */
  public async hydrateFromDb(): Promise<number> {
    await this.ensureSchema();
    try {
      const rows = await db.select().from(tradeCooldowns);
      if (!Array.isArray(rows)) return 0;

      let loaded = 0;
      for (const row of rows) {
        const key = this.makeKey(row.exchange, row.symbol);
        const lastClosedAt = new Date(row.lastClosedAt).getTime();
        const cooldownExpiresAt = new Date(row.cooldownExpiresAt).getTime();

        if (!isNaN(lastClosedAt) && !isNaN(cooldownExpiresAt)) {
          this.records.set(key, {
            exchange: row.exchange.toLowerCase(),
            symbol: row.symbol.toUpperCase(),
            lastPositionId: row.lastPositionId ?? null,
            lastCloseReason: row.lastCloseReason ?? null,
            lastClosedAt,
            cooldownExpiresAt,
            durationSeconds: row.durationSeconds || CooldownManager.COOLDOWN_DURATION_SECONDS,
          });
          loaded++;
        }
      }
      console.log(`[CooldownManager] [HYDRATION] ${loaded} registros de cooldown recuperados desde PostgreSQL.`);
      return loaded;
    } catch (err: any) {
      console.warn(`[CooldownManager] Aviso al hidratar cooldowns desde DB: ${err?.message || err}`);
      return 0;
    }
  }

  /**
   * Registra el cierre COMPLETO de una posición e inicia el temporizador obligatorio de 15 minutos.
   * No debe llamarse en cierres parciales.
   */
  public async recordFullClosure(params: {
    exchange: string;
    symbol: string;
    positionId?: number | null;
    closeReason?: string | null;
    closedAt?: Date | number;
  }): Promise<CooldownRecord> {
    const exchangeNorm = params.exchange.toLowerCase().trim();
    const symbolNorm = params.symbol.toUpperCase().trim();
    const key = this.makeKey(exchangeNorm, symbolNorm);

    const closedAtMs = params.closedAt instanceof Date
      ? params.closedAt.getTime()
      : (typeof params.closedAt === 'number' ? params.closedAt : Date.now());
    const expiresAtMs = closedAtMs + CooldownManager.COOLDOWN_DURATION_MS;

    const existing = this.records.get(key);
    // Evitar sobrescribir un cierre reciente duplicado, pero permitir refinar closeReason específico (SL/TP/señal contraria)
    if (existing && Math.abs(existing.lastClosedAt - closedAtMs) < 2000) {
      const incomingReason = params.closeReason || 'NORMAL_CLOSE';
      const specificReasons = new Set(['STOP_LOSS', 'TAKE_PROFIT', 'OPPOSITE_SIGNAL_CLOSE']);
      const shouldRefineReason = specificReasons.has(incomingReason) && !specificReasons.has(existing.lastCloseReason || '');
      if (!shouldRefineReason && (existing.lastPositionId !== null || params.positionId === undefined || params.positionId === null)) {
        return existing;
      }
      if (shouldRefineReason) {
        existing.lastCloseReason = incomingReason;
        await this.ensureSchema();
        try {
          await db.execute(sql`
            UPDATE trade_cooldowns
            SET last_close_reason = ${incomingReason}, updated_at = NOW()
            WHERE exchange = ${exchangeNorm} AND symbol = ${symbolNorm};
          `);
        } catch {}
        return existing;
      }
    }

    const record: CooldownRecord = {
      exchange: exchangeNorm,
      symbol: symbolNorm,
      lastPositionId: params.positionId ?? null,
      lastCloseReason: params.closeReason ?? 'NORMAL_CLOSE',
      lastClosedAt: closedAtMs,
      cooldownExpiresAt: expiresAtMs,
      durationSeconds: CooldownManager.COOLDOWN_DURATION_SECONDS,
    };

    this.records.set(key, record);

    const closedDate = new Date(closedAtMs);
    const expiresDate = new Date(expiresAtMs);

    console.log(
      `[CooldownManager] [COOLDOWN 15M INICIADO] ${symbolNorm} (${exchangeNorm}) cerrado completamente ` +
      `[Motivo: ${record.lastCloseReason}]. Inicio: ${closedDate.toISOString()} | Fin espera: ${expiresDate.toISOString()}`
    );

    await this.ensureSchema();
    try {
      await db.execute(sql`
        INSERT INTO trade_cooldowns (
          exchange, symbol, last_position_id, last_close_reason,
          last_closed_at, cooldown_expires_at, duration_seconds, updated_at
        ) VALUES (
          ${exchangeNorm}, ${symbolNorm}, ${record.lastPositionId}, ${record.lastCloseReason},
          ${closedDate}, ${expiresDate}, ${record.durationSeconds}, NOW()
        )
        ON CONFLICT (exchange, symbol) DO UPDATE SET
          last_position_id = EXCLUDED.last_position_id,
          last_close_reason = EXCLUDED.last_close_reason,
          last_closed_at = EXCLUDED.last_closed_at,
          cooldown_expires_at = EXCLUDED.cooldown_expires_at,
          duration_seconds = EXCLUDED.duration_seconds,
          updated_at = NOW();
      `);
    } catch (err: any) {
      console.warn(`[CooldownManager] Aviso al persistir cooldown en DB: ${err?.message || err}`);
      if (process.env.STRICT_DB_PERSISTENCE === 'true') {
        throw err;
      }
    }

    return record;
  }

  /**
   * Consulta el estado del cooldown en memoria o PostgreSQL (si aún no está cargado).
   * Si no existe cierre previo registrado, devuelve active=false sin espera inicial artificial.
   */
  public async getCooldownStatusAsync(
    exchange: string,
    symbol: string,
    now: number = Date.now()
  ): Promise<CooldownStatus> {
    const key = this.makeKey(exchange, symbol);
    let unverified = false;
    if (!this.records.has(key)) {
      try {
        const rows = await db
          .select()
          .from(tradeCooldowns)
          .where(
            and(
              eq(tradeCooldowns.exchange, exchange.toLowerCase().trim()),
              eq(tradeCooldowns.symbol, symbol.toUpperCase().trim())
            )
          )
          .limit(1);

        if (rows && rows.length > 0) {
          const row = rows[0];
          const lastClosedAt = new Date(row.lastClosedAt).getTime();
          const cooldownExpiresAt = new Date(row.cooldownExpiresAt).getTime();
          if (!isNaN(lastClosedAt) && !isNaN(cooldownExpiresAt)) {
            this.records.set(key, {
              exchange: row.exchange.toLowerCase(),
              symbol: row.symbol.toUpperCase(),
              lastPositionId: row.lastPositionId ?? null,
              lastCloseReason: row.lastCloseReason ?? null,
              lastClosedAt,
              cooldownExpiresAt,
              durationSeconds: row.durationSeconds || CooldownManager.COOLDOWN_DURATION_SECONDS,
            });
          }
        }
      } catch (err: any) {
        // Tras un reinicio la memoria está vacía: sin PostgreSQL no se puede saber si hay un cooldown en curso.
        unverified = true;
        console.warn(`[CooldownManager] No se pudo verificar el cooldown de ${symbol} en PostgreSQL: ${err?.message || err}`);
      }
    }
    const status = this.getCooldownStatus(exchange, symbol, now);
    return unverified ? { ...status, unverified: true } : status;
  }

  /**
   * Consulta síncrona en memoria del estado del cooldown.
   */
  public getCooldownStatus(
    exchange: string,
    symbol: string,
    now: number = Date.now()
  ): CooldownStatus {
    const exchangeNorm = exchange.toLowerCase().trim();
    const symbolNorm = symbol.toUpperCase().trim();
    const key = this.makeKey(exchangeNorm, symbolNorm);
    const rec = this.records.get(key);

    if (!rec) {
      return {
        active: false,
        hasPreviousClosure: false,
        exchange: exchangeNorm,
        symbol: symbolNorm,
        durationSeconds: CooldownManager.COOLDOWN_DURATION_SECONDS,
        lastPositionId: null,
        lastCloseReason: null,
        lastClosedAt: null,
        cooldownExpiresAt: null,
        remainingMs: 0,
        remainingSeconds: 0,
      };
    }

    const remainingMs = Math.max(0, rec.cooldownExpiresAt - now);
    const active = remainingMs > 0;

    return {
      active,
      hasPreviousClosure: true,
      exchange: rec.exchange,
      symbol: rec.symbol,
      durationSeconds: rec.durationSeconds,
      lastPositionId: rec.lastPositionId,
      lastCloseReason: rec.lastCloseReason,
      lastClosedAt: rec.lastClosedAt,
      cooldownExpiresAt: rec.cooldownExpiresAt,
      remainingMs,
      remainingSeconds: active ? Math.ceil(remainingMs / 1000) : 0,
    };
  }

  /**
   * Valida si está permitido abrir una nueva posición considerando:
   * 1) Si el cooldown de 15 minutos sigue activo -> BLOQUEA.
   * 2) Si la señal fue generada ANTES de finalizar el cooldown -> BLOQUEA (prohibido reutilizar señal previa).
   * 3) Si la señal es antigua (> maxSignalAgeMs) -> BLOQUEA.
   */
  public async validateNewEntry(params: {
    exchange: string;
    symbol: string;
    signalTimestamp: number;
    supervisorTimestamp?: number;
    now?: number;
    maxSignalAgeMs?: number;
  }): Promise<SignalValidationResult> {
    const now = params.now ?? Date.now();
    const maxAge = params.maxSignalAgeMs ?? CooldownManager.DEFAULT_MAX_SIGNAL_AGE_MS;
    const status = await this.getCooldownStatusAsync(params.exchange, params.symbol, now);

    // Fail-closed: si el cooldown no se puede verificar, no se abre posición (salvo en tests unitarios sin DB).
    const failClosed = process.env.NODE_ENV !== 'test' || process.env.STRICT_DB_PERSISTENCE === 'true';
    if (status.unverified && failClosed) {
      return {
        allowed: false,
        reasonCode: 'COOLDOWN_UNVERIFIABLE',
        message: `No se pudo verificar en PostgreSQL si hay un cooldown activo para ${status.symbol}. Entrada bloqueada por seguridad.`,
        cooldownStatus: status,
      };
    }

    if (status.active) {
      return {
        allowed: false,
        reasonCode: 'COOLDOWN_ACTIVE',
        message:
          `Cooldown obligatorio de 15m activo para ${status.symbol} (${status.remainingSeconds}s restantes, ` +
          `finaliza ${new Date(status.cooldownExpiresAt!).toISOString()}). Análisis continúa activo sin abrir posición.`,
        cooldownStatus: status,
      };
    }

    if (status.hasPreviousClosure && status.cooldownExpiresAt !== null) {
      if (params.signalTimestamp < status.cooldownExpiresAt) {
        return {
          allowed: false,
          reasonCode: 'STALE_PRE_COOLDOWN_SIGNAL',
          message:
            `Señal generada antes de finalizar el cooldown (${new Date(params.signalTimestamp).toISOString()} < ` +
            `${new Date(status.cooldownExpiresAt).toISOString()}). Se requiere evaluación completamente nueva.`,
          cooldownStatus: status,
        };
      }

      if (params.supervisorTimestamp !== undefined && params.supervisorTimestamp < status.cooldownExpiresAt) {
        return {
          allowed: false,
          reasonCode: 'STALE_PRE_COOLDOWN_SIGNAL',
          message:
            `Decisión del Supervisor anterior al fin del cooldown (${new Date(params.supervisorTimestamp).toISOString()} < ` +
            `${new Date(status.cooldownExpiresAt).toISOString()}). Se requiere evaluación completamente nueva.`,
          cooldownStatus: status,
        };
      }
    }

    if (params.maxSignalAgeMs && params.maxSignalAgeMs > 0) {
      if (now - params.signalTimestamp > params.maxSignalAgeMs) {
        return {
          allowed: false,
          reasonCode: 'STALE_SIGNAL_EXPIRED',
          message: `Señal expirada (${Math.round((now - params.signalTimestamp) / 1000)}s de antigüedad > ${Math.round(params.maxSignalAgeMs / 1000)}s).`,
          cooldownStatus: status,
        };
      }
    } else if (status.hasPreviousClosure && maxAge > 0 && (now - params.signalTimestamp > maxAge)) {
      return {
        allowed: false,
        reasonCode: 'STALE_SIGNAL_EXPIRED',
        message: `Señal post-cooldown expirada (${Math.round((now - params.signalTimestamp) / 1000)}s de antigüedad > ${Math.round(maxAge / 1000)}s).`,
        cooldownStatus: status,
      };
    }

    return {
      allowed: true,
      reasonCode: 'OK',
      message: 'Sin cooldown activo y señal post-cooldown fresca validada.',
      cooldownStatus: status,
    };
  }

  /**
   * Limpia la memoria interna (para pruebas unitarias).
   */
  public reset(): void {
    this.records.clear();
    this.schemaEnsured = false;
  }
}

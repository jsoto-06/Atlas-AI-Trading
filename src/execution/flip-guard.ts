/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * FlipGuard — Gate anti-flip (hysteresis de salida) de la Prioridad P1.
 *
 * El sistema heredado cerraba la posición por "giro" (rotación de tendencia) en
 * cuanto el score del Supervisor invertía, en 2-6 minutos, devorando el 100% de las
 * operaciones de <15 min (-$89.00 USD netos en Fase 1). Este gate prohíbe esa rotación
 * salvo que se cumplan DOS condiciones simultáneas:
 *
 *   1. HOLD MÍNIMO: la posición llevase abierta al menos `minHoldMs` (15 min).
 *      El Stop Loss y el Take Profit van por vía separada (ProtectionManager /
 *      EngineScheduler) y NO pasan por este gate: solo se bloquea el cierre por
 *      señal contraria del OrderRouter.
 *   2. CONFIRMACIÓN DE 2 VELAS: el score del Supervisor en el LADO DE APERTURA
 *      (opuesto a la posición actual) debe haber sido >= `flipScoreThreshold`
 *      (35) durante los `flipCandlesRequired` (2) cierres de vela de 15m
 *      consecutivos más recientes. Un pico de un solo ciclo ya no basta.
 *
 * El histórico por vela se alimenta desde el EngineScheduler (cada ciclo, 60 s) vía
 * `recordScore`. Es de memoria (no persiste): tras un reinicio, los 2 cierres de vela
 * deben volver a cumplirse antes de autorizar un flip (fail-safe conservador).
 *
 * Fail-safe: si `openedAt` de la posición es desconocido (undefined), el gate BLOQUEA
 * el flip (nunca lo autoriza por ignorar el hold mínimo), preservando capital.
 */

export interface FlipGuardConfig {
  /** Edad mínima de la posición (ms) para permitir un giro. 15 min por defecto. */
  minHoldMs: number;
  /** |score| del Supervisor exigido en sentido opuesto. 35 por defecto. */
  flipScoreThreshold: number;
  /** Cierres de vela consecutivos exigidos para confirmar el giro. 2 por defecto. */
  flipCandlesRequired: number;
  /** Duración de la vela de referencia (ms). 15 min por defecto. */
  candleMs: number;
  /** Número máximo de velas conservadas en memoria por símbolo (pruning). */
  maxCandlesKept: number;
}

export const DEFAULT_FLIP_GUARD_CONFIG: FlipGuardConfig = {
  minHoldMs: 15 * 60 * 1000,
  flipScoreThreshold: 35,
  flipCandlesRequired: 2,
  candleMs: 15 * 60 * 1000,
  maxCandlesKept: 8,
};

export type FlipSide = 'BUY' | 'SELL';

export interface FlipEvaluation {
  allowed: boolean;
  /** 'OK' | 'FLIP_MIN_HOLD_NOT_MET' | 'FLIP_HOLD_UNKNOWN' | 'FLIP_CONFIRMATION_PENDING' */
  reasonCode: string;
  reason: string;
}

function normSymbol(symbol: string): string {
  return symbol.toUpperCase().trim();
}

export class FlipGuard {
  private static instance: FlipGuard | null = null;

  private readonly config: FlipGuardConfig;
  /** symbol -> (start of 15m candle -> último score del Supervisor dentro de esa vela). */
  private readonly history: Map<string, Map<number, number>> = new Map();

  constructor(config: Partial<FlipGuardConfig> = {}) {
    this.config = { ...DEFAULT_FLIP_GUARD_CONFIG, ...config };
  }

  public static getInstance(config: Partial<FlipGuardConfig> = {}): FlipGuard {
    if (!FlipGuard.instance) {
      FlipGuard.instance = new FlipGuard(config);
    }
    return FlipGuard.instance;
  }

  /**
   * Registra el score del Supervisor asociado a la vela de 15m que contiene `now`.
   * Si hay varios ciclos dentro de la misma vela, el último gana (sobrescribe).
   * Prune histórico para no crecer sin límite en memoria.
   */
  public recordScore(symbol: string, score: number, now: number): void {
    if (!Number.isFinite(score) || !Number.isFinite(now)) return;
    const key = normSymbol(symbol);
    const candleStart = Math.floor(now / this.config.candleMs) * this.config.candleMs;

    let m = this.history.get(key);
    if (!m) {
      m = new Map<number, number>();
      this.history.set(key, m);
    }
    m.set(candleStart, score);

    // Pruning: conservar solo las `maxCandlesKept` velas más recientes.
    if (m.size > this.config.maxCandlesKept) {
      const minKept = candleStart - (this.config.maxCandlesKept - 1) * this.config.candleMs;
      for (const k of [...m.keys()]) {
        if (k < minKept) m.delete(k);
      }
    }
  }

  /**
   * Indica si los `flipCandlesRequired` cierres de vela consecutivos más recientes
   * (los que acaban de COMPLETARSE, no la vela en curso) tienen score alineado con
   * `targetSide` y |score| >= umbral.
   */
  private hasConsecutiveFlipCandles(symbol: string, targetSide: FlipSide, now: number): boolean {
    const m = this.history.get(normSymbol(symbol));
    if (!m) return false;

    const currentStart = Math.floor(now / this.config.candleMs) * this.config.candleMs;
    // Últimos `flipCandlesRequired` cierres de vela COMPLETOS (la vela en curso no cuenta).
    const needed = this.config.flipCandlesRequired;
    for (let i = 1; i <= needed; i++) {
      const candleStart = currentStart - i * this.config.candleMs;
      const s = m.get(candleStart);
      if (s === undefined) return false;
      if (targetSide === 'SELL') {
        if (!(s <= -this.config.flipScoreThreshold)) return false;
      } else {
        if (!(s >= this.config.flipScoreThreshold)) return false;
      }
    }
    return true;
  }

  /**
   * Decide si está autorizada la rotación (giro) de una posición activa de `activeSide`
   * a `targetSide` (= opuesto) en el instante `now`.
   *
   * @param symbol         Símbolo lógico (p.ej. 'BTC/USDT').
   * @param targetSide     Lado al que se flipeará (opuesto a la posición actual).
   * @param positionOpenedAtMs Edad de la posición (ms epoch). `undefined` => hold desconocido.
   * @param now            Instante de evaluación (ms epoch).
   */
  public evaluateFlip(
    symbol: string,
    targetSide: FlipSide,
    positionOpenedAtMs: number | undefined,
    now: number
  ): FlipEvaluation {
    // `targetSide` ES el lado al que se flipeará, i.e. el opuesto a la posición actual.
    // 1) HOLD MÍNIMO (fail-safe: desconocido => bloqueo)
    if (positionOpenedAtMs === undefined || !Number.isFinite(positionOpenedAtMs)) {
      return {
        allowed: false,
        reasonCode: 'FLIP_HOLD_UNKNOWN',
        reason:
          'Edad de la posición desconocida. El gate anti-flip no autoriza el giro sin confirmar el hold mínimo (fail-safe).',
      };
    }
    const heldMs = now - positionOpenedAtMs;
    if (heldMs < this.config.minHoldMs) {
      const heldMin = Math.floor(heldMs / 60000);
      const needMin = Math.round(this.config.minHoldMs / 60000);
      return {
        allowed: false,
        reasonCode: 'FLIP_MIN_HOLD_NOT_MET',
        reason: `Posición lleva ${heldMin} min; se requieren ${needMin} min antes de permitir un giro (hold mínimo).`,
      };
    }

    // 2) CONFIRMACIÓN DE 2 VELAS CONSECUTIVAS EN SENTIDO OPUESTO (>= umbral)
    if (!this.hasConsecutiveFlipCandles(symbol, targetSide, now)) {
      return {
        allowed: false,
        reasonCode: 'FLIP_CONFIRMATION_PENDING',
        reason:
          `Score del Supervisor no sostenido ${this.config.flipCandlesRequired} velas de 15m consecutivas en sentido ${targetSide} ` +
          `(|score| >= ${this.config.flipScoreThreshold}). Giro bloqueado hasta confirmar la confluencia.`,
      };
    }

    return {
      allowed: true,
      reasonCode: 'OK',
      reason:
        `Giro autorizado: hold de ${Math.floor(heldMs / 60000)} min y score ${targetSide} sostenido ` +
        `${this.config.flipCandlesRequired} velas consecutivas (|score| >= ${this.config.flipScoreThreshold}).`,
    };
  }

  /** Limpia el estado en memoria (para tests). */
  public reset(): void {
    this.history.clear();
  }

  /** Expone el histórico (solo para tests/telemetría). */
  public getHistory(symbol: string): Map<number, number> | undefined {
    return this.history.get(normSymbol(symbol));
  }
}

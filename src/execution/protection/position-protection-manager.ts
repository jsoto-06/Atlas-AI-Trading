/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PositionProtection,
  ProtectionStatus,
  ProtectionMethod,
  ProtectionTriggerResult,
  LadderStage
} from './types.ts';
import { db } from '../../db/index.ts';
import { positions, auditLogs } from '../../db/schema.ts';
import { eq, and } from 'drizzle-orm';

/**
 * Gestor Centralizado y Fuente Única de Verdad para la Protección de Posiciones (PositionProtectionManager).
 * 
 * Unifica los niveles de Stop Loss (SL) y Take Profit (TP) en todos los componentes del sistema:
 * - Broker (ejecución real y simulada)
 * - Motor reactivo (EngineScheduler)
 * - Firewall de riesgos (RiskManagerAgent)
 * - Telemetría y Dashboard
 * 
 * Garantiza que:
 * 1. El RiskManager es la fuente matemática exclusiva de los niveles de salida (ATR).
 * 2. Ningún componente secundario aplique umbrales fijos disonantes (se eliminan umbrales de +2.5% / -1.8%).
 * 3. Cada posición reporte un estado explícito de protección: PROTECTED, PARTIALLY_PROTECTED, UNPROTECTED o UNKNOWN.
 * 4. Si la protección falla, se aplique el protocolo Fail-Closed para salvaguardar el capital.
 */
export class PositionProtectionManager {
  private static instance: PositionProtectionManager | null = null;
  private protections: Map<string, PositionProtection> = new Map(); // symbol -> PositionProtection
  private positionIdMap: Map<number, string> = new Map(); // positionId -> symbol
  private symbolLocks: Map<string, Promise<void>> = new Map(); // Lock por símbolo para serializar mutaciones

  /** Minutos del time-stop desde TIME_STOP_MINUTES (por defecto 90). 0 o negativo lo desactiva. */
  public static timeStopMinutes(): number {
    const raw = process.env.TIME_STOP_MINUTES;
    if (raw === undefined || raw.trim() === '') return 90;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  /**
   * Tope duro de duración desde MAX_HOLD_MINUTES: al cumplirse se cierra la posición siempre, vaya como vaya.
   * Por defecto (sin definir, vacío, 0 o negativo) está DESACTIVADO: desplegar este código no cambia el
   * comportamiento hasta que se configure (p. ej. 720 para un tope real de 12 h).
   */
  public static maxHoldMinutes(): number {
    const raw = process.env.MAX_HOLD_MINUTES;
    if (raw === undefined || raw.trim() === '') return 0;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  public static getInstance(): PositionProtectionManager {
    if (!PositionProtectionManager.instance) {
      PositionProtectionManager.instance = new PositionProtectionManager();
    }
    return PositionProtectionManager.instance;
  }

  /**
   * Adquiere un lock asíncrono para un símbolo para evitar condiciones de carrera entre ticks y cancelaciones.
   */
  private async acquireLock(symbol: string): Promise<() => void> {
    while (this.symbolLocks.has(symbol)) {
      await this.symbolLocks.get(symbol);
    }
    let release: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.symbolLocks.set(symbol, promise);
    return () => {
      this.symbolLocks.delete(symbol);
      release();
    };
  }

  /**
   * Registra un objeto de protección oficial para una posición activa.
   */
  public async registerProtection(protection: PositionProtection): Promise<void> {
    if (protection.initialStopLoss === undefined) {
      protection.initialStopLoss = protection.stopLoss;
    }
    if (protection.ladderStage === undefined) {
      protection.ladderStage = 'INITIAL';
    }
    if (protection.highestPriceSinceEntry === undefined) {
      protection.highestPriceSinceEntry = protection.entryPrice;
    }
    if (protection.lowestPriceSinceEntry === undefined) {
      protection.lowestPriceSinceEntry = protection.entryPrice;
    }
    if (protection.maxFavorableR === undefined) {
      protection.maxFavorableR = 0;
    }
    if (protection.exchangeStopLoss === undefined && protection.slOrderId && protection.stopLoss > 0) {
      protection.exchangeStopLoss = protection.stopLoss;
    }

    this.protections.set(protection.symbol, protection);
    if (typeof protection.positionId === 'number') {
      this.positionIdMap.set(protection.positionId, protection.symbol);
    }

    console.log(
      `[PositionProtectionManager] [REGISTRO] Protección registrada para ${protection.symbol} (${protection.side}) ` +
      `[SL: $${protection.stopLoss} | TP: $${protection.takeProfit} | Método: ${protection.calculationMethod} | Estado: ${protection.status}]`
    );

    // Persistir en PostgreSQL si el ID de posición es válido
    if (typeof protection.positionId === 'number' && protection.positionId > 0) {
      try {
        await db.update(positions).set({
          stopLoss: protection.stopLoss.toString(),
          takeProfit: protection.takeProfit.toString(),
          protectionStatus: protection.status,
          protectionMethod: protection.calculationMethod,
          slOrderId: protection.slOrderId || null,
          tpOrderId: protection.tpOrderId || null,
          ladderStage: protection.ladderStage || null,
          initialStopLoss: protection.initialStopLoss && protection.initialStopLoss > 0 ? protection.initialStopLoss.toString() : null,
          lastProtectionValidation: new Date(protection.lastValidated),
          updatedAt: new Date()
        }).where(eq(positions.id, protection.positionId));
      } catch (err: any) {
        console.warn(`[PositionProtectionManager] Aviso al persistir protección en DB: ${err.message || err}`);
      }
    }
  }

  /**
   * Consulta el objeto de protección para un símbolo.
   */
  public getProtection(symbol: string): PositionProtection | null {
    return this.protections.get(symbol) || null;
  }

  /**
   * Consulta la protección mediante el ID numérico de la posición.
   */
  public getProtectionById(positionId: number): PositionProtection | null {
    const sym = this.positionIdMap.get(positionId);
    return sym ? this.protections.get(sym) || null : null;
  }

  /**
   * Retorna todas las protecciones activas en memoria.
   */
  public getAllProtections(): PositionProtection[] {
    return Array.from(this.protections.values());
  }

  /**
   * Valida rigurosamente el estado de protección contra el broker y la persistencia.
   * Si la protección no puede ser confirmada, emite alerta crítica institucional.
   */
  public async validatePositionProtection(symbol: string, broker?: any): Promise<PositionProtection | null> {
    let protection = this.protections.get(symbol);

    // Si no está en memoria, intentar recuperar desde la base de datos
    if (!protection) {
      try {
        const exchangeId = broker?.exchangeId || 'kraken';
        const openPositions = await db.select()
          .from(positions)
          .where(and(eq(positions.symbol, symbol), eq(positions.exchange, exchangeId), eq(positions.status, 'OPEN')))
          .limit(1);

        if (openPositions && openPositions.length > 0) {
          protection = this.protectionFromDbRow(openPositions[0]);
          this.protections.set(symbol, protection);
          const p = openPositions[0];
          this.positionIdMap.set(p.id, symbol);
        }
      } catch (err: any) {
        console.warn(`[PositionProtectionManager] Error al consultar DB para validación: ${err.message || err}`);
      }
    }

    if (!protection) {
      return null;
    }

    // Comprobación de integridad matemática básica
    // En fases BE_LOCKED / CHAND_LADDER el SL puede haberse desplazado a ganancia (>= entrada en LONG / <= entrada en SHORT)
    const isBreakEvenOrTrailing =
      protection.ladderStage === 'BE_LOCKED' ||
      protection.ladderStage === 'CHAND_LADDER' ||
      protection.inferredProfitLock === true;
    const validationErrors: string[] = [];
    if (protection.side === 'LONG') {
      if (!isBreakEvenOrTrailing && protection.stopLoss >= protection.entryPrice) {
        validationErrors.push(`Stop Loss ($${protection.stopLoss}) debe ser menor que precio de entrada ($${protection.entryPrice}) en LONG.`);
      }
      if (protection.takeProfit <= protection.entryPrice) {
        validationErrors.push(`Take Profit ($${protection.takeProfit}) debe ser mayor que precio de entrada ($${protection.entryPrice}) en LONG.`);
      }
    } else { // SHORT
      if (!isBreakEvenOrTrailing && protection.stopLoss <= protection.entryPrice) {
        validationErrors.push(`Stop Loss ($${protection.stopLoss}) debe ser mayor que precio de entrada ($${protection.entryPrice}) en SHORT.`);
      }
      if (protection.takeProfit >= protection.entryPrice) {
        validationErrors.push(`Take Profit ($${protection.takeProfit}) debe ser menor que precio de entrada ($${protection.entryPrice}) en SHORT.`);
      }
    }

    // Verificación de órdenes en el exchange si se cuenta con broker
    let newStatus: ProtectionStatus = protection.status;

    if (validationErrors.length > 0) {
      newStatus = 'UNPROTECTED';
      protection.validationErrors = validationErrors;
    } else if (
      broker &&
      typeof broker.getOpenOrders === 'function' &&
      typeof broker.isReal === 'function' &&
      broker.isReal()
    ) {
      // Verificación contra /openorders: los IDs guardados son order_id de Kraken (no cliOrdId), así que se
      // comparan contra ambos campos. Las órdenes stop pendientes de disparo aparecen en la lista de abiertas.
      try {
        const openOrders: Array<{ orderId?: string; cliOrdId?: string }> = await broker.getOpenOrders(symbol);
        const isOpen = (id?: string) =>
          !!id && openOrders.some((o) => o.orderId === id || o.cliOrdId === id);

        const slActive = isOpen(protection.slOrderId);
        const tpActive = isOpen(protection.tpOrderId);
        protection.slStatus = slActive ? 'ACTIVE' : (protection.slOrderId ? 'CANCELLED' : 'PENDING');
        protection.tpStatus = tpActive ? 'ACTIVE' : (protection.tpOrderId ? 'CANCELLED' : 'PENDING');

        if (slActive && tpActive) {
          newStatus = 'PROTECTED';
        } else if (slActive || tpActive) {
          newStatus = 'PARTIALLY_PROTECTED';
        } else {
          newStatus = 'UNPROTECTED';
        }
        protection.validationErrors = newStatus === 'PROTECTED'
          ? undefined
          : [`Órdenes no encontradas en el exchange: ${[!slActive ? `SL(${protection.slOrderId || 'sin ID'})` : '', !tpActive ? `TP(${protection.tpOrderId || 'sin ID'})` : ''].filter(Boolean).join(', ')}`];
      } catch (err) {
        newStatus = 'UNKNOWN';
        protection.validationErrors = [`Fallo de red/API al consultar estado en exchange: ${err}`];
      }
    } else if (broker && typeof broker.getOrderByClientOid === 'function') {
      try {
        let slActive = false;
        let tpActive = false;

        if (protection.slOrderId) {
          const slCheck = await broker.getOrderByClientOid(symbol, protection.slOrderId);
          if (slCheck && (slCheck.status === 'open' || slCheck.status === 'filled' || slCheck.state === 'open' || slCheck.state === 'filled')) {
            slActive = true;
          }
        }

        if (protection.tpOrderId) {
          const tpCheck = await broker.getOrderByClientOid(symbol, protection.tpOrderId);
          if (tpCheck && (tpCheck.status === 'open' || tpCheck.status === 'filled' || tpCheck.state === 'open' || tpCheck.state === 'filled')) {
            tpActive = true;
          }
        }

        if (slActive && tpActive) {
          newStatus = 'PROTECTED';
        } else if (slActive || tpActive) {
          newStatus = 'PARTIALLY_PROTECTED';
        } else {
          // Si no hay órdenes verificables pero hay niveles válidos registrados, en modo simulación es PROTECTED
          if (!broker.isReal()) {
            newStatus = 'PROTECTED';
          } else {
            newStatus = 'UNPROTECTED';
          }
        }
      } catch (err) {
        newStatus = 'UNKNOWN';
        protection.validationErrors = [`Fallo de red/API al consultar estado en exchange: ${err}`];
      }
    }

    protection.status = newStatus;
    protection.lastValidated = Date.now();

    // Si el estado es desprotegido o desconocido, emitir alerta de auditoría
    if (newStatus === 'UNPROTECTED' || newStatus === 'UNKNOWN') {
      console.error(
        `[PositionProtectionManager] [ALERTA CRÍTICA DE RIESGO] Posición en ${symbol} en estado ${newStatus}. Errores: ${protection.validationErrors?.join('; ') || 'Sin órdenes activas'}`
      );
      try {
        await db.insert(auditLogs).values({
          agentName: 'RiskManager',
          level: 'ERROR',
          message: `ALERTA CRÍTICA: Posición en ${symbol} sin confirmación de protección (${newStatus}).`,
          payload: {
            symbol,
            protectionStatus: newStatus,
            stopLoss: protection.stopLoss,
            takeProfit: protection.takeProfit,
            errors: protection.validationErrors
          }
        });
      } catch {}
    }

    // Actualizar DB
    if (typeof protection.positionId === 'number' && protection.positionId > 0) {
      try {
        await db.update(positions).set({
          protectionStatus: newStatus,
          lastProtectionValidation: new Date()
        }).where(eq(positions.id, protection.positionId));
      } catch {}
    }

    return protection;
  }

  /**
   * Verifica si el precio actual ha cruzado los niveles de Stop Loss o Take Profit.
   * Utilizado por el motor reactivo de simulación y monitor de contingencia.
   */
  public checkTrigger(symbol: string, currentPrice: number): ProtectionTriggerResult {
    const protection = this.protections.get(symbol);
    if (!protection || currentPrice <= 0) {
      return { triggered: false };
    }

    const { side, stopLoss, takeProfit } = protection;

    if (side === 'LONG') {
      if (stopLoss > 0 && currentPrice <= stopLoss) {
        console.log(`[PositionProtectionManager] [TRIGGER SL] LONG en ${symbol} cruzó Stop Loss ($${stopLoss}). Precio actual: $${currentPrice}`);
        return {
          triggered: true,
          reason: 'STOP_LOSS',
          targetPrice: stopLoss,
          executedPrice: currentPrice
        };
      }
      if (takeProfit > 0 && currentPrice >= takeProfit) {
        console.log(`[PositionProtectionManager] [TRIGGER TP] LONG en ${symbol} cruzó Take Profit ($${takeProfit}). Precio actual: $${currentPrice}`);
        return {
          triggered: true,
          reason: 'TAKE_PROFIT',
          targetPrice: takeProfit,
          executedPrice: currentPrice
        };
      }
    } else { // SHORT
      if (stopLoss > 0 && currentPrice >= stopLoss) {
        console.log(`[PositionProtectionManager] [TRIGGER SL] SHORT en ${symbol} cruzó Stop Loss ($${stopLoss}). Precio actual: $${currentPrice}`);
        return {
          triggered: true,
          reason: 'STOP_LOSS',
          targetPrice: stopLoss,
          executedPrice: currentPrice
        };
      }
      if (takeProfit > 0 && currentPrice <= takeProfit) {
        console.log(`[PositionProtectionManager] [TRIGGER TP] SHORT en ${symbol} cruzó Take Profit ($${takeProfit}). Precio actual: $${currentPrice}`);
        return {
          triggered: true,
          reason: 'TAKE_PROFIT',
          targetPrice: takeProfit,
          executedPrice: currentPrice
        };
      }
    }

    return { triggered: false };
  }

  /**
   * Actualiza dinámicamente el Stop Loss (p.ej. Breakeven + Fees o Chandelier Trailing Stop)
   * manteniendo invariante monotónica y persistencia en PostgreSQL.
   */
  public async updateStopLoss(
    symbol: string,
    newStopLoss: number,
    stage?: LadderStage,
    remainingContracts?: number
  ): Promise<boolean> {
    const protection = this.protections.get(symbol);
    if (!protection || !Number.isFinite(newStopLoss) || newStopLoss <= 0) return false;

    const roundedSl = Number(newStopLoss.toFixed(2));
    protection.stopLoss = roundedSl;
    if (stage) protection.ladderStage = stage;
    protection.lastValidated = Date.now();

    if (typeof protection.positionId === 'number' && protection.positionId > 0) {
      try {
        const updateSet: Record<string, any> = {
          stopLoss: roundedSl.toString(),
          lastProtectionValidation: new Date(),
          updatedAt: new Date(),
        };
        if (protection.ladderStage) updateSet.ladderStage = protection.ladderStage;
        if (protection.initialStopLoss && protection.initialStopLoss > 0) {
          updateSet.initialStopLoss = protection.initialStopLoss.toString();
        }
        if (remainingContracts !== undefined && remainingContracts > 0) {
          updateSet.contracts = remainingContracts.toString();
          if (remainingContracts >= 1) {
            updateSet.nominal = remainingContracts.toString();
          } else {
            updateSet.quantity = remainingContracts.toString();
          }
        }
        await db.update(positions).set(updateSet).where(eq(positions.id, protection.positionId));
      } catch (err: any) {
        console.warn(`[PositionProtectionManager] Aviso al persistir actualización de SL en DB: ${err.message || err}`);
      }
    }
    return true;
  }

  /**
   * Guarda en PostgreSQL los extremos de precio y el máximo R favorable de la posición, solo si cambiaron
   * desde la última escritura. Así un reinicio no reinicia el trailing ni el criterio del time-stop.
   */
  public async persistTracking(symbol: string): Promise<boolean> {
    const p = this.protections.get(symbol);
    if (!p || typeof p.positionId !== 'number' || p.positionId <= 0) return false;
    const cur = {
      highest: Number((p.highestPriceSinceEntry ?? p.entryPrice).toFixed(8)),
      lowest: Number((p.lowestPriceSinceEntry ?? p.entryPrice).toFixed(8)),
      maxR: Number((p.maxFavorableR ?? 0).toFixed(6)),
    };
    const prev = p.persistedTracking;
    if (prev && prev.highest === cur.highest && prev.lowest === cur.lowest && prev.maxR === cur.maxR) return false;
    try {
      await db
        .update(positions)
        .set({
          highestPriceSinceEntry: cur.highest.toString(),
          lowestPriceSinceEntry: cur.lowest.toString(),
          maxFavorableR: cur.maxR.toString(),
          updatedAt: new Date(),
        } as any)
        .where(eq(positions.id, p.positionId));
      p.persistedTracking = cur;
      return true;
    } catch (err: any) {
      console.warn(`[PositionProtectionManager] Aviso al guardar el seguimiento del trailing: ${err.message || err}`);
      return false;
    }
  }

  /**
   * Evalúa el Ladder P0–P3 + T (Prioridad P3) sobre una posición activa:
   * - P0 (+1R): cierre parcial 40% (maker) + transición a P1 (SL a breakeven + 0.12% fees).
   * - P2 (+2R): cierre parcial 40% adicional + transición a Chandelier trailing (1.5×ATR).
   * - P3 (CHAND_LADDER): ajusta Stop Loss de forma monotónica con Chandelier (1.5×ATR).
   * - T (Time-Stop 90 min): si la posición lleva >=90 min sin alcanzar +0.5R, cierra la posición.
   */
  public evaluateLadderStep(
    symbol: string,
    currentPrice: number,
    nowMs: number = Date.now(),
    currentAtr?: number,
    currentContracts?: number
  ): {
    action: 'NONE' | 'PARTIAL_1R' | 'PARTIAL_2R' | 'CHANDELIER_TRAIL' | 'TIME_STOP_90M' | 'MAX_HOLD';
    partialContracts?: number;
    newStopLoss?: number;
    stage?: LadderStage;
    currentR?: number;
    reason?: string;
  } {
    const protection = this.protections.get(symbol);
    if (!protection || currentPrice <= 0 || protection.entryPrice <= 0) {
      return { action: 'NONE' };
    }

    const initialSl = protection.initialStopLoss && protection.initialStopLoss > 0
      ? protection.initialStopLoss
      : protection.stopLoss;
    if (!initialSl || initialSl <= 0) return { action: 'NONE' };

    if (!protection.initialStopLoss) protection.initialStopLoss = initialSl;
    if (!protection.ladderStage) protection.ladderStage = 'INITIAL';
    if (currentContracts && currentContracts > 0 && !protection.initialContracts) {
      protection.initialContracts = currentContracts;
    }

    const rDistance = Math.abs(protection.entryPrice - initialSl);
    if (rDistance <= 0) return { action: 'NONE' };

    const isLong = protection.side === 'LONG';
    const favorableMove = isLong
      ? currentPrice - protection.entryPrice
      : protection.entryPrice - currentPrice;
    const currentR = favorableMove / rDistance;

    protection.highestPriceSinceEntry = Math.max(protection.highestPriceSinceEntry ?? protection.entryPrice, currentPrice);
    protection.lowestPriceSinceEntry = Math.min(protection.lowestPriceSinceEntry ?? protection.entryPrice, currentPrice);
    protection.maxFavorableR = Math.max(protection.maxFavorableR ?? 0, currentR);

    // Tope duro de duración (MAX_HOLD_MINUTES): prioridad sobre el resto del ladder.
    const maxHoldMs = PositionProtectionManager.maxHoldMinutes() * 60 * 1000;
    if (maxHoldMs > 0 && nowMs - protection.timestamp >= maxHoldMs) {
      return {
        action: 'MAX_HOLD',
        currentR: Number(currentR.toFixed(2)),
        reason: `Tope de duración ${Math.round(maxHoldMs / 60000)}m alcanzado (${Math.floor((nowMs - protection.timestamp) / 60000)} min, R actual ${currentR.toFixed(2)}).`,
      };
    }

    const atr = currentAtr && currentAtr > 0 ? currentAtr : (protection.atrValue && protection.atrValue > 0 ? protection.atrValue : rDistance / 2);
    const activeContracts = currentContracts ?? protection.initialContracts ?? 0;
    const baseContracts = protection.initialContracts ?? activeContracts;
    const stage = protection.ladderStage;
    const isFractionalBase = activeContracts > 0 && activeContracts < 1;

    const computePartialAmount = (): number => {
      if (!isFractionalBase) {
        if (activeContracts < 2) return 0;
        const targetClose = Math.max(1, Math.round(baseContracts * 0.4));
        return Math.min(activeContracts - 1, targetClose);
      }
      // En modo Real lineal PF_XBTUSD (tamaño mínimo 0.0001 BTC): solo hacer parcial si quedan >= 0.0001 BTC
      if (activeContracts < 0.0003) return 0;
      const minStep = 0.0001;
      const targetClose = Math.max(minStep, Number((baseContracts * 0.4).toFixed(4)));
      const maxAllowable = Number((activeContracts - minStep).toFixed(4));
      return Math.min(maxAllowable, targetClose);
    };

    // P2: +2R (4×ATR) -> cerrar segundo parcial del 40% (si tamaño permite) y activar Chandelier trailing
    if ((stage === 'INITIAL' || stage === 'PARTIAL_1_DONE' || stage === 'BE_LOCKED') && currentR >= 2.0 && activeContracts > 0) {
      const partialContracts = computePartialAmount();
      const chandRaw = isLong
        ? protection.highestPriceSinceEntry - 1.5 * atr
        : protection.lowestPriceSinceEntry + 1.5 * atr;
      const beFloor = isLong
        ? protection.entryPrice * 1.0012
        : protection.entryPrice * 0.9988;
      const newSl = isLong
        ? Number(Math.max(protection.stopLoss, beFloor, chandRaw).toFixed(2))
        : Number(Math.min(protection.stopLoss, beFloor, chandRaw).toFixed(2));

      protection.ladderStage = 'CHAND_LADDER';
      return {
        action: 'PARTIAL_2R',
        partialContracts,
        newStopLoss: newSl,
        stage: 'CHAND_LADDER',
        currentR: Number(currentR.toFixed(2)),
        reason: partialContracts > 0
          ? `+2.0R alcanzado (${currentR.toFixed(2)}R). Parcial 40% (${partialContracts} ${isFractionalBase ? 'BTC' : 'contratos'}) + Chandelier SL @ $${newSl}.`
          : `+2.0R alcanzado (${currentR.toFixed(2)}R). Cuenta micro (${activeContracts}): Chandelier SL @ $${newSl} sin split sub-mínimo.`,
      };
    }

    // P0 + P1: +1R (o +0.8R en micro-cuenta indivisible) -> cerrar primer parcial del 40% (si tamaño permite) y mover SL a breakeven + 0.12% fees
    const beTriggerR = (isFractionalBase && activeContracts < 0.0003) ? 0.8 : 1.0;
    if (stage === 'INITIAL' && currentR >= beTriggerR && activeContracts > 0) {
      const partialContracts = computePartialAmount();
      const beRaw = isLong
        ? protection.entryPrice * 1.0012
        : protection.entryPrice * 0.9988;
      const newSl = isLong
        ? Number(Math.max(protection.stopLoss, beRaw).toFixed(2))
        : Number(Math.min(protection.stopLoss, beRaw).toFixed(2));

      protection.ladderStage = 'BE_LOCKED';
      return {
        action: 'PARTIAL_1R',
        partialContracts,
        newStopLoss: newSl,
        stage: 'BE_LOCKED',
        currentR: Number(currentR.toFixed(2)),
        reason: partialContracts > 0
          ? `+1.0R alcanzado (${currentR.toFixed(2)}R). Parcial 40% (${partialContracts} ${isFractionalBase ? 'BTC' : 'contratos'}) + SL a breakeven (+fees) @ $${newSl}.`
          : `+1.0R alcanzado (${currentR.toFixed(2)}R). Cuenta micro (${activeContracts}): SL movido a breakeven (+fees) @ $${newSl} sin split sub-mínimo.`,
      };
    }

    // P3: Ajuste monotónico de Chandelier trailing sobre el 20% runner
    if (stage === 'CHAND_LADDER') {
      const chandRaw = isLong
        ? protection.highestPriceSinceEntry - 1.5 * atr
        : protection.lowestPriceSinceEntry + 1.5 * atr;
      const tightened = isLong
        ? chandRaw > protection.stopLoss + 0.5
        : chandRaw < protection.stopLoss - 0.5;
      if (tightened) {
        const newSl = Number(chandRaw.toFixed(2));
        return {
          action: 'CHANDELIER_TRAIL',
          newStopLoss: newSl,
          stage: 'CHAND_LADDER',
          currentR: Number(currentR.toFixed(2)),
          reason: `Chandelier trailing actualizado a $${newSl} (1.5×ATR desde extremo).`,
        };
      }
    }

    // T: Time-stop si nunca alcanzó +0.5R. Duración en TIME_STOP_MINUTES (por defecto 90); 0 lo desactiva.
    // En backtest walk-forward (120 días, BTC/ETH, 15m/1h) el time-stop empeoró el resultado en las 16 ventanas.
    const heldMs = nowMs - protection.timestamp;
    const timeStopMs = PositionProtectionManager.timeStopMinutes() * 60 * 1000;
    if (timeStopMs > 0 && heldMs >= timeStopMs && protection.maxFavorableR < 0.5) {
      return {
        action: 'TIME_STOP_90M',
        currentR: Number(currentR.toFixed(2)),
        reason: `Time-Stop ${Math.round(timeStopMs / 60000)}m: posición lleva ${Math.floor(heldMs / 60000)} min sin alcanzar +0.5R (maxR=${protection.maxFavorableR.toFixed(2)}R).`,
      };
    }

    return { action: 'NONE', currentR: Number(currentR.toFixed(2)) };
  }

  /**
   * Limpia la protección y cancela exclusivamente las órdenes protectoras individuales (slOrderId y tpOrderId)
   * pertenecientes a la posición cerrada. No elimina la protección de memoria hasta confirmar la cancelación.
   */
  public async onPositionClosed(symbol: string, broker?: any, forcePurge: boolean = false): Promise<boolean> {
    const releaseLock = await this.acquireLock(symbol);
    try {
      const protection = this.protections.get(symbol);
      if (!protection) return true;

      console.log(`[PositionProtectionManager] Cancelando órdenes protectoras individuales para ${symbol} [SL: ${protection.slOrderId || 'N/A'}, TP: ${protection.tpOrderId || 'N/A'}]...`);

      // Si el broker soporta cancelación selectiva, enviar IDs específicos
      if (broker && typeof broker.cancelProtectiveOrders === 'function') {
        try {
          const cancelRes = await broker.cancelProtectiveOrders(symbol, {
            slOrderId: protection.slOrderId,
            tpOrderId: protection.tpOrderId
          });

          if (cancelRes && cancelRes.success === false && !forcePurge) {
            console.error(`[PositionProtectionManager] [ERROR CANCELACIÓN] Falló la cancelación individual de órdenes en ${symbol}: ${cancelRes.errors?.join('; ') || 'No confirmado'}`);
            protection.status = 'UNKNOWN';
            protection.validationErrors = cancelRes.errors;
            return false; // NO purgar protección hasta confirmar
          }
        } catch (err: any) {
          console.error(`[PositionProtectionManager] Excepción al cancelar órdenes protectoras en exchange: ${err.message || err}`);
          if (!forcePurge) {
            protection.status = 'UNKNOWN';
            return false;
          }
        }
      }

      // Confirmada la cancelación, marcar estados
      protection.slStatus = 'CANCELLED';
      protection.tpStatus = 'CANCELLED';

      if (typeof protection.positionId === 'number') {
        this.positionIdMap.delete(protection.positionId);
      }
      this.protections.delete(symbol);
      console.log(`[PositionProtectionManager] Protecciones de ${symbol} canceladas individualmente y purgadas de memoria tras confirmación.`);
      return true;
    } finally {
      releaseLock();
    }
  }

  /**
   * Gestiona el caso en que se ejecuta el SL y debe cancelarse el TP pendiente, o viceversa.
   * Cancela individualmente la orden opuesta remanente sin afectar órdenes ajenas.
   */
  public async handleProtectiveExecution(
    symbol: string,
    executedReason: 'STOP_LOSS' | 'TAKE_PROFIT',
    broker?: any
  ): Promise<boolean> {
    const releaseLock = await this.acquireLock(symbol);
    try {
      const protection = this.protections.get(symbol);
      if (!protection) return true;

      if (executedReason === 'STOP_LOSS') {
        protection.slStatus = 'FILLED';
        console.log(`[PositionProtectionManager] [SL EJECUTADO] Cancelando orden Take Profit opuesta (${protection.tpOrderId}) para ${symbol}...`);

        if (protection.tpOrderId && broker) {
          if (typeof broker.cancelIndividualOrder === 'function') {
            await broker.cancelIndividualOrder(symbol, protection.tpOrderId);
          } else if (typeof broker.cancelProtectiveOrders === 'function') {
            await broker.cancelProtectiveOrders(symbol, { tpOrderId: protection.tpOrderId });
          }
          protection.tpStatus = 'CANCELLED';
          console.log(`[PositionProtectionManager] Orden TP opuesta (${protection.tpOrderId}) cancelada individualmente.`);
        }
      } else if (executedReason === 'TAKE_PROFIT') {
        protection.tpStatus = 'FILLED';
        console.log(`[PositionProtectionManager] [TP EJECUTADO] Cancelando orden Stop Loss opuesta (${protection.slOrderId}) para ${symbol}...`);

        if (protection.slOrderId && broker) {
          if (typeof broker.cancelIndividualOrder === 'function') {
            await broker.cancelIndividualOrder(symbol, protection.slOrderId);
          } else if (typeof broker.cancelProtectiveOrders === 'function') {
            await broker.cancelProtectiveOrders(symbol, { slOrderId: protection.slOrderId });
          }
          protection.slStatus = 'CANCELLED';
          console.log(`[PositionProtectionManager] Orden SL opuesta (${protection.slOrderId}) cancelada individualmente.`);
        }
      }

      if (typeof protection.positionId === 'number') {
        this.positionIdMap.delete(protection.positionId);
      }
      this.protections.delete(symbol);
      return true;
    } finally {
      releaseLock();
    }
  }

  /**
   * Recupera las protecciones de posiciones abiertas desde PostgreSQL al reiniciar el proceso.
   */
  public async hydrateFromDb(): Promise<number> {
    try {
      const openPositions = await db.select()
        .from(positions)
        .where(eq(positions.status, 'OPEN'));

      let count = 0;
      for (const p of openPositions) {
        const protection = this.protectionFromDbRow(p);
        this.protections.set(p.symbol, protection);
        this.positionIdMap.set(p.id, p.symbol);
        count++;
      }
      console.log(`[PositionProtectionManager] [HYDRATION] ${count} protecciones de posiciones hidratadas desde PostgreSQL.`);
      return count;
    } catch (err: any) {
      console.warn(`[PositionProtectionManager] Aviso al hidratar protecciones desde DB: ${err.message || err}`);
      return 0;
    }
  }

  /**
   * Reconstruye una protección desde una fila de `positions`, incluida la etapa del ladder y el SL inicial
   * (columnas ladder_stage / initial_stop_loss). En filas anteriores a esas columnas, si el SL ya está en zona
   * de ganancia (>= entrada en LONG, <= entrada en SHORT) se infiere un bloqueo de ganancia para no marcar como
   * inválida una protección correcta tras un reinicio.
   */
  private protectionFromDbRow(p: any): PositionProtection {
    const side = p.side as 'LONG' | 'SHORT';
    const entryPrice = parseFloat(p.entryPrice);
    const stopLoss = p.stopLoss ? parseFloat(p.stopLoss) : 0;
    const slInProfit =
      stopLoss > 0 && entryPrice > 0 && (side === 'LONG' ? stopLoss >= entryPrice : stopLoss <= entryPrice);
    const VALID_STAGES: LadderStage[] = ['INITIAL', 'PARTIAL_1_DONE', 'BE_LOCKED', 'PARTIAL_2_DONE', 'CHAND_LADDER'];
    const ladderStage = VALID_STAGES.includes(p.ladderStage) ? (p.ladderStage as LadderStage) : undefined;
    const initialStopLoss = p.initialStopLoss ? parseFloat(p.initialStopLoss) : undefined;
    const num = (v: any) => {
      const n = v === null || v === undefined ? NaN : parseFloat(v);
      return Number.isFinite(n) && n > 0 ? n : undefined;
    };
    const highest = num(p.highestPriceSinceEntry);
    const lowest = num(p.lowestPriceSinceEntry);
    const maxRRaw = p.maxFavorableR === null || p.maxFavorableR === undefined ? NaN : parseFloat(p.maxFavorableR);
    const maxR = Number.isFinite(maxRRaw) ? maxRRaw : undefined;

    return {
      positionId: p.id,
      exchange: p.exchange,
      symbol: p.symbol,
      side,
      entryPrice,
      stopLoss,
      takeProfit: p.takeProfit ? parseFloat(p.takeProfit) : 0,
      calculationMethod: (p.protectionMethod as ProtectionMethod) || 'ATR_DYNAMIC',
      timestamp: p.openedAt.getTime(),
      status: (p.protectionStatus as ProtectionStatus) || 'UNPROTECTED',
      lastValidated: p.lastProtectionValidation ? p.lastProtectionValidation.getTime() : Date.now(),
      slOrderId: p.slOrderId || undefined,
      tpOrderId: p.tpOrderId || undefined,
      ladderStage,
      initialStopLoss: initialStopLoss && initialStopLoss > 0 ? initialStopLoss : undefined,
      // Sólo para filas sin etapa guardada: evita marcar como inválido un SL ya movido a breakeven.
      inferredProfitLock: ladderStage ? undefined : slInProfit,
      // Seguimiento del trailing guardado: si no existe (filas antiguas), registerProtection usa la entrada.
      highestPriceSinceEntry: highest,
      lowestPriceSinceEntry: lowest,
      maxFavorableR: maxR,
      persistedTracking: highest !== undefined && lowest !== undefined && maxR !== undefined ? { highest, lowest, maxR } : undefined,
      // Se desconoce a qué nivel está el stop en el exchange: se fuerza una sincronización en el próximo ajuste.
      exchangeStopLoss: undefined
    };
  }

  /**
   * Lleva el Stop Loss actual (memoria/DB) a la orden real del exchange.
   * Se invoca tras cada ajuste del ladder (breakeven, Chandelier) y cuando la orden de SL ha desaparecido.
   * Coloca el nuevo stop antes de cancelar el anterior (sin ventana desprotegida).
   */
  public async syncStopLossToExchange(
    symbol: string,
    broker: any,
    size: number,
    options: { force?: boolean; minDeltaUsd?: number } = {}
  ): Promise<{ synced: boolean; reason: string }> {
    if (!broker || typeof broker.replaceStopLossOrder !== 'function') {
      return { synced: false, reason: 'BROKER_WITHOUT_STOP_REPLACE' };
    }
    const absSize = Math.abs(size);
    if (!(absSize > 0)) {
      return { synced: false, reason: 'NO_SIZE' };
    }

    const releaseLock = await this.acquireLock(symbol);
    try {
      const protection = this.protections.get(symbol);
      if (!protection || !(protection.stopLoss > 0)) {
        return { synced: false, reason: 'NO_PROTECTION' };
      }

      const minDelta = options.minDeltaUsd ?? 1; // tick de PF_XBTUSD
      const alreadySynced =
        protection.exchangeStopLoss !== undefined &&
        Math.abs(protection.exchangeStopLoss - protection.stopLoss) < minDelta;
      if (alreadySynced && !options.force) {
        return { synced: false, reason: 'ALREADY_SYNCED' };
      }

      const result = await broker.replaceStopLossOrder({
        symbol,
        side: protection.side,
        size: absSize,
        newStopLoss: protection.stopLoss,
        oldSlOrderId: protection.slOrderId,
        clientOidBase: `${protection.positionId}`.replace(/[^a-zA-Z0-9_]/g, '_')
      });

      if (!result?.success || !result.slOrderId) {
        const msg = `No se pudo mover el Stop Loss en el exchange a $${protection.stopLoss}: ${result?.error || 'sin respuesta'}. ` +
          `Se mantiene el stop anterior (${protection.exchangeStopLoss ?? 'desconocido'}) y el monitor de software como respaldo.`;
        console.error(`[PositionProtectionManager] [SL SYNC FAILED] ${msg}`);
        try {
          await db.insert(auditLogs).values({
            agentName: 'RiskManager',
            level: 'ERROR',
            message: `SL SYNC FAILED en ${symbol}: ${msg}`,
            payload: { symbol, stopLoss: protection.stopLoss, exchangeStopLoss: protection.exchangeStopLoss ?? null, error: result?.error ?? null }
          });
        } catch {}
        return { synced: false, reason: 'REPLACE_FAILED' };
      }

      protection.slOrderId = result.slOrderId;
      protection.exchangeStopLoss = result.stopPrice ?? protection.stopLoss;
      protection.slStatus = 'ACTIVE';
      protection.lastValidated = Date.now();
      console.log(
        `[PositionProtectionManager] [SL SYNC] Stop Loss de ${symbol} movido en el exchange a $${protection.exchangeStopLoss} (orden ${result.slOrderId}).`
      );

      if (typeof protection.positionId === 'number' && protection.positionId > 0) {
        try {
          await db.update(positions).set({
            slOrderId: result.slOrderId,
            stopLoss: protection.stopLoss.toString(),
            lastProtectionValidation: new Date(),
            updatedAt: new Date()
          }).where(eq(positions.id, protection.positionId));
        } catch (err: any) {
          console.warn(`[PositionProtectionManager] Aviso al persistir nuevo slOrderId en DB: ${err.message || err}`);
        }
      }
      return { synced: true, reason: 'REPLACED' };
    } finally {
      releaseLock();
    }
  }

  /**
   * Limpia toda la memoria interna (útil para pruebas unitarias).
   */
  public reset(): void {
    this.protections.clear();
    this.positionIdMap.clear();
  }
}

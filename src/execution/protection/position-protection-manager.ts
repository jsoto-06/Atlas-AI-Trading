/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PositionProtection,
  ProtectionStatus,
  ProtectionMethod,
  ProtectionTriggerResult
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
          const p = openPositions[0];
          protection = {
            positionId: p.id,
            exchange: p.exchange,
            symbol: p.symbol,
            side: p.side as 'LONG' | 'SHORT',
            entryPrice: parseFloat(p.entryPrice),
            stopLoss: p.stopLoss ? parseFloat(p.stopLoss) : 0,
            takeProfit: p.takeProfit ? parseFloat(p.takeProfit) : 0,
            calculationMethod: (p.protectionMethod as ProtectionMethod) || 'ATR_DYNAMIC',
            timestamp: p.openedAt.getTime(),
            status: (p.protectionStatus as ProtectionStatus) || 'UNPROTECTED',
            lastValidated: p.lastProtectionValidation ? p.lastProtectionValidation.getTime() : Date.now(),
            slOrderId: p.slOrderId || undefined,
            tpOrderId: p.tpOrderId || undefined
          };
          this.protections.set(symbol, protection);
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
    const validationErrors: string[] = [];
    if (protection.side === 'LONG') {
      if (protection.stopLoss >= protection.entryPrice) {
        validationErrors.push(`Stop Loss ($${protection.stopLoss}) debe ser menor que precio de entrada ($${protection.entryPrice}) en LONG.`);
      }
      if (protection.takeProfit <= protection.entryPrice) {
        validationErrors.push(`Take Profit ($${protection.takeProfit}) debe ser mayor que precio de entrada ($${protection.entryPrice}) en LONG.`);
      }
    } else { // SHORT
      if (protection.stopLoss <= protection.entryPrice) {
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
   * Limpia la protección y cancela exclusivamente las órdenes protectoras individuales (slOrderId y tpOrderId)
   * pertenecientes a la posición cerrada. No elimina la protección de memoria hasta confirmar la cancelación.
   */
  public async onPositionClosed(symbol: string, broker?: any): Promise<boolean> {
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

          if (cancelRes && cancelRes.success === false) {
            console.error(`[PositionProtectionManager] [ERROR CANCELACIÓN] Falló la cancelación individual de órdenes en ${symbol}: ${cancelRes.errors?.join('; ') || 'No confirmado'}`);
            protection.status = 'UNKNOWN';
            protection.validationErrors = cancelRes.errors;
            return false; // NO purgar protección hasta confirmar
          }
        } catch (err: any) {
          console.error(`[PositionProtectionManager] Excepción al cancelar órdenes protectoras en exchange: ${err.message || err}`);
          protection.status = 'UNKNOWN';
          return false;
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
        const protection: PositionProtection = {
          positionId: p.id,
          exchange: p.exchange,
          symbol: p.symbol,
          side: p.side as 'LONG' | 'SHORT',
          entryPrice: parseFloat(p.entryPrice),
          stopLoss: p.stopLoss ? parseFloat(p.stopLoss) : 0,
          takeProfit: p.takeProfit ? parseFloat(p.takeProfit) : 0,
          calculationMethod: (p.protectionMethod as ProtectionMethod) || 'ATR_DYNAMIC',
          timestamp: p.openedAt.getTime(),
          status: (p.protectionStatus as ProtectionStatus) || 'UNPROTECTED',
          lastValidated: p.lastProtectionValidation ? p.lastProtectionValidation.getTime() : Date.now(),
          slOrderId: p.slOrderId || undefined,
          tpOrderId: p.tpOrderId || undefined
        };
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
   * Limpia toda la memoria interna (útil para pruebas unitarias).
   */
  public reset(): void {
    this.protections.clear();
    this.positionIdMap.clear();
  }
}

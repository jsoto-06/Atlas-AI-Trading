/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { RiskManagerAnalystOutput } from '../agents/risk/types.ts';
import { IExchangeBroker } from './brokers/types.ts';
import { BrokerFactory } from './brokers/broker-factory.ts';
import { OrderManager } from './order-manager.ts';
import { OrderRequest, ExecutionResult, OrderSide } from './types.ts';
import { Blackboard } from '../core/blackboard.ts';
import { CooldownManager } from './cooldown-manager.ts';
import { FlipGuard } from './flip-guard.ts';
import { ExperimentCohortManager } from '../core/experiment-cohort-manager.ts';
import { ReconciliationEngine } from './reconciliation-engine.ts';
import { MarketDataFactory } from '../providers/market-data-factory.ts';
import { UnifiedOrderBook } from '../providers/types.ts';

/**
 * Enrutador de Órdenes Centralizado (OrderRouter).
 * 
 * Actúa como el cerebro del Fast-Loop de ejecución del sistema reactivo.
 * Su responsabilidad consiste en recibir los informes validados por el firewall de riesgos
 * (RiskManagerAnalystOutput), verificar el balance disponible en el broker activo (IExchangeBroker),
 * realizar el mapeo inmutable a un contrato de orden (OrderRequest) y despacharla a través
 * del OrderManager con garantía estricta de idempotencia, clientOid persistido en DB
 * y sincronización de apalancamiento en el exchange.
 */
export class OrderRouter {
  private broker: IExchangeBroker;
  private orderManager: OrderManager;
  private blackboard: Blackboard;
  private processedSignals: Set<string> = new Set(); // Cache de idempotencia rápida en memoria
  private symbolLocks: Map<string, Promise<void>> = new Map(); // Locks por símbolo para prevenir concurrencia

  constructor(broker?: IExchangeBroker, orderManager?: OrderManager) {
    this.broker = broker || BrokerFactory.getDefaultBroker();
    this.orderManager = orderManager || new OrderManager(this.broker);
    this.blackboard = Blackboard.getInstance();
  }

  /**
   * Obtiene la instancia del OrderManager asociado.
   */
  public getOrderManager(): OrderManager {
    return this.orderManager;
  }

  /**
   * Procesa la señal de riesgo y, si las condiciones de firewall, kill-switch y balance son óptimas,
   * despacha la orden de forma totalmente idempotente hacia el exchange.
   */
  public async dispatchOrder(
    riskOutput: RiskManagerAnalystOutput,
    leverage: number = 10,
    cycleId: string = `cycle_${Date.now()}`
  ): Promise<ExecutionResult> {
    const { simbolo, temporalidad, safe_to_operate, max_position_size, calculated_stop_loss, calculated_take_profit, rejection_reason } = riskOutput;

    // 0. VERIFICACIÓN DE KILL SWITCH DE EMERGENCIA
    if (process.env.KILL_SWITCH === 'true') {
      console.warn(`[OrderRouter] [KILL SWITCH ACTIVO] Bloqueando despacho de orden para ${simbolo}.`);
      return {
        exitoso: false,
        mensajeRespuesta: 'Operación abortada: KILL SWITCH global activo.',
        timestamp: Date.now(),
        error: 'KILL_SWITCH_ACTIVE',
        reintentosRealizados: 0
      };
    }

    // 1. Mutex / Lock por Símbolo para prevenir despachos concurrentes simultáneos
    while (this.symbolLocks.has(simbolo)) {
      console.log(`[OrderRouter] Esperando liberación de lock de despacho para ${simbolo}...`);
      await this.symbolLocks.get(simbolo);
    }

    let releaseLock: () => void = () => {};
    const lockPromise = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    this.symbolLocks.set(simbolo, lockPromise);

    try {
      // 2. Idempotencia Estricta: Registro de señal ANTES de iniciar despacho
      const signalId = `${simbolo}:${temporalidad}:${riskOutput.timestamp}`;
      if (this.processedSignals.has(signalId)) {
        console.warn(`[OrderRouter] [IDEMPOTENCIA] Señal duplicada ignorada antes del despacho: ${signalId}`);
        return {
          exitoso: false,
          mensajeRespuesta: `Despacho omitido por idempotencia (Señal ya procesada: ${signalId})`,
          timestamp: Date.now(),
          error: 'DUPLICATE_SIGNAL_IGNORED',
          reintentosRealizados: 0
        };
      }

      // Registrar la señal como en proceso para bloquear peticiones paralelas inmediatas
      this.processedSignals.add(signalId);

      // 3. Validar el veredicto del Firewall de Riesgos (Risk Manager)
      if (!safe_to_operate) {
        const razon = rejection_reason || 'Rechazado por filtros preventivos del Gestor de Riesgos.';
        console.warn(`[OrderRouter] Operación bloqueada por el Firewall de Riesgos. Razón: ${razon}`);
        return {
          exitoso: false,
          mensajeRespuesta: `Despacho abortado: ${razon}`,
          timestamp: Date.now(),
          error: 'BLOCKED_BY_RISK_MANAGER',
          reintentosRealizados: 0
        };
      }

      // 4. Recuperar la decisión de dirección desde el Blackboard (BUY o SELL)
      const snapshot = this.blackboard.getSnapshot(simbolo, temporalidad);
      const supervisorAssessment = snapshot.assessments['Supervisor'];
      
      const decisionSupervisor = supervisorAssessment?.value?.data?.final_decision;
      if (!decisionSupervisor || (decisionSupervisor !== 'BUY' && decisionSupervisor !== 'SELL')) {
        console.warn(`[OrderRouter] Despacho abortado: La decisión actual del Supervisor en la pizarra no es transaccionable: ${decisionSupervisor}`);
        return {
          exitoso: false,
          mensajeRespuesta: `Despacho abortado: El Supervisor se encuentra en estado '${decisionSupervisor}' o inactivo.`,
          timestamp: Date.now(),
          error: 'SUPERVISOR_NOT_READY',
          reintentosRealizados: 0
        };
      }

      const ladoOrden: OrderSide = decisionSupervisor as OrderSide;

      // 4.1. COMPROBACIÓN DE POSICIÓN ACTIVA (Anti-Stacking & Rotación)
      // Si ya hay una posición abierta en la misma dirección, se mantiene (HOLD) sin enviar nuevas órdenes cada minuto.
      try {
        const activePosition = await this.broker.getPosition(simbolo);
        if (activePosition && Math.abs(activePosition.size) > 0.00001) {
          const activeSide: OrderSide = activePosition.holdSide
            ? (activePosition.holdSide.toLowerCase() === 'short' ? 'SELL' : 'BUY')
            : (activePosition.size > 0 ? 'BUY' : 'SELL');

          if (activeSide === ladoOrden) {
            console.log(`[OrderRouter] [POSICIÓN YA ACTIVA] Posición ${activeSide} ya abierta para ${simbolo} (${activePosition.size} unidades @ $${activePosition.entryPrice}). Manteniendo posición existente (HOLD sin sobre-operar).`);
            return {
              exitoso: true,
              mensajeRespuesta: `Posición ${activeSide} ya activa (${activePosition.size} @ $${activePosition.entryPrice}). Manteniendo posición (HOLD).`,
              timestamp: Date.now(),
              reintentosRealizados: 0
            };
          } else {
            // P1 — GATE ANTI-FLIP (hysteresis de salida):
            // El cierre por Stop Loss / Take Profit NO pasa por esta rama (vía ProtectionManager
            // en EngineScheduler), así que solo se bloquea la rotación por señal contraria.
            const flipGuard = FlipGuard.getInstance();
            const flipEval = flipGuard.evaluateFlip(
              simbolo,
              ladoOrden,
              activePosition.openedAt,
              Date.now()
            );
            if (!flipEval.allowed) {
              console.warn(
                `[OrderRouter] [FLIP GUARD ${flipEval.reasonCode}] Giro bloqueado (${activeSide} -> ${ladoOrden}). ${flipEval.reason} Posición previa se mantiene abierta (sin cierre ni re-apertura inversa).`
              );
              return {
                exitoso: false,
                mensajeRespuesta: `Giro bloqueado por gate anti-flip (${flipEval.reasonCode}): ${flipEval.reason} Posición ${activeSide} se mantiene; no se inicia cooldown.`,
                timestamp: Date.now(),
                error: 'FLIP_GUARD_BLOCKED',
                reintentosRealizados: 0
              };
            }
            console.log(`[OrderRouter] [ROTACIÓN DE TENDENCIA] Señal contraria detectada (${ladoOrden} vs posición previa ${activeSide}). ${flipEval.reason}. Cerrando posición previa a mercado...`);
            await this.broker.closePosition(simbolo, 'SIGNAL_FLIP');
            let stillOpen = false;
            try {
              const remainingPos = await this.broker.getPosition(simbolo);
              stillOpen = !!(remainingPos && Math.abs(remainingPos.size) > 0.00001);
            } catch {
              stillOpen = false;
            }
            if (!stillOpen) {
              const exch = this.broker.exchangeId || 'kraken';
              await CooldownManager.getInstance().recordFullClosure({
                exchange: exch,
                symbol: simbolo,
                closeReason: 'OPPOSITE_SIGNAL_CLOSE',
                closedAt: Date.now(),
              });
              const cd = CooldownManager.getInstance().getCooldownStatus(exch, simbolo);
              console.warn(`[OrderRouter] [COOLDOWN 15M] Cierre completo por señal contraria ejecutado. Apertura inversa (${ladoOrden}) bloqueada durante ${cd.remainingSeconds}s.`);
              return {
                exitoso: false,
                mensajeRespuesta: `Posición previa cerrada completamente por señal contraria (${activeSide} -> ${ladoOrden}). Cooldown obligatorio de 15 minutos iniciado.`,
                timestamp: Date.now(),
                error: 'COOLDOWN_ACTIVE',
                reintentosRealizados: 0
              };
            }
          }
        }
      } catch (posCheckErr: any) {
        console.warn(`[OrderRouter] Aviso al verificar posición activa: ${posCheckErr.message || posCheckErr}`);
      }

      // 4.2. REGLA INDEPENDIENTE DE COOLDOWN OBLIGATORIO DE 15 MINUTOS Y FRESCURA POST-COOLDOWN
      const activeExchangeId = this.broker.exchangeId || 'kraken';
      const supervisorTimestamp = supervisorAssessment?.value?.timestamp;
      const cooldownCheck = await CooldownManager.getInstance().validateNewEntry({
        exchange: activeExchangeId,
        symbol: simbolo,
        signalTimestamp: riskOutput.timestamp,
        supervisorTimestamp,
        now: Date.now(),
      });
      if (!cooldownCheck.allowed) {
        console.warn(`[OrderRouter] [${cooldownCheck.reasonCode}] ${cooldownCheck.message}`);
        return {
          exitoso: false,
          mensajeRespuesta: cooldownCheck.message,
          timestamp: Date.now(),
          error: cooldownCheck.reasonCode,
          reintentosRealizados: 0
        };
      }

      // 4.3. COMPROBACIÓN DE ESTADO DE COHORTE / CIRCUIT BREAKERS / KELLY REVIEW GATE
      let liveAccountState: import('./brokers/types.ts').BrokerAccountState | null = null;
      if (typeof this.broker.getAccountState === 'function') {
        try {
          liveAccountState = await this.broker.getAccountState('USDT');
        } catch (accErr: any) {
          const brokerIsReal = typeof (this.broker as any).isReal === 'function' && (this.broker as any).isReal();
          if (brokerIsReal) {
            // Sin estado de cuenta verificado la compuerta de cohorte evaluaría con datos de la DB: se bloquea.
            return {
              exitoso: false,
              mensajeRespuesta: `Despacho bloqueado: no se pudo verificar el estado de la cuenta real (${accErr?.message || accErr}).`,
              timestamp: Date.now(),
              error: 'ACCOUNT_STATE_UNAVAILABLE',
              reintentosRealizados: 0
            };
          }
        }
      }
      const cohortGate = await ExperimentCohortManager.evaluatePreTradeGate(
        undefined,
        liveAccountState
          ? {
              liveEquityUsd: liveAccountState.totalEquity,
              availableBalanceUsd: liveAccountState.availableBalance,
              lockedMarginUsd: liveAccountState.lockedMargin,
              unrealizedPnlUsd: liveAccountState.unrealizedPnl,
            }
          : undefined
      );
      if (!cohortGate.allowed) {
        console.warn(`[OrderRouter] [${cohortGate.reasonCode}] ${cohortGate.message}`);
        return {
          exitoso: false,
          mensajeRespuesta: cohortGate.message,
          timestamp: Date.now(),
          error: cohortGate.reasonCode || 'COHORT_PAUSED',
          reintentosRealizados: 0
        };
      }

      // 4.4. AUDITORÍA ESTRICTA DE INTEGRIDAD DEL CAPITAL (Tolerancia máxima $0.02 USD)
      const capitalIntegrity = await ReconciliationEngine.getInstance().verifyCapitalIntegrity(this.broker, 0.02);
      if (!capitalIntegrity.ok) {
        console.error(`[OrderRouter] [${capitalIntegrity.reasonCode}] ${capitalIntegrity.message}`);
        return {
          exitoso: false,
          mensajeRespuesta: `Despacho bloqueado por discrepancia contable: ${capitalIntegrity.message}`,
          timestamp: Date.now(),
          error: capitalIntegrity.reasonCode || 'CAPITAL_RECONCILIATION_MISMATCH',
          reintentosRealizados: 0
        };
      }

      // 5. Consultar y verificar el balance de colateral disponible en el exchange
      const marginAsset = 'USDT';
      console.log(`[OrderRouter] Verificando balance de margen disponible para ${marginAsset} en ${this.broker.nombreBroker}...`);
      const balanceDisponibleUSDT = await this.broker.getBalance(marginAsset);

      const apalancamientoActivo = Math.max(1, leverage);
      let posicionEfectivaUSD = max_position_size;
      let margenRequerido = posicionEfectivaUSD / apalancamientoActivo;

      // Auto-escalado de seguridad: si el margen requerido supera el 90% del saldo disponible, ajustar el tamaño
      const maxMargenPermitido = balanceDisponibleUSDT * 0.90;
      if (margenRequerido > maxMargenPermitido && balanceDisponibleUSDT > 5) {
        console.warn(`[OrderRouter] [MARGEN AJUSTADO] Margen inicial requerido ($${margenRequerido.toFixed(2)} ${marginAsset}) supera el 90% del disponible ($${balanceDisponibleUSDT.toFixed(2)} ${marginAsset}). Ajustando posición a capacidad del saldo.`);
        posicionEfectivaUSD = Number((maxMargenPermitido * apalancamientoActivo).toFixed(2));
        margenRequerido = Number((posicionEfectivaUSD / apalancamientoActivo).toFixed(2));
      }

      console.log(`[OrderRouter] Control de Margen: Balance ${marginAsset} Disponible: $${balanceDisponibleUSDT.toLocaleString()} USD | Margen Requerido (con apalancamiento ${apalancamientoActivo}x): $${margenRequerido.toLocaleString()} USD`);

      if (balanceDisponibleUSDT < margenRequerido) {
        const hasCreds = this.broker.isConfigured();
        const msgError = hasCreds 
          ? `Margen insuficiente en ${this.broker.nombreBroker} para abrir la posición. Requerido: $${margenRequerido.toFixed(2)} ${marginAsset}, Disponible: $${balanceDisponibleUSDT.toFixed(2)} ${marginAsset} (Tamaño posición: $${posicionEfectivaUSD.toFixed(2)} USD).`
          : `Credenciales de ${this.broker.nombreBroker} no configuradas en el entorno. Introduce tus claves de API para operar.`;
        console.error(`[OrderRouter] ${msgError}`);
        return {
          exitoso: false,
          mensajeRespuesta: `Despacho abortado: ${msgError}`,
          timestamp: Date.now(),
          error: hasCreds ? 'INSUFFICIENT_MARGIN' : 'MISSING_EXCHANGE_CREDENTIALS',
          reintentosRealizados: 0
        };
      }

      // 6. Mapeo P2: Entrada Limit Post-Only con validación de profundidad L2 y ruta híbrida IOC
      const supervisorScore = supervisorAssessment?.value?.score ?? 0;
      let orderType: 'MARKET' | 'LIMIT' = 'MARKET';
      let precioLimite: number | undefined = undefined;
      let postOnly = false;
      let timeInForce: 'GTC' | 'POST_ONLY' | 'IOC' = 'GTC';
      let executionMode: 'MAKER' | 'TAKER' | 'LIMIT_IOC' = 'TAKER';
      let bestBid: number | undefined = undefined;
      let bestAsk: number | undefined = undefined;
      let l2Book: UnifiedOrderBook | null = null;
      let l2DepthChecked = false;

      try {
        const provider = MarketDataFactory.getProvider();
        if (provider && typeof provider.getOrderBook === 'function') {
          const book = await provider.getOrderBook(simbolo, 15);
          if (book && book.metadata?.validationStatus === 'VALID' && book.bestBid > 0 && book.bestAsk > 0) {
            l2Book = book;
            bestBid = book.bestBid;
            bestAsk = book.bestAsk;

            // Verificar profundidad L2 dentro de los 3 primeros niveles del lado pasivo (>= 10x tamaño de orden)
            const levels = ladoOrden === 'BUY' ? (book.bids || []).slice(0, 3) : (book.asks || []).slice(0, 3);
            const depthUsd = levels.reduce((acc, lvl) => acc + (lvl[0] * lvl[1]), 0);
            l2DepthChecked = true;

            if (levels.length > 0 && depthUsd < posicionEfectivaUSD * 10) {
              console.warn(
                `[OrderRouter] [P2 L2 DEPTH BLOCKED] Profundidad L2 insuficiente en top 3 niveles ($${depthUsd.toFixed(2)} USD < 10x orden $${(posicionEfectivaUSD * 10).toFixed(2)} USD).`
              );
              return {
                exitoso: false,
                mensajeRespuesta: `Orden Post-Only abortada por baja profundidad L2 ($${depthUsd.toFixed(2)} < $${(posicionEfectivaUSD * 10).toFixed(2)} USD).`,
                timestamp: Date.now(),
                error: 'L2_INSUFFICIENT_DEPTH',
                l2DepthChecked: true,
                reintentosRealizados: 0
              };
            }

            // Colocar Limit Post-Only pasiva en el mejor bid/ask (sin cruzar el spread)
            orderType = 'LIMIT';
            precioLimite = ladoOrden === 'BUY' ? bestBid : bestAsk;
            postOnly = true;
            timeInForce = 'POST_ONLY';
            executionMode = 'MAKER';
          }
        }
      } catch {
        // En entornos sin feed L2 (p.ej. tests unitarios con broker mockeado), degradar limpiamente
      }

      // Si no hubo libro L2 válido pero el broker ofrece ticker, usar Limit Post-Only al precio de mercado
      if (orderType === 'MARKET' && typeof (this.broker as any).getTicker === 'function' && process.env.NODE_ENV !== 'test') {
        try {
          const ticker = await (this.broker as any).getTicker(simbolo);
          if (ticker && ticker.price > 0) {
            orderType = 'LIMIT';
            precioLimite = ticker.price;
            postOnly = true;
            timeInForce = 'POST_ONLY';
            executionMode = 'MAKER';
          }
        } catch {}
      }

      const orderRequest: OrderRequest = {
        simbolo,
        temporalidad,
        lado: ladoOrden,
        tipo: orderType,
        precioLimite,
        postOnly,
        timeInForce,
        executionMode,
        bestBid,
        bestAsk,
        tamano: posicionEfectivaUSD,
        stopLoss: calculated_stop_loss,
        takeProfit: calculated_take_profit,
        leverage: apalancamientoActivo,
        timestamp: Date.now()
      };

      console.log(
        `[OrderRouter] Despachando a OrderManager [signalId: ${signalId}, cycleId: ${cycleId}, modo: ${executionMode}${precioLimite ? ` @ $${precioLimite}` : ''}]...`
      );

      // 7. Enrutar obligatoriamente a través de OrderManager con clientOid persistido en DB
      let executionResult = await this.orderManager.submitOrder(orderRequest, signalId, cycleId, apalancamientoActivo);

      // Ruta híbrida P2: Si Post-Only fue rechazado por cruce y la señal está en el cuartil superior (|score| >= 60),
      // reintentar con IOC marketable limit (ask + 2 ticks / bid - 2 ticks) acotando slippage.
      if (
        !executionResult.exitoso &&
        executionResult.error === 'POST_ONLY_WOULD_CROSS' &&
        Math.abs(supervisorScore) >= 60 &&
        l2Book
      ) {
        const tickSize = Math.max(0.5, Number(((bestAsk || 0) - (bestBid || 0)).toFixed(2)) || 1);
        const iocPrice = ladoOrden === 'BUY'
          ? Number(((bestAsk || precioLimite || 0) + 2 * tickSize).toFixed(2))
          : Number(((bestBid || precioLimite || 0) - 2 * tickSize).toFixed(2));
        const iocSignalId = `${signalId}:ioc_fallback`;
        const iocRequest: OrderRequest = {
          ...orderRequest,
          tipo: 'LIMIT',
          precioLimite: iocPrice,
          postOnly: false,
          timeInForce: 'IOC',
          executionMode: 'LIMIT_IOC',
          timestamp: Date.now(),
        };
        console.warn(
          `[OrderRouter] [P2 HYBRID IOC] Post-Only cruzó con score alto (${supervisorScore}). Escalando a IOC Limit @ $${iocPrice}...`
        );
        executionResult = await this.orderManager.submitOrder(iocRequest, iocSignalId, `${cycleId}_ioc`, apalancamientoActivo);
      }

      if (l2DepthChecked && executionResult.l2DepthChecked === undefined) {
        executionResult.l2DepthChecked = true;
      }

      if (executionResult.exitoso) {
        console.log(`[OrderRouter] ¡Ejecución EXITOSA! OrderID: ${executionResult.orderId} | ClientOid: ${executionResult.clientOrderId}`);
      } else {
        console.error(`[OrderRouter] Resultado de despacho fallido: ${executionResult.error}`);
      }

      return executionResult;

    } catch (error: any) {
      const errorMsg = error?.message || String(error);
      console.error(`[OrderRouter] Error inesperado en el proceso de enrutamiento:`, errorMsg);
      return {
        exitoso: false,
        mensajeRespuesta: `Error crítico en OrderRouter: ${errorMsg}`,
        timestamp: Date.now(),
        error: 'CRITICAL_ROUTER_EXCEPTION',
        reintentosRealizados: 0
      };
    } finally {
      this.symbolLocks.delete(simbolo);
      releaseLock();
    }
  }
}

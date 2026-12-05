/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Orchestrator } from './orchestrator.ts';
import { Blackboard } from './blackboard.ts';
import { TechnicalAnalystAgent } from '../agents/technical/technical-agent.ts';
import { OrderFlowAgent } from '../agents/orderflow/orderflow-agent.ts';
import { CorrelationAgent } from '../agents/correlation/correlation-agent.ts';
import { LiquidationAgent } from '../agents/liquidation/liquidation-agent.ts';
import { DivergenceAgent } from '../agents/divergence/divergence-agent.ts';
import { SentimentAgent } from '../agents/sentiment/sentiment-agent.ts';
import { LearningAgent } from '../agents/learning/learning-agent.ts';
import { RiskManagerAgent } from '../agents/risk/risk-manager-agent.ts';
import { SupervisorAgent } from '../agents/supervisor/supervisor-agent.ts';
import { NewsAgent } from '../agents/news/news-agent.ts';
import { OnChainAgent } from '../agents/onchain/onchain-agent.ts';
import { OrderRouter } from '../execution/order-router.ts';
import { IExchangeBroker } from '../execution/brokers/types.ts';
import { BrokerFactory } from '../execution/brokers/broker-factory.ts';
import { ReconciliationEngine } from '../execution/reconciliation-engine.ts';
import { PositionProtectionManager } from '../execution/protection/position-protection-manager.ts';
import { PositionProtection } from '../execution/protection/types.ts';
import { CooldownManager } from '../execution/cooldown-manager.ts';
import { FlipGuard } from '../execution/flip-guard.ts';
import { ExperimentCohortManager } from './experiment-cohort-manager.ts';
import { MarketDataFactory } from '../providers/market-data-factory.ts';
import { RiskManagerAnalystOutput } from '../agents/risk/types.ts';
import { MarketStateSnapshot } from '../types.ts';
import { db } from '../db/index.ts';
import { auditLogs, positions, trades } from '../db/schema.ts';
import { and, eq } from 'drizzle-orm';

/** Etiqueta del experimento en curso (EXPERIMENT_PHASE en .env) para el estado del motor y el registro. */
function experimentPhaseLabel(): string {
  const v = process.env.EXPERIMENT_PHASE;
  return v && v.trim() ? v.trim() : 'ATLAS';
}

export type EngineLifecycleState =
  | 'STOPPED'
  | 'STARTING'
  | 'RECONCILING'
  | 'READY'
  | 'TRADING'
  | 'FAILED_SAFE';

/**
 * EngineScheduler — Ciclo de Producción con Flujo de Órdenes, Correlaciones, Liquidación, Divergencias, Sentimiento, Noticias, On-Chain y Aprendizaje Bayesiano.
 */
export class EngineScheduler {
  private static instance: EngineScheduler | null = null;

  private orchestrator: Orchestrator;
  private blackboard: Blackboard;
  private orderRouter: OrderRouter;
  private broker: IExchangeBroker;

  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private state: EngineLifecycleState = 'STOPPED';
  private cycleInProgress = false;

  private symbol = 'BTC/USDT';
  // Temporalidad por defecto al arrancar (ENGINE_TIMEFRAME en .env: '15m' o '1h'); el panel puede cambiarla.
  private timeframe = process.env.ENGINE_TIMEFRAME === '1h' ? '1h' : '15m';
  private intervalMs = 60_000; // 1 minuto por defecto entre ciclos
  private lastCycleAt: number | null = null;
  private lastCycleError: string | null = null;
  private totalCycles = 0;
  private totalDispatches = 0;

  private constructor() {
    this.orchestrator = Orchestrator.getInstance();
    this.blackboard = Blackboard.getInstance();
    this.broker = BrokerFactory.getDefaultBroker();
    this.orderRouter = new OrderRouter(this.broker);
    this.registerActiveAgents();
  }

  public static getInstance(): EngineScheduler {
    if (!EngineScheduler.instance) {
      EngineScheduler.instance = new EngineScheduler();
    }
    return EngineScheduler.instance;
  }

  /**
   * Registra los agentes activos en el pipeline del orquestador.
   * El agente de Noticias (NewsAgent) se desactiva explícitamente a petición del usuario.
   */
  private registerActiveAgents(): void {
    this.orchestrator.registerAgent(new TechnicalAnalystAgent());
    this.orchestrator.registerAgent(new OrderFlowAgent());
    this.orchestrator.registerAgent(new CorrelationAgent());
    this.orchestrator.registerAgent(new LiquidationAgent());
    this.orchestrator.registerAgent(new DivergenceAgent());
    this.orchestrator.registerAgent(new SentimentAgent());
    // this.orchestrator.registerAgent(new NewsAgent()); // Desactivado por petición del usuario
    this.orchestrator.registerAgent(new OnChainAgent());
    this.orchestrator.registerAgent(new LearningAgent());
    this.orchestrator.registerAgent(new RiskManagerAgent());
    this.orchestrator.registerAgent(new SupervisorAgent());
  }

  public getStatus() {
    const activeExchange = (process.env.ACTIVE_EXCHANGE as 'bitget' | 'kraken' | 'hyperliquid') || 'bitget';
    const isReal = activeExchange === 'hyperliquid'
      ? process.env.HYPERLIQUID_MODO_REAL === 'true'
      : activeExchange === 'kraken'
        ? process.env.KRAKEN_MODO_REAL === 'true'
        : process.env.BITGET_MODO_REAL === 'true';
    return {
      running: this.running,
      state: this.state,
      modo: isReal ? 'REAL' : 'PAPER/TESTNET',
      exchange: this.broker?.exchangeId || activeExchange,
      symbol: this.symbol,
      timeframe: this.timeframe,
      intervalMs: this.intervalMs,
      lastCycleAt: this.lastCycleAt,
      lastCycleError: this.lastCycleError,
      totalCycles: this.totalCycles,
      totalDispatches: this.totalDispatches,
      experimentPhase: experimentPhaseLabel(),
      activeCohortId: ExperimentCohortManager.getActiveCohortId(),
      cooldown: CooldownManager.getInstance().getCooldownStatus(this.broker?.exchangeId || activeExchange, this.symbol),
      registeredAgents: [
        'TechnicalAnalyst',
        'OrderFlow',
        'Correlation',
        'Liquidation',
        'Divergence',
        'Sentiment',
        'OnChain',
        'Learning',
        'RiskManager',
        'Supervisor',
      ],
    };
  }

  /**
   * Arranca el bucle tras la reconciliación inicial obligatoria.
   * Flujo de estados: STOPPED -> STARTING -> RECONCILING -> READY -> TRADING (o FAILED_SAFE).
   */
  public async start(params: {
    symbol?: string;
    timeframe?: string;
    intervalMs?: number;
    confirmLive?: boolean;
  }): Promise<{ ok: boolean; message: string; state: EngineLifecycleState }> {
    const activeExchange = (process.env.ACTIVE_EXCHANGE as 'bitget' | 'kraken' | 'hyperliquid') || 'bitget';
    const isReal = activeExchange === 'hyperliquid'
      ? process.env.HYPERLIQUID_MODO_REAL === 'true'
      : activeExchange === 'kraken'
        ? process.env.KRAKEN_MODO_REAL === 'true'
        : process.env.BITGET_MODO_REAL === 'true';

    if (isReal && params.confirmLive !== true) {
      this.state = 'FAILED_SAFE';
      return {
        ok: false,
        message:
          'Entorno REAL configurado pero no se recibió confirmLive=true. ' +
          'Arranque bloqueado por seguridad.',
        state: this.state,
      };
    }

    if (this.running && this.state === 'TRADING') {
      if ((params.symbol && params.symbol !== this.symbol) || (params.timeframe && params.timeframe !== this.timeframe)) {
        this.symbol = params.symbol || this.symbol;
        this.timeframe = params.timeframe || this.timeframe;
        console.log(`[EngineScheduler] Configuración de trading actualizada en caliente: ${this.symbol} (${this.timeframe})`);
        return {
          ok: true,
          message: `Configuración actualizada a ${this.symbol} (${this.timeframe}).`,
          state: this.state,
        };
      }
      return { ok: false, message: 'El motor ya está en ejecución.', state: this.state };
    }

    // Refrescar broker y order router con el adaptador actualmente activo
    this.broker = BrokerFactory.getDefaultBroker();
    this.orderRouter = new OrderRouter(this.broker);

    this.symbol = params.symbol || this.symbol;
    this.timeframe = params.timeframe || this.timeframe;
    this.intervalMs = params.intervalMs || this.intervalMs;
    this.lastCycleError = null;

    // Transición de estados de arranque
    this.state = 'STARTING';
    console.log(`[EngineScheduler] [STARTUP] Inicializando motor... Estado: ${this.state}`);
    this.state = 'RECONCILING';
    console.log(`[EngineScheduler] [STARTUP] Ejecutando reconciliación obligatoria de arranque para ${this.symbol}... Estado: ${this.state}`);

    try {
      // 1. Reconciliación de posiciones/trades de arranque entre Exchange y DB
      const reconciliationEngine = ReconciliationEngine.getInstance();
      const reconcileOk = await reconciliationEngine.reconcileOnStartup(this.broker, this.symbol);

      if (!reconcileOk) {
        this.state = 'FAILED_SAFE';
        this.running = false;
        console.error('[EngineScheduler] [FAILED_SAFE] Falló la reconciliación de arranque. Motor bloqueado.');
        return {
          ok: false,
          message: 'Fallo crítico en la reconciliación de arranque. Motor en FAILED_SAFE. Trading bloqueado.',
          state: this.state,
        };
      }

      // 2. Reconciliación de órdenes no resueltas en OrderManager
      await this.orderRouter.getOrderManager().loadAndResolveUnresolvedOrders();

      // 3. Hidratación de protecciones unificadas de posiciones (SL/TP) desde DB
      await PositionProtectionManager.getInstance().hydrateFromDb();

      // 4. Hidratación de estado de cooldown obligatorio de 15 minutos desde PostgreSQL
      await CooldownManager.getInstance().hydrateFromDb();

      // Transición a READY y luego TRADING
      this.state = 'READY';
      console.log(`[EngineScheduler] [STARTUP] Reconciliación completada con éxito. Estado: ${this.state}`);

      this.running = true;
      this.state = 'TRADING';

      console.log(
        `[EngineScheduler] Arrancando ciclo (${isReal ? 'REAL' : 'PAPER/TESTNET'}) [Broker: ${this.broker.exchangeId}] ` +
          `para ${this.symbol} (${this.timeframe}) cada ${this.intervalMs}ms. Estado: ${this.state}`
      );

      // Disparar un primer ciclo inmediatamente
      await this.runCycle();
      this.intervalHandle = setInterval(() => this.runCycle(), this.intervalMs);

      return {
        ok: true,
        message: `Motor arrancado y reconciliado con éxito en modo ${isReal ? 'REAL' : 'PAPER/TESTNET'} (${this.broker.nombreBroker}).`,
        state: this.state,
      };
    } catch (startupError: any) {
      this.state = 'FAILED_SAFE';
      this.running = false;
      const msg = startupError?.message || String(startupError);
      console.error(`[EngineScheduler] [FAILED_SAFE] Excepción crítica durante el arranque: ${msg}`);
      return {
        ok: false,
        message: `Fallo durante el arranque: ${msg}. Motor en FAILED_SAFE.`,
        state: this.state,
      };
    }
  }

  public stop(): { ok: boolean; message: string; state: EngineLifecycleState } {
    if (!this.running && this.state === 'STOPPED') {
      return { ok: false, message: 'El motor no está en ejecución.', state: this.state };
    }
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    this.running = false;
    this.state = 'STOPPED';
    console.log('[EngineScheduler] Motor detenido.');
    return { ok: true, message: 'Motor detenido.', state: this.state };
  }

  /**
   * Obtiene un snapshot de mercado resiliente usando el broker activo o el proveedor de datos unificado.
   */
  private async fetchMarketSnapshot(symbol: string): Promise<MarketStateSnapshot> {
    // 1. Intentar con el broker activo configurado
    try {
      if (this.broker && typeof this.broker.getTicker === 'function') {
        const t = await this.broker.getTicker(symbol);
        if (t && t.price > 0) {
          return {
            symbol: t.symbol || symbol,
            price: t.price,
            volume24h: t.volume24h,
            high24h: t.high24h,
            low24h: t.low24h,
            timestamp: t.timestamp || Date.now(),
          };
        }
      }
    } catch (brokerErr: any) {
      console.warn(`[EngineScheduler] Broker getTicker falló (${brokerErr.message}). Probando MarketDataFactory...`);
    }

    // 2. Usar proveedor centralizado del exchange activo
    try {
      const provider = MarketDataFactory.getProvider();
      const unified = await provider.getTicker(symbol);
      if (unified && unified.price > 0) {
        return {
          symbol,
          price: unified.price,
          volume24h: unified.volume24h,
          high24h: unified.high24h,
          low24h: unified.low24h,
          timestamp: unified.metadata.timestamp,
        };
      }
    } catch (providerErr: any) {
      console.error(`[EngineScheduler] Proveedor unificado getTicker falló (${providerErr.message}).`);
    }

    throw new Error(`[FAIL CLOSED] Imposible obtener cotización de mercado en vivo para ${symbol} en ningún feed.`);
  }

  /**
   * Garantiza que una posición abierta tenga un Stop Loss real en el exchange.
   * - Sin protección registrada o sin nivel/orden de SL: coloca SL (2×ATR) y TP (4.5×ATR) de emergencia.
   * - Con nivel de SL pero orden verificada como desaparecida (modo real): vuelve a colocar el SL a ese nivel.
   * Si falla, se reintenta en el siguiente ciclo; el monitor de software (checkTrigger) sigue como respaldo.
   */
  private async ensureExchangeStopLoss(
    protection: PositionProtection | null,
    currentPos: { size: number; entryPrice?: number; holdSide?: string },
    marketPrice: number,
    atr?: number
  ): Promise<void> {
    const protectionManager = PositionProtectionManager.getInstance();
    const size = Math.abs(currentPos.size);
    if (!(size > 0) || !(marketPrice > 0)) return;

    const hasSlLevel = !!protection && protection.stopLoss > 0;
    const hasSlOrder = !!protection?.slOrderId;
    const isReal = typeof (this.broker as any).isReal === 'function' && (this.broker as any).isReal();

    if (hasSlLevel && hasSlOrder) {
      if (isReal && protection!.slStatus === 'CANCELLED') {
        await this.logCycle(
          'ERROR',
          `[PROTECCIÓN] Orden de Stop Loss de ${this.symbol} no encontrada en el exchange. Re-colocando a $${protection!.stopLoss}.`
        );
        await protectionManager.syncStopLossToExchange(this.symbol, this.broker, size, { force: true });
      }
      return;
    }

    const broker: any = this.broker;
    if (typeof broker.setupProtectiveOrders !== 'function') return;

    const isLong = (currentPos.holdSide || '').toLowerCase() !== 'short';
    const entry = currentPos.entryPrice && currentPos.entryPrice > 0 ? currentPos.entryPrice : marketPrice;
    // Mismo criterio que RiskManager: ATR del TechnicalAnalyst o 1.5% del precio si no hay indicador.
    const atrVal = atr && atr > 0 ? atr : marketPrice * 0.015;
    // El SL se ancla al peor de (entrada, precio actual) para que no nazca ya cruzado.
    const stopLoss = hasSlLevel
      ? protection!.stopLoss
      : isLong
        ? Math.min(entry, marketPrice) - 2 * atrVal
        : Math.max(entry, marketPrice) + 2 * atrVal;
    const rawTp = isLong ? entry + 4.5 * atrVal : entry - 4.5 * atrVal;
    const tpStillAhead = isLong ? rawTp > marketPrice : rawTp < marketPrice;
    const takeProfit = protection && protection.takeProfit > 0 ? protection.takeProfit : tpStillAhead ? rawTp : 0;

    await this.logCycle(
      'ERROR',
      `[PROTECCIÓN DE EMERGENCIA] Posición ${isLong ? 'LONG' : 'SHORT'} ${size} en ${this.symbol} sin Stop Loss en el exchange. ` +
      `Colocando SL $${stopLoss.toFixed(2)}${takeProfit > 0 ? ` / TP $${takeProfit.toFixed(2)}` : ''}.`
    );

    const clientOid = `orphan_${Date.now()}`;
    let result: any;
    try {
      result = await broker.setupProtectiveOrders({
        symbol: this.symbol,
        side: isLong ? 'BUY' : 'SELL',
        contracts: size,
        stopLoss,
        takeProfit,
        clientOid
      });
    } catch (err: any) {
      await this.logCycle('ERROR', `[PROTECCIÓN DE EMERGENCIA] Fallo al colocar protección: ${err.message || err}. Reintento en el próximo ciclo.`);
      return;
    }

    if (!result?.slOrderId) {
      await this.logCycle(
        'ERROR',
        `[PROTECCIÓN DE EMERGENCIA] El exchange no aceptó el Stop Loss (${result?.error || 'sin detalle'}). Reintento en el próximo ciclo.`
      );
      return;
    }

    let positionId: number | string = protection?.positionId ?? clientOid;
    if (!protection) {
      try {
        const exchangeId = broker.exchangeId || 'kraken';
        const rows = await db
          .select()
          .from(positions)
          .where(and(eq(positions.symbol, this.symbol), eq(positions.exchange, exchangeId), eq(positions.status, 'OPEN')))
          .limit(1);
        if (rows.length > 0) positionId = rows[0].id;
      } catch {}
    }

    await protectionManager.registerProtection({
      positionId,
      exchange: broker.exchangeId || 'kraken',
      symbol: this.symbol,
      side: isLong ? 'LONG' : 'SHORT',
      entryPrice: entry,
      stopLoss: Number(stopLoss.toFixed(2)),
      takeProfit: Number(takeProfit.toFixed(2)),
      calculationMethod: 'ATR_DYNAMIC',
      timestamp: protection?.timestamp ?? Date.now(),
      status: result.status,
      lastValidated: Date.now(),
      slOrderId: result.slOrderId,
      tpOrderId: result.tpOrderId,
      ladderStage: protection?.ladderStage,
      initialStopLoss: protection?.initialStopLoss,
      inferredProfitLock: protection?.inferredProfitLock
    });
  }

  /**
   * Un ciclo completo: dato de mercado -> agentes -> decisión -> despacho de orden si procede.
   */
  private async runCycle(): Promise<void> {
    if (this.state !== 'TRADING') {
      console.warn(`[EngineScheduler] Intento de ejecutar ciclo con motor fuera de estado TRADING (Estado actual: ${this.state}). Omitiendo.`);
      return;
    }

    if (this.cycleInProgress) {
      console.warn('[EngineScheduler] Ciclo anterior aún en curso. Se omite este disparo.');
      return;
    }
    this.cycleInProgress = true;
    const cycleStart = Date.now();
    const cycleId = `cycle_${Date.now()}`;

    try {
      const marketTick = await this.fetchMarketSnapshot(this.symbol);

      // 0. Monitor Unificado de Protección de Posición (Fuente única de verdad: ATR de RiskManager)
      try {
        const currentPos = await this.broker.getPosition(this.symbol);
        if (currentPos && Math.abs(currentPos.size) > 0.00001) {
          const protectionManager = PositionProtectionManager.getInstance();

          // Validar el estado de protección oficial
          const protection = await protectionManager.validatePositionProtection(this.symbol, this.broker);

          // Evaluación P3 del Ladder de Parciales, Breakeven + Fees, Chandelier Trailing y Time-Stop 90m
          const prevSnap = this.blackboard.getSnapshot(this.symbol, this.timeframe);
          const currentAtr = prevSnap.assessments['TechnicalAnalyst']?.value?.data?.indicadores?.atr;

          // Red de seguridad: posición en el exchange sin Stop Loss real (Post-Only ejecutada tras declararse
          // cancelada, posición recuperada al arrancar, o SL desaparecido). Se coloca protección inmediata.
          await this.ensureExchangeStopLoss(protection, currentPos, marketTick.price, currentAtr);

          const ladder = protectionManager.evaluateLadderStep(
            this.symbol,
            marketTick.price,
            Date.now(),
            currentAtr,
            currentPos.size
          );

          // Guardar extremos y máximo R favorable para que un reinicio no reinicie el trailing.
          await protectionManager.persistTracking(this.symbol);

          let positionClosedByLadder = false;
          if (ladder.action === 'TIME_STOP_90M' || ladder.action === 'MAX_HOLD') {
            const timeCloseReason = ladder.action === 'MAX_HOLD' ? 'MAX_HOLD_12H' : 'TIME_STOP_90M';
            const timeCloseTag = ladder.action === 'MAX_HOLD' ? 'MAX HOLD' : 'P3 TIME-STOP 90M';
            console.warn(`[EngineScheduler] [${timeCloseTag}] ${ladder.reason}. Intentando cierre Maker Post-Only...`);
            const closeSide = currentPos.holdSide?.toLowerCase() === 'short' ? 'BUY' : 'SELL';
            const absSize = Math.abs(currentPos.size);
            const isBaseUnits = absSize > 0 && absSize < 1;
            const makerCloseRes = await this.broker.executeOrder({
              simbolo: this.symbol,
              temporalidad: this.timeframe,
              lado: closeSide,
              tipo: 'LIMIT',
              precioLimite: marketTick.price,
              postOnly: true,
              reduceOnly: true,
              executionMode: 'MAKER',
              tamano: absSize,
              tamanoEnBase: isBaseUnits,
              closeReason: timeCloseReason,
              clientOid: `${ladder.action === 'MAX_HOLD' ? 'maxhold' : 'timestop'}_${cycleId}`,
              timestamp: Date.now(),
            });
            if (!makerCloseRes.exitoso) {
              console.warn(`[EngineScheduler] [${timeCloseTag}] Cierre Maker no ejecutado (${makerCloseRes.error || 'TIMEOUT'}). Cerrando a mercado...`);
              await this.broker.closePosition(this.symbol, timeCloseReason);
            } else {
              // En modo real, una orden reduce-only no se registra en DB al ejecutarse: registrar aquí el cierre.
              const brokerAny: any = this.broker;
              if (typeof brokerAny.persistRealClose === 'function' && brokerAny.isReal?.()) {
                try {
                  await brokerAny.persistRealClose(this.symbol, {
                    closeReason: timeCloseReason,
                    fallbackExitPrice: makerCloseRes.precioEjecutado || marketTick.price,
                    fallbackExitFeeRate: 0.0002,
                  });
                } catch (persistErr: any) {
                  console.warn(`[EngineScheduler] Aviso al registrar cierre ${timeCloseReason}: ${persistErr.message || persistErr}`);
                }
              }
            }
            await protectionManager.onPositionClosed(this.symbol, this.broker, true);
            await CooldownManager.getInstance().recordFullClosure({
              exchange: this.broker.exchangeId || 'kraken',
              symbol: this.symbol,
              closeReason: timeCloseReason,
              closedAt: Date.now()
            });
            await this.logCycle('WARN', `[${timeCloseTag}] ${ladder.reason} Cooldown 15m iniciado.`);
            positionClosedByLadder = true;
          } else if (ladder.action === 'PARTIAL_1R' || ladder.action === 'PARTIAL_2R') {
            const partialSize = ladder.partialContracts ?? 0;
            if (partialSize > 0) {
              const closeSide = currentPos.holdSide?.toLowerCase() === 'short' ? 'BUY' : 'SELL';
              const isBaseUnits = Math.abs(currentPos.size) > 0 && Math.abs(currentPos.size) < 1;
              const partialRes = await this.broker.executeOrder({
                simbolo: this.symbol,
                temporalidad: this.timeframe,
                lado: closeSide,
                tipo: 'LIMIT',
                precioLimite: marketTick.price,
                postOnly: true,
                reduceOnly: true,
                executionMode: 'MAKER',
                tamano: partialSize,
                tamanoEnBase: isBaseUnits,
                closeReason: 'PARTIAL_CLOSE',
                clientOid: `ladder_${ladder.action.toLowerCase()}_${cycleId}`,
                timestamp: Date.now(),
              });
              if (partialRes.exitoso && ladder.newStopLoss) {
                const remContracts = isBaseUnits
                  ? Math.max(0.0001, Number((Math.abs(currentPos.size) - partialSize).toFixed(4)))
                  : Math.max(1, currentPos.size - partialSize);
                await protectionManager.updateStopLoss(this.symbol, ladder.newStopLoss, ladder.stage, remContracts);
                await protectionManager.syncStopLossToExchange(this.symbol, this.broker, remContracts);
                await this.logCycle('INFO', `[P3 LADDER ${ladder.action}] ${ladder.reason}`);
              }
            } else if (ladder.newStopLoss) {
              await protectionManager.updateStopLoss(this.symbol, ladder.newStopLoss, ladder.stage);
              await protectionManager.syncStopLossToExchange(this.symbol, this.broker, currentPos.size);
              await this.logCycle('INFO', `[P3 LADDER ${ladder.action}] ${ladder.reason}`);
            }
          } else if (ladder.action === 'CHANDELIER_TRAIL' && ladder.newStopLoss) {
            await protectionManager.updateStopLoss(this.symbol, ladder.newStopLoss, ladder.stage);
            await protectionManager.syncStopLossToExchange(this.symbol, this.broker, currentPos.size);
            console.log(`[EngineScheduler] [P3 CHANDELIER] ${ladder.reason}`);
          }

          // Verificar si el precio de mercado ha alcanzado el Stop Loss o Take Profit oficial de ATR
          const triggerCheck = positionClosedByLadder
            ? { triggered: false }
            : protectionManager.checkTrigger(this.symbol, marketTick.price);

          if (triggerCheck.triggered && triggerCheck.reason) {
            const isTP = triggerCheck.reason === 'TAKE_PROFIT';
            const logType = isTP ? 'INFO' : 'WARN';
            const prefix = isTP ? '[TAKE PROFIT OFICIAL ATR ALCANZADO]' : '[STOP LOSS OFICIAL ATR ALCANZADO]';

            console.log(
              `[EngineScheduler] ${prefix} Nivel objetivo: $${triggerCheck.targetPrice} | Precio mercado: $${triggerCheck.executedPrice}. Ejecutando cierre ordenado...`
            );

            await this.broker.closePosition(this.symbol, triggerCheck.reason);
            await protectionManager.onPositionClosed(this.symbol, this.broker);
            await CooldownManager.getInstance().recordFullClosure({
              exchange: this.broker.exchangeId || 'kraken',
              symbol: this.symbol,
              closeReason: triggerCheck.reason,
              closedAt: Date.now()
            });

            await this.logCycle(
              logType,
              `${prefix} Posición en ${this.symbol} cerrada a $${triggerCheck.executedPrice} USD (Nivel ATR: $${triggerCheck.targetPrice} USD). Cooldown obligatorio de 15m activado.`
            );
          }
        } else {
          // El exchange confirma que no hay posición abierta (FLAT).
          // Si PositionProtectionManager conserva un registro en memoria (ej. SL o TP ejecutado directamente en el exchange),
          // purgarlo y reconciliar cualquier posición/trade OPEN en PostgreSQL para evitar bloqueos UNPROTECTED falsos.
          const protectionManager = PositionProtectionManager.getInstance();
          const staleProtection = protectionManager.getProtection(this.symbol);
          const exchangeId = this.broker.exchangeId || 'kraken';

          if (staleProtection) {
            console.warn(
              `[EngineScheduler] [EXTERNAL EXCHANGE CLOSURE] Posición ${this.symbol} cerrada en ${exchangeId} (SL/TP ejecutado en exchange). Purgando protección residual y reconciliando DB...`
            );
            await protectionManager.onPositionClosed(this.symbol, this.broker, true);
          }

          try {
            const openDbPositions = await db
              .select()
              .from(positions)
              .where(
                and(
                  eq(positions.symbol, this.symbol),
                  eq(positions.exchange, exchangeId),
                  eq(positions.status, 'OPEN')
                )
              );

            const brokerAny: any = this.broker;
            const useExchangeFills =
              openDbPositions.length > 0 &&
              typeof brokerAny.persistRealClose === 'function' &&
              typeof brokerAny.isReal === 'function' &&
              brokerAny.isReal();

            if (useExchangeFills) {
              // Modo real: PnL con el precio y el tipo (maker/taker) de los fills reales, y motivo según la orden que cerró.
              const closures: Array<{ positionId: number; netPnl: number; closeReason: string }> = [];
              await brokerAny.persistRealClose(this.symbol, {
                closeReason: 'EXTERNAL_EXCHANGE_CLOSE',
                preferInferredReason: true,
                fallbackExitPrice: marketTick.price,
                fallbackExitFeeRate: 0.0005,
                protectiveIds: { slOrderId: staleProtection?.slOrderId, tpOrderId: staleProtection?.tpOrderId },
                onTx: async (_tx: any, info: { positionId: number; netPnl: number; closeReason: string }) => {
                  closures.push(info);
                },
              });
              for (const c of closures) {
                await CooldownManager.getInstance().recordFullClosure({
                  exchange: exchangeId,
                  symbol: this.symbol,
                  positionId: c.positionId,
                  closeReason: c.closeReason,
                  closedAt: Date.now()
                });
                await this.logCycle(
                  'INFO',
                  `[RECONCILIACIÓN AUTOMÁTICA] Posición #${c.positionId} cerrada en ${exchangeId} (${c.closeReason}, neto ${c.netPnl} USD según fills reales). Protección limpiada y cohorte actualizada.`
                );
              }
            } else if (openDbPositions.length > 0) {
              const activeCohortId = ExperimentCohortManager.getActiveCohortId();
              for (const openPos of openDbPositions) {
                const entryPx = Number(openPos.entryPrice || 0);
                const qty = Number(openPos.quantity || 0);
                const exitPx = marketTick.price;
                const isLong = String(openPos.side || '').toUpperCase() === 'LONG';
                const grossPnl = entryPx > 0 && qty > 0
                  ? Number(((isLong ? exitPx - entryPx : entryPx - exitPx) * qty).toFixed(4))
                  : 0;
                const nominal = qty * exitPx;
                const fee = Number((nominal * 0.0005).toFixed(4));
                const netPnl = Number((grossPnl - fee).toFixed(4));

                let closeReason = 'EXTERNAL_EXCHANGE_CLOSE';
                if (staleProtection) {
                  if (isLong) {
                    closeReason = exitPx >= (staleProtection.takeProfit || Infinity) * 0.998 ? 'TAKE_PROFIT' : 'STOP_LOSS';
                  } else {
                    closeReason = exitPx <= (staleProtection.takeProfit || 0) * 1.002 ? 'TAKE_PROFIT' : 'STOP_LOSS';
                  }
                }

                await db.transaction(async (tx) => {
                  await tx
                    .update(positions)
                    .set({
                      status: 'CLOSED',
                      exitPrice: exitPx.toString(),
                      realizedPnl: (Number(openPos.realizedPnl || 0) + netPnl).toFixed(4),
                      closeReason,
                      closedAt: new Date(),
                      updatedAt: new Date()
                    })
                    .where(eq(positions.id, openPos.id));

                  await tx
                    .update(trades)
                    .set({
                      status: 'CLOSED',
                      exitPrice: exitPx.toString(),
                      grossPnl: grossPnl.toString(),
                      fee: fee.toString(),
                      netPnl: netPnl.toString(),
                      pnl: netPnl.toString(),
                      closeReason,
                      exitTime: new Date()
                    })
                    .where(and(eq(trades.positionId, openPos.id), eq(trades.status, 'OPEN')));

                  await ExperimentCohortManager.recordTradeCloseTx(tx, {
                    cohortId: activeCohortId,
                    netPnlUsd: netPnl,
                    nominalUsd: nominal,
                    feeUsd: fee
                  });
                });

                await CooldownManager.getInstance().recordFullClosure({
                  exchange: exchangeId,
                  symbol: this.symbol,
                  positionId: openPos.id,
                  closeReason,
                  closedAt: Date.now()
                });

                await this.logCycle(
                  'INFO',
                  `[RECONCILIACIÓN AUTOMÁTICA] Posición #${openPos.id} (${openPos.side}) cerrada en ${exchangeId} (${closeReason} @ ~$${exitPx}). Protección limpiada y cohorte actualizada.`
                );
              }
            } else if (staleProtection) {
              await CooldownManager.getInstance().recordFullClosure({
                exchange: exchangeId,
                symbol: this.symbol,
                positionId: typeof staleProtection.positionId === 'number' ? staleProtection.positionId : null,
                closeReason: 'EXTERNAL_EXCHANGE_CLOSE',
                closedAt: Date.now()
              });
            }
          } catch (dbSyncErr: any) {
            console.warn(`[EngineScheduler] Aviso al reconciliar cierre externo en DB: ${dbSyncErr.message || dbSyncErr}`);
          }
        }
      } catch (posCheckErr: any) {
        console.warn(`[EngineScheduler] Aviso en monitor unificado de protección: ${posCheckErr.message || posCheckErr}`);
      }

      // 1. Ejecutar el pipeline real de agentes (NUNCA se detiene durante el cooldown)
      await this.orchestrator.triggerWorkflow(this.symbol, this.timeframe, marketTick, cycleId);

      // 2. Leer el resultado del RiskManager desde el Blackboard
      const snapshot = this.blackboard.getSnapshot(this.symbol, this.timeframe);
      const riskAssessment = snapshot.assessments['RiskManager'];

      if (!riskAssessment || !riskAssessment.value) {
        await this.logCycle('WARN', 'RiskManager no produjo ningún assessment en este ciclo. No se despacha ninguna orden.');
        this.totalCycles += 1;
        this.lastCycleAt = Date.now();
        return;
      }

      const riskOutput = riskAssessment.value.data as RiskManagerAnalystOutput;
      const exchangeId = this.broker?.exchangeId || 'kraken';
      const cooldownStatus = CooldownManager.getInstance().getCooldownStatus(exchangeId, this.symbol);
      const supervisorSlot = snapshot.assessments['Supervisor'];
      const agentSignalsSummary = Object.fromEntries(
        Object.entries(snapshot.assessments).map(([k, v]) => [
          k,
          v?.value ? { score: v.value.score, confidence: v.value.confidence } : null
        ])
      );

      // P1 — Gate anti-flip: alimentar el histórico de score del Supervisor (por vela de 15m)
      // que el FlipGuard usa para exigir 2 cierres consecutivos en sentido opuesto.
      if (supervisorSlot?.value?.score !== undefined) {
        FlipGuard.getInstance().recordScore(this.symbol, supervisorSlot.value.score, Date.now());
      }

      // 3. Despachar SOLO si el firewall de riesgo lo autoriza (OrderRouter aplicará cooldown e idempotencia).
      if (riskOutput.safe_to_operate) {
        const resultado = await this.orderRouter.dispatchOrder(riskOutput, 10, cycleId);
        if (
          resultado.error !== 'COOLDOWN_ACTIVE' &&
          resultado.error !== 'STALE_PRE_COOLDOWN_SIGNAL' &&
          resultado.error !== 'FLIP_GUARD_BLOCKED'
        ) {
          this.totalDispatches += 1;
        }
        await this.logCycle(
          resultado.exitoso ? 'INFO' : 'WARN',
          `[${experimentPhaseLabel()}] Despacho ${resultado.exitoso ? 'EXITOSO' : 'BLOQUEADO/RECHAZADO'}: ${resultado.mensajeRespuesta}`,
          {
            experimentPhase: experimentPhaseLabel(),
            resultado,
            riskOutput,
            supervisorDecision: supervisorSlot?.value?.data?.final_decision || null,
            supervisorScore: supervisorSlot?.value?.score ?? null,
            agentSignals: agentSignalsSummary,
            cooldownStatus,
          }
        );
      } else {
        await this.logCycle(
          'DEBUG',
          `[${experimentPhaseLabel()}] RiskManager bloqueó la operación: ${riskOutput.rejection_reason || 'sin razón especificada'}.`,
          {
            experimentPhase: experimentPhaseLabel(),
            riskOutput,
            supervisorDecision: supervisorSlot?.value?.data?.final_decision || null,
            supervisorScore: supervisorSlot?.value?.score ?? null,
            agentSignals: agentSignalsSummary,
            cooldownStatus,
          }
        );
      }

      this.totalCycles += 1;
      this.lastCycleAt = Date.now();
      this.lastCycleError = null;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.lastCycleError = msg;
      console.error(`[EngineScheduler] Error durante el ciclo:`, msg);
      await this.logCycle('ERROR', `Fallo en el ciclo del motor: ${msg}`);
    } finally {
      this.cycleInProgress = false;
      console.log(`[EngineScheduler] Ciclo completado en ${Date.now() - cycleStart}ms.`);
    }
  }

  private async logCycle(level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG', message: string, payload: any = null): Promise<void> {
    try {
      await db.insert(auditLogs).values({
        level,
        agentName: 'EngineScheduler',
        message,
        payload: payload ? JSON.parse(JSON.stringify(payload)) : null,
      });
    } catch (dbError) {
      console.error('[EngineScheduler] Fallo escribiendo audit log:', dbError);
      console.log(`[${level}] [EngineScheduler] ${message}`);
    }
  }
}

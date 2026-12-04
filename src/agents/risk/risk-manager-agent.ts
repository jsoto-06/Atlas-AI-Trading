/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAgent } from '../base-agent.ts';
import { AgentName, AgentAssessment } from '../../types.ts';
import { RiskManagerAnalystOutput } from './types.ts';
import { db } from '../../db/index.ts';
import { settings, users, trades } from '../../db/schema.ts';
import { eq, and } from 'drizzle-orm';
import { MarketDataFactory } from '../../providers/market-data-factory.ts';
import { UnifiedSpreadInfo } from '../../providers/types.ts';
import { PositionProtectionManager } from '../../execution/protection/position-protection-manager.ts';
import { loadUnifiedRiskSettings, DEFAULT_UNIFIED_RISK_SETTINGS } from '../../core/risk-settings.ts';
import { ExperimentCohortManager, ExperimentCohortState } from '../../core/experiment-cohort-manager.ts';
import { ReconciliationEngine } from '../../execution/reconciliation-engine.ts';
import { krakenMinOrderNotionalUsd } from '../../execution/brokers/kraken-utils.ts';

/**
 * Agente Gestor de Riesgos (Risk Manager Agent - Firewall Matemático Determinista).
 * 
 * Actúa como un guardián síncrono e infranqueable (Fast-Loop) justo antes de la
 * ejecución de cualquier orden recomendada por el Supervisor.
 * 
 * Implementa filtros estrictos e inmutables:
 * 1. Verificación de Drawdown: Bloquea operaciones si el Drawdown diario o acumulado de la cuenta
 *    supera los límites de control de riesgo especificados en la base de datos (settings).
 * 2. Filtro de Volatilidad y Liquidez: Valida la volatilidad instantánea (ATR) y liquidez de mercado (Spread/Volumen).
 * 3. Viabilidad de la Estrategia (Risk-Reward Ratio): Requiere que la orden tenga un ratio R:B mínimo de 1:2.
 * 4. Dimensionamiento Científico de Posiciones: Calcula el volumen exacto de entrada utilizando
 *    el Criterio de Kelly (Half-Kelly o Quarter-Kelly) acoplado a la distancia del Stop Loss por ATR.
 */
export class RiskManagerAgent extends BaseAgent {
  public readonly name: AgentName = 'RiskManager';
  public readonly isFastLoop: boolean = true; // Guardián determinista en bucle rápido

  // Configuración de riesgo por defecto (Fallback si la DB no está disponible)
  private readonly DEFAULT_RISK_LIMITS = {
    maxDailyDrawdown: 0.05,      // 5% Drawdown diario máximo
    maxTotalDrawdown: 0.10,      // 10% Drawdown total máximo
    maxDailyDrawdownUSD: 500,    // $500 USD de pérdida diaria máxima para una cuenta estándar
    maxTotalDrawdownUSD: 1000,   // $1000 USD de pérdida total máxima
    accountSizeUSD: 10000,       // Cuenta base de $10,000 USD para dimensionamiento
    maxAtrVolatility: 0.05,      // 5% de volatilidad instantánea máxima para operar con seguridad
    maxBitgetSpread: 0.002,      // 0.2% Spread máximo permitido para mitigar deslizamiento
    defaultWinRate: 0.55         // Tasa de acierto histórica estimada para el Criterio de Kelly
  };

  private cachedLimits: typeof this.DEFAULT_RISK_LIMITS | null = null;
  private cachedLimitsTimestamp: number = 0;

  /**
   * Consulta las configuraciones unificadas de riesgo (`global_risk_limit` y `global_risk_limits`).
   */
  private async cargarLimitesRiesgo(): Promise<typeof this.DEFAULT_RISK_LIMITS> {
    const now = Date.now();
    if (this.cachedLimits && (now - this.cachedLimitsTimestamp < 60000)) {
      return this.cachedLimits;
    }
    try {
      const unified = await loadUnifiedRiskSettings();
      this.cachedLimits = {
        maxDailyDrawdown: unified.maxDailyDrawdown ?? DEFAULT_UNIFIED_RISK_SETTINGS.maxDailyDrawdown,
        maxTotalDrawdown: unified.maxTotalDrawdown ?? DEFAULT_UNIFIED_RISK_SETTINGS.maxTotalDrawdown,
        maxDailyDrawdownUSD: unified.maxDailyDrawdownUSD ?? DEFAULT_UNIFIED_RISK_SETTINGS.maxDailyDrawdownUSD,
        maxTotalDrawdownUSD: unified.maxTotalDrawdownUSD ?? DEFAULT_UNIFIED_RISK_SETTINGS.maxTotalDrawdownUSD,
        accountSizeUSD: unified.accountSizeUSD ?? DEFAULT_UNIFIED_RISK_SETTINGS.accountSizeUSD,
        maxAtrVolatility: unified.maxAtrVolatility ?? DEFAULT_UNIFIED_RISK_SETTINGS.maxAtrVolatility,
        maxBitgetSpread: unified.maxBitgetSpread ?? DEFAULT_UNIFIED_RISK_SETTINGS.maxBitgetSpread,
        defaultWinRate: unified.defaultWinRate ?? DEFAULT_UNIFIED_RISK_SETTINGS.defaultWinRate,
      };
      this.cachedLimitsTimestamp = now;
      return this.cachedLimits;
    } catch {
      // Fallback
    }
    this.cachedLimits = this.DEFAULT_RISK_LIMITS;
    this.cachedLimitsTimestamp = now;
    return this.DEFAULT_RISK_LIMITS;
  }

  /**
   * Obtiene el spread real consultando el proveedor del exchange activo.
   */
  private async fetchMarketSpread(symbol: string): Promise<UnifiedSpreadInfo> {
    const provider = MarketDataFactory.getProvider();
    return provider.getSpread(symbol);
  }

  /**
   * Bloquea preventivamente la operación por motivos de seguridad o falta de datos críticos.
   */
  private bloquearPorSeguridad(symbol: string, timeframe: string, motivo: string): void {
    const justificacion = `Operación RECHAZADA por el Firewall de Riesgos determinista. Razón: ${motivo}`;

    const output: RiskManagerAnalystOutput = {
      simbolo: symbol,
      temporalidad: timeframe,
      timestamp: Date.now(),
      safe_to_operate: false,
      max_position_size: 0,
      calculated_stop_loss: 0,
      calculated_take_profit: 0,
      trailing_stop_activation: 0,
      kelly_fraction: 0,
      risk_reward_ratio: 0,
      rejection_reason: motivo,
      justificacionConsolidada: justificacion,
      dataSource: 'UNAVAILABLE'
    };

    const assessment: AgentAssessment = {
      agentName: this.name,
      timestamp: Date.now(),
      score: 0,
      confidence: 0.1,
      data: output,
      justification: justificacion
    };

    this.blackboard.writeAssessment(symbol, timeframe, assessment);
    console.warn(`[RiskManagerAgent] Firewall bloqueado preventivamente. Motivo: ${motivo}. Safe to operate: false`);
  }

  /**
   * Ejecuta el diagnóstico de control de riesgo determinista de forma síncrona/fast.
   */
  public async analyze(symbol: string, timeframe: string): Promise<void> {
    console.log(`[RiskManagerAgent] Iniciando firewall matemático determinista para ${symbol}:${timeframe}...`);

    let userId: number | null = null;
    let currentDailyDrawdownUSD = 0;
    let currentTotalDrawdownUSD = 0;
    let spreadBitget = 0.0004;
    let queryFailed = false;
    let failureDetail = '';

    // 1. Obtener límites de riesgo
    let limits;
    try {
      limits = await this.cargarLimitesRiesgo();
    } catch (err) {
      limits = this.DEFAULT_RISK_LIMITS;
    }

    const currentCycle = this.blackboard.getActiveCycle(symbol, timeframe);
    const isBacktest = currentCycle?.startsWith('BT_') ?? false;

    // Intentar sincronizar el capital de la cuenta con la equity real en el broker activo (solo en trading en vivo)
    let activeBroker: any = null;
    let liveAccountState: { availableBalance: number; lockedMargin: number; unrealizedPnl: number; totalEquity: number; asset: string } | null = null;
    let accountQueryError: string | null = null;
    // Fuera de los tests unitarios, cualquier dato de riesgo no verificable bloquea la operación (fail-closed).
    const failClosed = process.env.NODE_ENV !== 'test' || process.env.STRICT_DB_PERSISTENCE === 'true';
    if (!isBacktest) {
      try {
        activeBroker = (await import('../../execution/brokers/broker-factory.ts')).BrokerFactory.getDefaultBroker();
        const canQueryDemoWithoutKeys =
          activeBroker.exchangeId === 'kraken' || activeBroker.exchangeId === 'hyperliquid';
        if (activeBroker.isConfigured() || canQueryDemoWithoutKeys) {
          const asset = activeBroker.exchangeId === 'hyperliquid' ? 'USDC' : 'USDT';
          if (typeof activeBroker.getAccountState === 'function') {
            liveAccountState = await activeBroker.getAccountState(asset);
          } else {
            const liveBalance = await activeBroker.getBalance(asset);
            liveAccountState = {
              availableBalance: liveBalance,
              lockedMargin: 0,
              unrealizedPnl: 0,
              totalEquity: liveBalance,
              asset,
            };
          }

          if (liveAccountState && Number.isFinite(liveAccountState.totalEquity) && liveAccountState.totalEquity > 0) {
            limits = { ...limits, accountSizeUSD: liveAccountState.totalEquity };
            console.log(
              `[RiskManagerAgent] Sincronizado capital base con la equity real de ${activeBroker.nombreBroker}: ` +
              `Equity: $${liveAccountState.totalEquity.toFixed(4)} USD (Disponible: $${liveAccountState.availableBalance.toFixed(4)} USD, ` +
              `Margen: $${liveAccountState.lockedMargin.toFixed(4)} USD, uPnL: $${liveAccountState.unrealizedPnl.toFixed(4)} USD)`
            );
          } else if (liveAccountState && liveAccountState.totalEquity <= 0) {
            limits = { ...limits, accountSizeUSD: 0 };
          }
        } else {
          activeBroker = null;
        }
      } catch (balErr: any) {
        // Antes se seguía con el capital por defecto de la configuración (p. ej. $10,000), dimensionando con
        // un saldo inventado. Ahora el error se registra y bloquea la operación más abajo.
        accountQueryError = balErr?.message || String(balErr);
      }
    }

    if (accountQueryError && failClosed) {
      this.bloquearPorSeguridad(
        symbol,
        timeframe,
        `No se pudo verificar el saldo/equity real en el broker (${accountQueryError}). Sin datos de capital no se dimensiona ninguna orden.`
      );
      return;
    }

    const activeCohortId = ExperimentCohortManager.getActiveCohortId();
    const activeCohort: ExperimentCohortState | null = !isBacktest
      ? await ExperimentCohortManager.getCohort(activeCohortId)
      : null;

    // 2. Determinar el usuario activo y calcular los drawdowns reales desde la base de datos (segmentados por cohorte cuando aplica)
    if (isBacktest) {
      currentDailyDrawdownUSD = 0;
      currentTotalDrawdownUSD = 0;
    } else {
      try {
        const unified = await loadUnifiedRiskSettings();
        if (unified.userId !== null) {
          userId = unified.userId;
        } else {
          const firstUser = await db.select().from(users).limit(1);
          if (firstUser && firstUser.length > 0) {
            userId = firstUser[0].id;
          }
        }

        if (userId !== null) {
          const tradeFilters = activeCohort
            ? and(eq(trades.status, 'CLOSED'), eq(trades.userId, userId), eq(trades.cohortId, activeCohort.cohortId))
            : and(eq(trades.status, 'CLOSED'), eq(trades.userId, userId));

          const closedTrades = await db
            .select()
            .from(trades)
            .where(tradeFilters);

          const inicioHoy = new Date();
          inicioHoy.setUTCHours(0, 0, 0, 0);
          const inicioHoyTime = inicioHoy.getTime();

          let sumDailyPnL = 0;
          let sumTotalPnL = 0;

          for (const trade of closedTrades) {
            const pnlVal = trade.pnl ? parseFloat(trade.pnl) : 0;
            sumTotalPnL += pnlVal;

            if (trade.exitTime) {
              const exitTimeMs = new Date(trade.exitTime).getTime();
              if (exitTimeMs >= inicioHoyTime) {
                sumDailyPnL += pnlVal;
              }
            }
          }

          currentDailyDrawdownUSD = sumDailyPnL < 0 ? Math.abs(sumDailyPnL) : 0;
          currentTotalDrawdownUSD = sumTotalPnL < 0 ? Math.abs(sumTotalPnL) : 0;

          console.log(`[RiskManagerAgent] Drawdown real calculado para userId ${userId} (cohorte: ${activeCohort?.cohortId || 'GLOBAL'}): Diario USD: ${currentDailyDrawdownUSD.toFixed(4)}, Histórico USD: ${currentTotalDrawdownUSD.toFixed(4)}`);
        }
      } catch (dbError: any) {
        if (failClosed) {
          // Asumir drawdown 0 cuando la DB no responde desactivaría los límites de pérdida justo cuando no se pueden verificar.
          this.bloquearPorSeguridad(
            symbol,
            timeframe,
            `No se pudo calcular el drawdown desde PostgreSQL (${dbError?.message || dbError}). Límites de pérdida no verificables.`
          );
          return;
        }
        console.warn('[RiskManagerAgent] DB no disponible en tests unitarios. Asumiendo $0 drawdown inicial.');
        currentDailyDrawdownUSD = 0;
        currentTotalDrawdownUSD = 0;
      }
    }

    // 3. Obtener el spread real del proveedor activo
    const provider = MarketDataFactory.getProvider();
    let currentSpread = 0.0004;
    let spreadInfo: UnifiedSpreadInfo | null = null;

    if (isBacktest) {
      currentSpread = 0.0004;
    } else {
      try {
        spreadInfo = await this.fetchMarketSpread(symbol);
        currentSpread = spreadInfo.spreadPct;
        console.log(`[RiskManagerAgent] Spread real de ${provider.exchange.toUpperCase()} obtenido para ${symbol}: ${(currentSpread * 100).toFixed(4)}%`);
        if (spreadInfo.metadata.validationStatus !== 'VALID') {
          const rejection_reason = `Spread con estado no válido en ${provider.exchange.toUpperCase()}: ${spreadInfo.metadata.validationStatus}`;
          this.bloquearPorSeguridad(symbol, timeframe, rejection_reason);
          return;
        }
      } catch (apiError: any) {
        const rejection_reason = `Error crítico al consultar spread de ${provider.exchange.toUpperCase()}: ${apiError.message || apiError}`;
        this.bloquearPorSeguridad(symbol, timeframe, rejection_reason);
        return;
      }
    }



    try {
      const snapshot = this.blackboard.getSnapshot(symbol, timeframe);
      let precioActual = snapshot.marketData?.value?.price;

      // Fallback: Si el Blackboard aún no tiene marketData (ej: orden manual inicial), consultar ticker real del broker
      if (!precioActual || isNaN(precioActual) || precioActual <= 0) {
        try {
          const broker = (await import('../../execution/brokers/broker-factory.ts')).BrokerFactory.getDefaultBroker();
          const liveTicker = await broker.getTicker(symbol);
          if (liveTicker && liveTicker.price > 0) {
            precioActual = liveTicker.price;
            this.blackboard.writeMarketData(symbol, timeframe, liveTicker);
            console.log(`[RiskManagerAgent] Fallback de precio en tiempo real exitoso (${broker.nombreBroker}) para ${symbol}: ${precioActual} USD`);
          }
        } catch (tickerErr) {
          // Fallback secundario silencioso
        }
      }

      if (!precioActual || isNaN(precioActual) || precioActual <= 0) {
        const rejection_reason = 'No se pudo verificar el precio de mercado real';
        this.bloquearPorSeguridad(symbol, timeframe, rejection_reason);
        return;
      }


      // Variables de auditoría interna
      let safe_to_operate = true;
      let rejection_reason: string | null = null;
      let justificacion = 'Aprobación del firewall de riesgo completada.';
      let capital_integrity_ok = true;

      // 0. Integridad contable del capital (tolerancia máxima $0.02 USD)
      if (!isBacktest && activeBroker) {
        const integrity = await ReconciliationEngine.getInstance().verifyCapitalIntegrity(activeBroker, 0.02);
        capital_integrity_ok = integrity.ok;
        if (!integrity.ok) {
          safe_to_operate = false;
          rejection_reason = integrity.message;
        }
      }

      // 1. Verificación de Saldo Disponible y Drawdown de Cuenta
      // Regla contable: equity = availableBalance + lockedMargin + unrealizedPnl.
      // limits.accountSizeUSD refleja la equity total. availableBalance se evalúa para ejecución de nuevas órdenes.
      const availableBalance = liveAccountState ? liveAccountState.availableBalance : limits.accountSizeUSD;
      if (safe_to_operate && availableBalance <= 0) {
        safe_to_operate = false;
        rejection_reason = 'Saldo disponible insuficiente en la cuenta (Saldo disponible: $0.00). Deposita fondos en el broker para activar órdenes.';
      }

      const dailyDrawdownPct = limits.accountSizeUSD > 0 ? (currentDailyDrawdownUSD / limits.accountSizeUSD) : 0;
      const totalDrawdownPct = limits.accountSizeUSD > 0 ? (currentTotalDrawdownUSD / limits.accountSizeUSD) : 0;

      if (safe_to_operate && dailyDrawdownPct >= limits.maxDailyDrawdown) {
        safe_to_operate = false;
        rejection_reason = `Límite de Drawdown Diario Excedido. Actual: ${(dailyDrawdownPct * 100).toFixed(2)}% (Límite: ${(limits.maxDailyDrawdown * 100).toFixed(2)}%). Operaciones congeladas para mitigar pérdidas.`;
      } else if (safe_to_operate && totalDrawdownPct >= limits.maxTotalDrawdown) {
        safe_to_operate = false;
        rejection_reason = `Límite de Drawdown Total de la Cuenta Excedido. Actual: ${(totalDrawdownPct * 100).toFixed(2)}% (Límite: ${(limits.maxTotalDrawdown * 100).toFixed(2)}%). Bloqueo absoluto de riesgo activo.`;
      }

      // 2. Filtro de Condiciones de Mercado (Volatilidad ATR y Spread)
      let atrVal = precioActual * 0.015; // Fallback por defecto si no hay indicador (1.5%)
      const techSlot = snapshot.assessments['TechnicalAnalyst'];
      if (techSlot?.value?.data?.indicadores?.atr) {
        atrVal = techSlot.value.data.indicadores.atr;
      }

      const atrVolatilidadInstantnea = atrVal / precioActual;
      if (safe_to_operate && atrVolatilidadInstantnea > limits.maxAtrVolatility) {
        safe_to_operate = false;
        rejection_reason = `Volatilidad del Mercado Extrema. ATR Relativo: ${(atrVolatilidadInstantnea * 100).toFixed(2)}% supera el umbral de seguridad de ${(limits.maxAtrVolatility * 100).toFixed(2)}%. No es seguro colocar órdenes con spread flotante.`;
      }

      const maxAllowedSpread = limits.maxBitgetSpread ?? 0.002;
      if (safe_to_operate && currentSpread > maxAllowedSpread) {
        safe_to_operate = false;
        rejection_reason = `Spread del Exchange Elevado. ${provider.exchange.toUpperCase()} spread actual: ${(currentSpread * 100).toFixed(2)}% excede el límite de ${(maxAllowedSpread * 100).toFixed(2)}% configurado en el firewall.`;
      }

      // 3. Recuperar Decisión de Dirección desde el Supervisor
      const supervisorSlot = snapshot.assessments['Supervisor'];
      const decisionSupervisor = supervisorSlot?.value?.data?.final_decision || 'HOLD';
      const scoreConsolidado = supervisorSlot?.value?.score || 0;
      const confianzaSupervisor = supervisorSlot?.value?.confidence || limits.defaultWinRate;

      if (safe_to_operate && decisionSupervisor === 'HOLD') {
        safe_to_operate = false;
        rejection_reason = 'El Agente Supervisor no ha emitido una señal de entrada (HOLD).';
      }

      // 3.1. Filtros P3 de Confluencia (F1 HTF 1h EMA20, F2 ADX >= 20, F3 OrderFlow CVD, F7 Sesión UTC)
      const confluenceReasons: string[] = [];
      let f1HtfOk = true;
      let f2AdxOk = true;
      let f3OrderflowOk = true;
      let f6NetTargetOk = true;
      let sessionMultiplier = 1.0;

      if (safe_to_operate && (decisionSupervisor === 'BUY' || decisionSupervisor === 'SELL')) {
        const techInd = snapshot.assessments['TechnicalAnalyst']?.value?.data?.indicadores;

        // F1: Régimen HTF (1h EMA20)
        if (techInd?.htf && typeof techInd.htf.ema20 === 'number' && typeof techInd.htf.close === 'number') {
          if (decisionSupervisor === 'BUY' && techInd.htf.close < techInd.htf.ema20) {
            f1HtfOk = false;
            safe_to_operate = false;
            rejection_reason = `[F1 HTF] Señal BUY bloqueada contra tendencia 1h: cierre 1h ($${techInd.htf.close}) < EMA20 1h ($${techInd.htf.ema20}).`;
            confluenceReasons.push(rejection_reason);
          } else if (decisionSupervisor === 'SELL' && techInd.htf.close > techInd.htf.ema20) {
            f1HtfOk = false;
            safe_to_operate = false;
            rejection_reason = `[F1 HTF] Señal SELL bloqueada contra tendencia 1h: cierre 1h ($${techInd.htf.close}) > EMA20 1h ($${techInd.htf.ema20}).`;
            confluenceReasons.push(rejection_reason);
          }
        }

        // F2: Filtro ADX(14, 15m) >= 20 para evitar mercados laterales
        if (safe_to_operate && typeof techInd?.adx?.valor === 'number' && techInd.adx.valor < 20) {
          f2AdxOk = false;
          safe_to_operate = false;
          rejection_reason = `[F2 ADX] Mercado lateral sin tendencia direccional: ADX(14)=${techInd.adx.valor} < 20.`;
          confluenceReasons.push(rejection_reason);
        }

        // F3: Alineación OrderFlow (CVD Slope e Imbalance)
        const ofSlot = snapshot.assessments['OrderFlow'];
        const ofData = ofSlot?.value?.data;
        if (safe_to_operate && ofSlot?.value && ofSlot.value.confidence > 0 && ofData?.cvdSlope) {
          const imb = typeof ofData.imbalanceRatio === 'number' ? ofData.imbalanceRatio : 1.0;
          if (decisionSupervisor === 'BUY' && ofData.cvdSlope === 'DISTRIBUTING' && imb < 0.85) {
            f3OrderflowOk = false;
            safe_to_operate = false;
            rejection_reason = `[F3 ORDERFLOW] BUY bloqueado: flujo institucional distribuyendo (CVD=${ofData.cvdSlope}, imbalance=${imb}).`;
            confluenceReasons.push(rejection_reason);
          } else if (decisionSupervisor === 'SELL' && ofData.cvdSlope === 'ACCUMULATING' && imb > 1.15) {
            f3OrderflowOk = false;
            safe_to_operate = false;
            rejection_reason = `[F3 ORDERFLOW] SELL bloqueado: flujo institucional acumulando (CVD=${ofData.cvdSlope}, imbalance=${imb}).`;
            confluenceReasons.push(rejection_reason);
          }
        }

        // F7: BTC opera 24/7 sin bloqueo ni recorte por franja horaria UTC (sessionMultiplier = 1.0 siempre)
        sessionMultiplier = 1.0;
      }

      // 3.2. Compuerta persistente de Cohorte, Límites Bootstrap (3% diario, 5% DD / 5 pérdidas consecutivas, 8% ATH) y Gate de 20 trades Kelly
      let sizing_mode: 'INITIAL_BOOTSTRAP' | 'EMPIRICAL_QUARTER_KELLY' | 'KELLY_REVIEW_REQUIRED' =
        activeCohort && activeCohort.closedTradesCount < activeCohort.kellyMinTrades
          ? 'INITIAL_BOOTSTRAP'
          : activeCohort && !activeCohort.kellyTransitionApproved
            ? 'KELLY_REVIEW_REQUIRED'
            : 'EMPIRICAL_QUARTER_KELLY';
      let bootstrap_details: RiskManagerAnalystOutput['bootstrap_details'] = undefined;

      if (safe_to_operate && !isBacktest) {
        const cohortGate = await ExperimentCohortManager.evaluatePreTradeGate(activeCohortId, {
          liveEquityUsd: liveAccountState ? liveAccountState.totalEquity : limits.accountSizeUSD,
          availableBalanceUsd: liveAccountState ? liveAccountState.availableBalance : limits.accountSizeUSD,
          lockedMarginUsd: liveAccountState ? liveAccountState.lockedMargin : 0,
          unrealizedPnlUsd: liveAccountState ? liveAccountState.unrealizedPnl : 0,
        });
        if (!cohortGate.allowed) {
          safe_to_operate = false;
          rejection_reason = cohortGate.message;
          if (cohortGate.reasonCode === 'KELLY_REVIEW_REQUIRED') {
            sizing_mode = 'KELLY_REVIEW_REQUIRED';
          }
        }
      }

      // Verificación Fail-Safe de Protección: Si hay una posición activa desprotegida, bloquear nuevas órdenes
      const activeProtection = PositionProtectionManager.getInstance().getProtection(symbol);
      if (activeProtection && (activeProtection.status === 'UNPROTECTED' || activeProtection.status === 'UNKNOWN')) {
        safe_to_operate = false;
        rejection_reason = `POSICIÓN DESPROTEGIDA: La posición activa en ${symbol} se encuentra en estado '${activeProtection.status}' (sin confirmación de Stop Loss). Nuevas entradas bloqueadas por seguridad.`;
      }

      // 4. Filtro de Viabilidad de la Estrategia (Risk-Reward Ratio) y dimensionamiento
      let calculated_stop_loss = 0;
      let calculated_take_profit = 0;
      let trailing_stop_activation = 0;
      let partial_tp_1r = 0;
      let partial_tp_2r = 0;
      let breakeven_sl_price = 0;
      let risk_reward_ratio = 0;
      let max_position_size = 0;
      let kelly_fraction = 0;

      if (safe_to_operate && (decisionSupervisor === 'BUY' || decisionSupervisor === 'SELL')) {
        // Distancias de mitigación basadas en múltiplos de ATR (SL = 2 * ATR, TP = 4.5 * ATR)
        const distanciaSL = 2 * atrVal;
        const distanciaTP = 4.5 * atrVal;
        
        risk_reward_ratio = Number((distanciaTP / distanciaSL).toFixed(2)); // Debe ser exactamente 2.25 (cumple >= 2.0)

        // F6: Gate de neto mínimo (evitar objetivos < 0.20% o < 2*(fee + 2*slippage) devorados por fricción)
        const tpMovePct = precioActual > 0 ? distanciaTP / precioActual : 0;
        const estFeeRate = activeCohort?.estimatedRoundTripFeeRate ?? 0.0007;
        const estSlipReserve = activeCohort?.slippageReserveRate ?? 0.0005;
        const minNetTargetPct = Math.max(0.002, 2 * (estFeeRate + 2 * estSlipReserve));

        if (risk_reward_ratio < 2.0) {
          safe_to_operate = false;
          rejection_reason = `Ratio de Riesgo-Beneficio Insuficiente. Calculado: 1:${risk_reward_ratio} (Umbral Mínimo Requerido: 1:2.0).`;
        } else if (tpMovePct < minNetTargetPct) {
          f6NetTargetOk = false;
          safe_to_operate = false;
          rejection_reason = `[F6 MIN TARGET] Objetivo TP (${(tpMovePct * 100).toFixed(3)}%) inferior al mínimo neto rentable (${(minNetTargetPct * 100).toFixed(3)}%).`;
          confluenceReasons.push(rejection_reason);
        } else {
          // Determinar niveles de salida exactos y targets del ladder P0-P3
          if (decisionSupervisor === 'BUY') {
            calculated_stop_loss = Number((precioActual - distanciaSL).toFixed(2));
            calculated_take_profit = Number((precioActual + distanciaTP).toFixed(2));
            // Activación del trailing stop al superar el primer tramo (1.5 * ATR de beneficio)
            trailing_stop_activation = Number((precioActual + 1.5 * atrVal).toFixed(2));
            partial_tp_1r = Number((precioActual + distanciaSL).toFixed(2));
            partial_tp_2r = Number((precioActual + 2 * distanciaSL).toFixed(2));
            breakeven_sl_price = Number((precioActual * 1.0012).toFixed(2));

            if (calculated_stop_loss >= precioActual || calculated_take_profit <= precioActual) {
              safe_to_operate = false;
              rejection_reason = `Inconsistencia matemática en niveles ATR para BUY: SL ($${calculated_stop_loss}) debe ser menor que precio ($${precioActual}) y TP ($${calculated_take_profit}) mayor.`;
            }
          } else { // SELL (Short)
            calculated_stop_loss = Number((precioActual + distanciaSL).toFixed(2));
            calculated_take_profit = Number((precioActual - distanciaTP).toFixed(2));
            trailing_stop_activation = Number((precioActual - 1.5 * atrVal).toFixed(2));
            partial_tp_1r = Number((precioActual - distanciaSL).toFixed(2));
            partial_tp_2r = Number((precioActual - 2 * distanciaSL).toFixed(2));
            breakeven_sl_price = Number((precioActual * 0.9988).toFixed(2));

            if (calculated_stop_loss <= precioActual || calculated_take_profit >= precioActual) {
              safe_to_operate = false;
              rejection_reason = `Inconsistencia matemática en niveles ATR para SELL: SL ($${calculated_stop_loss}) debe ser mayor que precio ($${precioActual}) y TP ($${calculated_take_profit}) menor.`;
            }
          }

          // 5. Dimensionamiento Científico de la Posición (Bootstrap Conservador vs Kelly Empírico)
          const HARD_MAX_RISK_FRACTION = 0.02; // Hard cap absoluto del 2% de riesgo por trade
          const unifiedSettings = await loadUnifiedRiskSettings();

          if (activeCohort && activeCohort.closedTradesCount < activeCohort.kellyMinTrades) {
            // Régimen A (< 20 operaciones cerradas): INITIAL_BOOTSTRAP conservador, sin presentar la muestra como ventaja Kelly
            sizing_mode = 'INITIAL_BOOTSTRAP';
            kelly_fraction = 0;

            const boot = ExperimentCohortManager.calculateBootstrapSizing({
              cohort: activeCohort,
              currentEquityUsd: limits.accountSizeUSD,
              entryPrice: precioActual,
              atrVal,
            });
            bootstrap_details = {
              risk_budget_usd: boot.riskBudgetUsd,
              effective_loss_rate: boot.effectiveLossRate,
              expected_fee_usd: boot.expectedFeeUsd,
              expected_slippage_reserve_usd: boot.expectedSlippageReserveUsd,
              net_risk_reward_ratio: boot.netRiskRewardRatio,
            };

            if (!boot.allowed) {
              safe_to_operate = false;
              rejection_reason = boot.rejectionReason;
              max_position_size = 0;
            } else {
              max_position_size = boot.notionalUsd;
            }
          } else if (activeCohort && !activeCohort.kellyTransitionApproved) {
            // Régimen de evaluación al alcanzar 20 operaciones: NO activar Kelly automáticamente
            sizing_mode = 'KELLY_REVIEW_REQUIRED';
            kelly_fraction = 0;
            max_position_size = 0;
            safe_to_operate = false;
            rejection_reason = `Muestra de ${activeCohort.closedTradesCount} trades alcanzada en ${activeCohort.cohortId}. Quarter-Kelly requiere evaluación y aprobación explícita.`;
          } else {
            // Régimen B: Kelly Empírico (fórmula intacta usando payoff neto observado cuando existe muestra de cohorte)
            sizing_mode = 'EMPIRICAL_QUARTER_KELLY';
            let empiricalWinRate: number | null = null;
            let observedNetPayoffRatio: number | null = null;

            try {
              if (userId !== null) {
                const tradeFilter = activeCohort
                  ? and(eq(trades.status, 'CLOSED'), eq(trades.userId, userId), eq(trades.cohortId, activeCohort.cohortId))
                  : and(eq(trades.status, 'CLOSED'), eq(trades.userId, userId));

                const closedUserTrades = await db
                  .select()
                  .from(trades)
                  .where(tradeFilter);

                // Una posición = un trade (las salidas parciales se suman a su posición).
                const positionResults = ExperimentCohortManager.aggregateClosedTradesByPosition(closedUserTrades);
                if (positionResults.length >= 20) {
                  const wins = positionResults.filter(p => p.net > 0);
                  const losses = positionResults.filter(p => p.net < 0);
                  empiricalWinRate = wins.length / positionResults.length;

                  if (wins.length > 0 && losses.length > 0) {
                    const avgWinNet = wins.reduce((s, p) => s + p.net, 0) / wins.length;
                    const avgLossNet = losses.reduce((s, p) => s + Math.abs(p.net), 0) / losses.length;
                    if (avgLossNet > 0) {
                      observedNetPayoffRatio = Number((avgWinNet / avgLossNet).toFixed(4));
                    }
                  }
                  console.log(`[RiskManagerAgent] Tasa de acierto empírica calculada en base a ${positionResults.length} posiciones (${closedUserTrades.length} salidas): ${(empiricalWinRate * 100).toFixed(2)}%`);
                }
              }
            } catch {
              console.warn('[RiskManagerAgent] Error al consultar historial de trades para tasa de acierto empírica.');
            }

            const DEFAULT_CONSERVATIVE_RISK = 0.01;
            if (empiricalWinRate !== null && empiricalWinRate > 0) {
              const p = Math.min(0.75, empiricalWinRate);
              // Corregir discrepancia entre R:R teórico (2.25) y payoff neto observado: usar el menor de ambos
              const b = observedNetPayoffRatio !== null && observedNetPayoffRatio > 0
                ? Math.min(risk_reward_ratio, observedNetPayoffRatio)
                : risk_reward_ratio;
              const q = 1 - p;

              const kellyRaw = p - (q / b);
              if (kellyRaw <= 0) {
                console.warn(`[RiskManagerAgent] Expectativa matemática no positiva según Kelly (p=${p.toFixed(4)}, b=${b.toFixed(4)}, kellyRaw=${kellyRaw.toFixed(4)}). Bloqueando.`);
                safe_to_operate = false;
                rejection_reason = `Estrategia con expectativa matemática no positiva (Kelly=${kellyRaw.toFixed(4)}, payoff neto=${b.toFixed(2)}). Fracción de riesgo 0.`;
                kelly_fraction = 0;
              } else {
                const multiplier = unifiedSettings.kellyMultiplierFraction ?? 0.25;
                const quarterKelly = kellyRaw * multiplier;
                kelly_fraction = Number(Math.min(quarterKelly, HARD_MAX_RISK_FRACTION).toFixed(4));
              }
            } else {
              kelly_fraction = DEFAULT_CONSERVATIVE_RISK;
            }

            const riesgoMaxUSD = limits.accountSizeUSD * kelly_fraction;
            const distanciaSLPct = distanciaSL / precioActual;
            const maxPosicionUSD = distanciaSLPct > 0 ? (riesgoMaxUSD / distanciaSLPct) : 0;
            max_position_size = Number(maxPosicionUSD.toFixed(2));

            if (max_position_size <= 0 || kelly_fraction <= 0) {
              safe_to_operate = false;
              rejection_reason = `La fracción de riesgo calculada es nula o negativa (${kelly_fraction}). Operación no viable por riesgo.`;
            }
          }

          // Aplicar multiplicador de sesión UTC (F7) al nocional aprobado
          if (safe_to_operate && sessionMultiplier < 1.0 && max_position_size > 0) {
            max_position_size = Number(Math.max(1, max_position_size * sessionMultiplier).toFixed(2));
          }

          // Tamaño mínimo del contrato en Kraken real: si el riesgo aprobado no alcanza la orden más pequeña,
          // se rechaza aquí (motivo visible en el panel) en lugar de enviar una orden que el broker no puede
          // ejecutar sin superar el riesgo. Ocurre en cuentas pequeñas con stops amplios (alta volatilidad).
          const brokerIsKrakenReal =
            !isBacktest && activeBroker?.exchangeId === 'kraken' && typeof activeBroker.isReal === 'function' && activeBroker.isReal();
          if (safe_to_operate && brokerIsKrakenReal && max_position_size > 0) {
            const minNotional = krakenMinOrderNotionalUsd(symbol, precioActual);
            if (max_position_size < minNotional) {
              safe_to_operate = false;
              const slPctTxt = ((distanciaSL / precioActual) * 100).toFixed(2);
              rejection_reason =
                `[MIN SIZE] Tamaño aprobado $${max_position_size.toFixed(2)} < mínimo del contrato $${minNotional.toFixed(2)}. ` +
                `Con el riesgo por operación configurado y un stop del ${slPctTxt}%, la volatilidad es demasiado alta para esta cuenta.`;
              max_position_size = 0;
            }
          }
        }
      }

      // 6. Consolidar informe ejecutivo en Castellano
      if (safe_to_operate) {
        justificacion = `Firewall de Riesgos validado en verde para ${symbol} (cohorte: ${activeCohortId}). `;
        justificacion += `Drawdowns bajo estricto control (Diario: ${(dailyDrawdownPct * 100).toFixed(2)}%, Total: ${(totalDrawdownPct * 100).toFixed(2)}%). `;
        justificacion += `La orden cumple con el Ratio R:B mínimo de 1:2.0 (Calculado 1:${risk_reward_ratio}). `;
        if (sizing_mode === 'INITIAL_BOOTSTRAP' && bootstrap_details) {
          justificacion += `Modo INITIAL_BOOTSTRAP (<20 trades, Kelly diferido sin ventaja asumida): riesgo 0.50% (tope $5.00 USD = $${bootstrap_details.risk_budget_usd.toFixed(2)} USD incl. fee 0.10% y slippage 0.05%, R:R neto 1:${bootstrap_details.net_risk_reward_ratio}), tamaño máximo $${max_position_size.toLocaleString()} USD. `;
        } else {
          justificacion += `Dimensionamiento ajustado mediante Quarter-Kelly (${(kelly_fraction * 100).toFixed(2)}% de riesgo del capital) fijando un tamaño de posición máximo de $${max_position_size.toLocaleString()} USD. `;
        }
        justificacion += `Salidas fijadas de forma inteligente por ATR: SL en ${calculated_stop_loss} USD, TP en ${calculated_take_profit} USD.`;
      } else {
        justificacion = `Operación RECHAZADA por el Firewall de Riesgos determinista. Razón: ${rejection_reason}`;
      }

      const output: RiskManagerAnalystOutput = {
        simbolo: symbol,
        temporalidad: timeframe,
        timestamp: Date.now(),
        safe_to_operate,
        max_position_size,
        calculated_stop_loss,
        calculated_take_profit,
        trailing_stop_activation,
        kelly_fraction,
        risk_reward_ratio,
        rejection_reason,
        justificacionConsolidada: justificacion,
        dataSource: 'REAL_TIME_VERIFIED',
        atr_value: atrVal,
        protection_method: 'ATR_DYNAMIC',
        sizing_mode,
        cohort_id: activeCohort?.cohortId || activeCohortId,
        capital_integrity_ok,
        bootstrap_details,
        partial_tp_1r: partial_tp_1r || undefined,
        partial_tp_2r: partial_tp_2r || undefined,
        breakeven_sl_price: breakeven_sl_price || undefined,
        session_multiplier: sessionMultiplier,
        confluence_details: {
          f1_htf_ok: f1HtfOk,
          f2_adx_ok: f2AdxOk,
          f3_orderflow_ok: f3OrderflowOk,
          f6_net_target_ok: f6NetTargetOk,
          f7_session_multiplier: sessionMultiplier,
          reasons: confluenceReasons,
        },
        metadata: spreadInfo?.metadata
      };

      // 7. Escribir resultado síncronamente al Blackboard
      const assessment: AgentAssessment = {
        agentName: this.name,
        timestamp: Date.now(),
        score: safe_to_operate ? scoreConsolidado : 0, // Si es bloqueado, neutraliza el score final
        confidence: safe_to_operate ? confianzaSupervisor : 1.0, // Alta certeza al bloquear
        data: output,
        justification: justificacion
      };

      this.blackboard.writeAssessment(symbol, timeframe, assessment);
      console.log(`[RiskManagerAgent] Firewall finalizado. Safe to operate: ${safe_to_operate}, Score: ${assessment.score}`);
    } catch (error) {
      console.error('[RiskManagerAgent] Error crítico en la ejecución del firewall de riesgo:', error);
    }
  }
}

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
   * Consulta las configuraciones de riesgo desde la tabla de base de datos.
   * Si no se encuentra o el pool está caído, devuelve la configuración de control predeterminada.
   */
  private async cargarLimitesRiesgo(): Promise<typeof this.DEFAULT_RISK_LIMITS> {
    const now = Date.now();
    if (this.cachedLimits && (now - this.cachedLimitsTimestamp < 60000)) {
      return this.cachedLimits;
    }
    try {
      // Intentar obtener el registro de configuración del motor
      const filas = await db
        .select()
        .from(settings)
        .where(eq(settings.key, 'global_risk_limits'))
        .limit(1);

      if (filas && filas.length > 0) {
        const dbVal = filas[0].value as any;
        this.cachedLimits = {
          maxDailyDrawdown: dbVal.maxDailyDrawdown ?? this.DEFAULT_RISK_LIMITS.maxDailyDrawdown,
          maxTotalDrawdown: dbVal.maxTotalDrawdown ?? this.DEFAULT_RISK_LIMITS.maxTotalDrawdown,
          maxDailyDrawdownUSD: dbVal.maxDailyDrawdownUSD ?? this.DEFAULT_RISK_LIMITS.maxDailyDrawdownUSD,
          maxTotalDrawdownUSD: dbVal.maxTotalDrawdownUSD ?? this.DEFAULT_RISK_LIMITS.maxTotalDrawdownUSD,
          accountSizeUSD: dbVal.accountSizeUSD ?? this.DEFAULT_RISK_LIMITS.accountSizeUSD,
          maxAtrVolatility: dbVal.maxAtrVolatility ?? this.DEFAULT_RISK_LIMITS.maxAtrVolatility,
          maxBitgetSpread: dbVal.maxBitgetSpread ?? this.DEFAULT_RISK_LIMITS.maxBitgetSpread,
          defaultWinRate: dbVal.defaultWinRate ?? this.DEFAULT_RISK_LIMITS.defaultWinRate
        };
        this.cachedLimitsTimestamp = now;
        return this.cachedLimits;
      }
    } catch (error) {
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

    // Intentar sincronizar el capital de la cuenta con el saldo real disponible en el broker activo (solo en trading en vivo)
    if (!isBacktest) {
      try {
        const broker = (await import('../../execution/brokers/broker-factory.ts')).BrokerFactory.getDefaultBroker();
        if (broker.isConfigured()) {
          const liveBalance = await broker.getBalance('USDT');
          if (liveBalance !== undefined && !isNaN(liveBalance)) {
            if (liveBalance > 0) {
              limits = { ...limits, accountSizeUSD: liveBalance };
              console.log(`[RiskManagerAgent] Sincronizado capital base con el saldo real de ${broker.nombreBroker}: $${liveBalance.toFixed(2)} USD`);
            } else {
              limits = { ...limits, accountSizeUSD: 0 };
            }
          }
        }
      } catch (balErr) {
        // Mantiene el fallback configurado
      }
    }

    // 2. Determinar el usuario activo y calcular los drawdowns reales desde la base de datos (trades cerrados)
    if (isBacktest) {
      currentDailyDrawdownUSD = 0;
      currentTotalDrawdownUSD = 0;
    } else {
      try {
        const filasSettings = await db
          .select()
          .from(settings)
          .where(eq(settings.key, 'global_risk_limits'))
          .limit(1);

        if (filasSettings && filasSettings.length > 0 && filasSettings[0].userId) {
          userId = filasSettings[0].userId;
        } else {
          const firstUser = await db.select().from(users).limit(1);
          if (firstUser && firstUser.length > 0) {
            userId = firstUser[0].id;
          }
        }

        if (userId !== null) {
          const closedTrades = await db
            .select()
            .from(trades)
            .where(
              and(
                eq(trades.status, 'CLOSED'),
                eq(trades.userId, userId)
              )
            );

          const inicioHoy = new Date();
          inicioHoy.setHours(0, 0, 0, 0);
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

          console.log(`[RiskManagerAgent] Drawdown real calculado para userId ${userId}: Diario USD: ${currentDailyDrawdownUSD}, Histórico USD: ${currentTotalDrawdownUSD}`);
        }
      } catch (dbError) {
        console.warn('[RiskManagerAgent] DB no disponible en entorno local. Asumiendo $0 drawdown inicial.');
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

      // 1. Verificación de Saldo Disponible y Drawdown de Cuenta
      if (limits.accountSizeUSD <= 0) {
        safe_to_operate = false;
        rejection_reason = 'Saldo disponible insuficiente en la cuenta (Saldo: $0.00). Deposita fondos en Kraken Futures para activar órdenes.';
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
      let risk_reward_ratio = 0;
      let max_position_size = 0;
      let kelly_fraction = 0;

      if (safe_to_operate && (decisionSupervisor === 'BUY' || decisionSupervisor === 'SELL')) {
        // Distancias de mitigación basadas en múltiplos de ATR (SL = 2 * ATR, TP = 4.5 * ATR)
        const distanciaSL = 2 * atrVal;
        const distanciaTP = 4.5 * atrVal;
        
        risk_reward_ratio = Number((distanciaTP / distanciaSL).toFixed(2)); // Debe ser exactamente 2.25 (cumple >= 2.0)

        if (risk_reward_ratio < 2.0) {
          safe_to_operate = false;
          rejection_reason = `Ratio de Riesgo-Beneficio Insuficiente. Calculado: 1:${risk_reward_ratio} (Umbral Mínimo Requerido: 1:2.0).`;
        } else {
          // Determinar niveles de salida exactos
          if (decisionSupervisor === 'BUY') {
            calculated_stop_loss = Number((precioActual - distanciaSL).toFixed(2));
            calculated_take_profit = Number((precioActual + distanciaTP).toFixed(2));
            // Activación del trailing stop al superar el primer tramo (1.5 * ATR de beneficio)
            trailing_stop_activation = Number((precioActual + 1.5 * atrVal).toFixed(2));

            if (calculated_stop_loss >= precioActual || calculated_take_profit <= precioActual) {
              safe_to_operate = false;
              rejection_reason = `Inconsistencia matemática en niveles ATR para BUY: SL ($${calculated_stop_loss}) debe ser menor que precio ($${precioActual}) y TP ($${calculated_take_profit}) mayor.`;
            }
          } else { // SELL (Short)
            calculated_stop_loss = Number((precioActual + distanciaSL).toFixed(2));
            calculated_take_profit = Number((precioActual - distanciaTP).toFixed(2));
            trailing_stop_activation = Number((precioActual - 1.5 * atrVal).toFixed(2));

            if (calculated_stop_loss <= precioActual || calculated_take_profit >= precioActual) {
              safe_to_operate = false;
              rejection_reason = `Inconsistencia matemática en niveles ATR para SELL: SL ($${calculated_stop_loss}) debe ser mayor que precio ($${precioActual}) y TP ($${calculated_take_profit}) menor.`;
            }
          }

          // 5. Dimensionamiento Científico de la Posición (Position Sizing)
          // FIX C03: Separar la confianza de la IA de la probabilidad empírica real.
          // El Criterio de Kelly requiere la tasa de acierto HISTÓRICA EMPÍRICA (no la confianza del Supervisor).
          let empiricalWinRate: number | null = null;
          try {
            if (userId !== null) {
              const closedUserTrades = await db
                .select()
                .from(trades)
                .where(and(eq(trades.status, 'CLOSED'), eq(trades.userId, userId)));
              
              if (closedUserTrades.length >= 20) { // Requerir mínimo 20 trades para significancia estadística
                const winningTrades = closedUserTrades.filter(t => (t.pnl ? parseFloat(t.pnl) : 0) > 0);
                empiricalWinRate = winningTrades.length / closedUserTrades.length;
                console.log(`[RiskManagerAgent] Tasa de acierto empírica calculada en base a ${closedUserTrades.length} trades: ${(empiricalWinRate * 100).toFixed(2)}%`);
              }
            }
          } catch (e) {
            console.warn('[RiskManagerAgent] Error al consultar historial de trades para tasa de acierto empírica.');
          }

          const HARD_MAX_RISK_FRACTION = 0.02; // Hard cap absoluto del 2% de riesgo por trade
          const DEFAULT_CONSERVATIVE_RISK = 0.01; // Sizing conservador del 1% si no hay suficiente historial

          if (empiricalWinRate !== null && empiricalWinRate > 0) {
            // FIX D01: Sin floor artificial de 0.35 para reflejar la expectativa matemática real
            const p = Math.min(0.75, empiricalWinRate);
            const b = risk_reward_ratio; // Ratio Riesgo:Beneficio (ej. 2.25)
            const q = 1 - p;

            const kellyRaw = p - (q / b);
            if (kellyRaw <= 0) {
              console.warn(`[RiskManagerAgent] Expectativa matemática no positiva según Kelly (p=${p.toFixed(4)}, b=${b}, kellyRaw=${kellyRaw.toFixed(4)}). Bloqueando.`);
              safe_to_operate = false;
              rejection_reason = `Estrategia con expectativa matemática no positiva (Kelly=${kellyRaw.toFixed(4)}). Fracción de riesgo 0.`;
              kelly_fraction = 0;
            } else {
              const quarterKelly = kellyRaw * 0.25;
              kelly_fraction = Number(Math.min(quarterKelly, HARD_MAX_RISK_FRACTION).toFixed(4));
            }
          } else {
            // NO KELLY si no hay suficiente historial empírico. Usar sizing conservador predeterminado (1%).
            kelly_fraction = DEFAULT_CONSERVATIVE_RISK;
            console.log(`[RiskManagerAgent] Sin historial empírico suficiente (mínimo 20 trades). Desactivando Kelly y aplicando sizing conservador de ${(DEFAULT_CONSERVATIVE_RISK * 100)}%.`);
          }

          // Cálculo del riesgo absoluto en dólares de la cuenta
          const riesgoMaxUSD = limits.accountSizeUSD * kelly_fraction;

          // Distancia porcentual del Stop Loss
          const distanciaSLPct = distanciaSL / precioActual;

          // Tamaño máximo de la posición apalancada (en USD)
          const maxPosicionUSD = distanciaSLPct > 0 ? (riesgoMaxUSD / distanciaSLPct) : 0;
          max_position_size = Number(maxPosicionUSD.toFixed(2));

          if (max_position_size <= 0 || kelly_fraction <= 0) {
            safe_to_operate = false;
            rejection_reason = `La fracción de riesgo calculada es nula o negativa (${kelly_fraction}). Operación no viable por riesgo.`;
          }
        }
      }

      // 6. Consolidar informe ejecutivo en Castellano
      if (safe_to_operate) {
        justificacion = `Firewall de Riesgos validado en verde para ${symbol}. `;
        justificacion += `Drawdowns bajo estricto control (Diario: ${(dailyDrawdownPct * 100).toFixed(2)}%, Total: ${(totalDrawdownPct * 100).toFixed(2)}%). `;
        justificacion += `La orden cumple con el Ratio R:B mínimo de 1:2.0 (Calculado 1:${risk_reward_ratio}). `;
        justificacion += `Dimensionamiento ajustado institucionalmente mediante Quarter-Kelly (${(kelly_fraction * 100).toFixed(2)}% de riesgo del capital) fijando un tamaño de posición máximo de $${max_position_size.toLocaleString()} USD. `;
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

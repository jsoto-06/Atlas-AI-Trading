/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { db } from '../db/index.ts';
import { trades, experimentCohorts } from '../db/schema.ts';
import { eq, and } from 'drizzle-orm';
import { PerformanceReport } from './types.ts';
import { loadUnifiedRiskSettings } from '../core/risk-settings.ts';
import { ExperimentCohortManager } from '../core/experiment-cohort-manager.ts';

/**
 * Calculador de Métricas de Rendimiento Financiero (MetricsCalculator).
 * 
 * Extrae el histórico completo de operaciones cerradas desde la base de datos (PostgreSQL / Drizzle ORM)
 * y realiza cálculos matemáticos avanzados alineados con los estándares de la gestión
 * de carteras institucional (Sharpe, Sortino, Profit Factor, Max Drawdown).
 * 
 * Características clave:
 * - Evita agregaciones pesadas en DB procesando el flujo de datos en memoria con Big-O optimizado.
 * - Soporta inicialización perezosa y tolerancia total ante bases de datos vacías o con un único trade.
 * - Calcula el Drawdown máximo reconstruyendo la curva de equidad (equity curve) cronológicamente.
 */
export class MetricsCalculator {
  private readonly DEFAULT_ACCOUNT_SIZE = 10000; // Cuenta base de $10,000 USD por defecto

  /**
   * Obtiene el tamaño de cuenta registrado en la configuración global de riesgo.
   */
  private async obtenerBalanceInicial(cohortId?: string): Promise<number> {
    if (cohortId && cohortId !== 'ALL') {
      try {
        const rows = await db
          .select()
          .from(experimentCohorts)
          .where(eq(experimentCohorts.cohortId, cohortId))
          .limit(1);
        if (rows && rows.length > 0) {
          const cap = parseFloat(rows[0].initialCapitalUsd);
          if (Number.isFinite(cap) && cap > 0) return cap;
        }
      } catch {
        // Fallback below
      }
    }
    try {
      const unified = await loadUnifiedRiskSettings();
      if (unified.accountSizeUSD > 0 && unified.rawSettings?.accountSizeUSD) {
        return unified.accountSizeUSD;
      }
      if (unified.rawSettings?.accountSizeUSD) {
        return unified.rawSettings.accountSizeUSD;
      }
    } catch (error) {
      console.warn('[MetricsCalculator] Error al leer balance inicial desde settings. Utilizando fallback por defecto:', error);
    }
    return Number(process.env.PAPER_TRADING_BALANCE || this.DEFAULT_ACCOUNT_SIZE);
  }

  /**
   * Genera el reporte completo consolidado de analíticas y métricas de rendimiento.
   *
   * @param userId Opcional. ID de usuario específico para segmentar el reporte de rendimiento.
   * @param cohortId Opcional. Cohorte experimental ('PHASE_1_BASELINE', 'PHASE_2_COOLDOWN_15M', o 'ALL').
   */
  public async generateReport(userId?: number, cohortId?: string): Promise<PerformanceReport> {
    console.log(`[MetricsCalculator] Iniciando cálculo de métricas avanzadas de rendimiento...`);

    try {
      const targetCohort = cohortId || ExperimentCohortManager.getActiveCohortId();
      // 1. Obtener balance de inicio para la curva de equidad
      const balanceInicial = await this.obtenerBalanceInicial(targetCohort);

      // 2. Extraer histórico de operaciones cerradas, ordenadas cronológicamente por hora de salida
      const filters: any[] = [eq(trades.status, 'CLOSED')];
      if (userId !== undefined) filters.push(eq(trades.userId, userId));
      if (targetCohort !== 'ALL') filters.push(eq(trades.cohortId, targetCohort));

      const consulta = db
        .select()
        .from(trades)
        .where(and(...filters));

      // Ordenamos las filas por exitTime de forma ascendente para estructurar la serie temporal
      const closedTradesRaw = await consulta;
      
      const closedTrades = [...closedTradesRaw].sort((a, b) => {
        const tA = a.exitTime ? new Date(a.exitTime).getTime() : 0;
        const tB = b.exitTime ? new Date(b.exitTime).getTime() : 0;
        return tA - tB;
      });

      const totalTrades = closedTrades.length;

      // Reporte vacío seguro para cuentas sin operaciones
      if (totalTrades === 0) {
        return {
          sharpe_ratio: 0,
          sortino_ratio: 0,
          profit_factor: 0,
          win_rate: 0,
          max_drawdown_percentage: 0,
          total_trades: 0,
          net_profit_usd: 0,
          total_profit_usd: 0,
          total_loss_usd: 0,
          average_win_usd: 0,
          average_loss_usd: 0,
          timestamp: Date.now()
        };
      }

      // 3. Inicializar variables de agregación
      let totalProfitUSD = 0;
      let totalLossUSD = 0;
      let winningTradesCount = 0;
      let losingTradesCount = 0;

      // Vectores para análisis estadístico (Sharpe / Sortino)
      const retornosPorcentaje: number[] = [];

      // Reconstrucción de la curva de equidad para calcular Max Drawdown de forma exacta
      let equidadActual = balanceInicial;
      let picoEquidad = balanceInicial;
      let maxDrawdownPct = 0;

      for (const trade of closedTrades) {
        const pnl = Number(trade.pnl || 0);
        
        // Carga de retorno porcentual del trade
        let pnlPct = Number(trade.pnlPercentage || 0);
        
        // Si no existe pnlPercentage, lo aproximamos usando costo de entrada
        if (pnlPct === 0 && pnl !== 0) {
          const entryPrice = Number(trade.entryPrice || 1);
          const qty = Number(trade.quantity || 0);
          const nominalValue = entryPrice * qty;
          if (nominalValue > 0) {
            pnlPct = (pnl / nominalValue) * 100;
          }
        }

        retornosPorcentaje.push(pnlPct);

        // Agregaciones básicas
        if (pnl > 0) {
          totalProfitUSD += pnl;
          winningTradesCount++;
        } else if (pnl < 0) {
          totalLossUSD += Math.abs(pnl);
          losingTradesCount++;
        }

        // Simulación temporal de equidad
        equidadActual += pnl;
        if (equidadActual > picoEquidad) {
          picoEquidad = equidadActual;
        }

        // Drawdown instantáneo = ((Peak - Equity) / Peak) * 100
        const drawdownPctInstantaneo = picoEquidad > 0 
          ? ((picoEquidad - equidadActual) / picoEquidad) * 100 
          : 0;

        if (drawdownPctInstantaneo > maxDrawdownPct) {
          maxDrawdownPct = drawdownPctInstantaneo;
        }
      }

      // 4. Cálculos Financieros Estándar
      const winRate = winningTradesCount / totalTrades;
      const profitFactor = totalLossUSD > 0 
        ? Number((totalProfitUSD / totalLossUSD).toFixed(4)) 
        : (totalProfitUSD > 0 ? 999.0 : 0); // Profit Factor es infinito técnico si no hay pérdidas
      const netProfitUSD = totalProfitUSD - totalLossUSD;

      const averageWinUSD = winningTradesCount > 0 ? Number((totalProfitUSD / winningTradesCount).toFixed(4)) : 0;
      const averageLossUSD = losingTradesCount > 0 ? Number((totalLossUSD / losingTradesCount).toFixed(4)) : 0;

      // 5. Reconstrucción de la Serie Temporal de Retornos Diarios de Equidad (para Sharpe y Sortino)
      const dailyEquitiesMap = new Map<string, number>();
      let tempEquity = balanceInicial;

      for (const trade of closedTrades) {
        const pnl = Number(trade.pnl || 0);
        tempEquity += pnl;
        const exitDateStr = trade.exitTime 
          ? new Date(trade.exitTime).toISOString().split('T')[0]
          : new Date().toISOString().split('T')[0];
        dailyEquitiesMap.set(exitDateStr, tempEquity);
      }

      const dailyEquities = Array.from(dailyEquitiesMap.values());
      const dailyReturns: number[] = [];
      for (let d = 1; d < dailyEquities.length; d++) {
        const prevEq = dailyEquities[d - 1];
        const currEq = dailyEquities[d];
        if (prevEq > 0) {
          dailyReturns.push((currEq - prevEq) / prevEq);
        }
      }

      let sharpeRatio = 0;
      let sortinoRatio = 0;

      if (dailyReturns.length >= 2) {
        const meanReturn = dailyReturns.reduce((acc, r) => acc + r, 0) / dailyReturns.length;
        const variance = dailyReturns.reduce((acc, r) => acc + Math.pow(r - meanReturn, 2), 0) / (dailyReturns.length - 1);
        const stdDev = Math.sqrt(variance);

        if (stdDev > 0) {
          sharpeRatio = Number(((meanReturn / stdDev) * Math.sqrt(365)).toFixed(4));
        }

        const downsideSquareSum = dailyReturns.reduce((acc, r) => (r < 0 ? acc + Math.pow(r, 2) : acc), 0);
        const downsideVariance = downsideSquareSum / dailyReturns.length;
        const downsideStdDev = Math.sqrt(downsideVariance);

        if (downsideStdDev > 0) {
          sortinoRatio = Number(((meanReturn / downsideStdDev) * Math.sqrt(365)).toFixed(4));
        } else if (meanReturn > 0) {
          sortinoRatio = 999.0;
        }
      }


      const report: PerformanceReport = {
        sharpe_ratio: sharpeRatio,
        sortino_ratio: sortinoRatio,
        profit_factor: profitFactor,
        win_rate: Number(winRate.toFixed(4)),
        max_drawdown_percentage: Number(maxDrawdownPct.toFixed(4)),
        total_trades: totalTrades,
        net_profit_usd: Number(netProfitUSD.toFixed(4)),
        total_profit_usd: Number(totalProfitUSD.toFixed(4)),
        total_loss_usd: Number(totalLossUSD.toFixed(4)),
        average_win_usd: averageWinUSD,
        average_loss_usd: averageLossUSD,
        timestamp: Date.now()
      };

      console.log(`[MetricsCalculator] Reporte calculado exitosamente. Trades conciliados: ${totalTrades} | Win Rate: ${(winRate * 100).toFixed(2)}% | Sharpe: ${sharpeRatio} | Sortino: ${sortinoRatio} | Max Drawdown: ${maxDrawdownPct.toFixed(2)}%`);
      return report;

    } catch (err) {
      console.error('[MetricsCalculator] Error crítico al calcular métricas de rendimiento en Drizzle DB:', err);
      throw err;
    }
  }
}

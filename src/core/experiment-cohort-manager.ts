/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { db } from '../db/index.ts';
import { auditLogs, experimentCohorts, trades } from '../db/schema.ts';
import { and, desc, eq } from 'drizzle-orm';

export type CohortStatus = 'COMPLETED_LOCKED' | 'ACTIVE' | 'PAUSED';
export type CohortRiskMode =
  | 'INITIAL_BOOTSTRAP'
  | 'KELLY_REVIEW_REQUIRED'
  | 'EMPIRICAL_QUARTER_KELLY'
  | 'BASELINE_LOCKED';

export interface ExperimentCohortState {
  cohortId: string;
  name: string;
  exchange: string;
  status: CohortStatus;
  riskMode: CohortRiskMode;
  initialCapitalUsd: number;
  currentEquityUsd: number;
  athEquityUsd: number;
  dayStartEquityUsd: number;
  dayStartDate: string;
  realizedPnlUsd: number;
  dailyRealizedPnlUsd: number;
  closedTradesCount: number;
  winningTradesCount: number;
  losingTradesCount: number;
  consecutiveLosses: number;
  bootstrapRiskPct: number;
  bootstrapMaxRiskUsd: number;
  bootstrapMaxNotionalMult: number;
  estimatedRoundTripFeeRate: number;
  slippageReserveRate: number;
  maxDailyLossPct: number;
  maxDrawdownPct: number;
  bootstrapMaxDrawdownPct: number;
  bootstrapMaxConsecutiveLosses: number;
  kellyMinTrades: number;
  kellyTransitionApproved: boolean;
  kellyEvaluationReport: KellyEvaluationReport | null;
  pauseReason: string | null;
  pausedAt: string | null;
}

export interface BootstrapSizingResult {
  sizingMode: 'INITIAL_BOOTSTRAP';
  allowed: boolean;
  rejectionReason: string | null;
  riskBudgetUsd: number;
  appliedRiskFraction: number;
  notionalUsd: number;
  effectiveLossRate: number;
  expectedFeeUsd: number;
  expectedSlippageReserveUsd: number;
  expectedNetProfitUsd: number;
  expectedNetLossUsd: number;
  netRiskRewardRatio: number;
}

export interface KellyEvaluationReport {
  cohortId: string;
  generatedAt: string;
  closedTradesCount: number;
  winningTradesCount: number;
  losingTradesCount: number;
  winRate: number;
  grossProfitUsd: number;
  grossLossUsd: number;
  totalFeesUsd: number;
  totalFundingUsd: number;
  netProfitUsd: number;
  avgGrossWinUsd: number;
  avgGrossLossUsd: number;
  observedGrossPayoffRatio: number;
  avgNetWinUsd: number;
  avgNetLossUsd: number;
  observedNetPayoffRatio: number;
  theoreticalRR: number;
  rrDiscrepancy: number;
  observedSlippageAvgPct: number;
  observedFeeRateAvgPct: number;
  effectivePayoffForKelly: number;
  kellyRawAtTheoreticalRR: number;
  kellyRawAtObservedNetPayoff: number;
  recommendedQuarterKellyFraction: number;
  quarterKellyViable: boolean;
  requiresManualApproval: true;
  proposalSummary: string;
}

export interface CohortGateDecision {
  allowed: boolean;
  reasonCode: string | null;
  message: string;
  cohort: ExperimentCohortState | null;
}

export class ExperimentCohortManager {
  public static readonly PHASE_1_ID = 'PHASE_1_BASELINE';
  public static readonly PHASE_2_ID = 'PHASE_2_COOLDOWN_15M';

  public static getActiveCohortId(): string {
    return process.env.ACTIVE_COHORT_ID || this.PHASE_2_ID;
  }

  private static getTodayUtc(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private static mapRow(row: any): ExperimentCohortState {
    return {
      cohortId: row.cohortId,
      name: row.name,
      exchange: row.exchange,
      status: row.status as CohortStatus,
      riskMode: row.riskMode as CohortRiskMode,
      initialCapitalUsd: parseFloat(row.initialCapitalUsd),
      currentEquityUsd: parseFloat(row.currentEquityUsd),
      athEquityUsd: parseFloat(row.athEquityUsd),
      dayStartEquityUsd: parseFloat(row.dayStartEquityUsd),
      dayStartDate: row.dayStartDate,
      realizedPnlUsd: parseFloat(row.realizedPnlUsd),
      dailyRealizedPnlUsd: parseFloat(row.dailyRealizedPnlUsd),
      closedTradesCount: Number(row.closedTradesCount || 0),
      winningTradesCount: Number(row.winningTradesCount || 0),
      losingTradesCount: Number(row.losingTradesCount || 0),
      consecutiveLosses: Number(row.consecutiveLosses || 0),
      bootstrapRiskPct: parseFloat(row.bootstrapRiskPct),
      bootstrapMaxRiskUsd: parseFloat(row.bootstrapMaxRiskUsd),
      bootstrapMaxNotionalMult: parseFloat(row.bootstrapMaxNotionalMult),
      estimatedRoundTripFeeRate: parseFloat(row.estimatedRoundTripFeeRate),
      slippageReserveRate: parseFloat(row.slippageReserveRate),
      maxDailyLossPct: parseFloat(row.maxDailyLossPct),
      maxDrawdownPct: parseFloat(row.maxDrawdownPct),
      bootstrapMaxDrawdownPct: parseFloat(row.bootstrapMaxDrawdownPct),
      bootstrapMaxConsecutiveLosses: Number(row.bootstrapMaxConsecutiveLosses || 10),
      kellyMinTrades: Number(row.kellyMinTrades || 20),
      kellyTransitionApproved: Boolean(row.kellyTransitionApproved),
      kellyEvaluationReport: row.kellyEvaluationReport ?? null,
      pauseReason: row.pauseReason ?? null,
      pausedAt: row.pausedAt ? new Date(row.pausedAt).toISOString() : null,
    };
  }

  public static async getCohort(cohortId: string = this.getActiveCohortId()): Promise<ExperimentCohortState | null> {
    try {
      const rows = await db
        .select()
        .from(experimentCohorts)
        .where(eq(experimentCohorts.cohortId, cohortId))
        .limit(1);

      if (!rows || rows.length === 0) return null;
      const mapped = this.mapRow(rows[0]);

      // Roll over UTC day counter cleanly if needed
      const todayUtc = this.getTodayUtc();
      if (mapped.dayStartDate !== todayUtc && mapped.status !== 'COMPLETED_LOCKED') {
        mapped.dayStartDate = todayUtc;
        mapped.dayStartEquityUsd = mapped.currentEquityUsd;
        mapped.dailyRealizedPnlUsd = 0;
        await db
          .update(experimentCohorts)
          .set({
            dayStartDate: todayUtc,
            dayStartEquityUsd: mapped.currentEquityUsd.toFixed(8),
            dailyRealizedPnlUsd: '0',
            updatedAt: new Date(),
          })
          .where(eq(experimentCohorts.cohortId, cohortId));
      }

      return mapped;
    } catch {
      return null;
    }
  }

  public static async listCohorts(): Promise<ExperimentCohortState[]> {
    try {
      const rows = await db.select().from(experimentCohorts);
      return rows.map((r) => this.mapRow(r));
    } catch {
      return [];
    }
  }

  public static async pauseCohort(
    cohortId: string,
    reason: string,
    riskMode?: CohortRiskMode,
    extraReport?: KellyEvaluationReport
  ): Promise<void> {
    const updatePayload: Record<string, any> = {
      status: 'PAUSED',
      pauseReason: reason,
      pausedAt: new Date(),
      updatedAt: new Date(),
    };
    if (riskMode) updatePayload.riskMode = riskMode;
    if (extraReport) updatePayload.kellyEvaluationReport = extraReport;

    await db
      .update(experimentCohorts)
      .set(updatePayload)
      .where(eq(experimentCohorts.cohortId, cohortId));

    try {
      await db.insert(auditLogs).values({
        agentName: 'CohortManager',
        level: 'WARN',
        message: `Cohorte ${cohortId} pasada a PAUSED (${reason}). Requiere reactivación explícita.`,
        payload: { cohortId, reason, riskMode: riskMode || null, kellyEvaluationReport: extraReport || null },
      });
    } catch {
      // Ignore audit error if DB mock doesn't support it
    }
  }

  /**
   * Estructura normalizada de estado de capital para evaluación pre-trade gate.
   * Regla contable obligatoria: equity = availableBalance + lockedMargin + unrealizedPnl.
   */
  public static readonly ACCOUNTING_RULE = 'equity = availableBalance + lockedMargin + unrealizedPnl';

  /**
   * Evaluates whether the active cohort is allowed to open a new entry under persistent rules,
   * daily/ATH limits, bootstrap circuit breakers, and the 20-trade Kelly gate.
   * Locked margin is NEVER treated as a loss.
   */
  public static async evaluatePreTradeGate(
    cohortId: string = this.getActiveCohortId(),
    liveEquityParam?:
      | number
      | {
          liveEquityUsd?: number;
          unrealizedPnlUsd?: number;
          availableBalanceUsd?: number;
          lockedMarginUsd?: number;
        }
  ): Promise<CohortGateDecision> {
    const cohort = await this.getCohort(cohortId);
    if (!cohort) {
      // In unit tests without a DB row, allow fallback only in non-strict test mode
      const strict = process.env.STRICT_DB_PERSISTENCE === 'true' || process.env.NODE_ENV !== 'test';
      if (strict) {
        return {
          allowed: false,
          reasonCode: 'COHORT_NOT_FOUND',
          message: `La cohorte experimental '${cohortId}' no existe o no pudo verificarse en PostgreSQL.`,
          cohort: null,
        };
      }
      return { allowed: true, reasonCode: null, message: 'No DB cohort in unit test mode.', cohort: null };
    }

    if (cohort.status === 'COMPLETED_LOCKED') {
      return {
        allowed: false,
        reasonCode: 'COHORT_LOCKED',
        message: `La cohorte '${cohort.cohortId}' está cerrada permanentemente (${cohort.status}).`,
        cohort,
      };
    }

    if (cohort.status !== 'ACTIVE') {
      return {
        allowed: false,
        reasonCode: 'COHORT_PAUSED',
        message: `Cohorte '${cohort.cohortId}' en estado PAUSED (${cohort.pauseReason || 'SIN_AUTORIZACIÓN_EXPLÍCITA'}). Requiere reactivación explícita.`,
        cohort,
      };
    }

    let liveEquity: number | undefined;
    let unrealizedPnl = 0;
    if (typeof liveEquityParam === 'object' && liveEquityParam !== null) {
      unrealizedPnl = Number.isFinite(liveEquityParam.unrealizedPnlUsd) ? (liveEquityParam.unrealizedPnlUsd || 0) : 0;
      if (typeof liveEquityParam.liveEquityUsd === 'number' && Number.isFinite(liveEquityParam.liveEquityUsd) && liveEquityParam.liveEquityUsd > 0) {
        liveEquity = liveEquityParam.liveEquityUsd;
      } else if (
        typeof liveEquityParam.availableBalanceUsd === 'number' &&
        Number.isFinite(liveEquityParam.availableBalanceUsd) &&
        typeof liveEquityParam.lockedMarginUsd === 'number' &&
        Number.isFinite(liveEquityParam.lockedMarginUsd)
      ) {
        // Regla contable obligatoria: equity = availableBalance + lockedMargin + unrealizedPnl
        liveEquity = Number((liveEquityParam.availableBalanceUsd + liveEquityParam.lockedMarginUsd + unrealizedPnl).toFixed(4));
      }
    } else if (typeof liveEquityParam === 'number' && Number.isFinite(liveEquityParam) && liveEquityParam > 0) {
      liveEquity = liveEquityParam;
    }

    const effectiveEquity = liveEquity && liveEquity > 0 ? liveEquity : cohort.currentEquityUsd;
    const isBootstrap = cohort.closedTradesCount < cohort.kellyMinTrades;

    // 1. Consecutive net losses circuit breaker during Bootstrap
    if (isBootstrap && cohort.consecutiveLosses >= cohort.bootstrapMaxConsecutiveLosses) {
      const reason = `BOOTSTRAP_CONSECUTIVE_LOSSES (${cohort.consecutiveLosses}/${cohort.bootstrapMaxConsecutiveLosses})`;
      await this.pauseCohort(cohort.cohortId, reason);
      return {
        allowed: false,
        reasonCode: 'COHORT_PAUSED',
        message: `Circuit breaker activado en ${cohort.cohortId}: ${cohort.consecutiveLosses} pérdidas netas consecutivas en Bootstrap.`,
        cohort: { ...cohort, status: 'PAUSED', pauseReason: reason },
      };
    }

    // 2. Daily loss limit check (3% default)
    // Rule: La pérdida diaria debe calcularse respecto a la equity de inicio del día, incorporando el PnL flotante.
    const dayStartEquity = cohort.dayStartEquityUsd > 0 ? cohort.dayStartEquityUsd : cohort.initialCapitalUsd;
    const liveDailyLossUsd = effectiveEquity < dayStartEquity ? (dayStartEquity - effectiveEquity) : 0;
    const realizedDailyLossUsd = cohort.dailyRealizedPnlUsd < 0 ? Math.abs(cohort.dailyRealizedPnlUsd) : 0;
    const effectiveDailyLossUsd = Math.max(liveDailyLossUsd, realizedDailyLossUsd);
    const dailyLossPct = dayStartEquity > 0 ? effectiveDailyLossUsd / dayStartEquity : 0;

    if (dailyLossPct >= cohort.maxDailyLossPct) {
      const reason = `DAILY_LOSS_LIMIT_EXCEEDED (${(dailyLossPct * 100).toFixed(2)}% >= ${(cohort.maxDailyLossPct * 100).toFixed(2)}%)`;
      await this.pauseCohort(cohort.cohortId, reason);
      return {
        allowed: false,
        reasonCode: 'COHORT_PAUSED',
        message: `Límite de pérdida diaria de cohorte alcanzado (${(dailyLossPct * 100).toFixed(2)}%). Fase pausada.`,
        cohort: { ...cohort, status: 'PAUSED', pauseReason: reason },
      };
    }

    // 3. Drawdown from cohort ATH check (5% in Bootstrap, 8% overall)
    // Rule: El margen bloqueado NO es una pérdida. effectiveEquity ya refleja available + lockedMargin + uPnL.
    const athDdPct = cohort.athEquityUsd > 0 && effectiveEquity < cohort.athEquityUsd
      ? (cohort.athEquityUsd - effectiveEquity) / cohort.athEquityUsd
      : 0;
    if (isBootstrap && athDdPct >= cohort.bootstrapMaxDrawdownPct) {
      const reason = `BOOTSTRAP_DRAWDOWN_EXCEEDED (${(athDdPct * 100).toFixed(2)}% >= ${(cohort.bootstrapMaxDrawdownPct * 100).toFixed(2)}%)`;
      await this.pauseCohort(cohort.cohortId, reason);
      return {
        allowed: false,
        reasonCode: 'COHORT_PAUSED',
        message: `Circuit breaker de Drawdown en Bootstrap alcanzado (${(athDdPct * 100).toFixed(2)}% desde ATH de cohorte).`,
        cohort: { ...cohort, status: 'PAUSED', pauseReason: reason },
      };
    }
    if (athDdPct >= cohort.maxDrawdownPct) {
      const reason = `COHORT_MAX_DRAWDOWN_EXCEEDED (${(athDdPct * 100).toFixed(2)}% >= ${(cohort.maxDrawdownPct * 100).toFixed(2)}%)`;
      await this.pauseCohort(cohort.cohortId, reason);
      return {
        allowed: false,
        reasonCode: 'COHORT_PAUSED',
        message: `Drawdown máximo de cohorte desde ATH excedido (${(athDdPct * 100).toFixed(2)}%).`,
        cohort: { ...cohort, status: 'PAUSED', pauseReason: reason },
      };
    }

    // 4. 20-trade Kelly transition gate: evaluate without auto-activating Quarter-Kelly
    if (cohort.closedTradesCount >= cohort.kellyMinTrades && !cohort.kellyTransitionApproved) {
      const report = cohort.kellyEvaluationReport || await this.generateKellyAuditReport(cohort.cohortId);
      const reason = 'KELLY_EVALUATION_READY_20_TRADES';
      await this.pauseCohort(cohort.cohortId, reason, 'KELLY_REVIEW_REQUIRED', report);
      return {
        allowed: false,
        reasonCode: 'KELLY_REVIEW_REQUIRED',
        message: `Muestra de ${cohort.closedTradesCount} trades alcanzada en ${cohort.cohortId}. Evaluación de payoff neto y propuesta Quarter-Kelly generadas; pendiente de aprobación manual antes de activar Kelly.`,
        cohort: { ...cohort, status: 'PAUSED', riskMode: 'KELLY_REVIEW_REQUIRED', pauseReason: reason, kellyEvaluationReport: report },
      };
    }

    return {
      allowed: true,
      reasonCode: null,
      message: `Cohorte '${cohort.cohortId}' activa en modo ${cohort.riskMode}.`,
      cohort,
    };
  }

  /**
   * Computes conservative Bootstrap sizing (< 20 trades) including round-trip fees and slippage reserve.
   * Does NOT represent an unvalidated small sample as a Kelly edge.
   */
  public static calculateBootstrapSizing(params: {
    cohort: Pick<
      ExperimentCohortState,
      | 'bootstrapRiskPct'
      | 'bootstrapMaxRiskUsd'
      | 'bootstrapMaxNotionalMult'
      | 'estimatedRoundTripFeeRate'
      | 'slippageReserveRate'
    >;
    currentEquityUsd: number;
    entryPrice: number;
    atrVal: number;
  }): BootstrapSizingResult {
    const { cohort, currentEquityUsd, entryPrice, atrVal } = params;
    const slDistance = 2 * atrVal;
    const tpDistance = 4.5 * atrVal;
    const slPct = entryPrice > 0 ? slDistance / entryPrice : 0;
    const tpPct = entryPrice > 0 ? tpDistance / entryPrice : 0;

    const riskBudgetUsd = Number(Math.min(currentEquityUsd * cohort.bootstrapRiskPct, cohort.bootstrapMaxRiskUsd).toFixed(4));
    const effectiveLossRate = slPct + cohort.estimatedRoundTripFeeRate + cohort.slippageReserveRate;

    if (currentEquityUsd <= 0 || entryPrice <= 0 || slPct <= 0 || effectiveLossRate <= 0) {
      return {
        sizingMode: 'INITIAL_BOOTSTRAP',
        allowed: false,
        rejectionReason: 'Parámetros inválidos de capital, precio o distancia SL para dimensionamiento Bootstrap.',
        riskBudgetUsd: 0,
        appliedRiskFraction: 0,
        notionalUsd: 0,
        effectiveLossRate,
        expectedFeeUsd: 0,
        expectedSlippageReserveUsd: 0,
        expectedNetProfitUsd: 0,
        expectedNetLossUsd: 0,
        netRiskRewardRatio: 0,
      };
    }

    const rawNotional = riskBudgetUsd / effectiveLossRate;
    const maxNotional = currentEquityUsd * cohort.bootstrapMaxNotionalMult;
    const notionalUsd = Number(Math.min(rawNotional, maxNotional).toFixed(2));
    const expectedFeeUsd = Number((notionalUsd * cohort.estimatedRoundTripFeeRate).toFixed(4));
    const expectedSlippageReserveUsd = Number((notionalUsd * cohort.slippageReserveRate).toFixed(4));
    const expectedGrossTpUsd = notionalUsd * tpPct;
    const expectedNetProfitUsd = Number((expectedGrossTpUsd - expectedFeeUsd - expectedSlippageReserveUsd).toFixed(4));
    const expectedNetLossUsd = Number((notionalUsd * effectiveLossRate).toFixed(4));
    const netRiskRewardRatio = expectedNetLossUsd > 0
      ? Number((expectedNetProfitUsd / expectedNetLossUsd).toFixed(2))
      : 0;
    const appliedRiskFraction = Number((expectedNetLossUsd / currentEquityUsd).toFixed(6));

    if (netRiskRewardRatio < 1.5) {
      return {
        sizingMode: 'INITIAL_BOOTSTRAP',
        allowed: false,
        rejectionReason: `Payoff neto proyectado insuficiente tras comisiones (0.10%) y reserva de slippage (0.05%): R:R neto 1:${netRiskRewardRatio} < 1:1.50.`,
        riskBudgetUsd,
        appliedRiskFraction,
        notionalUsd: 0,
        effectiveLossRate,
        expectedFeeUsd,
        expectedSlippageReserveUsd,
        expectedNetProfitUsd,
        expectedNetLossUsd,
        netRiskRewardRatio,
      };
    }

    return {
      sizingMode: 'INITIAL_BOOTSTRAP',
      allowed: notionalUsd > 0,
      rejectionReason: null,
      riskBudgetUsd,
      appliedRiskFraction,
      notionalUsd,
      effectiveLossRate,
      expectedFeeUsd,
      expectedSlippageReserveUsd,
      expectedNetProfitUsd,
      expectedNetLossUsd,
      netRiskRewardRatio,
    };
  }

  /**
   * Transactionally updates cohort equity, ATH, consecutive net losses and daily PnL after a closed trade,
   * and trips persistent PAUSED circuit breakers if any threshold is breached.
   */
  public static async recordTradeCloseTx(
    tx: any,
    params: {
      cohortId: string;
      netPnlUsd: number;
      nominalUsd: number;
      feeUsd: number;
      tradeId?: number | null;
      /** Salida parcial: actualiza equity/PnL/drawdown pero no cuenta como trade cerrado. */
      isPartial?: boolean;
      /**
       * PnL neto acumulado de toda la posición (parciales + cierre final). Si se indica, decide si el trade
       * fue ganador o perdedor en lugar del PnL de la última salida.
       */
      positionNetPnlUsd?: number;
    }
  ): Promise<{ pausedTriggered: boolean; pauseReason: string | null; closedTradesCount: number } | null> {
    if (!tx || typeof tx.select !== 'function') return null;

    const rows = await tx
      .select()
      .from(experimentCohorts)
      .where(eq(experimentCohorts.cohortId, params.cohortId))
      .limit(1);

    if (!rows || rows.length === 0) return null;
    const cohort = this.mapRow(rows[0]);
    if (cohort.status === 'COMPLETED_LOCKED') return null;

    const todayUtc = this.getTodayUtc();
    const sameDay = cohort.dayStartDate === todayUtc;
    const dayStartEquity = sameDay ? cohort.dayStartEquityUsd : cohort.currentEquityUsd;
    const prevDailyPnl = sameDay ? cohort.dailyRealizedPnlUsd : 0;

    const isPartial = params.isPartial === true;
    const outcomePnl = Number.isFinite(params.positionNetPnlUsd as number)
      ? (params.positionNetPnlUsd as number)
      : params.netPnlUsd;
    const newClosed = cohort.closedTradesCount + (isPartial ? 0 : 1);
    const isWin = !isPartial && outcomePnl > 0;
    const isLoss = !isPartial && outcomePnl < 0;
    const newWins = cohort.winningTradesCount + (isWin ? 1 : 0);
    const newLosses = cohort.losingTradesCount + (isLoss ? 1 : 0);
    const newConsecutiveLosses = isPartial
      ? cohort.consecutiveLosses
      : isWin ? 0 : isLoss ? cohort.consecutiveLosses + 1 : cohort.consecutiveLosses;

    const newRealizedPnl = Number((cohort.realizedPnlUsd + params.netPnlUsd).toFixed(4));
    const newDailyPnl = Number((prevDailyPnl + params.netPnlUsd).toFixed(4));
    const newEquity = Number((cohort.initialCapitalUsd + newRealizedPnl).toFixed(4));
    const newAth = Number(Math.max(cohort.athEquityUsd, newEquity).toFixed(4));

    const athDdPct = newAth > 0 && newEquity < newAth ? (newAth - newEquity) / newAth : 0;
    const dailyLossPct = newDailyPnl < 0 && dayStartEquity > 0 ? Math.abs(newDailyPnl) / dayStartEquity : 0;
    const inBootstrap = newClosed < cohort.kellyMinTrades;

    let nextStatus: CohortStatus = cohort.status;
    let nextRiskMode: CohortRiskMode = cohort.riskMode;
    let pauseReason: string | null = cohort.pauseReason;
    let pausedAt: Date | null = cohort.pausedAt ? new Date(cohort.pausedAt) : null;
    let pausedTriggered = false;

    if (!isPartial && inBootstrap && newConsecutiveLosses >= cohort.bootstrapMaxConsecutiveLosses) {
      nextStatus = 'PAUSED';
      pauseReason = `BOOTSTRAP_CONSECUTIVE_LOSSES (${newConsecutiveLosses}/${cohort.bootstrapMaxConsecutiveLosses})`;
      pausedAt = new Date();
      pausedTriggered = true;
    } else if (dailyLossPct >= cohort.maxDailyLossPct) {
      nextStatus = 'PAUSED';
      pauseReason = `DAILY_LOSS_LIMIT_EXCEEDED (${(dailyLossPct * 100).toFixed(2)}%)`;
      pausedAt = new Date();
      pausedTriggered = true;
    } else if (inBootstrap && athDdPct >= cohort.bootstrapMaxDrawdownPct) {
      nextStatus = 'PAUSED';
      pauseReason = `BOOTSTRAP_DRAWDOWN_EXCEEDED (${(athDdPct * 100).toFixed(2)}%)`;
      pausedAt = new Date();
      pausedTriggered = true;
    } else if (athDdPct >= cohort.maxDrawdownPct) {
      nextStatus = 'PAUSED';
      pauseReason = `COHORT_MAX_DRAWDOWN_EXCEEDED (${(athDdPct * 100).toFixed(2)}%)`;
      pausedAt = new Date();
      pausedTriggered = true;
    } else if (!isPartial && newClosed >= cohort.kellyMinTrades && !cohort.kellyTransitionApproved) {
      nextStatus = 'PAUSED';
      nextRiskMode = 'KELLY_REVIEW_REQUIRED';
      pauseReason = 'KELLY_EVALUATION_READY_20_TRADES';
      pausedAt = new Date();
      pausedTriggered = true;
    }

    await tx
      .update(experimentCohorts)
      .set({
        status: nextStatus,
        riskMode: nextRiskMode,
        currentEquityUsd: newEquity.toFixed(8),
        athEquityUsd: newAth.toFixed(8),
        dayStartDate: todayUtc,
        dayStartEquityUsd: dayStartEquity.toFixed(8),
        realizedPnlUsd: newRealizedPnl.toFixed(8),
        dailyRealizedPnlUsd: newDailyPnl.toFixed(8),
        closedTradesCount: newClosed,
        winningTradesCount: newWins,
        losingTradesCount: newLosses,
        consecutiveLosses: newConsecutiveLosses,
        pauseReason,
        pausedAt,
        updatedAt: new Date(),
      })
      .where(eq(experimentCohorts.cohortId, params.cohortId));

    // Verify applied round-trip fee rate vs configured 0.10% estimate
    if (params.nominalUsd > 0) {
      const appliedRate = params.feeUsd / params.nominalUsd;
      const diffBps = Math.abs(appliedRate - cohort.estimatedRoundTripFeeRate) * 10000;
      if (diffBps > 2) {
        await tx.insert(auditLogs).values({
          agentName: 'CohortManager',
          level: 'WARN',
          message: `Discrepancia en tarifa aplicada (${(appliedRate * 100).toFixed(4)}% vs estimada ${(cohort.estimatedRoundTripFeeRate * 100).toFixed(4)}%) en cohorte ${params.cohortId}.`,
          payload: {
            cohortId: params.cohortId,
            tradeId: params.tradeId ?? null,
            nominalUsd: params.nominalUsd,
            feeUsd: params.feeUsd,
            appliedRate,
            estimatedRate: cohort.estimatedRoundTripFeeRate,
          },
        });
      }
    }

    return { pausedTriggered, pauseReason, closedTradesCount: newClosed };
  }

  /**
   * Generates a verifiable net payoff audit comparing theoretical R:R (2.25) vs observed net payoff,
   * commissions, slippage telemetry, and funding before Quarter-Kelly can be manually approved.
   */
  /**
   * Agrupa filas cerradas de `trades` por posición. Cada salida parcial genera una fila propia, pero
   * estadísticamente una posición es un único trade: su resultado es la suma de todas sus salidas.
   * Las filas sin positionId (históricas) se tratan como trades independientes.
   */
  public static aggregateClosedTradesByPosition(
    rows: Array<{
      id?: number | null;
      positionId?: number | null;
      grossPnl?: string | null;
      fee?: string | null;
      funding?: string | null;
      netPnl?: string | null;
      pnl?: string | null;
      nominal?: string | null;
    }>
  ): Array<{ key: string; gross: number; fee: number; funding: number; net: number; nominal: number; exits: number }> {
    const num = (v?: string | null) => {
      const n = v !== null && v !== undefined ? parseFloat(v) : 0;
      return Number.isFinite(n) ? n : 0;
    };
    const byKey = new Map<string, { key: string; gross: number; fee: number; funding: number; net: number; nominal: number; exits: number }>();
    rows.forEach((t, idx) => {
      const key = t.positionId !== null && t.positionId !== undefined ? `pos_${t.positionId}` : `trade_${t.id ?? `idx${idx}`}`;
      const agg = byKey.get(key) || { key, gross: 0, fee: 0, funding: 0, net: 0, nominal: 0, exits: 0 };
      agg.gross += num(t.grossPnl);
      agg.fee += num(t.fee);
      agg.funding += num(t.funding);
      agg.net += t.netPnl !== null && t.netPnl !== undefined ? num(t.netPnl) : num(t.pnl);
      agg.nominal += num(t.nominal);
      agg.exits += 1;
      byKey.set(key, agg);
    });
    return Array.from(byKey.values());
  }

  public static async generateKellyAuditReport(
    cohortId: string = this.getActiveCohortId(),
    theoreticalRR: number = 2.25
  ): Promise<KellyEvaluationReport> {
    const cohortTrades = await db
      .select()
      .from(trades)
      .where(and(eq(trades.cohortId, cohortId), eq(trades.status, 'CLOSED')));

    let wins = 0;
    let losses = 0;
    let grossProfit = 0;
    let grossLoss = 0;
    let netProfitSum = 0;
    let netLossSum = 0;
    let totalFees = 0;
    let totalFunding = 0;
    let totalNominal = 0;

    // Una posición = un trade: las salidas parciales (PARTIAL_CLOSE) se suman a su posición.
    const positionResults = this.aggregateClosedTradesByPosition(cohortTrades);

    for (const p of positionResults) {
      const { gross, fee, funding, net, nominal } = p;

      totalFees += fee;
      totalFunding += funding;
      totalNominal += nominal;

      if (gross > 0) grossProfit += gross;
      else if (gross < 0) grossLoss += Math.abs(gross);

      if (net > 0) {
        wins++;
        netProfitSum += net;
      } else {
        losses++;
        netLossSum += Math.abs(net);
      }
    }

    const totalTrades = positionResults.length;
    const winRate = totalTrades > 0 ? wins / totalTrades : 0;
    const netProfitUsd = Number((netProfitSum - netLossSum).toFixed(4));
    const avgGrossWinUsd = wins > 0 ? Number((grossProfit / wins).toFixed(4)) : 0;
    const avgGrossLossUsd = losses > 0 ? Number((grossLoss / losses).toFixed(4)) : 0;
    const observedGrossPayoffRatio = avgGrossLossUsd > 0 ? Number((avgGrossWinUsd / avgGrossLossUsd).toFixed(4)) : 0;

    const avgNetWinUsd = wins > 0 ? Number((netProfitSum / wins).toFixed(4)) : 0;
    const avgNetLossUsd = losses > 0 ? Number((netLossSum / losses).toFixed(4)) : 0;
    const observedNetPayoffRatio = avgNetLossUsd > 0 ? Number((avgNetWinUsd / avgNetLossUsd).toFixed(4)) : 0;
    const rrDiscrepancy = Number((theoreticalRR - observedNetPayoffRatio).toFixed(4));

    // Read observed execution slippage from audit_logs (Reconciliation)
    let observedSlippageAvgPct = 0;
    try {
      const reconLogs = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.agentName, 'Reconciliation'))
        .orderBy(desc(auditLogs.timestamp))
        .limit(100);

      const slipValues = reconLogs
        .map((l) => Number((l.payload as any)?.slippageDesfavorablePct))
        .filter((v) => Number.isFinite(v));
      if (slipValues.length > 0) {
        observedSlippageAvgPct = Number((slipValues.reduce((a, b) => a + b, 0) / slipValues.length).toFixed(4));
      }
    } catch {
      observedSlippageAvgPct = 0;
    }

    const observedFeeRateAvgPct = totalNominal > 0 ? Number(((totalFees / totalNominal) * 100).toFixed(4)) : 0;

    // Conservative Kelly: NEVER exceed observed net payoff ratio when net payoff < theoretical 2.25
    const p = Math.min(0.75, winRate);
    const q = 1 - p;
    const effectivePayoffForKelly = observedNetPayoffRatio > 0
      ? Number(Math.min(theoreticalRR, observedNetPayoffRatio).toFixed(4))
      : 0;

    const kellyRawAtTheoreticalRR = Number((p - q / theoreticalRR).toFixed(6));
    const kellyRawAtObservedNetPayoff = effectivePayoffForKelly > 0
      ? Number((p - q / effectivePayoffForKelly).toFixed(6))
      : -1;
    const quarterKellyViable = kellyRawAtObservedNetPayoff > 0 && netProfitUsd > 0;
    const recommendedQuarterKellyFraction = quarterKellyViable
      ? Number(Math.min(kellyRawAtObservedNetPayoff * 0.25, 0.02).toFixed(4))
      : 0;

    const proposalSummary = quarterKellyViable
      ? `Muestra ${totalTrades} trades: WR=${(winRate * 100).toFixed(2)}%, Payoff Neto=${observedNetPayoffRatio.toFixed(2)} (Teórico ${theoreticalRR}). Quarter-Kelly neto viable=${(recommendedQuarterKellyFraction * 100).toFixed(2)}%. Pendiente de aprobación explícita.`
      : `Muestra ${totalTrades} trades: WR=${(winRate * 100).toFixed(2)}%, Payoff Neto=${observedNetPayoffRatio.toFixed(2)} (discrepancia -${rrDiscrepancy.toFixed(2)} vs ${theoreticalRR}), PnL Neto=$${netProfitUsd.toFixed(2)}. Quarter-Kelly NO viable (${kellyRawAtObservedNetPayoff.toFixed(4)}); mantener bloqueado o revisar estrategia.`;

    const report: KellyEvaluationReport = {
      cohortId,
      generatedAt: new Date().toISOString(),
      closedTradesCount: totalTrades,
      winningTradesCount: wins,
      losingTradesCount: losses,
      winRate: Number(winRate.toFixed(4)),
      grossProfitUsd: Number(grossProfit.toFixed(4)),
      grossLossUsd: Number(grossLoss.toFixed(4)),
      totalFeesUsd: Number(totalFees.toFixed(4)),
      totalFundingUsd: Number(totalFunding.toFixed(4)),
      netProfitUsd,
      avgGrossWinUsd,
      avgGrossLossUsd,
      observedGrossPayoffRatio,
      avgNetWinUsd,
      avgNetLossUsd,
      observedNetPayoffRatio,
      theoreticalRR,
      rrDiscrepancy,
      observedSlippageAvgPct,
      observedFeeRateAvgPct,
      effectivePayoffForKelly,
      kellyRawAtTheoreticalRR,
      kellyRawAtObservedNetPayoff,
      recommendedQuarterKellyFraction,
      quarterKellyViable,
      requiresManualApproval: true,
      proposalSummary,
    };

    try {
      await db
        .update(experimentCohorts)
        .set({ kellyEvaluationReport: report, updatedAt: new Date() })
        .where(eq(experimentCohorts.cohortId, cohortId));
    } catch {
      // Ignore in mocked unit test environments
    }

    return report;
  }

  /**
   * Explicit reactivation helper (only invoked manually by admin/user authorization).
   */
  public static async reactivateCohort(
    cohortId: string = this.getActiveCohortId(),
    options: { approveKellyTransition?: boolean; reason?: string } = {}
  ): Promise<ExperimentCohortState | null> {
    const existing = await this.getCohort(cohortId);
    if (!existing || existing.status === 'COMPLETED_LOCKED') return null;

    const approveKelly = options.approveKellyTransition === true;
    const nextRiskMode: CohortRiskMode =
      approveKelly || (existing.kellyTransitionApproved && existing.closedTradesCount >= existing.kellyMinTrades)
        ? 'EMPIRICAL_QUARTER_KELLY'
        : existing.closedTradesCount >= existing.kellyMinTrades
          ? 'KELLY_REVIEW_REQUIRED'
          : 'INITIAL_BOOTSTRAP';

    await db
      .update(experimentCohorts)
      .set({
        status: 'ACTIVE',
        riskMode: nextRiskMode,
        kellyTransitionApproved: existing.kellyTransitionApproved || approveKelly,
        consecutiveLosses: 0,
        dayStartDate: this.getTodayUtc(),
        dayStartEquityUsd: existing.currentEquityUsd.toFixed(8),
        dailyRealizedPnlUsd: '0',
        pauseReason: null,
        pausedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(experimentCohorts.cohortId, cohortId));

    await db.insert(auditLogs).values({
      agentName: 'CohortManager',
      level: 'INFO',
      message: `Cohorte ${cohortId} reactivada explícitamente (${options.reason || 'MANUAL_AUTHORIZATION'}) en modo ${nextRiskMode}.`,
      payload: { cohortId, approveKelly, nextRiskMode },
    });

    return this.getCohort(cohortId);
  }
}

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { db } from '../db/index.ts';
import { paperAccountState, positions, trades } from '../db/schema.ts';
import { and, eq } from 'drizzle-orm';

export interface ReconciledPaperAccount {
  exchange: string;
  mode: string;
  asset: string;
  initialCapitalUsd: number;
  realizedPnlUsd: number;
  lockedMarginUsd: number;
  availableBalanceUsd: number;
  equityUsd: number;
  lastTradeId: number | null;
  activeCohortId: string;
  source: 'paper_account_state' | 'reconstructed_from_ledger' | 'default_unpersisted';
}

export class PaperAccountLedger {
  private static readonly DEFAULT_COHORT_ID = 'PHASE_2_COOLDOWN_15M';

  private static round4(val: number): number {
    return Number(val.toFixed(4));
  }

  private static resolveDefaultInitialCapital(): number {
    const val = Number(process.env.PAPER_TRADING_BALANCE || 1000);
    return Number.isFinite(val) && val > 0 ? val : 1000;
  }

  /**
   * Reconstructs the persistent account balance for paper trading from PostgreSQL.
   * Never silently resets to 1000 when persisted state or closed trades exist.
   */
  public static async getOrReconstructBalance(
    exchange: string,
    mode: string = 'demo',
    asset: string = 'USDT'
  ): Promise<ReconciledPaperAccount> {
    const defaultInitial = this.resolveDefaultInitialCapital();

    try {
      const rows = await db
        .select()
        .from(paperAccountState)
        .where(
          and(
            eq(paperAccountState.exchange, exchange),
            eq(paperAccountState.mode, mode),
            eq(paperAccountState.asset, asset)
          )
        )
        .limit(1);

      if (rows && rows.length > 0) {
        const r = rows[0];
        return {
          exchange: r.exchange,
          mode: r.mode,
          asset: r.asset,
          initialCapitalUsd: this.round4(parseFloat(r.initialCapitalUsd)),
          realizedPnlUsd: this.round4(parseFloat(r.realizedPnlUsd)),
          lockedMarginUsd: this.round4(parseFloat(r.lockedMarginUsd)),
          availableBalanceUsd: this.round4(parseFloat(r.availableBalanceUsd)),
          equityUsd: this.round4(parseFloat(r.equityUsd)),
          lastTradeId: r.lastTradeId ?? null,
          activeCohortId: r.activeCohortId || this.DEFAULT_COHORT_ID,
          source: 'paper_account_state',
        };
      }

      // If no row exists yet in paper_account_state, reconstruct from trades + open positions
      const closedTrades = await db
        .select()
        .from(trades)
        .where(and(eq(trades.exchange, exchange), eq(trades.status, 'CLOSED')));

      const openPositions = await db
        .select()
        .from(positions)
        .where(and(eq(positions.exchange, exchange), eq(positions.status, 'OPEN')));

      if (closedTrades.length > 0 || openPositions.length > 0) {
        let realizedPnl = 0;
        let lastTradeId: number | null = null;
        for (const t of closedTrades) {
          const val = t.netPnl !== null && t.netPnl !== undefined
            ? parseFloat(t.netPnl)
            : t.pnl
              ? parseFloat(t.pnl)
              : 0;
          if (Number.isFinite(val)) realizedPnl += val;
          if (typeof t.id === 'number' && (lastTradeId === null || t.id > lastTradeId)) {
            lastTradeId = t.id;
          }
        }

        let lockedMargin = 0;
        for (const p of openPositions) {
          const m = p.margin ? parseFloat(p.margin) : 0;
          if (Number.isFinite(m)) lockedMargin += m;
        }

        const equity = this.round4(defaultInitial + realizedPnl);
        const available = this.round4(equity - lockedMargin);
        const activeCohort = process.env.ACTIVE_COHORT_ID || this.DEFAULT_COHORT_ID;

        try {
          await db
            .insert(paperAccountState)
            .values({
              exchange,
              mode,
              asset,
              initialCapitalUsd: defaultInitial.toFixed(8),
              realizedPnlUsd: realizedPnl.toFixed(8),
              lockedMarginUsd: lockedMargin.toFixed(8),
              availableBalanceUsd: available.toFixed(8),
              equityUsd: equity.toFixed(8),
              lastTradeId,
              activeCohortId: activeCohort,
              updatedAt: new Date(),
            })
            .onConflictDoNothing();
        } catch {
          // Ignore insert race or mock restriction
        }

        return {
          exchange,
          mode,
          asset,
          initialCapitalUsd: defaultInitial,
          realizedPnlUsd: this.round4(realizedPnl),
          lockedMarginUsd: this.round4(lockedMargin),
          availableBalanceUsd: available,
          equityUsd: equity,
          lastTradeId,
          activeCohortId: activeCohort,
          source: 'reconstructed_from_ledger',
        };
      }
    } catch {
      // Fallback handled below when DB is absent in unit tests
    }

    return {
      exchange,
      mode,
      asset,
      initialCapitalUsd: defaultInitial,
      realizedPnlUsd: 0,
      lockedMarginUsd: 0,
      availableBalanceUsd: defaultInitial,
      equityUsd: defaultInitial,
      lastTradeId: null,
      activeCohortId: process.env.ACTIVE_COHORT_ID || this.DEFAULT_COHORT_ID,
      source: 'default_unpersisted',
    };
  }

  /**
   * Transactionally reserves locked margin when opening or increasing a paper position.
   */
  public static async applyPositionOpenTx(
    tx: any,
    params: {
      exchange: string;
      mode?: string;
      asset?: string;
      marginDeltaUsd: number;
      activeCohortId?: string;
    }
  ): Promise<ReconciledPaperAccount | null> {
    if (!tx || typeof tx.select !== 'function') return null;

    const mode = params.mode || 'demo';
    const asset = params.asset || 'USDT';
    const defaultInitial = this.resolveDefaultInitialCapital();

    const rows = await tx
      .select()
      .from(paperAccountState)
      .where(
        and(
          eq(paperAccountState.exchange, params.exchange),
          eq(paperAccountState.mode, mode),
          eq(paperAccountState.asset, asset)
        )
      )
      .limit(1);

    const existing = rows?.[0];
    const initialCapital = existing ? parseFloat(existing.initialCapitalUsd) : defaultInitial;
    const realizedPnl = existing ? parseFloat(existing.realizedPnlUsd) : 0;
    const prevLocked = existing ? parseFloat(existing.lockedMarginUsd) : 0;
    const lockedMargin = this.round4(Math.max(0, prevLocked + params.marginDeltaUsd));
    const equity = this.round4(initialCapital + realizedPnl);
    const available = this.round4(equity - lockedMargin);
    const activeCohortId = params.activeCohortId || existing?.activeCohortId || this.DEFAULT_COHORT_ID;

    if (existing) {
      await tx
        .update(paperAccountState)
        .set({
          lockedMarginUsd: lockedMargin.toFixed(8),
          availableBalanceUsd: available.toFixed(8),
          equityUsd: equity.toFixed(8),
          activeCohortId,
          updatedAt: new Date(),
        })
        .where(eq(paperAccountState.id, existing.id));
    } else {
      await tx.insert(paperAccountState).values({
        exchange: params.exchange,
        mode,
        asset,
        initialCapitalUsd: initialCapital.toFixed(8),
        realizedPnlUsd: realizedPnl.toFixed(8),
        lockedMarginUsd: lockedMargin.toFixed(8),
        availableBalanceUsd: available.toFixed(8),
        equityUsd: equity.toFixed(8),
        lastTradeId: null,
        activeCohortId,
        updatedAt: new Date(),
      });
    }

    return {
      exchange: params.exchange,
      mode,
      asset,
      initialCapitalUsd: initialCapital,
      realizedPnlUsd: realizedPnl,
      lockedMarginUsd: lockedMargin,
      availableBalanceUsd: available,
      equityUsd: equity,
      lastTradeId: existing?.lastTradeId ?? null,
      activeCohortId,
      source: 'paper_account_state',
    };
  }

  /**
   * Transactionally applies realized net PnL and released margin when closing (full or partial) a paper trade.
   */
  public static async applyTradeCloseTx(
    tx: any,
    params: {
      exchange: string;
      mode?: string;
      asset?: string;
      netPnlDeltaUsd: number;
      releasedMarginUsd: number;
      tradeId?: number | null;
      activeCohortId?: string;
    }
  ): Promise<ReconciledPaperAccount | null> {
    if (!tx || typeof tx.select !== 'function') return null;

    const mode = params.mode || 'demo';
    const asset = params.asset || 'USDT';
    const defaultInitial = this.resolveDefaultInitialCapital();

    const rows = await tx
      .select()
      .from(paperAccountState)
      .where(
        and(
          eq(paperAccountState.exchange, params.exchange),
          eq(paperAccountState.mode, mode),
          eq(paperAccountState.asset, asset)
        )
      )
      .limit(1);

    const existing = rows?.[0];
    const initialCapital = existing ? parseFloat(existing.initialCapitalUsd) : defaultInitial;
    const prevRealizedPnl = existing ? parseFloat(existing.realizedPnlUsd) : 0;
    const prevLocked = existing ? parseFloat(existing.lockedMarginUsd) : 0;

    const realizedPnl = this.round4(prevRealizedPnl + params.netPnlDeltaUsd);
    const lockedMargin = this.round4(Math.max(0, prevLocked - params.releasedMarginUsd));
    const equity = this.round4(initialCapital + realizedPnl);
    const available = this.round4(equity - lockedMargin);
    const lastTradeId = params.tradeId ?? existing?.lastTradeId ?? null;
    const activeCohortId = params.activeCohortId || existing?.activeCohortId || this.DEFAULT_COHORT_ID;

    if (existing) {
      await tx
        .update(paperAccountState)
        .set({
          realizedPnlUsd: realizedPnl.toFixed(8),
          lockedMarginUsd: lockedMargin.toFixed(8),
          availableBalanceUsd: available.toFixed(8),
          equityUsd: equity.toFixed(8),
          lastTradeId,
          activeCohortId,
          updatedAt: new Date(),
        })
        .where(eq(paperAccountState.id, existing.id));
    } else {
      await tx.insert(paperAccountState).values({
        exchange: params.exchange,
        mode,
        asset,
        initialCapitalUsd: initialCapital.toFixed(8),
        realizedPnlUsd: realizedPnl.toFixed(8),
        lockedMarginUsd: lockedMargin.toFixed(8),
        availableBalanceUsd: available.toFixed(8),
        equityUsd: equity.toFixed(8),
        lastTradeId,
        activeCohortId,
        updatedAt: new Date(),
      });
    }

    return {
      exchange: params.exchange,
      mode,
      asset,
      initialCapitalUsd: initialCapital,
      realizedPnlUsd: realizedPnl,
      lockedMarginUsd: lockedMargin,
      availableBalanceUsd: available,
      equityUsd: equity,
      lastTradeId,
      activeCohortId,
      source: 'paper_account_state',
    };
  }
}

import { relations } from 'drizzle-orm';
import { boolean, integer, pgTable, serial, text, timestamp, numeric, jsonb, index, uniqueIndex } from 'drizzle-orm/pg-core';

// 1. Users Table (Linked with Firebase Auth UID)
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(), // Firebase Auth UID
  email: text('email').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Relationships for Users Table
export const usersRelations = relations(users, ({ many }) => ({
  trades: many(trades),
  positions: many(positions),
  settings: many(settings),
}));

// 2. Monitored Assets Table (Symbols configured for trading / monitoring)
export const monitoredAssets = pgTable('monitored_assets', {
  id: serial('id').primaryKey(),
  symbol: text('symbol').notNull().unique(), // e.g. "BTC/USDT", "ETH/USDT"
  exchange: text('exchange').default('bitget').notNull(),
  isActive: text('is_active').default('true').notNull(), // 'true' or 'false'
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 3. Blackboard Snapshots Table (Stores full agent snapshots for auditing and recovery)
export const blackboardSnapshots = pgTable('blackboard_snapshots', {
  id: serial('id').primaryKey(),
  symbol: text('symbol').notNull(),
  timeframe: text('timeframe').notNull(), // e.g., "1m", "5m", "15m", "1h", "4h", "1D"
  data: jsonb('data').notNull(), // Raw blackboard state including all agent scores and assessments
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('blackboard_snapshots_symbol_timeframe_idx').on(table.symbol, table.timeframe, table.createdAt)
]);

// 4. Signals / Supervisor Decisions Table (Decisions made by the Supervisor Agent)
export const supervisorDecisions = pgTable('supervisor_decisions', {
  id: serial('id').primaryKey(),
  symbol: text('symbol').notNull(),
  timeframe: text('timeframe').notNull(),
  direction: text('direction').notNull(), // "BUY", "SELL", "HOLD", "CLOSE"
  score: integer('score').notNull(), // Overall consensus score (e.g. -100 to 100)
  justification: text('justification').notNull(), // Human-readable rationale
  agentAssessments: jsonb('agent_assessments').notNull(), // Full break-down of agent inputs & weights
  status: text('status').default('PENDING_RISK').notNull(), // "PENDING_RISK", "APPROVED", "REJECTED_BY_RISK", "EXECUTED"
  cohortId: text('cohort_id').default('PHASE_1_BASELINE').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('supervisor_decisions_symbol_timeframe_idx').on(table.symbol, table.timeframe, table.createdAt),
  index('supervisor_decisions_cohort_idx').on(table.cohortId)
]);

// Relationships for Supervisor Decisions
export const supervisorDecisionsRelations = relations(supervisorDecisions, ({ many }) => ({
  trades: many(trades),
}));

// 5. Trades / Orders Table (Live & paper-trading trade tracking)
export const trades = pgTable('trades', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id)
    .notNull(),
  decisionId: integer('decision_id')
    .references(() => supervisorDecisions.id),
  symbol: text('symbol').notNull(),
  exchange: text('exchange').default('bitget').notNull(),
  side: text('side').notNull(), // "LONG" or "SHORT"
  positionType: text('position_type').default('futures').notNull(), // "spot" or "futures"
  leverage: integer('leverage').default(1).notNull(),
  entryPrice: numeric('entry_price', { precision: 20, scale: 8 }).notNull(),
  exitPrice: numeric('exit_price', { precision: 20, scale: 8 }),
  quantity: numeric('quantity', { precision: 20, scale: 8 }).notNull(),
  stopLoss: numeric('stop_loss', { precision: 20, scale: 8 }),
  takeProfit: numeric('take_profit', { precision: 20, scale: 8 }),
  status: text('status').default('OPEN').notNull(), // "OPEN", "CLOSED", "CANCELLED"
  pnl: numeric('pnl', { precision: 20, scale: 8 }), // Realized PnL
  pnlPercentage: numeric('pnl_percentage', { precision: 10, scale: 4 }), // PnL %
  entryTime: timestamp('entry_time').defaultNow().notNull(),
  exitTime: timestamp('exit_time'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  clientOid: text('client_oid'),
  positionId: integer('position_id'),
  contracts: numeric('contracts', { precision: 20, scale: 8 }),
  nominal: numeric('nominal', { precision: 20, scale: 8 }),
  margin: numeric('margin', { precision: 20, scale: 8 }),
  grossPnl: numeric('gross_pnl', { precision: 20, scale: 8 }),
  fee: numeric('fee', { precision: 20, scale: 8 }),
  funding: numeric('funding', { precision: 20, scale: 8 }).default('0'),
  netPnl: numeric('net_pnl', { precision: 20, scale: 8 }),
  closeReason: text('close_reason'),
  cohortId: text('cohort_id').default('PHASE_1_BASELINE').notNull(),
}, (table) => [
  index('trades_user_status_idx').on(table.userId, table.status),
  index('trades_symbol_status_idx').on(table.symbol, table.status),
  index('trades_client_oid_idx').on(table.clientOid),
  index('trades_position_id_idx').on(table.positionId),
  index('trades_cohort_status_idx').on(table.cohortId, table.status)
]);

// Relationships for Trades Table
export const tradesRelations = relations(trades, ({ one }) => ({
  user: one(users, {
    fields: [trades.userId],
    references: [users.id],
  }),
  decision: one(supervisorDecisions, {
    fields: [trades.decisionId],
    references: [supervisorDecisions.id],
  }),
}));

// 6. Audit Logs Table (For the Audit Agent)
export const auditLogs = pgTable('audit_logs', {
  id: serial('id').primaryKey(),
  timestamp: timestamp('timestamp').defaultNow().notNull(),
  level: text('level').default('INFO').notNull(), // "INFO", "WARN", "ERROR", "DEBUG"
  agentName: text('agent_name').notNull(), // e.g. "TechnicalAnalyst", "RiskManager", "Supervisor"
  message: text('message').notNull(),
  payload: jsonb('payload'), // Context data (prompts, responses, stats, errors)
}, (table) => [
  index('audit_logs_timestamp_idx').on(table.timestamp),
  index('audit_logs_agent_name_idx').on(table.agentName)
]);

// 7. Learning Performance Table (For the Learning Agent to optimize weights/params)
export const learningPerformance = pgTable('learning_performance', {
  id: serial('id').primaryKey(),
  symbol: text('symbol').notNull(),
  agentName: text('agent_name').notNull(), // Agent name being optimized
  parameterKey: text('parameter_key').notNull(), // e.g., "rsi_period", "weight_technical"
  parameterValue: text('parameter_value').notNull(), // Saved value
  performanceMetric: text('performance_metric').notNull(), // "win_rate", "profit_factor", etc.
  metricValue: numeric('metric_value', { precision: 10, scale: 4 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 8. Settings Table (Trading parameters, risk rules, and exchange API references)
// FIXED C12: Composite unique index on (user_id, key) instead of global unique on key
export const settings = pgTable('settings', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id)
    .notNull(),
  key: text('key').notNull(), // e.g. "global_risk_limit", "kelly_multiplier"
  value: jsonb('value').notNull(), // Multi-valued risk settings in structured JSON
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('settings_user_key_idx').on(table.userId, table.key)
]);

// Relationships for Settings Table
export const settingsRelations = relations(settings, ({ one }) => ({
  user: one(users, {
    fields: [settings.userId],
    references: [users.id],
  }),
}));

// 9. Market Candles Table (Historical candlesticks for backtesting and analytics)
export const marketCandles = pgTable('market_candles', {
  id: serial('id').primaryKey(),
  symbol: text('symbol').notNull(),
  timeframe: text('timeframe').notNull(), // e.g. "1m", "5m", "15m"
  open: numeric('open', { precision: 20, scale: 8 }).notNull(),
  high: numeric('high', { precision: 20, scale: 8 }).notNull(),
  low: numeric('low', { precision: 20, scale: 8 }).notNull(),
  close: numeric('close', { precision: 20, scale: 8 }).notNull(),
  volume: numeric('volume', { precision: 20, scale: 8 }).notNull(),
  timestamp: timestamp('timestamp').notNull(),
}, (table) => [
  index('market_candles_symbol_tf_ts_idx').on(table.symbol, table.timeframe, table.timestamp)
]);

// 10. Market Tickers Table (Historical ticker metrics including open interest)
export const marketTickers = pgTable('market_tickers', {
  id: serial('id').primaryKey(),
  symbol: text('symbol').notNull(),
  lastPrice: numeric('last_price', { precision: 20, scale: 8 }).notNull(),
  holdingAmount: numeric('holding_amount', { precision: 20, scale: 8 }).notNull(), // Open Interest / holding amount
  fundingRate: numeric('funding_rate', { precision: 10, scale: 8 }).notNull(),
  timestamp: timestamp('timestamp').defaultNow().notNull(),
}, (table) => [
  index('market_tickers_symbol_timestamp_idx').on(table.symbol, table.timestamp)
]);

// 11. Orders Table (Deterministic order intent tracking & clientOid idempotency)
export const orders = pgTable('orders', {
  id: serial('id').primaryKey(),
  clientOid: text('client_oid').notNull().unique(),
  symbol: text('symbol').notNull(),
  exchange: text('exchange').default('kraken'),
  side: text('side').notNull(), // "BUY" or "SELL"
  orderType: text('order_type').default('MARKET').notNull(),
  size: numeric('size', { precision: 20, scale: 8 }).notNull(),
  stopLoss: numeric('stop_loss', { precision: 20, scale: 8 }),
  takeProfit: numeric('take_profit', { precision: 20, scale: 8 }),
  leverage: integer('leverage').default(10).notNull(),
  status: text('status').default('CREATED').notNull(), // CREATED, SUBMITTING, UNKNOWN, OPEN, FILLED, PARTIALLY_FILLED, CANCELED, REJECTED, FAILED
  cycleId: text('cycle_id'),
  retryCount: integer('retry_count').default(0).notNull(),
  exchangeOrderId: text('exchange_order_id'),
  fillPrice: numeric('fill_price', { precision: 20, scale: 8 }),
  fee: numeric('fee', { precision: 20, scale: 8 }),
  errorDetails: text('error_details'),
  cohortId: text('cohort_id').default('PHASE_1_BASELINE').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('orders_client_oid_idx').on(table.clientOid),
  index('orders_status_idx').on(table.status),
  index('orders_symbol_status_idx').on(table.symbol, table.status),
  index('orders_cohort_idx').on(table.cohortId)
]);

// 12. Positions Table (Active and historical market exposure per exchange)
export const positions = pgTable('positions', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id)
    .notNull(),
  symbol: text('symbol').notNull(),
  exchange: text('exchange').default('kraken').notNull(),
  side: text('side').notNull(), // "LONG" or "SHORT"
  status: text('status').default('OPEN').notNull(), // "OPEN", "CLOSED"
  contracts: numeric('contracts', { precision: 20, scale: 8 }).notNull(),
  quantity: numeric('quantity', { precision: 20, scale: 8 }).notNull(),
  nominal: numeric('nominal', { precision: 20, scale: 8 }).notNull(),
  margin: numeric('margin', { precision: 20, scale: 8 }).notNull(),
  leverage: integer('leverage').default(10).notNull(),
  entryPrice: numeric('entry_price', { precision: 20, scale: 8 }).notNull(),
  exitPrice: numeric('exit_price', { precision: 20, scale: 8 }),
  stopLoss: numeric('stop_loss', { precision: 20, scale: 8 }),
  takeProfit: numeric('take_profit', { precision: 20, scale: 8 }),
  unrealizedPnl: numeric('unrealized_pnl', { precision: 20, scale: 8 }).default('0'),
  realizedPnl: numeric('realized_pnl', { precision: 20, scale: 8 }).default('0'),
  clientOid: text('client_oid'),
  closeReason: text('close_reason'),
  protectionStatus: text('protection_status').default('UNPROTECTED'), // "PROTECTED", "PARTIALLY_PROTECTED", "UNPROTECTED", "UNKNOWN"
  protectionMethod: text('protection_method').default('ATR_DYNAMIC'), // "ATR_DYNAMIC", "FIXED_RISK_RATIO", "MANUAL"
  slOrderId: text('sl_order_id'),
  tpOrderId: text('tp_order_id'),
  lastProtectionValidation: timestamp('last_protection_validation'),
  // Estado del ladder P0–P3 (sobrevive a reinicios): etapa y SL inicial para calcular R correctamente.
  ladderStage: text('ladder_stage'),
  initialStopLoss: numeric('initial_stop_loss', { precision: 20, scale: 8 }),
  // Seguimiento del trailing (sobrevive a reinicios): extremos de precio y máximo R favorable desde la entrada.
  highestPriceSinceEntry: numeric('highest_price_since_entry', { precision: 20, scale: 8 }),
  lowestPriceSinceEntry: numeric('lowest_price_since_entry', { precision: 20, scale: 8 }),
  maxFavorableR: numeric('max_favorable_r', { precision: 12, scale: 6 }),
  openedAt: timestamp('opened_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  closedAt: timestamp('closed_at'),
  cohortId: text('cohort_id').default('PHASE_1_BASELINE').notNull(),
}, (table) => [
  index('positions_symbol_status_idx').on(table.symbol, table.status),
  index('positions_exchange_status_idx').on(table.exchange, table.status),
  index('positions_client_oid_idx').on(table.clientOid),
  index('positions_protection_status_idx').on(table.protectionStatus),
  index('positions_cohort_status_idx').on(table.cohortId, table.status)
]);

export const positionsRelations = relations(positions, ({ one, many }) => ({
  user: one(users, {
    fields: [positions.userId],
    references: [users.id],
  }),
  trades: many(trades),
}));

// 13. Trade Cooldowns Table (Mandatory 15-minute post-close cooldown persistence across restarts)
export const tradeCooldowns = pgTable('trade_cooldowns', {
  id: serial('id').primaryKey(),
  exchange: text('exchange').default('kraken').notNull(),
  symbol: text('symbol').notNull(),
  lastPositionId: integer('last_position_id'),
  lastCloseReason: text('last_close_reason'),
  lastClosedAt: timestamp('last_closed_at').notNull(),
  cooldownExpiresAt: timestamp('cooldown_expires_at').notNull(),
  durationSeconds: integer('duration_seconds').default(900).notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('trade_cooldowns_exchange_symbol_idx').on(table.exchange, table.symbol),
]);

// 14. Experiment Cohorts Table (Logical phase separation, persistent bootstrap limits & circuit breakers)
export const experimentCohorts = pgTable('experiment_cohorts', {
  cohortId: text('cohort_id').primaryKey(),
  name: text('name').notNull(),
  exchange: text('exchange').default('kraken').notNull(),
  status: text('status').default('PAUSED').notNull(), // COMPLETED_LOCKED | ACTIVE | PAUSED
  riskMode: text('risk_mode').default('INITIAL_BOOTSTRAP').notNull(), // INITIAL_BOOTSTRAP | KELLY_REVIEW_REQUIRED | EMPIRICAL_QUARTER_KELLY | BASELINE_LOCKED
  initialCapitalUsd: numeric('initial_capital_usd', { precision: 20, scale: 8 }).notNull(),
  currentEquityUsd: numeric('current_equity_usd', { precision: 20, scale: 8 }).notNull(),
  athEquityUsd: numeric('ath_equity_usd', { precision: 20, scale: 8 }).notNull(),
  dayStartEquityUsd: numeric('day_start_equity_usd', { precision: 20, scale: 8 }).notNull(),
  dayStartDate: text('day_start_date').notNull(), // YYYY-MM-DD UTC
  realizedPnlUsd: numeric('realized_pnl_usd', { precision: 20, scale: 8 }).default('0').notNull(),
  dailyRealizedPnlUsd: numeric('daily_realized_pnl_usd', { precision: 20, scale: 8 }).default('0').notNull(),
  closedTradesCount: integer('closed_trades_count').default(0).notNull(),
  winningTradesCount: integer('winning_trades_count').default(0).notNull(),
  losingTradesCount: integer('losing_trades_count').default(0).notNull(),
  consecutiveLosses: integer('consecutive_losses').default(0).notNull(),
  bootstrapRiskPct: numeric('bootstrap_risk_pct', { precision: 10, scale: 6 }).default('0.005000').notNull(),
  bootstrapMaxRiskUsd: numeric('bootstrap_max_risk_usd', { precision: 20, scale: 8 }).default('5.00000000').notNull(),
  bootstrapMaxNotionalMult: numeric('bootstrap_max_notional_mult', { precision: 10, scale: 4 }).default('1.5000').notNull(),
  estimatedRoundTripFeeRate: numeric('estimated_round_trip_fee_rate', { precision: 10, scale: 6 }).default('0.001000').notNull(),
  slippageReserveRate: numeric('slippage_reserve_rate', { precision: 10, scale: 6 }).default('0.000500').notNull(),
  maxDailyLossPct: numeric('max_daily_loss_pct', { precision: 10, scale: 6 }).default('0.030000').notNull(),
  maxDrawdownPct: numeric('max_drawdown_pct', { precision: 10, scale: 6 }).default('0.080000').notNull(),
  bootstrapMaxDrawdownPct: numeric('bootstrap_max_drawdown_pct', { precision: 10, scale: 6 }).default('0.050000').notNull(),
  bootstrapMaxConsecutiveLosses: integer('bootstrap_max_consecutive_losses').default(10).notNull(),
  kellyMinTrades: integer('kelly_min_trades').default(20).notNull(),
  kellyTransitionApproved: boolean('kelly_transition_approved').default(false).notNull(),
  kellyEvaluationReport: jsonb('kelly_evaluation_report'),
  pauseReason: text('pause_reason'),
  pausedAt: timestamp('paused_at'),
  startedAt: timestamp('started_at').defaultNow().notNull(),
  endedAt: timestamp('ended_at'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 15. Paper Account State Table (Single source of truth for persisted paper trading balance & margin)
export const paperAccountState = pgTable('paper_account_state', {
  id: serial('id').primaryKey(),
  exchange: text('exchange').default('kraken').notNull(),
  mode: text('mode').default('demo').notNull(),
  asset: text('asset').default('USDT').notNull(),
  initialCapitalUsd: numeric('initial_capital_usd', { precision: 20, scale: 8 }).notNull(),
  realizedPnlUsd: numeric('realized_pnl_usd', { precision: 20, scale: 8 }).default('0').notNull(),
  lockedMarginUsd: numeric('locked_margin_usd', { precision: 20, scale: 8 }).default('0').notNull(),
  availableBalanceUsd: numeric('available_balance_usd', { precision: 20, scale: 8 }).notNull(),
  equityUsd: numeric('equity_usd', { precision: 20, scale: 8 }).notNull(),
  lastTradeId: integer('last_trade_id'),
  activeCohortId: text('active_cohort_id').default('PHASE_2_COOLDOWN_15M').notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  uniqueIndex('paper_account_state_exchange_mode_asset_uidx').on(table.exchange, table.mode, table.asset),
]);






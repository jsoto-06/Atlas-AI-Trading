import { relations } from 'drizzle-orm';
import { integer, pgTable, serial, text, timestamp, numeric, jsonb, index } from 'drizzle-orm/pg-core';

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
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('supervisor_decisions_symbol_timeframe_idx').on(table.symbol, table.timeframe, table.createdAt)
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
}, (table) => [
  index('trades_user_status_idx').on(table.userId, table.status),
  index('trades_symbol_status_idx').on(table.symbol, table.status),
  index('trades_client_oid_idx').on(table.clientOid),
  index('trades_position_id_idx').on(table.positionId)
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
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('orders_client_oid_idx').on(table.clientOid),
  index('orders_status_idx').on(table.status),
  index('orders_symbol_status_idx').on(table.symbol, table.status)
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
  openedAt: timestamp('opened_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  closedAt: timestamp('closed_at'),
}, (table) => [
  index('positions_symbol_status_idx').on(table.symbol, table.status),
  index('positions_exchange_status_idx').on(table.exchange, table.status),
  index('positions_client_oid_idx').on(table.clientOid),
  index('positions_protection_status_idx').on(table.protectionStatus),
]);

export const positionsRelations = relations(positions, ({ one, many }) => ({
  user: one(users, {
    fields: [positions.userId],
    references: [users.id],
  }),
  trades: many(trades),
}));






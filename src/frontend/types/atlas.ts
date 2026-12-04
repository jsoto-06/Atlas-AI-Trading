/**
 * Tipos de las respuestas reales de la API del motor (sólo los campos que usa el panel).
 */

export interface HealthInfo {
  status: 'HEALTHY' | 'DEGRADED' | string;
  database: string;
  activeExchange: 'kraken' | 'bitget' | 'hyperliquid' | string;
  activeMode: 'real' | 'demo' | string;
  uptime: number;
  timestamp: number;
}

export interface CooldownInfo {
  active: boolean;
  remainingSeconds: number;
  lastCloseReason: string | null;
  lastClosedAt: number | null;
}

export interface EngineStatus {
  running: boolean;
  state: string;
  modo: 'REAL' | 'DEMO' | string;
  exchange: string;
  symbol: string;
  timeframe: string;
  intervalMs: number;
  lastCycleAt: number | null;
  lastCycleError: string | null;
  totalCycles: number;
  totalDispatches: number;
  activeCohortId: string;
  cooldown?: CooldownInfo;
  registeredAgents?: string[];
}

export interface PositionInfo {
  symbol: string;
  side: 'LONG' | 'SHORT';
  quantity: number;
  entryPrice: number;
  unrealizedPnl: number;
  leverage: number;
  stopLoss: number | null;
  takeProfit: number | null;
  protectionStatus: string;
  slOrderId?: string | null;
  tpOrderId?: string | null;
  notionalUsd?: number;
  marginUsd?: number;
}

export interface BalancesInfo {
  exchange: string;
  demo: number | null;
  real: number | null;
  activeMode: 'real' | 'demo' | string;
  balanceError?: string | null;
  position: PositionInfo | null;
}

export interface CohortInfo {
  cohortId: string;
  name: string;
  status: 'ACTIVE' | 'PAUSED' | 'COMPLETED_LOCKED' | string;
  riskMode: string;
  initialCapitalUsd: number;
  currentEquityUsd: number;
  athEquityUsd: number;
  realizedPnlUsd: number;
  dailyRealizedPnlUsd: number;
  closedTradesCount: number;
  winningTradesCount: number;
  losingTradesCount: number;
  consecutiveLosses: number;
  maxDailyLossPct: number;
  maxDrawdownPct: number;
  kellyMinTrades: number;
  pauseReason: string | null;
  pausedAt: string | null;
}

export interface AgentAssessmentView {
  agentName: string;
  timestamp: number;
  score: number;
  confidence: number;
  justification?: string;
  data?: Record<string, any>;
}

export interface BlackboardSlot {
  price: number | null;
  priceTimestamp: number | null;
  assessments: Record<string, AgentAssessmentView>;
}

export interface TradeRow {
  id: number;
  positionId: number | null;
  symbol: string;
  side: 'LONG' | 'SHORT';
  entryPrice: string;
  exitPrice: string | null;
  quantity: string;
  nominal: string | null;
  grossPnl: string | null;
  fee: string | null;
  netPnl: string | null;
  pnl: string | null;
  status: string;
  closeReason: string | null;
  entryTime: string;
  exitTime: string | null;
}

export interface OrderRow {
  id: number;
  clientOid: string;
  symbol: string;
  side: string;
  orderType: string;
  size: string;
  status: string;
  fillPrice: string | null;
  fee: string | null;
  errorDetails: string | null;
  createdAt: string;
}

export interface AuditLogRow {
  id: number;
  timestamp: string;
  level: string;
  agentName: string;
  message: string;
  payload?: any;
}

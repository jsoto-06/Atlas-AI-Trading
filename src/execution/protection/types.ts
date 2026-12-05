/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type ProtectionStatus =
  | 'PROTECTED'            // Protección confirmada (SL y TP verificados y activos)
  | 'PARTIALLY_PROTECTED'  // Protección parcial (falta SL o falta TP)
  | 'UNPROTECTED'          // Sin protección confirmada (riesgo activo)
  | 'UNKNOWN';             // Estado no verificable (error de API o exchange inalcanzable)

export type ProtectionMethod =
  | 'ATR_DYNAMIC'          // Niveles dinámicos calculados matemáticamente por RiskManager mediante ATR
  | 'FIXED_RISK_RATIO'     // Ratio fijo de salvaguarda
  | 'MANUAL';              // Configuración manual del operador

export type LadderStage =
  | 'INITIAL'
  | 'PARTIAL_1_DONE'
  | 'BE_LOCKED'
  | 'PARTIAL_2_DONE'
  | 'CHAND_LADDER';

export interface PositionProtection {
  positionId: number | string;
  exchange: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  calculationMethod: ProtectionMethod;
  timestamp: number;
  status: ProtectionStatus;
  lastValidated: number;
  slOrderId?: string;
  tpOrderId?: string;
  slStatus?: 'PENDING' | 'ACTIVE' | 'FILLED' | 'CANCELLED';
  tpStatus?: 'PENDING' | 'ACTIVE' | 'FILLED' | 'CANCELLED';
  validationErrors?: string[];
  atrValue?: number;
  riskRewardRatio?: number;
  // Campos del ladder de parciales y trailing stop (Prioridad P3)
  initialStopLoss?: number;
  initialContracts?: number;
  ladderStage?: LadderStage;
  highestPriceSinceEntry?: number;
  lowestPriceSinceEntry?: number;
  maxFavorableR?: number;
  /** Últimos valores de seguimiento guardados en PostgreSQL (para escribir solo cuando cambian). */
  persistedTracking?: { highest: number; lowest: number; maxR: number };
  /** Último nivel de Stop Loss confirmado en el exchange (puede diferir de stopLoss hasta sincronizar). */
  exchangeStopLoss?: number;
  /** SL recuperado de DB ya situado en zona de ganancia (breakeven/trailing previo al reinicio). */
  inferredProfitLock?: boolean;
}

export interface ProtectiveOrderRequest {
  symbol: string;
  side: 'BUY' | 'SELL';
  contracts: number;
  stopLoss: number;
  takeProfit: number;
  clientOid: string;
  positionId?: number | string;
  slOrderType?: 'STP' | 'STOP_LIMIT';
  slLimitPrice?: number;
  tpOrderType?: 'TAKE_PROFIT' | 'LIMIT_POST_ONLY';
  tpReduceOnly?: boolean;
}

export interface ProtectiveOrdersResult {
  success: boolean;
  status: ProtectionStatus;
  slOrderId?: string;
  tpOrderId?: string;
  slOrderType?: 'STP' | 'STOP_LIMIT';
  tpOrderType?: 'TAKE_PROFIT' | 'LIMIT_POST_ONLY';
  slLimitPrice?: number;
  error?: string;
}

export interface ProtectionTriggerResult {
  triggered: boolean;
  reason?: 'STOP_LOSS' | 'TAKE_PROFIT' | 'TIME_STOP_90M';
  targetPrice?: number;
  executedPrice?: number;
}

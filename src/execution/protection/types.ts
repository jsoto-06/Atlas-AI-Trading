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
}

export interface ProtectiveOrderRequest {
  symbol: string;
  side: 'BUY' | 'SELL';
  contracts: number;
  stopLoss: number;
  takeProfit: number;
  clientOid: string;
  positionId?: number | string;
}

export interface ProtectiveOrdersResult {
  success: boolean;
  status: ProtectionStatus;
  slOrderId?: string;
  tpOrderId?: string;
  error?: string;
}

export interface ProtectionTriggerResult {
  triggered: boolean;
  reason?: 'STOP_LOSS' | 'TAKE_PROFIT';
  targetPrice?: number;
  executedPrice?: number;
}

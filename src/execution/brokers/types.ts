/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { OrderRequest, ExecutionResult } from '../types.ts';
import { ProtectiveOrderRequest, ProtectiveOrdersResult } from '../protection/types.ts';

export type { ProtectiveOrderRequest, ProtectiveOrdersResult };

export type ExchangeId = 'bitget' | 'kraken' | 'hyperliquid' | 'mock';

export interface PositionInfo {
  size: number;
  entryPrice: number;
  unrealizedPnl: number;
  holdSide?: string;
  rawSymbol?: string;
  marginCoin?: string;
  stopLoss?: number;
  takeProfit?: number;
  protectionStatus?: string;
  protectionMethod?: string;
  slOrderId?: string;
  tpOrderId?: string;
  lastValidated?: number;
  queryVerified?: boolean;
  /**
   * Instante (ms epoch) en el que la posición fue abierta. Usado por el gate
   * anti-flip (FlipGuard) para medir el hold mínimo antes de permitir un giro.
   * `undefined` => edad desconocida => el gate bloquea el flip (fail-safe).
   */
  openedAt?: number;
}

export interface ProtectiveOrderIds {
  slOrderId?: string;
  tpOrderId?: string;
}

export interface ProtectiveCancellationResult {
  slCancelled?: boolean;
  tpCancelled?: boolean;
  success: boolean;
  errors?: string[];
}

export interface PositionQueryResult {
  verified: boolean;
  position: PositionInfo | null;
  error?: string;
}

export interface BrokerAccountState {
  availableBalance: number;
  lockedMargin: number;
  unrealizedPnl: number;
  totalEquity: number;
  asset: string;
}

export interface TickerInfo {
  symbol: string;
  price: number;
  volume24h: number;
  high24h: number;
  low24h: number;
  timestamp: number;
}

export interface OrderQueryInfo {
  orderId?: string;
  clientOid?: string;
  symbol?: string;
  state?: string;
  status?: string;
  price?: string;
  priceAvg?: string;
  size?: string;
  [key: string]: any;
}

export interface InstrumentSpec {
  symbol: string;
  minOrderSize: number;
  stepSize: number;
  minNotional: number;
  tickSize: number;
  maxLeverage: number;
}

/**
 * Contrato unificado e independiente para adaptadores de corretaje de futuros.
 * Desacopla la capa de ejecución (OrderRouter, OrderManager, RiskManager)
 * de las peculiaridades de cada exchange (Bitget, Kraken, etc.).
 */
export interface IExchangeBroker {
  readonly exchangeId: ExchangeId;
  readonly nombreBroker: string;

  /**
   * Verifica si las credenciales de API requeridas están presentes en el entorno.
   */
  isConfigured(): boolean;

  /**
   * Ejecuta una orden de futuros en el exchange (Market o Limit).
   */
  executeOrder(request: OrderRequest): Promise<ExecutionResult>;

  /**
   * Consulta el balance disponible para un activo de margen (ej. USDT, USD).
   */
  getBalance(asset: string): Promise<number>;

  /**
   * Consulta el estado contable completo (balance disponible, margen bloqueado, PnL flotante y equity total).
   */
  getAccountState?(asset?: string): Promise<BrokerAccountState>;

  /**
   * Consulta la equity total de la cuenta (availableBalance + lockedMargin + unrealizedPnl).
   */
  getEquity?(asset?: string): Promise<number>;

  /**
   * Consulta la posición activa actual para un símbolo.
   */
  getPosition(symbol: string): Promise<PositionInfo | null>;

  /**
   * Cierra de forma inmediata cualquier posición abierta para un símbolo.
   */
  closePosition(symbol: string, closeReason?: string): Promise<ExecutionResult>;

  /**
   * Configura órdenes protectoras (Stop Loss y Take Profit) para una posición.
   */
  setupProtectiveOrders?(request: ProtectiveOrderRequest): Promise<ProtectiveOrdersResult>;

  /**
   * Cancela una orden individual por su orderId o clientOid.
   * Garantiza que órdenes manuales o de otras estrategias nunca se toquen.
   */
  cancelIndividualOrder?(symbol: string, orderIdOrClientOid: string): Promise<boolean>;

  /**
   * Cancela exclusivamente las órdenes protectoras (slOrderId y/o tpOrderId) pertenecientes a una posición.
   */
  cancelProtectiveOrders?(symbol: string, orderIds?: ProtectiveOrderIds): Promise<ProtectiveCancellationResult>;

  /**
   * Consulta fehacientemente la posición en el exchange y valida si la respuesta es verificada.
   */
  getVerifiedPosition?(symbol: string): Promise<PositionQueryResult>;

  /**
   * Consulta el estado de una orden en el exchange mediante clientOid idempotente.
   */
  getOrderByClientOid(symbol: string, clientOid: string): Promise<OrderQueryInfo | null>;

  /**
   * Ajusta el apalancamiento objetivo para el símbolo en el exchange.
   */
  setLeverage(symbol: string, leverage: number, holdSide?: 'long' | 'short'): Promise<boolean>;

  /**
   * Consulta el precio de mercado actual.
   */
  getMarketPrice(symbol: string): Promise<number>;

  /**
   * Consulta las estadísticas de ticker en tiempo real.
   */
  getTicker(symbol: string): Promise<TickerInfo | null>;
}

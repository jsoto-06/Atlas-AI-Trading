/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type ExecutionEventType =
  | 'ORDER_SUBMITTED'
  | 'ORDER_FILLED'
  | 'ORDER_PARTIALLY_FILLED'
  | 'ORDER_CANCELED'
  | 'ORDER_REJECTED'
  | 'POSITION_OPENED'
  | 'POSITION_UPDATED'
  | 'POSITION_CLOSED'
  | 'DRIFT_DETECTED';

export type PositionSide = 'LONG' | 'SHORT';
export type OrderSide = 'BUY' | 'SELL';

export interface ExecutionEvent {
  eventType: ExecutionEventType;
  exchange: 'kraken' | 'bitget' | 'hyperliquid';
  symbol: string;
  side: OrderSide | PositionSide;
  clientOid?: string;
  orderId?: string;
  price?: number;        // Requested / intended price
  fillPrice?: number;    // Executed fill price
  contracts?: number;    // Contract units
  quantity?: number;     // Asset units (e.g. BTC)
  nominal?: number;      // Notional USD value
  margin?: number;       // Margin collateral USD
  leverage?: number;     // Leverage multiplier
  stopLoss?: number;
  takeProfit?: number;
  grossPnl?: number;     // Realized gross PnL
  fee?: number;          // Trading fees
  funding?: number;      // Funding fees
  netPnl?: number;       // Net realized PnL
  closeReason?: string;  // Reason for closure
  timestamp: number;
  rawPayload?: any;
}

export type ExecutionEventCallback = (event: ExecutionEvent) => Promise<void> | void;

export interface IExecutionEventListener {
  readonly exchange: string;
  onExecutionEvent(callback: ExecutionEventCallback): void;
  offExecutionEvent(callback: ExecutionEventCallback): void;
  emitExecutionEvent(event: ExecutionEvent): void;
  disconnect?(): Promise<void> | void;
}

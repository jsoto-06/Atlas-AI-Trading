/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { IExecutionEventListener, ExecutionEvent, ExecutionEventCallback } from './types.ts';
import { BitgetWebSocketListener, WSOrderEvent, WSPositionEvent } from '../websocket-listener.ts';

/**
 * Adaptador de Oyente de Ejecución para Bitget (BitgetExecutionListener).
 * 
 * Adapta los eventos WebSocket privados de Bitget (`WSOrderEvent`, `WSPositionEvent`)
 * al formato común de eventos unificados `ExecutionEvent`.
 */
export class BitgetExecutionListener implements IExecutionEventListener {
  private static instance: BitgetExecutionListener | null = null;
  public readonly exchange = 'bitget';
  private wsListener: BitgetWebSocketListener;
  private callbacks: Set<ExecutionEventCallback> = new Set();

  private boundOrderHandler: (e: WSOrderEvent) => Promise<void>;
  private boundPositionHandler: (e: WSPositionEvent) => Promise<void>;

  public static getInstance(wsListener?: BitgetWebSocketListener): BitgetExecutionListener {
    if (!BitgetExecutionListener.instance) {
      BitgetExecutionListener.instance = new BitgetExecutionListener(wsListener);
    }
    return BitgetExecutionListener.instance;
  }

  constructor(wsListener?: BitgetWebSocketListener) {
    this.wsListener = wsListener || BitgetWebSocketListener.getInstance();

    this.boundOrderHandler = async (event: WSOrderEvent) => {
      const unifiedEvent: ExecutionEvent = {
        eventType: event.status === 'FILLED' ? 'ORDER_FILLED' :
                   event.status === 'PARTIALLY_FILLED' ? 'ORDER_PARTIALLY_FILLED' :
                   event.status === 'CANCELLED' ? 'ORDER_CANCELED' : 'ORDER_SUBMITTED',
        exchange: 'bitget',
        symbol: event.symbol,
        side: event.side,
        orderId: event.orderId,
        clientOid: event.clientOrderId,
        price: event.price,
        fillPrice: event.fillPrice,
        contracts: event.size,
        quantity: event.size,
        timestamp: event.timestamp || Date.now(),
        rawPayload: event
      };
      this.emitExecutionEvent(unifiedEvent);
    };

    this.boundPositionHandler = async (event: WSPositionEvent) => {
      const unifiedEvent: ExecutionEvent = {
        eventType: event.totalSize === 0 ? 'POSITION_CLOSED' : 'POSITION_UPDATED',
        exchange: 'bitget',
        symbol: event.symbol,
        side: event.holdSide === 'long' ? 'LONG' : 'SHORT',
        fillPrice: event.entryPrice,
        contracts: event.totalSize,
        quantity: event.totalSize,
        grossPnl: event.unrealizedPnL,
        timestamp: event.timestamp || Date.now(),
        rawPayload: event
      };
      this.emitExecutionEvent(unifiedEvent);
    };

    this.wsListener.onOrderUpdate(this.boundOrderHandler);
  }

  public onExecutionEvent(callback: ExecutionEventCallback): void {
    this.callbacks.add(callback);
  }

  public offExecutionEvent(callback: ExecutionEventCallback): void {
    this.callbacks.delete(callback);
  }

  public emitExecutionEvent(event: ExecutionEvent): void {
    for (const callback of this.callbacks) {
      try {
        const result = callback(event);
        if (result instanceof Promise) {
          result.catch(err => {
            console.error('[BitgetExecutionListener] Error in async callback:', err);
          });
        }
      } catch (err) {
        console.error('[BitgetExecutionListener] Error in sync callback:', err);
      }
    }
  }

  public async disconnect(): Promise<void> {
    this.wsListener.offOrderUpdate(this.boundOrderHandler);
    this.callbacks.clear();
  }
}

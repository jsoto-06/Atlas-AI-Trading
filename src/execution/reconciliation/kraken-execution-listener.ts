/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { IExecutionEventListener, ExecutionEvent, ExecutionEventCallback } from './types.ts';

/**
 * Oyente de eventos de ejecución para Kraken Futures (KrakenExecutionListener).
 * 
 * Emite y despacha eventos de ejecución de Kraken (Paper Trading y Live)
 * desacoplados de la reconciliación central.
 */
export class KrakenExecutionListener implements IExecutionEventListener {
  private static instance: KrakenExecutionListener | null = null;
  public readonly exchange = 'kraken';
  private callbacks: Set<ExecutionEventCallback> = new Set();

  public static getInstance(): KrakenExecutionListener {
    if (!KrakenExecutionListener.instance) {
      KrakenExecutionListener.instance = new KrakenExecutionListener();
    }
    return KrakenExecutionListener.instance;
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
            console.error('[KrakenExecutionListener] Error in asynchronous execution callback:', err);
          });
        }
      } catch (err) {
        console.error('[KrakenExecutionListener] Error in synchronous execution callback:', err);
      }
    }
  }

  public async disconnect(): Promise<void> {
    this.callbacks.clear();
  }
}

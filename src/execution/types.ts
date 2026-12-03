/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type OrderSide = 'BUY' | 'SELL';
export type OrderType = 'MARKET' | 'LIMIT';

export interface OrderRequest {
  simbolo: string;
  temporalidad: string;
  lado: OrderSide;
  tipo: OrderType;
  precioLimite?: number; // Requerido si es tipo LIMIT
  tamano: number; // Cantidad de unidades o volumen en USD
  tamanoEnBase?: boolean; // True si tamano ya está expresado en moneda base (p.ej. BTC)
  stopLoss?: number; // Nivel de salida por pérdidas
  takeProfit?: number; // Nivel de salida por beneficios
  leverage?: number; // Apalancamiento objetivo
  clientOid?: string; // Identificador determinista persistido de orden cliente
  closeReason?: string; // Motivo de cierre (TAKE_PROFIT, STOP_LOSS, TREND_REVERSAL, MANUAL, etc.)
  postOnly?: boolean; // Solo Maker: rechazar si cruzaría el libro
  reduceOnly?: boolean; // Solo reducción de posición abierta
  timeInForce?: 'GTC' | 'POST_ONLY' | 'IOC' | 'FOK';
  executionMode?: 'MAKER' | 'TAKER' | 'LIMIT_IOC';
  bestBid?: number; // Referencia top-of-book para validación post-only en simulación
  bestAsk?: number; // Referencia top-of-book para validación post-only en simulación
  timestamp: number;
}


export interface ExecutionResult {
  exitoso: boolean;
  orderId?: string;
  clientOrderId?: string;
  precioEjecutado?: number;
  tamanoEjecutado?: number;
  comisionUSD?: number;
  isMaker?: boolean;
  executionMode?: 'MAKER' | 'TAKER' | 'LIMIT_IOC';
  l2DepthChecked?: boolean;
  mensajeRespuesta: string;
  timestamp: number;
  error?: string;
  reintentosRealizados: number;
}

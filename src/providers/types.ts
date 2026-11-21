/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type ExchangeId = 'kraken' | 'bitget';

export type MarketDataValidationStatus =
  | 'VALID'
  | 'STALE'
  | 'INCOMPLETE'
  | 'UNAVAILABLE'
  | 'INVALID_SYMBOL'
  | 'INVALID_TIMEFRAME'
  | 'CROSSED_BOOK'
  | 'ERROR';

/**
 * Metadatos forenses obligatorios para garantizar la trazabilidad de cualquier dato de mercado.
 */
export interface MarketDataMetadata {
  exchange: ExchangeId;
  symbol: string;         // Formato canónico: ej. "BTC/USDT"
  rawSymbol: string;      // Formato nativo: ej. "PF_XBTUSD" o "BTCUSDT"
  source: string;         // URL o identificador del endpoint
  timestamp: number;      // Timestamp del exchange (ms)
  fetchedAt: number;      // Timestamp local de recepción (ms)
  ageMs: number;          // Antigüedad calculada en milisegundos
  validationStatus: MarketDataValidationStatus;
  validationErrors?: string[];
}

/**
 * Vela OHLCV canónica unificada.
 */
export interface UnifiedCandle {
  timestamp: number; // Unix timestamp en ms
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/**
 * Resultado de consulta de velas con trazabilidad completa.
 */
export interface UnifiedCandlesResult {
  symbol: string;
  timeframe: string;
  candles: UnifiedCandle[];
  metadata: MarketDataMetadata;
}

/**
 * Nivel de libro de órdenes [precio, tamaño].
 */
export type OrderBookLevel = [price: number, size: number];

/**
 * Libro de órdenes L2 canónico y normalizado.
 * Garantía: bids siempre ordenados descendente (mejor bid primero),
 * asks siempre ordenados ascendente (mejor ask primero).
 */
export interface UnifiedOrderBook {
  symbol: string;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  bestBid: number;
  bestAsk: number;
  spread: number;
  spreadPct: number;
  metadata: MarketDataMetadata;
}

/**
 * Ticker consolidado canónico con libro superior y métricas de derivados.
 */
export interface UnifiedTicker {
  symbol: string;
  price: number;
  markPrice?: number;
  bid: number;
  ask: number;
  spread: number;
  spreadPct: number;
  high24h: number;
  low24h: number;
  volume24h: number;
  openInterest?: number;
  fundingRate?: number;
  metadata: MarketDataMetadata;
}

/**
 * Información de spread validada.
 */
export interface UnifiedSpreadInfo {
  symbol: string;
  spread: number;
  spreadPct: number;
  bestBid: number;
  bestAsk: number;
  metadata: MarketDataMetadata;
}

/**
 * Zona de liquidación estimada.
 */
export interface LiquidationZone {
  priceMin: number;
  priceMax: number;
  estimatedVolUsd: number;
  intensity: number;
}

/**
 * Información de piscinas de liquidación con reporte explícito de disponibilidad.
 */
export interface UnifiedLiquidationPool {
  symbol: string;
  isAvailable: boolean;
  unavailabilityReason?: string;
  longLiquidationZones: LiquidationZone[];
  shortLiquidationZones: LiquidationZone[];
  metadata: MarketDataMetadata;
}

/**
 * Interfaz central que deben implementar todos los adaptadores de datos de mercado.
 */
export interface IMarketDataProvider {
  readonly exchange: ExchangeId;

  /**
   * Obtiene velas OHLCV ordenadas cronológicamente para el par y temporalidad dados.
   */
  getCandles(symbol: string, timeframe: string, limit?: number): Promise<UnifiedCandlesResult>;

  /**
   * Obtiene el ticker consolidado con precios actuales y métricas de derivados.
   */
  getTicker(symbol: string): Promise<UnifiedTicker>;

  /**
   * Obtiene el libro de órdenes L2 normalizado (bids descendentes, asks ascendentes).
   */
  getOrderBook(symbol: string, limit?: number): Promise<UnifiedOrderBook>;

  /**
   * Obtiene el spread en tiempo real calculado sobre el mejor bid y ask.
   */
  getSpread(symbol: string): Promise<UnifiedSpreadInfo>;

  /**
   * Obtiene métricas o piscinas de liquidación si el exchange las soporta, o declara formalmente su indisponibilidad.
   */
  getLiquidations(symbol: string): Promise<UnifiedLiquidationPool>;

  /**
   * Obtiene velas históricas para backtesting con paginación si se requiere.
   */
  getHistoricalCandles(symbol: string, timeframe: string, startTime: number, endTime: number): Promise<UnifiedCandle[]>;
}

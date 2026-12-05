/**
 * Atlas PAPER — configuración del experimento (pre-registrada).
 *
 * Este módulo es autónomo: NO importa nada fuera de src/paper (ni brokers, ni base de datos, ni el motor real).
 * Los parámetros de salida replican el comportamiento actual del bot real con la cuenta de 20 USD
 * (modo "micro": sin cierres parciales, breakeven a +0.8R). No se optimizan durante el experimento.
 */

export type VariantId = 'A' | 'B' | 'C' | 'D';

export interface VariantRules {
  id: VariantId;
  description: string;
  /** Volumen relativo de la última vela de 15m cerrada >= 1. */
  requireVolume: boolean;
  /** ATR% >= mediana móvil de 30 días. */
  requireAtr: boolean;
  /** Señal recibida entre 07:00 y 21:00 UTC. Ninguna variante actual lo usa: todas operan 24 h. */
  requireSession: boolean;
}

export const VARIANTS: readonly VariantRules[] = [
  // Todas operan 24 h (decisión del usuario del 2026-12-05): C y D separan los dos filtros de B.
  { id: 'A', description: 'Estrategia actual', requireVolume: false, requireAtr: false, requireSession: false },
  { id: 'B', description: 'Volumen relativo >= 1 y ATR% >= mediana 30d', requireVolume: true, requireAtr: true, requireSession: false },
  { id: 'C', description: 'Solo volumen relativo >= 1', requireVolume: true, requireAtr: false, requireSession: false },
  { id: 'D', description: 'Solo ATR% >= mediana 30d', requireVolume: false, requireAtr: true, requireSession: false },
];

export const PAPER = {
  symbol: 'BTC/USDT',
  krakenSymbol: 'PF_XBTUSD',
  // Capital y riesgo virtuales por variante
  initialCapitalUsd: 1000,
  riskPct: 0.01,
  maxNotionalMult: 1.5, // mismo tope de nocional que la cohorte real (bootstrap_max_notional_mult)
  // Costes (Kraken Futures)
  makerFee: 0.0002,
  takerFee: 0.0005,
  // Reservas que usa el dimensionamiento bootstrap real (estimated_round_trip_fee_rate / slippage_reserve_rate)
  sizingRoundTripFeeRate: 0.001,
  sizingSlippageReserveRate: 0.0005,
  // Contrato
  minBaseSize: 0.0001,
  sizeStep: 0.0001,
  tickSize: 1,
  // Stop loss: stop-limit disparado por mark con el límite a 0.08% (igual que el bot real)
  slLimitOffsetPct: 0.0008,
  // Entrada post-only en el mejor bid/ask, ventana de llenado comparable al bot real (~3 sondeos de 1.5 s)
  entryWindowMs: 5000,
  // Reglas de salida del bot real (modo micro de 0.0001 BTC)
  breakevenTriggerR: 0.8,
  breakevenOffsetPct: 0.0012,
  chandelierTriggerR: 2.0,
  chandelierAtrMult: 1.5,
  chandelierMinStep: 0.5,
  timeStopMinutes: 720, // igual que TIME_STOP_MINUTES del bot real (solo si nunca alcanzó +0.5R)
  timeStopMinR: 0.5,
  cooldownMs: 15 * 60 * 1000,
  // Filtros de las variantes
  sessionStartUtcHour: 7,
  sessionEndUtcHour: 21,
  relVolLookbackCandles: 96, // 24 h de velas de 15m
  relVolMin: 1,
  atrMedianLookbackDays: 30,
  // Comprobación "¿ejecutable con la cuenta real?"
  liveCapitalUsd: 20,
  liveRiskPct: 0.01,
  liveMaxRiskUsd: 1,
  // Ritmos del bucle
  tickerPollMs: 5000,
  signalPollMs: 15000,
  ladderStepMs: 60000,
  candles15mRefreshMs: 15 * 60 * 1000,
} as const;

/** Prefijos de URL permitidos (solo GET). Cualquier otra petición se rechaza en network-guard. */
export function allowedUrlPrefixes(telemetryBaseUrl: string): string[] {
  return [
    'https://futures.kraken.com/api/charts/v1/trade/PF_XBTUSD/',
    'https://futures.kraken.com/api/charts/v1/mark/PF_XBTUSD/',
    'https://futures.kraken.com/derivatives/api/v3/tickers/PF_XBTUSD',
    'https://futures.kraken.com/derivatives/api/v4/historicalfundingrates?symbol=PF_XBTUSD',
    `${telemetryBaseUrl.replace(/\/+$/, '')}/api/v1/telemetry/state`,
  ];
}

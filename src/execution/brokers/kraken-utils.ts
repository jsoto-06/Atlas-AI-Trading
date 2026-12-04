/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Mapea un símbolo estándar (ej. "BTC/USDT", "BTC/USD") al símbolo correspondiente
 * de contratos perpetuos en Kraken Futures (ej. "PF_XBTUSD", "PF_ETHUSD", "PF_SOLUSD").
 */
export function mapKrakenSymbol(symbol: string): string {
  const clean = symbol.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();

  if (clean.includes('BTC') || clean.includes('XBT')) {
    return 'PF_XBTUSD';
  }
  if (clean.includes('ETH')) {
    return 'PF_ETHUSD';
  }
  if (clean.includes('SOL')) {
    return 'PF_SOLUSD';
  }

  // Si ya viene con prefijo PF_ o PI_
  if (clean.startsWith('PF') || clean.startsWith('PI')) {
    return clean;
  }

  return `PF_${clean}USD`;
}

/**
 * Retorna la URL base de la API REST v3 de Kraken Futures según el modo (Real vs Demo/Sandbox).
 */
export function getKrakenBaseUrl(isReal: boolean = false): string {
  if (process.env.KRAKEN_API_URL) {
    return process.env.KRAKEN_API_URL;
  }
  return isReal ? 'https://futures.kraken.com/derivatives/api/v3' : 'https://demo-futures.kraken.com/derivatives/api/v3';
}

/**
 * Retorna la URL oficial para tickers y precios de mercado en tiempo real de Kraken Futures.
 */
export function getKrakenPublicMarketUrl(): string {
  return 'https://futures.kraken.com/derivatives/api/v3';
}

/**
 * Retorna la URL del WebSocket de Kraken Futures según el modo.
 */
export function getKrakenWsUrl(isReal: boolean = false): string {
  return isReal
    ? 'wss://futures.kraken.com/ws/v1'
    : 'wss://demo-futures.kraken.com/ws/v1';
}

/**
 * En Kraken Futures (PF_XBTUSD, PF_ETHUSD, PF_SOLUSD), 1 contrato típicamente equivale a 1 USD
 * de valor nocional (Inverse/Linear contract specs de Kraken Futures).
 * 
 * Esta función calcula el número entero de contratos a enviar según el tamaño de orden en USD.
 */
export function formatKrakenContracts(symbol: string, usdAmount: number, price: number): number {
  if (usdAmount <= 0) return 1;

  const krakenSym = mapKrakenSymbol(symbol);

  // Para contratos estándar PF_XBTUSD / PF_ETHUSD / PF_SOLUSD, el tamaño es nocional en USD (1 contrato = $1 USD)
  if (krakenSym.startsWith('PF_')) {
    return Math.max(1, Math.round(usdAmount));
  }

  // Si fuese contrato fraccionario en moneda base (fallback)
  const rawCoinSize = usdAmount / (price || 1);
  return Math.max(0.001, Number(rawCoinSize.toFixed(4)));
}

/**
 * Convierte un tamaño (USD nocional o moneda base) al tamaño exacto exigido por
 * la API REST v3 REAL de Kraken Futures (/sendorder):
 * - En contratos lineales Flexibles PF_XBTUSD, contractValueTradePrecision = 4 (mínimo 0.0001 BTC).
 * - En contratos inversos PI_*, 1 contrato = 1 USD entero.
 *
 * `isBaseSize` debe indicarse explícitamente: antes, cualquier importe < 1 en PF_XBTUSD se trataba como BTC,
 * así que un nocional de $0.98 USD se habría enviado como 0.98 BTC.
 *
 * Redondeo:
 * - 'nearest' (salidas, protecciones): al paso más cercano y nunca por debajo del mínimo, para cubrir la posición
 *   (son reduce-only y no pueden aumentar la exposición).
 * - 'floor' (entradas): hacia abajo, para no superar el riesgo aprobado; si queda por debajo del mínimo del
 *   contrato devuelve 0 y la entrada debe rechazarse en lugar de inflarse hasta el mínimo.
 */
export function formatKrakenRealOrderSize(
  symbol: string,
  usdOrBaseAmount: number,
  price: number,
  isBaseSize: boolean = false,
  rounding: 'nearest' | 'floor' = 'nearest'
): number {
  const krakenSym = mapKrakenSymbol(symbol);

  if (symbol.toUpperCase().startsWith('PI_') || krakenSym.startsWith('PI_')) {
    const amount = Math.max(0, usdOrBaseAmount);
    if (rounding === 'floor') {
      return Math.floor(amount) >= 1 ? Math.floor(amount) : 0;
    }
    return Math.max(1, Math.round(amount));
  }

  let precision = 4;
  let minSize = 0.0001;
  if (krakenSym === 'PF_ETHUSD') {
    precision = 3;
    minSize = 0.001;
  } else if (krakenSym === 'PF_SOLUSD') {
    precision = 2;
    minSize = 0.01;
  }

  if (!isBaseSize && !(price > 0)) {
    // Sin precio no se puede convertir USD -> base: nunca inventar un tamaño.
    return rounding === 'floor' ? 0 : minSize;
  }
  const rawBase = isBaseSize ? Math.abs(usdOrBaseAmount) : Math.abs(usdOrBaseAmount) / price;

  if (rounding === 'floor') {
    const factor = Math.pow(10, precision);
    // Pequeño epsilon para no perder un paso por error de coma flotante (p. ej. 0.0003 -> 0.00029999).
    const floored = Math.floor(rawBase * factor + 1e-9) / factor;
    return floored >= minSize ? Number(floored.toFixed(precision)) : 0;
  }

  return Math.max(minSize, Number(rawBase.toFixed(precision)));
}

/**
 * Nocional mínimo (USD) de una orden real en Kraken Futures al precio dado:
 * contratos lineales PF_* = tamaño mínimo en moneda base × precio; inversos PI_* = 1 contrato = $1.
 */
export function krakenMinOrderNotionalUsd(symbol: string, price: number): number {
  const krakenSym = mapKrakenSymbol(symbol);
  if (krakenSym.startsWith('PI_')) return 1;
  const minBase = krakenSym === 'PF_ETHUSD' ? 0.001 : krakenSym === 'PF_SOLUSD' ? 0.01 : 0.0001;
  return price > 0 ? minBase * price : Infinity;
}

/**
 * Ajusta el precio al tickSize oficial de Kraken Futures para evitar rechazos invalidPrice:
 * - PF_XBTUSD / PI_XBTUSD tienen tickSize = 1 (dólares enteros).
 */
export function formatKrakenRealPrice(symbol: string, price: number): number {
  if (!Number.isFinite(price) || price <= 0) return price;
  const krakenSym = mapKrakenSymbol(symbol);
  if (krakenSym === 'PF_XBTUSD' || krakenSym === 'PI_XBTUSD') {
    return Math.round(price);
  }
  if (krakenSym === 'PF_ETHUSD' || krakenSym === 'PI_ETHUSD') {
    return Number(price.toFixed(1));
  }
  return Number(price.toFixed(2));
}

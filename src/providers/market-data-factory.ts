/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { IMarketDataProvider, ExchangeId } from './types.ts';
import { KrakenMarketDataProvider } from './kraken-provider.ts';
import { BitgetMarketDataProvider } from './bitget-provider.ts';

/**
 * Fábrica central y registro para los proveedores de datos de mercado.
 * Garantiza que todos los agentes obtengan un proveedor consistente según
 * el exchange configurado en tiempo de ejecución sin contaminación cruzada.
 */
export class MarketDataFactory {
  private static instances: Map<ExchangeId, IMarketDataProvider> = new Map();
  private static mockInstances: Map<ExchangeId, IMarketDataProvider> = new Map();

  /**
   * Resuelve el exchange activo configurado en el entorno.
   */
  public static getActiveExchange(): ExchangeId {
    const raw = (process.env.ACTIVE_EXCHANGE || 'bitget').toLowerCase().trim();
    if (raw === 'kraken') return 'kraken';
    if (raw === 'bitget') return 'bitget';
    console.warn(`[MarketDataFactory] Exchange '${raw}' no reconocido como proveedor L2 directo. Usando 'bitget'.`);
    return 'bitget';
  }

  /**
   * Obtiene la instancia del proveedor de datos de mercado para el exchange especificado o el activo.
   */
  public static getProvider(exchange?: ExchangeId): IMarketDataProvider {
    const targetExchange = exchange || MarketDataFactory.getActiveExchange();

    // 1. Revisar si hay un mock inyectado (prioridad para tests unitarios)
    const mock = MarketDataFactory.mockInstances.get(targetExchange);
    if (mock) {
      return mock;
    }

    // 2. Instancia singleton cacheada
    const existing = MarketDataFactory.instances.get(targetExchange);
    if (existing) {
      return existing;
    }

    // 3. Crear nueva instancia
    let provider: IMarketDataProvider;
    if (targetExchange === 'kraken') {
      provider = new KrakenMarketDataProvider();
    } else if (targetExchange === 'bitget') {
      provider = new BitgetMarketDataProvider();
    } else {
      throw new Error(`[MarketDataFactory] Exchange no soportado: ${targetExchange}`);
    }

    MarketDataFactory.instances.set(targetExchange, provider);
    return provider;
  }

  /**
   * Inyecta un mock provider para un exchange específico (útil para pruebas unitarias).
   * Pasar null para eliminar el mock.
   */
  public static setMockProvider(exchange: ExchangeId, provider: IMarketDataProvider | null): void {
    if (provider === null) {
      MarketDataFactory.mockInstances.delete(exchange);
    } else {
      MarketDataFactory.mockInstances.set(exchange, provider);
    }
  }

  /**
   * Reinicia la fábrica, limpiando mocks e instancias cacheadas.
   */
  public static reset(): void {
    MarketDataFactory.instances.clear();
    MarketDataFactory.mockInstances.clear();
  }
}

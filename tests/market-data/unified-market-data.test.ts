/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MarketDataFactory } from '../../src/providers/market-data-factory.ts';
import { KrakenMarketDataProvider } from '../../src/providers/kraken-provider.ts';
import { BitgetMarketDataProvider } from '../../src/providers/bitget-provider.ts';
import {
  IMarketDataProvider,
  UnifiedCandlesResult,
  UnifiedOrderBook,
  UnifiedTicker,
  UnifiedSpreadInfo,
  UnifiedLiquidationPool
} from '../../src/providers/types.ts';
import { OrderFlowAgent } from '../../src/agents/orderflow/orderflow-agent.ts';
import { TechnicalAnalystAgent } from '../../src/agents/technical/technical-agent.ts';
import { LiquidationAgent } from '../../src/agents/liquidation/liquidation-agent.ts';
import { DivergenceAgent } from '../../src/agents/divergence/divergence-agent.ts';
import { RiskManagerAgent } from '../../src/agents/risk/risk-manager-agent.ts';
import { SupervisorAgent } from '../../src/agents/supervisor/supervisor-agent.ts';
import { Blackboard } from '../../src/core/blackboard.ts';

describe('REPARACIÓN 1: Arquitectura Unificada de Datos de Mercado (Kraken Futures & Bitget)', () => {
  const originalEnv = { ...process.env };
  let blackboard: Blackboard;

  beforeEach(() => {
    vi.restoreAllMocks();
    MarketDataFactory.reset();
    blackboard = Blackboard.getInstance();
    process.env.ACTIVE_EXCHANGE = 'kraken';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    MarketDataFactory.reset();
  });

  // ==========================================================================
  // 1. REGLA FUNDAMENTAL: Kraken seleccionado -> Ningún agente consulta Bitget
  // ==========================================================================
  describe('Aislamiento Estricto de Exchanges (Anti-Cross Contamination)', () => {
    it('cuando Kraken está seleccionado, ningún agente realiza peticiones a api.bitget.com', async () => {
      process.env.ACTIVE_EXCHANGE = 'kraken';
      const provider = MarketDataFactory.getProvider();
      expect(provider.exchange).toBe('kraken');

      // Interceptar llamadas fetch globales
      const globalFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('bitget.com')) {
          throw new Error(`VIOLACIÓN CRÍTICA: Intento no autorizado de consultar Bitget (${url}) cuando Kraken está activo.`);
        }
        // Simular respuesta válida de Kraken Tickers
        if (url.includes('futures.kraken.com/derivatives/api/v3/tickers')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              tickers: [{
                symbol: 'PF_XBTUSD',
                last: 92450.5,
                markPrice: 92450.0,
                bid: 92450.0,
                ask: 92451.0,
                vol24h: 15420,
                openInterest: 8450,
                lastUpdateTimestamp: Date.now()
              }]
            })
          });
        }
        // Simular respuesta de libro L2 de Kraken
        if (url.includes('futures.kraken.com/derivatives/api/v3/orderbook')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              orderBook: {
                // Kraken devuelve bids ascendentes; el adapter los normaliza a descendente
                bids: [[92446, 5], [92447, 4], [92448, 3], [92449, 2], [92450, 1]],
                asks: [[92451, 1], [92452, 2], [92453, 3], [92454, 4], [92455, 5]],
                serverTime: Date.now()
              }
            })
          });
        }
        // Simular velas de Kraken
        if (url.includes('futures.kraken.com/api/charts/v1/trade')) {
          const now = Date.now();
          const candles = Array.from({ length: 60 }, (_, i) => ({
            time: now - (60 - i) * 900000,
            open: 92000 + i * 10,
            high: 92050 + i * 10,
            low: 91980 + i * 10,
            close: 92020 + i * 10,
            volume: 10 + i
          }));
          return Promise.resolve({
            ok: true,
            json: async () => ({ candles })
          });
        }
        return Promise.reject(new Error(`Endpoint no reconocido: ${url}`));
      });

      global.fetch = globalFetch;

      // Ejecutar agentes bajo Kraken
      const ofAgent = new OrderFlowAgent();
      await ofAgent.analyze('BTC/USDT', '15m');

      const techAgent = new TechnicalAnalystAgent();
      await techAgent.analyze('BTC/USDT', '15m');

      const divAgent = new DivergenceAgent();
      await divAgent.analyze('BTC/USDT', '15m');

      const liqAgent = new LiquidationAgent();
      await liqAgent.analyze('BTC/USDT', '15m');

      const snapshot = blackboard.getSnapshot('BTC/USDT', '15m');
      
      // Validar que OrderFlow operó sobre Kraken
      const ofAss = snapshot.assessments['OrderFlow']?.value;
      expect(ofAss).toBeDefined();
      expect(ofAss?.data?.metadata?.exchange).toBe('kraken');
      expect(ofAss?.data?.dataSource).toContain('KRAKEN');

      // Validar que Liquidation declaró UNAVAILABLE de forma nativa sin consultar Bitget
      const liqAss = snapshot.assessments['Liquidation']?.value;
      expect(liqAss).toBeDefined();
      expect(liqAss?.data?.dataSource).toBe('UNAVAILABLE');
      expect(liqAss?.confidence).toBe(0);
      expect(liqAss?.justification).toContain('KRAKEN');

      // Verificar que NINGUNA llamada contuvo api.bitget.com
      for (const call of globalFetch.mock.calls) {
        expect(call[0]).not.toContain('bitget.com');
      }
    });

    it('cuando Bitget está seleccionado, los agentes consultan Bitget', async () => {
      process.env.ACTIVE_EXCHANGE = 'bitget';
      MarketDataFactory.reset();
      const provider = MarketDataFactory.getProvider();
      expect(provider.exchange).toBe('bitget');

      const globalFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('api.bitget.com')) {
          if (url.includes('merge-depth')) {
            return Promise.resolve({
              ok: true,
              json: async () => ({
                code: '00000',
                data: {
                  bids: [['92450', '2.5'], ['92449', '3.0'], ['92448', '1.2'], ['92447', '4.0'], ['92446', '2.0']],
                  asks: [['92451', '1.5'], ['92452', '2.0'], ['92453', '3.2'], ['92454', '1.0'], ['92455', '5.0']],
                  ts: Date.now().toString()
                }
              })
            });
          }
          if (url.includes('ticker')) {
            return Promise.resolve({
              ok: true,
              json: async () => ({
                code: '00000',
                data: [{
                  symbol: 'BTCUSDT',
                  lastPr: '92450.5',
                  bidPr: '92450.0',
                  askPr: '92451.0',
                  high24h: '93500.0',
                  low24h: '91200.0',
                  baseVolume: '15000',
                  usdtVolume: '1380000000',
                  ts: Date.now().toString()
                }]
              })
            });
          }
          if (url.includes('candles')) {
            const now = Date.now();
            const rawCandles = Array.from({ length: 60 }, (_, i) => [
              (now - (60 - i) * 900000).toString(),
              (92000 + i * 10).toString(),
              (92050 + i * 10).toString(),
              (91980 + i * 10).toString(),
              (92020 + i * 10).toString(),
              (10 + i).toString()
            ]);
            return Promise.resolve({
              ok: true,
              json: async () => ({ code: '00000', data: rawCandles })
            });
          }
        }
        return Promise.reject(new Error(`Endpoint inesperado: ${url}`));
      });

      global.fetch = globalFetch;

      const ofAgent = new OrderFlowAgent();
      await ofAgent.analyze('BTC/USDT', '15m');

      const snapshot = blackboard.getSnapshot('BTC/USDT', '15m');
      const ofAss = snapshot.assessments['OrderFlow']?.value;
      expect(ofAss).toBeDefined();
      expect(ofAss?.data?.metadata?.exchange).toBe('bitget');
      expect(ofAss?.data?.dataSource).toContain('BITGET');
    });
  });

  // ==========================================================================
  // 2. SEGURIDAD DE DATOS: Detección de Desconexión y Errores de API
  // ==========================================================================
  describe('Seguridad de Datos y Resiliencia', () => {
    it('maneja desconexión o fallo de red en Kraken de forma fail-safe (score=0, confidence=0)', async () => {
      process.env.ACTIVE_EXCHANGE = 'kraken';
      MarketDataFactory.reset();

      // Forzar fallo de red
      global.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED: Connection refused to futures.kraken.com'));

      const ofAgent = new OrderFlowAgent();
      await ofAgent.analyze('BTC/USDT', '15m');

      const snapshot = blackboard.getSnapshot('BTC/USDT', '15m');
      const ofAss = snapshot.assessments['OrderFlow']?.value;

      expect(ofAss).toBeDefined();
      expect(ofAss?.score).toBe(0);
      expect(ofAss?.confidence).toBe(0);
      expect(ofAss?.data?.dataSource).toBe('UNAVAILABLE');
      expect(ofAss?.justification).toContain('KRAKEN');
    });

    it('detecta y rechaza datos obsoletos (STALE) cuando el timestamp excede el TTL', async () => {
      const provider = new KrakenMarketDataProvider();
      
      // Simular respuesta con timestamp antiguo (hace 5 minutos, cuando el TTL es 60s)
      const staleTimestamp = Date.now() - 300_000;
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          tickers: [{
            symbol: 'PF_XBTUSD',
            last: 92000,
            markPrice: 92000,
            bid: 91995,
            ask: 92005,
            vol24h: 1000,
            lastUpdateTimestamp: staleTimestamp
          }]
        })
      });

      const ticker = await provider.getTicker('BTC/USDT');
      expect(ticker.metadata.validationStatus).toBe('STALE');
      expect(ticker.metadata.ageMs).toBeGreaterThanOrEqual(299_000);
      expect(ticker.metadata.validationErrors![0]).toContain('obsoleto');
    });

    it('detecta y rechaza un libro de órdenes cruzado (CROSSED_BOOK: bestBid >= bestAsk)', async () => {
      const provider = new KrakenMarketDataProvider();

      // Simular book anómalo donde el bid supera al ask
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          orderBook: {
            bids: [[92500, 1], [92490, 2], [92480, 3], [92470, 4], [92460, 5]],
            asks: [[92400, 1], [92410, 2], [92420, 3], [92430, 4], [92440, 5]], // Invertido: ask menor que bid
            serverTime: Date.now()
          }
        })
      });

      const book = await provider.getOrderBook('BTC/USDT');
      expect(book.metadata.validationStatus).toBe('CROSSED_BOOK');
      expect(book.metadata.validationErrors).toBeDefined();
      expect(book.metadata.validationErrors![0]).toContain('cruzado');
    });

    it('detecta y rechaza un libro de órdenes incompleto (< 5 niveles)', async () => {
      const provider = new KrakenMarketDataProvider();

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          orderBook: {
            bids: [[92450, 1], [92449, 2]], // Solo 2 niveles
            asks: [[92451, 1], [92452, 2]],
            serverTime: Date.now()
          }
        })
      });

      const book = await provider.getOrderBook('BTC/USDT');
      expect(book.metadata.validationStatus).toBe('INCOMPLETE');
      expect(book.metadata.validationErrors![0]).toContain('Profundidad insuficiente');
    });

    it('reporta indisponibilidad nativa en Kraken para liquidaciones sin inventar datos', async () => {
      const provider = new KrakenMarketDataProvider();
      const liqs = await provider.getLiquidations('BTC/USDT');

      expect(liqs.isAvailable).toBe(false);
      expect(liqs.metadata.exchange).toBe('kraken');
      expect(liqs.metadata.validationStatus).toBe('UNAVAILABLE');
      expect(liqs.longLiquidationZones).toHaveLength(0);
      expect(liqs.shortLiquidationZones).toHaveLength(0);
      expect(liqs.unavailabilityReason).toContain('Kraken Futures no proporciona endpoint');
    });
  });

  // ==========================================================================
  // 3. TRAZABILIDAD Y COHERENCIA EN EL SUPERVISOR
  // ==========================================================================
  describe('Trazabilidad y Verificación de Coherencia Temporal por el Supervisor', () => {
    it('el Supervisor descarta evaluaciones con exchange discordante o datos corruptos', async () => {
      process.env.ACTIVE_EXCHANGE = 'kraken';
      const supervisor = new SupervisorAgent();

      // Inyectar un dato legítimo de Kraken en OrderFlow
      blackboard.writeAssessment('BTC/USDT', '15m', {
        agentName: 'OrderFlow',
        timestamp: Date.now(),
        score: 45,
        confidence: 0.9,
        data: {
          metadata: {
            exchange: 'kraken',
            symbol: 'BTC/USDT',
            rawSymbol: 'PF_XBTUSD',
            source: 'test',
            timestamp: Date.now(),
            fetchedAt: Date.now(),
            ageMs: 100,
            validationStatus: 'VALID'
          }
        },
        justification: 'OrderFlow válido sobre Kraken'
      });

      // Inyectar un dato contaminado de Bitget en TechnicalAnalyst (simulando contaminación cruzada)
      blackboard.writeAssessment('BTC/USDT', '15m', {
        agentName: 'TechnicalAnalyst',
        timestamp: Date.now(),
        score: -80,
        confidence: 0.95,
        data: {
          metadata: {
            exchange: 'bitget', // Exchange discordante!
            symbol: 'BTC/USDT',
            rawSymbol: 'BTCUSDT',
            source: 'test',
            timestamp: Date.now(),
            fetchedAt: Date.now(),
            ageMs: 100,
            validationStatus: 'VALID'
          }
        },
        justification: 'Dato contaminado de Bitget'
      });

      // Inyectar un dato obsoleto (STALE) en Divergence
      blackboard.writeAssessment('BTC/USDT', '15m', {
        agentName: 'Divergence',
        timestamp: Date.now(),
        score: 60,
        confidence: 0.85,
        data: {
          metadata: {
            exchange: 'kraken',
            symbol: 'BTC/USDT',
            rawSymbol: 'PF_XBTUSD',
            source: 'test',
            timestamp: Date.now() - 300_000,
            fetchedAt: Date.now(),
            ageMs: 300_000,
            validationStatus: 'STALE' // Estado no válido
          }
        },
        justification: 'Divergencia con datos viejos'
      });

      await supervisor.analyze('BTC/USDT', '15m');

      const snapshot = blackboard.getSnapshot('BTC/USDT', '15m');
      const supAss = snapshot.assessments['Supervisor']?.value;

      expect(supAss).toBeDefined();
      const audit = supAss?.data?.crossExchangeAudit;
      expect(audit).toBeDefined();
      expect(audit?.expectedExchange).toBe('kraken');
      expect(audit?.verifiedAgents).toContain('OrderFlow');
      
      // TechnicalAnalyst debe haber sido descartado por exchange discordante
      const discardedNames = audit?.discardedAgents.map((d: any) => d.name);
      expect(discardedNames).toContain('TechnicalAnalyst');
      expect(discardedNames).toContain('Divergence');

      // Los pesos de los descartados deben ser exactamente 0
      expect(supAss?.data?.weight_distribution['TechnicalAnalyst']).toBeUndefined();
      expect(supAss?.data?.weight_distribution['Divergence']).toBeUndefined();
    });
  });

  // ==========================================================================
  // 4. MAPEO DE CONTRATOS Y SÍMBOLOS
  // ==========================================================================
  describe('Diferencias entre Mercados y Mapeo Canónico', () => {
    it('mapea canónicamente símbolos a contratos Kraken Futures (PF_XBTUSD, PF_ETHUSD)', async () => {
      const provider = new KrakenMarketDataProvider();
      
      // Verificar mediante el endpoint público de tickers
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          tickers: [{
            symbol: 'PF_XBTUSD',
            last: 93000,
            markPrice: 93000,
            bid: 92999,
            ask: 93001,
            vol24h: 500,
            lastUpdateTimestamp: Date.now()
          }]
        })
      });

      const ticker = await provider.getTicker('BTC/USDT');
      expect(ticker.metadata.rawSymbol).toBe('PF_XBTUSD');
      expect(ticker.metadata.exchange).toBe('kraken');
    });

    it('mapea canónicamente símbolos a contratos Bitget (BTCUSDT, ETHUSDT)', async () => {
      const provider = new BitgetMarketDataProvider();

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          code: '00000',
          data: [{
            symbol: 'BTCUSDT',
            lastPr: '93000',
            bidPr: '92999',
            askPr: '93001',
            high24h: '94000',
            low24h: '92000',
            baseVolume: '1000',
            ts: Date.now().toString()
          }]
        })
      });

      const ticker = await provider.getTicker('BTC/USDT');
      expect(ticker.metadata.rawSymbol).toBe('BTCUSDT');
      expect(ticker.metadata.exchange).toBe('bitget');
    });

    it('detecta símbolos o temporalidades incompatibles con validación estricta', async () => {
      const provider = new KrakenMarketDataProvider();
      const res1 = await provider.getCandles('INVALID_COIN/XYZ', '15m');
      expect(res1.metadata.validationStatus).toBe('INVALID_SYMBOL');
      expect(res1.metadata.validationErrors![0]).toContain('Símbolo no soportado');

      const res2 = await provider.getCandles('BTC/USDT', '7m');
      expect(res2.metadata.validationStatus).toBe('INVALID_TIMEFRAME');
      expect(res2.metadata.validationErrors![0]).toContain('Temporalidad no soportada');
    });
  });

  // ==========================================================================
  // 5. CAMBIO DINÁMICO DE EXCHANGE
  // ==========================================================================
  describe('Cambio Dinámico de Exchange en Tiempo de Ejecución', () => {
    it('cambia transparentemente de Kraken a Bitget al actualizar la configuración', async () => {
      MarketDataFactory.reset();
      process.env.ACTIVE_EXCHANGE = 'kraken';
      const provider1 = MarketDataFactory.getProvider();
      expect(provider1.exchange).toBe('kraken');

      MarketDataFactory.reset();
      process.env.ACTIVE_EXCHANGE = 'bitget';
      const provider2 = MarketDataFactory.getProvider();
      expect(provider2.exchange).toBe('bitget');
    });
  });

  // ==========================================================================
  // 6. GESTOR DE RIESGOS: Spread Unificado y Calibración Quarter-Kelly
  // ==========================================================================
  describe('RiskManagerAgent: Spread Unificado y Quarter-Kelly', () => {
    it('obtiene el spread desde el proveedor unificado de Kraken sin consultar Bitget', async () => {
      process.env.ACTIVE_EXCHANGE = 'kraken';
      MarketDataFactory.reset();

      // Mock de spread de Kraken
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('bitget.com')) {
          throw new Error('RiskManager no debe consultar Bitget');
        }
        if (url.includes('futures.kraken.com/derivatives/api/v3/orderbook')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              orderBook: {
                bids: [[92450, 10], [92449, 10], [92448, 10], [92447, 10], [92446, 10]],
                asks: [[92455, 10], [92456, 10], [92457, 10], [92458, 10], [92459, 10]],
                serverTime: Date.now()
              }
            })
          });
        }
        return Promise.reject(new Error(`URL inesperada: ${url}`));
      });

      const riskAgent = new RiskManagerAgent();
      
      // Escribir un market data y orden en blackboard para que el firewall evalúe
      blackboard.writeMarketData('BTC/USDT', '15m', {
        symbol: 'BTC/USDT',
        price: 92450,
        volume24h: 1000,
        high24h: 93000,
        low24h: 91000,
        timestamp: Date.now()
      });

      blackboard.writeAssessment('BTC/USDT', '15m', {
        agentName: 'Supervisor',
        timestamp: Date.now(),
        score: 50,
        confidence: 0.8,
        data: {
          final_decision: 'BUY',
          composite_score: 50
        },
        justification: 'Buy signal'
      });

      await riskAgent.analyze('BTC/USDT', '15m');

      const snapshot = blackboard.getSnapshot('BTC/USDT', '15m');
      const riskAss = snapshot.assessments['RiskManager']?.value;

      expect(riskAss).toBeDefined();
      expect(riskAss?.data?.metadata?.exchange).toBe('kraken');
    });
  });
});

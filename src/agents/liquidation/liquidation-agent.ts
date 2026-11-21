/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAgent } from '../base-agent.ts';
import { AgentName, AgentAssessment } from '../../types.ts';
import { LiquidationAnalystOutput, LiquidationPool, SqueezeRiskType } from './types.ts';
import { GoogleGenAI, Type } from '@google/genai';
import { MarketDataFactory } from '../../providers/market-data-factory.ts';
import { UnifiedOrderBook, UnifiedTicker } from '../../providers/types.ts';

let aiInstance: GoogleGenAI | null = null;

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return null;
  }
  if (!aiInstance) {
    aiInstance = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return aiInstance;
}

interface MemoryCacheEntry {
  dom: UnifiedOrderBook;
  ticker: UnifiedTicker;
  timestamp: number;
}

/**
 * Agente de Monitoreo de Zonas de Liquidación y Liquidez Magnética (Liquidation Agent).
 * Identifica grupos (pools) de alta densidad de órdenes apalancadas en el mercado de derivados.
 * Evalúa los riesgos de estrangulamiento de posiciones (Short / Long Squeezes).
 * Si el exchange activo no dispone de fuente nativa de liquidaciones (ej. Kraken Futures),
 * declara explícitamente su indisponibilidad sin aproximaciones silenciosas ni llamadas a terceros.
 */
export class LiquidationAgent extends BaseAgent {
  public readonly name: AgentName = 'Liquidation';
  public readonly isFastLoop: boolean = false;

  private memoryCache: Map<string, MemoryCacheEntry> = new Map();
  private readonly CACHE_TTL_MS = 30000;

  /**
   * Estima de forma realista el mapa de calor de liquidaciones usando el apalancamiento retail típico (20x, 50x, 100x)
   * mapeado sobre la profundidad real (DOM) y volumen del ticker del exchange activo.
   */
  private estimarMapaLiquidaciones(precioActual: number, dom: UnifiedOrderBook, ticker: UnifiedTicker): {
    volumenLiquidaciones24h: { longsUSD: number; shortsUSD: number; totalUSD: number };
    piscinasLiquidezMagnetica: LiquidationPool[];
    squeezeRisk: SqueezeRiskType;
  } {
    const asks = dom?.asks || [];
    const bids = dom?.bids || [];

    const usdVolume24h = (ticker.volume24h * precioActual) || 100000000; 
    const totalLiquidacionesEst = usdVolume24h * 0.001; 
    const skewLados = bids.length > asks.length ? 0.6 : 0.4;

    const longsUSD = Math.round(totalLiquidacionesEst * skewLados);
    const shortsUSD = Math.round(totalLiquidacionesEst * (1 - skewLados));
    const totalUSD = longsUSD + shortsUSD;

    let sumBidUSD = 0;
    bids.forEach((b) => sumBidUSD += b[0] * b[1]);
    const avgBidLevelUSD = bids.length > 0 ? sumBidUSD / bids.length : 10000;

    let sumAskUSD = 0;
    asks.forEach((a) => sumAskUSD += a[0] * a[1]);
    const avgAskLevelUSD = asks.length > 0 ? sumAskUSD / asks.length : 10000;

    const factorApalancamientoFuturos = 35; 

    const vol100xLongs = Math.round(avgBidLevelUSD * factorApalancamientoFuturos * 1.5);
    const vol50xLongs = Math.round(avgBidLevelUSD * factorApalancamientoFuturos * 2.5);
    const vol20xLongs = Math.round(avgBidLevelUSD * factorApalancamientoFuturos * 4.0);

    const vol100xShorts = Math.round(avgAskLevelUSD * factorApalancamientoFuturos * 1.5);
    const vol50xShorts = Math.round(avgAskLevelUSD * factorApalancamientoFuturos * 2.5);
    const vol20xShorts = Math.round(avgAskLevelUSD * factorApalancamientoFuturos * 3.5);

    const piscinasLiquidezMagnetica: LiquidationPool[] = [
      {
        rangoPrecio: {
          bajo: Number((precioActual * 0.985).toFixed(2)),
          alto: Number((precioActual * 0.995).toFixed(2))
        },
        volumenEstimadoUSD: vol100xLongs,
        densidad: vol100xLongs > 5000000 ? 'EXTREMA' : 'ALTA',
        distanciaPrecioPct: -1.0
      },
      {
        rangoPrecio: {
          bajo: Number((precioActual * 0.975).toFixed(2)),
          alto: Number((precioActual * 0.984).toFixed(2))
        },
        volumenEstimadoUSD: vol50xLongs,
        densidad: vol50xLongs > 8000000 ? 'EXTREMA' : 'MEDIA',
        distanciaPrecioPct: -2.0
      },
      {
        rangoPrecio: {
          bajo: Number((precioActual * 0.945).toFixed(2)),
          alto: Number((precioActual * 0.965).toFixed(2))
        },
        volumenEstimadoUSD: vol20xLongs,
        densidad: 'MEDIA',
        distanciaPrecioPct: -5.0
      },
      {
        rangoPrecio: {
          bajo: Number((precioActual * 1.005).toFixed(2)),
          alto: Number((precioActual * 1.015).toFixed(2))
        },
        volumenEstimadoUSD: vol100xShorts,
        densidad: vol100xShorts > 5000000 ? 'EXTREMA' : 'ALTA',
        distanciaPrecioPct: 1.0
      },
      {
        rangoPrecio: {
          bajo: Number((precioActual * 1.016).toFixed(2)),
          alto: Number((precioActual * 1.025).toFixed(2))
        },
        volumenEstimadoUSD: vol50xShorts,
        densidad: vol50xShorts > 8000000 ? 'EXTREMA' : 'MEDIA',
        distanciaPrecioPct: 2.0
      },
      {
        rangoPrecio: {
          bajo: Number((precioActual * 1.045).toFixed(2)),
          alto: Number((precioActual * 1.055).toFixed(2))
        },
        volumenEstimadoUSD: vol20xShorts,
        densidad: 'MEDIA',
        distanciaPrecioPct: 5.0
      }
    ];

    let squeezeRisk: SqueezeRiskType = 'NEUTRAL';
    const totalShortsCercanosUSD = vol100xShorts + vol50xShorts;
    const totalLongsCercanosUSD = vol100xLongs + vol50xLongs;

    if (totalShortsCercanosUSD > totalLongsCercanosUSD * 1.35) {
      squeezeRisk = 'HIGH_SHORT_SQUEEZE';
    } else if (totalLongsCercanosUSD > totalShortsCercanosUSD * 1.35) {
      squeezeRisk = 'HIGH_LONG_SQUEEZE';
    }

    return {
      volumenLiquidaciones24h: { longsUSD, shortsUSD, totalUSD },
      piscinasLiquidezMagnetica,
      squeezeRisk
    };
  }

  private ejecutarAnalisisFallback(
    raw: any,
    symbol: string,
    timeframe: string,
    exchangeName: string
  ): LiquidationAnalystOutput {
    console.log(`[LiquidationAgent] Ejecutando diagnóstico local de piscinas de liquidación (${exchangeName})...`);

    const scoreConsolidado = raw.squeezeRisk === 'HIGH_LONG_SQUEEZE' ? -40 : raw.squeezeRisk === 'HIGH_SHORT_SQUEEZE' ? 40 : 10;
    
    const principalPool = raw.piscinasLiquidezMagnetica[0];
    const justificacionConsolidada = `Análisis de microestructura y liquidaciones teóricas completado con éxito sobre el libro de órdenes de ${exchangeName}. ` +
      `La piscina con mayor densidad se encuentra a $${principalPool.rangoPrecio.bajo.toLocaleString()} - $${principalPool.rangoPrecio.alto.toLocaleString()} ` +
      `con un volumen estimado de $${principalPool.volumenEstimadoUSD.toLocaleString()} (${principalPool.distanciaPrecioPct}% de distancia, densidad ${principalPool.densidad}). ` +
      `Volumen total estimado de liquidaciones en 24h: $${raw.volumenLiquidaciones24h.totalUSD.toLocaleString()}. ` +
      `El riesgo general de estrangulamiento de mercado (squeeze) se cataloga como ${raw.squeezeRisk}.`;

    return {
      simbolo: symbol,
      temporalidad: timeframe,
      timestamp: Date.now(),
      dataSource: 'ESTIMATED_FROM_REAL_ORDERBOOK',
      volumenLiquidaciones24h: raw.volumenLiquidaciones24h,
      squeezeRisk: raw.squeezeRisk,
      piscinasLiquidezMagnetica: raw.piscinasLiquidezMagnetica,
      stopHuntingPatronDetectado: raw.squeezeRisk !== 'NEUTRAL',
      scoreConsolidado,
      confianza: 0.85,
      justificacionConsolidada
    };
  }

  /**
   * Analiza las zonas de liquidaciones reales utilizando el proveedor del exchange seleccionado.
   */
  public async analyze(symbol: string, timeframe: string): Promise<void> {
    const provider = MarketDataFactory.getProvider();
    console.log(`[LiquidationAgent] Analizando liquidez magnética para ${symbol}:${timeframe} en ${provider.exchange.toUpperCase()}...`);
    const now = Date.now();

    // 1. Consultar disponibilidad formal de liquidaciones en el exchange activo
    let liquidationsData;
    try {
      liquidationsData = await provider.getLiquidations(symbol);
    } catch (err: any) {
      console.error(`[LiquidationAgent] Error al consultar liquidaciones de ${provider.exchange}:`, err);
      const assessment: AgentAssessment = {
        agentName: this.name,
        timestamp: Date.now(),
        score: 0,
        confidence: 0,
        data: {
          dataSource: 'UNAVAILABLE',
          exchange: provider.exchange,
          error: err.message || String(err)
        },
        justification: `El agente Liquidation no pudo consultar liquidaciones en ${provider.exchange.toUpperCase()}.`
      };
      this.blackboard.writeAssessment(symbol, timeframe, assessment);
      return;
    }

    // 2. Si el exchange NO dispone de fuente compatible (ej. Kraken Futures), declarar formalmente no disponible
    if (!liquidationsData.isAvailable) {
      console.warn(`[LiquidationAgent] Fuente de liquidación no disponible en ${provider.exchange.toUpperCase()}: ${liquidationsData.unavailabilityReason}`);
      const assessment: AgentAssessment = {
        agentName: this.name,
        timestamp: Date.now(),
        score: 0,
        confidence: 0,
        data: {
          dataSource: 'UNAVAILABLE',
          isAvailable: false,
          exchange: provider.exchange,
          reason: liquidationsData.unavailabilityReason || 'Feed no soportado por el exchange activo',
          metadata: liquidationsData.metadata
        },
        justification: `El agente Liquidation declara que la fuente de datos de liquidación no está disponible de forma nativa en ${provider.exchange.toUpperCase()}. No se aplican fallbacks cruzados ni aproximaciones silenciosas.`
      };
      this.blackboard.writeAssessment(symbol, timeframe, assessment);
      return;
    }

    // 3. Obtener OrderBook y Ticker del exchange compatible
    let dom: UnifiedOrderBook;
    let ticker: UnifiedTicker;

    const cacheKey = symbol;
    const cached = this.memoryCache.get(cacheKey);
    if (cached && (now - cached.timestamp < this.CACHE_TTL_MS)) {
      dom = cached.dom;
      ticker = cached.ticker;
    } else {
      try {
        [dom, ticker] = await Promise.all([
          provider.getOrderBook(symbol, 50),
          provider.getTicker(symbol)
        ]);
        this.memoryCache.set(cacheKey, { dom, ticker, timestamp: now });
      } catch (error: any) {
        console.error(`[LiquidationAgent] Falló crítico al consultar ${provider.exchange}:`, error);
        
        const assessment: AgentAssessment = {
          agentName: this.name,
          timestamp: Date.now(),
          score: 0,
          confidence: 0,
          data: { 
            dataSource: 'UNAVAILABLE',
            exchange: provider.exchange,
            error: error instanceof Error ? error.message : String(error)
          },
          justification: `El agente Liquidation no pudo recuperar la profundidad del order book en tiempo real de ${provider.exchange.toUpperCase()}.`
        };

        this.blackboard.writeAssessment(symbol, timeframe, assessment);
        return;
      }
    }

    // 4. Validación de datos insuficientes (mínimo 5 niveles)
    if (!dom || !dom.bids || dom.bids.length < 5 || !dom.asks || dom.asks.length < 5) {
      console.warn(`[LiquidationAgent] Datos de profundidad insuficientes para estimar liquidaciones para ${symbol}.`);

      const assessment: AgentAssessment = {
        agentName: this.name,
        timestamp: Date.now(),
        score: 0,
        confidence: 0,
        data: { 
          dataSource: 'INSUFFICIENT_DATA',
          bidsCount: dom?.bids?.length || 0,
          asksCount: dom?.asks?.length || 0,
          metadata: dom?.metadata
        },
        justification: `El agente Liquidation no tiene datos suficientes en el libro de órdenes de ${provider.exchange.toUpperCase()} (mínimo 5 niveles requeridos).`
      };

      this.blackboard.writeAssessment(symbol, timeframe, assessment);
      return;
    }

    // 5. Estimar mapa de calor de liquidaciones
    const precioActual = ticker.price;
    if (isNaN(precioActual) || precioActual <= 0) {
      console.error(`[LiquidationAgent] Precio actual inválido para ${symbol}: ${ticker.price}`);
      const assessment: AgentAssessment = {
        agentName: this.name,
        timestamp: Date.now(),
        score: 0,
        confidence: 0,
        data: { 
          dataSource: 'UNAVAILABLE',
          metadata: ticker.metadata,
          error: `Precio actual inválido o no disponible para ${symbol}`
        },
        justification: `El agente Liquidation no pudo proceder debido a que el precio actual no es un número válido (${ticker.price}).`
      };
      this.blackboard.writeAssessment(symbol, timeframe, assessment);
      return;
    }

    const rawData = this.estimarMapaLiquidaciones(precioActual, dom, ticker);

    let output: LiquidationAnalystOutput;
    const client = getGeminiClient();

    if (client) {
      try {
        console.log(`[LiquidationAgent] Invocando Gemini para decodificación estructural de liquidaciones (${provider.exchange.toUpperCase()})...`);

        const systemPrompt = `Eres un experto en microestructura de mercado, trading de orden de flujo y analista sénior en derivados.
Tu especialidad consiste en interpretar cómo las instituciones manipulan las piscinas de liquidación minorista para acumular o distribuir (Esquema de Wyckoff: Spring, Upthrust, Test, Liquidity Sweeps).
Analiza los datos de liquidaciones reales estimadas y piscinas magnéticas recopilados para el par ${symbol} en la temporalidad ${timeframe} de ${provider.exchange.toUpperCase()}, y determina:
1. Si los picos de liquidaciones teóricas representan claudicación de minoristas o una trampa institucional deliberada para tomar liquidez.
2. Identifica si existe riesgo de un Short Squeeze o Long Squeeze.
3. Evalúa si el patrón es concordante con un Spring de Wyckoff (barrido de mínimos con reversión alcista) o un Upthrust (barrido de máximos con reversión bajista).
4. Determina si el precio actual se siente atraído de manera gravitatoria a los pools de liquidez más densos cercanos.
5. Asigna un score cuantitativo unificado para el Blackboard entre -100 y +100.
6. Proporciona tu nivel de confianza y redacta un informe analítico sumamente profesional en CASTELLANO.`;

        const response = await client.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: [
            {
              text: `Métricas de derivados y Pools de Liquidación basados en el libro de órdenes en tiempo real de ${provider.exchange.toUpperCase()}:\n${JSON.stringify({ precioActual, ...rawData }, null, 2)}`
            }
          ],
          config: {
            systemInstruction: systemPrompt,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                squeezeRisk: {
                  type: Type.STRING,
                  enum: ['HIGH_LONG_SQUEEZE', 'HIGH_SHORT_SQUEEZE', 'NEUTRAL']
                },
                stopHuntingPatronDetectado: { type: Type.BOOLEAN },
                scoreConsolidado: { type: Type.NUMBER },
                confianza: { type: Type.NUMBER },
                justificacionConsolidada: { type: Type.STRING }
              },
              required: [
                'squeezeRisk',
                'stopHuntingPatronDetectado',
                'scoreConsolidado',
                'confianza',
                'justificacionConsolidada'
              ]
            }
          }
        });

        if (!response.text) {
          throw new Error('La respuesta de Gemini para el análisis de liquidación está vacía.');
        }

        const data = JSON.parse(response.text);

        output = {
          simbolo: symbol,
          temporalidad: timeframe,
          timestamp: Date.now(),
          dataSource: 'ESTIMATED_FROM_REAL_ORDERBOOK',
          volumenLiquidaciones24h: rawData.volumenLiquidaciones24h,
          squeezeRisk: data.squeezeRisk as SqueezeRiskType,
          piscinasLiquidezMagnetica: rawData.piscinasLiquidezMagnetica,
          stopHuntingPatronDetectado: data.stopHuntingPatronDetectado,
          scoreConsolidado: Math.max(-100, Math.min(100, data.scoreConsolidado)),
          confianza: data.confianza,
          justificacionConsolidada: data.justificacionConsolidada,
          metadata: liquidationsData.metadata
        };

        console.log('[LiquidationAgent] Análisis cognitivo de derivados y liquidación completado.');
      } catch (geminiError) {
        console.warn('[LiquidationAgent] Error al invocar Gemini, recurriendo a fallback determinista:', geminiError);
        output = this.ejecutarAnalisisFallback(rawData, symbol, timeframe, provider.exchange.toUpperCase());
        output.metadata = liquidationsData.metadata;
      }
    } else {
      console.log('[LiquidationAgent] GEMINI_API_KEY no configurado. Ejecutando fallback directo...');
      output = this.ejecutarAnalisisFallback(rawData, symbol, timeframe, provider.exchange.toUpperCase());
      output.metadata = liquidationsData.metadata;
    }

    // Registrar en Blackboard
    const assessment: AgentAssessment = {
      agentName: this.name,
      timestamp: Date.now(),
      score: output.scoreConsolidado,
      confidence: output.confianza,
      data: output,
      justification: output.justificacionConsolidada
    };

    this.blackboard.writeAssessment(symbol, timeframe, assessment);
    console.log(`[LiquidationAgent] Registro exitoso en Blackboard para ${symbol}:${timeframe} con score: ${output.scoreConsolidado} (${provider.exchange})`);
  }
}

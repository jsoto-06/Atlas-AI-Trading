/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'fs';
import path from 'path';
import { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { db } from '../../db/index.ts';
import { settings, learningPerformance, trades, auditLogs, orders } from '../../db/schema.ts';

import { Blackboard } from '../../core/blackboard.ts';
import { MetricsCalculator } from '../../analytics/metrics-calculator.ts';
import { eq, desc, and, ne } from 'drizzle-orm';
import { BrokerFactory } from '../../execution/brokers/broker-factory.ts';
import { ExperimentCohortManager } from '../../core/experiment-cohort-manager.ts';
import { PaperAccountLedger } from '../../execution/paper-account-ledger.ts';
import { ReconciliationEngine } from '../../execution/reconciliation-engine.ts';
import { loadUnifiedRiskSettings } from '../../core/risk-settings.ts';
import { adminAuthHook, readAuthHook } from '../auth.ts';

/**
 * Plugin de rutas Fastify para Telemetría y Conciliación de Estados (solo lectura GET).
 */
export const telemetryRoutes: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  const blackboard = Blackboard.getInstance();
  const calculator = new MetricsCalculator();

  /**
   * Toda la telemetría expone datos de la cuenta (saldos, posición, IDs de órdenes, historial y logs),
   * así que exige token de lectura. Sólo el ticker (dato público de mercado) queda abierto.
   * Las rutas de escritura y GET /config siguen exigiendo además ADMIN_API_TOKEN (preHandler propio).
   */
  const PUBLIC_TELEMETRY_PATHS = new Set(['/api/v1/telemetry/ticker']);
  fastify.addHook('onRequest', async (request, reply) => {
    if (request.method === 'OPTIONS') return;
    const pathOnly = (request.url || '').split('?')[0];
    if (PUBLIC_TELEMETRY_PATHS.has(pathOnly)) return;
    await readAuthHook(request, reply);
  });

  /**
   * 1. GET /api/v1/telemetry/state
   * Retorna una instantánea filtrada por TTL de todo el Blackboard de memoria.
   */
  fastify.get('/state', {
    schema: {
      description: 'Obtiene el estado completo y activo del Blackboard en memoria (filtrado por TTL).',
      tags: ['telemetria'],
      response: {
        200: {
          type: 'object',
          properties: {
            timestamp: { type: 'number' },
            slots: { type: 'object', additionalProperties: true }
          }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const activeSlots = blackboard.getAllStates();
      return {
        timestamp: Date.now(),
        slots: activeSlots
      };
    } catch (error: any) {
      fastify.log.error(`Error en GET /telemetry/state: ${error.message}`);
      (reply as any).status(500).send({ error: 'Internal Server Error', message: error.message });
    }
  });

  /**
   * 2. GET /api/v1/telemetry/performance
   * Genera en tiempo real (Big-O optimizado) el informe de analítica y métricas ajustadas al riesgo.
   */
  fastify.get('/performance', {
    schema: {
      description: 'Calcula el Sharpe, Sortino, Profit Factor, Max Drawdown y métricas adicionales de los trades cerrados.',
      tags: ['telemetria'],
      response: {
        200: {
          type: 'object',
          properties: {
            sharpe_ratio: { type: 'number' },
            sortino_ratio: { type: 'number' },
            profit_factor: { type: 'number' },
            win_rate: { type: 'number' },
            max_drawdown_percentage: { type: 'number' },
            total_trades: { type: 'number' },
            net_profit_usd: { type: 'number' },
            total_profit_usd: { type: 'number' },
            total_loss_usd: { type: 'number' },
            average_win_usd: { type: 'number' },
            average_loss_usd: { type: 'number' },
            timestamp: { type: 'number' }
          }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const qCohort = (request.query as any)?.cohort as string | undefined;
      const cohort = qCohort || ExperimentCohortManager.getActiveCohortId();
      const report = await calculator.generateReport(undefined, cohort);
      return report;
    } catch (error: any) {
      fastify.log.error(`Error en GET /telemetry/performance: ${error.message}`);
      (reply as any).status(500).send({ error: 'Internal Server Error', message: error.message });
    }
  });

  /**
   * 3. GET /api/v1/telemetry/regime
   * Recupera el régimen de mercado activo y la calibración paramétrica de los agentes.
   */
  fastify.get('/regime', {
    schema: {
      description: 'Obtiene el régimen del mercado activo diagnosticado y los pesos paramétricos calibrados.',
      tags: ['telemetria'],
      response: {
        200: {
          type: 'object',
          properties: {
            timestamp: { type: 'number' },
            market_regime: { type: 'string' },
            classification_rationale: { type: 'string' },
            current_weights: { type: 'object', additionalProperties: true },
            current_kelly_fraction: { type: 'number' },
            current_atr_multipliers: {
              type: 'object',
              properties: {
                stop_loss: { type: 'number' },
                take_profit: { type: 'number' }
              }
            },
            min_confidence_threshold: { type: 'number' },
            suspension_flag: { type: 'boolean' }
          }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const unified = await loadUnifiedRiskSettings();
      const val = unified.rawSettings;
      if (Object.keys(val).length > 0) {
        return {
          timestamp: val.lastTuningTimestamp || Date.now(),
          market_regime: val.marketRegime || 'MEAN_REVERTING',
          classification_rationale: val.classificationRationale || 'Parámetros auto-calibrados recuperados de la configuración global activa.',
          current_weights: val.weights || {
            TechnicalAnalyst: 0.25,
            OnChain: 0.15,
            OrderFlow: 0.20,
            Sentiment: 0.15,
            Correlation: 0.15,
            Divergence: 0.10
          },
          current_kelly_fraction: val.kellyFraction || 8,
          current_atr_multipliers: val.atrMultipliers || {
            stop_loss: 1.5,
            take_profit: 3.0
          },
          min_confidence_threshold: val.minConfidenceThreshold || 0.65,
          suspension_flag: val.suspensionFlag || false
        };
      }

      // Fallback predeterminado si el motor evolutivo no ha completado un bucle completo de optimización
      return {
        timestamp: Date.now(),
        market_regime: 'MEAN_REVERTING',
        classification_rationale: 'Régimen de inicialización por defecto. Esperando primer ciclo de Auto-Tuning.',
        current_weights: {
          TechnicalAnalyst: 0.25,
          OnChain: 0.15,
          OrderFlow: 0.20,
          Sentiment: 0.15,
          Correlation: 0.15,
          Divergence: 0.10
        },
        current_kelly_fraction: 8,
        current_atr_multipliers: {
          stop_loss: 1.5,
          take_profit: 3.0
        },
        min_confidence_threshold: 0.65,
        suspension_flag: false
      };
    } catch (error: any) {
      fastify.log.error(`Error en GET /telemetry/regime: ${error.message}`);
      (reply as any).status(500).send({ error: 'Internal Server Error', message: error.message });
    }
  });

  /**
   * 4. GET /api/v1/telemetry/history
   * Consulta paginada histórica del rendimiento de calibración de parámetros (learning_performance).
   */
  fastify.get('/history', {
    schema: {
      description: 'Obtiene el registro cronológico e histórico de adaptaciones aplicadas por el agente de aprendizaje.',
      tags: ['telemetria'],
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'integer', default: 50 },
          offset: { type: 'integer', default: 0 }
        }
      },
      response: {
        200: {
          type: 'object',
          properties: {
            timestamp: { type: 'number' },
            data: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'integer' },
                  symbol: { type: 'string' },
                  agentName: { type: 'string' },
                  parameterKey: { type: 'string' },
                  parameterValue: { type: 'string' },
                  performanceMetric: { type: 'string' },
                  metricValue: { type: 'string' },
                  createdAt: { type: 'string' }
                }
              }
            },
            pagination: {
              type: 'object',
              properties: {
                limit: { type: 'integer' },
                offset: { type: 'integer' }
              }
            }
          }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const q = request.query as { limit?: number; offset?: number };
      const limit = Math.min(100, q.limit || 50);
      const offset = q.offset || 0;

      // Obtener registros paginados desde Drizzle ordenados por los más nuevos
      const records = await db
        .select()
        .from(learningPerformance)
        .orderBy(desc(learningPerformance.createdAt))
        .limit(limit)
        .offset(offset);

      // Formatear fechas a ISOString de forma segura para evitar problemas de serialización
      const mappedData = records.map(r => ({
        id: r.id,
        symbol: r.symbol,
        agentName: r.agentName,
        parameterKey: r.parameterKey,
        parameterValue: r.parameterValue,
        performanceMetric: r.performanceMetric,
        metricValue: r.metricValue,
        createdAt: r.createdAt.toISOString()
      }));

      return {
        timestamp: Date.now(),
        data: mappedData,
        pagination: {
          limit,
          offset
        }
      };
    } catch (error: any) {
      fastify.log.error(`Error en GET /telemetry/history: ${error.message}`);
      (reply as any).status(500).send({ error: 'Internal Server Error', message: error.message });
    }
  });

  /**
   * Helper de seguridad para enmascarar claves privadas y credenciales.
   */
  function maskSecretValue(val: string | undefined): string {
    if (!val) return '';
    if (val.length <= 8) return '****';
    return `${val.substring(0, 4)}...${val.substring(val.length - 4)}`;
  }

  /**
   * 5. GET /api/v1/telemetry/config
   * Recupera la configuración actual de API (Bitget y Kraken) enmascarada para resguardar la seguridad.
   */
  fastify.get('/config', {
    schema: {
      description: 'Recupera la configuración actual de API de Bitget y Kraken enmascarada por seguridad.',
      tags: ['telemetria'],
      response: {
        200: {
          type: 'object',
          properties: {
            activeExchange: { type: 'string' },
            apiKey: { type: 'string' },
            apiSecret: { type: 'string' },
            passphrase: { type: 'string' },
            modoReal: { type: 'boolean' },
            krakenApiKey: { type: 'string' },
            krakenApiSecret: { type: 'string' },
            krakenModoReal: { type: 'boolean' },
            hyperliquidPrivateKey: { type: 'string' },
            hyperliquidModoReal: { type: 'boolean' }
          }
        }
      }
    },
    preHandler: adminAuthHook
  }, async (request, reply) => {
    try {
      return {
        activeExchange: (process.env.ACTIVE_EXCHANGE as 'bitget' | 'kraken' | 'hyperliquid') || 'bitget',
        apiKey: maskSecretValue(process.env.BITGET_API_KEY),
        apiSecret: maskSecretValue(process.env.BITGET_API_SECRET),
        passphrase: maskSecretValue(process.env.BITGET_PASSPHRASE),
        modoReal: process.env.BITGET_MODO_REAL === 'true',
        krakenApiKey: maskSecretValue(process.env.KRAKEN_API_KEY),
        krakenApiSecret: maskSecretValue(process.env.KRAKEN_API_SECRET),
        krakenModoReal: process.env.KRAKEN_MODO_REAL === 'true',
        hyperliquidPrivateKey: maskSecretValue(process.env.HYPERLIQUID_PRIVATE_KEY),
        hyperliquidModoReal: process.env.HYPERLIQUID_MODO_REAL === 'true'
      };
    } catch (error: any) {
      fastify.log.error(`Error en GET /telemetry/config: ${error.message}`);
      (reply as any).status(500).send({ error: 'Internal Server Error', message: error.message });
    }
  });

  /**
   * 6. POST /api/v1/telemetry/config
   * Actualiza dinámicamente las credenciales de API (Bitget y Kraken) y el entorno operativo.
   */
  fastify.post('/config', {
    schema: {
      description: 'Actualiza dinámicamente las credenciales de API de Bitget y Kraken y el entorno operativo.',
      tags: ['telemetria'],
      body: {
        type: 'object',
        properties: {
          activeExchange: { type: 'string' },
          apiKey: { type: 'string' },
          apiSecret: { type: 'string' },
          passphrase: { type: 'string' },
          modoReal: { type: 'boolean' },
          krakenApiKey: { type: 'string' },
          krakenApiSecret: { type: 'string' },
          krakenModoReal: { type: 'boolean' },
          hyperliquidPrivateKey: { type: 'string' },
          hyperliquidModoReal: { type: 'boolean' }
        }
      }
    },
    preHandler: adminAuthHook
  }, async (request, reply) => {
    try {
      const { 
        activeExchange,
        apiKey, 
        apiSecret, 
        passphrase, 
        modoReal,
        krakenApiKey,
        krakenApiSecret,
        krakenModoReal,
        hyperliquidPrivateKey,
        hyperliquidModoReal
      } = request.body as any;

      if (activeExchange && (activeExchange === 'bitget' || activeExchange === 'kraken' || activeExchange === 'hyperliquid')) {
        process.env.ACTIVE_EXCHANGE = activeExchange;
        fastify.log.info(`[Telemetry] ACTIVE_EXCHANGE conmutado a: ${activeExchange}`);
      }

      // Bitget
      if (apiKey && apiKey.trim() !== '' && !apiKey.includes('...')) {
        process.env.BITGET_API_KEY = apiKey.trim();
        fastify.log.info('[Telemetry] BITGET_API_KEY actualizado dinámicamente.');
      }
      if (apiSecret && apiSecret.trim() !== '' && !apiSecret.includes('...')) {
        process.env.BITGET_API_SECRET = apiSecret.trim();
        fastify.log.info('[Telemetry] BITGET_API_SECRET actualizado dinámicamente.');
      }
      if (passphrase && passphrase.trim() !== '' && !passphrase.includes('...')) {
        process.env.BITGET_PASSPHRASE = passphrase.trim();
        fastify.log.info('[Telemetry] BITGET_PASSPHRASE actualizado dinámicamente.');
      }
      if (typeof modoReal === 'boolean') {
        process.env.BITGET_MODO_REAL = modoReal ? 'true' : 'false';
        fastify.log.info(`[Telemetry] Entorno operativo Bitget conmutado a: ${modoReal ? 'LIVE' : 'SANDBOX'}`);
      }

      // Kraken
      if (krakenApiKey && krakenApiKey.trim() !== '' && !krakenApiKey.includes('...')) {
        process.env.KRAKEN_API_KEY = krakenApiKey.trim();
        fastify.log.info('[Telemetry] KRAKEN_API_KEY actualizado dinámicamente.');
      }
      if (krakenApiSecret && krakenApiSecret.trim() !== '' && !krakenApiSecret.includes('...')) {
        process.env.KRAKEN_API_SECRET = krakenApiSecret.trim();
        fastify.log.info('[Telemetry] KRAKEN_API_SECRET actualizado dinámicamente.');
      }
      if (typeof krakenModoReal === 'boolean') {
        process.env.KRAKEN_MODO_REAL = krakenModoReal ? 'true' : 'false';
        fastify.log.info(`[Telemetry] Entorno operativo Kraken conmutado a: ${krakenModoReal ? 'LIVE' : 'DEMO/SANDBOX'}`);
      }

      // Hyperliquid
      if (hyperliquidPrivateKey && hyperliquidPrivateKey.trim() !== '' && !hyperliquidPrivateKey.includes('...')) {
        process.env.HYPERLIQUID_PRIVATE_KEY = hyperliquidPrivateKey.trim();
        fastify.log.info('[Telemetry] HYPERLIQUID_PRIVATE_KEY actualizado dinámicamente.');
      }
      if (typeof hyperliquidModoReal === 'boolean') {
        process.env.HYPERLIQUID_MODO_REAL = hyperliquidModoReal ? 'true' : 'false';
        fastify.log.info(`[Telemetry] Entorno operativo Hyperliquid conmutado a: ${hyperliquidModoReal ? 'MAINNET DEX' : 'TESTNET'}`);
      }

      // Persistir variables en .env si el archivo existe
      try {
        const envPath = path.resolve(process.cwd(), '.env');
        if (fs.existsSync(envPath)) {
          let envContent = fs.readFileSync(envPath, 'utf-8');
          const updateKey = (key: string, val: string) => {
            const regex = new RegExp(`^${key}=.*$`, 'm');
            if (regex.test(envContent)) {
              envContent = envContent.replace(regex, `${key}="${val}"`);
            } else {
              envContent += `\n${key}="${val}"`;
            }
          };

          if (activeExchange) updateKey('ACTIVE_EXCHANGE', activeExchange);
          if (apiKey && !apiKey.includes('...')) updateKey('BITGET_API_KEY', apiKey.trim());
          if (apiSecret && !apiSecret.includes('...')) updateKey('BITGET_API_SECRET', apiSecret.trim());
          if (passphrase && !passphrase.includes('...')) updateKey('BITGET_PASSPHRASE', passphrase.trim());
          if (typeof modoReal === 'boolean') updateKey('BITGET_MODO_REAL', modoReal ? 'true' : 'false');
          if (krakenApiKey && !krakenApiKey.includes('...')) updateKey('KRAKEN_API_KEY', krakenApiKey.trim());
          if (krakenApiSecret && !krakenApiSecret.includes('...')) updateKey('KRAKEN_API_SECRET', krakenApiSecret.trim());
          if (typeof krakenModoReal === 'boolean') updateKey('KRAKEN_MODO_REAL', krakenModoReal ? 'true' : 'false');

          fs.writeFileSync(envPath, envContent, 'utf-8');
          fastify.log.info('[Telemetry] Configuración persistida en .env exitosamente.');
        }
      } catch (envErr: any) {
        fastify.log.warn(`[Telemetry] Aviso al persistir .env: ${envErr.message}`);
      }

      // Reset BrokerFactory para que las nuevas credenciales tomen efecto inmediatamente
      BrokerFactory.reset();

      return {
        exitoso: true,
        activeExchange: process.env.ACTIVE_EXCHANGE || 'bitget',
        mensaje: 'Configuración de exchanges actualizada correctamente en caliente.',
        timestamp: Date.now()
      };
    } catch (error: any) {
      fastify.log.error(`Error en POST /telemetry/config: ${error.message}`);
      (reply as any).status(500).send({ error: 'Internal Server Error', message: error.message });
    }
  });

  /**
   * 7. GET /api/v1/telemetry/balances
   * Obtiene los balances de USDT para Demo y Real en caliente.
   */
  fastify.get('/balances', {
    schema: {
      description: 'Obtiene el balance disponible de USDT/USD tanto en Demo como en Cuenta Real del broker activo.',
      tags: ['telemetria'],
      response: {
        200: {
          type: 'object',
          properties: {
            exchange: { type: 'string' },
            demo: { type: ['number', 'null'] },
            real: { type: ['number', 'null'] },
            balanceError: { type: ['string', 'null'] },
            activeMode: { type: 'string' },
            ledger: { type: ['object', 'null'], additionalProperties: true },
            capitalIntegrity: { type: ['object', 'null'], additionalProperties: true },
            position: {
              type: ['object', 'null'],
              properties: {
                symbol: { type: 'string' },
                side: { type: 'string' },
                quantity: { type: 'number' },
                entryPrice: { type: 'number' },
                unrealizedPnl: { type: 'number' },
                leverage: { type: 'number' },
                stopLoss: { type: ['number', 'null'] },
                takeProfit: { type: ['number', 'null'] },
                protectionStatus: { type: 'string' },
                protectionMethod: { type: 'string' },
                lastValidated: { type: ['number', 'null'] },
                slOrderId: { type: ['string', 'null'] },
                tpOrderId: { type: ['string', 'null'] }
              },
              additionalProperties: true
            },
            timestamp: { type: 'number' }
          }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const activeExchange = (process.env.ACTIVE_EXCHANGE as 'bitget' | 'kraken' | 'hyperliquid') || 'bitget';
      const isReal = activeExchange === 'hyperliquid'
        ? process.env.HYPERLIQUID_MODO_REAL === 'true'
        : activeExchange === 'kraken'
          ? process.env.KRAKEN_MODO_REAL === 'true'
          : process.env.BITGET_MODO_REAL === 'true';

      const broker = BrokerFactory.getDefaultBroker();

      // null = no verificado (error de consulta). Nunca se muestra 0 como si fuera un saldo real.
      let demoBalance: number | null = 0;
      let realBalance: number | null = 0;
      let balanceError: string | null = null;

      if (!isReal) {
        try {
          demoBalance = await broker.getBalance(activeExchange === 'hyperliquid' ? 'USDC' : 'USDT');
          if (demoBalance === 0 && activeExchange === 'kraken') {
            demoBalance = await broker.getBalance('USD');
          }
        } catch (e) {
          fastify.log.warn(`[TelemetryRoutes] Error al consultar balance Demo: ${e}`);
          demoBalance = null;
          balanceError = String((e as any)?.message || e);
        }
      } else {
        try {
          realBalance = await broker.getBalance(activeExchange === 'hyperliquid' ? 'USDC' : 'USDT');
          if (realBalance === 0 && activeExchange === 'kraken') {
            realBalance = await broker.getBalance('USD');
          }
        } catch (e) {
          fastify.log.warn(`[TelemetryRoutes] Error al consultar balance Real: ${e}`);
          realBalance = null;
          balanceError = String((e as any)?.message || e);
        }
      }

      // Consultar Posición Activa en el broker activo
      let activePositionInfo: any = null;
      try {
        const pos = await broker.getPosition('BTC/USDT');
        if (pos && Math.abs(pos.size) > 0) {
          const side = pos.holdSide
            ? (pos.holdSide.toLowerCase() === 'short' ? 'SHORT' : 'LONG')
            : (pos.size > 0 ? 'LONG' : 'SHORT');
          const rawSize = Math.abs(pos.size);
          const isContractBroker = activeExchange === 'kraken' && !isReal;
          const notionalUsd = isContractBroker
            ? rawSize
            : (pos.entryPrice > 0 ? rawSize * pos.entryPrice : 0);
          const coinQty = isContractBroker
            ? (pos.entryPrice > 0 ? Number((notionalUsd / pos.entryPrice).toFixed(6)) : 0)
            : rawSize;
          const leverage = 10;

          activePositionInfo = {
            exchange: activeExchange,
            symbol: 'BTC/USDT',
            side,
            quantity: coinQty,
            contracts: isContractBroker ? rawSize : null,
            notionalUsd: Number(notionalUsd.toFixed(2)),
            marginUsd: Number((notionalUsd / leverage).toFixed(2)),
            sizeUnit: isContractBroker ? 'USD_CONTRACTS' : 'BASE',
            entryPrice: pos.entryPrice,
            unrealizedPnl: Number((pos.unrealizedPnl || 0).toFixed(2)),
            leverage,
            stopLoss: pos.stopLoss ?? null,
            takeProfit: pos.takeProfit ?? null,
            protectionStatus: pos.protectionStatus ?? 'UNPROTECTED',
            protectionMethod: pos.protectionMethod ?? 'ATR_DYNAMIC',
            lastValidated: pos.lastValidated ?? null,
            slOrderId: pos.slOrderId ?? null,
            tpOrderId: pos.tpOrderId ?? null
          };
        }
      } catch (e) {
        // Silencioso
      }

      const asset = activeExchange === 'hyperliquid' ? 'USDC' : 'USDT';
      let accountState: any = null;
      if (typeof broker.getAccountState === 'function') {
        try {
          accountState = await broker.getAccountState(asset);
        } catch {}
      }
      const ledgerState = !isReal
        ? await PaperAccountLedger.getOrReconstructBalance(activeExchange, 'demo', asset)
        : null;
      const capitalIntegrity = !isReal
        ? await ReconciliationEngine.getInstance().verifyCapitalIntegrity(broker, 0.02)
        : null;

      return {
        exchange: activeExchange,
        demo: demoBalance,
        real: realBalance,
        balanceError,
        activeMode: isReal ? 'real' : 'demo',
        accountState,
        ledger: ledgerState,
        capitalIntegrity,
        position: activePositionInfo,
        timestamp: Date.now()
      };
    } catch (error: any) {
      fastify.log.error(`Error en GET /telemetry/balances: ${error.message}`);
      (reply as any).status(500).send({ error: 'Internal Server Error', message: error.message });
    }
  });

  /**
   * 8. GET /api/v1/telemetry/logs
   * Obtiene los logs de auditoría almacenados en DB.
   */
  fastify.get('/logs', async (request, reply) => {
    try {
      const limit = Math.min(200, Math.max(1, parseInt((request.query as any)?.limit) || 80));
      let logs: any[] = [];
      try {
        logs = await db
          .select()
          .from(auditLogs)
          // important=1: excluye las trazas rutinarias de cada ciclo (DEBUG y orquestador), que son
          // la gran mayoría de filas y dejarían fuera del límite los eventos relevantes.
          .where(
            (request.query as any)?.important === '1'
              ? and(ne(auditLogs.level, 'DEBUG'), ne(auditLogs.agentName, 'Orchestrator'))
              : undefined
          )
          .orderBy(desc(auditLogs.timestamp))
          .limit(limit);
      } catch (e) {
        // Fallback si la DB no está disponible
      }
      return logs;
    } catch (error: any) {
      fastify.log.error(`Error en GET /telemetry/logs: ${error.message}`);
      return [];
    }
  });

  /**
   * 9. GET /api/v1/telemetry/orders
   * Obtiene el historial de órdenes persistidas en PostgreSQL (filtrado por cohorte activa salvo cohort=ALL).
   */
  fastify.get('/orders', async (request, reply) => {
    try {
      const q = (request.query as any) || {};
      const limit = Math.min(100, Math.max(1, parseInt(q.limit) || 50));
      const targetCohort = (q.cohort as string | undefined) || ExperimentCohortManager.getActiveCohortId();
      let orderList: any[] = [];
      try {
        orderList = targetCohort && targetCohort !== 'ALL'
          ? await db
              .select()
              .from(orders)
              .where(eq(orders.cohortId, targetCohort))
              .orderBy(desc(orders.createdAt))
              .limit(limit)
          : await db
              .select()
              .from(orders)
              .orderBy(desc(orders.createdAt))
              .limit(limit);
      } catch (e) {
        // Fallback
      }
      return orderList;
    } catch (error: any) {
      fastify.log.error(`Error en GET /telemetry/orders: ${error.message}`);
      return [];
    }
  });

  /**
   * 10. GET /api/v1/telemetry/trades
   * Obtiene el historial de operaciones cerradas con PnL realizado (filtrado por cohorte activa salvo cohort=ALL).
   */
  fastify.get('/trades', async (request, reply) => {
    try {
      const q = (request.query as any) || {};
      const limit = Math.min(100, Math.max(1, parseInt(q.limit) || 50));
      const targetCohort = (q.cohort as string | undefined) || ExperimentCohortManager.getActiveCohortId();
      let tradeList: any[] = [];
      try {
        tradeList = targetCohort && targetCohort !== 'ALL'
          ? await db
              .select()
              .from(trades)
              .where(eq(trades.cohortId, targetCohort))
              .orderBy(desc(trades.entryTime))
              .limit(limit)
          : await db
              .select()
              .from(trades)
              .orderBy(desc(trades.entryTime))
              .limit(limit);
      } catch (e) {
        // Fallback
      }
      return tradeList;
    } catch (error: any) {
      fastify.log.error(`Error en GET /telemetry/trades: ${error.message}`);
      return [];
    }
  });

  /**
   * 11. GET /api/v1/telemetry/cohorts
   * Lista las cohortes experimentales con sus límites, contadores y reportes Kelly persistidos.
   */
  fastify.get('/cohorts', async (_request, _reply) => {
    const cohorts = await ExperimentCohortManager.listCohorts();
    return {
      activeCohortId: ExperimentCohortManager.getActiveCohortId(),
      cohorts,
      timestamp: Date.now(),
    };
  });

  /**
   * 12. GET /api/v1/telemetry/cohorts/:cohortId/audit
   * Genera en tiempo real la auditoría verificable de payoff neto, comisiones, slippage y propuesta Kelly.
   */
  fastify.get('/cohorts/:cohortId/audit', async (request, _reply) => {
    const cohortId = (request.params as any)?.cohortId || ExperimentCohortManager.getActiveCohortId();
    const report = await ExperimentCohortManager.generateKellyAuditReport(cohortId);
    return report;
  });

  /**
   * 13. GET /api/v1/telemetry/ticker
   * Proxy backend para obtener el precio exacto del broker activo (sin bloqueo CORS ni fallback a Binance).
   */
  fastify.get('/ticker', async (request, reply) => {
    try {
      const q = (request.query as any) || {};
      const symbol = (q.symbol as string) || 'BTC/USDT';
      const activeExchange = process.env.ACTIVE_EXCHANGE || 'kraken';
      const broker = BrokerFactory.getDefaultBroker();

      let price = 0;
      if (typeof (broker as any).getTicker === 'function') {
        const ticker = await (broker as any).getTicker(symbol);
        if (ticker && typeof ticker.price === 'number' && ticker.price > 0) {
          price = ticker.price;
        }
      }
      if (price <= 0 && typeof broker.getMarketPrice === 'function') {
        price = await broker.getMarketPrice(symbol);
      }

      if (price <= 0) {
        return (reply as any).status(502).send({ error: 'TICKER_UNAVAILABLE', exchange: activeExchange, symbol });
      }

      return {
        exchange: activeExchange,
        symbol,
        price,
        timestamp: Date.now()
      };
    } catch (error: any) {
      fastify.log.warn(`Error en GET /telemetry/ticker: ${error.message}`);
      return (reply as any).status(502).send({ error: 'TICKER_FETCH_FAILED', message: error.message });
    }
  });
};


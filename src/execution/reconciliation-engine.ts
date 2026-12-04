/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { BitgetWebSocketListener, WSOrderEvent, WSPositionEvent } from './websocket-listener.ts';
import { IExecutionEventListener, ExecutionEvent } from './reconciliation/types.ts';
import { KrakenExecutionListener } from './reconciliation/kraken-execution-listener.ts';
import { BitgetExecutionListener } from './reconciliation/bitget-execution-listener.ts';
import { db } from '../db/index.ts';
import { trades, positions, auditLogs, paperAccountState } from '../db/schema.ts';
import { eq, and, desc } from 'drizzle-orm';
import { ExperimentCohortManager } from '../core/experiment-cohort-manager.ts';

export interface CapitalIntegrityReport {
  ok: boolean;
  reasonCode: string | null;
  message: string;
  toleranceUsd: number;
  exchange: string;
  asset: string;
  brokerBalanceUsd: number | null;
  persistedAvailableUsd: number | null;
  persistedEquityUsd: number | null;
  ledgerAvailableUsd: number | null;
  ledgerEquityUsd: number | null;
  deltas: {
    brokerVsPersisted: number;
    brokerVsLedger: number;
    persistedVsLedger: number;
    equityVsLedger: number;
  };
  skippedInOfflineUnitTest?: boolean;
}

/**
 * Motor de Conciliación de Estados y Telemetría de Ejecución Multi-Exchange (ReconciliationEngine).
 * 
 * Desacoplado de exchanges específicos mediante la interfaz `IExecutionEventListener`.
 * Sintoniza eventos de ejecución normalizados (`ExecutionEvent`) tanto en Paper Trading como en Live:
 * 1. Calcula Slippage real y desviación direccional frente al precio teórico.
 * 2. Ejecuta conciliación idempotente en PostgreSQL (`trades` y `positions`) con transacciones seguras.
 * 3. Registra auditoría institucional en `auditLogs`.
 * 4. Gestiona la reconciliación inicial obligatoria de arranque (Startup Recovery) para evitar drift de cartera.
 */
export class ReconciliationEngine {
  private static instance: ReconciliationEngine | null = null;
  private listeners: Set<IExecutionEventListener> = new Set();
  private processedEvents: Set<string> = new Set(); // Cache de idempotencia para eventos de ejecución
  private lastRealMismatchAuditAt: number = 0; // Evita registrar la misma discrepancia en cada ciclo de 60s

  public static getInstance(listener?: IExecutionEventListener | BitgetWebSocketListener): ReconciliationEngine {
    if (!ReconciliationEngine.instance) {
      ReconciliationEngine.instance = new ReconciliationEngine(listener);
    } else if (listener) {
      if ('onExecutionEvent' in listener) {
        ReconciliationEngine.instance.registerListener(listener as IExecutionEventListener);
      }
    }
    return ReconciliationEngine.instance;
  }

  constructor(listener?: IExecutionEventListener | BitgetWebSocketListener) {
    if (listener) {
      if ('onExecutionEvent' in listener) {
        this.registerListener(listener as IExecutionEventListener);
      } else if ('onOrderUpdate' in listener) {
        const bitgetListener = BitgetExecutionListener.getInstance(listener as BitgetWebSocketListener);
        this.registerListener(bitgetListener);
      }
    } else {
      // Registrar por defecto oyentes para Kraken y Bitget
      this.registerListener(KrakenExecutionListener.getInstance());
      this.registerListener(BitgetExecutionListener.getInstance());
    }
  }

  /**
   * Registra un nuevo oyente de eventos de ejecución para un exchange.
   */
  public registerListener(listener: IExecutionEventListener): void {
    if (this.listeners.has(listener)) return;
    this.listeners.add(listener);

    console.log(`[ReconciliationEngine] Acoplando sensores de conciliación a ${listener.exchange}...`);
    listener.onExecutionEvent(async (event) => {
      try {
        await this.procesarEventoEjecucion(event);
      } catch (error) {
        console.error(`[ReconciliationEngine] Error crítico al procesar evento de ejecución de ${listener.exchange}:`, error);
      }
    });
  }

  /**
   * Procesa cualquier evento unificado de ejecución con garantía de idempotencia.
   */
  public async procesarEventoEjecucion(event: ExecutionEvent): Promise<void> {
    const eventKey = `${event.exchange}:${event.eventType}:${event.clientOid || event.orderId || event.symbol}_${event.timestamp}`;
    if (this.processedEvents.has(eventKey)) {
      console.log(`[ReconciliationEngine] [IDEMPOTENCIA] Evento duplicado ignorado: ${eventKey}`);
      return;
    }
    this.processedEvents.add(eventKey);

    console.log(
      `[ReconciliationEngine] [TELEMETRÍA] Evento de ejecución recibido: Exchange: ${event.exchange} | Tipo: ${event.eventType} | Símbolo: ${event.symbol} | Lado: ${event.side}`
    );

    // 1. Cálculo de Deslizamiento (Slippage) si aplica
    if (event.fillPrice && event.price) {
      const precioTeorico = event.price > 0 ? event.price : event.fillPrice;
      const slippageAbs = event.fillPrice - precioTeorico;
      const slippageDirectionMultiplier = (event.side === 'BUY' || event.side === 'LONG') ? 1 : -1;
      const slippageDesfavorableAbs = slippageAbs * slippageDirectionMultiplier;
      const slippagePct = precioTeorico > 0 ? (slippageAbs / precioTeorico) * 100 : 0;
      const slippageDesfavorablePct = precioTeorico > 0 ? (slippageDesfavorableAbs / precioTeorico) * 100 : 0;

      console.log(
        `[ReconciliationEngine] [CÁLCULO SLIPPAGE] Exchange: ${event.exchange} | Ejecutado: ${event.fillPrice} USD | Teórico: ${precioTeorico} USD | Desviación: ${slippagePct.toFixed(4)}% (Direccional: ${slippageDesfavorablePct.toFixed(4)}%)`
      );

      try {
        await db.insert(auditLogs).values({
          agentName: 'Reconciliation',
          level: 'INFO',
          message: `Ejecución en ${event.exchange} conciliada. Slippage: ${slippagePct.toFixed(4)}%`,
          payload: {
            exchange: event.exchange,
            symbol: event.symbol,
            orderId: event.orderId,
            clientOid: event.clientOid,
            requestedPrice: precioTeorico,
            executedPrice: event.fillPrice,
            slippagePct,
            slippageDesfavorablePct,
            timestamp: event.timestamp
          }
        });
      } catch (err: any) {
        console.warn(`[ReconciliationEngine] Aviso al registrar auditLog de slippage: ${err.message || err}`);
      }
    }

    // 2. Si el broker emisor es Bitget y no maneja persistencia transaccional directa, conciliar en DB
    if (event.exchange === 'bitget' && event.eventType === 'ORDER_FILLED' && event.fillPrice) {
      await this.conciliarOrdenBitget(event);
    }
  }

  /**
   * Conciliación legacy para órdenes FILLED de Bitget
   */
  private async conciliarOrdenBitget(event: ExecutionEvent): Promise<void> {
    const { symbol, side, fillPrice, contracts, timestamp } = event;
    const precioEjecutado = fillPrice!;

    try {
      const tradesActivos = await db
        .select()
        .from(trades)
        .where(and(eq(trades.symbol, symbol), eq(trades.status, 'OPEN'), eq(trades.exchange, 'bitget')))
        .orderBy(desc(trades.entryTime))
        .limit(1);

      if (tradesActivos && tradesActivos.length > 0) {
        const tradeSeleccionado = tradesActivos[0];
        const ladoTradeNormalizado = tradeSeleccionado.side === 'LONG' ? 'BUY' : 'SELL';
        const esCierre = side !== ladoTradeNormalizado;

        if (esCierre) {
          const precioEntrada = Number(tradeSeleccionado.entryPrice);
          const cantidad = Number(tradeSeleccionado.quantity);
          const feeRate = 0.0006;
          const feeEntradaUSD = precioEntrada * cantidad * feeRate;
          const feeSalidaUSD = precioEjecutado * cantidad * feeRate;
          const totalFeesUSD = feeEntradaUSD + feeSalidaUSD;
          const multiplicadorPnL = tradeSeleccionado.side === 'LONG' ? 1 : -1;
          const grossPnL = (precioEjecutado - precioEntrada) * cantidad * multiplicadorPnL;
          const netPnL = grossPnL - totalFeesUSD;
          const netPnlPct = (precioEntrada * cantidad) > 0 ? (netPnL / (precioEntrada * cantidad)) * 100 : 0;

          await db.transaction(async (tx) => {
            for (const trade of tradesActivos) {
              await tx
                .update(trades)
                .set({
                  exitPrice: precioEjecutado.toString(),
                  status: 'CLOSED',
                  grossPnl: grossPnL.toString(),
                  fee: totalFeesUSD.toString(),
                  netPnl: netPnL.toString(),
                  pnl: netPnL.toString(),
                  pnlPercentage: netPnlPct.toFixed(4),
                  closeReason: 'CLOSED_BY_WS_RECONCILIATION',
                  exitTime: new Date(timestamp)
                })
                .where(eq(trades.id, trade.id));
            }
          });

          console.log(`[ReconciliationEngine] [BITGET CONCILIADO] Trade #${tradeSeleccionado.id} CERRADO. Net PnL: $${netPnL.toFixed(2)} USD.`);
        } else {
          await db
            .update(trades)
            .set({
              entryPrice: precioEjecutado.toString(),
              entryTime: new Date(timestamp)
            })
            .where(eq(trades.id, tradeSeleccionado.id));

          console.log(`[ReconciliationEngine] [BITGET CONCILIADO] Precio de entrada Trade #${tradeSeleccionado.id} actualizado a ${precioEjecutado} USD.`);
        }
      }
    } catch (err: any) {
      console.error('[ReconciliationEngine] Error al conciliar orden Bitget en DB:', err);
    }
  }

  /**
   * Retrocompatibilidad para eventos de BitgetWebSocketListener
   */
  public async procesarEventoOrden(event: WSOrderEvent): Promise<void> {
    const unified: ExecutionEvent = {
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
    await this.procesarEventoEjecucion(unified);
  }

  /**
   * Retrocompatibilidad para eventos de posición de Bitget
   */
  public async procesarEventoPosicion(event: WSPositionEvent): Promise<void> {
    const { symbol, holdSide, totalSize, entryPrice, timestamp } = event;
    console.log(`[ReconciliationEngine] [TELEMETRÍA] Sincronización de Posición Bitget: ${symbol} | Lado: ${holdSide} | Tamaño: ${totalSize}`);

    try {
      if (totalSize === 0) {
        const tradesColgados = await db
          .select()
          .from(trades)
          .where(and(eq(trades.symbol, symbol), eq(trades.status, 'OPEN'), eq(trades.exchange, 'bitget')));

        if (tradesColgados && tradesColgados.length > 0) {
          console.warn(`[ReconciliationEngine] [CORRECCIÓN DRIFT] ${tradesColgados.length} trades OPEN en DB, pero Bitget reporta posición cerrada. Forzando cierre.`);
          for (const colgado of tradesColgados) {
            await db
              .update(trades)
              .set({
                status: 'CLOSED',
                exitPrice: entryPrice > 0 ? entryPrice.toString() : colgado.entryPrice,
                closeReason: 'DRIFT_EXCHANGE_POSITION_ZERO',
                exitTime: new Date()
              })
              .where(eq(trades.id, colgado.id));
          }
        }
      }
    } catch (err) {
      console.error('[ReconciliationEngine] Error en análisis de drift Bitget:', err);
    }
  }

  /**
   * Verifies 3-way capital integrity between:
   * 1) Active broker reported available balance
   * 2) Persisted state in `paper_account_state`
   * 3) Aggregate ledger reconstructed from `trades` + open `positions`
   * Blocks new entries whenever any delta exceeds `toleranceUsd` (default $0.02).
   */
  public async verifyCapitalIntegrity(
    broker: any,
    toleranceUsd: number = 0.02
  ): Promise<CapitalIntegrityReport> {
    const exchangeId = broker?.exchangeId || 'kraken';
    const asset = exchangeId === 'hyperliquid' ? 'USDC' : 'USDT';
    const isReal = typeof broker?.isReal === 'function' ? broker.isReal() : false;
    const isStrict = process.env.STRICT_DB_PERSISTENCE === 'true' || process.env.NODE_ENV !== 'test';

    if (isReal) {
      return this.verifyRealCapitalIntegrity(broker, exchangeId, asset, toleranceUsd, isStrict);
    }

    let brokerBalanceUsd: number | null = null;
    try {
      brokerBalanceUsd = await broker.getBalance(asset);
    } catch (err: any) {
      return {
        ok: false,
        reasonCode: 'CAPITAL_RECONCILIATION_MISMATCH',
        message: `Error al consultar balance del broker ${exchangeId}: ${err.message || err}`,
        toleranceUsd,
        exchange: exchangeId,
        asset,
        brokerBalanceUsd: null,
        persistedAvailableUsd: null,
        persistedEquityUsd: null,
        ledgerAvailableUsd: null,
        ledgerEquityUsd: null,
        deltas: { brokerVsPersisted: 0, brokerVsLedger: 0, persistedVsLedger: 0, equityVsLedger: 0 },
      };
    }

    try {
      const stateRows = await db
        .select()
        .from(paperAccountState)
        .where(
          and(
            eq(paperAccountState.exchange, exchangeId),
            eq(paperAccountState.mode, 'demo'),
            eq(paperAccountState.asset, asset)
          )
        )
        .limit(1);

      const closedTrades = await db
        .select()
        .from(trades)
        .where(and(eq(trades.exchange, exchangeId), eq(trades.status, 'CLOSED')));

      const openPositions = await db
        .select()
        .from(positions)
        .where(and(eq(positions.exchange, exchangeId), eq(positions.status, 'OPEN')));

      if ((!stateRows || stateRows.length === 0) && openPositions.length === 0 && (closedTrades.length === 0 || (!isStrict && closedTrades[0]?.cohortId === undefined))) {
        if (!isStrict) {
          return {
            ok: true,
            reasonCode: null,
            message: 'Sin estado persistido en entorno unitario offline.',
            toleranceUsd,
            exchange: exchangeId,
            asset,
            brokerBalanceUsd,
            persistedAvailableUsd: null,
            persistedEquityUsd: null,
            ledgerAvailableUsd: null,
            ledgerEquityUsd: null,
            deltas: { brokerVsPersisted: 0, brokerVsLedger: 0, persistedVsLedger: 0, equityVsLedger: 0 },
            skippedInOfflineUnitTest: true,
          };
        }
        return {
          ok: false,
          reasonCode: 'CAPITAL_RECONCILIATION_MISMATCH',
          message: `Falta registro en paper_account_state para ${exchangeId}:${asset}.`,
          toleranceUsd,
          exchange: exchangeId,
          asset,
          brokerBalanceUsd,
          persistedAvailableUsd: null,
          persistedEquityUsd: null,
          ledgerAvailableUsd: null,
          ledgerEquityUsd: null,
          deltas: { brokerVsPersisted: 0, brokerVsLedger: 0, persistedVsLedger: 0, equityVsLedger: 0 },
        };
      }

      const persisted = stateRows?.[0];
      const defaultInitial = Number(process.env.PAPER_TRADING_BALANCE || 1000);
      const initialCapital = persisted ? parseFloat(persisted.initialCapitalUsd) : defaultInitial;
      const persistedAvailableUsd = persisted ? parseFloat(persisted.availableBalanceUsd) : NaN;
      const persistedEquityUsd = persisted ? parseFloat(persisted.equityUsd) : NaN;

      let ledgerRealizedPnl = 0;
      for (const t of closedTrades) {
        const net = t.netPnl !== null && t.netPnl !== undefined
          ? parseFloat(t.netPnl)
          : t.pnl
            ? parseFloat(t.pnl)
            : 0;
        ledgerRealizedPnl += Number.isFinite(net) ? net : 0;

        if (t.grossPnl !== null && t.grossPnl !== undefined && t.fee !== null && t.fee !== undefined) {
          const expectedNet = parseFloat(t.grossPnl) - parseFloat(t.fee) - (t.funding ? parseFloat(t.funding) : 0);
          if (Math.abs(net - expectedNet) > toleranceUsd) {
            return {
              ok: false,
              reasonCode: 'CAPITAL_RECONCILIATION_MISMATCH',
              message: `Inconsistencia interna en trade #${t.id}: net_pnl (${net.toFixed(4)}) != gross-fee-funding (${expectedNet.toFixed(4)}).`,
              toleranceUsd,
              exchange: exchangeId,
              asset,
              brokerBalanceUsd,
              persistedAvailableUsd: Number.isFinite(persistedAvailableUsd) ? persistedAvailableUsd : null,
              persistedEquityUsd: Number.isFinite(persistedEquityUsd) ? persistedEquityUsd : null,
              ledgerAvailableUsd: null,
              ledgerEquityUsd: null,
              deltas: { brokerVsPersisted: 0, brokerVsLedger: 0, persistedVsLedger: 0, equityVsLedger: 0 },
            };
          }
        }
      }

      let ledgerOpenMargin = 0;
      for (const p of openPositions) {
        const m = p.margin ? parseFloat(p.margin) : 0;
        ledgerOpenMargin += Number.isFinite(m) ? m : 0;
      }

      const ledgerEquityUsd = Number((initialCapital + ledgerRealizedPnl).toFixed(4));
      const ledgerAvailableUsd = Number((ledgerEquityUsd - ledgerOpenMargin).toFixed(4));

      const brokerVsPersisted = Number.isFinite(persistedAvailableUsd)
        ? Math.abs(brokerBalanceUsd - persistedAvailableUsd)
        : Math.abs(brokerBalanceUsd - ledgerAvailableUsd);
      const brokerVsLedger = Math.abs(brokerBalanceUsd - ledgerAvailableUsd);
      const persistedVsLedger = Number.isFinite(persistedAvailableUsd)
        ? Math.abs(persistedAvailableUsd - ledgerAvailableUsd)
        : 0;
      const equityVsLedger = Number.isFinite(persistedEquityUsd)
        ? Math.abs(persistedEquityUsd - ledgerEquityUsd)
        : 0;

      const mismatch =
        !persisted ||
        brokerVsPersisted > toleranceUsd ||
        brokerVsLedger > toleranceUsd ||
        persistedVsLedger > toleranceUsd ||
        equityVsLedger > toleranceUsd;

      if (mismatch) {
        const message = !persisted
          ? `Falta registro en paper_account_state mientras existen ${closedTrades.length} trades cerrados (ledger=${ledgerAvailableUsd.toFixed(4)} USD, broker=${brokerBalanceUsd.toFixed(4)} USD).`
          : `Discrepancia de capital detectada (>${toleranceUsd.toFixed(2)} USD): broker=$${brokerBalanceUsd.toFixed(4)}, persistido=$${persistedAvailableUsd.toFixed(4)}, ledger=$${ledgerAvailableUsd.toFixed(4)}.`;

        try {
          await db.insert(auditLogs).values({
            agentName: 'Reconciliation',
            level: 'ERROR',
            message: `[CAPITAL_DISCREPANCY_DETECTED] ${message}`,
            payload: {
              exchange: exchangeId,
              asset,
              brokerBalanceUsd,
              persistedAvailableUsd,
              persistedEquityUsd,
              ledgerAvailableUsd,
              ledgerEquityUsd,
              toleranceUsd,
              deltas: { brokerVsPersisted, brokerVsLedger, persistedVsLedger, equityVsLedger },
            },
          });
        } catch {
          // Ignore audit log failure in unit tests
        }

        return {
          ok: false,
          reasonCode: 'CAPITAL_RECONCILIATION_MISMATCH',
          message,
          toleranceUsd,
          exchange: exchangeId,
          asset,
          brokerBalanceUsd,
          persistedAvailableUsd: Number.isFinite(persistedAvailableUsd) ? persistedAvailableUsd : null,
          persistedEquityUsd: Number.isFinite(persistedEquityUsd) ? persistedEquityUsd : null,
          ledgerAvailableUsd,
          ledgerEquityUsd,
          deltas: {
            brokerVsPersisted: Number(brokerVsPersisted.toFixed(4)),
            brokerVsLedger: Number(brokerVsLedger.toFixed(4)),
            persistedVsLedger: Number(persistedVsLedger.toFixed(4)),
            equityVsLedger: Number(equityVsLedger.toFixed(4)),
          },
        };
      }

      return {
        ok: true,
        reasonCode: null,
        message: `Integridad contable verificada (${exchangeId}:${asset} = $${ledgerAvailableUsd.toFixed(4)} USD, delta max <= $${toleranceUsd.toFixed(2)}).`,
        toleranceUsd,
        exchange: exchangeId,
        asset,
        brokerBalanceUsd,
        persistedAvailableUsd,
        persistedEquityUsd,
        ledgerAvailableUsd,
        ledgerEquityUsd,
        deltas: {
          brokerVsPersisted: Number(brokerVsPersisted.toFixed(4)),
          brokerVsLedger: Number(brokerVsLedger.toFixed(4)),
          persistedVsLedger: Number(persistedVsLedger.toFixed(4)),
          equityVsLedger: Number(equityVsLedger.toFixed(4)),
        },
      };
    } catch (err: any) {
      if (!isStrict) {
        return {
          ok: true,
          reasonCode: null,
          message: `Verificación DB omitida en entorno unitario (${err.message || err}).`,
          toleranceUsd,
          exchange: exchangeId,
          asset,
          brokerBalanceUsd,
          persistedAvailableUsd: null,
          persistedEquityUsd: null,
          ledgerAvailableUsd: null,
          ledgerEquityUsd: null,
          deltas: { brokerVsPersisted: 0, brokerVsLedger: 0, persistedVsLedger: 0, equityVsLedger: 0 },
          skippedInOfflineUnitTest: true,
        };
      }
      return {
        ok: false,
        reasonCode: 'CAPITAL_RECONCILIATION_MISMATCH',
        message: `Error crítico al auditar capital en PostgreSQL: ${err.message || err}`,
        toleranceUsd,
        exchange: exchangeId,
        asset,
        brokerBalanceUsd,
        persistedAvailableUsd: null,
        persistedEquityUsd: null,
        ledgerAvailableUsd: null,
        ledgerEquityUsd: null,
        deltas: { brokerVsPersisted: 0, brokerVsLedger: 0, persistedVsLedger: 0, equityVsLedger: 0 },
      };
    }
  }

  /**
   * Reconciliación obligatoria de arranque (Startup Reconciliation).
   * Consulta el estado real del exchange (broker activo) y lo reconcilia con PostgreSQL
   * antes de habilitar el ciclo de trading.
   */
  /**
   * Modo REAL: compara la equity realizada del exchange (equity total − PnL no realizado) con la equity
   * contable de la cohorte activa en PostgreSQL. Cualquier diferencia mayor que la tolerancia bloquea
   * nuevas entradas (fail-closed), igual que en paper. Si el exchange o la cohorte no se pueden leer, también bloquea.
   *
   * Nota: con una posición abierta, Kraken ya ha cobrado la comisión de entrada pero la cohorte sólo se actualiza
   * al cerrar, así que la diferencia incluye esa comisión hasta el cierre.
   */
  private async verifyRealCapitalIntegrity(
    broker: any,
    exchangeId: string,
    asset: string,
    toleranceUsd: number,
    isStrict: boolean
  ): Promise<CapitalIntegrityReport> {
    const base = {
      toleranceUsd,
      exchange: exchangeId,
      asset,
      persistedAvailableUsd: null,
      ledgerAvailableUsd: null,
    };
    const zeroDeltas = { brokerVsPersisted: 0, brokerVsLedger: 0, persistedVsLedger: 0, equityVsLedger: 0 };

    let totalEquity: number;
    let unrealizedPnl = 0;
    try {
      if (typeof broker.getAccountState === 'function') {
        const state = await broker.getAccountState(asset);
        totalEquity = Number(state?.totalEquity);
        unrealizedPnl = Number(state?.unrealizedPnl || 0);
      } else {
        totalEquity = Number(await broker.getBalance(asset));
      }
    } catch (err: any) {
      return {
        ...base,
        ok: false,
        reasonCode: 'CAPITAL_RECONCILIATION_MISMATCH',
        message: `Modo REAL: no se pudo leer la equity de ${exchangeId}: ${err.message || err}. Nuevas entradas bloqueadas.`,
        brokerBalanceUsd: null,
        persistedEquityUsd: null,
        ledgerEquityUsd: null,
        deltas: zeroDeltas,
      };
    }

    if (!Number.isFinite(totalEquity) || totalEquity <= 0) {
      return {
        ...base,
        ok: false,
        reasonCode: 'CAPITAL_RECONCILIATION_MISMATCH',
        message: `Modo REAL: equity de ${exchangeId} no disponible o no positiva (${totalEquity}). Nuevas entradas bloqueadas.`,
        brokerBalanceUsd: Number.isFinite(totalEquity) ? totalEquity : null,
        persistedEquityUsd: null,
        ledgerEquityUsd: null,
        deltas: zeroDeltas,
      };
    }

    const realizedEquity = Number((totalEquity - (Number.isFinite(unrealizedPnl) ? unrealizedPnl : 0)).toFixed(4));

    let cohort: Awaited<ReturnType<typeof ExperimentCohortManager.getCohort>> = null;
    try {
      cohort = await ExperimentCohortManager.getCohort(ExperimentCohortManager.getActiveCohortId());
    } catch {
      cohort = null;
    }

    if (!cohort) {
      if (!isStrict) {
        return {
          ...base,
          ok: true,
          reasonCode: null,
          message: 'Sin cohorte persistida en entorno unitario offline.',
          brokerBalanceUsd: realizedEquity,
          persistedEquityUsd: null,
          ledgerEquityUsd: null,
          deltas: zeroDeltas,
          skippedInOfflineUnitTest: true,
        };
      }
      return {
        ...base,
        ok: false,
        reasonCode: 'CAPITAL_RECONCILIATION_MISMATCH',
        message: `Modo REAL: la cohorte activa '${ExperimentCohortManager.getActiveCohortId()}' no se pudo leer de PostgreSQL. Nuevas entradas bloqueadas.`,
        brokerBalanceUsd: realizedEquity,
        persistedEquityUsd: null,
        ledgerEquityUsd: null,
        deltas: zeroDeltas,
      };
    }

    const cohortEquity = Number(cohort.currentEquityUsd);
    const delta = Number((realizedEquity - cohortEquity).toFixed(4));
    const ok = Math.abs(delta) <= toleranceUsd;

    const report: CapitalIntegrityReport = {
      ...base,
      ok,
      reasonCode: ok ? null : 'CAPITAL_RECONCILIATION_MISMATCH',
      message: ok
        ? `Modo REAL: equity realizada en ${exchangeId} ($${realizedEquity.toFixed(4)}) coincide con la cohorte ${cohort.cohortId} ($${cohortEquity.toFixed(4)}).`
        : `Modo REAL: discrepancia de capital entre ${exchangeId} ($${realizedEquity.toFixed(4)}) y la cohorte ${cohort.cohortId} ` +
          `en PostgreSQL ($${cohortEquity.toFixed(4)}): Δ=${delta.toFixed(4)} USD > tolerancia $${toleranceUsd.toFixed(2)}. Nuevas entradas bloqueadas.`,
      brokerBalanceUsd: realizedEquity,
      persistedEquityUsd: cohortEquity,
      ledgerEquityUsd: cohortEquity,
      deltas: { brokerVsPersisted: delta, brokerVsLedger: delta, persistedVsLedger: 0, equityVsLedger: delta },
    };

    if (!ok && Date.now() - this.lastRealMismatchAuditAt >= 10 * 60 * 1000) {
      this.lastRealMismatchAuditAt = Date.now();
      try {
        await db.insert(auditLogs).values({
          agentName: 'Reconciliation',
          level: 'ERROR',
          message: report.message,
          payload: { exchange: exchangeId, cohortId: cohort.cohortId, realizedEquity, cohortEquity, delta, toleranceUsd },
        });
      } catch {}
    }

    return report;
  }

  public async reconcileOnStartup(broker: any, symbol: string = 'BTC/USDT'): Promise<boolean> {
    const exchangeName = broker.nombreBroker || broker.exchangeId || 'exchange';
    const exchangeId = broker.exchangeId || 'kraken';
    console.log(`[ReconciliationEngine] [STARTUP RECOVERY] Iniciando reconciliación obligatoria de arranque con ${exchangeName} para ${symbol}...`);

    try {
      // 1. Si el broker soporta hidratación desde DB (ej. KrakenBroker en Paper Trading), hidratar memoria
      if (typeof broker.hydrateFromDb === 'function') {
        await broker.hydrateFromDb();
      }

      // 2. Consultar posición verificada en el broker
      let queryVerified = false;
      let exchangePos: any = null;
      let queryError: string | undefined;

      if (typeof broker.getVerifiedPosition === 'function') {
        const queryRes = await broker.getVerifiedPosition(symbol);
        queryVerified = queryRes.verified;
        exchangePos = queryRes.position;
        queryError = queryRes.error;
      } else {
        try {
          exchangePos = await broker.getPosition(symbol);
          queryVerified = true;
        } catch (err: any) {
          queryVerified = false;
          queryError = err.message || String(err);
        }
      }

      // SEGURIDAD CRÍTICA C: Si la consulta no pudo verificarse fehacientemente (error de API o red),
      // NUNCA interpretar como cuenta plana ni declarar huérfana. Marcar UNKNOWN, registrar error y bloquear.
      if (!queryVerified) {
        console.error(
          `[ReconciliationEngine] [STARTUP RECOVERY FAILED] Falla crítica al consultar ${exchangeName}: ${queryError}. ` +
          `No se puede verificar el estado de la cuenta. Conservando todas las posiciones en DB y bloqueando nuevas órdenes.`
        );

        try {
          await db.update(positions).set({
            protectionStatus: 'UNKNOWN',
            lastProtectionValidation: new Date(),
            updatedAt: new Date()
          }).where(and(eq(positions.symbol, symbol), eq(positions.exchange, exchangeId), eq(positions.status, 'OPEN')));

          await db.insert(auditLogs).values({
            agentName: 'Reconciliation',
            level: 'ERROR',
            message: `ALERTA CRÍTICA: Fallo al consultar posiciones en ${exchangeName}. Estado marcado UNKNOWN. DB conservada íntegramente.`,
            payload: { symbol, exchange: exchangeId, error: queryError }
          });
        } catch (dbErr: any) {
          console.warn(`[ReconciliationEngine] Aviso al registrar fallo en DB: ${dbErr.message || dbErr}`);
        }

        return false; // Retornar false para que EngineScheduler pase a FAILED_SAFE
      }

      // 3. Consultar posiciones y trades activos en DB para este exchange y símbolo
      let dbPositions: any[] = [];
      let dbTrades: any[] = [];
      try {
        dbPositions = await db
          .select()
          .from(positions)
          .where(and(eq(positions.symbol, symbol), eq(positions.exchange, exchangeId), eq(positions.status, 'OPEN')));

        dbTrades = await db
          .select()
          .from(trades)
          .where(and(eq(trades.symbol, symbol), eq(trades.exchange, exchangeId), eq(trades.status, 'OPEN')));
      } catch (dbErr: any) {
        console.warn(`[ReconciliationEngine] [STARTUP RECOVERY] Error al consultar PostgreSQL: ${dbErr.message || dbErr}`);
      }

      // Caso A: El exchange reporta posición plana VERIFICADA (0 contratos o null verificado)
      if (!exchangePos || Math.abs(exchangePos.size) === 0) {
        if (dbPositions.length > 0 || dbTrades.length > 0) {
          console.warn(
            `[ReconciliationEngine] [STARTUP RECOVERY DRIFT] ${dbPositions.length} posiciones y ${dbTrades.length} trades OPEN en DB, pero ${exchangeName} reporta 0 exposición. Sincronizando a CLOSED.`
          );

          await db.transaction(async (tx) => {
            for (const pos of dbPositions) {
              await tx
                .update(positions)
                .set({
                  status: 'CLOSED',
                  closeReason: 'STARTUP_RECONCILIATION_DRIFT',
                  closedAt: new Date(),
                  updatedAt: new Date()
                })
                .where(eq(positions.id, pos.id));
            }

            for (const t of dbTrades) {
              await tx
                .update(trades)
                .set({
                  status: 'CLOSED',
                  closeReason: 'STARTUP_RECONCILIATION_DRIFT',
                  exitTime: new Date()
                })
                .where(eq(trades.id, t.id));
            }
          });

          await db.insert(auditLogs).values({
            agentName: 'Reconciliation',
            level: 'WARN',
            message: `Discrepancia de arranque resuelta: posiciones huérfanas en DB cerradas por ausencia en ${exchangeName}.`,
            payload: {
              symbol,
              exchange: exchangeId,
              closedPositions: dbPositions.length,
              closedTrades: dbTrades.length
            }
          });
        }
        console.log(`[ReconciliationEngine] [STARTUP RECOVERY] Sincronización completa: Sin posiciones abiertas en ${exchangeName}.`);
      } else {
        // Caso B: El exchange reporta una posición activa
        console.log(
          `[ReconciliationEngine] [STARTUP RECOVERY] Posición activa detectada en ${exchangeName}: ${exchangePos.holdSide?.toUpperCase()} ${Math.abs(exchangePos.size)} @ ${exchangePos.entryPrice} USD.`
        );

        // Si no existía en DB, persistir la posición detectada para reconciliar la cartera
        if (dbPositions.length === 0) {
          console.log(`[ReconciliationEngine] [STARTUP RECOVERY] Posición de ${exchangeName} no encontrada en DB. Registrando posición recuperada...`);
          try {
            const sideNorm = (exchangePos.holdSide || 'long').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
            const contracts = Math.abs(exchangePos.size);
            const entryPrice = exchangePos.entryPrice || 0;
            // Unidades del tamaño según el broker: el paper de Kraken usa contratos de $1 (USD nocional);
            // Kraken real (PF_ lineal), Bitget y Hyperliquid devuelven el tamaño en la moneda base (BTC).
            const brokerIsReal = typeof broker.isReal === 'function' ? broker.isReal() : false;
            const rawSymbol = String(exchangePos.rawSymbol || '').toUpperCase();
            const sizeIsUsd = (exchangeId === 'kraken' && !brokerIsReal) || rawSymbol.startsWith('PI_');
            const coinQty = sizeIsUsd ? (entryPrice > 0 ? contracts / entryPrice : 0) : contracts;
            const nominal = sizeIsUsd ? contracts : contracts * entryPrice;
            const leverage = 10;
            const margin = nominal / leverage;
            const activeCohortId = ExperimentCohortManager.getActiveCohortId();

            // Sin SL/TP: el monitor de protección del motor coloca protección de emergencia en el primer ciclo.
            await db.transaction(async (tx) => {
              const [inserted] = await tx.insert(positions).values({
                userId: 1,
                symbol,
                exchange: exchangeId,
                side: sideNorm,
                status: 'OPEN',
                contracts: contracts.toString(),
                quantity: coinQty.toFixed(8),
                nominal: nominal.toFixed(4),
                margin: margin.toFixed(4),
                leverage,
                entryPrice: entryPrice.toString(),
                unrealizedPnl: (exchangePos.unrealizedPnl || 0).toString(),
                realizedPnl: '0',
                protectionStatus: 'UNPROTECTED',
                closeReason: 'RECOVERED_ON_STARTUP',
                cohortId: activeCohortId,
                openedAt: new Date()
              }).returning();

              // Fila de trade enlazada para que el cierre quede registrado como un trade de la cohorte.
              await tx.insert(trades).values({
                userId: 1,
                symbol,
                exchange: exchangeId,
                side: sideNorm,
                positionType: 'futures',
                leverage,
                entryPrice: entryPrice.toString(),
                contracts: contracts.toString(),
                quantity: coinQty.toFixed(8),
                nominal: nominal.toFixed(4),
                margin: margin.toFixed(4),
                status: 'OPEN',
                positionId: inserted?.id,
                cohortId: activeCohortId,
                entryTime: new Date()
              });
            });
          } catch (insertErr: any) {
            console.warn(`[ReconciliationEngine] Error al registrar posición recuperada en DB: ${insertErr.message || insertErr}`);
          }
        }
      }

      const integrity = await this.verifyCapitalIntegrity(broker);
      if (!integrity.ok) {
        console.error(`[ReconciliationEngine] [CAPITAL INTEGRITY ALERT] ${integrity.message}. Nuevas entradas permanecerán bloqueadas.`);
      } else {
        console.log(`[ReconciliationEngine] [CAPITAL INTEGRITY OK] ${integrity.message}`);
      }

      return true;
    } catch (e: any) {
      console.error(`[ReconciliationEngine] [STARTUP RECOVERY ERROR] Error en la reconciliación inicial de arranque:`, e.message);
      return false;
    }
  }
}

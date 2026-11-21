import { describe, it, expect, vi, beforeEach } from 'vitest';
import { KrakenFuturesBroker } from '../../src/execution/brokers/kraken-broker.ts';
import { ReconciliationEngine } from '../../src/execution/reconciliation-engine.ts';
import { KrakenExecutionListener } from '../../src/execution/reconciliation/kraken-execution-listener.ts';
import { BitgetExecutionListener } from '../../src/execution/reconciliation/bitget-execution-listener.ts';
import { ExecutionEvent } from '../../src/execution/reconciliation/types.ts';
import { db } from '../../src/db/index.ts';
import { positions, trades, auditLogs } from '../../src/db/schema.ts';

describe('REPARACIÓN 2 — Persistencia y Conciliación de Kraken Futures', () => {
  let broker: KrakenFuturesBroker;

  beforeEach(() => {
    vi.restoreAllMocks();
    delete process.env.KRAKEN_API_KEY;
    delete process.env.KRAKEN_API_SECRET;
    delete process.env.KRAKEN_MODO_REAL;
    delete process.env.STRICT_DB_PERSISTENCE;
    broker = new KrakenFuturesBroker();
  });

  describe('1. Ciclo de Vida: Apertura de Posición y Persistencia Transaccional', () => {
    it('debe crear un registro OPEN en positions y en trades dentro de una transacción atómica', async () => {
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(90000);

      // Simular transacción y captura de inserts
      const insertedPositions: any[] = [];
      const insertedTrades: any[] = [];

      vi.spyOn(db, 'transaction').mockImplementation(async (callback: any) => {
        const tx = {
          insert: (table: any) => ({
            values: (val: any) => {
              if (table === positions) {
                const row = { id: 101, ...val };
                insertedPositions.push(row);
                return {
                  returning: async () => [row]
                };
              }
              if (table === trades) {
                const row = { id: 201, ...val };
                insertedTrades.push(row);
                return row;
              }
              return val;
            }
          }),
          update: vi.fn()
        };
        return callback(tx);
      });

      const res = await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'BUY',
        tipo: 'MARKET',
        tamano: 1000, // 1000 contratos ($1000 USD nominal)
        leverage: 10,
        stopLoss: 88000,
        takeProfit: 95000,
        clientOid: 'test_open_client_oid_001',
        timestamp: Date.now()
      });

      expect(res.exitoso).toBe(true);
      expect(res.precioEjecutado).toBe(90000);
      expect(res.tamanoEjecutado).toBe(1000);

      // 1. Verificar registro en positions
      expect(insertedPositions.length).toBe(1);
      const pos = insertedPositions[0];
      expect(pos.symbol).toBe('BTC/USDT');
      expect(pos.exchange).toBe('kraken');
      expect(pos.side).toBe('LONG');
      expect(pos.status).toBe('OPEN');
      expect(pos.contracts).toBe('1000');
      expect(pos.nominal).toBe('1000');
      expect(pos.margin).toBe('100');
      expect(pos.leverage).toBe(10);
      expect(pos.entryPrice).toBe('90000');
      expect(pos.stopLoss).toBe('88000');
      expect(pos.takeProfit).toBe('95000');
      expect(pos.clientOid).toBe('test_open_client_oid_001');

      // 2. Verificar registro en trades
      expect(insertedTrades.length).toBe(1);
      const trade = insertedTrades[0];
      expect(trade.symbol).toBe('BTC/USDT');
      expect(trade.exchange).toBe('kraken');
      expect(trade.side).toBe('LONG');
      expect(trade.status).toBe('OPEN');
      expect(trade.contracts).toBe('1000');
      expect(trade.entryPrice).toBe('90000');
      expect(trade.positionId).toBe(101);
      expect(trade.clientOid).toBe('test_open_client_oid_001');

      // 3. Verificar estado en memoria del broker
      const memoryPos = await broker.getPosition('BTC/USDT');
      expect(memoryPos).not.toBeNull();
      expect(memoryPos?.size).toBe(1000);
      expect(memoryPos?.entryPrice).toBe(90000);
      expect(memoryPos?.holdSide).toBe('long');
    });
  });

  describe('2. Ciclo de Vida: Cierre Total y Conciliación Financiera (Gross vs Net PnL)', () => {
    it('debe registrar el cierre total en positions y trades con cálculo exacto de comisiones y PnL neto', async () => {
      // 1. Abrir posición a 90,000 USD
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValueOnce(90000);

      const updatedPositions: any[] = [];
      const updatedTrades: any[] = [];

      vi.spyOn(db, 'transaction').mockImplementation(async (callback: any) => {
        const tx = {
          insert: () => ({
            values: (val: any) => ({
              returning: async () => [{ id: 102, ...val }]
            })
          }),
          update: (table: any) => ({
            set: (payload: any) => ({
              where: (clause: any) => {
                if (table === positions) updatedPositions.push(payload);
                if (table === trades) updatedTrades.push(payload);
                return payload;
              }
            })
          })
        };
        return callback(tx);
      });

      await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'BUY',
        tipo: 'MARKET',
        tamano: 1000,
        leverage: 10,
        clientOid: 'test_open_for_close_002',
        timestamp: Date.now()
      });

      // 2. Cerrar posición a 95,000 USD
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(95000);

      const closeRes = await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'SELL',
        tipo: 'MARKET',
        tamano: 1000,
        leverage: 10,
        closeReason: 'TAKE_PROFIT',
        clientOid: 'test_close_client_oid_002',
        timestamp: Date.now()
      });

      expect(closeRes.exitoso).toBe(true);
      expect(closeRes.precioEjecutado).toBe(95000);

      // Verificar actualización en positions
      expect(updatedPositions.length).toBeGreaterThan(0);
      const posUpdate = updatedPositions[0];
      expect(posUpdate.status).toBe('CLOSED');
      expect(posUpdate.exitPrice).toBe('95000');
      expect(posUpdate.closeReason).toBe('TAKE_PROFIT');

      // Verificar actualización en trades
      expect(updatedTrades.length).toBeGreaterThan(0);
      const tradeUpdate = updatedTrades[0];
      expect(tradeUpdate.status).toBe('CLOSED');
      expect(tradeUpdate.exitPrice).toBe('95000');
      expect(tradeUpdate.closeReason).toBe('TAKE_PROFIT');
      expect(parseFloat(tradeUpdate.grossPnl)).toBeGreaterThan(0);
      expect(parseFloat(tradeUpdate.fee)).toBe(1.0); // 1000 * 0.0005 (entrada) + 1000 * 0.0005 (salida) = 1.0 USD nominal
      expect(tradeUpdate.funding).toBeNull(); // Desconocido registrado como null
      expect(parseFloat(tradeUpdate.netPnl)).toBeLessThan(parseFloat(tradeUpdate.grossPnl));

      // Memoria debe quedar vacía
      const posAfter = await broker.getPosition('BTC/USDT');
      expect(posAfter).toBeNull();
    });
  });

  describe('3. Cierre Parcial: Actualización de Posición Restante y Registro de Slice', () => {
    it('debe reducir contratos de positions y crear trade CLOSED por la porción ejecutada', async () => {
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValueOnce(90000);

      const partialInserts: any[] = [];
      const partialUpdates: any[] = [];

      vi.spyOn(db, 'transaction').mockImplementation(async (callback: any) => {
        const tx = {
          insert: (table: any) => ({
            values: (val: any) => {
              if (table === trades) partialInserts.push(val);
              return {
                returning: async () => [{ id: 103, ...val }]
              };
            }
          }),
          update: (table: any) => ({
            set: (payload: any) => ({
              where: () => {
                partialUpdates.push(payload);
                return payload;
              }
            })
          })
        };
        return callback(tx);
      });

      // Abrir 2000 contratos
      await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'BUY',
        tipo: 'MARKET',
        tamano: 2000,
        leverage: 10,
        clientOid: 'test_partial_open_003',
        timestamp: Date.now()
      });

      // Cerrar parcialmente 500 contratos a 92,000 USD
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(92000);

      const partialRes = await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'SELL',
        tipo: 'MARKET',
        tamano: 500,
        leverage: 10,
        clientOid: 'test_partial_close_003',
        timestamp: Date.now()
      });

      expect(partialRes.exitoso).toBe(true);

      // Posición restante en memoria debe ser 1500 contratos
      const memPos = await broker.getPosition('BTC/USDT');
      expect(memPos?.size).toBe(1500);

      // Verificación en DB: position actualizada a 1500 contratos
      expect(partialUpdates.length).toBeGreaterThan(0);
      const posUpd = partialUpdates[0];
      expect(posUpd.contracts).toBe('1500');
      expect(posUpd.nominal).toBe('1500');
      expect(posUpd.margin).toBe('150');

      // Verificación en DB: trade insertado para los 500 contratos cerrados
      expect(partialInserts.length).toBe(2);
      const openTrade = partialInserts[0];
      expect(openTrade.status).toBe('OPEN');
      expect(openTrade.contracts).toBe('2000');

      const tradeSlice = partialInserts[1];
      expect(tradeSlice.contracts).toBe('500');
      expect(tradeSlice.status).toBe('CLOSED');
      expect(tradeSlice.closeReason).toBe('PARTIAL_CLOSE');
    });
  });

  describe('4. Recuperación tras Reinicio del Proceso (Process Restart Recovery)', () => {
    it('debe restaurar posición abierta desde PostgreSQL en memoria RAM al instanciar el broker', async () => {
      // Mock db.select para retornar una posición abierta previamente persistida
      vi.spyOn(db, 'select').mockReturnValue({
        from: () => ({
          where: async () => [
            {
              id: 99,
              symbol: 'BTC/USDT',
              exchange: 'kraken',
              side: 'LONG',
              status: 'OPEN',
              contracts: '1200',
              quantity: '0.013',
              nominal: '1200',
              margin: '120',
              leverage: 10,
              entryPrice: '91500',
              stopLoss: '89000',
              takeProfit: '98000',
              openedAt: new Date(Date.now() - 3600000)
            }
          ]
        })
      } as any);

      const freshBroker = new KrakenFuturesBroker();
      vi.spyOn(freshBroker, 'getMarketPrice').mockResolvedValue(92000);

      // La memoria inicial está vacía
      const recoveredCount = await freshBroker.hydrateFromDb();
      expect(recoveredCount).toBe(1);

      // Verificar que getPosition() retorna la posición recuperada sin llamar red
      const pos = await freshBroker.getPosition('BTC/USDT');
      expect(pos).not.toBeNull();
      expect(pos?.size).toBe(1200);
      expect(pos?.entryPrice).toBe(91500);
      expect(pos?.holdSide).toBe('long');
    });

    it('debe confirmar memoria limpia tras reinicio cuando la posición fue cerrada previamente', async () => {
      // Mock db.select para retornar sin posiciones abiertas
      vi.spyOn(db, 'select').mockReturnValue({
        from: () => ({
          where: async () => []
        })
      } as any);

      const freshBroker = new KrakenFuturesBroker();
      const recoveredCount = await freshBroker.hydrateFromDb();
      expect(recoveredCount).toBe(0);

      const pos = await freshBroker.getPosition('BTC/USDT');
      expect(pos).toBeNull();
    });
  });

  describe('5. Idempotencia y Prevención de Duplicados', () => {
    it('debe ignorar orden duplicada con el mismo clientOid y no duplicar registros en DB ni variar saldo', async () => {
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(91000);
      let txCalls = 0;

      vi.spyOn(db, 'transaction').mockImplementation(async (callback: any) => {
        txCalls++;
        const tx = {
          insert: () => ({
            values: (val: any) => ({
              returning: async () => [{ id: 104, ...val }]
            })
          }),
          update: vi.fn()
        };
        return callback(tx);
      });

      // Envío 1
      const res1 = await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'BUY',
        tipo: 'MARKET',
        tamano: 500,
        clientOid: 'idempotent_test_oid_001',
        timestamp: Date.now()
      });

      expect(res1.exitoso).toBe(true);
      expect(txCalls).toBe(1);

      // Envío 2 con el mismo clientOid (simulando timeout o reintento de red)
      const res2 = await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'BUY',
        tipo: 'MARKET',
        tamano: 500,
        clientOid: 'idempotent_test_oid_001',
        timestamp: Date.now()
      });

      expect(res2.exitoso).toBe(true);
      expect(res2.mensajeRespuesta).toContain('IDEMPOTENCIA');
      // La transacción NO debe ejecutarse una segunda vez
      expect(txCalls).toBe(1);
    });
  });

  describe('6. Resiliencia ante Fallos de Base de Datos (Fail-Closed)', () => {
    it('debe propagar excepción y bloquear cambios cuando STRICT_DB_PERSISTENCE=true', async () => {
      process.env.STRICT_DB_PERSISTENCE = 'true';
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(90000);

      vi.spyOn(db, 'transaction').mockImplementation(async () => {
        throw new Error('PostgreSQL Connection Pool Exhausted / DB Outage');
      });

      await expect(
        broker.executeOrder({
          simbolo: 'BTC/USDT',
          temporalidad: '15m',
          lado: 'BUY',
          tipo: 'MARKET',
          tamano: 1000,
          clientOid: 'test_db_failure_oid',
          timestamp: Date.now()
        })
      ).rejects.toThrow(/PostgreSQL Connection Pool Exhausted/);

      // La posición NO debe quedar guardada en memoria si la persistencia falló
      const pos = await broker.getPosition('BTC/USDT');
      expect(pos).toBeNull();
    });
  });

  describe('7. Reconciliación Desacoplada y Detección de Drift de Cartera', () => {
    it('debe reconciliar en el arranque cerrando huérfanos en DB si el exchange reporta 0 exposición', async () => {
      const reconciliationEngine = new ReconciliationEngine();

      // Broker reporta 0 posición (plano confirmado)
      vi.spyOn(broker, 'hydrateFromDb').mockResolvedValue(0);
      vi.spyOn(broker, 'getVerifiedPosition').mockResolvedValue({ verified: true, position: null });
      vi.spyOn(broker, 'getPosition').mockResolvedValue(null);

      // DB reporta 1 posición y 1 trade colgado
      const mockPositions = [{
        id: 55,
        symbol: 'BTC/USDT',
        exchange: 'kraken',
        side: 'LONG',
        status: 'OPEN',
        contracts: '1000',
        nominal: '1000',
        margin: '100',
        entryPrice: '90000',
        openedAt: new Date()
      }];
      const mockTrades = [{
        id: 88,
        symbol: 'BTC/USDT',
        exchange: 'kraken',
        side: 'LONG',
        status: 'OPEN',
        contracts: '1000',
        entryPrice: '90000',
        openedAt: new Date()
      }];

      let selectCalls = 0;
      vi.spyOn(db, 'select').mockReturnValue({
        from: (table: any) => ({
          where: async () => {
            selectCalls++;
            if (table === positions) return mockPositions;
            if (table === trades) return mockTrades;
            return [];
          }
        })
      } as any);

      const updatedIds: number[] = [];
      vi.spyOn(db, 'transaction').mockImplementation(async (callback: any) => {
        const tx = {
          update: (table: any) => ({
            set: (payload: any) => ({
              where: () => {
                updatedIds.push(1);
                return payload;
              }
            })
          })
        };
        return callback(tx);
      });

      vi.spyOn(db, 'insert').mockReturnValue({
        values: async () => ({})
      } as any);

      const ok = await reconciliationEngine.reconcileOnStartup(broker, 'BTC/USDT');
      expect(ok).toBe(true);
      expect(updatedIds.length).toBe(2); // Cerró la posición y el trade huérfano
    });

    it('debe registrar y propagar eventos a través de la arquitectura polimórfica IExecutionEventListener', async () => {
      const krakenListener = KrakenExecutionListener.getInstance();
      const receivedEvents: ExecutionEvent[] = [];

      krakenListener.onExecutionEvent((event) => {
        receivedEvents.push(event);
      });

      krakenListener.emitExecutionEvent({
        eventType: 'POSITION_OPENED',
        exchange: 'kraken',
        symbol: 'BTC/USDT',
        side: 'LONG',
        clientOid: 'event_test_001',
        fillPrice: 91000,
        contracts: 1000,
        timestamp: Date.now()
      });

      expect(receivedEvents.length).toBe(1);
      expect(receivedEvents[0].eventType).toBe('POSITION_OPENED');
      expect(receivedEvents[0].exchange).toBe('kraken');
      expect(receivedEvents[0].fillPrice).toBe(91000);

      await krakenListener.disconnect();
    });
  });
});

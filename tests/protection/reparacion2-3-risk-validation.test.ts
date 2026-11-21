import { describe, it, expect, vi, beforeEach } from 'vitest';
import { KrakenFuturesBroker } from '../../src/execution/brokers/kraken-broker.ts';
import { PositionProtectionManager } from '../../src/execution/protection/position-protection-manager.ts';
import { ReconciliationEngine } from '../../src/execution/reconciliation-engine.ts';
import { RiskManagerAgent } from '../../src/agents/risk/risk-manager-agent.ts';
import { Blackboard } from '../../src/core/blackboard.ts';
import { db } from '../../src/db/index.ts';
import { positions, trades, orders, auditLogs } from '../../src/db/schema.ts';

describe('VALIDACIÓN ADICIONAL DE REPARACIONES 2 Y 3 — Auditoría y Tests de Riesgo', () => {
  let broker: KrakenFuturesBroker;
  let protectionManager: PositionProtectionManager;

  beforeEach(() => {
    vi.restoreAllMocks();
    delete process.env.KRAKEN_API_KEY;
    delete process.env.KRAKEN_API_SECRET;
    delete process.env.KRAKEN_MODO_REAL;
    delete process.env.STRICT_DB_PERSISTENCE;

    protectionManager = PositionProtectionManager.getInstance();
    protectionManager.reset();
    broker = new KrakenFuturesBroker();
  });

  // =========================================================================
  // TEST 1: Dos posiciones distintas sobre un mismo contrato
  // =========================================================================
  describe('1. Dos posiciones distintas sobre un mismo contrato (PF_XBTUSD)', () => {
    it('debe aislar cancelaciones protectoras para no afectar a la otra posición en el mismo contrato', async () => {
      // Registrar órdenes simuladas para Posición 1 y Posición 2 en el mismo contrato
      (broker as any).simOrders.set('sl_pos_1', {
        orderId: 'sl_pos_1',
        cliOrdId: 'sl_cli_1',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '1000'
      });
      (broker as any).simOrders.set('tp_pos_1', {
        orderId: 'tp_pos_1',
        cliOrdId: 'tp_cli_1',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '1000'
      });

      (broker as any).simOrders.set('sl_pos_2', {
        orderId: 'sl_pos_2',
        cliOrdId: 'sl_cli_2',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '2000'
      });
      (broker as any).simOrders.set('tp_pos_2', {
        orderId: 'tp_pos_2',
        cliOrdId: 'tp_cli_2',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '2000'
      });

      // Cancelar exclusivamente las órdenes protectoras de Posición 1
      const cancelResult = await broker.cancelProtectiveOrders('BTC/USDT', {
        slOrderId: 'sl_pos_1',
        tpOrderId: 'tp_pos_1'
      });

      expect(cancelResult.success).toBe(true);
      expect(cancelResult.slCancelled).toBe(true);
      expect(cancelResult.tpCancelled).toBe(true);

      // Posición 1 debe haber sido cancelada
      expect((broker as any).simOrders.has('sl_pos_1')).toBe(false);
      expect((broker as any).simOrders.has('tp_pos_1')).toBe(false);

      // Posición 2 en el mismo contrato DEBE mantenerse intacta
      expect((broker as any).simOrders.has('sl_pos_2')).toBe(true);
      expect((broker as any).simOrders.has('tp_pos_2')).toBe(true);
      expect((broker as any).simOrders.get('sl_pos_2').size).toBe('2000');
    });
  });

  // =========================================================================
  // TEST 2: Órdenes manuales ajenas a Atlas que no deben ser canceladas
  // =========================================================================
  describe('2. Órdenes manuales ajenas a Atlas que no deben ser canceladas', () => {
    it('debe cancelar solo slOrderId y tpOrderId de Atlas sin tocar órdenes manuales del trader', async () => {
      // Simular orden manual colocada por el usuario fuera de Atlas
      (broker as any).simOrders.set('manual_limit_order_95k', {
        orderId: 'manual_limit_order_95k',
        cliOrdId: 'user_gui_bid_123',
        symbol: 'PF_XBTUSD',
        status: 'open',
        price: '95000',
        size: '5000'
      });

      // Simular órdenes de Atlas
      (broker as any).simOrders.set('sl_atlas_pos_101', {
        orderId: 'sl_atlas_pos_101',
        cliOrdId: 'sl_atlas_pos_101',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '1000'
      });
      (broker as any).simOrders.set('tp_atlas_pos_101', {
        orderId: 'tp_atlas_pos_101',
        cliOrdId: 'tp_atlas_pos_101',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '1000'
      });

      // Registrar protección en manager
      protectionManager.registerProtection({
        positionId: 101,
        symbol: 'BTC/USDT',
        exchange: 'kraken',
        side: 'LONG',
        entryPrice: 90000,
        stopLoss: 88000,
        takeProfit: 95000,
        calculationMethod: 'ATR_DYNAMIC',
        timestamp: Date.now(),
        status: 'PROTECTED',
        lastValidated: Date.now(),
        slOrderId: 'sl_atlas_pos_101',
        tpOrderId: 'tp_atlas_pos_101'
      });

      // Simular cierre de posición en Atlas mediante onPositionClosed
      const closedOk = await protectionManager.onPositionClosed('BTC/USDT', broker);
      expect(closedOk).toBe(true);

      // Órdenes protectoras de Atlas deben estar canceladas
      expect((broker as any).simOrders.has('sl_atlas_pos_101')).toBe(false);
      expect((broker as any).simOrders.has('tp_atlas_pos_101')).toBe(false);

      // Orden manual del trader DEBE seguir activa e inalterada
      expect((broker as any).simOrders.has('manual_limit_order_95k')).toBe(true);
      const manualOrder = (broker as any).simOrders.get('manual_limit_order_95k');
      expect(manualOrder.price).toBe('95000');
      expect(manualOrder.size).toBe('5000');
    });
  });

  // =========================================================================
  // TEST 3: Cancelación individual de SL
  // =========================================================================
  describe('3. Cancelación individual de SL', () => {
    it('debe cancelar exclusivamente la orden de Stop Loss sin afectar el Take Profit', async () => {
      (broker as any).simOrders.set('sl_indiv_01', {
        orderId: 'sl_indiv_01',
        cliOrdId: 'sl_indiv_01',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '1000'
      });
      (broker as any).simOrders.set('tp_indiv_01', {
        orderId: 'tp_indiv_01',
        cliOrdId: 'tp_indiv_01',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '1000'
      });

      const res = await broker.cancelIndividualOrder('BTC/USDT', 'sl_indiv_01');
      expect(res).toBe(true);

      // SL cancelado, TP sigue existiendo
      expect((broker as any).simOrders.has('sl_indiv_01')).toBe(false);
      expect((broker as any).simOrders.has('tp_indiv_01')).toBe(true);
    });

    it('en modo REAL debe enviar POST /cancelorder con el identificador individual de SL', async () => {
      process.env.KRAKEN_API_KEY = 'test_key';
      process.env.KRAKEN_API_SECRET = Buffer.from('test_secret').toString('base64');
      process.env.KRAKEN_MODO_REAL = 'true';

      const sendSignedSpy = vi.spyOn(broker as any, 'sendSignedRequest').mockResolvedValue({
        result: 'success',
        status: 'cancelled'
      });

      const res = await broker.cancelIndividualOrder('BTC/USDT', 'sl_real_999');
      expect(res).toBe(true);
      expect(sendSignedSpy).toHaveBeenCalledWith('POST', '/cancelorder', { cliOrdId: 'sl_real_999' });
    });
  });

  // =========================================================================
  // TEST 4: Cancelación individual de TP
  // =========================================================================
  describe('4. Cancelación individual de TP', () => {
    it('debe cancelar exclusivamente la orden de Take Profit sin afectar el Stop Loss', async () => {
      (broker as any).simOrders.set('sl_indiv_02', {
        orderId: 'sl_indiv_02',
        cliOrdId: 'sl_indiv_02',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '1000'
      });
      (broker as any).simOrders.set('tp_indiv_02', {
        orderId: 'tp_indiv_02',
        cliOrdId: 'tp_indiv_02',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '1000'
      });

      const res = await broker.cancelIndividualOrder('BTC/USDT', 'tp_indiv_02');
      expect(res).toBe(true);

      // TP cancelado, SL sigue existiendo
      expect((broker as any).simOrders.has('tp_indiv_02')).toBe(false);
      expect((broker as any).simOrders.has('sl_indiv_02')).toBe(true);
    });

    it('en modo REAL debe enviar POST /cancelorder con el identificador individual de TP', async () => {
      process.env.KRAKEN_API_KEY = 'test_key';
      process.env.KRAKEN_API_SECRET = Buffer.from('test_secret').toString('base64');
      process.env.KRAKEN_MODO_REAL = 'true';

      const sendSignedSpy = vi.spyOn(broker as any, 'sendSignedRequest').mockResolvedValue({
        result: 'success',
        status: 'cancelled'
      });

      const res = await broker.cancelIndividualOrder('BTC/USDT', 'tp_real_888');
      expect(res).toBe(true);
      expect(sendSignedSpy).toHaveBeenCalledWith('POST', '/cancelorder', { cliOrdId: 'tp_real_888' });
    });
  });

  // =========================================================================
  // TEST 5: Ejecución de SL con TP pendiente (cancela TP huérfano)
  // =========================================================================
  describe('5. Ejecución de SL con TP pendiente (cancela TP huérfano)', () => {
    it('al ejecutarse el Stop Loss, debe cancelar inmediatamente el Take Profit huérfano', async () => {
      (broker as any).simOrders.set('sl_fill_01', {
        orderId: 'sl_fill_01',
        cliOrdId: 'sl_fill_01',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '1000'
      });
      (broker as any).simOrders.set('tp_orphan_01', {
        orderId: 'tp_orphan_01',
        cliOrdId: 'tp_orphan_01',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '1000'
      });

      protectionManager.registerProtection({
        positionId: 201,
        symbol: 'BTC/USDT',
        exchange: 'kraken',
        side: 'LONG',
        entryPrice: 90000,
        stopLoss: 88000,
        takeProfit: 95000,
        calculationMethod: 'ATR_DYNAMIC',
        timestamp: Date.now(),
        status: 'PROTECTED',
        lastValidated: Date.now(),
        slOrderId: 'sl_fill_01',
        tpOrderId: 'tp_orphan_01'
      });

      // Simular que se dispara el Stop Loss
      const handled = await protectionManager.handleProtectiveExecution('BTC/USDT', 'STOP_LOSS', broker);
      expect(handled).toBe(true);

      // El TP huérfano debe haber sido cancelado y purgado de órdenes
      expect((broker as any).simOrders.has('tp_orphan_01')).toBe(false);

      // La protección en memoria se limpia
      expect(protectionManager.getProtection('BTC/USDT')).toBeNull();
    });
  });

  // =========================================================================
  // TEST 6: Ejecución de TP con SL pendiente (cancela SL huérfano)
  // =========================================================================
  describe('6. Ejecución de TP con SL pendiente (cancela SL huérfano)', () => {
    it('al ejecutarse el Take Profit, debe cancelar inmediatamente el Stop Loss huérfano', async () => {
      (broker as any).simOrders.set('sl_orphan_02', {
        orderId: 'sl_orphan_02',
        cliOrdId: 'sl_orphan_02',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '1000'
      });
      (broker as any).simOrders.set('tp_fill_02', {
        orderId: 'tp_fill_02',
        cliOrdId: 'tp_fill_02',
        symbol: 'PF_XBTUSD',
        status: 'open',
        size: '1000'
      });

      protectionManager.registerProtection({
        positionId: 301,
        symbol: 'BTC/USDT',
        exchange: 'kraken',
        side: 'LONG',
        entryPrice: 90000,
        stopLoss: 88000,
        takeProfit: 95000,
        calculationMethod: 'ATR_DYNAMIC',
        timestamp: Date.now(),
        status: 'PROTECTED',
        lastValidated: Date.now(),
        slOrderId: 'sl_orphan_02',
        tpOrderId: 'tp_fill_02'
      });

      // Simular que se dispara el Take Profit
      const handled = await protectionManager.handleProtectiveExecution('BTC/USDT', 'TAKE_PROFIT', broker);
      expect(handled).toBe(true);

      // El SL huérfano debe haber sido cancelado y purgado
      expect((broker as any).simOrders.has('sl_orphan_02')).toBe(false);

      // La protección en memoria se limpia
      expect(protectionManager.getProtection('BTC/USDT')).toBeNull();
    });
  });

  // =========================================================================
  // TEST 7: Respuesta fallida de Kraken: NO cierra posiciones en DB, marca UNKNOWN y bloquea
  // =========================================================================
  describe('7. Respuesta fallida de Kraken (Fail-Closed y Preservación de DB)', () => {
    it('no debe cerrar posiciones en DB, debe marcar protección UNKNOWN, emitir log crítico y bloquear arranque', async () => {
      // Simular posición OPEN en base de datos
      const dbPositionsMock = [
        {
          id: 777,
          symbol: 'BTC/USDT',
          exchange: 'kraken',
          status: 'OPEN',
          side: 'LONG',
          contracts: '1000',
          entryPrice: '90000'
        }
      ];

      vi.spyOn(db, 'select').mockImplementation(() => ({
        from: () => ({
          where: () => ({
            limit: async () => dbPositionsMock
          }),
          // Soporta retorno directo de array
          then: (resolve: any) => resolve(dbPositionsMock)
        })
      } as any));

      const updatedFields: any[] = [];
      vi.spyOn(db, 'update').mockImplementation(() => ({
        set: (fields: any) => {
          updatedFields.push(fields);
          return {
            where: vi.fn().mockResolvedValue({})
          };
        }
      } as any));

      const insertedLogs: any[] = [];
      vi.spyOn(db, 'insert').mockImplementation(() => ({
        values: (val: any) => {
          insertedLogs.push(val);
          return Promise.resolve(val);
        }
      } as any));

      // Mockear fallo de consulta en Kraken (ej. Error 502 / timeout)
      vi.spyOn(broker, 'getVerifiedPosition').mockResolvedValue({
        verified: false,
        position: null,
        error: 'Kraken Futures 502 Bad Gateway / Network Timeout'
      });

      // Ejecutar reconciliación de arranque
      const reconciliationOk = await ReconciliationEngine.getInstance().reconcileOnStartup(broker, 'BTC/USDT');

      // 1. Debe retornar false para que EngineScheduler pase a FAILED_SAFE (bloqueo preventivo)
      expect(reconciliationOk).toBe(false);

      // 2. NO debe haber actualizado ninguna posición a CLOSED
      const closedUpdates = updatedFields.filter(f => f.status === 'CLOSED');
      expect(closedUpdates.length).toBe(0);

      // 3. Debe haber actualizado el protectionStatus a UNKNOWN
      const unknownUpdates = updatedFields.filter(f => f.protectionStatus === 'UNKNOWN');
      expect(unknownUpdates.length).toBeGreaterThan(0);

      // 4. Debe haber insertado una alerta crítica de auditoría
      const errorLogs = insertedLogs.filter(l => l.level === 'ERROR');
      expect(errorLogs.length).toBeGreaterThan(0);
      expect(errorLogs[0].message).toContain('Fallo al consultar posiciones');

      // 5. Verificar que el RiskManagerAgent bloquea la operativa si la posición está UNKNOWN
      const blackboard = Blackboard.getInstance();
      blackboard.clearAll();
      blackboard.writeMarketData('BTC/USDT', '15m', {
        symbol: 'BTC/USDT',
        price: 90000,
        volume24h: 1000,
        high24h: 91000,
        low24h: 89000,
        timestamp: Date.now()
      });

      blackboard.writeAssessment('BTC/USDT', '15m', {
        agentName: 'Supervisor',
        score: 75,
        confidence: 0.85,
        data: { final_decision: 'BUY' },
        justification: 'Supervised consensus strongly bullish',
        timestamp: Date.now()
      });

      protectionManager.registerProtection({
        positionId: 401,
        symbol: 'BTC/USDT',
        exchange: 'kraken',
        side: 'LONG',
        entryPrice: 90000,
        stopLoss: 88000,
        takeProfit: 95000,
        calculationMethod: 'ATR_DYNAMIC',
        timestamp: Date.now(),
        status: 'UNKNOWN', // Posición en estado desconocido
        lastValidated: Date.now()
      });

      const riskAgent = new RiskManagerAgent();
      await riskAgent.analyze('BTC/USDT', '15m');

      const snapshot = blackboard.getSnapshot('BTC/USDT', '15m');
      const riskData = snapshot.assessments['RiskManager']?.value?.data;

      // Operativa DEBE estar bloqueada preventivamente
      expect(riskData).toBeDefined();
      expect(riskData?.safe_to_operate).toBe(false);
      expect(riskData?.rejection_reason?.toLowerCase()).toContain('desprotegida');
      expect(riskData?.rejection_reason).toContain('UNKNOWN');
    });
  });

  // =========================================================================
  // TEST 8: Comisión de entrada y salida con nominal real
  // =========================================================================
  describe('8. Comisión de entrada y salida con nominal real (Kraken PF_XBTUSD)', () => {
    it('debe calcular comisiones sobre el valor nominal (1 contrato = 1 USD) y no inflar por el precio de BTC', async () => {
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(90000);

      const insertedTrades: any[] = [];
      const updatedPositions: any[] = [];

      vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
        const tx = {
          insert: (table: any) => ({
            values: (val: any) => {
              if (table === trades) insertedTrades.push(val);
              if (table === positions) return { returning: async () => [{ id: 901, ...val }] };
              return val;
            }
          }),
          update: (table: any) => ({
            set: (val: any) => ({
              where: vi.fn().mockImplementation(() => {
                if (table === positions) updatedPositions.push(val);
                return Promise.resolve();
              })
            })
          })
        };
        return cb(tx);
      });

      // 1. Abrir posición con 2,000 contratos (Nocional = $2,000 USD)
      await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'BUY',
        tipo: 'MARKET',
        tamano: 2000,
        leverage: 10,
        stopLoss: 88000,
        takeProfit: 95000,
        clientOid: 'test_fee_001',
        timestamp: Date.now()
      });

      // 2. Simular subida de precio a $92,000 y cerrar totalmente la posición
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(92000);

      let closedTradeRecord: any = null;
      vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
        const tx = {
          insert: (table: any) => ({
            values: (val: any) => {
              if (table === trades) closedTradeRecord = val;
              return val;
            }
          }),
          update: (table: any) => ({
            set: (val: any) => ({
              where: vi.fn().mockImplementation(() => {
                if (table === trades) closedTradeRecord = val;
                return Promise.resolve();
              })
            })
          })
        };
        return cb(tx);
      });

      const closeRes = await broker.closePosition('BTC/USDT');
      expect(closeRes.exitoso).toBe(true);

      // Verificación de comisiones:
      // Nominal = 2000 USD (verificado en la posición original e inserción inicial)
      // Taker Fee Apertura: 2000 * 0.0005 = 1.00 USD.
      // Taker Fee Cierre: 2000 * 0.0005 = 1.00 USD.
      // Total Comisión = 2.00 USD.
      expect(insertedTrades[0].nominal).toBe('2000');
      expect(closedTradeRecord).not.toBeNull();
      expect(closedTradeRecord.fee).toBe('2.0000');

      // Verificación de PnL:
      // Coin Qty = (2000 / 92000).toFixed(4) = 0.0217 BTC (o 0.0222 BTC según precio de salida)
      // Con precio de salida $92,000:
      // Gross PnL = (92000 - 90000) * 0.0217 = 43.4000 USD
      // Net PnL = Gross PnL - Fee = 43.4000 - 2.0000 = 41.4000 USD
      expect(parseFloat(closedTradeRecord.fee)).toBe(2.0000);
      expect(parseFloat(closedTradeRecord.grossPnl)).toBeGreaterThan(40);
      expect(parseFloat(closedTradeRecord.netPnl)).toBe(parseFloat((parseFloat(closedTradeRecord.grossPnl) - 2.0).toFixed(4)));
    });
  });

  // =========================================================================
  // TEST 9: Funding desconocido registrado como null
  // =========================================================================
  describe('9. Funding desconocido registrado como null', () => {
    it('debe registrar funding como null y no como 0 cuando no se dispone de una fuente verificada', async () => {
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(90000);

      vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
        const tx = {
          insert: () => ({ values: (val: any) => ({ returning: async () => [{ id: 902, ...val }] }) }),
          update: () => ({ set: () => ({ where: vi.fn().mockResolvedValue({}) }) })
        };
        return cb(tx);
      });

      // Abrir posición
      await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'BUY',
        tipo: 'MARKET',
        tamano: 1000,
        leverage: 10,
        stopLoss: 88000,
        takeProfit: 95000,
        clientOid: 'test_funding_null',
        timestamp: Date.now()
      });

      // Cerrar posición sin tasa de funding
      let insertedTrade: any = null;
      vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
        const tx = {
          insert: (table: any) => ({
            values: (val: any) => {
              if (table === trades) insertedTrade = val;
              return val;
            }
          }),
          update: (table: any) => ({
            set: (val: any) => ({
              where: vi.fn().mockImplementation(() => {
                if (table === trades) insertedTrade = val;
                return Promise.resolve();
              })
            })
          })
        };
        return cb(tx);
      });

      await broker.closePosition('BTC/USDT');

      expect(insertedTrade).not.toBeNull();
      // Verificación estricta: funding DEBE ser null, jamás '0.0000' ni 0
      expect(insertedTrade.funding).toBeNull();
    });
  });

  // =========================================================================
  // TEST 10: Cierre parcial con contratos, comisiones y PnL proporcionales
  // =========================================================================
  describe('10. Cierre parcial con contratos, comisiones y PnL proporcionales', () => {
    it('debe reducir contratos, calcular PnL y comisiones proporcionales y reajustar tamaño de órdenes protectoras', async () => {
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(90000);

      vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
        const tx = {
          insert: () => ({ values: (val: any) => ({ returning: async () => [{ id: 903, ...val }] }) }),
          update: () => ({ set: () => ({ where: vi.fn().mockResolvedValue({}) }) })
        };
        return cb(tx);
      });

      // 1. Abrir posición de 2,000 contratos con SL y TP
      await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'BUY',
        tipo: 'MARKET',
        tamano: 2000,
        leverage: 10,
        stopLoss: 88000,
        takeProfit: 95000,
        clientOid: 'test_partial_001',
        timestamp: Date.now()
      });

      const openPos = (broker as any).simPositions.get('PF_XBTUSD');
      expect(openPos.size).toBe(2000);
      expect((broker as any).simOrders.get(openPos.slOrderId).size).toBe('2000');
      expect((broker as any).simOrders.get(openPos.tpOrderId).size).toBe('2000');

      // 2. Ejecutar cierre parcial del 50% (1,000 contratos) a $92,000
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(92000);

      let partialTrade: any = null;
      let updatedPosData: any = null;

      vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
        const tx = {
          insert: (table: any) => ({
            values: (val: any) => {
              if (table === trades) partialTrade = val;
              return val;
            }
          }),
          update: (table: any) => ({
            set: (val: any) => ({
              where: vi.fn().mockImplementation(() => {
                if (table === positions) updatedPosData = val;
                return Promise.resolve();
              })
            })
          })
        };
        return cb(tx);
      });

      const partialRes = await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'SELL',
        tipo: 'MARKET',
        tamano: 1000, // Cierre de 1,000 contratos
        timestamp: Date.now()
      });

      expect(partialRes.exitoso).toBe(true);

      // 3. Comprobar posición remanente en memoria
      const remPos = (broker as any).simPositions.get('PF_XBTUSD');
      expect(remPos).toBeDefined();
      expect(remPos.size).toBe(1000); // 2000 - 1000 = 1000 contratos restantes

      // 4. Comprobar reajuste de tamaño de órdenes protectoras simuladas
      expect((broker as any).simOrders.get(remPos.slOrderId).size).toBe('1000');
      expect((broker as any).simOrders.get(remPos.tpOrderId).size).toBe('1000');

      // 5. Comprobar actualización en DB de la posición
      expect(updatedPosData).not.toBeNull();
      expect(updatedPosData.contracts).toBe('1000');
      expect(updatedPosData.nominal).toBe('1000');

      // 6. Comprobar registro del trade cerrado parcialmente
      expect(partialTrade).not.toBeNull();
      expect(partialTrade.closeReason).toBe('PARTIAL_CLOSE');
      expect(partialTrade.contracts).toBe('1000');
      expect(partialTrade.nominal).toBe('1000');

      // Comisión proporcional sobre los 1,000 contratos cerrados:
      // Taker Apertura: 1000 * 0.0005 = 0.50 USD.
      // Taker Cierre: 1000 * 0.0005 = 0.50 USD.
      // Total Comisión = 1.00 USD.
      expect(partialTrade.fee).toBe('1.0000');

      // PnL proporcional sobre 1,000 contratos:
      // Coin Qty = (1000 / 92000).toFixed(4) = 0.0109 BTC.
      // Gross PnL = (92000 - 90000) * 0.0109 = 21.8000 USD.
      // Net PnL = 21.8000 - 1.0000 = 20.8000 USD.
      expect(partialTrade.grossPnl).toBe('21.8000');
      expect(partialTrade.netPnl).toBe('20.8000');
    });
  });
});

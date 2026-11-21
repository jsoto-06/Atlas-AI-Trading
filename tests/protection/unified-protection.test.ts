import { describe, it, expect, vi, beforeEach } from 'vitest';
import { KrakenFuturesBroker } from '../../src/execution/brokers/kraken-broker.ts';
import { BitgetBroker } from '../../src/execution/brokers/bitget-broker.ts';
import { PositionProtectionManager } from '../../src/execution/protection/position-protection-manager.ts';
import { RiskManagerAgent } from '../../src/agents/risk/risk-manager-agent.ts';
import { Blackboard } from '../../src/core/blackboard.ts';
import { db } from '../../src/db/index.ts';
import { positions, trades, orders, auditLogs } from '../../src/db/schema.ts';

describe('REPARACIÓN 3 — Sistema Unificado de Stop Loss y Take Profit', () => {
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

  describe('1. Apertura de Posición LONG con Stop Loss y Take Profit Unificados', () => {
    it('debe registrar protección oficial con estado PROTECTED y órdenes protectoras vinculadas', async () => {
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(90000);

      const insertedPositions: any[] = [];
      const insertedTrades: any[] = [];

      vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
        const tx = {
          insert: (table: any) => ({
            values: (val: any) => {
              if (table === positions) {
                const row = { id: 501, ...val };
                insertedPositions.push(row);
                return { returning: async () => [row] };
              }
              if (table === trades) {
                const row = { id: 601, ...val };
                insertedTrades.push(row);
                return row;
              }
              return val;
            }
          }),
          update: vi.fn()
        };
        return cb(tx);
      });

      const res = await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'BUY',
        tipo: 'MARKET',
        tamano: 1000,
        leverage: 10,
        stopLoss: 87000,
        takeProfit: 96750,
        clientOid: 'test_prot_long_001',
        timestamp: Date.now()
      });

      expect(res.exitoso).toBe(true);

      // Verificar que el PositionProtectionManager tenga la protección registrada
      const protection = protectionManager.getProtection('BTC/USDT');
      expect(protection).not.toBeNull();
      expect(protection?.side).toBe('LONG');
      expect(protection?.entryPrice).toBe(90000);
      expect(protection?.stopLoss).toBe(87000);
      expect(protection?.takeProfit).toBe(96750);
      expect(protection?.status).toBe('PROTECTED');
      expect(protection?.calculationMethod).toBe('ATR_DYNAMIC');
      expect(protection?.slOrderId).toBeDefined();
      expect(protection?.tpOrderId).toBeDefined();

      // Verificar que la posición devuelta por getPosition reporte el estado y niveles
      const pos = await broker.getPosition('BTC/USDT');
      expect(pos).not.toBeNull();
      expect(pos?.stopLoss).toBe(87000);
      expect(pos?.takeProfit).toBe(96750);
      expect(pos?.protectionStatus).toBe('PROTECTED');
    });
  });

  describe('2. Apertura de Posición SHORT con Stop Loss y Take Profit Unificados', () => {
    it('debe registrar protección SHORT con SL superior y TP inferior al precio de entrada', async () => {
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(90000);

      vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
        const tx = {
          insert: (table: any) => ({
            values: (val: any) => {
              if (table === positions) {
                const row = { id: 502, ...val };
                return { returning: async () => [row] };
              }
              return { id: 602, ...val };
            }
          }),
          update: vi.fn()
        };
        return cb(tx);
      });

      const res = await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'SELL',
        tipo: 'MARKET',
        tamano: 1000,
        leverage: 10,
        stopLoss: 93000, // SL por encima en SHORT
        takeProfit: 83250, // TP por debajo en SHORT
        clientOid: 'test_prot_short_001',
        timestamp: Date.now()
      });

      expect(res.exitoso).toBe(true);

      const protection = protectionManager.getProtection('BTC/USDT');
      expect(protection).not.toBeNull();
      expect(protection?.side).toBe('SHORT');
      expect(protection?.entryPrice).toBe(90000);
      expect(protection?.stopLoss).toBe(93000);
      expect(protection?.takeProfit).toBe(83250);
      expect(protection?.status).toBe('PROTECTED');

      const pos = await broker.getPosition('BTC/USDT');
      expect(pos?.holdSide).toBe('short');
      expect(pos?.protectionStatus).toBe('PROTECTED');
    });
  });

  describe('3. Activación de Stop Loss por Movimiento de Precio', () => {
    it('debe detectar el cruce de SL y marcar razón STOP_LOSS', async () => {
      await protectionManager.registerProtection({
        positionId: 101,
        exchange: 'kraken',
        symbol: 'BTC/USDT',
        side: 'LONG',
        entryPrice: 90000,
        stopLoss: 87000,
        takeProfit: 96750,
        calculationMethod: 'ATR_DYNAMIC',
        timestamp: Date.now(),
        status: 'PROTECTED',
        lastValidated: Date.now()
      });

      // Precio en 89000: No dispara
      const check1 = protectionManager.checkTrigger('BTC/USDT', 89000);
      expect(check1.triggered).toBe(false);

      // Precio cae a 86900: Cruza SL (<= 87000)
      const check2 = protectionManager.checkTrigger('BTC/USDT', 86900);
      expect(check2.triggered).toBe(true);
      expect(check2.reason).toBe('STOP_LOSS');
      expect(check2.targetPrice).toBe(87000);
      expect(check2.executedPrice).toBe(86900);
    });

    it('en SHORT debe disparar STOP_LOSS cuando el precio sube por encima del SL', async () => {
      await protectionManager.registerProtection({
        positionId: 102,
        exchange: 'kraken',
        symbol: 'BTC/USDT',
        side: 'SHORT',
        entryPrice: 90000,
        stopLoss: 93000,
        takeProfit: 83250,
        calculationMethod: 'ATR_DYNAMIC',
        timestamp: Date.now(),
        status: 'PROTECTED',
        lastValidated: Date.now()
      });

      // Precio sube a 93100: Cruza SL (>= 93000)
      const check = protectionManager.checkTrigger('BTC/USDT', 93100);
      expect(check.triggered).toBe(true);
      expect(check.reason).toBe('STOP_LOSS');
      expect(check.targetPrice).toBe(93000);
    });
  });

  describe('4. Activación de Take Profit por Movimiento de Precio', () => {
    it('debe detectar el cruce de TP y marcar razón TAKE_PROFIT', async () => {
      await protectionManager.registerProtection({
        positionId: 103,
        exchange: 'kraken',
        symbol: 'BTC/USDT',
        side: 'LONG',
        entryPrice: 90000,
        stopLoss: 87000,
        takeProfit: 96750,
        calculationMethod: 'ATR_DYNAMIC',
        timestamp: Date.now(),
        status: 'PROTECTED',
        lastValidated: Date.now()
      });

      // Precio sube a 97000: Cruza TP (>= 96750)
      const check = protectionManager.checkTrigger('BTC/USDT', 97000);
      expect(check.triggered).toBe(true);
      expect(check.reason).toBe('TAKE_PROFIT');
      expect(check.targetPrice).toBe(96750);
      expect(check.executedPrice).toBe(97000);
    });

    it('en SHORT debe disparar TAKE_PROFIT cuando el precio cae por debajo del TP', async () => {
      await protectionManager.registerProtection({
        positionId: 104,
        exchange: 'kraken',
        symbol: 'BTC/USDT',
        side: 'SHORT',
        entryPrice: 90000,
        stopLoss: 93000,
        takeProfit: 83250,
        calculationMethod: 'ATR_DYNAMIC',
        timestamp: Date.now(),
        status: 'PROTECTED',
        lastValidated: Date.now()
      });

      // Precio cae a 83000: Cruza TP (<= 83250)
      const check = protectionManager.checkTrigger('BTC/USDT', 83000);
      expect(check.triggered).toBe(true);
      expect(check.reason).toBe('TAKE_PROFIT');
      expect(check.targetPrice).toBe(83250);
    });
  });

  describe('5. Reinicio del Proceso y Recuperación (Hydration) desde PostgreSQL', () => {
    it('debe reconstruir las protecciones en memoria a partir de posiciones OPEN en DB', async () => {
      // Simular fila en tabla positions
      vi.spyOn(db, 'select').mockReturnValue({
        from: () => ({
          where: async () => [
            {
              id: 777,
              userId: 1,
              symbol: 'BTC/USDT',
              exchange: 'kraken',
              side: 'LONG',
              status: 'OPEN',
              contracts: '1000',
              entryPrice: '90000',
              stopLoss: '87000',
              takeProfit: '96750',
              protectionStatus: 'PROTECTED',
              protectionMethod: 'ATR_DYNAMIC',
              slOrderId: 'sl_sim_777',
              tpOrderId: 'tp_sim_777',
              lastProtectionValidation: new Date(),
              openedAt: new Date(Date.now() - 3600000)
            }
          ]
        })
      } as any);

      const count = await protectionManager.hydrateFromDb();
      expect(count).toBe(1);

      const restored = protectionManager.getProtection('BTC/USDT');
      expect(restored).not.toBeNull();
      expect(restored?.positionId).toBe(777);
      expect(restored?.stopLoss).toBe(87000);
      expect(restored?.takeProfit).toBe(96750);
      expect(restored?.status).toBe('PROTECTED');
      expect(restored?.slOrderId).toBe('sl_sim_777');
    });
  });

  describe('6. Desconexión o Fallo de API al Consultar Protecciones', () => {
    it('debe clasificar el estado como UNKNOWN y generar log de auditoría crítico', async () => {
      const mockAuditInsert = vi.fn().mockResolvedValue({});
      vi.spyOn(db, 'insert').mockReturnValue({
        values: mockAuditInsert
      } as any);

      await protectionManager.registerProtection({
        positionId: 105,
        exchange: 'kraken',
        symbol: 'BTC/USDT',
        side: 'LONG',
        entryPrice: 90000,
        stopLoss: 87000,
        takeProfit: 96750,
        calculationMethod: 'ATR_DYNAMIC',
        timestamp: Date.now(),
        status: 'PROTECTED',
        lastValidated: Date.now(),
        slOrderId: 'sl_real_001',
        tpOrderId: 'tp_real_001'
      });

      // Simular broker real donde la consulta falla por timeout de red
      const mockBroker = {
        exchangeId: 'kraken',
        isReal: () => true,
        getOrderByClientOid: vi.fn().mockRejectedValue(new Error('ETIMEDOUT: Connection to Kraken API lost'))
      };

      const validated = await protectionManager.validatePositionProtection('BTC/USDT', mockBroker);
      expect(validated).not.toBeNull();
      expect(validated?.status).toBe('UNKNOWN');
      expect(validated?.validationErrors?.[0]).toContain('Fallo de red/API');

      // Alerta institucional emitida en auditLogs
      expect(mockAuditInsert).toHaveBeenCalled();
    });
  });

  describe('7. Rechazo de Orden Protectora por el Exchange', () => {
    it('debe clasificar el estado como PARTIALLY_PROTECTED si solo una orden fue aceptada', async () => {
      process.env.KRAKEN_MODO_REAL = 'true';
      process.env.KRAKEN_API_KEY = 'test_key';
      process.env.KRAKEN_API_SECRET = Buffer.from('test_secret').toString('base64');

      // Simular sendSignedRequest: Stop Loss aceptado, Take Profit rechazado
      vi.spyOn(broker as any, 'sendSignedRequest').mockImplementation(async (_method: string, endpoint: string, payload: any) => {
        if (endpoint === '/sendorder') {
          if (payload.orderType === 'stp') {
            return { sendStatus: { status: 'placed', order_id: 'sl_kraken_999' } };
          }
          if (payload.orderType === 'take_profit') {
            return { sendStatus: { status: 'rejected', error: 'Margin requirement exceeded' } };
          }
        }
        return {};
      });

      const protResult = await broker.setupProtectiveOrders({
        symbol: 'BTC/USDT',
        side: 'BUY',
        contracts: 10,
        stopLoss: 87000,
        takeProfit: 96750,
        clientOid: 'test_partial_rejection'
      });

      expect(protResult.status).toBe('PARTIALLY_PROTECTED');
      expect(protResult.slOrderId).toBe('sl_kraken_999');
      expect(protResult.tpOrderId).toBeUndefined();
      expect(protResult.error).toBeDefined();
    });
  });

  describe('8. Idempotencia y Prevención de Órdenes Duplicadas', () => {
    it('no debe duplicar registros ni órdenes protectoras ante reenvío de la misma orden', async () => {
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(90000);

      vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
        const tx = {
          insert: (table: any) => ({
            values: (val: any) => {
              if (table === positions) return { returning: async () => [{ id: 508, ...val }] };
              return { id: 608, ...val };
            }
          }),
          update: vi.fn()
        };
        return cb(tx);
      });

      const clientOid = 'idempotent_test_001';

      // Primer envío
      const res1 = await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'BUY',
        tipo: 'MARKET',
        tamano: 1000,
        leverage: 10,
        stopLoss: 87000,
        takeProfit: 96750,
        clientOid,
        timestamp: Date.now()
      });
      expect(res1.exitoso).toBe(true);

      const protectionCount1 = protectionManager.getAllProtections().length;
      expect(protectionCount1).toBe(1);

      // Segundo envío con el mismo clientOid
      const res2 = await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'BUY',
        tipo: 'MARKET',
        tamano: 1000,
        leverage: 10,
        stopLoss: 87000,
        takeProfit: 96750,
        clientOid,
        timestamp: Date.now()
      });
      expect(res2.exitoso).toBe(true);
      expect(res2.mensajeRespuesta).toContain('IDEMPOTENCIA');

      const protectionCount2 = protectionManager.getAllProtections().length;
      expect(protectionCount2).toBe(1); // No se agregaron duplicados
    });
  });

  describe('9. Cierre Parcial y Actualización de Posición', () => {
    it('debe reducir contratos y mantener la posición en estado activo con PnL acumulado', async () => {
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(90000);

      vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
        const tx = {
          insert: (table: any) => ({
            values: (val: any) => {
              if (table === positions) return { returning: async () => [{ id: 509, ...val }] };
              return { id: 609, ...val };
            }
          }),
          update: vi.fn().mockReturnValue({ where: vi.fn() })
        };
        return cb(tx);
      });

      // 1. Abrir posición de 1000 contratos
      await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'BUY',
        tipo: 'MARKET',
        tamano: 1000,
        leverage: 10,
        stopLoss: 87000,
        takeProfit: 96750,
        clientOid: 'open_for_partial_001',
        timestamp: Date.now()
      });

      const posBefore = await broker.getPosition('BTC/USDT');
      expect(posBefore?.size).toBe(1000);

      // 2. Cerrar parcialmente 400 contratos a precio 92000
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(92000);

      const partialRes = await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'SELL',
        tipo: 'MARKET',
        tamano: 400,
        leverage: 10,
        clientOid: 'partial_close_001',
        timestamp: Date.now()
      });

      expect(partialRes.exitoso).toBe(true);

      const posAfter = await broker.getPosition('BTC/USDT');
      expect(posAfter?.size).toBe(600); // 1000 - 400 = 600 restantes
      expect(posAfter?.protectionStatus).toBe('PROTECTED');
    });
  });

  describe('10. Cancelación de Órdenes Protectoras Huérfanas tras Cierre Total', () => {
    it('debe eliminar órdenes protectoras y desregistrar la protección al cerrar a mercado', async () => {
      vi.spyOn(broker, 'getMarketPrice').mockResolvedValue(90000);

      vi.spyOn(db, 'transaction').mockImplementation(async (cb: any) => {
        const tx = {
          insert: (table: any) => ({
            values: (val: any) => {
              if (table === positions) return { returning: async () => [{ id: 510, ...val }] };
              return { id: 610, ...val };
            }
          }),
          update: vi.fn().mockReturnValue({ where: vi.fn() })
        };
        return cb(tx);
      });

      // Abrir posición
      await broker.executeOrder({
        simbolo: 'BTC/USDT',
        temporalidad: '15m',
        lado: 'BUY',
        tipo: 'MARKET',
        tamano: 500,
        leverage: 10,
        stopLoss: 87000,
        takeProfit: 96750,
        clientOid: 'open_for_close_001',
        timestamp: Date.now()
      });

      expect(protectionManager.getProtection('BTC/USDT')).not.toBeNull();

      // Cerrar posición completamente
      const closeRes = await broker.closePosition('BTC/USDT');
      expect(closeRes.exitoso).toBe(true);

      // Verificar que no quede posición ni órdenes protectoras huérfanas
      const pos = await broker.getPosition('BTC/USDT');
      expect(pos).toBeNull();

      const protection = protectionManager.getProtection('BTC/USDT');
      expect(protection).toBeNull();
    });
  });

  describe('11. Fail-Safe: Bloqueo Preventivo del RiskManager ante Posición Desprotegida', () => {
    it('debe rechazar nuevas operaciones si una posición abierta está UNPROTECTED', async () => {
      const riskManager = new RiskManagerAgent();
      const blackboard = Blackboard.getInstance();

      // Registrar una posición activa desprotegida (UNPROTECTED)
      await protectionManager.registerProtection({
        positionId: 999,
        exchange: 'kraken',
        symbol: 'BTC/USDT',
        side: 'LONG',
        entryPrice: 90000,
        stopLoss: 0,
        takeProfit: 0,
        calculationMethod: 'ATR_DYNAMIC',
        timestamp: Date.now(),
        status: 'UNPROTECTED',
        lastValidated: Date.now()
      });

      // Escribir datos de mercado y señal de compra del Supervisor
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
        justification: 'Consensus BUY decision from Supervisor',
        timestamp: Date.now()
      });

      // Ejecutar análisis de riesgo
      await riskManager.analyze('BTC/USDT', '15m');

      const snapshot = blackboard.getSnapshot('BTC/USDT', '15m');
      const riskAssessment = snapshot.assessments['RiskManager'];
      const riskData = riskAssessment?.value?.data;

      expect(riskData).toBeDefined();
      expect(riskData?.safe_to_operate).toBe(false);
      expect(riskData?.rejection_reason).toContain('UNPROTECTED');
    });
  });
});

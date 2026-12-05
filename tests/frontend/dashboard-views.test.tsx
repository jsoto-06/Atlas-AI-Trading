import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { AtlasData } from '../../src/frontend/hooks/useAtlasData.ts';
import { positionStats, tradingBlockers } from '../../src/frontend/status.ts';
import { OverviewView } from '../../src/frontend/views/OverviewView.tsx';
import { OperationsView } from '../../src/frontend/views/OperationsView.tsx';
import { AgentsView } from '../../src/frontend/views/AgentsView.tsx';
import { SettingsView } from '../../src/frontend/views/SettingsView.tsx';
import { BacktestView } from '../../src/frontend/views/BacktestView.tsx';
import { LogsView } from '../../src/frontend/views/LogsView.tsx';

const now = Date.now();

function trade(id: number, positionId: number, net: number, reason: string) {
  return {
    id, positionId, symbol: 'BTC/USDT', side: 'SHORT' as const,
    entryPrice: '53451', exitPrice: '53402', quantity: '0.0001', nominal: '5.34',
    grossPnl: String(net + 0.004), fee: '0.004', netPnl: String(net), pnl: String(net),
    status: 'CLOSED', closeReason: reason,
    entryTime: new Date(now - 3_600_000 * (30 - id)).toISOString(),
    exitTime: new Date(now - 3_600_000 * (29 - id)).toISOString(),
  };
}

function fixture(overrides: Partial<AtlasData> = {}): AtlasData {
  return {
    health: { status: 'HEALTHY', database: 'CONNECTED', activeExchange: 'kraken', activeMode: 'real', uptime: 100, timestamp: now },
    engine: {
      running: false, state: 'STOPPED', modo: 'REAL', exchange: 'kraken', symbol: 'BTC/USDT', timeframe: '15m',
      intervalMs: 60000, lastCycleAt: null, lastCycleError: null, totalCycles: 0, totalDispatches: 0,
      activeCohortId: 'LIVE_KRAKEN_20USD',
      cooldown: { active: false, remainingSeconds: 0, lastCloseReason: 'STOP_LOSS', lastClosedAt: now - 60_000 },
    },
    balances: { exchange: 'kraken', demo: 0, real: 19.9479, activeMode: 'real', balanceError: null, position: null },
    cohorts: [{
      cohortId: 'LIVE_KRAKEN_20USD', name: 'Live Kraken $20', status: 'PAUSED', riskMode: 'KELLY_REVIEW_REQUIRED',
      initialCapitalUsd: 20.2472, currentEquityUsd: 20.0472, athEquityUsd: 20.2629, realizedPnlUsd: -0.2,
      dailyRealizedPnlUsd: 0, closedTradesCount: 20, winningTradesCount: 6, losingTradesCount: 14, consecutiveLosses: 0,
      maxDailyLossPct: 0.05, maxDrawdownPct: 0.15, kellyMinTrades: 20,
      pauseReason: 'KELLY_EVALUATION_READY_20_TRADES', pausedAt: new Date(now).toISOString(),
    }],
    activeCohortId: 'LIVE_KRAKEN_20USD',
    slot: {
      price: 51782, priceTimestamp: now,
      assessments: {
        Supervisor: { agentName: 'Supervisor', timestamp: now, score: -6, confidence: 0.89, justification: 'Consenso neutral', data: { final_decision: 'HOLD', weight_distribution: { TechnicalAnalyst: 0.4, OrderFlow: 0.35, Sentiment: 0.25 } } },
        RiskManager: { agentName: 'RiskManager', timestamp: now, score: 0, confidence: 1, data: { safe_to_operate: false, rejection_reason: 'El Agente Supervisor no ha emitido una señal de entrada (HOLD).' } },
        TechnicalAnalyst: { agentName: 'TechnicalAnalyst', timestamp: now, score: -15, confidence: 0.85, data: { rsi: 41 } },
        OrderFlow: { agentName: 'OrderFlow', timestamp: now, score: -10, confidence: 0.95, data: {} },
        Liquidation: { agentName: 'Liquidation', timestamp: now, score: 0, confidence: 0, data: {} },
      },
    },
    trades: [trade(1, 63, -0.006, 'NORMAL_CLOSE'), trade(2, 65, 0.1226, 'TAKE_PROFIT'), trade(3, 66, -0.0414, 'STOP_LOSS'), trade(4, 67, -0.0331, 'TIME_STOP_90M')],
    orders: [{ id: 1, clientOid: 'atlas_x', symbol: 'BTC/USDT', side: 'SELL', orderType: 'LIMIT', size: '7.3', status: 'REJECTED', fillPrice: null, fee: null, errorDetails: 'POST_ONLY_UNFILLED_TIMEOUT', createdAt: new Date(now).toISOString() }],
    unauthorized: false,
    error: null,
    lastUpdated: now,
    loading: false,
    ...overrides,
  };
}

const noop = () => {};

describe('Panel: estado operativo derivado de datos reales', () => {
  it('explica por qué no opera: motor parado y cohorte en pausa con su motivo', () => {
    const items = tradingBlockers(fixture());
    expect(items.map((i) => i.title)).toEqual(['Motor parado', 'Cohorte en pausa']);
    expect(items[1].detail).toMatch(/20 trades/);
  });

  it('marca como crítica una posición sin protección confirmada', () => {
    const data = fixture({
      balances: {
        exchange: 'kraken', demo: 0, real: 19.9, activeMode: 'real', balanceError: null,
        position: { symbol: 'BTC/USDT', side: 'SHORT', quantity: 0.0001, entryPrice: 53451, unrealizedPnl: 0.16, leverage: 10, stopLoss: 53386.86, takeProfit: 50798, protectionStatus: 'UNPROTECTED' },
      },
    });
    const first = tradingBlockers(data)[0];
    expect(first.severity).toBe('critical');
    expect(first.title).toMatch(/sin protección/);
  });

  it('las estadísticas cuentan posiciones, no filas de salida', () => {
    const s = positionStats([trade(1, 70, 0.5, 'PARTIAL_CLOSE'), trade(2, 70, -0.1, 'STOP_LOSS'), trade(3, 71, -0.2, 'STOP_LOSS')]);
    expect(s.positions).toBe(2);
    expect(s.wins).toBe(1);
    expect(s.netPnl).toBeCloseTo(0.2, 6);
  });
});

describe('Panel: las vistas renderizan sin errores y sin datos inventados', () => {
  it('Resumen', () => {
    const html = renderToString(
      <OverviewView data={fixture()} token="t" isReal exchangeName="Kraken Futures" onChanged={noop} onNavigate={noop} />
    );
    expect(html).toContain('Cohorte en pausa');
    expect(html).toContain('Motor parado');
    expect(html).toContain('Arrancar motor');
    expect(html).toContain('Time-stop (sin avance)');
    expect(html).not.toMatch(/ORDEN ENVIADA|Quarter-Kelly \(2\.0%\)|Filtro OK/);
  });

  it('Resumen con posición abierta muestra protección y cierre a mercado', () => {
    const data = fixture({
      engine: { ...fixture().engine!, running: true, state: 'TRADING', lastCycleAt: now },
      balances: {
        exchange: 'kraken', demo: 0, real: 19.9, activeMode: 'real', balanceError: null,
        position: { symbol: 'BTC/USDT', side: 'SHORT', quantity: 0.0001, entryPrice: 53451, unrealizedPnl: 0.16, leverage: 10, stopLoss: 53386.86, takeProfit: 50798, protectionStatus: 'PROTECTED', notionalUsd: 5.35 },
      },
    });
    const html = renderToString(<OverviewView data={data} token="t" isReal exchangeName="Kraken Futures" onChanged={noop} onNavigate={noop} />);
    expect(html).toContain('SL y TP activos en el exchange');
    expect(html).toContain('Cerrar a mercado');
    expect(html).toContain('Detener motor');
  });

  it('Operaciones, Agentes, Backtest, Registro y Ajustes', () => {
    const ops = renderToString(<OperationsView data={fixture()} token="t" isReal exchangeName="Kraken Futures" onChanged={noop} />);
    expect(ops).toContain('Profit factor');
    expect(ops).toContain('Take profit');

    const agents = renderToString(<AgentsView data={fixture()} />);
    expect(agents).toContain('Gestor de riesgo');
    expect(agents).toContain('n/d'); // agente con confianza 0 no se presenta como señal
    expect(agents).toContain('40%'); // peso real del supervisor

    expect(renderToString(<BacktestView token="t" defaultSymbol="BTC/USDT" defaultTimeframe="15m" />)).toContain('Ejecutar backtest');
    expect(renderToString(<LogsView token="t" />)).toContain('Registro del servidor');
    expect(renderToString(<SettingsView token="" onTokenChange={noop} unauthorized={false} onSaved={noop} />)).toContain('Guardar token');
  });

  it('sin datos de agentes muestra un estado vacío en lugar de valores simulados', () => {
    const html = renderToString(<AgentsView data={fixture({ slot: null })} />);
    expect(html).toContain('Sin datos de los agentes');
  });
});

describe('Panel sin token: no inventa estado del motor', () => {
  // Así queda el estado cuando todos los endpoints protegidos responden 401.
  const noToken = () =>
    fixture({ engine: null, balances: null, cohorts: [], activeCohortId: null, slot: null, trades: [], orders: [], unauthorized: true });

  it('el estado operativo dice que falta el token, no "Motor parado"', () => {
    const items = tradingBlockers(noToken());
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Sin datos: falta el token de acceso');
    expect(items.map((i) => i.title)).not.toContain('Motor parado');
  });

  it('con el servidor caído (sin 401) indica que no hay datos del motor', () => {
    const items = tradingBlockers(fixture({ engine: null, balances: null, unauthorized: false, error: 'Servidor no disponible (Error de red)' }));
    expect(items[0].title).toBe('Sin datos del motor');
    expect(items[0].detail).toMatch(/Servidor no disponible/);
  });

  it('Resumen y Operaciones muestran "Sin datos", no "Motor parado", "No" ni "Sin posición"', () => {
    const overview = renderToString(
      <OverviewView data={noToken()} token="" isReal exchangeName="Kraken Futures" onChanged={noop} onNavigate={noop} />
    );
    expect(overview).toContain('Sin datos (falta token)');
    expect(overview).toContain('Sin datos: falta el token de acceso');
    expect(overview).not.toContain('Motor parado');
    expect(overview).not.toContain('Sin posición');
    expect(overview).not.toContain('Sin bloqueos');

    const ops = renderToString(<OperationsView data={noToken()} token="" isReal exchangeName="Kraken Futures" onChanged={noop} />);
    expect(ops).toContain('Sin datos: falta el token de acceso.');
    expect(ops).not.toContain('Sin posición abierta');
  });

  it('con datos reales sigue mostrando "Sin posición" y los bloqueos reales', () => {
    const overview = renderToString(
      <OverviewView data={fixture()} token="t" isReal exchangeName="Kraken Futures" onChanged={noop} onNavigate={noop} />
    );
    expect(overview).toContain('Sin posición');
    expect(overview).toContain('Motor parado');
  });
});

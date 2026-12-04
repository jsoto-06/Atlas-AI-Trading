import React, { useMemo, useState } from 'react';
import { apiRequest } from '../api.ts';
import { CLOSE_REASON_LABEL, dateTime, num, pct, price, signedUsd, usd } from '../format.ts';
import { Badge, Button, Card, CardBody, CardHeader, EmptyState, Notice, Segmented, Stat, Table, Td, Th } from '../components/ui.tsx';
import { SYMBOLS, SymbolCode, Timeframe } from '../actions.ts';

interface Props {
  token: string;
  defaultSymbol: string;
  defaultTimeframe: string;
}

interface EquityPoint {
  timestamp: number;
  equity: number;
  drawdown_percentage: number;
}

const EXIT_LABEL: Record<string, string> = {
  ...CLOSE_REASON_LABEL,
  LIQUIDATED: 'Liquidación',
  END_OF_BACKTEST: 'Fin del periodo',
};

/** Curva de equity real del resultado (SVG sin dependencias). */
const EquityChart: React.FC<{ points: EquityPoint[]; initial: number }> = ({ points, initial }) => {
  const W = 800;
  const H = 220;
  const P = 8;
  const { path, area, baseY, min, max } = useMemo(() => {
    const values = points.map((p) => p.equity);
    const lo = Math.min(initial, ...values);
    const hi = Math.max(initial, ...values);
    const span = hi - lo || 1;
    const x = (i: number) => P + (i / Math.max(1, points.length - 1)) * (W - 2 * P);
    const y = (v: number) => P + (1 - (v - lo) / span) * (H - 2 * P);
    const d = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.equity).toFixed(1)}`).join(' ');
    const a = `${d} L${x(points.length - 1).toFixed(1)},${H - P} L${x(0).toFixed(1)},${H - P} Z`;
    return { path: d, area: a, baseY: y(initial), min: lo, max: hi };
  }, [points, initial]);

  const last = points[points.length - 1]?.equity ?? initial;
  const up = last >= initial;

  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-56 w-full" preserveAspectRatio="none" role="img" aria-label="Curva de equity del backtest">
        <line x1={P} x2={W - P} y1={baseY} y2={baseY} stroke="var(--c-line)" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
        <path d={area} fill={up ? 'var(--c-positive)' : 'var(--c-negative)'} opacity={0.08} />
        <path d={path} fill="none" stroke={up ? 'var(--c-positive)' : 'var(--c-negative)'} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="tabular mt-1 flex justify-between text-xs text-subtle">
        <span>Mín {usd(min)}</span>
        <span>Inicial {usd(initial)} (línea discontinua)</span>
        <span>Máx {usd(max)}</span>
      </div>
    </div>
  );
};

export const BacktestView: React.FC<Props> = ({ token, defaultSymbol, defaultTimeframe }) => {
  const [symbol, setSymbol] = useState<SymbolCode>((SYMBOLS as readonly string[]).includes(defaultSymbol) ? (defaultSymbol as SymbolCode) : 'BTC/USDT');
  const [timeframe, setTimeframe] = useState<Timeframe>(defaultTimeframe === '1h' ? '1h' : '15m');
  const [days, setDays] = useState('7');
  const [capital, setCapital] = useState('1000');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<any>(null);

  const run = async () => {
    setRunning(true);
    setError(null);
    const r = await apiRequest<any>('/api/v1/engine/backtest', token, {
      method: 'POST',
      body: {
        symbol,
        timeframe,
        days: Number(days),
        initialBalance: Number(capital),
        // Comisiones reales de Kraken: entrada post-only (maker) y salidas a mercado (taker)
        makerFeeRate: 0.0002,
        takerFeeRate: 0.0005,
      },
    });
    setRunning(false);
    if (r.ok && r.data?.exitoso) {
      setResult({ ...r.data.resultado, initialBalance: Number(capital) });
    } else {
      setError(r.status === 401 ? 'Token no válido o ausente.' : r.data?.message || r.error || 'Error al ejecutar el backtest.');
    }
  };

  const trades: any[] = result?.trades || [];
  const curve: EquityPoint[] = result?.equity_curve || [];

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader
          title="Backtest"
          subtitle="Simula la estrategia con velas históricas reales, comisiones maker/taker de Kraken, breakeven y time-stop de 90 min."
        />
        <CardBody>
          <div className="flex flex-wrap items-end gap-4">
            <div className="space-y-1">
              <div className="text-xs text-muted">Par</div>
              <Segmented value={symbol} onChange={setSymbol} options={SYMBOLS.map((s) => ({ value: s, label: s.split('/')[0] }))} />
            </div>
            <div className="space-y-1">
              <div className="text-xs text-muted">Temporalidad</div>
              <Segmented
                value={timeframe}
                onChange={setTimeframe}
                options={[
                  { value: '15m', label: '15 min' },
                  { value: '1h', label: '1 hora' },
                ]}
              />
            </div>
            <div className="space-y-1">
              <div className="text-xs text-muted">Periodo</div>
              <Segmented
                value={days}
                onChange={setDays}
                options={['1', '7', '14', '30'].map((d) => ({ value: d, label: `${d} d` }))}
              />
            </div>
            <label className="space-y-1">
              <div className="text-xs text-muted">Capital inicial (USD)</div>
              <input
                type="number"
                min={10}
                value={capital}
                onChange={(e) => setCapital(e.target.value)}
                className="tabular h-8 w-32 rounded-md border border-line bg-surface px-2.5 text-sm text-fg focus:border-accent focus:outline-none"
              />
            </label>
            <Button variant="primary" onClick={run} disabled={running || !token || !(Number(capital) > 0)}>
              {running ? 'Simulando…' : 'Ejecutar backtest'}
            </Button>
          </div>
          {!token && <p className="mt-3 text-xs text-subtle">Introduce el token de administración en Ajustes para ejecutar backtests.</p>}
          {error && (
            <div className="mt-3">
              <Notice tone="negative" title="No se pudo ejecutar el backtest">
                {error}
              </Notice>
            </div>
          )}
        </CardBody>
      </Card>

      {!result ? (
        <Card>
          <EmptyState title="Sin resultados">Configura los parámetros y ejecuta un backtest. El resultado no se guarda: sólo se muestra aquí.</EmptyState>
        </Card>
      ) : (
        <>
          {result.final_status && result.final_status !== 'ACTIVE' && (
            <Notice tone="negative" title={`La cuenta simulada terminó en estado ${result.final_status}`} />
          )}
          <Card>
            <CardBody>
              <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
                <Stat
                  label="Resultado neto"
                  value={signedUsd(result.net_profit_usd)}
                  tone={num(result.net_profit_usd)! >= 0 ? 'positive' : 'negative'}
                  hint={pct((num(result.net_profit_usd)! / result.initialBalance) * 100, 2, true)}
                />
                <Stat label="Operaciones" value={result.simulated_trades_count ?? trades.length} hint={`${result.rejected_trades_count ?? 0} rechazadas`} />
                <Stat label="Acierto" value={pct(result.win_rate, 1)} />
                <Stat
                  label="Profit factor"
                  value={num(result.profit_factor) === null ? '—' : Number(result.profit_factor).toFixed(2)}
                  tone={num(result.profit_factor) === null ? undefined : result.profit_factor >= 1 ? 'positive' : 'negative'}
                />
                <Stat label="Drawdown máximo" value={pct(result.max_drawdown_percentage)} tone="negative" />
                <Stat label="Sharpe / Sortino" value={`${Number(result.sharpe_ratio ?? 0).toFixed(2)} / ${Number(result.sortino_ratio ?? 0).toFixed(2)}`} />
              </div>
            </CardBody>
          </Card>

          {curve.length > 1 && (
            <Card>
              <CardHeader title="Curva de equity" subtitle={`${curve.length} velas · ${result.data_audit?.candleCount ?? '—'} velas recibidas`} />
              <CardBody>
                <EquityChart points={curve} initial={result.initialBalance} />
              </CardBody>
            </Card>
          )}

          <Card>
            <CardHeader title="Operaciones simuladas" />
            {trades.length === 0 ? (
              <EmptyState title="El backtest no abrió operaciones" />
            ) : (
              <Table
                head={
                  <tr>
                    <Th>Entrada</Th>
                    <Th>Lado</Th>
                    <Th align="right">Precio entrada</Th>
                    <Th align="right">Precio salida</Th>
                    <Th>Salida</Th>
                    <Th align="right">Comisión</Th>
                    <Th align="right">Neto</Th>
                  </tr>
                }
              >
                {trades.map((t) => (
                  <tr key={t.id} className="hover:bg-surface-2">
                    <Td className="whitespace-nowrap text-muted">{dateTime(t.entryTime)}</Td>
                    <Td>
                      <Badge tone={t.side === 'LONG' ? 'positive' : 'negative'}>{t.side === 'LONG' ? 'Larga' : 'Corta'}</Badge>
                    </Td>
                    <Td align="right">{price(t.entryPrice)}</Td>
                    <Td align="right">{price(t.exitPrice)}</Td>
                    <Td className="text-muted">{EXIT_LABEL[t.exitReason] || t.exitReason}</Td>
                    <Td align="right" className="text-muted">{usd(t.fee, 2)}</Td>
                    <Td align="right" className={t.pnl >= 0 ? 'text-positive' : 'text-negative'}>
                      {signedUsd(t.pnl)}
                    </Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        </>
      )}
    </div>
  );
};

import React, { useState } from 'react';
import { AtlasData } from '../hooks/useAtlasData.ts';
import { SYMBOLS, SymbolCode, Timeframe, startEngine, stopEngine } from '../actions.ts';
import { ago } from '../format.ts';
import { Badge, Button, Card, CardBody, CardHeader, KeyValue, Segmented } from '../components/ui.tsx';

interface Props {
  data: AtlasData;
  token: string;
  isReal: boolean;
  exchangeName: string;
  onChanged: () => void;
}

const STATE_LABEL: Record<string, string> = {
  TRADING: 'Operando',
  STOPPED: 'Parado',
  STARTING: 'Arrancando',
  RECONCILING: 'Conciliando',
  READY: 'Listo',
  FAILED_SAFE: 'Modo seguro',
};

export const EngineControl: React.FC<Props> = ({ data, token, isReal, exchangeName, onChanged }) => {
  const engine = data.engine;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const symbol = (engine?.symbol as SymbolCode) || 'BTC/USDT';
  const timeframe = ((engine?.timeframe === '1h' ? '1h' : '15m') as Timeframe);
  const running = !!engine?.running;
  const canControl = !!token && !data.unauthorized && !!engine;

  const run = async (fn: () => Promise<{ ok: boolean; message: string }>) => {
    setBusy(true);
    setMessage(null);
    const r = await fn();
    setMessage({ ok: r.ok, text: r.message });
    setBusy(false);
    onChanged();
  };

  const reconfigure = (next: { symbol: string; timeframe: string }, label: string) => {
    if (!running) return; // Parado: el cambio se aplicará al arrancar
    run(() => startEngine(token, { ...next, isReal, exchange: exchangeName, actionLabel: label }));
  };

  const [pendingSymbol, setPendingSymbol] = useState<SymbolCode | null>(null);
  const [pendingTf, setPendingTf] = useState<Timeframe | null>(null);
  const shownSymbol = pendingSymbol ?? symbol;
  const shownTf = pendingTf ?? timeframe;

  return (
    <Card>
      <CardHeader
        title="Motor"
        subtitle={`${exchangeName} · ${isReal ? 'dinero real' : 'simulación'}`}
        actions={
          <Badge tone={running ? 'positive' : engine?.state === 'FAILED_SAFE' ? 'negative' : 'neutral'}>
            {STATE_LABEL[engine?.state || ''] || engine?.state || 'Desconocido'}
          </Badge>
        }
      />
      <CardBody className="space-y-4">
        <div className="divide-y divide-line">
          <KeyValue label="Último ciclo" value={engine?.lastCycleAt ? ago(engine.lastCycleAt) : '—'} />
          <KeyValue label="Ciclos desde el arranque" value={engine?.totalCycles ?? '—'} />
          <KeyValue label="Órdenes enviadas" value={engine?.totalDispatches ?? '—'} />
          <KeyValue label="Intervalo" value={engine?.intervalMs ? `${Math.round(engine.intervalMs / 1000)} s` : '—'} />
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted">Par</span>
            <Segmented
              value={shownSymbol}
              disabled={!canControl || busy}
              options={SYMBOLS.map((s) => ({ value: s, label: s.split('/')[0] }))}
              onChange={(s) => {
                setPendingSymbol(s);
                reconfigure({ symbol: s, timeframe: shownTf }, `Cambiar el par del motor en marcha a ${s}.`);
              }}
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted">Temporalidad</span>
            <Segmented
              value={shownTf}
              disabled={!canControl || busy}
              options={[
                { value: '15m', label: '15 min' },
                { value: '1h', label: '1 hora' },
              ]}
              onChange={(tf) => {
                setPendingTf(tf);
                reconfigure({ symbol: shownSymbol, timeframe: tf }, `Cambiar la temporalidad del motor en marcha a ${tf}.`);
              }}
            />
          </div>
          {!running && (pendingSymbol || pendingTf) && (
            <p className="text-xs text-subtle">Se aplicará al arrancar el motor.</p>
          )}
        </div>

        {running ? (
          <Button
            className="w-full"
            variant="secondary"
            disabled={!canControl || busy}
            onClick={() => {
              if (window.confirm('Detener el motor. Dejará de analizar el mercado y de vigilar posiciones abiertas desde el bot (los SL/TP del exchange siguen activos). ¿Confirmas?')) {
                run(() => stopEngine(token));
              }
            }}
          >
            Detener motor
          </Button>
        ) : (
          <Button
            className="w-full"
            variant="primary"
            disabled={!canControl || busy}
            onClick={() =>
              run(() =>
                startEngine(token, {
                  symbol: shownSymbol,
                  timeframe: shownTf,
                  isReal,
                  exchange: exchangeName,
                  actionLabel: `Arrancar el motor en ${shownSymbol} (${shownTf}).`,
                })
              ).then(() => {
                setPendingSymbol(null);
                setPendingTf(null);
              })
            }
          >
            Arrancar motor
          </Button>
        )}

        {!canControl && <p className="text-xs text-subtle">Introduce el token de administración en Ajustes para controlar el motor.</p>}
        {message && <p className={`text-xs ${message.ok ? 'text-positive' : 'text-negative'}`}>{message.text}</p>}
      </CardBody>
    </Card>
  );
};

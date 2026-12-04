/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { getStoredToken, storeToken } from './frontend/api.ts';
import { useAtlasData } from './frontend/hooks/useAtlasData.ts';
import { activeCohort, tradingBlockers } from './frontend/status.ts';
import { ago, price } from './frontend/format.ts';
import { Badge, Button, Dot, Notice, cx } from './frontend/components/ui.tsx';
import { OverviewView } from './frontend/views/OverviewView.tsx';
import { OperationsView } from './frontend/views/OperationsView.tsx';
import { AgentsView } from './frontend/views/AgentsView.tsx';
import { BacktestView } from './frontend/views/BacktestView.tsx';
import { LogsView } from './frontend/views/LogsView.tsx';
import { SettingsView } from './frontend/views/SettingsView.tsx';

type Tab = 'overview' | 'operations' | 'agents' | 'backtest' | 'logs' | 'settings';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'overview', label: 'Resumen' },
  { id: 'operations', label: 'Operaciones' },
  { id: 'agents', label: 'Agentes' },
  { id: 'backtest', label: 'Backtest' },
  { id: 'logs', label: 'Registro' },
  { id: 'settings', label: 'Ajustes' },
];

const EXCHANGE_NAME: Record<string, string> = {
  kraken: 'Kraken Futures',
  bitget: 'Bitget Futures',
  hyperliquid: 'Hyperliquid',
};

function readTheme(): 'dark' | 'light' {
  try {
    const saved = localStorage.getItem('atlas_theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // sin almacenamiento
  }
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function readTab(): Tab {
  const fromHash = window.location.hash.replace('#', '') as Tab;
  return TABS.some((t) => t.id === fromHash) ? fromHash : 'overview';
}

const Logo: React.FC = () => (
  <svg viewBox="0 0 24 24" className="h-6 w-6" aria-hidden="true">
    <rect width="24" height="24" rx="5" fill="var(--c-accent)" />
    <path d="M6 16.5 10 10l3 3.5L18 7" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export default function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>(readTheme);
  const [tab, setTab] = useState<Tab>(readTab);
  const [token, setToken] = useState<string>(getStoredToken);
  const { data, refresh } = useAtlasData(token);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    document.body.classList.remove('dark', 'light');
    try {
      localStorage.setItem('atlas_theme', theme);
    } catch {
      // sin almacenamiento
    }
  }, [theme]);

  // La pestaña vive en el hash (#operations…): enlaces directos y botón atrás del navegador.
  useEffect(() => {
    if (window.location.hash !== `#${tab}`) window.history.pushState(null, '', `#${tab}`);
  }, [tab]);
  useEffect(() => {
    const onHash = () => setTab(readTab());
    window.addEventListener('hashchange', onHash);
    window.addEventListener('popstate', onHash);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('popstate', onHash);
    };
  }, []);

  const exchangeId = data.engine?.exchange || data.health?.activeExchange || '';
  const exchangeName = EXCHANGE_NAME[exchangeId] || exchangeId || '—';
  const isReal = (data.engine?.modo || '').toUpperCase() === 'REAL' || data.health?.activeMode === 'real';
  const running = !!data.engine?.running;
  const cohort = activeCohort(data);
  const critical = tradingBlockers(data).filter((b) => b.severity === 'critical');
  const serverDown = !!data.error && !data.health;

  const changeToken = (t: string) => {
    storeToken(t);
    setToken(t);
  };

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-40 border-b border-line bg-surface/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center gap-x-6 gap-y-2 px-4 py-2.5 lg:px-6">
          <div className="flex items-center gap-2.5">
            <Logo />
            <span className="text-sm font-semibold text-fg">Atlas Trading</span>
          </div>

          <nav className="order-3 -mx-1 flex w-full gap-1 overflow-x-auto md:order-none md:w-auto" aria-label="Secciones">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                aria-current={tab === t.id ? 'page' : undefined}
                className={cx(
                  'whitespace-nowrap rounded-md px-3 py-1.5 text-sm transition-colors',
                  tab === t.id ? 'bg-surface-2 font-medium text-fg' : 'text-muted hover:bg-surface-2 hover:text-fg'
                )}
              >
                {t.label}
              </button>
            ))}
          </nav>

          <div className="ml-auto flex items-center gap-2">
            {data.health && (
              <Badge tone={isReal ? 'negative' : 'info'} title={isReal ? 'Las órdenes usan dinero real' : 'Simulación'}>
                {isReal ? 'REAL' : 'SIMULACIÓN'} · {exchangeName}
              </Badge>
            )}
            {data.engine && (
              <span className="hidden items-center gap-1.5 text-xs text-muted sm:inline-flex" title="Estado del motor">
                <Dot tone={running ? 'positive' : data.engine.state === 'FAILED_SAFE' ? 'negative' : 'neutral'} />
                {running ? `Motor activo · ${data.engine.symbol} ${data.engine.timeframe}` : 'Motor parado'}
              </span>
            )}
            {data.slot?.price && <span className="tabular hidden text-xs text-muted lg:inline">{data.engine?.symbol?.split('/')[0]} {price(data.slot.price)}</span>}
            <Button
              size="sm"
              variant="ghost"
              aria-label={theme === 'dark' ? 'Cambiar a tema claro' : 'Cambiar a tema oscuro'}
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            >
              {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1440px] flex-1 space-y-4 px-4 py-5 lg:px-6">
        {serverDown && (
          <Notice tone="negative" title="No hay conexión con el servidor del bot">
            {data.error}. Los datos mostrados pueden estar desactualizados.
          </Notice>
        )}
        {!token && tab !== 'settings' && (
          <Notice
            tone="warning"
            title="Falta el token de acceso"
            action={
              <Button size="sm" variant="primary" onClick={() => setTab('settings')}>
                Introducir token
              </Button>
            }
          >
            La telemetría del bot está protegida. Sin token sólo se ve si el servidor está en línea.
          </Notice>
        )}
        {token && data.unauthorized && tab !== 'settings' && (
          <Notice
            tone="negative"
            title="El servidor rechazó el token"
            action={
              <Button size="sm" onClick={() => setTab('settings')}>
                Revisar token
              </Button>
            }
          />
        )}
        {tab !== 'overview' &&
          critical.map((c) => (
            <Notice key={c.title} tone="negative" title={c.title}>
              {c.detail}
            </Notice>
          ))}

        {tab === 'overview' && (
          <OverviewView
            data={data}
            token={token}
            isReal={isReal}
            exchangeName={exchangeName}
            onChanged={refresh}
            onNavigate={setTab}
          />
        )}
        {tab === 'operations' && (
          <OperationsView data={data} token={token} isReal={isReal} exchangeName={exchangeName} onChanged={refresh} />
        )}
        {tab === 'agents' && <AgentsView data={data} />}
        {tab === 'backtest' && (
          <BacktestView token={token} defaultSymbol={data.engine?.symbol || 'BTC/USDT'} defaultTimeframe={data.engine?.timeframe || '15m'} />
        )}
        {tab === 'logs' && <LogsView token={token} />}
        {tab === 'settings' && (
          <SettingsView token={token} onTokenChange={changeToken} unauthorized={data.unauthorized} onSaved={refresh} />
        )}
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs text-subtle lg:px-6">
          <span>
            Servidor {data.health?.status === 'HEALTHY' ? 'en línea' : data.health ? data.health.status : 'sin conexión'} · base de datos{' '}
            {data.health?.database === 'CONNECTED' ? 'conectada' : data.health?.database?.toLowerCase() || '—'}
          </span>
          <span>
            {cohort ? `Cohorte ${cohort.cohortId} · ` : ''}Datos {data.lastUpdated ? ago(data.lastUpdated) : '—'}
          </span>
        </div>
      </footer>
    </div>
  );
}

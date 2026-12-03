import React from 'react';
import { Wallet, ShieldCheck, AlertTriangle } from 'lucide-react';
import {
  computeExchangePositionMetrics,
  getProtectionBadgeConfig,
  SizeUnit
} from '../utils/position-metrics.ts';

export interface ActivePositionView {
  symbol: string;
  exchange?: string;
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  currentPrice: number;
  quantity: number;
  contracts?: number | null;
  notionalUsd?: number | null;
  marginUsd?: number | null;
  sizeUnit?: SizeUnit;
  leverage: number;
  pnl: number;
  pnlPercentage: number;
  stopLoss: number;
  takeProfit: number;
  protectionStatus?: string;
  protectionMethod?: string;
}

interface ExchangePositionCardProps {
  position: ActivePositionView | null;
  symbol: string;
  currentPrice: number;
  brokerDisplayName: string;
  isDark: boolean;
  variant: 'compact' | 'expanded';
  onClosePosition?: () => void;
}

function formatUsdPrice(value: number | null | undefined): string {
  if (!value || value <= 0) return '--';
  return `$${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function getBadgeClasses(tone: 'be' | 'protected' | 'partial' | 'unprotected'): string {
  switch (tone) {
    case 'be':
      return 'bg-cyan-500/15 text-cyan-400 border border-cyan-500/30';
    case 'protected':
      return 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30';
    case 'partial':
      return 'bg-amber-500/15 text-amber-400 border border-amber-500/30';
    default:
      return 'bg-rose-500/15 text-rose-400 border border-rose-500/30';
  }
}

export const ExchangePositionCard: React.FC<ExchangePositionCardProps> = ({
  position,
  symbol,
  currentPrice,
  brokerDisplayName,
  isDark,
  variant,
  onClosePosition
}) => {
  const baseAsset = (position?.symbol || symbol).split('/')[0];

  if (!position) {
    if (variant === 'compact') {
      return (
        <div
          className={`col-span-2 md:col-span-1 p-3.5 rounded-xl border transition-all ${
            isDark ? 'bg-[#0c0f1e] border-[#18203c]' : 'bg-white border-slate-200 shadow-sm'
          }`}
        >
          <div className="flex items-center justify-between mb-1">
            <span className="text-[10px] font-mono uppercase tracking-wider text-slate-400 font-bold">
              POSICIÓN ACTIVA
            </span>
            <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-slate-500/10 text-slate-400">
              FLAT
            </span>
          </div>
          <div className="flex flex-col justify-center h-[44px]">
            <span className="text-xs text-slate-400 font-mono">Sin posiciones abiertas</span>
            <span className="text-[9px] text-slate-500 font-mono">Margen libre disponible: 100%</span>
          </div>
        </div>
      );
    }

    return (
      <div
        className={`p-5 rounded-2xl border transition-all ${
          isDark ? 'bg-[#0c0e18] border-[#181c30]' : 'bg-white border-slate-200 shadow-sm'
        }`}
      >
        <div className="flex items-center justify-between pb-3 mb-4 border-b border-inherit">
          <div className="flex items-center gap-2">
            <Wallet className="w-4 h-4 text-indigo-400" />
            <h3 className="font-display font-bold text-sm tracking-wide uppercase">
              Posición Activa en Mercado
            </h3>
            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-indigo-500/10 text-indigo-400 font-bold">
              {brokerDisplayName}
            </span>
          </div>
        </div>
        <div className="py-8 text-center text-xs font-mono text-slate-400">
          No hay posiciones abiertas actualmente en el mercado. Usa la consola de la derecha para despachar órdenes manuales o automáticas.
        </div>
      </div>
    );
  }

  const metrics = computeExchangePositionMetrics({
    exchange: position.exchange,
    side: position.side,
    rawSize: position.quantity,
    entryPrice: position.entryPrice,
    currentPrice: currentPrice > 0 ? currentPrice : position.currentPrice,
    leverage: position.leverage,
    stopLoss: position.stopLoss,
    takeProfit: position.takeProfit,
    protectionStatus: position.protectionStatus,
    sizeUnit: position.sizeUnit,
    contracts: position.contracts,
    notionalUsd: position.notionalUsd,
    marginUsd: position.marginUsd,
    unrealizedPnl: position.pnl
  });

  const badge = getProtectionBadgeConfig(position.protectionStatus, metrics.isBreakEvenProtected);
  const isPositive = metrics.pnlUsd >= 0;
  const sideClasses =
    position.side === 'LONG'
      ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
      : 'bg-rose-500/15 text-rose-400 border border-rose-500/30';

  if (variant === 'compact') {
    return (
      <div
        className={`col-span-2 md:col-span-1 p-3.5 rounded-xl border transition-all ${
          isDark ? 'bg-[#0c0f1e] border-[#18203c]' : 'bg-white border-slate-200 shadow-sm'
        }`}
      >
        {/* Cabecera estilo exchange en 1 sola línea */}
        <div className="flex items-center justify-between gap-2 mb-1.5 whitespace-nowrap">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-[11px] font-mono font-extrabold tracking-tight">
              {position.symbol}
            </span>
            <span className="text-[9px] font-mono px-1 py-0.5 rounded bg-slate-500/15 text-slate-400">
              Perp
            </span>
            <span className={`text-[9px] font-mono font-bold px-1.5 py-0.5 rounded ${sideClasses}`}>
              {position.side} {position.leverage}x
            </span>
          </div>
          <span className={`text-[8px] font-mono font-bold px-1.5 py-0.5 rounded shrink-0 ${getBadgeClasses(badge.tone)}`}>
            {badge.label}
          </span>
        </div>

        {/* Fila principal: uPnL (ROE%) vs Tamaño USD/BTC */}
        <div className="flex items-baseline justify-between gap-2 font-mono">
          <div className="flex items-baseline gap-1 min-w-0">
            <span className={`text-sm font-extrabold ${isPositive ? 'text-emerald-400' : 'text-rose-400'}`}>
              {isPositive ? '+' : '-'}${Math.abs(metrics.pnlUsd).toFixed(2)}
            </span>
            <span className={`text-[10px] font-bold ${isPositive ? 'text-emerald-400/90' : 'text-rose-400/90'}`}>
              ({metrics.roePct >= 0 ? '+' : ''}{metrics.roePct.toFixed(2)}%)
            </span>
          </div>
          <div className="text-right shrink-0">
            <span className="text-xs font-bold">${metrics.notionalUsd.toFixed(2)}</span>
            <span className="text-[9px] text-slate-400 ml-1">
              ({metrics.baseQty.toFixed(4)} {baseAsset}
              {metrics.contracts ? ` · ${metrics.contracts} ct` : ''})
            </span>
          </div>
        </div>

        {/* Grilla compacta Entry / Mark / SL / TP */}
        <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 mt-1.5 text-[9px] font-mono text-slate-400">
          <div className="flex justify-between">
            <span>Ent:</span>
            <span className={isDark ? 'text-slate-200' : 'text-slate-700'}>{formatUsdPrice(position.entryPrice)}</span>
          </div>
          <div className="flex justify-between">
            <span>Mark:</span>
            <span className={isDark ? 'text-slate-200' : 'text-slate-700'}>{formatUsdPrice(metrics.markPrice)}</span>
          </div>
          <div className="flex justify-between">
            <span>SL{metrics.isBreakEvenProtected ? ' (BE)' : ''}:</span>
            <span className={metrics.isBreakEvenProtected ? 'text-cyan-400 font-semibold' : 'text-rose-400'}>
              {formatUsdPrice(position.stopLoss)}
            </span>
          </div>
          <div className="flex justify-between">
            <span>TP:</span>
            <span className="text-emerald-400">{formatUsdPrice(position.takeProfit)}</span>
          </div>
        </div>

        {/* Barra de progreso visual SL <-> TP */}
        {metrics.tpSlProgressPct !== null && (
          <div className="mt-1.5">
            <div className="h-1 w-full rounded-full bg-slate-700/40 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  isPositive ? 'bg-emerald-400' : 'bg-rose-400'
                }`}
                style={{ width: `${metrics.tpSlProgressPct}%` }}
              />
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className={`p-5 rounded-2xl border transition-all ${
        isDark ? 'bg-[#0c0e18] border-[#181c30]' : 'bg-white border-slate-200 shadow-sm'
      }`}
    >
      {/* Cabecera estilo Binance / Kraken / Bybit */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 mb-4 border-b border-inherit">
        <div className="flex items-center gap-2 whitespace-nowrap">
          <span
            className={`w-2 h-2 rounded-full ${
              position.side === 'LONG' ? 'bg-emerald-400' : 'bg-rose-400'
            }`}
          />
          <h3 className="font-display font-bold text-sm tracking-wide uppercase">
            {position.symbol} Perp
          </h3>
          <span className={`text-[11px] font-mono font-bold px-2 py-0.5 rounded ${sideClasses}`}>
            {position.side} {position.leverage}x
          </span>
          <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-indigo-500/10 text-indigo-400 font-bold">
            {brokerDisplayName}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <span className={`inline-flex items-center gap-1 text-[10px] font-mono font-bold px-2 py-0.5 rounded ${getBadgeClasses(badge.tone)}`}>
            {badge.tone === 'unprotected' ? (
              <AlertTriangle className="w-3 h-3" />
            ) : (
              <ShieldCheck className="w-3 h-3" />
            )}
            {badge.label}
          </span>
        </div>
      </div>

      {/* Grilla de métricas estándar de exchange (6 celdas) */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 font-mono">
        <div className={`p-3 rounded-xl border ${isDark ? 'bg-[#070914] border-[#18203c]' : 'bg-slate-50 border-slate-200'}`}>
          <span className="text-[10px] text-slate-400 block">TAMAÑO (SIZE)</span>
          <span className="text-sm font-bold">${metrics.notionalUsd.toFixed(2)} USD</span>
          <span className="text-[10px] text-slate-400 block mt-0.5">
            {metrics.baseQty.toFixed(4)} {baseAsset}
            {metrics.contracts ? ` · ${metrics.contracts} ct` : ''}
          </span>
        </div>

        <div className={`p-3 rounded-xl border ${isDark ? 'bg-[#070914] border-[#18203c]' : 'bg-slate-50 border-slate-200'}`}>
          <span className="text-[10px] text-slate-400 block">MARGEN ({position.leverage}x)</span>
          <span className="text-sm font-bold">${metrics.marginUsd.toFixed(2)} USDT</span>
          <span className="text-[10px] text-slate-400 block mt-0.5">Aislado / Bootstrap</span>
        </div>

        <div className={`p-3 rounded-xl border ${isDark ? 'bg-[#070914] border-[#18203c]' : 'bg-slate-50 border-slate-200'}`}>
          <span className="text-[10px] text-slate-400 block">PNL NO REALIZADO (ROE)</span>
          <span className={`text-sm font-bold ${isPositive ? 'text-emerald-400' : 'text-rose-400'}`}>
            {isPositive ? '+' : '-'}${Math.abs(metrics.pnlUsd).toFixed(2)}
          </span>
          <span className={`text-[10px] block mt-0.5 font-bold ${isPositive ? 'text-emerald-400/90' : 'text-rose-400/90'}`}>
            ({metrics.roePct >= 0 ? '+' : ''}{metrics.roePct.toFixed(2)}% ROE)
          </span>
        </div>

        <div className={`p-3 rounded-xl border ${isDark ? 'bg-[#070914] border-[#18203c]' : 'bg-slate-50 border-slate-200'}`}>
          <span className="text-[10px] text-slate-400 block">PRECIO ENTRADA</span>
          <span className="text-sm font-bold">{formatUsdPrice(position.entryPrice)}</span>
        </div>

        <div className={`p-3 rounded-xl border ${isDark ? 'bg-[#070914] border-[#18203c]' : 'bg-slate-50 border-slate-200'}`}>
          <span className="text-[10px] text-slate-400 block">PRECIO MARK</span>
          <span className="text-sm font-bold">{formatUsdPrice(metrics.markPrice)}</span>
        </div>

        <div className={`p-3 rounded-xl border ${isDark ? 'bg-[#070914] border-[#18203c]' : 'bg-slate-50 border-slate-200'}`}>
          <span className="text-[10px] text-slate-400 block">LIQ. ESTIMADA</span>
          <span className="text-sm font-bold text-amber-400">{formatUsdPrice(metrics.liqPrice)}</span>
        </div>
      </div>

      {/* Barra SL <-> TP y botón de cierre */}
      <div className="pt-4 mt-4 border-t border-inherit flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex-1 space-y-1.5 font-mono">
          <div className="flex items-center justify-between text-[11px]">
            <span className={metrics.isBreakEvenProtected ? 'text-cyan-400 font-bold' : 'text-rose-400'}>
              SL{metrics.isBreakEvenProtected ? ' (BE)' : ''}: {formatUsdPrice(position.stopLoss)}
            </span>
            <span className="text-slate-400 text-[10px]">
              {metrics.tpSlProgressPct !== null ? `${metrics.tpSlProgressPct}% hacia TP` : 'Sin rango TP/SL'}
            </span>
            <span className="text-emerald-400 font-bold">
              TP: {formatUsdPrice(position.takeProfit)}
            </span>
          </div>
          {metrics.tpSlProgressPct !== null && (
            <div className="h-1.5 w-full rounded-full bg-slate-700/40 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  isPositive ? 'bg-emerald-400' : 'bg-rose-400'
                }`}
                style={{ width: `${metrics.tpSlProgressPct}%` }}
              />
            </div>
          )}
        </div>

        {onClosePosition && (
          <button
            onClick={onClosePosition}
            className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold font-mono tracking-wider transition-all shadow-md shrink-0"
          >
            CERRAR A MERCADO
          </button>
        )}
      </div>
    </div>
  );
};

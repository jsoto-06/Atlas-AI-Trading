import React, { useMemo, useState } from 'react';
import { AtlasData } from '../hooks/useAtlasData.ts';
import { positionStats } from '../status.ts';
import { CLOSE_REASON_LABEL, dateTime, duration, num, pct, price, signedUsd, usd } from '../format.ts';
import { Badge, Card, CardBody, CardHeader, EmptyState, Segmented, Stat, Table, Td, Th } from '../components/ui.tsx';
import { PositionPanel } from './PositionPanel.tsx';

interface Props {
  data: AtlasData;
  token: string;
  isReal: boolean;
  exchangeName: string;
  onChanged: () => void;
}

const ORDER_STATUS: Record<string, { label: string; tone: 'positive' | 'negative' | 'warning' | 'neutral' }> = {
  FILLED: { label: 'Ejecutada', tone: 'positive' },
  REJECTED: { label: 'Rechazada', tone: 'neutral' },
  FAILED: { label: 'Fallida', tone: 'negative' },
  UNKNOWN: { label: 'Desconocido', tone: 'warning' },
  CREATED: { label: 'Creada', tone: 'warning' },
  SUBMITTING: { label: 'Enviando', tone: 'warning' },
  CANCELED: { label: 'Cancelada', tone: 'neutral' },
};

/** Traducción breve de los motivos de rechazo más frecuentes del router. */
function orderNote(err: string | null): string {
  if (!err) return '';
  if (err.includes('POST_ONLY_UNFILLED_TIMEOUT')) return 'Post-only no ejecutada a tiempo (cancelada)';
  if (err.includes('POST_ONLY_WOULD_CROSS')) return 'Post-only habría cruzado el spread';
  if (err.includes('COOLDOWN')) return 'Pausa tras cierre activa';
  if (err.includes('FLIP')) return 'Giro bloqueado por el anti-flip';
  if (err.includes('LEVERAGE_NOT_SET')) return 'No se pudo fijar el apalancamiento';
  if (err.includes('ORDER_BELOW_MIN_SIZE')) return 'Tamaño inferior al mínimo del contrato';
  return err.length > 90 ? `${err.slice(0, 90)}…` : err;
}

export const OperationsView: React.FC<Props> = ({ data, token, isReal, exchangeName, onChanged }) => {
  const [view, setView] = useState<'trades' | 'orders'>('trades');
  const closed = useMemo(
    () =>
      data.trades
        .filter((t) => t.status === 'CLOSED')
        .sort((a, b) => new Date(b.exitTime || 0).getTime() - new Date(a.exitTime || 0).getTime()),
    [data.trades]
  );
  const stats = positionStats(data.trades);
  const position = data.balances?.position ?? null;

  return (
    <div className="space-y-4">
      {position ? (
        <PositionPanel
          position={position}
          marketPrice={data.slot?.price ?? null}
          token={token}
          isReal={isReal}
          exchangeName={exchangeName}
          onChanged={onChanged}
        />
      ) : (
        <Card>
          <CardBody className="flex items-center justify-between">
            <span className="text-sm text-muted">
              {data.balances
                ? `Sin posición abierta en ${exchangeName}.`
                : data.unauthorized
                  ? 'Sin datos: falta el token de acceso.'
                  : 'Sin datos de posición.'}
            </span>
          </CardBody>
        </Card>
      )}

      <Card>
        <CardBody>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
            <Stat label="Posiciones cerradas" value={stats.positions} />
            <Stat label="Acierto" value={stats.winRate === null ? '—' : pct(stats.winRate, 0)} hint={`${stats.wins} ganadoras · ${stats.losses} perdedoras`} />
            <Stat
              label="Profit factor"
              value={stats.profitFactor === null ? '—' : stats.profitFactor.toFixed(2)}
              tone={stats.profitFactor === null ? undefined : stats.profitFactor >= 1 ? 'positive' : 'negative'}
            />
            <Stat label="Resultado neto" value={signedUsd(stats.netPnl, 4)} tone={stats.netPnl >= 0 ? 'positive' : 'negative'} hint={`Bruto ${signedUsd(stats.grossPnl, 4)}`} />
            <Stat label="Comisiones" value={usd(stats.fees, 4)} />
            <Stat
              label="Ganancia / pérdida media"
              value={stats.avgWin === null || stats.avgLoss === null ? '—' : `${(stats.avgWin / Math.abs(stats.avgLoss)).toFixed(2)}×`}
              hint={`${signedUsd(stats.avgWin, 4)} / ${signedUsd(stats.avgLoss, 4)}`}
            />
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title={view === 'trades' ? 'Operaciones cerradas' : 'Órdenes'}
          subtitle={`Cohorte ${data.activeCohortId ?? '—'} · últimas 50`}
          actions={
            <Segmented
              value={view}
              onChange={setView}
              options={[
                { value: 'trades', label: `Operaciones (${closed.length})` },
                { value: 'orders', label: `Órdenes (${data.orders.length})` },
              ]}
            />
          }
        />
        {view === 'trades' ? (
          closed.length === 0 ? (
            <EmptyState title="Sin operaciones cerradas" />
          ) : (
            <Table
              maxHeight="max-h-[560px]"
              head={
                <tr>
                  <Th>Apertura</Th>
                  <Th>Duración</Th>
                  <Th>Lado</Th>
                  <Th align="right">Cantidad</Th>
                  <Th align="right">Entrada</Th>
                  <Th align="right">Salida</Th>
                  <Th>Motivo</Th>
                  <Th align="right">Bruto</Th>
                  <Th align="right">Comisión</Th>
                  <Th align="right">Neto</Th>
                </tr>
              }
            >
              {closed.map((t) => {
                const net = num(t.netPnl ?? t.pnl);
                return (
                  <tr key={t.id} className="hover:bg-surface-2">
                    <Td className="whitespace-nowrap text-muted">{dateTime(t.entryTime)}</Td>
                    <Td className="whitespace-nowrap text-muted">{duration(t.entryTime, t.exitTime)}</Td>
                    <Td>
                      <Badge tone={t.side === 'LONG' ? 'positive' : 'negative'}>{t.side === 'LONG' ? 'Larga' : 'Corta'}</Badge>
                    </Td>
                    <Td align="right">{num(t.quantity) ?? '—'}</Td>
                    <Td align="right">{price(t.entryPrice)}</Td>
                    <Td align="right">{price(t.exitPrice)}</Td>
                    <Td className="whitespace-nowrap text-muted">{CLOSE_REASON_LABEL[t.closeReason || ''] || t.closeReason || '—'}</Td>
                    <Td align="right" className="text-muted">{signedUsd(t.grossPnl, 4)}</Td>
                    <Td align="right" className="text-muted">{usd(t.fee, 4)}</Td>
                    <Td align="right" className={net === null ? '' : net >= 0 ? 'font-medium text-positive' : 'font-medium text-negative'}>
                      {signedUsd(net, 4)}
                    </Td>
                  </tr>
                );
              })}
            </Table>
          )
        ) : data.orders.length === 0 ? (
          <EmptyState title="Sin órdenes registradas" />
        ) : (
          <Table
            maxHeight="max-h-[560px]"
            head={
              <tr>
                <Th>Fecha</Th>
                <Th>Lado</Th>
                <Th>Tipo</Th>
                <Th align="right">Tamaño</Th>
                <Th align="right">Precio</Th>
                <Th>Estado</Th>
                <Th>Detalle</Th>
              </tr>
            }
          >
            {data.orders.map((o) => {
              const st = ORDER_STATUS[o.status] || { label: o.status, tone: 'neutral' as const };
              return (
                <tr key={o.id} className="hover:bg-surface-2">
                  <Td className="whitespace-nowrap text-muted">{dateTime(o.createdAt)}</Td>
                  <Td>
                    <Badge tone={o.side === 'BUY' ? 'positive' : 'negative'}>{o.side === 'BUY' ? 'Compra' : 'Venta'}</Badge>
                  </Td>
                  <Td className="text-muted">{o.orderType}</Td>
                  <Td align="right">{num(o.size) ?? '—'}</Td>
                  <Td align="right">{price(o.fillPrice)}</Td>
                  <Td>
                    <Badge tone={st.tone}>{st.label}</Badge>
                  </Td>
                  <Td wrap className="min-w-[220px] text-xs text-muted">{orderNote(o.errorDetails)}</Td>
                </tr>
              );
            })}
          </Table>
        )}
      </Card>
    </div>
  );
};

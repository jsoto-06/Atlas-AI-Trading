import React from 'react';
import { AtlasData } from '../hooks/useAtlasData.ts';
import { AgentAssessmentView } from '../types/atlas.ts';
import { activeCohort, hasEngineData, positionStats, riskDecision, tradingBlockers } from '../status.ts';
import {
  AGENT_LABEL,
  CLOSE_REASON_LABEL,
  ago,
  dateTime,
  num,
  pauseReasonLabel,
  pct,
  price,
  signedUsd,
  usd,
} from '../format.ts';
import { Badge, Button, Card, CardBody, CardHeader, EmptyState, KeyValue, Notice, Stat, Table, Td, Th } from '../components/ui.tsx';
import { EngineControl } from './EngineControl.tsx';
import { PositionPanel } from './PositionPanel.tsx';

interface Props {
  data: AtlasData;
  token: string;
  isReal: boolean;
  exchangeName: string;
  onChanged: () => void;
  onNavigate: (tab: 'operations' | 'agents' | 'settings') => void;
}

export const OverviewView: React.FC<Props> = ({ data, token, isReal, exchangeName, onChanged, onNavigate }) => {
  const cohort = activeCohort(data);
  const blockers = tradingBlockers(data);
  const risk = riskDecision(data);
  const supervisor = data.slot?.assessments?.Supervisor;
  const stats = positionStats(data.trades);
  const position = data.balances?.position ?? null;

  const equityExchange = isReal ? data.balances?.real : data.balances?.demo;
  const cohortPnl = cohort ? cohort.currentEquityUsd - cohort.initialCapitalUsd : null;
  const cohortPnlPct = cohort && cohort.initialCapitalUsd > 0 ? (cohortPnl! / cohort.initialCapitalUsd) * 100 : null;
  const drawdownPct =
    cohort && cohort.athEquityUsd > 0 ? ((cohort.athEquityUsd - cohort.currentEquityUsd) / cohort.athEquityUsd) * 100 : null;

  const critical = blockers.filter((b) => b.severity === 'critical');
  const canOpen = blockers.length === 0;
  const hasData = hasEngineData(data);
  const noDataHint = data.unauthorized ? 'Sin datos (falta token)' : 'Sin datos';
  const decision = supervisor?.data?.final_decision as string | undefined;

  return (
    <div className="space-y-4">
      {critical.map((c) => (
        <Notice key={c.title} tone="negative" title={c.title}>
          {c.detail}
        </Notice>
      ))}

      {/* Cifras clave */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card>
          <CardBody>
            <Stat
              label={`Saldo disponible (${exchangeName})`}
              value={usd(equityExchange)}
              hint={cohort ? `Equity de la cohorte: ${usd(cohort.currentEquityUsd)}` : data.balances ? 'Sin cohorte' : noDataHint}
            />
          </CardBody>
        </Card>
        <Card>
          <CardBody>
            <Stat
              label="Resultado de la cohorte"
              value={signedUsd(cohortPnl)}
              tone={cohortPnl === null ? undefined : cohortPnl >= 0 ? 'positive' : 'negative'}
              hint={
                cohort
                  ? `${pct(cohortPnlPct, 2, true)} desde ${usd(cohort.initialCapitalUsd)} · DD ${pct(drawdownPct)}`
                  : undefined
              }
            />
          </CardBody>
        </Card>
        <Card>
          <CardBody>
            <Stat
              label="Posición"
              value={position ? `${position.side === 'LONG' ? 'Larga' : 'Corta'} ${position.quantity} ${position.symbol.split('/')[0]}` : data.balances ? 'Sin posición' : '—'}
              tone={position ? (position.side === 'LONG' ? 'positive' : 'negative') : undefined}
              hint={position ? `PnL no realizado ${signedUsd(position.unrealizedPnl)}` : data.balances ? 'Plano' : noDataHint}
            />
          </CardBody>
        </Card>
        <Card>
          <CardBody>
            <Stat
              label="¿Puede abrir operaciones?"
              value={!hasData ? '—' : canOpen ? 'Sí' : 'No'}
              tone={!hasData ? undefined : canOpen ? 'positive' : critical.length ? 'negative' : 'warning'}
              hint={!hasData ? noDataHint : canOpen ? 'Abrirá cuando haya señal y pase el riesgo' : `${blockers.length} motivo${blockers.length > 1 ? 's' : ''}`}
            />
          </CardBody>
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        {/* Estado operativo */}
        <Card className="xl:col-span-2">
          <CardHeader
            title="Estado operativo"
            subtitle={data.lastUpdated ? `Actualizado ${ago(data.lastUpdated)}` : 'Cargando…'}
          />
          <CardBody className="space-y-4">
            {blockers.length === 0 ? (
              <Notice tone="positive" title="Sin bloqueos">
                El motor está en marcha, la cohorte está activa y no hay pausas pendientes.
              </Notice>
            ) : (
              <ul className="divide-y divide-line rounded-md border border-line">
                {blockers.map((b) => (
                  <li key={b.title} className="flex items-start gap-3 px-3 py-2.5">
                    <Badge tone={b.severity === 'critical' ? 'negative' : b.severity === 'warning' ? 'warning' : 'info'}>
                      {b.severity === 'critical' ? 'Crítico' : b.severity === 'warning' ? 'Aviso' : 'Info'}
                    </Badge>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-fg">{b.title}</p>
                      {b.detail && <p className="mt-0.5 break-words text-xs text-muted">{b.detail}</p>}
                    </div>
                  </li>
                ))}
              </ul>
            )}

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="rounded-md border border-line p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-muted">Última señal del supervisor</span>
                  <span className="text-xs text-subtle">{supervisor ? ago(supervisor.timestamp) : '—'}</span>
                </div>
                {supervisor ? (
                  <div className="mt-2 flex items-baseline gap-2">
                    <Badge tone={decision === 'BUY' ? 'positive' : decision === 'SELL' ? 'negative' : 'neutral'}>
                      {decision === 'BUY' ? 'Comprar' : decision === 'SELL' ? 'Vender' : 'Esperar'}
                    </Badge>
                    <span className="tabular text-sm text-fg">
                      Puntuación {supervisor.score > 0 ? '+' : ''}
                      {supervisor.score}
                    </span>
                    <span className="text-xs text-subtle">umbral ±25</span>
                  </div>
                ) : (
                  <p className="mt-2 text-sm text-muted">
                    {hasData ? 'Sin evaluación reciente (el motor no ha completado un ciclo).' : noDataHint}
                  </p>
                )}
              </div>
              <div className="rounded-md border border-line p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-muted">Último veredicto del gestor de riesgo</span>
                  <span className="text-xs text-subtle">{risk ? ago(risk.at) : '—'}</span>
                </div>
                {risk ? (
                  <div className="mt-2 space-y-1">
                    <Badge tone={risk.safe ? 'positive' : 'warning'}>{risk.safe ? 'Aprobaría la entrada' : 'Bloquearía la entrada'}</Badge>
                    {risk.reason && <p className="text-xs text-muted">{risk.reason}</p>}
                  </div>
                ) : (
                  <p className="mt-2 text-sm text-muted">Sin evaluación reciente.</p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="ghost" onClick={() => onNavigate('agents')}>
                Ver detalle de los agentes →
              </Button>
            </div>
          </CardBody>
        </Card>

        <EngineControl data={data} token={token} isReal={isReal} exchangeName={exchangeName} onChanged={onChanged} />
      </div>

      {position && (
        <PositionPanel
          position={position}
          marketPrice={data.slot?.price ?? null}
          token={token}
          isReal={isReal}
          exchangeName={exchangeName}
          onChanged={onChanged}
        />
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        {/* Últimas operaciones */}
        <Card className="xl:col-span-2">
          <CardHeader
            title="Últimas operaciones"
            subtitle={cohort ? `Cohorte ${cohort.cohortId}` : undefined}
            actions={
              <Button size="sm" variant="ghost" onClick={() => onNavigate('operations')}>
                Ver todas →
              </Button>
            }
          />
          {data.trades.filter((t) => t.status === 'CLOSED').length === 0 ? (
            <EmptyState title="Sin operaciones cerradas en esta cohorte" />
          ) : (
            <Table
              maxHeight="max-h-[360px]"
              head={
                <tr>
                  <Th>Cierre</Th>
                  <Th>Lado</Th>
                  <Th align="right">Entrada</Th>
                  <Th align="right">Salida</Th>
                  <Th>Motivo</Th>
                  <Th align="right">Neto</Th>
                </tr>
              }
            >
              {data.trades
                .filter((t) => t.status === 'CLOSED')
                .sort((a, b) => new Date(b.exitTime || 0).getTime() - new Date(a.exitTime || 0).getTime())
                .slice(0, 8)
                .map((t) => {
                  const net = num(t.netPnl ?? t.pnl);
                  return (
                    <tr key={t.id}>
                      <Td className="text-muted">{dateTime(t.exitTime)}</Td>
                      <Td>
                        <Badge tone={t.side === 'LONG' ? 'positive' : 'negative'}>{t.side === 'LONG' ? 'Larga' : 'Corta'}</Badge>
                      </Td>
                      <Td align="right">{price(t.entryPrice)}</Td>
                      <Td align="right">{price(t.exitPrice)}</Td>
                      <Td className="text-muted">{CLOSE_REASON_LABEL[t.closeReason || ''] || t.closeReason || '—'}</Td>
                      <Td align="right" className={net === null ? '' : net >= 0 ? 'text-positive' : 'text-negative'}>
                        {signedUsd(net, 4)}
                      </Td>
                    </tr>
                  );
                })}
            </Table>
          )}
        </Card>

        {/* Cohorte */}
        <Card>
          <CardHeader
            title="Cohorte activa"
            subtitle={cohort ? cohort.name : 'Sin datos'}
            actions={
              cohort && (
                <Badge tone={cohort.status === 'ACTIVE' ? 'positive' : cohort.status === 'PAUSED' ? 'warning' : 'neutral'}>
                  {cohort.status === 'ACTIVE' ? 'Activa' : cohort.status === 'PAUSED' ? 'En pausa' : 'Cerrada'}
                </Badge>
              )
            }
          />
          <CardBody className="divide-y divide-line py-2">
            {cohort ? (
              <>
                <KeyValue label="Operaciones (posiciones)" value={`${stats.positions} / ${cohort.kellyMinTrades} para revisión`} />
                <KeyValue label="Acierto" value={stats.winRate === null ? '—' : `${pct(stats.winRate, 0)} (${stats.wins}/${stats.positions})`} />
                <KeyValue
                  label="Profit factor"
                  value={stats.profitFactor === null ? '—' : stats.profitFactor.toFixed(2)}
                  tone={stats.profitFactor === null ? undefined : stats.profitFactor >= 1 ? 'positive' : 'negative'}
                />
                <KeyValue label="Comisiones" value={usd(stats.fees, 4)} />
                <KeyValue label="Pérdidas seguidas" value={cohort.consecutiveLosses} />
                <KeyValue label="Límites" value={`diario ${pct(cohort.maxDailyLossPct * 100, 0)} · DD ${pct(cohort.maxDrawdownPct * 100, 0)}`} />
                {cohort.status === 'PAUSED' && (
                  <div className="py-2 text-xs text-warning">{pauseReasonLabel(cohort.pauseReason)}</div>
                )}
              </>
            ) : (
              <EmptyState title="Sin cohorte activa" />
            )}
          </CardBody>
        </Card>
      </div>

      {/* Agentes (resumen compacto) */}
      {data.slot && Object.keys(data.slot.assessments).length > 0 && (
        <Card>
          <CardHeader
            title="Agentes en el último ciclo"
            actions={
              <Button size="sm" variant="ghost" onClick={() => onNavigate('agents')}>
                Detalle →
              </Button>
            }
          />
          <CardBody>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
              {(Object.values(data.slot.assessments) as AgentAssessmentView[])
                .filter((a) => !['Supervisor', 'RiskManager'].includes(a.agentName))
                .map((a) => (
                  <div key={a.agentName} className="rounded-md border border-line px-2.5 py-2">
                    <div className="truncate text-xs text-muted">{AGENT_LABEL[a.agentName] || a.agentName}</div>
                    <div
                      className={`tabular text-base font-semibold ${
                        a.confidence === 0 ? 'text-subtle' : a.score > 0 ? 'text-positive' : a.score < 0 ? 'text-negative' : 'text-fg'
                      }`}
                    >
                      {a.confidence === 0 ? 'n/d' : `${a.score > 0 ? '+' : ''}${a.score}`}
                    </div>
                  </div>
                ))}
            </div>
          </CardBody>
        </Card>
      )}
    </div>
  );
};

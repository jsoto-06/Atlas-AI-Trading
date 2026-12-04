import React, { useState } from 'react';
import { AtlasData } from '../hooks/useAtlasData.ts';
import { AgentAssessmentView } from '../types/atlas.ts';
import { AGENT_LABEL, ago, price, usd } from '../format.ts';
import { Badge, Card, CardBody, CardHeader, EmptyState, KeyValue, Table, Td, Th } from '../components/ui.tsx';

interface Props {
  data: AtlasData;
}

const ScoreBar: React.FC<{ score: number; muted?: boolean }> = ({ score, muted }) => {
  const clamped = Math.max(-100, Math.min(100, score));
  const width = Math.abs(clamped) / 2; // 0..50 % de la barra a cada lado del centro
  return (
    <div className="relative h-1.5 w-28 rounded bg-surface-2">
      <div className="absolute left-1/2 top-0 h-full w-px bg-line" />
      {!muted && (
        <div
          className={`absolute top-0 h-full rounded ${clamped >= 0 ? 'bg-positive' : 'bg-negative'}`}
          style={clamped >= 0 ? { left: '50%', width: `${width}%` } : { right: '50%', width: `${width}%` }}
        />
      )}
    </div>
  );
};

export const AgentsView: React.FC<Props> = ({ data }) => {
  const [open, setOpen] = useState<string | null>(null);
  const slot = data.slot;
  const sup = slot?.assessments?.Supervisor;
  const rm = slot?.assessments?.RiskManager;
  const weights: Record<string, number> = sup?.data?.weight_distribution || {};
  const discarded: Array<{ name: string; reason: string }> = sup?.data?.crossExchangeAudit?.discardedAgents || [];

  if (!slot) {
    return (
      <Card>
        <EmptyState title="Sin datos de los agentes">
          El motor publica las evaluaciones al completar un ciclo. Si está parado, arráncalo desde el Resumen.
        </EmptyState>
      </Card>
    );
  }

  const agents = (Object.values(slot.assessments) as AgentAssessmentView[])
    .filter((a) => !['Supervisor', 'RiskManager'].includes(a.agentName))
    .sort((a, b) => (weights[b.agentName] || 0) - (weights[a.agentName] || 0));

  const decision = sup?.data?.final_decision as string | undefined;
  const rmData = rm?.data || {};
  const conf = rmData.confluence_details || {};

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader
            title="Supervisor"
            subtitle={sup ? `Evaluado ${ago(sup.timestamp)}` : 'Sin evaluación'}
            actions={
              sup && (
                <Badge tone={decision === 'BUY' ? 'positive' : decision === 'SELL' ? 'negative' : 'neutral'}>
                  {decision === 'BUY' ? 'Comprar' : decision === 'SELL' ? 'Vender' : 'Esperar'}
                </Badge>
              )
            }
          />
          <CardBody className="space-y-3">
            {sup ? (
              <>
                <div className="divide-y divide-line">
                  <KeyValue label="Puntuación ponderada" value={`${sup.score > 0 ? '+' : ''}${sup.score} (umbral ±25)`} />
                  <KeyValue label="Confianza" value={`${Math.round(sup.confidence * 100)}%`} />
                  <KeyValue label="Agentes considerados" value={Object.keys(weights).length || '—'} />
                </div>
                {sup.justification && <p className="text-xs leading-relaxed text-muted">{sup.justification}</p>}
                {discarded.length > 0 && (
                  <p className="text-xs text-warning">
                    Descartados: {discarded.map((d) => `${AGENT_LABEL[d.name] || d.name} (${d.reason})`).join(', ')}
                  </p>
                )}
              </>
            ) : (
              <p className="text-sm text-muted">Sin evaluación del supervisor.</p>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Gestor de riesgo"
            subtitle={rm ? `Evaluado ${ago(rm.timestamp)}` : 'Sin evaluación'}
            actions={rm && <Badge tone={rmData.safe_to_operate ? 'positive' : 'warning'}>{rmData.safe_to_operate ? 'Aprobado' : 'Bloqueado'}</Badge>}
          />
          <CardBody className="space-y-3">
            {rm ? (
              <>
                {rmData.rejection_reason && <p className="text-sm text-fg">{rmData.rejection_reason}</p>}
                <div className="divide-y divide-line">
                  <KeyValue label="Modo de dimensionado" value={rmData.sizing_mode || '—'} />
                  <KeyValue label="Tamaño aprobado" value={rmData.max_position_size ? usd(rmData.max_position_size) : '—'} />
                  <KeyValue label="Stop loss / take profit" value={rmData.calculated_stop_loss ? `${price(rmData.calculated_stop_loss)} / ${price(rmData.calculated_take_profit)}` : '—'} />
                  <KeyValue label="ATR" value={rmData.atr_value ? usd(rmData.atr_value) : '—'} />
                  <KeyValue
                    label="Filtros (tendencia 1h · ADX · flujo · objetivo neto)"
                    value={
                      Object.keys(conf).length
                        ? [conf.f1_htf_ok, conf.f2_adx_ok, conf.f3_orderflow_ok, conf.f6_net_target_ok].map((ok: boolean) => (ok ? '✓' : '✗')).join(' ')
                        : '—'
                    }
                  />
                </div>
              </>
            ) : (
              <p className="text-sm text-muted">Sin evaluación del gestor de riesgo.</p>
            )}
          </CardBody>
        </Card>
      </div>

      <Card>
        <CardHeader title="Agentes de análisis" subtitle="Puntuación de −100 (bajista) a +100 (alcista) y peso en el consenso. Clic para ver el detalle." />
        <Table
          maxHeight="max-h-[640px]"
          head={
            <tr>
              <Th>Agente</Th>
              <Th>Señal</Th>
              <Th align="right">Puntuación</Th>
              <Th align="right">Confianza</Th>
              <Th align="right">Peso</Th>
              <Th align="right">Actualizado</Th>
            </tr>
          }
        >
          {agents.map((a) => {
            const unavailable = a.confidence === 0;
            const expanded = open === a.agentName;
            return (
              <React.Fragment key={a.agentName}>
                <tr className="cursor-pointer hover:bg-surface-2" onClick={() => setOpen(expanded ? null : a.agentName)}>
                  <Td className="font-medium text-fg">{AGENT_LABEL[a.agentName] || a.agentName}</Td>
                  <Td>
                    <ScoreBar score={a.score} muted={unavailable} />
                  </Td>
                  <Td align="right" className={unavailable ? 'text-subtle' : a.score > 0 ? 'text-positive' : a.score < 0 ? 'text-negative' : ''}>
                    {unavailable ? 'n/d' : `${a.score > 0 ? '+' : ''}${a.score}`}
                  </Td>
                  <Td align="right" className="text-muted">{Math.round(a.confidence * 100)}%</Td>
                  <Td align="right" className="text-muted">{weights[a.agentName] ? `${Math.round(weights[a.agentName] * 100)}%` : '—'}</Td>
                  <Td align="right" className="text-muted">{ago(a.timestamp)}</Td>
                </tr>
                {expanded && (
                  <tr>
                    <td colSpan={6} className="bg-surface-2 px-3 py-3">
                      {a.justification && <p className="mb-2 text-xs leading-relaxed text-fg">{a.justification}</p>}
                      <pre className="max-h-72 overflow-auto rounded border border-line bg-surface p-2 font-mono text-[11px] text-muted">
                        {JSON.stringify(a.data ?? {}, null, 2)}
                      </pre>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </Table>
      </Card>
    </div>
  );
};

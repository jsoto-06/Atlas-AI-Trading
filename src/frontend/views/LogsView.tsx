import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { apiRequest } from '../api.ts';
import { AuditLogRow } from '../types/atlas.ts';
import { dateTime } from '../format.ts';
import { Badge, Button, Card, CardHeader, EmptyState, Segmented, Table, Td, Th } from '../components/ui.tsx';

type Level = 'ALL' | 'ERROR' | 'WARN' | 'INFO';

const LEVEL_TONE: Record<string, 'negative' | 'warning' | 'info' | 'neutral'> = {
  ERROR: 'negative',
  WARN: 'warning',
  WARNING: 'warning',
  INFO: 'info',
};

/** Registro de auditoría del servidor (tabla audit_logs), no eventos del navegador. */
export const LogsView: React.FC<{ token: string }> = ({ token }) => {
  const [rows, setRows] = useState<AuditLogRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [level, setLevel] = useState<Level>('ALL');
  const [hideCycle, setHideCycle] = useState(true);
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    // Con el filtro de trazas activo se pide al servidor que las excluya, para que los 200 eventos sean relevantes.
    const r = await apiRequest<AuditLogRow[]>(`/api/v1/telemetry/logs?limit=200${hideCycle ? '&important=1' : ''}`, token);
    setLoading(false);
    if (r.ok && Array.isArray(r.data)) {
      setRows(r.data);
      setError(null);
    } else {
      setError(r.status === 401 ? 'Token no válido o ausente.' : r.error);
    }
  }, [token, hideCycle]);

  useEffect(() => {
    load();
    const id = setInterval(load, 15000);
    return () => clearInterval(id);
  }, [load]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      const lvl = (r.level || '').toUpperCase();
      if (level !== 'ALL' && !(lvl === level || (level === 'WARN' && lvl === 'WARNING'))) return false;
      // Las trazas rutinarias de cada ciclo (DEBUG y el orquestador) ocultan los eventos relevantes.
      if (hideCycle && (lvl === 'DEBUG' || r.agentName === 'Orchestrator')) return false;
      if (q && !`${r.agentName} ${r.message}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [rows, level, hideCycle, query]);

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(filtered, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `atlas_registro_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Card>
      <CardHeader
        title="Registro del servidor"
        subtitle="Últimos 200 eventos de auditoría · se actualiza cada 15 s"
        actions={
          <>
            <Button size="sm" onClick={load} disabled={loading}>
              {loading ? 'Cargando…' : 'Actualizar'}
            </Button>
            <Button size="sm" onClick={exportJson} disabled={filtered.length === 0}>
              Exportar JSON
            </Button>
          </>
        }
      />
      <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
        <Segmented
          value={level}
          onChange={setLevel}
          options={[
            { value: 'ALL', label: 'Todos' },
            { value: 'ERROR', label: 'Errores' },
            { value: 'WARN', label: 'Avisos' },
            { value: 'INFO', label: 'Info' },
          ]}
        />
        <label className="flex items-center gap-2 text-xs text-muted">
          <input type="checkbox" checked={hideCycle} onChange={(e) => setHideCycle(e.target.checked)} className="accent-[var(--c-accent)]" />
          Ocultar trazas de cada ciclo
        </label>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Buscar…"
          className="h-8 min-w-[200px] flex-1 rounded-md border border-line bg-surface px-2.5 text-sm text-fg placeholder:text-subtle focus:border-accent focus:outline-none"
        />
      </div>
      {error ? (
        <EmptyState title="No se pudo cargar el registro">{error}</EmptyState>
      ) : filtered.length === 0 ? (
        <EmptyState title="Sin eventos para este filtro" />
      ) : (
        <Table
          maxHeight="max-h-[640px]"
          head={
            <tr>
              <Th>Fecha</Th>
              <Th>Nivel</Th>
              <Th>Origen</Th>
              <Th>Mensaje</Th>
            </tr>
          }
        >
          {filtered.map((r) => (
            <tr key={r.id} className="hover:bg-surface-2">
              <Td className="whitespace-nowrap text-muted">{dateTime(r.timestamp)}</Td>
              <Td>
                <Badge tone={LEVEL_TONE[(r.level || '').toUpperCase()] || 'neutral'}>{r.level}</Badge>
              </Td>
              <Td className="whitespace-nowrap text-muted">{r.agentName}</Td>
              <Td wrap className="min-w-[320px] break-words text-fg">{r.message}</Td>
            </tr>
          ))}
        </Table>
      )}
    </Card>
  );
};

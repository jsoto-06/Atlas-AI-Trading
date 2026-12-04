import React, { useEffect, useState } from 'react';
import { apiRequest } from '../api.ts';
import { ApiConfigState } from '../../types.ts';
import { Badge, Button, Card, CardBody, CardHeader, Notice, Segmented } from '../components/ui.tsx';

interface Props {
  token: string;
  onTokenChange: (token: string) => void;
  unauthorized: boolean;
  onSaved: () => void;
}

const EMPTY_CONFIG: ApiConfigState = {
  activeExchange: 'kraken',
  apiKey: '',
  apiSecret: '',
  passphrase: '',
  modoReal: false,
  krakenApiKey: '',
  krakenApiSecret: '',
  krakenModoReal: false,
  hyperliquidPrivateKey: '',
  hyperliquidModoReal: false,
};

const EXCHANGES: Array<{ value: ApiConfigState['activeExchange']; label: string }> = [
  { value: 'kraken', label: 'Kraken Futures' },
  { value: 'bitget', label: 'Bitget Futures' },
  { value: 'hyperliquid', label: 'Hyperliquid' },
];

const Field: React.FC<{
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  hint?: string;
}> = ({ label, value, onChange, placeholder, hint }) => {
  const [show, setShow] = useState(false);
  return (
    <label className="block space-y-1">
      <span className="text-xs text-muted">{label}</span>
      <div className="flex gap-2">
        <input
          type={show ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          className="h-9 min-w-0 flex-1 rounded-md border border-line bg-surface px-2.5 font-mono text-sm text-fg placeholder:text-subtle focus:border-accent focus:outline-none"
        />
        <Button type="button" size="md" variant="secondary" onClick={() => setShow((s) => !s)}>
          {show ? 'Ocultar' : 'Mostrar'}
        </Button>
      </div>
      {hint && <span className="block text-xs text-subtle">{hint}</span>}
    </label>
  );
};

const ModeSwitch: React.FC<{ real: boolean; onChange: (real: boolean) => void; realLabel: string; demoLabel: string }> = ({
  real,
  onChange,
  realLabel,
  demoLabel,
}) => (
  <div className="flex items-center justify-between gap-3 rounded-md border border-line px-3 py-2.5">
    <div>
      <div className="text-sm font-medium text-fg">Modo</div>
      <div className="text-xs text-muted">{real ? realLabel : demoLabel}</div>
    </div>
    <Segmented
      value={real ? 'real' : 'demo'}
      onChange={(v) => onChange(v === 'real')}
      options={[
        { value: 'demo', label: 'Simulación' },
        { value: 'real', label: 'Real' },
      ]}
    />
  </div>
);

export const SettingsView: React.FC<Props> = ({ token, onTokenChange, unauthorized, onSaved }) => {
  const [tokenDraft, setTokenDraft] = useState(token);
  const [config, setConfig] = useState<ApiConfigState>(EMPTY_CONFIG);
  const [loaded, setLoaded] = useState<ApiConfigState | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => setTokenDraft(token), [token]);

  useEffect(() => {
    if (!token) return;
    apiRequest<ApiConfigState>('/api/v1/telemetry/config', token).then((r) => {
      if (r.ok && r.data) {
        const c = { ...EMPTY_CONFIG, ...r.data };
        setConfig(c);
        setLoaded(c);
      }
    });
  }, [token]);

  const set = <K extends keyof ApiConfigState>(k: K, v: ApiConfigState[K]) => setConfig((c) => ({ ...c, [k]: v }));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loaded) return;
    const changes: string[] = [];
    if (config.activeExchange !== loaded.activeExchange) changes.push(`Cambiar el exchange activo a ${config.activeExchange}.`);
    if (config.krakenModoReal && !loaded.krakenModoReal) changes.push('Activar el modo REAL en Kraken.');
    if (config.modoReal && !loaded.modoReal) changes.push('Activar el modo REAL en Bitget.');
    if (config.hyperliquidModoReal && !loaded.hyperliquidModoReal) changes.push('Activar el modo REAL (mainnet) en Hyperliquid.');
    if (changes.length && !window.confirm(`Vas a:\n\n- ${changes.join('\n- ')}\n\nSe aplica en caliente y se guarda en .env. ¿Confirmas?`)) {
      return;
    }
    setSaving(true);
    setMessage(null);
    const r = await apiRequest<any>('/api/v1/telemetry/config', token, { method: 'POST', body: config });
    setSaving(false);
    if (r.ok) {
      setMessage({ ok: true, text: r.data?.mensaje || 'Configuración guardada.' });
      setLoaded(config);
      onSaved();
    } else {
      setMessage({ ok: false, text: r.status === 401 ? 'Token no válido.' : r.data?.message || r.error || 'Error al guardar.' });
    }
  };

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Card>
        <CardHeader title="Acceso" subtitle="El token se guarda sólo en este navegador." />
        <CardBody className="space-y-3">
          {unauthorized && token && <Notice tone="negative" title="El servidor rechazó el token actual" />}
          <Field
            label="Token de administración (ADMIN_API_TOKEN) o de sólo lectura (TELEMETRY_READ_TOKEN)"
            value={tokenDraft}
            onChange={setTokenDraft}
            placeholder="Pega aquí el token"
          />
          <div className="flex gap-2">
            <Button variant="primary" onClick={() => onTokenChange(tokenDraft.trim())} disabled={tokenDraft.trim() === token}>
              Guardar token
            </Button>
            {token && (
              <Button
                variant="ghost"
                onClick={() => {
                  setTokenDraft('');
                  onTokenChange('');
                }}
              >
                Olvidar token
              </Button>
            )}
          </div>
        </CardBody>
      </Card>

      {token && loaded && (
        <form onSubmit={save}>
          <Card>
            <CardHeader
              title="Exchange y credenciales"
              subtitle="Las claves guardadas se muestran enmascaradas; deja un campo como está para no cambiarlo."
              actions={<Badge tone="accent">Activo: {EXCHANGES.find((e) => e.value === loaded.activeExchange)?.label}</Badge>}
            />
            <CardBody className="space-y-5">
              <div className="space-y-1">
                <div className="text-xs text-muted">Exchange activo</div>
                <Segmented value={config.activeExchange} onChange={(v) => set('activeExchange', v)} options={EXCHANGES} />
              </div>

              <div className="space-y-3">
                <h3 className="text-sm font-semibold text-fg">Kraken Futures</h3>
                <Field label="API key" value={config.krakenApiKey} onChange={(v) => set('krakenApiKey', v)} />
                <Field label="Clave privada (Base64)" value={config.krakenApiSecret} onChange={(v) => set('krakenApiSecret', v)} />
                <ModeSwitch
                  real={config.krakenModoReal}
                  onChange={(v) => set('krakenModoReal', v)}
                  realLabel="futures.kraken.com — dinero real"
                  demoLabel="Simulación local con precios reales de Kraken"
                />
              </div>

              <div className="space-y-3 border-t border-line pt-5">
                <h3 className="text-sm font-semibold text-fg">Bitget Futures</h3>
                <Field label="API key" value={config.apiKey} onChange={(v) => set('apiKey', v)} />
                <Field label="Secret" value={config.apiSecret} onChange={(v) => set('apiSecret', v)} />
                <Field label="Passphrase" value={config.passphrase} onChange={(v) => set('passphrase', v)} />
                <ModeSwitch real={config.modoReal} onChange={(v) => set('modoReal', v)} realLabel="Bitget — dinero real" demoLabel="Sandbox de Bitget" />
              </div>

              <div className="space-y-3 border-t border-line pt-5">
                <h3 className="text-sm font-semibold text-fg">Hyperliquid</h3>
                <Field
                  label="Clave privada de la wallet (0x…)"
                  value={config.hyperliquidPrivateKey || ''}
                  onChange={(v) => set('hyperliquidPrivateKey', v)}
                  hint="Usa una agent wallet con permisos limitados, nunca la clave de tu wallet principal."
                />
                <ModeSwitch
                  real={!!config.hyperliquidModoReal}
                  onChange={(v) => set('hyperliquidModoReal', v)}
                  realLabel="Mainnet — dinero real"
                  demoLabel="Testnet"
                />
              </div>

              {message && (
                <Notice tone={message.ok ? 'positive' : 'negative'} title={message.text} />
              )}
              <div className="flex justify-end">
                <Button type="submit" variant="primary" disabled={saving}>
                  {saving ? 'Guardando…' : 'Guardar configuración'}
                </Button>
              </div>
            </CardBody>
          </Card>
        </form>
      )}
    </div>
  );
};

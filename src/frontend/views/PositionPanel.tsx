import React, { useState } from 'react';
import { PositionInfo } from '../types/atlas.ts';
import { closePosition } from '../actions.ts';
import { price, signedUsd, usd } from '../format.ts';
import { Badge, Button, Card, CardBody, CardHeader, Stat } from '../components/ui.tsx';

interface Props {
  position: PositionInfo;
  marketPrice: number | null;
  token: string;
  isReal: boolean;
  exchangeName: string;
  onChanged: () => void;
}

const PROTECTION: Record<string, { label: string; tone: 'positive' | 'warning' | 'negative' }> = {
  PROTECTED: { label: 'SL y TP activos en el exchange', tone: 'positive' },
  PARTIALLY_PROTECTED: { label: 'Protección parcial', tone: 'warning' },
  UNPROTECTED: { label: 'Sin protección confirmada', tone: 'negative' },
  UNKNOWN: { label: 'Protección no verificable', tone: 'negative' },
};

export const PositionPanel: React.FC<Props> = ({ position, marketPrice, token, isReal, exchangeName, onChanged }) => {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const protection = PROTECTION[position.protectionStatus] || { label: position.protectionStatus, tone: 'warning' as const };
  const isLong = position.side === 'LONG';

  const distance = (level: number | null) => {
    if (!level || !marketPrice) return null;
    return ((level - marketPrice) / marketPrice) * 100;
  };
  const slDist = distance(position.stopLoss);
  const tpDist = distance(position.takeProfit);

  return (
    <Card>
      <CardHeader
        title={`Posición abierta · ${position.symbol}`}
        subtitle={`${exchangeName} · ${position.leverage}x`}
        actions={
          <>
            <Badge tone={protection.tone}>{protection.label}</Badge>
            <Button
              size="sm"
              variant="danger"
              disabled={busy || !token}
              onClick={async () => {
                setBusy(true);
                const r = await closePosition(token, { symbol: position.symbol, isReal, exchange: exchangeName });
                setMessage({ ok: r.ok, text: r.message });
                setBusy(false);
                onChanged();
              }}
            >
              Cerrar a mercado
            </Button>
          </>
        }
      />
      <CardBody>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
          <Stat label="Lado" value={isLong ? 'Larga' : 'Corta'} tone={isLong ? 'positive' : 'negative'} />
          <Stat label="Tamaño" value={`${position.quantity} ${position.symbol.split('/')[0]}`} hint={position.notionalUsd ? `≈ ${usd(position.notionalUsd)}` : undefined} />
          <Stat label="Entrada" value={price(position.entryPrice)} hint={marketPrice ? `Mercado ${price(marketPrice)}` : undefined} />
          <Stat
            label="PnL no realizado"
            value={signedUsd(position.unrealizedPnl, 4)}
            tone={position.unrealizedPnl >= 0 ? 'positive' : 'negative'}
          />
          <Stat
            label="Stop loss"
            value={price(position.stopLoss)}
            tone="negative"
            hint={slDist === null ? undefined : `${slDist > 0 ? '+' : ''}${slDist.toFixed(2)}% del precio`}
          />
          <Stat
            label="Take profit"
            value={price(position.takeProfit)}
            tone="positive"
            hint={tpDist === null ? undefined : `${tpDist > 0 ? '+' : ''}${tpDist.toFixed(2)}% del precio`}
          />
        </div>
        {message && <p className={`mt-3 text-xs ${message.ok ? 'text-positive' : 'text-negative'}`}>{message.text}</p>}
      </CardBody>
    </Card>
  );
};

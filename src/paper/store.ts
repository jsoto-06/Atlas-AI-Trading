/**
 * Almacenamiento aislado por variante: <dataDir>/<variante>/{events.jsonl, trades.jsonl, state.json}.
 * Ficheros propios del proceso PAPER; nunca toca PostgreSQL ni datos del bot real.
 * state.json se escribe de forma atómica (fichero temporal + rename) para sobrevivir a reinicios.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ClosedTrade, EngineEvent, VariantState } from './variant-engine.ts';

export class VariantStore {
  readonly dir: string;
  constructor(dataDir: string, variant: string) {
    this.dir = path.join(dataDir, variant);
    fs.mkdirSync(this.dir, { recursive: true });
  }
  appendEvent(e: EngineEvent): void {
    fs.appendFileSync(path.join(this.dir, 'events.jsonl'), JSON.stringify(e) + '\n');
    if (e.type === 'TRADE') fs.appendFileSync(path.join(this.dir, 'trades.jsonl'), JSON.stringify(e.trade) + '\n');
  }
  saveState(s: VariantState): void {
    const file = path.join(this.dir, 'state.json');
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s));
    fs.renameSync(tmp, file);
  }
  loadState(): VariantState | null {
    const file = path.join(this.dir, 'state.json');
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  loadTrades(): ClosedTrade[] {
    const file = path.join(this.dir, 'trades.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }
}

export function appendLog(dataDir: string, entry: Record<string, unknown>): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.appendFileSync(path.join(dataDir, 'runner.jsonl'), JSON.stringify({ ts: Date.now(), ...entry }) + '\n');
}

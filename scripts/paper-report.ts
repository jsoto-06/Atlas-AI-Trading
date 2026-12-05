/**
 * Informe del experimento PAPER (solo lee los ficheros de ./paper-data).
 *   npx tsx scripts/paper-report.ts [dataDir]
 */
import { PAPER, VARIANTS } from '../src/paper/config.ts';
import { metricsBySide } from '../src/paper/metrics.ts';
import { VariantStore } from '../src/paper/store.ts';

const dataDir = process.argv[2] || process.env.PAPER_DATA_DIR || './paper-data';
const out: Record<string, unknown> = { generatedAt: new Date().toISOString(), capitalUsd: PAPER.initialCapitalUsd, riskPct: PAPER.riskPct };
for (const v of VARIANTS) {
  const store = new VariantStore(dataDir, v.id);
  const state = store.loadState();
  out[v.id] = {
    description: v.description,
    equityUsd: state?.equityUsd ?? PAPER.initialCapitalUsd,
    openPosition: state?.position ? { side: state.position.side, entry: state.position.entryPrice, stopLoss: state.position.stopLoss, takeProfit: state.position.takeProfit } : null,
    metrics: metricsBySide(store.loadTrades(), PAPER.initialCapitalUsd),
  };
}
console.log(JSON.stringify(out, null, 2));

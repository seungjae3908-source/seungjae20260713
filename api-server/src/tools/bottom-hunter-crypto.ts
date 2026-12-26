/**
 * Bottom Hunter CRYPTO ULTIMATE CLI.
 *
 * 예)
 *  node scripts/bottom-hunter-crypto.mjs --market=SPOT --collect --symbols=20 --flow-symbols=10   (드라이런)
 *  node scripts/bottom-hunter-crypto.mjs --market=ALL --live                                      (실발송: ENV 활성 시)
 *  node scripts/bottom-hunter-crypto.mjs --set-paper-capital=SPOT:1000000,FUTURES:1000000 --confirm=SET_CRYPTO_PAPER_CAPITAL
 *  node scripts/bottom-hunter-crypto.mjs --preview-report --market=SPOT
 *  node scripts/bottom-hunter-crypto.mjs --overview
 *
 * - 기본은 드라이런(--live 없으면 발송하지 않음). 실제 발송은 BOTTOM_HUNTER_CRYPTO_TELEGRAM_ENABLED==='true' 필요.
 * - 공개 GET 조회만 수행한다. 주문·취소·정정·이체·출금 API 없음(executionAuthority=NONE).
 */
import { CRYPTO_MARKETS, type CryptoMarket, type CryptoTimeframe } from '../services/bottom-hunter/crypto/crypto-config';
import {
  buildCryptoOverview, previewCryptoReport, runCryptoMarketTick,
} from '../services/bottom-hunter/crypto/crypto-cycle';
import { PAPER_CAPITAL_CONFIRMATION, setPaperCapital } from '../services/bottom-hunter/crypto/crypto-paper';

function flag(name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = process.argv.slice(2).find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}
function has(name: string): boolean { return process.argv.slice(2).includes(`--${name}`); }

function parseMarkets(): CryptoMarket[] {
  const raw = (flag('market') ?? 'ALL').toUpperCase();
  if (raw === 'ALL') return [...CRYPTO_MARKETS];
  if (raw === 'SPOT' || raw === 'FUTURES') return [raw];
  throw new Error(`INVALID_MARKET:${raw}`);
}
function parsePages(): Partial<Record<CryptoTimeframe, number>> | undefined {
  const raw = flag('candle-pages');
  if (!raw) return undefined;
  const out: Partial<Record<CryptoTimeframe, number>> = {};
  for (const part of raw.split(',')) {
    const [tf, n] = part.split(':');
    if (tf && n && Number.isFinite(Number(n))) out[tf as CryptoTimeframe] = Number(n);
  }
  return out;
}

async function main(): Promise<void> {
  const nowMs = flag('now') ? Date.parse(flag('now') as string) : Date.now();
  if (!Number.isFinite(nowMs)) throw new Error('INVALID_NOW');
  const stateDir = flag('state-dir');
  const dataRoot = flag('data-root');
  const dryRun = !has('live');

  // 초기 자본 설정(운영자 명시)
  if (flag('set-paper-capital')) {
    const confirm = flag('confirm') ?? '';
    if (confirm !== PAPER_CAPITAL_CONFIRMATION) throw new Error('PAPER_CAPITAL_CONFIRMATION_REQUIRED');
    const source = flag('capital-source') ?? 'operator-explicit-setting';
    const by = flag('configured-by') ?? 'operator';
    const results: Record<string, unknown> = {};
    for (const part of (flag('set-paper-capital') as string).split(',')) {
      const [market, amount] = part.split(':');
      if ((market !== 'SPOT' && market !== 'FUTURES') || !Number.isFinite(Number(amount))) throw new Error(`INVALID_CAPITAL_SPEC:${part}`);
      results[market] = await setPaperCapital({
        stateDir: stateDir ?? (await import('../services/bottom-hunter/crypto/crypto-data')).resolveCryptoStateDir(),
        market, initialCapital: Number(amount), capitalSource: source, configuredBy: by, confirm, nowMs,
      });
    }
    console.log(JSON.stringify({ status: 'PAPER_CAPITAL_SET', results, executionAuthority: 'NONE' }, null, 2));
    return;
  }

  if (has('overview')) {
    const overview = await buildCryptoOverview({ stateDir, dataRoot, nowMs });
    console.log(JSON.stringify({
      generatedAt: overview.generatedAt,
      markets: Object.fromEntries(Object.entries(overview.markets).map(([m, v]) => [m, {
        universe: v.universe, signals: v.signals, lastScanAt: v.lastScanAt,
        paper: v.paper, openPositions: v.openPositions, closedTrades: v.closedTrades,
      }])),
      reportDueDate: overview.reportDueDate, executionAuthority: 'NONE',
    }, null, 2));
    return;
  }

  if (has('preview-report')) {
    const market = parseMarkets()[0];
    const preview = await previewCryptoReport({ market, reportDate: flag('report-date'), stateDir, nowMs });
    console.log(preview.text);
    return;
  }

  const markets = parseMarkets();
  const results = [];
  for (const market of markets) {
    const tick = await runCryptoMarketTick({
      market, nowMs, dataRoot, stateDir, dryRun,
      collect: has('collect'),
      symbolsPerMarket: flag('symbols') ? Number(flag('symbols')) : undefined,
      flowSymbolsPerMarket: flag('flow-symbols') ? Number(flag('flow-symbols')) : undefined,
      symbolLimit: flag('symbol-limit') ? Number(flag('symbol-limit')) : undefined,
      candlePages: parsePages(),
      forceReport: has('force-report'),
      reportDate: flag('report-date'),
    });
    results.push({
      market: tick.market, status: tick.status, heldBy: tick.heldBy, runId: tick.runId,
      collectSummary: tick.collectSummary,
      scan: tick.scan ? {
        universeEvaluated: tick.scan.universeEvaluated, liquidityPassed: tick.scan.liquidityPassed,
        scanned: tick.scan.scanned, dataIncomplete: tick.scan.dataIncomplete,
        signalsCreated: tick.scan.signalsCreated, byStrategy: tick.scan.byStrategy,
        incompleteSample: tick.scan.incompleteSymbols.slice(0, 3),
        errors: tick.scan.errors.slice(0, 3),
      } : undefined,
      paper: tick.paper,
      deliveries: tick.deliveries.map((d) => ({ status: d.status, errorCode: d.errorCode, dedupeKey: d.dedupeKey })),
      exitDeliveries: tick.exitDeliveries.map((d) => ({ status: d.status, errorCode: d.errorCode })),
      report: tick.report ? { reportId: tick.report.reportId, status: tick.report.status, errorCode: tick.report.errorCode } : null,
      errors: tick.errors, executionAuthority: tick.executionAuthority,
    });
  }
  console.log(JSON.stringify({ mode: dryRun ? 'DRY_RUN' : 'LIVE', markets: results, executionAuthority: 'NONE' }, null, 2));
}

main().catch((error) => {
  console.error(JSON.stringify({ status: 'FAILED', error: error instanceof Error ? error.message.slice(0, 200) : 'UNKNOWN', executionAuthority: 'NONE' }));
  process.exitCode = 1;
});

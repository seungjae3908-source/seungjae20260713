/**
 * Bottom Hunter CRYPTO ULTIMATE 스케줄러 CLI.
 *
 * 예)
 *  node scripts/bottom-hunter-crypto-scheduler.mjs --once                    (드라이런 1회)
 *  node scripts/bottom-hunter-crypto-scheduler.mjs --once --live --no-collect (실발송 게이트: ENV 필요)
 *  node scripts/bottom-hunter-crypto-scheduler.mjs --tick-ms=300000          (상주, 기본 드라이런)
 *
 * - 기본은 드라이런(--live 없으면 텔레그램 발송 없음).
 * - 공개 GET 조회만 수행한다(주문·취소·정정·이체·출금 없음, executionAuthority=NONE).
 */
import { CRYPTO_MARKETS, type CryptoMarket } from '../services/bottom-hunter/crypto/crypto-config';
import {
  runCryptoSchedulerLoop, runCryptoSchedulerTick,
} from '../services/bottom-hunter/crypto/crypto-scheduler';

function flag(name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = process.argv.slice(2).find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}
function has(name: string): boolean { return process.argv.slice(2).includes(`--${name}`); }
function numFlag(name: string): number | undefined {
  const raw = flag(name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function parseMarkets(): CryptoMarket[] {
  const raw = (flag('market') ?? 'ALL').toUpperCase();
  if (raw === 'ALL') return [...CRYPTO_MARKETS];
  if (raw === 'SPOT' || raw === 'FUTURES') return [raw];
  throw new Error(`INVALID_MARKET:${raw}`);
}

function parsePages(): Partial<Record<'1D' | '4H' | '60m' | '15m' | '5m', number>> | undefined {
  const raw = flag('candle-pages');
  if (!raw) return undefined;
  const out: Partial<Record<'1D' | '4H' | '60m' | '15m' | '5m', number>> = {};
  for (const part of raw.split(',')) {
    const [tf, n] = part.split(':');
    if (tf && n && Number.isFinite(Number(n))) out[tf as '1D' | '4H' | '60m' | '15m' | '5m'] = Number(n);
  }
  return out;
}

async function main(): Promise<void> {
  const nowMs = flag('now') ? Date.parse(flag('now') as string) : undefined;
  if (flag('now') && !Number.isFinite(nowMs)) throw new Error('INVALID_NOW');
  const dryRun = !has('live');
  const options = {
    markets: parseMarkets(),
    stateDir: flag('state-dir'),
    dataRoot: flag('data-root'),
    dryRun,
    collect: !has('no-collect'),
    nowMs,
    forceReport: has('force-report'),
    reportDate: flag('report-date'),
    signalsPerOpts: {
      symbolsPerMarket: numFlag('symbols'),
      flowSymbolsPerMarket: numFlag('flow-symbols'),
      symbolLimit: numFlag('symbol-limit'),
      candlePages: parsePages(),
    },
  } as const;

  if (has('once')) {
    const result = await runCryptoSchedulerTick(options);
    console.log(JSON.stringify({
      ...result,
      markets: Object.fromEntries(Object.entries(result.markets).map(([m, t]) => [m, {
        runId: t.runId, status: t.status,
        signalsCreated: t.scan?.signalsCreated ?? null,
        dataIncomplete: t.scan?.dataIncomplete ?? null,
        paper: t.paper ?? null,
        deliveries: t.deliveries.length, report: t.report?.status ?? null,
        errors: t.errors,
      }])),
    }, null, 2));
    return;
  }

  await runCryptoSchedulerLoop({
    ...options,
    tickMs: numFlag('tick-ms') ?? 5 * 60_000,
    onLog: (line) => process.stdout.write(`${line}\n`),
  });
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'SCHEDULER_FAILED'}\n`);
  process.exitCode = 1;
});

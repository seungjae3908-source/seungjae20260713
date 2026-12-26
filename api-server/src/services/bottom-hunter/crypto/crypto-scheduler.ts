/**
 * Bottom Hunter CRYPTO ULTIMATE — 코인 전용 스케줄러(모의매매 전용, executionAuthority=NONE).
 *
 * - SPOT/FUTURES 는 24시간 시장이므로 기본 5분 틱으로 수집→스캔→모의매매→텔레그램→일일 보고서를 반복한다.
 * - flow(체결 방향) 봉은 연속 폴링으로만 FULL 이 되므로 매 틱 수집(collect)을 기본으로 한다.
 * - 중복 사이클 방지는 사이클 잠금(cycle.lock, O_EXCL)이 담당하고, 스케줄러는 시장별 순차 실행만 한다.
 * - 재시작 복구: 상태 파일(crypto-scheduler-state.json)의 pid/started_at/이력은 보존되고 restart_count 가 증가한다.
 *   미처리 5m 봉은 모의매매 엔진의 last_processed_bar 로 따라잡으므로 데이터 손실이 없다.
 * - 실제 텔레그램 발송은 dryRun=false + BOTTOM_HUNTER_CRYPTO_TELEGRAM_ENABLED==='true' 일 때만 발생한다.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CRYPTO_MARKETS, type CryptoMarket } from './crypto-config';
import { readJsonFile, resolveCryptoStateDir, writeJsonAtomic } from './crypto-data';
import { runCryptoMarketTick, type CryptoTickOptions, type CryptoTickResult } from './crypto-cycle';

export const CRYPTO_SCHEDULER_VERSION = 'cu-scheduler-v1';

export interface CryptoSchedulerMarketRecord {
  at: number;
  at_kst: string;
  status: string;
  heldBy?: string;
  signalsCreated: number | null;
  dataIncomplete: number | null;
  entriesFilled: number | null;
  exits: number | null;
  reportStatus: string | null;
  errors: string[];
}

export interface CryptoSchedulerState {
  version: 1;
  pid: number | null;
  started_at: number | null;
  started_at_kst: string | null;
  last_tick_at: number | null;
  last_tick_at_kst: string | null;
  tick_count: number;
  restart_count: number;
  dry_run: boolean;
  last_by_market: Partial<Record<CryptoMarket, CryptoSchedulerMarketRecord>>;
  executionAuthority: 'NONE';
}

export interface CryptoSchedulerOptions {
  markets?: readonly CryptoMarket[];
  stateDir?: string;
  dataRoot?: string;
  dryRun?: boolean;
  collect?: boolean;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
  signalsPerOpts?: Pick<CryptoTickOptions, 'symbolsPerMarket' | 'flowSymbolsPerMarket' | 'symbolLimit' | 'candlePages' | 'fetchJson' | 'sender' | 'resolveChatId'>;
  forceReport?: boolean;
  reportDate?: string;
  /** 같은 시각(ms) 재실행 방지용 최소 간격. 기본 1000ms. */
  minGapMs?: number;
}

export interface CryptoSchedulerTickResult {
  at: number;
  at_kst: string;
  tickCount: number;
  restartCount: number;
  dryRun: boolean;
  skippedDuplicate: boolean;
  markets: Partial<Record<CryptoMarket, CryptoTickResult>>;
  errors: string[];
  executionAuthority: 'NONE';
}

export function cryptoSchedulerStatePath(stateDir: string): string {
  return path.join(stateDir, 'crypto-scheduler-state.json');
}
export function cryptoSchedulerRunsPath(stateDir: string): string {
  return path.join(stateDir, 'scheduler-runs.jsonl');
}

function kstIso(ms: number): string {
  return new Date(ms + 9 * 3600_000).toISOString().replace('Z', '+09:00');
}
function errorCodeOf(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 120);
  return 'UNKNOWN_ERROR';
}

export async function readCryptoSchedulerState(stateDir: string): Promise<CryptoSchedulerState | null> {
  return await readJsonFile<CryptoSchedulerState>(cryptoSchedulerStatePath(stateDir));
}

/**
 * 1회 스케줄러 틱: 지정 시장을 순차 실행하고 상태/이력을 남긴다.
 * - 이전 상태가 있으면(재시작) restart_count 를 올리고 마지막 틱 시각·시장별 결과를 보존한다.
 * - 같은 시각(또는 minGapMs 이내) 중복 틱은 실행하지 않고 skippedDuplicate 로 반환한다.
 */
export async function runCryptoSchedulerTick(options: CryptoSchedulerOptions = {}): Promise<CryptoSchedulerTickResult> {
  const stateDir = options.stateDir ?? resolveCryptoStateDir();
  const nowMs = options.nowMs ?? Date.now();
  const dryRun = options.dryRun !== false;
  const markets = options.markets && options.markets.length ? [...options.markets] : [...CRYPTO_MARKETS];
  const minGapMs = Math.max(0, options.minGapMs ?? 1_000);
  const previous = await readCryptoSchedulerState(stateDir);
  const base: CryptoSchedulerState = previous ?? {
    version: 1, pid: null, started_at: null, started_at_kst: null,
    last_tick_at: null, last_tick_at_kst: null,
    tick_count: 0, restart_count: 0, dry_run: true, last_by_market: {},
    executionAuthority: 'NONE',
  };
  const isRestart = previous !== null && previous.started_at !== null && previous.pid !== process.pid;

  if (previous && previous.last_tick_at !== null && Math.abs(nowMs - previous.last_tick_at) < minGapMs) {
    return {
      at: nowMs, at_kst: kstIso(nowMs), tickCount: base.tick_count,
      restartCount: base.restart_count, dryRun, skippedDuplicate: true,
      markets: {}, errors: [], executionAuthority: 'NONE',
    };
  }

  const next: CryptoSchedulerState = {
    ...base,
    pid: process.pid,
    started_at: base.started_at ?? nowMs,
    started_at_kst: base.started_at_kst ?? kstIso(base.started_at ?? nowMs),
    last_tick_at: nowMs,
    last_tick_at_kst: kstIso(nowMs),
    tick_count: base.tick_count + 1,
    restart_count: base.restart_count + (isRestart ? 1 : 0),
    dry_run: dryRun,
    last_by_market: { ...base.last_by_market },
    executionAuthority: 'NONE',
  };
  await fsp.mkdir(stateDir, { recursive: true });
  await writeJsonAtomic(cryptoSchedulerStatePath(stateDir), next);

  const results: Partial<Record<CryptoMarket, CryptoTickResult>> = {};
  const errors: string[] = [];
  const extra = options.signalsPerOpts ?? {};
  for (const market of markets) {
    try {
      const tick = await runCryptoMarketTick({
        market,
        nowMs,
        dataRoot: options.dataRoot,
        stateDir,
        dryRun,
        env: options.env,
        collect: options.collect !== false,
        forceReport: options.forceReport,
        reportDate: options.reportDate,
        ...extra,
      });
      results[market] = tick;
      if (tick.errors.length) errors.push(`${market}:${tick.errors.join(',')}`);
      next.last_by_market[market] = {
        at: nowMs, at_kst: kstIso(nowMs), status: tick.status, heldBy: tick.heldBy,
        signalsCreated: tick.scan?.signalsCreated ?? null,
        dataIncomplete: tick.scan?.dataIncomplete ?? null,
        entriesFilled: tick.paper?.entriesFilled ?? null,
        exits: tick.paper?.exits ?? null,
        reportStatus: tick.report?.status ?? null,
        errors: [...tick.errors],
      };
    } catch (error) {
      const code = `TICK_FAILED:${errorCodeOf(error)}`;
      errors.push(`${market}:${code}`);
      next.last_by_market[market] = {
        at: nowMs, at_kst: kstIso(nowMs), status: 'TICK_FAILED',
        signalsCreated: null, dataIncomplete: null, entriesFilled: null, exits: null,
        reportStatus: null, errors: [code],
      };
    }
  }
  await writeJsonAtomic(cryptoSchedulerStatePath(stateDir), next);
  await fsp.appendFile(cryptoSchedulerRunsPath(stateDir), `${JSON.stringify({
    version: CRYPTO_SCHEDULER_VERSION, at: new Date(nowMs).toISOString(), at_kst: kstIso(nowMs),
    tick_count: next.tick_count, restart_count: next.restart_count, dry_run: dryRun,
    markets: Object.fromEntries(Object.entries(next.last_by_market).map(([m, r]) => [m, r])),
    errors, executionAuthority: 'NONE',
  })}\n`, 'utf8');

  return {
    at: nowMs, at_kst: kstIso(nowMs), tickCount: next.tick_count, restartCount: next.restart_count,
    dryRun, skippedDuplicate: false, markets: results, errors, executionAuthority: 'NONE',
  };
}

export interface CryptoSchedulerLoopOptions extends CryptoSchedulerOptions {
  /** 기본 5분, 최소 60초 */
  tickMs?: number;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
  onTick?: (result: CryptoSchedulerTickResult) => void;
}

/** 상주 루프. SIGTERM/SIGINT 로 정상 종료하며 상태 파일은 유지된다(재시작 복구 근거). */
export async function runCryptoSchedulerLoop(options: CryptoSchedulerLoopOptions = {}): Promise<void> {
  const tickMs = Math.max(60_000, options.tickMs ?? 5 * 60_000);
  const log = options.onLog ?? ((line: string) => process.stdout.write(`${line}\n`));
  let stopped = false;
  const stop = () => { stopped = true; };
  if (options.signal) {
    if (options.signal.aborted) stopped = true;
    options.signal.addEventListener('abort', stop, { once: true });
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);

  log(`[cu-scheduler] start tickMs=${tickMs} dryRun=${options.dryRun !== false} markets=${(options.markets ?? CRYPTO_MARKETS).join(',')} executionAuthority=NONE`);
  while (!stopped) {
    const started = Date.now();
    try {
      const result = await runCryptoSchedulerTick({ ...options, nowMs: options.nowMs ?? started });
      options.onTick?.(result);
      const summary = Object.entries(result.markets).map(([m, t]) =>
        `${m}:${t.status}${t.scan ? `/${t.scan.signalsCreated}신호/${t.scan.dataIncomplete}미완` : ''}${t.paper ? `/진입${t.paper.entriesFilled}/청산${t.paper.exits}` : ''}`,
      ).join(' ');
      log(`[cu-scheduler] tick#${result.tickCount} ${result.at_kst} ${result.skippedDuplicate ? 'SKIPPED_DUPLICATE' : summary || 'NO_MARKETS'}${result.errors.length ? ` errors=${result.errors.join('|')}` : ''}`);
    } catch (error) {
      log(`[cu-scheduler] TICK_ERROR ${errorCodeOf(error)}`);
    }
    if (stopped) break;
    const elapsed = Date.now() - started;
    const waitMs = Math.max(1_000, tickMs - elapsed);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      const wake = () => { clearTimeout(timer); resolve(); };
      if (options.signal) options.signal.addEventListener('abort', wake, { once: true });
      if (options.onLog === undefined) {
        // 프로세스 신호 시 빠르게 깨어나기 위해 폴링(최대 1초)
        const check = setInterval(() => { if (stopped) { clearInterval(check); wake(); } }, 1_000);
        check.unref?.();
      }
    });
  }
  log('[cu-scheduler] stopped (state preserved)');
}

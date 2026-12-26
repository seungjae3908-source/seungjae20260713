/**
 * Bottom Hunter ULTIMATE 2.0 — 자동 운영 스케줄러 로직.
 *
 * - 시장별 거래시간/휴장일(기존 market-trading-calendar 재사용)에 따라 스캔 주기를 결정한다.
 *   KR = KRX 달력(Asia/Seoul), US = NYSE 달력(America/New_York), SPOT/FUTURES = 24시간(UTC 기준 보고서).
 * - 스캔 후 평가·보고서 판정은 cycle-service 에 위임한다.
 * - 같은 날짜 같은 보고서 중복 발송은 reports.jsonl idempotency 로 차단한다.
 * - 실행 이력은 scheduler-runs.jsonl, 스케줄러 상태는 scheduler-state.json 에 남는다.
 * - 실제 텔레그램 발송은 dryRun=false + BOTTOM_HUNTER_TELEGRAM_ENABLED='true' 둘 다일 때만.
 */
import { LANE_IDS, type LaneId } from './config';
import { resolveStateDir, writeJsonAtomic } from './adapter';
import { calendarDayOf, classifyWithCalendar } from '../market-trading-calendar';
import { kstIsoOf, ledgerPaths, readJsonl, type ReportRecord } from './signal-ledger';
import { dueReportDate } from './daily-report';
import { telegramSendingEnabled } from './telegram-market';
import { runBottomHunterCycle, schedulerStatePath, type CycleOptions, type CycleResult } from './cycle-service';

export type MarketSessionState = 'SESSION' | 'OUTSIDE_SESSION' | 'ALWAYS_OPEN' | 'UNKNOWN_CALENDAR';

export interface LaneSessionInfo {
  lane: LaneId;
  state: MarketSessionState;
  exchangeCalendar: 'KRX' | 'NYSE' | null;
  dayStatus: string | null;
  dayStatusReason: string | null;
  timezone: string;
  inSession: boolean;
}

export interface SchedulerCadenceOptions {
  /** KR/US 정규장 중 스캔 주기(분). 기본 15 */
  inSessionScanMs?: number;
  /** KR/US 장외 스캔 주기(분). 기본 120 */
  outOfSessionScanMs?: number;
  /** SPOT/FUTURES(24시간) 스캔 주기(분). 기본 60 */
  alwaysOpenScanMs?: number;
}

export const DEFAULT_CADENCE: Required<SchedulerCadenceOptions> = {
  inSessionScanMs: 15 * 60 * 1000,
  outOfSessionScanMs: 120 * 60 * 1000,
  alwaysOpenScanMs: 60 * 60 * 1000,
};

export function laneSessionInfo(lane: LaneId, nowMs: number): LaneSessionInfo {
  if (lane === 'SPOT' || lane === 'FUTURES') {
    return {
      lane,
      state: 'ALWAYS_OPEN',
      exchangeCalendar: null,
      dayStatus: null,
      dayStatusReason: null,
      timezone: 'UTC',
      inSession: true,
    };
  }
  const calendarId = lane === 'KR' ? 'KRX' : 'NYSE';
  const classified = classifyWithCalendar(calendarId, nowMs);
  const day = calendarDayOf(calendarId, nowMs);
  return {
    lane,
    state: classified === 'SESSION' ? 'SESSION' : classified === 'UNKNOWN_CALENDAR' ? 'UNKNOWN_CALENDAR' : 'OUTSIDE_SESSION',
    exchangeCalendar: calendarId,
    dayStatus: day.status,
    dayStatusReason: day.reason,
    timezone: lane === 'KR' ? 'Asia/Seoul' : 'America/New_York',
    inSession: classified === 'SESSION',
  };
}

export function scanIntervalMsFor(lane: LaneId, nowMs: number, cadence: SchedulerCadenceOptions = {}): number {
  const cfg = { ...DEFAULT_CADENCE, ...cadence };
  const info = laneSessionInfo(lane, nowMs);
  if (info.state === 'ALWAYS_OPEN') return cfg.alwaysOpenScanMs;
  if (info.state === 'SESSION') return cfg.inSessionScanMs;
  return cfg.outOfSessionScanMs;
}

export interface SchedulerState {
  version: 1;
  pid: number | null;
  started_at: number | null;
  started_at_kst: string | null;
  last_tick_at: number | null;
  last_tick_at_kst: string | null;
  tick_count: number;
  last_cycle: {
    run_id: string;
    mode: string;
    status: string;
    started_at: number;
    finished_at: number;
    signals_created: number;
    deliveries_attempted: number;
    reports_sent: number;
    errors: string[];
  } | null;
  last_scan_at_by_lane: Partial<Record<LaneId, number>>;
  last_report_sent_at_by_lane: Partial<Record<LaneId, number>>;
  last_report_attempt_by_lane?: Partial<Record<LaneId, { date: string; status: string; at: number }>>;
  cadence: Required<SchedulerCadenceOptions>;
  dry_run: boolean;
  executionAuthority: 'NONE';
}

export async function readSchedulerState(stateDir = resolveStateDir()): Promise<SchedulerState | null> {
  try {
    const fsp = await import('node:fs/promises');
    const raw = await fsp.readFile(schedulerStatePath(stateDir), 'utf8');
    const parsed = JSON.parse(raw) as SchedulerState;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export interface SchedulerTickOptions extends SchedulerCadenceOptions {
  now?: number;
  stateDir?: string;
  dataRoot?: string;
  universePath?: string;
  lanes?: LaneId[];
  /** false 로 명시해야 실제 발송 시도(그리고 ENV 플래그도 true 여야 함). */
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  forceScan?: boolean;
  forceReport?: boolean;
  reportDate?: string;
  persist?: boolean;
  cycleOptions?: Pick<CycleOptions, 'sender' | 'resolveChatId' | 'maxSymbolsPerLane' | 'concurrency' | 'forceUnlock'>;
  previousState?: SchedulerState | null;
  pid?: number | null;
}

export interface SchedulerTickResult {
  tickAt: number;
  tickAtKst: string;
  dueScanLanes: LaneId[];
  dueReportLanes: LaneId[];
  sessions: Record<string, LaneSessionInfo>;
  cycle: CycleResult | null;
  reportCycles: CycleResult[];
  state: SchedulerState;
  errors: string[];
}

/** 한 번의 틱: 스캔 필요 레인 판정 → cycle(full) → 보고서 필요 레인 판정 → cycle(report). */
export async function schedulerTick(options: SchedulerTickOptions = {}): Promise<SchedulerTickResult> {
  const now = options.now ?? Date.now();
  const stateDir = options.stateDir ?? resolveStateDir();
  const lanes = options.lanes && options.lanes.length ? [...options.lanes] : [...LANE_IDS];
  const dryRun = options.dryRun !== false;
  const persist = options.persist !== false;
  const cadence: Required<SchedulerCadenceOptions> = {
    inSessionScanMs: options.inSessionScanMs ?? DEFAULT_CADENCE.inSessionScanMs,
    outOfSessionScanMs: options.outOfSessionScanMs ?? DEFAULT_CADENCE.outOfSessionScanMs,
    alwaysOpenScanMs: options.alwaysOpenScanMs ?? DEFAULT_CADENCE.alwaysOpenScanMs,
  };
  const paths = ledgerPaths(stateDir);
  const errors: string[] = [];

  const previous = options.previousState !== undefined ? options.previousState : await readSchedulerState(stateDir);
  const lastScanByLane: Partial<Record<LaneId, number>> = { ...(previous?.last_scan_at_by_lane ?? {}) };
  const lastReportByLane: Partial<Record<LaneId, number>> = { ...(previous?.last_report_sent_at_by_lane ?? {}) };

  // 상태 파일이 없거나 오래되었을 수 있으므로 스캔 상태(status.json)의 scanned_at 으로 보강한다.
  try {
    const fsp = await import('node:fs/promises');
    const raw = await fsp.readFile(`${stateDir}/status.json`, 'utf8');
    const status = JSON.parse(raw) as { lanes?: Record<string, { scanned_at?: number }> };
    for (const lane of LANE_IDS) {
      const scannedAt = status?.lanes?.[lane]?.scanned_at;
      if (typeof scannedAt === 'number' && (lastScanByLane[lane] === undefined || scannedAt > (lastScanByLane[lane] as number))) {
        lastScanByLane[lane] = scannedAt;
      }
    }
  } catch {
    // status.json 없음: 스케줄러 상태만 사용한다.
  }

  const sessions: Record<string, LaneSessionInfo> = {};
  const dueScanLanes: LaneId[] = [];
  for (const lane of lanes) {
    const info = laneSessionInfo(lane, now);
    sessions[lane] = info;
    const interval = scanIntervalMsFor(lane, now, cadence);
    const last = lastScanByLane[lane];
    if (options.forceScan || last === undefined || now - last >= interval) dueScanLanes.push(lane);
  }

  let cycle: CycleResult | null = null;
  const reportCycles: CycleResult[] = [];
  let reportsSentInFull = new Set<LaneId>();

  if (dueScanLanes.length > 0) {
    cycle = await runBottomHunterCycle({
      mode: 'full',
      lanes: dueScanLanes,
      now,
      stateDir,
      dataRoot: options.dataRoot,
      universePath: options.universePath,
      dryRun,
      env: options.env,
      persist,
      reportDate: options.reportDate,
      forceReport: options.forceReport,
      sender: options.cycleOptions?.sender,
      resolveChatId: options.cycleOptions?.resolveChatId,
      maxSymbolsPerLane: options.cycleOptions?.maxSymbolsPerLane,
      concurrency: options.cycleOptions?.concurrency,
      forceUnlock: options.cycleOptions?.forceUnlock,
    });
    if (cycle.status === 'OK' || cycle.status === 'PARTIAL') {
      for (const lane of cycle.scannedLanes) lastScanByLane[lane] = now;
      for (const r of cycle.reports) {
        if (r.status === 'DELIVERED' || r.status === 'OUTCOME_UNCONFIRMED') {
          reportsSentInFull.add(r.lane);
          if (r.reportDate) lastReportByLane[r.lane] = now;
        } else if (r.status === 'SKIPPED_DUPLICATE' && r.errorCode === 'ALREADY_SENT') {
          reportsSentInFull.add(r.lane);
        }
      }
    }
    if (cycle.status === 'FAILED') errors.push(...cycle.errors);
  }

  // 보고서: dueReportDate 가 존재하고 아직 해당 날짜 보고서가 발송되지 않은 레인
  const dueReportLanes: LaneId[] = [];
  const existingReports = (await readJsonl<ReportRecord>(paths.reports)).records;
  const lastAttemptByLane: Partial<Record<LaneId, { date: string; status: string; at: number }>> = {
    ...(previous?.last_report_attempt_by_lane ?? {}),
  };
  const env = options.env ?? process.env;
  for (const lane of lanes) {
    if (reportsSentInFull.has(lane)) continue;
    const due = options.reportDate ?? dueReportDate(lane, now);
    if (!due) continue;
    const reportId = `${lane}:${due}`;
    const rows = existingReports.filter((r) => r.report_id === reportId);
    if (!options.forceReport) {
      if (rows.some((r) => r.status === 'DELIVERED' || r.status === 'OUTCOME_UNCONFIRMED')) continue;
      if (rows.filter((r) => r.status === 'FAILED').length >= 3) continue;
      if (rows.some((r) => r.status === 'SKIPPED_DISABLED' || r.status === 'NOT_CONFIGURED') && !telegramSendingEnabled(env)) continue;
      // dry-run 미리보기는 같은 날짜에 1회만 시도한다(틱마다 보고서 재계산 방지).
      if (dryRun && lastAttemptByLane[lane]?.date === due) continue;
    }
    dueReportLanes.push(lane);
  }

  if (dueReportLanes.length > 0) {
    const res = await runBottomHunterCycle({
      mode: 'report',
      lanes: dueReportLanes,
      now,
      stateDir,
      dataRoot: options.dataRoot,
      universePath: options.universePath,
      dryRun,
      env: options.env,
      persist,
      reportDate: options.reportDate,
      forceReport: options.forceReport,
      sender: options.cycleOptions?.sender,
      resolveChatId: options.cycleOptions?.resolveChatId,
    });
    reportCycles.push(res);
    for (const r of res.reports) {
      if (r.reportDate) lastAttemptByLane[r.lane] = { date: r.reportDate, status: r.status, at: now };
      if (r.status === 'DELIVERED' || r.status === 'OUTCOME_UNCONFIRMED') {
        if (r.reportDate) lastReportByLane[r.lane] = now;
      }
    }
    if (res.status === 'FAILED' || res.status === 'PARTIAL') errors.push(...res.errors);
  }

  const lastCycleResult = reportCycles.length ? reportCycles[reportCycles.length - 1] : cycle;
  const state: SchedulerState = {
    version: 1,
    pid: options.pid ?? (previous?.pid ?? null),
    started_at: previous?.started_at ?? null,
    started_at_kst: previous?.started_at_kst ?? null,
    last_tick_at: now,
    last_tick_at_kst: kstIsoOf(now),
    tick_count: (previous?.tick_count ?? 0) + 1,
    last_cycle: lastCycleResult
      ? {
          run_id: lastCycleResult.runId,
          mode: lastCycleResult.record.mode,
          status: lastCycleResult.status,
          started_at: lastCycleResult.startedAt,
          finished_at: lastCycleResult.finishedAt,
          signals_created: lastCycleResult.newSignals.length,
          deliveries_attempted: lastCycleResult.deliveries.length,
          reports_sent: lastCycleResult.reports.filter((r) => r.status === 'DELIVERED').length,
          errors: lastCycleResult.errors.slice(0, 10),
        }
      : previous?.last_cycle ?? null,
    last_scan_at_by_lane: lastScanByLane,
    last_report_sent_at_by_lane: lastReportByLane,
    last_report_attempt_by_lane: lastAttemptByLane,
    cadence,
    dry_run: dryRun,
    executionAuthority: 'NONE',
  };
  if (persist) {
    try {
      await writeJsonAtomic(schedulerStatePath(stateDir), state);
    } catch (error) {
      errors.push(`SCHEDULER_STATE_WRITE_FAILED:${(error as Error).message}`.slice(0, 200));
    }
  }

  return {
    tickAt: now,
    tickAtKst: kstIsoOf(now),
    dueScanLanes,
    dueReportLanes,
    sessions,
    cycle,
    reportCycles,
    state,
    errors,
  };
}

export interface SchedulerLoopOptions extends SchedulerTickOptions {
  tickMs?: number;
  /** 시작 시 즉시 1회 틱 실행(재시작 복구). 기본 true */
  tickImmediately?: boolean;
  onTick?: (result: SchedulerTickResult) => void;
  onLog?: (line: string) => void;
  signal?: AbortSignal;
}

/**
 * 장기 실행 루프. pm2 등으로 상주시키며 tickMs 마다 schedulerTick 을 호출한다.
 * - 재시작 시 이전 상태(scheduler-state.json, status.json)를 읽어 밀린 스캔·보고서를 즉시 처리한다.
 * - 루프 중 예외는 삼키지 않고 로그로 남기고 다음 틱을 계속한다(데이터 손상 방지).
 */
export async function runSchedulerLoop(options: SchedulerLoopOptions = {}): Promise<void> {
  const tickMs = Math.max(5000, options.tickMs ?? 60_000);
  const log = options.onLog ?? ((line: string) => process.stdout.write(`${line}\n`));
  const startedAt = Date.now();
  let stateDir = options.stateDir ?? resolveStateDir();
  let previous = await readSchedulerState(stateDir);
  previous = {
    ...(previous ?? {
      version: 1 as const,
      pid: null,
      started_at: null,
      started_at_kst: null,
      last_tick_at: null,
      last_tick_at_kst: null,
      tick_count: 0,
      last_cycle: null,
      last_scan_at_by_lane: {},
      last_report_sent_at_by_lane: {},
      cadence: { ...DEFAULT_CADENCE },
      dry_run: true,
      executionAuthority: 'NONE' as const,
    }),
    pid: process.pid,
    started_at: startedAt,
    started_at_kst: kstIsoOf(startedAt),
  };
  // 시작 상태(pid/started_at)를 먼저 기록해 재시작 복구 근거로 남긴다.
  try {
    await writeJsonAtomic(schedulerStatePath(stateDir), previous);
  } catch {
    // 상태 기록 실패는 치명적이지 않다.
  }

  let stopped = false;
  const stop = () => { stopped = true; };
  if (options.signal) {
    if (options.signal.aborted) stopped = true;
    options.signal.addEventListener('abort', stop, { once: true });
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);

  const runOne = async (): Promise<void> => {
    try {
      const result = await schedulerTick({
        ...options,
        stateDir,
        previousState: previous,
        pid: process.pid,
      });
      previous = result.state;
      log(JSON.stringify({
        event: 'tick',
        at: result.tickAtKst,
        dueScanLanes: result.dueScanLanes,
        dueReportLanes: result.dueReportLanes,
        cycle: result.cycle ? { status: result.cycle.status, runId: result.cycle.runId, scanned: result.cycle.scannedLanes, signals: result.cycle.newSignals.length } : null,
        reports: result.reportCycles.flatMap((c) => c.reports.map((r) => ({ lane: r.lane, status: r.status }))),
        errors: result.errors.slice(0, 5),
      }));
      options.onTick?.(result);
    } catch (error) {
      log(JSON.stringify({ event: 'tick_error', at: new Date().toISOString(), error: (error as Error).message }));
    }
  };

  if (options.tickImmediately !== false) await runOne();
  while (!stopped) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, tickMs);
      const onAbort = () => { clearTimeout(timer); resolve(); };
      if (options.signal) options.signal.addEventListener('abort', onAbort, { once: true });
      const interval = setInterval(() => {
        if (stopped) { clearInterval(interval); clearTimeout(timer); resolve(); }
      }, 1000);
      void interval;
    });
    if (stopped) break;
    await runOne();
  }
  log(JSON.stringify({ event: 'stopped', at: new Date().toISOString(), pid: process.pid }));
}

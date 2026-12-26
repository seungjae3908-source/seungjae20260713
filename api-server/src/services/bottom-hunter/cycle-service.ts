/**
 * Bottom Hunter ULTIMATE 2.0 — 운영 사이클 오케스트레이터.
 *
 * 한 사이클: 스캔 → 새 전이를 신호 원장에 기록 → 시장별 텔레그램 발송(기본 dry-run)
 *            → 무효화/만료 알림 → 확정봉 기반 성과 평가 → 시장별 일일 보고서.
 *
 * 안전 규칙:
 * - 관찰/알림/집계 전용. 주문·취소·출금 경로 없음(executionAuthority=NONE).
 * - 실제 텔레그램 발송은 dryRun=false + BOTTOM_HUNTER_TELEGRAM_ENABLED='true' 둘 다일 때만.
 *   기본값 dryRun=true 이므로 승인 없이 실제 메시지가 나가지 않는다.
 * - 파일 잠금(cycle.lock, O_EXCL)으로 동시 실행을 차단하고, 오래된 잠금은 회수한다.
 * - 모든 실행은 scheduler-runs.jsonl 에 append-only 로 남는다(재시작 복구 근거).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { BOTTOM_HUNTER_PARAMS_VERSION, BOTTOM_HUNTER_SPEC, LANE_CONFIGS, LANE_IDS, type LaneId } from './config';
import { resolveStateDir } from './adapter';
import { scanAllLanes } from './scan-service';
import {
  appendJsonl,
  appendSignalsOnce,
  buildSignalRecord,
  eventKeyForTransition,
  isExitTransition,
  isSignalTransition,
  kstIsoOf,
  latestEvaluations,
  ledgerPaths,
  readJsonl,
  type DeliveryRecord,
  type EvaluationRecord,
  type SchedulerRunRecord,
  type SignalEventRecord,
  type SignalRecord,
} from './signal-ledger';
import { deliverExitAnnouncement, deliverSignal, telegramSendingEnabled, watchSendingEnabled, type DeliveryOutcome, type TelegramSender } from './telegram-market';
import { runOutcomeEvaluation } from './performance';
import { buildDailyReportText, dueReportDate, sendDailyReport, type SendDailyReportResult } from './daily-report';

export type CycleMode = 'scan' | 'evaluate' | 'report' | 'full';

export interface CycleOptions {
  mode?: CycleMode;
  lanes?: LaneId[];
  now?: number;
  stateDir?: string;
  dataRoot?: string;
  universePath?: string;
  /** 기본 true. false 로 명시해야만 실제 발송을 시도한다(그리고 ENV 플래그도 true 여야 함). */
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  sender?: TelegramSender;
  resolveChatId?: (lane: LaneId) => string | null;
  persist?: boolean;
  reportDate?: string;
  forceReport?: boolean;
  maxSymbolsPerLane?: number;
  concurrency?: number;
  /** 잠금 파일이 이보다 오래되면 회수한다(기본 30분; 스캔 4시장 소요 약 6분). */
  lockStaleMs?: number;
  /** 강제 잠금 해제(테스트/운영 복구용) */
  forceUnlock?: boolean;
}

export interface CycleLockInfo {
  pid: number;
  run_id: string;
  mode: string;
  started_at: number;
  started_at_kst: string;
  host?: string;
}

export interface CycleDeliverySummary {
  signal_id: string | null;
  event_id?: string | null;
  lane: LaneId;
  kind: 'SIGNAL' | 'INVALIDATED' | 'EXPIRED';
  symbol: string;
  signal_type: string | null;
  room: string;
  status: DeliveryOutcome['status'];
  message_id: number | null;
  error_code: string | null;
  attempts: number;
  dry_run: boolean;
}

export interface CycleResult {
  runId: string;
  status: SchedulerRunRecord['status'];
  startedAt: number;
  startedAtKst: string;
  finishedAt: number;
  lanes: LaneId[];
  scannedLanes: LaneId[];
  newSignals: SignalRecord[];
  deliveries: CycleDeliverySummary[];
  exitEvents: SignalEventRecord[];
  evaluations: { signals: number; statusCounts: Record<string, number>; errors: string[] } | null;
  reports: SendDailyReportResult[];
  errors: string[];
  lock: { acquired: boolean; heldBy: CycleLockInfo | null; staleRecovered: boolean };
  record: SchedulerRunRecord;
}

const DEFAULT_LOCK_STALE_MS = 30 * 60 * 1000;

export function cycleLockPath(stateDir: string): string {
  return path.join(stateDir, 'cycle.lock');
}

export function schedulerStatePath(stateDir: string): string {
  return path.join(stateDir, 'scheduler-state.json');
}

export async function readCycleLock(stateDir: string): Promise<CycleLockInfo | null> {
  try {
    const raw = await fsp.readFile(cycleLockPath(stateDir), 'utf8');
    const parsed = JSON.parse(raw) as CycleLockInfo;
    if (!parsed || typeof parsed.started_at !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface AcquireLockResult {
  acquired: boolean;
  heldBy: CycleLockInfo | null;
  staleRecovered: boolean;
}

/**
 * 잠금 획득: O_EXCL 로 cycle.lock 생성.
 * 이미 잠금이 있으면 (a) stale 시간 초과 또는 (b) 기록된 pid 가 죽었으면 회수 후 재시도한다.
 */
export async function acquireCycleLock(
  stateDir: string,
  info: CycleLockInfo,
  opts: { lockStaleMs?: number; forceUnlock?: boolean } = {},
): Promise<AcquireLockResult> {
  await fsp.mkdir(stateDir, { recursive: true });
  const lockPath = cycleLockPath(stateDir);
  const staleMs = opts.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
  let staleRecovered = false;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      // O_EXCL(wx) + 단일 writeFile 로 잠금 파일을 원자적으로 생성한다.
      await fsp.writeFile(lockPath, `${JSON.stringify(info)}\n`, { encoding: 'utf8', flag: 'wx' });
      return { acquired: true, heldBy: null, staleRecovered };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let held = await readCycleLock(stateDir);
      if (!held) {
        // 다른 프로세스가 파일을 만든 직후 쓰기 중일 수 있으므로 잠시 후 재확인한다.
        await new Promise((resolve) => setTimeout(resolve, 30));
        held = await readCycleLock(stateDir);
      }
      if (!held) {
        // 재확인 후에도 해석 불가 → 손상된 잠금 파일로 보고 회수한다.
        try {
          await fsp.unlink(lockPath);
          staleRecovered = true;
        } catch {
          // 다른 프로세스가 이미 지웠을 수 있다.
        }
        continue;
      }
      const age = info.started_at - held.started_at;
      const stale = age > staleMs || (held.pid > 0 && !pidAlive(held.pid)) || opts.forceUnlock === true;
      if (!stale) return { acquired: false, heldBy: held, staleRecovered };
      // 오래되었거나 죽은 프로세스의 잠금 회수
      try {
        await fsp.unlink(lockPath);
        staleRecovered = true;
      } catch {
        // 다른 프로세스가 이미 지웠을 수 있다.
      }
    }
  }
  return { acquired: false, heldBy: await readCycleLock(stateDir), staleRecovered };
}

export async function releaseCycleLock(stateDir: string, runId: string): Promise<void> {
  const held = await readCycleLock(stateDir);
  if (held && held.run_id !== runId) return; // 내 잠금이 아니면 건드리지 않는다.
  try {
    await fsp.unlink(cycleLockPath(stateDir));
  } catch {
    // 이미 없음
  }
}

function latestSignalFor(signals: SignalRecord[], lane: LaneId, symbol: string): SignalRecord | null {
  let best: SignalRecord | null = null;
  for (const s of signals) {
    if (s.market !== lane || s.symbol !== symbol) continue;
    if (!best || s.emitted_at > best.emitted_at) best = s;
  }
  return best;
}

export async function runBottomHunterCycle(options: CycleOptions = {}): Promise<CycleResult> {
  const now = options.now ?? Date.now();
  const env = options.env ?? process.env;
  const stateDir = options.stateDir ?? resolveStateDir();
  const mode = options.mode ?? 'full';
  const lanes = options.lanes && options.lanes.length ? [...options.lanes] : [...LANE_IDS];
  const dryRun = options.dryRun !== false; // 기본 dry-run(승인 전 실제 발송 금지)
  const persist = options.persist !== false;
  const runId = `bh-${now}-${mode}-${process.pid}`;
  const startedAt = now;
  const errors: string[] = [];
  const deliveries: CycleDeliverySummary[] = [];
  const exitEvents: SignalEventRecord[] = [];
  const reports: SendDailyReportResult[] = [];
  let newSignals: SignalRecord[] = [];
  let scannedLanes: LaneId[] = [];
  const scanned: LaneId[] = [];
  let evaluations: CycleResult['evaluations'] = null;

  const lockInfo: CycleLockInfo = {
    pid: process.pid,
    run_id: runId,
    mode,
    started_at: now,
    started_at_kst: kstIsoOf(now),
    host: process.env.HOSTNAME ?? undefined,
  };

  const lock = await acquireCycleLock(stateDir, lockInfo, {
    lockStaleMs: options.lockStaleMs,
    forceUnlock: options.forceUnlock,
  });

  const paths = ledgerPaths(stateDir);

  const finalize = async (status: SchedulerRunRecord['status'], note?: string): Promise<CycleResult> => {
    const finishedAt = Date.now();
    const record: SchedulerRunRecord = {
      run_id: runId,
      mode,
      started_at: startedAt,
      finished_at: finishedAt,
      status,
      lanes,
      scanned_lanes: scanned,
      signals_created: newSignals.length,
      deliveries_attempted: deliveries.length,
      evaluations: evaluations ? evaluations.signals * 5 : 0,
      reports_sent: reports.filter((r) => r.status === 'DELIVERED').length,
      errors: errors.slice(0, 50),
      dry_run: dryRun,
      started_at_kst: kstIsoOf(startedAt),
      note: note ?? null,
    };
    if (persist) {
      try {
        await appendJsonl(paths.schedulerRuns, [record]);
      } catch {
        // 실행 이력 기록 실패가 본 작업 결과를 덮지 않도록 한다.
      }
    }
    return {
      runId,
      status,
      startedAt,
      startedAtKst: kstIsoOf(startedAt),
      finishedAt,
      lanes,
      scannedLanes,
      newSignals,
      deliveries,
      exitEvents,
      evaluations,
      reports,
      errors,
      lock: { acquired: lock.acquired, heldBy: lock.heldBy, staleRecovered: lock.staleRecovered },
      record,
    };
  };

  if (!lock.acquired) {
    const heldBy = lock.heldBy;
    const note = heldBy ? `LOCKED_BY:${heldBy.run_id}:pid=${heldBy.pid}` : 'LOCKED_BY_UNKNOWN';
    return finalize('SKIPPED_LOCKED', note);
  }

  const deliverOpts = {
    stateDir,
    now,
    dryRun,
    env,
    sender: options.sender,
    resolveChatId: options.resolveChatId,
  };

  try {
    // ── 1) 스캔 + 신호 원장 + 텔레그램 발송 ──
    if (mode === 'scan' || mode === 'full') {
      let scan;
      try {
        scan = await scanAllLanes({
          lanes,
          now,
          dataRoot: options.dataRoot,
          stateDir,
          universePath: options.universePath,
          persist,
          concurrency: options.concurrency,
          maxSymbolsPerLane: options.maxSymbolsPerLane,
        });
      } catch (error) {
        errors.push(`SCAN_FAILED:${(error as Error).message}`.slice(0, 300));
        scan = null;
      }

      if (scan) {
        const watchOn = watchSendingEnabled(env);
        const signalRecords: SignalRecord[] = [];
        for (const lane of lanes) {
          const output = scan.outputs[lane];
          if (!output) continue;
          scannedLanes.push(lane);
          scanned.push(lane);
          const laneCfg = LANE_CONFIGS[lane];
          for (const t of output.transitions ?? []) {
            if (!isSignalTransition(t, watchOn)) continue;
            const card = output.candidates.find((c) => c.symbol === t.symbol && c.state === t.to);
            if (!card) {
              errors.push(`CARD_NOT_FOUND_FOR_TRANSITION:${lane}:${t.symbol}:${t.to}`);
              continue;
            }
            signalRecords.push(buildSignalRecord(card, {
              failPct: laneCfg.failPct,
              failAtrMult: laneCfg.failAtrMult,
              paramsVersion: BOTTOM_HUNTER_PARAMS_VERSION,
              specVersion: BOTTOM_HUNTER_SPEC,
              now,
            }));
          }
        }

        // 같은 signal_id 는 최초 1건만 원장에 남긴다(발송 실패 신호도 삭제하지 않음).
        if (signalRecords.length) {
          if (persist) newSignals = await appendSignalsOnce(stateDir, signalRecords);
          else newSignals = signalRecords;
        }

        // 신호 발송
        for (const signal of newSignals) {
          try {
            const outcome = await deliverSignal(signal, deliverOpts);
            deliveries.push({
              signal_id: signal.signal_id,
              lane: signal.market,
              kind: 'SIGNAL',
              symbol: signal.symbol,
              signal_type: signal.signal_type,
              room: outcome.recorded.room,
              status: outcome.status,
              message_id: outcome.messageId,
              error_code: outcome.errorCode,
              attempts: outcome.attempts,
              dry_run: dryRun,
            });
          } catch (error) {
            errors.push(`DELIVER_SIGNAL_FAILED:${signal.signal_id}:${(error as Error).message}`.slice(0, 300));
          }
        }

        // 무효화/만료 알림
        const exitTransitions = [];
        for (const lane of lanes) {
          for (const t of scan.outputs[lane]?.transitions ?? []) {
            if (isExitTransition(t)) exitTransitions.push(t);
          }
        }
        if (exitTransitions.length) {
          const allSignals = (await readJsonl<SignalRecord>(paths.signals)).records;
          const knownEvents = new Set((await readJsonl<SignalEventRecord>(paths.events)).records.map((e) => e.event_id));
          const freshEvents: SignalEventRecord[] = [];
          for (const t of exitTransitions) {
            const eventId = eventKeyForTransition(t);
            if (knownEvents.has(eventId)) continue;
            knownEvents.add(eventId);
            const sig = latestSignalFor(allSignals, t.lane, t.symbol);
            const ev: SignalEventRecord = {
              event_id: eventId,
              signal_id: sig ? sig.signal_id : null,
              market: t.lane,
              symbol: t.symbol,
              kind: t.to === 'INVALIDATED' ? 'INVALIDATED' : 'EXPIRED',
              at: t.at,
              at_kst: kstIsoOf(t.at),
              bar_time: t.bar_time,
              price: t.price,
              reason_codes: t.reason_codes ?? [],
            };
            freshEvents.push(ev);
            exitEvents.push(ev);
          }
          if (freshEvents.length) {
            if (persist) await appendJsonl(paths.events, freshEvents);
            for (const ev of freshEvents) {
              const sig = ev.signal_id ? allSignals.find((s) => s.signal_id === ev.signal_id) ?? null : null;
              try {
                const outcome = await deliverExitAnnouncement(ev, sig, deliverOpts);
                deliveries.push({
                  signal_id: ev.signal_id,
                  event_id: ev.event_id,
                  lane: ev.market,
                  kind: ev.kind,
                  symbol: ev.symbol,
                  signal_type: null,
                  room: outcome.recorded.room,
                  status: outcome.status,
                  message_id: outcome.messageId,
                  error_code: outcome.errorCode,
                  attempts: outcome.attempts,
                  dry_run: dryRun,
                });
              } catch (error) {
                errors.push(`DELIVER_EXIT_FAILED:${ev.event_id}:${(error as Error).message}`.slice(0, 300));
              }
            }
          }
        }
      }
    }

    // ── 1-b) 실패한 발송 재시도(성공/중복 키는 제외, 최대 3회) ──
    if (persist && !dryRun && (mode === 'scan' || mode === 'full' || mode === 'report')) {
      try {
        const retry = await retryFailedDeliveries({
          stateDir,
          now,
          dryRun,
          env,
          sender: options.sender,
          resolveChatId: options.resolveChatId,
        });
        deliveries.push(...retry.deliveries);
        errors.push(...retry.errors);
      } catch (error) {
        errors.push(`RETRY_FAILED:${(error as Error).message}`.slice(0, 300));
      }
    }

    // ── 2) 확정봉 기반 성과 평가 ──
    if (mode === 'evaluate' || mode === 'full' || mode === 'scan') {
      try {
        const run = await runOutcomeEvaluation({
          now,
          dataRoot: options.dataRoot,
          stateDir,
          universePath: options.universePath,
          persist,
        });
        evaluations = { signals: run.evaluatedSignals, statusCounts: run.statusCounts, errors: run.errors.slice(0, 20) };
      } catch (error) {
        errors.push(`EVALUATION_FAILED:${(error as Error).message}`.slice(0, 300));
      }
    }

    // ── 3) 시장별 일일 보고서 ──
    if (mode === 'report' || mode === 'full' || mode === 'scan') {
      const existingReports = persist ? (await readJsonl<{ report_id: string; status: string }>(paths.reports)).records : [];
      for (const lane of lanes) {
        if (mode !== 'report' && !options.reportDate && !options.forceReport && dueReportDate(lane, now) === null) continue;
        // ENV 비활성 상태에서 같은 날짜 보고서 SKIPPED_DISABLED 행이 무한 증식하지 않도록 이미 시도했으면 건너뛴다.
        const due = options.reportDate ?? dueReportDate(lane, now);
        if (due && !options.forceReport && !dryRun) {
          const reportId = `${lane}:${due}`;
          const rows = existingReports.filter((r) => r.report_id === reportId);
          if (rows.some((r) => r.status === 'DELIVERED' || r.status === 'OUTCOME_UNCONFIRMED')) {
            reports.push({ lane, reportDate: due, reportId, status: 'SKIPPED_DUPLICATE', messageId: null, errorCode: 'ALREADY_SENT' });
            continue;
          }
          if (rows.filter((r) => r.status === 'FAILED').length >= 3) {
            reports.push({ lane, reportDate: due, reportId, status: 'SKIPPED_DUPLICATE', messageId: null, errorCode: 'RETRY_LIMIT_REACHED' });
            continue;
          }
          // 텔레그램 비활성 상태에서 같은 날짜 보고서 시도 행이 무한 증식하지 않도록 한다(ENV 활성화 시 재시도).
          if (!telegramSendingEnabled(env) && rows.some((r) => r.status === 'SKIPPED_DISABLED' || r.status === 'NOT_CONFIGURED')) {
            reports.push({ lane, reportDate: due, reportId, status: 'SKIPPED_DISABLED', messageId: null, errorCode: 'TELEGRAM_DISABLED_ALREADY_RECORDED' });
            continue;
          }
        }
        try {
          const result = await sendDailyReport(lane, {
            stateDir,
            now,
            dryRun,
            env,
            sender: options.sender,
            resolveChatId: options.resolveChatId,
            reportDate: options.reportDate,
            force: options.forceReport,
          });
          reports.push(result);
        } catch (error) {
          errors.push(`REPORT_FAILED:${lane}:${(error as Error).message}`.slice(0, 300));
        }
      }
    }

    return await finalize(errors.length === 0 ? 'OK' : 'PARTIAL', dryRun ? 'DRY_RUN_DEFAULT' : undefined);
  } catch (error) {
    errors.push(`CYCLE_CRASH:${(error as Error).message}`.slice(0, 400));
    return await finalize('FAILED');
  } finally {
    if (persist) await releaseCycleLock(stateDir, runId);
  }
}

// ───────────────────────── 실패 발송 재시도 ─────────────────────────

export interface RetryOptions {
  stateDir?: string;
  now?: number;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  sender?: TelegramSender;
  resolveChatId?: (lane: LaneId) => string | null;
  /** 이보다 오래된 실패는 재시도하지 않는다(기본 24시간). */
  maxAgeMs?: number;
  /** 같은 dedupe_key 에 대한 최대 시도 횟수(기본 3회). */
  maxFailedAttempts?: number;
}

export interface RetryResult {
  attempted: number;
  deliveries: CycleDeliverySummary[];
  errors: string[];
}

/**
 * FAILED 로 기록된 발송만 재시도한다.
 * - DELIVERED / OUTCOME_UNCONFIRMED 가 이미 있는 dedupe_key 는 대상에서 제외(중복 발송 금지).
 * - 같은 키의 FAILED 누적이 maxFailedAttempts 에 도달하면 중단한다(무한 재시도 금지).
 * - dry-run 에서는 재시도하지 않는다(실패 기록을 DRY_RUN 으로 덮지 않기 위함).
 */
export async function retryFailedDeliveries(options: RetryOptions = {}): Promise<RetryResult> {
  const result: RetryResult = { attempted: 0, deliveries: [], errors: [] };
  const dryRun = options.dryRun === true;
  if (dryRun) return result;
  const now = options.now ?? Date.now();
  const stateDir = options.stateDir ?? resolveStateDir();
  const env = options.env ?? process.env;
  const maxAge = options.maxAgeMs ?? 24 * 3600 * 1000;
  const maxAttempts = options.maxFailedAttempts ?? 3;
  const paths = ledgerPaths(stateDir);

  const allDeliveries = (await readJsonl<DeliveryRecord>(paths.deliveries)).records;
  const latest = new Map<string, DeliveryRecord>();
  const failedCount = new Map<string, number>();
  const doneKeys = new Set<string>();
  for (const d of allDeliveries) {
    const prev = latest.get(d.dedupe_key);
    if (!prev || d.attempted_at >= prev.attempted_at) latest.set(d.dedupe_key, d);
    if (d.status === 'FAILED') failedCount.set(d.dedupe_key, (failedCount.get(d.dedupe_key) ?? 0) + 1);
    if (d.status === 'DELIVERED' || d.status === 'OUTCOME_UNCONFIRMED') doneKeys.add(d.dedupe_key);
  }
  const targets = [...latest.values()].filter(
    (d) => d.status === 'FAILED'
      && now - d.attempted_at <= maxAge
      && !doneKeys.has(d.dedupe_key)
      && (failedCount.get(d.dedupe_key) ?? 0) < maxAttempts,
  );
  if (targets.length === 0) return result;

  const signals = (await readJsonl<SignalRecord>(paths.signals)).records;
  const events = (await readJsonl<SignalEventRecord>(paths.events)).records;
  const deliverOpts = {
    stateDir,
    now,
    dryRun: false,
    env,
    sender: options.sender,
    resolveChatId: options.resolveChatId,
  };

  for (const target of targets) {
    result.attempted += 1;
    try {
      if (target.kind === 'SIGNAL') {
        const signal = signals.find((s) => s.signal_id === target.signal_id);
        if (!signal) {
          result.errors.push(`RETRY_SIGNAL_NOT_FOUND:${target.signal_id}`);
          continue;
        }
        const outcome = await deliverSignal(signal, deliverOpts);
        result.deliveries.push({
          signal_id: signal.signal_id,
          lane: signal.market,
          kind: 'SIGNAL',
          symbol: signal.symbol,
          signal_type: signal.signal_type,
          room: outcome.recorded.room,
          status: outcome.status,
          message_id: outcome.messageId,
          error_code: outcome.errorCode,
          attempts: outcome.attempts,
          dry_run: false,
        });
      } else {
        const prefix = `bottom-hunter:${target.kind.toLowerCase()}:`;
        const eventId = target.dedupe_key.startsWith(prefix) ? target.dedupe_key.slice(prefix.length) : null;
        const event = eventId ? events.find((e) => e.event_id === eventId) : undefined;
        if (!event) {
          result.errors.push(`RETRY_EVENT_NOT_FOUND:${target.dedupe_key}`);
          continue;
        }
        const signal = event.signal_id ? signals.find((s) => s.signal_id === event.signal_id) ?? null : null;
        const outcome = await deliverExitAnnouncement(event, signal, deliverOpts);
        result.deliveries.push({
          signal_id: event.signal_id,
          event_id: event.event_id,
          lane: event.market,
          kind: event.kind,
          symbol: event.symbol,
          signal_type: null,
          room: outcome.recorded.room,
          status: outcome.status,
          message_id: outcome.messageId,
          error_code: outcome.errorCode,
          attempts: outcome.attempts,
          dry_run: false,
        });
      }
    } catch (error) {
      result.errors.push(`RETRY_THREW:${target.dedupe_key}:${(error as Error).message}`.slice(0, 300));
    }
  }
  return result;
}

// ───────────────────────── 조회(읽기 집계) ─────────────────────────

export async function readSchedulerRuns(stateDir = resolveStateDir(), limit = 50): Promise<{
  runs: SchedulerRunRecord[];
  corruptLines: number;
}> {
  const paths = ledgerPaths(stateDir);
  const res = await readJsonl<SchedulerRunRecord>(paths.schedulerRuns);
  return { runs: res.records.slice(-limit).reverse(), corruptLines: res.corruptLines };
}

export interface SignalView extends SignalRecord {
  /** deliveries.jsonl 기준 최신 발송 상태(원장의 값보다 우선) */
  latest_delivery_status: string;
  latest_delivery_message_id: number | null;
  latest_delivery_at: number | null;
  /** evaluations.jsonl 최신 평가 요약 */
  evaluation_summary: {
    horizons: Array<{ horizon: string; status: string; return_pct: number | null; direction_correct: boolean | null; mfe: number | null; mae: number | null; invalidation_hit: boolean | null; evaluated_at: number }>;
    evaluated: number;
    pending: number;
    data_missing: number;
  };
}

/** 원장 + 발송·평가 기록을 결합한 신호 뷰(원본 기록에서 재현 가능). */
export async function readSignalViews(options: {
  stateDir?: string;
  lanes?: LaneId[];
  limit?: number;
  since?: number;
} = {}): Promise<{ signals: SignalView[]; total: number }> {
  const stateDir = options.stateDir ?? resolveStateDir();
  const paths = ledgerPaths(stateDir);
  const signals = (await readJsonl<SignalRecord>(paths.signals)).records;
  const deliveries = (await readJsonl<DeliveryRecord>(paths.deliveries)).records;
  const evaluations = (await readJsonl<EvaluationRecord>(paths.evaluations)).records;
  const latestEval = latestEvaluations(evaluations);

  const deliveryBySignal = new Map<string, DeliveryRecord>();
  for (const d of deliveries) {
    if (d.kind !== 'SIGNAL' || !d.signal_id) continue;
    const prev = deliveryBySignal.get(d.signal_id);
    if (!prev || d.attempted_at >= prev.attempted_at) deliveryBySignal.set(d.signal_id, d);
  }

  const evalBySignal = new Map<string, EvaluationRecord[]>();
  for (const e of latestEval.values()) {
    const arr = evalBySignal.get(e.signal_id) ?? [];
    arr.push(e);
    evalBySignal.set(e.signal_id, arr);
  }

  let items = signals;
  if (options.lanes && options.lanes.length) items = items.filter((s) => options.lanes!.includes(s.market));
  if (options.since !== undefined) items = items.filter((s) => s.emitted_at >= options.since!);
  items = [...items].sort((a, b) => b.emitted_at - a.emitted_at);
  const total = items.length;
  const limit = options.limit ?? 100;
  const sliced = items.slice(0, limit);

  const views: SignalView[] = sliced.map((s) => {
    const d = deliveryBySignal.get(s.signal_id) ?? null;
    const evals = (evalBySignal.get(s.signal_id) ?? []).slice().sort((a, b) => a.horizon_days - b.horizon_days);
    return {
      ...s,
      latest_delivery_status: d ? d.status : s.telegram_delivery_status,
      latest_delivery_message_id: d ? d.message_id : s.telegram_message_id,
      latest_delivery_at: d ? d.attempted_at : null,
      evaluation_summary: {
        horizons: evals.map((e) => ({
          horizon: e.horizon,
          status: e.status,
          return_pct: e.return_pct,
          direction_correct: e.direction_correct,
          mfe: e.mfe,
          mae: e.mae,
          invalidation_hit: e.invalidation_hit,
          evaluated_at: e.evaluated_at,
        })),
        evaluated: evals.filter((e) => e.status === 'EVALUATED').length,
        pending: evals.filter((e) => e.status === 'NOT_DUE' || e.status === 'IN_PROGRESS').length,
        data_missing: evals.filter((e) => e.status === 'DATA_MISSING' || e.status === 'DELISTED').length,
      },
    };
  });
  return { signals: views, total };
}

export { buildDailyReportText };

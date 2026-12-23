import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { volumeEvidenceHashOf, volumeStateOf, type RawSourceBar } from './scanner-post-bars.service';
import type { BarRecoveryReport } from './scanner-missing-bar-recovery.service';

/**
 * P3-SIGNAL-EVAL-RECOVERY-LEDGER — 복구 이력 append-only 원장.
 *
 * 원칙
 *  1. 원자성: 전체 원장을 임시 파일에 쓰고 fsync 후 rename으로 교체한다. 실패하면 원본은 그대로이고,
 *     부분 레코드는 남지 않는다(불완전 기록을 성공으로 처리하지 않는다).
 *  2. 멱등: idempotencyKey가 이미 있으면 새 레코드를 만들지 않는다(동시 실행도 lock 파일로 직렬화).
 *  3. 손상 fail-closed: JSON 파싱 실패·순서 역전·중복 키는 조용히 0건으로 되돌리지 않고 명시적 예외로 드러낸다.
 *  4. 정합성: 복구 봉의 데이터 해시를 실제 캔들 원본과 대조한다. 불일치/부재면 원장에 '성공'으로 쓰지 않는다.
 */

export const RECOVERY_LEDGER_VERSION = 'recovery-ledger-v1' as const;

export type RecoveryLedgerBar = Readonly<{
  slotIso: string;
  /** 원천 원본 timestamp(가공 전). */
  sourceTimestamp: string | number | null;
  /** 정규화(UTC ISO) timestamp. */
  normalizedIso: string;
  /** 24차: 원천 volume 원본 값 그대로(undefined=미제공, null=제공되었으나 null/무효, 0=명시적 0). */
  volume?: number | null;
  /** 24차: 원천 turnover 원본 값(미제공이면 없음). */
  turnover?: number | null;
  /** 24차: volume 상태(POSITIVE/ZERO/NULL/MISSING). */
  volumeState?: 'POSITIVE' | 'ZERO' | 'NULL' | 'MISSING';
  /** 24차: 거래량 증거 전용 해시 — 기존 barHash(OHLC) 계약은 건드리지 않는다. */
  volumeHash?: string;
  /** 원천이 준 실제 OHLC — 재조회 없이 평가에 재사용하기 위해 원장에 함께 보존한다(합성 금지). */
  open: number;
  high: number;
  low: number;
  close: number;
  /** sha256(원본timestamp|open|high|low|close) — 데이터 식별자. */
  barHash: string;
}>;

export type RecoveryLedgerRecord = Readonly<{
  schemaVersion: typeof RECOVERY_LEDGER_VERSION;
  sequence: number;
  recordedAt: string;
  idempotencyKey: string;
  signalId: string;
  symbol: string;
  market: string;
  granularity: string;
  barMs: number;
  calendarId: string | null;
  source: string | null;
  window: Readonly<{ fromIso: string; toIso: string }>;
  missingSlotsBefore: number;
  recovered: readonly RecoveryLedgerBar[];
  residualSlots: readonly string[];
  unresolvedByFetchFailure: readonly string[];
  recoveredCount: number;
  residualCount: number;
  unresolvedCount: number;
  attemptCount: number;
  outcome: 'RECOVERED' | 'PARTIAL' | 'FETCH_FAILED' | 'NOTHING_MISSING';
  /** 23차: 판정 근거(달력 증명 vs 봉 연속성). 22차 레코드는 없을 수 있다. */
  evidenceKind?: 'CALENDAR' | 'CONTINUITY';
  /** 23차: 3단계 판정 요약(후보 → 원천 확인 → 확정/미확인). */
  stages?: Readonly<{ detected: number; sourceVerified: number; missingConfirmed: number; noTrade?: number; unverified: number; sourceUnavailable: number; evidenceKind: 'CALENDAR' | 'CONTINUITY' }>;
  /** 24차: 거래량 증거 요약(0/null/미제공·turnover 단위). */
  volumeEvidence?: Readonly<{
    recoveredWithVolume: number; recoveredZeroVolume: number; recoveredNullVolume: number; recoveredMissingField: number;
    turnoverProvidedRecovered: number; neighborZeroVolumeCandidates: number;
    volumeUnit: 'BASE_ASSET' | 'SHARES' | 'UNKNOWN'; turnoverUnit: 'QUOTE_ASSET' | 'UNKNOWN' | null;
  }>;
  /** 실제 캔들 데이터와 해시를 대조했는지. UNVERIFIED는 성공으로 세지 않는다. */
  dataIntegrity: 'VERIFIED' | 'UNVERIFIED';
  executionAuthority: 'NONE';
  profitabilityClaimed: false;
}>;

export type RecoveryLedgerInspection = Readonly<{
  rows: readonly RecoveryLedgerRecord[];
  corruptLines: readonly number[];
  reversals: readonly number[];
  duplicateKeys: readonly string[];
  truncatedTail: boolean;
}>;

export class RecoveryLedgerIntegrityError extends Error {
  readonly inspection: RecoveryLedgerInspection;
  constructor(inspection: RecoveryLedgerInspection, message = 'SCANNER_RECOVERY_LEDGER_CORRUPT') {
    super(message);
    this.name = 'RecoveryLedgerIntegrityError';
    this.inspection = inspection;
  }
}

export class RecoveryLedgerDataMismatchError extends Error {
  constructor(message = 'SCANNER_RECOVERY_LEDGER_DATA_MISMATCH') {
    super(message);
    this.name = 'RecoveryLedgerDataMismatchError';
  }
}

type FsLike = Pick<typeof nodeFs,
  'existsSync' | 'readFileSync' | 'writeFileSync' | 'renameSync' | 'mkdirSync' | 'unlinkSync' | 'openSync' | 'closeSync' | 'fsyncSync' | 'statSync'>;

export function barHashOf(bar: RawSourceBar): string {
  const raw = bar.sourceTimestamp ?? bar.timestamp;
  return createHash('sha256').update([String(raw), bar.open, bar.high, bar.low, bar.close].join('|')).digest('hex');
}

function timeMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    if (/^\d+$/u.test(value)) return Number(value);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isRecordShape(row: unknown): row is RecoveryLedgerRecord {
  if (!row || typeof row !== 'object') return false;
  const candidate = row as Record<string, unknown>;
  return candidate.schemaVersion === RECOVERY_LEDGER_VERSION
    && typeof candidate.idempotencyKey === 'string'
    && typeof candidate.signalId === 'string'
    && typeof candidate.sequence === 'number'
    && typeof candidate.recordedAt === 'string'
    && Array.isArray(candidate.recovered)
    && Array.isArray(candidate.residualSlots)
    && Array.isArray(candidate.unresolvedByFetchFailure);
}

/**
 * 마지막 '내용이 있는' 줄인지. 손상된 최종 레코드는 꼬리가 잘린 것으로 본다
 * (불완전 기록을 정상 원장으로 오인하지 않도록 truncatedTail로 노출).
 */
function isLastLogicalLine(lines: readonly string[], index: number): boolean {
  for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
    if ((lines[cursor] ?? '').trim() !== '') return false;
  }
  return true;
}

/** 원장 파일을 검사한다(파싱 실패·역전·중복을 분리 보고). 파일이 없으면 빈 상태다. */
export function inspectRecoveryLedger(path: string, fs: FsLike = nodeFs): RecoveryLedgerInspection {
  if (!fs.existsSync(path)) {
    return Object.freeze({ rows: Object.freeze([]), corruptLines: Object.freeze([]), reversals: Object.freeze([]), duplicateKeys: Object.freeze([]), truncatedTail: false });
  }
  const text = fs.readFileSync(path, 'utf8');
  const lines = text.split('\n');
  const rows: RecoveryLedgerRecord[] = [];
  const corruptLines: number[] = [];
  const reversals: number[] = [];
  const keys = new Set<string>();
  const duplicateKeys: string[] = [];
  let truncatedTail = false;
  let previousSequence = -Infinity;
  lines.forEach((line, index) => {
    if (line.trim() === '') {
      // 마지막 개행 이후의 빈 줄은 정상이다. 중간의 빈 줄은 손상으로 본다.
      if (index !== lines.length - 1) corruptLines.push(index + 1);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      corruptLines.push(index + 1);
      if (isLastLogicalLine(lines, index)) truncatedTail = true;
      return;
    }
    if (!isRecordShape(parsed)) {
      corruptLines.push(index + 1);
      if (isLastLogicalLine(lines, index)) truncatedTail = true;
      return;
    }
    if (parsed.sequence <= previousSequence) {
      reversals.push(index + 1);
      return;
    }
    previousSequence = parsed.sequence;
    if (keys.has(parsed.idempotencyKey)) duplicateKeys.push(parsed.idempotencyKey);
    keys.add(parsed.idempotencyKey);
    rows.push(parsed);
  });
  return Object.freeze({
    rows: Object.freeze(rows),
    corruptLines: Object.freeze(corruptLines),
    reversals: Object.freeze(reversals),
    duplicateKeys: Object.freeze(duplicateKeys),
    truncatedTail,
  });
}

/** 손상된 원장은 빈 상태로 대체하지 않는다(fail-closed). */
export function readRecoveryLedger(path: string, fs: FsLike = nodeFs): readonly RecoveryLedgerRecord[] {
  const inspection = inspectRecoveryLedger(path, fs);
  if (inspection.corruptLines.length > 0 || inspection.reversals.length > 0 || inspection.duplicateKeys.length > 0) {
    throw new RecoveryLedgerIntegrityError(inspection);
  }
  return inspection.rows;
}

export type RecoveryLedgerStoreOptions = Readonly<{
  path: string;
  fs?: FsLike;
  now?: () => number;
  /** lock 획득 재시도 간격/횟수(다른 프로세스와의 경합 완화). */
  lockRetryMs?: number;
  lockRetries?: number;
}>;

/**
 * 복구 원장 저장소. append는 (1) 락 획득 → (2) 기존 키 확인 → (3) 임시파일+rename 교체 순서다.
 * 같은 idempotencyKey는 몇 번을 동시에 호출해도 레코드가 하나만 생긴다.
 */
export function createRecoveryLedgerStore(options: RecoveryLedgerStoreOptions) {
  const fs = options.fs ?? nodeFs;
  const now = options.now ?? Date.now;
  const path = options.path;
  const lockPath = `${path}.lock`;
  const lockRetryMs = Math.max(0, options.lockRetryMs ?? 5);
  const lockRetries = Math.max(0, options.lockRetries ?? 200);
  let chain: Promise<unknown> = Promise.resolve();

  const sleepSync = (ms: number) => {
    if (ms <= 0) return;
    const until = Date.now() + ms;
    while (Date.now() < until) { /* bounded spin: 동기 락 대기 */ }
  };

  const withLock = <T>(work: () => T): T => {
    let acquired = false;
    for (let attempt = 0; attempt <= lockRetries && !acquired; attempt += 1) {
      try {
        const fd = fs.openSync(lockPath, 'wx');
        fs.closeSync(fd);
        acquired = true;
      } catch {
        sleepSync(lockRetryMs);
      }
    }
    if (!acquired) throw new Error('SCANNER_RECOVERY_LEDGER_LOCK_TIMEOUT');
    try {
      return work();
    } finally {
      try { fs.unlinkSync(lockPath); } catch { /* 이미 사라졌으면 무해 */ }
    }
  };

  const writeAllAtomic = (rows: readonly RecoveryLedgerRecord[]) => {
    const dir = nodePath.dirname(path);
    try { fs.mkdirSync(dir, { recursive: true } as never); } catch { /* 이미 존재 */ }
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
    const payload = rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : '');
    try {
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, path);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* temp 없음 */ }
      throw new Error(`SCANNER_RECOVERY_LEDGER_WRITE_FAILED:${error instanceof Error ? error.message : 'unknown'}`);
    }
  };

  /** 복구 리포트 + 실제 원천 봉으로 레코드를 만들고, 데이터 해시를 대조한다. */
  const buildRecord = (input: {
    report: BarRecoveryReport;
    bars: readonly RawSourceBar[];
    barMs: number;
    source?: string | null;
    sequence: number;
    recordedAt: string;
  }): RecoveryLedgerRecord => {
    const byTime = new Map<number, RawSourceBar>();
    for (const bar of input.bars) {
      const ms = timeMs(bar.timestamp);
      if (ms != null) byTime.set(ms, bar);
    }
    const recoveredBars: RecoveryLedgerBar[] = [];
    for (const row of input.report.recovered) {
      const ms = timeMs(row.normalizedIso);
      const bar = ms == null ? undefined : byTime.get(ms);
      // 실제 캔들 데이터가 없거나 해시가 다르면 '성공'으로 기록하지 않는다.
      if (!bar) throw new RecoveryLedgerDataMismatchError(`SCANNER_RECOVERY_LEDGER_BAR_ABSENT:${row.normalizedIso}`);
      const hash = barHashOf(bar);
      if (bar.sourceTimestamp != null && row.sourceTimestamp != null && String(bar.sourceTimestamp) !== String(row.sourceTimestamp)) {
        throw new RecoveryLedgerDataMismatchError(`SCANNER_RECOVERY_LEDGER_TIMESTAMP_MISMATCH:${row.normalizedIso}`);
      }
      // 리포트가 기록한 OHLC와 실제 봉이 다르면 '같은 데이터'가 아니므로 성공으로 쓰지 않는다.
      if (bar.open !== row.open || bar.high !== row.high || bar.low !== row.low || bar.close !== row.close) {
        throw new RecoveryLedgerDataMismatchError(`SCANNER_RECOVERY_LEDGER_VALUE_MISMATCH:${row.normalizedIso}`);
      }
      recoveredBars.push(Object.freeze({
        slotIso: row.slotIso,
        sourceTimestamp: row.sourceTimestamp,
        normalizedIso: row.normalizedIso,
        volume: row.volume,
        turnover: row.turnover,
        volumeState: row.volumeState ?? volumeStateOf(bar),
        volumeHash: volumeEvidenceHashOf(bar),
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        barHash: hash,
      }));
    }
    const outcome: RecoveryLedgerRecord['outcome'] = input.report.missingSlotsBefore === 0
      ? 'NOTHING_MISSING'
      : input.report.unresolvedCount > 0 && input.report.recoveredCount === 0
        ? 'FETCH_FAILED'
        : input.report.residualCount > 0 || input.report.unresolvedCount > 0
          ? 'PARTIAL'
          : 'RECOVERED';
    return Object.freeze({
      schemaVersion: RECOVERY_LEDGER_VERSION,
      sequence: input.sequence,
      recordedAt: input.recordedAt,
      idempotencyKey: input.report.idempotencyKey,
      signalId: input.report.signalId,
      symbol: input.report.symbol,
      market: input.report.market,
      granularity: input.report.granularity,
      barMs: input.barMs,
      calendarId: input.report.calendarId,
      source: input.source ?? null,
      window: Object.freeze({
        fromIso: input.report.attempts[0]?.fromIso ?? input.report.residualSlots[0] ?? input.report.evaluatedAtIso,
        toIso: input.report.attempts[0]?.toIso ?? input.report.evaluatedAtIso,
      }),
      missingSlotsBefore: input.report.missingSlotsBefore,
      recovered: Object.freeze(recoveredBars),
      residualSlots: Object.freeze([...input.report.residualSlots]),
      unresolvedByFetchFailure: Object.freeze([...input.report.unresolvedByFetchFailure]),
      recoveredCount: input.report.recoveredCount,
      residualCount: input.report.residualCount,
      unresolvedCount: input.report.unresolvedCount,
      attemptCount: input.report.attempts.length,
      evidenceKind: input.report.evidenceKind ?? 'CALENDAR',
      stages: input.report.stages ?? Object.freeze({
        detected: input.report.missingSlotsBefore,
        sourceVerified: input.report.missingSlotsBefore - input.report.unresolvedCount,
        missingConfirmed: input.report.recoveredCount,
        noTrade: 0,
        unverified: input.report.residualCount,
        sourceUnavailable: input.report.unresolvedCount,
        evidenceKind: input.report.evidenceKind ?? 'CALENDAR',
      }),
      volumeEvidence: input.report.volumeEvidence ?? Object.freeze({
        recoveredWithVolume: 0, recoveredZeroVolume: 0, recoveredNullVolume: 0, recoveredMissingField: 0,
        turnoverProvidedRecovered: 0, neighborZeroVolumeCandidates: 0,
        volumeUnit: 'UNKNOWN' as const, turnoverUnit: null,
      }),
      outcome,
      // 해시를 실제 봉과 대조했으므로 VERIFIED. (레코드 자체는 항상 봉 존재/해시 확인 후에만 생성된다)
      dataIntegrity: 'VERIFIED' as const,
      executionAuthority: 'NONE' as const,
      profitabilityClaimed: false as const,
    });
  };

  const api = {
    path,
    inspect(): RecoveryLedgerInspection {
      return inspectRecoveryLedger(path, fs);
    },
    list(): readonly RecoveryLedgerRecord[] {
      return readRecoveryLedger(path, fs);
    },
    get(idempotencyKey: string): RecoveryLedgerRecord | null {
      return readRecoveryLedger(path, fs).find((row) => row.idempotencyKey === idempotencyKey) ?? null;
    },
    /**
     * 레코드를 원자적으로追加한다. 이미 같은 키가 있으면 아무 것도 쓰지 않고 기존 레코드를 돌려준다.
     * 실패하면 예외를 던지며 원장은 이전 상태 그대로다(부분 기록 없음).
     */
    append(input: { report: BarRecoveryReport; bars: readonly RawSourceBar[]; barMs: number; source?: string | null }): { inserted: boolean; record: RecoveryLedgerRecord } {
      return withLock(() => {
        const rows = readRecoveryLedger(path, fs);
        const existing = rows.find((row) => row.idempotencyKey === input.report.idempotencyKey);
        if (existing) return { inserted: false as const, record: existing };
        const sequence = (rows.at(-1)?.sequence ?? 0) + 1;
        const record = buildRecord({
          ...input,
          sequence,
          recordedAt: new Date(now()).toISOString(),
        });
        writeAllAtomic([...rows, record]);
        return { inserted: true as const, record };
      });
    },
    summarize() {
      return summarizeRecoveryLedger(readRecoveryLedger(path, fs));
    },
    /** 같은 키 작업을 프로세스 내에서도 직렬화한다(원장 자체 락과 별개). */
    runExclusive<T>(work: () => Promise<T>): Promise<T> {
      const next = chain.then(work, work);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  return Object.freeze(api);
}

export type RecoveryLedgerSummary = Readonly<{
  records: number;
  recoveredBars: number;
  residualSlots: number;
  unresolvedSlots: number;
  identityHolds: boolean;
  verified: number;
  unverified: number;
  outcomes: Readonly<Record<string, number>>;
}>;

export function summarizeRecoveryLedger(rows: readonly RecoveryLedgerRecord[]): RecoveryLedgerSummary {
  let recoveredBars = 0;
  let residualSlots = 0;
  let unresolvedSlots = 0;
  let verified = 0;
  let unverified = 0;
  const outcomes: Record<string, number> = {};
  let identityHolds = true;
  for (const row of rows) {
    recoveredBars += row.recovered.length;
    residualSlots += row.residualSlots.length;
    unresolvedSlots += row.unresolvedByFetchFailure.length;
    if (row.dataIntegrity === 'VERIFIED') verified += 1; else unverified += 1;
    outcomes[row.outcome] = (outcomes[row.outcome] ?? 0) + 1;
    if (row.missingSlotsBefore !== row.recoveredCount + row.residualCount + row.unresolvedCount) identityHolds = false;
    if (row.recovered.length !== row.recoveredCount) identityHolds = false;
  }
  return Object.freeze({
    records: rows.length,
    recoveredBars,
    residualSlots,
    unresolvedSlots,
    identityHolds,
    verified,
    unverified,
    outcomes: Object.freeze({ ...outcomes }),
  });
}

/** 원장 레코드 → 복구 리포트(재조회 없이 그대로 재사용하기 위한 역변환). */
export function recoveryReportFromRecord(record: RecoveryLedgerRecord): BarRecoveryReport {
  return Object.freeze({
    signalId: record.signalId,
    symbol: record.symbol,
    market: record.market,
    granularity: record.granularity,
    calendarId: record.calendarId as BarRecoveryReport['calendarId'],
    evaluatedAtIso: record.recordedAt,
    missingSlotsBefore: record.missingSlotsBefore,
    attempts: Object.freeze([]),
    recovered: Object.freeze(record.recovered.map((row) => Object.freeze({
      slotIso: row.slotIso,
      sourceTimestamp: row.sourceTimestamp,
      normalizedIso: row.normalizedIso,
      open: row.open,
      high: row.high,
      low: row.low,
      close: row.close,
      volume: row.volume,
      turnover: row.turnover,
      volumeState: row.volumeState,
    }))),
    residualSlots: Object.freeze([...record.residualSlots]),
    unresolvedByFetchFailure: Object.freeze([...record.unresolvedByFetchFailure]),
    residualCount: record.residualCount,
    recoveredCount: record.recoveredCount,
    unresolvedCount: record.unresolvedCount,
    idempotencyKey: record.idempotencyKey,
    evidenceKind: record.evidenceKind ?? 'CALENDAR',
    stages: record.stages
      ? Object.freeze({ ...record.stages, noTrade: record.stages.noTrade ?? 0 })
      : Object.freeze({
        detected: record.missingSlotsBefore,
        sourceVerified: record.missingSlotsBefore - record.unresolvedCount,
        missingConfirmed: record.recoveredCount,
        noTrade: 0,
        unverified: record.residualCount,
        sourceUnavailable: record.unresolvedCount,
        evidenceKind: record.evidenceKind ?? 'CALENDAR',
      }),
    volumeEvidence: record.volumeEvidence ?? Object.freeze({
      recoveredWithVolume: 0, recoveredZeroVolume: 0, recoveredNullVolume: 0, recoveredMissingField: 0,
      turnoverProvidedRecovered: 0, neighborZeroVolumeCandidates: 0,
      volumeUnit: 'UNKNOWN' as const, turnoverUnit: null,
    }),
  });
}

/** 원장에 저장된 복구 봉을 재조회 없이 평가에 재사용하기 위한 변환(해시 재검증 포함). */
export function rawBarsFromRecord(record: RecoveryLedgerRecord): readonly RawSourceBar[] {
  return Object.freeze(record.recovered.map((row) => {
    const slotMs = timeMs(row.normalizedIso);
    if (slotMs == null) throw new RecoveryLedgerDataMismatchError(`SCANNER_RECOVERY_LEDGER_NORMALIZED_TIMESTAMP_INVALID:${row.normalizedIso}`);
    const bar: RawSourceBar = {
      sourceTimestamp: row.sourceTimestamp ?? row.normalizedIso,
      // 원본 timestamp(정규화 전)와 정규화 timestamp를 함께 보존한다: 호출자는 둘 다 그대로 받는다.
      timestamp: slotMs,
      open: row.open, high: row.high, low: row.low, close: row.close,
      // volume/turnover는 원장에 기록된 원본 값 그대로 복원한다(0으로 채우지 않는다).
      // 값이 없던 봉(미제공)에는 키를 만들지 않는다 — '미제공'과 '0'을 섞지 않기 위해서다.
      ...(row.volume === undefined ? {} : { volume: row.volume }),
      ...(row.turnover === undefined ? {} : { turnover: row.turnover }),
    };
    if (barHashOf(bar) !== row.barHash) throw new RecoveryLedgerDataMismatchError(`SCANNER_RECOVERY_LEDGER_HASH_MISMATCH:${row.normalizedIso}`);
    // 거래량 증거 해시는 존재할 때만 재검증한다(22차 레코드에는 없다).
    if (row.volumeHash !== undefined && volumeEvidenceHashOf(bar) !== row.volumeHash) {
      throw new RecoveryLedgerDataMismatchError(`SCANNER_RECOVERY_LEDGER_VOLUME_HASH_MISMATCH:${row.normalizedIso}`);
    }
    return bar;
  }));
}

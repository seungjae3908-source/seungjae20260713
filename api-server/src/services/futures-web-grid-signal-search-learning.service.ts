/**
 * 신호검색기 학습(3단계) — 같은 학습 원장(learning_records.json)의 신호 점수(확신도)와
 * 실제 결과를 연결해 후보 랭킹·점수 구간 보정값을 산정한다.
 *
 * 원칙(대표 확정 방향):
 *  - 적용 범위: 신호검색기 후보 랭킹·점수 구간 보정만 담당한다(차트 표시/자동매매 정책과 분리).
 *  - 기준 산정은 live 표본만 사용한다(paper 표본으로 live 기준을 오염시키지 않는다).
 *  - paper 표본은 목표(SIGNAL_PAPER_SHADOW_TARGET=20) 도달 시 shadow 검증 판정만 남긴다.
 *  - 보정값이 바뀌면 append-only 이력(signal_search_policy_changes.json)에 근거와 함께 기록한다.
 *  - 저장 실패가 매매 루프를 막지 않는다(best-effort). 값이 없으면 null 로 둔다(지어내지 않음).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { webGridDataDir } from './futures-web-grid-store';
import type { WebGridLearningRecord } from './futures-web-grid-learning.service';

export const SIGNAL_SEARCH_CALIBRATION_FILE = 'signal_search_calibration.json';
export const SIGNAL_SEARCH_POLICY_CHANGES_FILE = 'signal_search_policy_changes.json';
export const SIGNAL_SEARCH_POLICY_CHANGES_MAX = 300;
/** 점수 구간 보정을 바꾸려면 필요한 최소 live 표본 수. */
export const SIGNAL_SCORE_BUCKET_MIN_SAMPLES = 8;
/** 신호 출처 제외를 판단하는 최소 표본 수. */
export const SIGNAL_SOURCE_MIN_SAMPLES = 5;
/** paper shadow 검증 목표 표본 수. */
export const SIGNAL_PAPER_SHADOW_TARGET = 20;

export type SignalSearchAction = 'NEUTRAL' | 'PENALIZE' | 'BOOST';
export type SignalSearchPaperShadowVerdict = 'INSUFFICIENT' | 'SUPPORTS' | 'CONTRADICTS' | null;

export type SignalSearchStats = { count: number; winRatePct: number | null; pnlUsdt: number };

export type SignalScoreBucketCalibration = {
  bucket: string;
  live: SignalSearchStats;
  paper: SignalSearchStats;
  /** 랭킹 점수에 더하는 보정값(음수=하향, 양수=상향). */
  scoreDelta: number;
  action: SignalSearchAction;
  reason: string | null;
  paperShadow: {
    target: number;
    samples: number;
    ready: boolean;
    verdict: SignalSearchPaperShadowVerdict;
  };
};

export type SignalSourceCalibration = {
  source: string;
  live: SignalSearchStats;
  paper: SignalSearchStats;
  excluded: boolean;
  reason: string | null;
};

export type SignalSearchCalibration = {
  liveSamples: number;
  paperSamples: number;
  minBucketSamples: number;
  minSourceSamples: number;
  paperShadowTarget: number;
  buckets: SignalScoreBucketCalibration[];
  sources: SignalSourceCalibration[];
  /** 랭킹 반영용 요약. */
  ranking: {
    scoreAdjustments: Record<string, number>;
    excludedSources: string[];
  };
  note: string;
};

export type SignalSearchPolicyChangeEntry = {
  at: string;
  changed: string[];
  scoreAdjustments: Record<string, number>;
  excludedSources: string[];
  note: string;
};

const SCORE_BUCKETS: Array<{ key: string; min: number; max: number }> = [
  { key: '70-74', min: 70, max: 75 },
  { key: '75-79', min: 75, max: 80 },
  { key: '80-84', min: 80, max: 85 },
  { key: '85-100', min: 85, max: 1000 },
];

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function withConfidence(records: readonly WebGridLearningRecord[]): WebGridLearningRecord[] {
  return records.filter((row) => row.status === 'closed' && finite(row.pnlUsdt)
    && typeof row.signal?.confidence === 'number' && Number.isFinite(row.signal.confidence));
}

function statsOf(rows: readonly WebGridLearningRecord[]): SignalSearchStats {
  const wins = rows.filter((row) => (row.pnlUsdt ?? 0) > 0).length;
  return {
    count: rows.length,
    winRatePct: rows.length > 0 ? Math.round((wins / rows.length) * 1000) / 10 : null,
    pnlUsdt: Math.round(rows.reduce((sum, row) => sum + (row.pnlUsdt ?? 0), 0) * 100) / 100,
  };
}

function shadowOf(
  action: SignalSearchAction,
  paper: SignalSearchStats,
): { target: number; samples: number; ready: boolean; verdict: SignalSearchPaperShadowVerdict } {
  const ready = paper.count >= SIGNAL_PAPER_SHADOW_TARGET;
  if (!ready) return { target: SIGNAL_PAPER_SHADOW_TARGET, samples: paper.count, ready: false, verdict: 'INSUFFICIENT' };
  if (action === 'NEUTRAL') return { target: SIGNAL_PAPER_SHADOW_TARGET, samples: paper.count, ready: true, verdict: null };
  const winRate = paper.winRatePct ?? 0;
  if (action === 'PENALIZE') {
    return {
      target: SIGNAL_PAPER_SHADOW_TARGET, samples: paper.count, ready: true,
      verdict: winRate < 40 || paper.pnlUsdt < 0 ? 'SUPPORTS' : 'CONTRADICTS',
    };
  }
  return {
    target: SIGNAL_PAPER_SHADOW_TARGET, samples: paper.count, ready: true,
    verdict: winRate >= 50 && paper.pnlUsdt > 0 ? 'SUPPORTS' : 'CONTRADICTS',
  };
}

/** 학습 레코드에서 신호검색기 후보 랭킹·점수 구간 보정을 산정한다(순수 함수). */
export function deriveWebGridSignalSearchCalibration(records: readonly WebGridLearningRecord[]): SignalSearchCalibration {
  const rows = withConfidence(records);
  const liveRows = rows.filter((row) => row.mode !== 'paper');
  const paperRows = rows.filter((row) => row.mode === 'paper');

  const buckets: SignalScoreBucketCalibration[] = SCORE_BUCKETS.map((bucket) => {
    const inBucket = (row: WebGridLearningRecord) => {
      const confidence = row.signal?.confidence ?? -1;
      return confidence >= bucket.min && confidence < bucket.max;
    };
    const live = statsOf(liveRows.filter(inBucket));
    const paper = statsOf(paperRows.filter(inBucket));
    let scoreDelta = 0;
    let action: SignalSearchAction = 'NEUTRAL';
    let reason: string | null = null;
    if (live.count >= SIGNAL_SCORE_BUCKET_MIN_SAMPLES) {
      const winRate = live.winRatePct ?? 0;
      if (winRate < 25 || live.pnlUsdt < 0) {
        scoreDelta = -10;
        action = 'PENALIZE';
        reason = `live ${live.count}건 승률 ${winRate}%·합계 ${live.pnlUsdt}USDT — 랭킹 점수 -10`;
      } else if (winRate >= 55 && live.pnlUsdt > 0) {
        scoreDelta = 5;
        action = 'BOOST';
        reason = `live ${live.count}건 승률 ${winRate}%·합계 ${live.pnlUsdt}USDT — 랭킹 점수 +5`;
      } else {
        reason = `live ${live.count}건 승률 ${winRate}%·합계 ${live.pnlUsdt}USDT — 보정 없음`;
      }
    } else {
      reason = `표본 부족(live ${live.count}/${SIGNAL_SCORE_BUCKET_MIN_SAMPLES}) — 보정 없음`;
    }
    return {
      bucket: bucket.key,
      live,
      paper,
      scoreDelta,
      action,
      reason,
      paperShadow: shadowOf(action, paper),
    };
  });

  const sourceSet = new Set<string>();
  for (const row of rows) {
    const source = row.signal?.source;
    if (source) sourceSet.add(source);
  }
  const sources: SignalSourceCalibration[] = [...sourceSet].sort().map((source) => {
    const isSource = (row: WebGridLearningRecord) => row.signal?.source === source;
    const live = statsOf(liveRows.filter(isSource));
    const paper = statsOf(paperRows.filter(isSource));
    let excluded = false;
    let reason: string | null = null;
    if (live.count >= SIGNAL_SOURCE_MIN_SAMPLES) {
      const winRate = live.winRatePct ?? 0;
      if (winRate < 30 || live.pnlUsdt < 0) {
        excluded = true;
        reason = `live ${live.count}건 승률 ${winRate}%·합계 ${live.pnlUsdt}USDT — 후보 랭킹 제외`;
      } else {
        reason = `live ${live.count}건 승률 ${winRate}%·합계 ${live.pnlUsdt}USDT — 유지`;
      }
    } else {
      reason = `표본 부족(live ${live.count}/${SIGNAL_SOURCE_MIN_SAMPLES}) — 유지`;
    }
    return { source, live, paper, excluded, reason };
  });

  const scoreAdjustments: Record<string, number> = {};
  for (const bucket of buckets) {
    if (bucket.scoreDelta !== 0) scoreAdjustments[bucket.bucket] = bucket.scoreDelta;
  }
  const excludedSources = sources.filter((source) => source.excluded).map((source) => source.source);
  const penalized = buckets.filter((bucket) => bucket.action === 'PENALIZE').map((bucket) => bucket.bucket);
  const note = [
    penalized.length > 0 ? `점수 하향 구간 ${penalized.length}개(${penalized.join(', ')})` : '점수 하향 구간 없음',
    excludedSources.length > 0 ? `출처 제외 ${excludedSources.length}개(${excludedSources.join(', ')})` : '출처 제외 없음',
    `live ${liveRows.length}건 / paper ${paperRows.length}건`,
  ].join(' · ');

  return {
    liveSamples: liveRows.length,
    paperSamples: paperRows.length,
    minBucketSamples: SIGNAL_SCORE_BUCKET_MIN_SAMPLES,
    minSourceSamples: SIGNAL_SOURCE_MIN_SAMPLES,
    paperShadowTarget: SIGNAL_PAPER_SHADOW_TARGET,
    buckets,
    sources,
    ranking: { scoreAdjustments, excludedSources },
    note,
  };
}

function signalPolicySnapshot(calibration: SignalSearchCalibration): Omit<SignalSearchPolicyChangeEntry, 'at' | 'changed'> {
  return {
    scoreAdjustments: calibration.ranking.scoreAdjustments,
    excludedSources: calibration.ranking.excludedSources,
    note: calibration.note,
  };
}

/** 신호검색기 정책 이력 조회(최신이 뒤). */
export function readWebGridSignalSearchPolicyChanges(dir = webGridDataDir()): SignalSearchPolicyChangeEntry[] {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, SIGNAL_SEARCH_POLICY_CHANGES_FILE), 'utf-8'));
    return Array.isArray(raw) ? (raw as SignalSearchPolicyChangeEntry[]) : [];
  } catch {
    return [];
  }
}

/** 최근 신호검색기 캘리브레이션 파일 조회(없으면 null). */
export function readWebGridSignalSearchCalibration(dir = webGridDataDir()): SignalSearchCalibration | null {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, SIGNAL_SEARCH_CALIBRATION_FILE), 'utf-8'));
    return raw && typeof raw === 'object' ? (raw as SignalSearchCalibration) : null;
  } catch {
    return null;
  }
}

/**
 * 신호검색기 캘리브레이션을 계산해 최신 파일로 저장하고, 보정값(점수·제외 출처)이
 * 바뀐 경우에만 append-only 이력에 남긴다. 변경 없으면 null.
 */
export function syncWebGridSignalSearchPolicyLedger(
  records: readonly WebGridLearningRecord[],
  options: { dir?: string; nowMs?: number } = {},
): SignalSearchPolicyChangeEntry | null {
  const dir = options.dir ?? webGridDataDir();
  const calibration = deriveWebGridSignalSearchCalibration(records);
  const next = signalPolicySnapshot(calibration);
  try {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, SIGNAL_SEARCH_CALIBRATION_FILE);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(calibration, null, 2), 'utf-8');
    renameSync(tmp, file);
  } catch (error) {
    console.warn('[futures-web-grid] signal search calibration write failed', error instanceof Error ? error.message : 'UNKNOWN');
  }
  const changes = readWebGridSignalSearchPolicyChanges(dir);
  const prev = changes.at(-1) ?? null;
  const changed: string[] = [];
  if (prev) {
    const prevAdjust = prev.scoreAdjustments ?? {};
    const prevExcluded = new Set(prev.excludedSources ?? []);
    const keys = new Set([...Object.keys(prevAdjust), ...Object.keys(next.scoreAdjustments)]);
    for (const key of [...keys].sort()) {
      if ((prevAdjust[key] ?? 0) !== (next.scoreAdjustments[key] ?? 0)) changed.push(`score:${key}`);
    }
    const nextExcluded = new Set(next.excludedSources);
    for (const source of [...new Set([...prevExcluded, ...nextExcluded])].sort()) {
      if (prevExcluded.has(source) !== nextExcluded.has(source)) changed.push(`excluded:${source}`);
    }
    if (changed.length === 0) return null;
  } else {
    changed.push('initial');
  }
  const entry: SignalSearchPolicyChangeEntry = {
    ...next,
    at: new Date(options.nowMs ?? Date.now()).toISOString(),
    changed,
  };
  try {
    mkdirSync(dir, { recursive: true });
    const trimmed = [...changes, entry].slice(-SIGNAL_SEARCH_POLICY_CHANGES_MAX);
    const file = path.join(dir, SIGNAL_SEARCH_POLICY_CHANGES_FILE);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(trimmed, null, 2), 'utf-8');
    renameSync(tmp, file);
  } catch (error) {
    console.warn('[futures-web-grid] signal search policy ledger write failed', error instanceof Error ? error.message : 'UNKNOWN');
  }
  return entry;
}

/**
 * 차트 학습(2단계) — 같은 학습 원장(learning_records.json)의 진입 시점 지표 스냅샷과
 * 실제 결과를 연결해 차트 표시·판정에 쓸 가중치/필터를 캘리브레이션한다.
 *
 * 원칙(대표 확정 방향):
 *  - 적용 범위: 차트 표시·판정 가중/필터 보정만 담당한다(진입 확신도·청산 정책은 자동매매 학습 소관).
 *  - 기준 산정은 live 표본만 사용한다(paper 표본으로 live 기준을 오염시키지 않는다).
 *  - paper 표본은 목표(CHART_PAPER_SHADOW_TARGET=20) 도달 시 shadow 검증 판정만 남긴다.
 *  - 가중치가 바뀌면 append-only 이력(chart_policy_changes.json)에 근거와 함께 기록한다.
 *  - 저장 실패가 매매 루프를 막지 않는다(best-effort). 값이 없으면 null 로 둔다(지어내지 않음).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { webGridDataDir } from './futures-web-grid-store';
import type { WebGridLearningRecord } from './futures-web-grid-learning.service';

export const CHART_CALIBRATION_FILE = 'chart_calibration.json';
export const CHART_POLICY_CHANGES_FILE = 'chart_policy_changes.json';
export const CHART_POLICY_CHANGES_MAX = 300;
/** live 요인 가중치를 바꾸려면 필요한 최소 표본 수. */
export const CHART_FACTOR_MIN_SAMPLES = 8;
/** paper shadow 검증 목표 표본 수. */
export const CHART_PAPER_SHADOW_TARGET = 20;

export type ChartFactorAction = 'NEUTRAL' | 'PENALIZE' | 'BOOST';
export type ChartPaperShadowVerdict = 'INSUFFICIENT' | 'SUPPORTS' | 'CONTRADICTS' | null;

export type ChartFactorStats = { count: number; winRatePct: number | null; pnlUsdt: number };

export type ChartFactorEntry = {
  value: string;
  live: ChartFactorStats;
  paper: ChartFactorStats;
  weight: number;
  action: ChartFactorAction;
  reason: string | null;
  paperShadow: {
    target: number;
    samples: number;
    ready: boolean;
    verdict: ChartPaperShadowVerdict;
  };
};

export type ChartCalibrationDimensionName = 'trend' | 'rsiZone' | 'marketRegime' | 'gridType' | 'side';

export type ChartCalibrationDimension = {
  dimension: ChartCalibrationDimensionName;
  entries: ChartFactorEntry[];
};

export type ChartVerdictFilter = {
  dimension: ChartCalibrationDimensionName;
  value: string;
  weight: number;
  reason: string;
};

export type ChartCalibration = {
  liveSamples: number;
  paperSamples: number;
  minLiveSamples: number;
  paperShadowTarget: number;
  dimensions: ChartCalibrationDimension[];
  /** 판정 downgrade 에 쓰는 필터 목록(가중 0.5 로 낮춘 요인). */
  filters: ChartVerdictFilter[];
  note: string;
};

export type ChartPolicyChangeEntry = {
  at: string;
  changed: string[];
  filters: ChartVerdictFilter[];
  weights: Record<string, number>;
  note: string;
};

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function closedRowsOf(records: readonly WebGridLearningRecord[]): WebGridLearningRecord[] {
  return records.filter((row) => row.status === 'closed' && finite(row.pnlUsdt));
}

function factorValue(dimension: ChartCalibrationDimensionName, row: WebGridLearningRecord): string | null {
  switch (dimension) {
    case 'trend':
      return row.features?.trend ?? row.market?.trend ?? null;
    case 'rsiZone':
      return row.features?.rsiZone ?? null;
    case 'marketRegime':
      return row.features?.marketRegime ?? null;
    case 'gridType':
      return row.gridType ?? row.features?.gridType ?? null;
    case 'side':
      return row.side ?? null;
    default:
      return null;
  }
}

function statsOf(rows: readonly WebGridLearningRecord[]): ChartFactorStats {
  const wins = rows.filter((row) => (row.pnlUsdt ?? 0) > 0).length;
  return {
    count: rows.length,
    winRatePct: rows.length > 0 ? Math.round((wins / rows.length) * 1000) / 10 : null,
    pnlUsdt: Math.round(rows.reduce((sum, row) => sum + (row.pnlUsdt ?? 0), 0) * 100) / 100,
  };
}

const DIMENSIONS: ChartCalibrationDimensionName[] = ['trend', 'rsiZone', 'marketRegime', 'gridType', 'side'];

/** paper shadow 판정 — action 이 없으면(NEUTRAL) 검증 대상이 없으므로 null. */
function paperShadowVerdict(
  action: ChartFactorAction,
  paper: ChartFactorStats,
): { samples: number; ready: boolean; verdict: ChartPaperShadowVerdict } {
  const ready = paper.count >= CHART_PAPER_SHADOW_TARGET;
  if (!ready) return { samples: paper.count, ready: false, verdict: 'INSUFFICIENT' };
  if (action === 'NEUTRAL') return { samples: paper.count, ready: true, verdict: null };
  const winRate = paper.winRatePct ?? 0;
  if (action === 'PENALIZE') {
    return { samples: paper.count, ready: true, verdict: winRate < 40 || paper.pnlUsdt < 0 ? 'SUPPORTS' : 'CONTRADICTS' };
  }
  return { samples: paper.count, ready: true, verdict: winRate >= 50 && paper.pnlUsdt > 0 ? 'SUPPORTS' : 'CONTRADICTS' };
}

/** 학습 레코드에서 차트 표시·판정 캘리브레이션을 산정한다(순수 함수). */
export function deriveWebGridChartCalibration(records: readonly WebGridLearningRecord[]): ChartCalibration {
  const closed = closedRowsOf(records);
  const liveRows = closed.filter((row) => row.mode !== 'paper');
  const paperRows = closed.filter((row) => row.mode === 'paper');
  const dimensions: ChartCalibrationDimension[] = [];
  const filters: ChartVerdictFilter[] = [];

  for (const dimension of DIMENSIONS) {
    const values = new Set<string>();
    for (const row of closed) {
      const value = factorValue(dimension, row);
      if (value) values.add(value);
    }
    const entries: ChartFactorEntry[] = [...values].sort().map((value) => {
      const live = statsOf(liveRows.filter((row) => factorValue(dimension, row) === value));
      const paper = statsOf(paperRows.filter((row) => factorValue(dimension, row) === value));
      let weight = 1;
      let action: ChartFactorAction = 'NEUTRAL';
      let reason: string | null = null;
      if (live.count >= CHART_FACTOR_MIN_SAMPLES) {
        const winRate = live.winRatePct ?? 0;
        if (winRate < 25 || live.pnlUsdt < 0) {
          weight = 0.5;
          action = 'PENALIZE';
          reason = `live ${live.count}건 승률 ${winRate}%·합계 ${live.pnlUsdt}USDT — 판정 가중 0.5`;
        } else if (winRate >= 55 && live.pnlUsdt > 0) {
          weight = 1.2;
          action = 'BOOST';
          reason = `live ${live.count}건 승률 ${winRate}%·합계 ${live.pnlUsdt}USDT — 판정 가중 1.2`;
        } else {
          reason = `live ${live.count}건 승률 ${winRate}%·합계 ${live.pnlUsdt}USDT — 중립 유지`;
        }
      } else {
        reason = `표본 부족(live ${live.count}/${CHART_FACTOR_MIN_SAMPLES}) — 중립 유지`;
      }
      if (action === 'PENALIZE') {
        filters.push({ dimension, value, weight, reason: reason ?? '' });
      }
      return {
        value,
        live,
        paper,
        weight,
        action,
        reason,
        paperShadow: { target: CHART_PAPER_SHADOW_TARGET, ...paperShadowVerdict(action, paper) },
      };
    });
    dimensions.push({ dimension, entries });
  }

  const penalized = dimensions.flatMap((dim) => dim.entries.filter((entry) => entry.action === 'PENALIZE'));
  const note = penalized.length > 0
    ? `live 기준 부진 요인 ${penalized.length}개(가중 0.5): ${penalized.map((entry) => `${entry.value} ${entry.live.winRatePct}%`).join(', ')} · live ${liveRows.length}건 / paper ${paperRows.length}건`
    : `live 기준 부진 요인 없음 · live ${liveRows.length}건 / paper ${paperRows.length}건`;

  return {
    liveSamples: liveRows.length,
    paperSamples: paperRows.length,
    minLiveSamples: CHART_FACTOR_MIN_SAMPLES,
    paperShadowTarget: CHART_PAPER_SHADOW_TARGET,
    dimensions,
    filters,
    note,
  };
}

function chartPolicySnapshot(calibration: ChartCalibration): Omit<ChartPolicyChangeEntry, 'at' | 'changed'> {
  const weights: Record<string, number> = {};
  for (const dim of calibration.dimensions) {
    for (const entry of dim.entries) {
      if (entry.weight !== 1) weights[`${dim.dimension}:${entry.value}`] = entry.weight;
    }
  }
  return { filters: calibration.filters, weights, note: calibration.note };
}

/** 차트 정책 이력 조회(최신이 뒤). */
export function readWebGridChartPolicyChanges(dir = webGridDataDir()): ChartPolicyChangeEntry[] {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, CHART_POLICY_CHANGES_FILE), 'utf-8'));
    return Array.isArray(raw) ? (raw as ChartPolicyChangeEntry[]) : [];
  } catch {
    return [];
  }
}

/** 최근 차트 캘리브레이션 파일 조회(없으면 null). */
export function readWebGridChartCalibration(dir = webGridDataDir()): ChartCalibration | null {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, CHART_CALIBRATION_FILE), 'utf-8'));
    return raw && typeof raw === 'object' ? (raw as ChartCalibration) : null;
  } catch {
    return null;
  }
}

/**
 * 차트 캘리브레이션을 계산해 최신 파일로 저장하고, 기준(가중·필터)이 바뀐 경우에만
 * append-only 이력에 남긴다. 변경 없으면 null.
 */
export function syncWebGridChartPolicyLedger(
  records: readonly WebGridLearningRecord[],
  options: { dir?: string; nowMs?: number } = {},
): ChartPolicyChangeEntry | null {
  const dir = options.dir ?? webGridDataDir();
  const calibration = deriveWebGridChartCalibration(records);
  const next = chartPolicySnapshot(calibration);
  try {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, CHART_CALIBRATION_FILE);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(calibration, null, 2), 'utf-8');
    renameSync(tmp, file);
  } catch (error) {
    console.warn('[futures-web-grid] chart calibration write failed', error instanceof Error ? error.message : 'UNKNOWN');
  }
  const changes = readWebGridChartPolicyChanges(dir);
  const prev = changes.at(-1) ?? null;
  const changed: string[] = [];
  if (prev) {
    const prevWeights = prev.weights ?? {};
    const keys = new Set([...Object.keys(prevWeights), ...Object.keys(next.weights)]);
    for (const key of [...keys].sort()) {
      if ((prevWeights[key] ?? 1) !== (next.weights[key] ?? 1)) changed.push(`weight:${key}`);
    }
    if (changed.length === 0) return null;
  } else {
    changed.push('initial');
  }
  const entry: ChartPolicyChangeEntry = {
    ...next,
    at: new Date(options.nowMs ?? Date.now()).toISOString(),
    changed,
  };
  try {
    mkdirSync(dir, { recursive: true });
    const trimmed = [...changes, entry].slice(-CHART_POLICY_CHANGES_MAX);
    const file = path.join(dir, CHART_POLICY_CHANGES_FILE);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(trimmed, null, 2), 'utf-8');
    renameSync(tmp, file);
  } catch (error) {
    console.warn('[futures-web-grid] chart policy ledger write failed', error instanceof Error ? error.message : 'UNKNOWN');
  }
  return entry;
}

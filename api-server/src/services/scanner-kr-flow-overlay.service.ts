/**
 * 주식 수급(매수세/매도세) 오버레이.
 *
 *  - 국내(KR): 키움 ka10045(투자자별 매매동향) 수집 파일(data/ml/flows/<종목>.jsonl)의
 *    기관·외국인 일별 순매매로 점수를 보정한다. 당일 행은 장 마감 전 미완성일 수 있어
 *    오늘(KST) 이전 날짜의 완료 행만 쓴다(미래 정보 사용 금지).
 *  - 미국(US): 무료 공개 수급 API가 없어 가격·거래량 캔들에서 상승봉/하락봉 거래량 쏠림을
 *    프록시로 계산한다(지어내지 않고, 캔들이 부족하면 미확인으로 둔다).
 *
 * 값이 없을 때 0으로 채우지 않는다 — evidence 상태를 unverified 로 남긴다.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Candle } from '../sample/types';
import type { ScannerEvidence, ScannerSignalCard } from './scanner-signal.types';
import { buildFlowIndex, flowIndexBefore, type FlowRow } from '../research/flow-features';

export interface KrFlowSnapshot {
  symbol: string;
  /** 마지막 완료 거래일(YYYYMMDD) */
  asOf: string;
  instNetDaily: number | null;
  foreignNetDaily: number | null;
  /** 최근 20거래일 대비 z점수(±3 클램프). 이력이 부족하면 null. */
  instZ20: number | null;
  foreignZ20: number | null;
  instStreak: number;
  foreignStreak: number;
}

const FLOW_CACHE_TTL_MS = 10 * 60_000;
let flowCache: { at: number; map: Map<string, KrFlowSnapshot> } | null = null;
let flowInflight: Promise<Map<string, KrFlowSnapshot>> | null = null;

function flowsDir(): string {
  const configured = process.env.KR_FLOW_DIR?.trim();
  return configured ? path.resolve(configured) : path.resolve(process.cwd(), 'data', 'ml', 'flows');
}

/** KST 기준 YYYYMMDD */
export function kstDateKey(nowMs: number): string {
  const kst = new Date(nowMs + 9 * 3600_000);
  return kst.toISOString().slice(0, 10).replace(/-/g, '');
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function mean(values: readonly number[]): number {
  const valid = values.filter((value) => Number.isFinite(value));
  return valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : Number.NaN;
}

function stdev(values: readonly number[]): number {
  const valid = values.filter((value) => Number.isFinite(value));
  if (valid.length < 2) return Number.NaN;
  const m = mean(valid);
  return Math.sqrt(valid.reduce((sum, value) => sum + (value - m) ** 2, 0) / (valid.length - 1));
}

function streakOf(series: readonly number[], position: number): number {
  const sign = Math.sign(series[position]);
  if (!Number.isFinite(sign) || sign === 0) return 0;
  let count = 0;
  for (let k = position; k >= 0 && Math.sign(series[k]) === sign; k -= 1) {
    count += 1;
    if (count >= 10) break;
  }
  return sign * count;
}

function zScoreAt(series: readonly number[], position: number): number | null {
  const window = series.slice(Math.max(0, position - 19), position + 1);
  if (window.length < 6) return null;
  const m = mean(window);
  const sd = stdev(window);
  const last = series[position];
  if (!Number.isFinite(m) || !Number.isFinite(sd) || sd === 0 || !Number.isFinite(last)) return null;
  return clamp((last - m) / sd, -3, 3);
}

/** 파일 내용(JSONL)에서 최신 완료일 수급 스냅샷을 만든다. 오늘(KST) 이후 행은 버린다. */
export function buildKrFlowSnapshot(symbol: string, lines: readonly string[], nowMs: number): KrFlowSnapshot | null {
  const todayKst = kstDateKey(nowMs);
  const rows: FlowRow[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const dt = String(parsed.dt ?? '');
    if (!/^\d{8}$/.test(dt) || dt >= todayKst) continue;
    // 거래량 0 행은 장 시작 전 수집된 미완성 행으로 본다(2026-12-18 실측).
    const volume = finite(parsed.volume);
    if (volume == null || volume <= 0) continue;
    rows.push({
      dt,
      instNetDaily: finite(parsed.instNetDaily),
      foreignNetDaily: finite(parsed.foreignNetDaily),
    });
  }
  const index = buildFlowIndex(rows);
  if (!index.dates.length) return null;
  const end = flowIndexBefore(index, todayKst);
  if (end < 0) return null;
  return {
    symbol,
    asOf: index.dates[end]!,
    instNetDaily: Number.isFinite(index.inst[end]) ? index.inst[end]! : null,
    foreignNetDaily: Number.isFinite(index.foreign[end]) ? index.foreign[end]! : null,
    instZ20: zScoreAt(index.inst, end),
    foreignZ20: zScoreAt(index.foreign, end),
    instStreak: streakOf(index.inst, end),
    foreignStreak: streakOf(index.foreign, end),
  };
}

async function readAllKrFlowSnapshots(nowMs: number): Promise<Map<string, KrFlowSnapshot>> {
  const map = new Map<string, KrFlowSnapshot>();
  let entries: string[];
  try {
    const { readdir } = await import('node:fs/promises');
    entries = await readdir(flowsDir());
  } catch {
    return map;
  }
  const files = entries.filter((name) => name.endsWith('.jsonl'));
  // 파일이 60개 내외로 작아 병렬로 읽되, 실패한 파일은 건너뛴다.
  const chunks: string[][] = [];
  for (let i = 0; i < files.length; i += 12) chunks.push(files.slice(i, i + 12));
  for (const chunk of chunks) {
    await Promise.all(chunk.map(async (name) => {
      const symbol = name.replace(/\.jsonl$/u, '');
      try {
        const text = await readFile(path.join(flowsDir(), name), 'utf8');
        const snapshot = buildKrFlowSnapshot(symbol, text.split('\n'), nowMs);
        if (snapshot) map.set(symbol, snapshot);
      } catch { /* 손상 파일은 없는 것으로 본다 */ }
    }));
  }
  return map;
}

/** KR 수급 스냅샷 로드(10분 캐시, 실패 시 직전 캐시 유지). */
export async function loadKrFlowSnapshots(nowMs = Date.now()): Promise<Map<string, KrFlowSnapshot>> {
  if (flowCache && nowMs - flowCache.at <= FLOW_CACHE_TTL_MS) return flowCache.map;
  if (flowInflight) return flowInflight;
  flowInflight = readAllKrFlowSnapshots(nowMs)
    .then((map) => {
      flowCache = { at: nowMs, map };
      return map;
    })
    .catch(() => flowCache?.map ?? new Map<string, KrFlowSnapshot>())
    .finally(() => { flowInflight = null; });
  return flowInflight;
}

export function clearKrFlowSnapshotCache(): void {
  flowCache = null;
}

export function krFlowDelta(snapshot: KrFlowSnapshot): { delta: number; reasons: string[]; status: ScannerEvidence['status'] } {
  const inst = snapshot.instNetDaily;
  const foreign = snapshot.foreignNetDaily;
  if (inst == null && foreign == null) return { delta: 0, reasons: ['기관·외국인 순매매를 확인하지 못했습니다.'], status: 'unverified' };
  let delta = 0;
  const reasons: string[] = [];
  if (inst != null) reasons.push(`기관 순매매 ${inst >= 0 ? '+' : ''}${Math.round(inst).toLocaleString('en-US')}주`);
  if (foreign != null) reasons.push(`외국인 순매매 ${foreign >= 0 ? '+' : ''}${Math.round(foreign).toLocaleString('en-US')}주`);
  if (inst != null && foreign != null) {
    if (inst > 0 && foreign > 0) { delta += 6; reasons.push('기관·외국인 동반 순매수'); }
    else if (inst < 0 && foreign < 0) { delta -= 6; reasons.push('기관·외국인 동반 순매도'); }
    else reasons.push('기관·외국인 혼조');
  }
  const instZ = snapshot.instZ20;
  const foreignZ = snapshot.foreignZ20;
  if (instZ != null && foreignZ != null) {
    if (foreignZ >= 1 && instZ >= 0.5) { delta += 3; reasons.push(`수급 강한 매수(외국인 z ${foreignZ.toFixed(2)}·기관 z ${instZ.toFixed(2)})`); }
    else if (foreignZ <= -1 && instZ <= -0.5) { delta -= 3; reasons.push(`수급 강한 매도(외국인 z ${foreignZ.toFixed(2)}·기관 z ${instZ.toFixed(2)})`); }
  }
  if (snapshot.foreignStreak >= 3) { delta += 2; reasons.push(`외국인 ${snapshot.foreignStreak}일 연속 순매수`); }
  if (snapshot.foreignStreak <= -3) { delta -= 2; reasons.push(`외국인 ${-snapshot.foreignStreak}일 연속 순매도`); }
  delta = clamp(delta, -8, 8);
  return { delta, reasons, status: delta < 0 ? 'not_matched' : 'matched' };
}

const FLOW_LABEL = '수급(기관·외국인)';

function attachEvidence(
  card: ScannerSignalCard,
  evidence: ScannerEvidence,
  delta: number,
): ScannerSignalCard {
  const label = evidence.label;
  const score = Math.round(clamp(card.score + delta, 0, 100));
  const matched = delta > 0 && !card.matched.includes(label) ? [...card.matched, label] : card.matched;
  const notMatched = delta < 0 && !card.notMatched.includes(label) ? [...card.notMatched, label] : card.notMatched;
  const unverified = delta === 0 && evidence.status === 'unverified' && !card.unverified.includes(label)
    ? [...card.unverified, label]
    : card.unverified;
  return {
    ...card,
    score,
    matched,
    notMatched,
    unverified,
    evidence: [...card.evidence, evidence],
    warnings: delta < 0 ? [...new Set([...card.warnings, `${label}: ${evidence.reasons.slice(0, 2).join(' · ')}`])] : card.warnings,
  };
}

/** KR 카드에 기관·외국인 수급 보정을 적용한다. 스냅샷이 없으면 미확인 근거만 남긴다. */
/**
 * [2026-12-24] 수급 오버레이 증거의 관측 시각은 '스캔된 카드의 데이터 관측 시각'을 쓴다.
 * 벽시계 nowMs 로 찍으면 후처리 시점이 카드 observedAt 보다 3~4초 뒤가 되어, 포워드
 * 관찰자(latestCardEvidenceTimestamp)가 "증거가 신호보다 미래"로 판정해 US 10/10 카드가
 * DATA_TIMESTAMP_FROM_MATCHED_EVIDENCE_REQUIRED 로 전부 차단됐다(실측: volume-flow
 * 05:49:25.6Z vs card 05:49:22.0Z). 계산에 쓴 캔들은 카드와 같은 완료봉이므로
 * 관측 시각도 카드와 같아야 한다.
 */
function flowEvidenceObservedAt(card: ScannerSignalCard, nowMs: number): string {
  const parsed = Date.parse(String(card?.observedAt ?? ''));
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  return new Date(nowMs).toISOString();
}

export function applyKrFlowOverlay(input: {
  card: ScannerSignalCard;
  snapshot: KrFlowSnapshot | null | undefined;
  nowMs: number;
}): ScannerSignalCard {
  const { card, snapshot, nowMs } = input;
  if (card.direction !== 'LONG') return card;
  const observedAt = flowEvidenceObservedAt(card, nowMs);
  if (!snapshot) {
    return attachEvidence(card, {
      key: 'flow',
      label: FLOW_LABEL,
      status: 'unverified',
      source: 'kiwoom-ka10045',
      observedAt,
      reasons: ['수급 데이터가 없는 종목입니다(수집 목록 외 또는 이력 부족).'],
    }, 0);
  }
  const { delta, reasons, status } = krFlowDelta(snapshot);
  const asOfLabel = `${snapshot.asOf.slice(0, 4)}-${snapshot.asOf.slice(4, 6)}-${snapshot.asOf.slice(6, 8)}`;
  return attachEvidence(card, {
    key: 'flow',
    label: FLOW_LABEL,
    status,
    source: 'kiwoom-ka10045',
    observedAt,
    reasons: [...reasons, `기준일 ${asOfLabel} 종가 확정 수급`],
  }, delta);
}

export interface UsVolumeFlowSnapshot {
  /** (상승봉 거래량 - 하락봉 거래량) / (상승봉 + 하락봉), -1..+1 */
  ratio: number;
  upSharePct: number;
  bars: number;
}

/** 최근 20봉(가장 최근 봉 제외, 미완성 봉 배제)의 상승/하락 거래량 쏠림. */
export function usVolumeFlowFromCandles(candles: readonly Candle[]): UsVolumeFlowSnapshot | null {
  const rows = candles.slice(0, -1).slice(-20);
  if (rows.length < 10) return null;
  let up = 0;
  let down = 0;
  for (const candle of rows) {
    const volume = Number(candle.volume);
    if (!Number.isFinite(volume) || volume <= 0) continue;
    if (candle.close >= candle.open) up += volume;
    else down += volume;
  }
  const total = up + down;
  if (!(total > 0)) return null;
  return {
    ratio: Math.round(((up - down) / total) * 1000) / 1000,
    upSharePct: Math.round((up / total) * 1000) / 10,
    bars: rows.length,
  };
}

const VOLUME_FLOW_LABEL = '수급(거래량 방향)';

export function applyUsVolumeFlowOverlay(input: {
  card: ScannerSignalCard;
  candles: readonly Candle[];
  nowMs: number;
}): ScannerSignalCard {
  const { card, candles, nowMs } = input;
  if (card.direction !== 'LONG') return card;
  const snapshot = usVolumeFlowFromCandles(candles);
  const observedAt = flowEvidenceObservedAt(card, nowMs);
  if (!snapshot) {
    return attachEvidence(card, {
      key: 'volume-flow',
      label: VOLUME_FLOW_LABEL,
      status: 'unverified',
      source: 'public-candles',
      observedAt,
      reasons: ['거래량 방향을 계산할 완료봉이 부족합니다.'],
    }, 0);
  }
  let delta = 0;
  if (snapshot.ratio >= 0.25) delta = 4;
  else if (snapshot.ratio <= -0.25) delta = -4;
  const directionText = snapshot.ratio > 0 ? '상승봉 거래량 우위' : snapshot.ratio < 0 ? '하락봉 거래량 우위' : '상승·하락 거래량 균형';
  return attachEvidence(card, {
    key: 'volume-flow',
    label: VOLUME_FLOW_LABEL,
    status: delta < 0 ? 'not_matched' : 'matched',
    source: 'public-candles',
    observedAt,
    reasons: [`${directionText} ${snapshot.upSharePct.toFixed(1)}% (최근 ${snapshot.bars}봉, 불균형 ${snapshot.ratio > 0 ? '+' : ''}${snapshot.ratio.toFixed(2)})`],
  }, delta);
}

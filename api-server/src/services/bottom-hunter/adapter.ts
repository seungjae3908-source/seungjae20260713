/**
 * Bottom Hunter S1.0 — 데이터 어댑터 (읽기 전용).
 *
 * - 캔들: /opt/stock-app/data/ml/indicator-research/candles-all/{LANE}/{SYMBOL}_{TF}.json
 * - KR 수급: /opt/stock-app/data/ml/flows/{SYMBOL}.jsonl
 * - 유니버스: data/all-market-research/universe.json 계열 경로
 *
 * PIT 규칙:
 *   1) 봉 인덱스 ≤ i (마지막 확정 봉만 평가)
 *   2) 확정 봉만 사용: bar.time + tfMs <= asof (진행 중 봉 배제)
 *   3) KR 수급은 평가 봉 날짜(KST) 이전 영업일까지만(엔진에서 dt < asofDate 필터)
 *   4) 파일이 없거나 깨지면 0/false 로 대체하지 않고 명시적 오류/결측을 반환
 *
 * 이 모듈은 주문·거래 API 를 호출하지 않는다. executionAuthority=NONE.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { LaneId } from './config';
import type { Candle, FlowPoint } from './engine';

export type Timeframe = '1D' | '60m' | '4H';

export const TF_MS: Record<Timeframe, number> = {
  '1D': 24 * 3600 * 1000,
  '60m': 3600 * 1000,
  '4H': 4 * 3600 * 1000,
};

export interface UniverseSymbol {
  symbol: string;
  name?: string | null;
  medianDailyValue?: number | null;
  historyDays?: number | null;
  zeroValueShare?: number | null;
  board?: string | null;
}

export interface UniverseLane {
  symbols: UniverseSymbol[];
  source?: string;
  listedCount?: number;
  probedCount?: number;
  selectedCount?: number;
}

export interface UniverseFile {
  generatedAt?: string;
  sourceState?: unknown;
  survivorshipBiasNote?: string;
  lanes: Partial<Record<LaneId, UniverseLane>>;
}

export function resolveDataRoot(): string {
  return process.env.BOTTOM_HUNTER_DATA_ROOT?.trim() || '/opt/stock-app/data/ml';
}

export function resolveCandlesRoot(dataRoot = resolveDataRoot()): string {
  return process.env.BOTTOM_HUNTER_CANDLES_ROOT?.trim()
    || path.join(dataRoot, 'indicator-research', 'candles-all');
}

export function resolveFlowsRoot(dataRoot = resolveDataRoot()): string {
  return process.env.BOTTOM_HUNTER_FLOWS_ROOT?.trim() || path.join(dataRoot, 'flows');
}

export function resolveStateDir(dataRoot = resolveDataRoot()): string {
  return process.env.BOTTOM_HUNTER_STATE_DIR?.trim() || path.join(dataRoot, 'bottom-hunter');
}

export function resolveUniversePathCandidates(dataRoot = resolveDataRoot()): string[] {
  const list: string[] = [];
  const envPath = process.env.BOTTOM_HUNTER_UNIVERSE_PATH?.trim();
  if (envPath) list.push(envPath);
  list.push(path.join(dataRoot, 'bottom-hunter', 'universe.json'));
  list.push(path.join(dataRoot, 'all-market-research', 'universe.json'));
  list.push('/root/seungjae20260713/data/all-market-research/universe.json');
  list.push(path.join(process.cwd(), 'data', 'all-market-research', 'universe.json'));
  list.push(path.join(process.cwd(), '..', 'data', 'all-market-research', 'universe.json'));
  return list;
}

export function findUniversePath(dataRoot = resolveDataRoot()): string | null {
  for (const candidate of resolveUniversePathCandidates(dataRoot)) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // 다음 후보 경로 검사
    }
  }
  return null;
}

export type UniverseReadResult =
  | { ok: true; path: string; generatedAt: string | null; lanes: Partial<Record<LaneId, UniverseLane>> }
  | { ok: false; error: string; tried: string[] };

/** 유니버스 읽기. 수집 실패와 "종목 0개"를 구분하기 위해 ok 플래그를 반환한다. */
export async function readUniverse(universePath?: string, dataRoot = resolveDataRoot()): Promise<UniverseReadResult> {
  const tried = universePath ? [universePath] : resolveUniversePathCandidates(dataRoot);
  const target = universePath ?? findUniversePath(dataRoot);
  if (!target) return { ok: false, error: 'UNIVERSE_FILE_NOT_FOUND', tried };
  try {
    const raw = await fsp.readFile(target, 'utf8');
    const parsed = JSON.parse(raw) as UniverseFile;
    if (!parsed || typeof parsed !== 'object' || !parsed.lanes) {
      return { ok: false, error: 'UNIVERSE_FILE_INVALID', tried };
    }
    const lanes: Partial<Record<LaneId, UniverseLane>> = {};
    for (const lane of ['KR', 'US', 'SPOT', 'FUTURES'] as LaneId[]) {
      const entry = parsed.lanes[lane];
      if (!entry || !Array.isArray(entry.symbols)) continue;
      lanes[lane] = {
        ...entry,
        symbols: entry.symbols.filter((s) => s && typeof s.symbol === 'string' && s.symbol.length > 0),
      };
    }
    return { ok: true, path: target, generatedAt: parsed.generatedAt ?? null, lanes };
  } catch (error) {
    return { ok: false, error: `UNIVERSE_READ_ERROR: ${(error as Error).message}`, tried };
  }
}

export type CandleFileRead =
  | { ok: true; candles: Candle[]; source: string | null; rowCount: number; invalidRows: number }
  | { ok: false; error: 'FILE_NOT_FOUND' | 'PARSE_ERROR' | 'NO_ROWS' | 'READ_ERROR'; message: string };

function toFinite(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** 캔들 파일 읽기 + 정렬·중복 제거. OHLC·volume 이 유한수가 아닌 행은 버리고 invalidRows 로 계수한다. */
export async function readCandleFile(filePath: string): Promise<CandleFileRead> {
  let raw: string;
  try {
    raw = await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, error: 'FILE_NOT_FOUND', message: filePath };
    return { ok: false, error: 'READ_ERROR', message: `${filePath}: ${(error as Error).message}` };
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, error: 'PARSE_ERROR', message: `${filePath}: ${(error as Error).message}` };
  }
  const rows = Array.isArray(parsed?.rows) ? parsed.rows : null;
  if (!rows) return { ok: false, error: 'PARSE_ERROR', message: `${filePath}: rows 배열 없음` };
  const byTime = new Map<number, Candle>();
  let invalidRows = 0;
  for (const row of rows) {
    const time = toFinite(row?.time);
    const open = toFinite(row?.open);
    const high = toFinite(row?.high);
    const low = toFinite(row?.low);
    const close = toFinite(row?.close);
    const volume = toFinite(row?.volume) ?? 0;
    if (time === null || open === null || high === null || low === null || close === null) {
      invalidRows++;
      continue;
    }
    if (open <= 0 || high <= 0 || low <= 0 || close <= 0) {
      invalidRows++;
      continue;
    }
    byTime.set(time, { time, open, high, low, close, volume });
  }
  if (byTime.size === 0) return { ok: false, error: 'NO_ROWS', message: `${filePath}: 유효 행 0개` };
  const candles = [...byTime.values()].sort((a, b) => a.time - b.time);
  return {
    ok: true,
    candles,
    source: typeof parsed?.source === 'string' ? parsed.source : null,
    rowCount: rows.length,
    invalidRows,
  };
}

export function candleFilePath(lane: LaneId, symbol: string, suffix: string, dataRoot = resolveDataRoot()): string {
  return path.join(resolveCandlesRoot(dataRoot), lane, `${symbol}${suffix}`);
}

export async function readLaneCandles(
  lane: LaneId,
  symbol: string,
  suffix: string,
  dataRoot = resolveDataRoot(),
): Promise<CandleFileRead> {
  return readCandleFile(candleFilePath(lane, symbol, suffix, dataRoot));
}

/** 진행 중 봉 제거: bar.time + tfMs <= asof 인 봉만 남긴다(확정 봉만). */
export function cutClosedBars(candles: Candle[], tfMs: number, asofMs: number): Candle[] {
  return candles.filter((c) => c.time + tfMs <= asofMs);
}

/** 수급 jsonl 읽기. 라인이 깨진 경우 건너뛰고 카운트만 남긴다(0으로 대체하지 않음). */
export async function readFlowsFile(
  symbol: string,
  dataRoot = resolveDataRoot(),
): Promise<{ ok: boolean; flows: FlowPoint[]; badLines: number; message?: string }> {
  const filePath = path.join(resolveFlowsRoot(dataRoot), `${symbol}.jsonl`);
  let raw: string;
  try {
    raw = await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, flows: [], badLines: 0, message: code === 'ENOENT' ? 'FILE_NOT_FOUND' : (error as Error).message };
  }
  const flows: FlowPoint[] = [];
  let badLines = 0;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed);
      if (typeof row?.dt !== 'string' || !/^\d{8}$/.test(row.dt)) {
        badLines++;
        continue;
      }
      flows.push({
        dt: row.dt,
        instNetDaily: toFinite(row.instNetDaily),
        foreignNetDaily: toFinite(row.foreignNetDaily),
      });
    } catch {
      badLines++;
    }
  }
  flows.sort((a, b) => (a.dt < b.dt ? -1 : a.dt > b.dt ? 1 : 0));
  return { ok: true, flows, badLines };
}

/** 신선도: 마지막 확정 봉 마감 시각 기준 경과 초. */
export function barFreshnessSec(lastBarTime: number, tfMs: number, asofMs: number): number {
  return Math.max(0, Math.floor((asofMs - (lastBarTime + tfMs)) / 1000));
}

export function fileExistsSync(filePath: string): boolean {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

export async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(payload), 'utf8');
  await fsp.rename(tmp, filePath);
}

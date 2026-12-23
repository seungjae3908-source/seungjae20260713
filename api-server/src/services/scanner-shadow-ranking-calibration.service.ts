/**
 * 신호검색기 그림자 학습 랭킹 보정 — labels.jsonl(결산된 거래)과 candidates.jsonl(품질점수)을
 * id 로 조인해 시장·품질점수 구간·컨텍스트(시간봉+방향, KST 시간대, 거래량 구간)별 랭킹 점수
 * 가감값을 산정한다.
 *
 * 경계:
 *  - 관측 데이터에서 산정한 랭킹 순서 보정일 뿐 주문 권한·실거래 플래그를 만들지 않는다.
 *  - 같은 종목·시간봉·방향의 반복 관측은 하나의 에피소드로 중복 제거한다(표본 부풀림 방지).
 *  - 표본이 부족한 시장·구간은 전 시장 통계로 대체하고, 그것도 부족하면 0(중립)이다.
 *  - 컨텍스트 보정은 시간순 앞/뒤 절반의 손익 부호가 모두 일치할 때만 적용한다(우연 배제).
 *  - 파일이 없거나 깨졌으면 null(보정 없음) — 스캔을 실패시키지 않는다.
 */
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { episodeKey, episodeWindowMs, selectIndependentEpisodes } from '../research/episode-dedupe';

export const SHADOW_QUALITY_BAND_MIN_SAMPLES = 30;
/** 컨텍스트 보정 최소 독립 표본. 품질점수 구간(30)보다 엄격하게 둔다. */
export const SHADOW_CONTEXT_MIN_SAMPLES = 50;
export const SHADOW_RANKING_CALIBRATION_TTL_MS = 10 * 60_000;
/** 대용량 jsonl 파싱 중 이벤트루프를 양보할 줄 간격(운영 실측 14k행 ≈ 0.5초). */
const PARSE_CHUNK_LINES = 400;
/** 서버 기동 직후 첫 요청이 파싱을 기다리지 않도록 마지막 계산 결과를 저장하는 파일. */
const RANKING_CALIBRATION_CACHE_FILE = 'ranking-calibration.cache.json';

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export const SHADOW_QUALITY_BANDS = ['0-19', '20-39', '40-59', '60-79', '80-100'] as const;
export type ShadowQualityBand = typeof SHADOW_QUALITY_BANDS[number];

export interface ShadowCalibrationSample {
  lane: string;
  qualityScore: number;
  netPct: number;
  /** 이하 필드는 선택 — 있으면 컨텍스트 보정과 에피소드 중복 제거에 사용한다. */
  symbol?: string;
  timeframe?: string;
  direction?: string;
  atMs?: number;
  volumeRatio?: number | null;
  /** 상위 시간봉 정렬 점수(htfScore). 있으면 시간봉별 추세 정렬 보정에 쓴다. */
  htfScore?: number | null;
}

export interface ShadowContextAdjustments {
  /** 키: `${lane}:${timeframe}:${direction}` (예: FUTURES:4H:SHORT). */
  timeframeDirection: Record<string, number>;
  /** 키: `${lane}:${KST 시간대}` (예: FUTURES:06-12). */
  session: Record<string, number>;
  /** 키: `${lane}:${거래량 구간}` (예: SPOT:>=1.2). */
  volume: Record<string, number>;
  /** 키: `${lane}:${시간봉}:${htf 구간}` (예: FUTURES:4H:<0). 없으면 레인 보정으로 대체한다. */
  htfTimeframe?: Record<string, number>;
  /** 키: `${lane}:${htf 구간}` (예: FUTURES:<0). */
  htf?: Record<string, number>;
}

export interface ScannerShadowRankingCalibration {
  generatedAt: string;
  sampleCount: number;
  globalBands: Record<ShadowQualityBand, number>;
  lanes: Record<string, { samples: number; bands: Record<ShadowQualityBand, number> }>;
  contextAdjustments: ShadowContextAdjustments;
  note: string;
}

function learningDir(): string {
  return process.env.SIGNAL_LEARNING_DIR?.trim() || '/opt/stock-app/data/ml/signal-shadow';
}

export function scannerShadowQualityBand(score: number | null | undefined): ShadowQualityBand | null {
  if (typeof score !== 'number' || !Number.isFinite(score)) return null;
  if (score < 20) return '0-19';
  if (score < 40) return '20-39';
  if (score < 60) return '40-59';
  if (score < 80) return '60-79';
  return '80-100';
}

/** KST(UTC+9, 서머타임 없음) 기준 6시간 구간. 랭킹 보정 키와 카드 판정이 같은 규칙을 쓴다. */
export function shadowKstSessionBand(ms: number | null | undefined): '00-06' | '06-12' | '12-18' | '18-24' | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const kstMs = ms + 9 * 3_600_000;
  const hour = Math.floor((((kstMs % 86_400_000) + 86_400_000) % 86_400_000) / 3_600_000);
  if (hour < 6) return '00-06';
  if (hour < 12) return '06-12';
  if (hour < 18) return '12-18';
  return '18-24';
}

/** 상위 시간봉 정렬 구간. 1H·4H·1D 추세에 역행(<0)하면 실측 승률이 낮았다. */
export function shadowHtfBand(htfScore: number | null | undefined): '<0' | '0-0.49' | '>=0.5' | null {
  if (typeof htfScore !== 'number' || !Number.isFinite(htfScore)) return null;
  if (htfScore < 0) return '<0';
  if (htfScore >= 0.5) return '>=0.5';
  return '0-0.49';
}

export function shadowVolumeBand(volumeRatio: number | null | undefined): '<0.5' | '0.5-0.8' | '0.8-1.2' | '>=1.2' | null {
  if (typeof volumeRatio !== 'number' || !Number.isFinite(volumeRatio)) return null;
  if (volumeRatio < 0.5) return '<0.5';
  if (volumeRatio < 0.8) return '0.5-0.8';
  if (volumeRatio < 1.2) return '0.8-1.2';
  return '>=1.2';
}

/**
 * 구간 보정 규칙(표본 30건 이상일 때만):
 *  - 승률 ≥55% & 평균 순손익 > 0.2% → +6
 *  - 승률 ≥40% & 평균 순손익 ≥0 → +4
 *  - 평균 순손익 ≤ -0.5% → -6
 *  - 승률 <30% & 평균 순손익 <0 → -4
 */
export function shadowBandAdjustment(samples: readonly ShadowCalibrationSample[]): number {
  if (samples.length < SHADOW_QUALITY_BAND_MIN_SAMPLES) return 0;
  const wins = samples.filter((sample) => sample.netPct > 0).length / samples.length * 100;
  const net = samples.reduce((sum, sample) => sum + sample.netPct, 0) / samples.length;
  if (wins >= 55 && net > 0.2) return 6;
  if (wins >= 40 && net >= 0) return 4;
  if (net <= -0.5) return -6;
  if (wins < 30 && net < 0) return -4;
  return 0;
}

function splitStats(samples: readonly ShadowCalibrationSample[]): { win: number; net: number } | null {
  if (!samples.length) return null;
  const wins = samples.filter((sample) => sample.netPct > 0).length / samples.length * 100;
  const net = samples.reduce((sum, sample) => sum + sample.netPct, 0) / samples.length;
  return { win: wins, net };
}

/**
 * 컨텍스트 보정: 표본 50건 이상 + 시간순 앞/뒤 절반의 손익 부호가 모두 보정 방향과 같을 때만 적용.
 * 과거 절반에서만 좋았던 구간(레짐 변화)은 0 으로 둔다.
 */
export function stableContextAdjustment(samples: readonly ShadowCalibrationSample[]): number {
  if (samples.length < SHADOW_CONTEXT_MIN_SAMPLES) return 0;
  const full = shadowBandAdjustment(samples);
  if (full === 0) return 0;
  const timed = samples
    .filter((sample) => typeof sample.atMs === 'number' && Number.isFinite(sample.atMs))
    .sort((left, right) => (left.atMs as number) - (right.atMs as number));
  if (timed.length < SHADOW_CONTEXT_MIN_SAMPLES) return 0;
  const mid = Math.floor(timed.length / 2);
  const early = splitStats(timed.slice(0, mid));
  const late = splitStats(timed.slice(mid));
  if (!early || !late) return 0;
  if (full > 0) {
    return early.net > 0 && late.net > 0 && early.win >= 30 && late.win >= 30 ? full : 0;
  }
  return early.net < 0 && late.net < 0 ? full : 0;
}

function emptyBands(): Record<ShadowQualityBand, number> {
  return { '0-19': 0, '20-39': 0, '40-59': 0, '60-79': 0, '80-100': 0 };
}

function emptyContextAdjustments(): ShadowContextAdjustments {
  return { timeframeDirection: {}, session: {}, volume: {}, htfTimeframe: {}, htf: {} };
}

function pushGroup(map: Map<string, ShadowCalibrationSample[]>, key: string, sample: ShadowCalibrationSample): void {
  const list = map.get(key);
  if (list) list.push(sample);
  else map.set(key, [sample]);
}

function deriveContextAdjustments(samples: readonly ShadowCalibrationSample[]): ShadowContextAdjustments {
  const timeframeDirection = new Map<string, ShadowCalibrationSample[]>();
  const session = new Map<string, ShadowCalibrationSample[]>();
  const volume = new Map<string, ShadowCalibrationSample[]>();
  const htfTimeframe = new Map<string, ShadowCalibrationSample[]>();
  const htf = new Map<string, ShadowCalibrationSample[]>();
  for (const sample of samples) {
    if (sample.timeframe && sample.direction && sample.direction !== 'NEUTRAL') {
      pushGroup(timeframeDirection, `${sample.lane}:${sample.timeframe}:${sample.direction}`, sample);
    }
    const sessionBand = shadowKstSessionBand(sample.atMs);
    if (sessionBand) pushGroup(session, `${sample.lane}:${sessionBand}`, sample);
    const volumeBand = shadowVolumeBand(sample.volumeRatio);
    if (volumeBand) pushGroup(volume, `${sample.lane}:${volumeBand}`, sample);
    const htfBand = shadowHtfBand(sample.htfScore);
    if (htfBand) {
      if (sample.timeframe) pushGroup(htfTimeframe, `${sample.lane}:${sample.timeframe}:${htfBand}`, sample);
      pushGroup(htf, `${sample.lane}:${htfBand}`, sample);
    }
  }
  const collect = (map: Map<string, ShadowCalibrationSample[]>, keepZero = false): Record<string, number> => {
    const output: Record<string, number> = {};
    for (const [key, list] of map) {
      const adjustment = stableContextAdjustment(list);
      if (adjustment !== 0 || keepZero) output[key] = adjustment;
    }
    return output;
  };
  return {
    timeframeDirection: collect(timeframeDirection),
    session: collect(session),
    volume: collect(volume),
    // htfTimeframe 은 0 도 남긴다: "이 시간봉은 평가했고 보정 없음"과 "표본 없음(레인 보정 사용)"을 구분한다.
    htfTimeframe: collect(htfTimeframe, true),
    htf: collect(htf),
  };
}

export function deriveScannerShadowRankingCalibration(
  samples: readonly ShadowCalibrationSample[],
  nowMs = Date.now(),
): ScannerShadowRankingCalibration {
  const globalSamples = new Map<ShadowQualityBand, ShadowCalibrationSample[]>();
  const laneSamples = new Map<string, Map<ShadowQualityBand, ShadowCalibrationSample[]>>();
  for (const band of SHADOW_QUALITY_BANDS) globalSamples.set(band, []);
  for (const sample of samples) {
    const band = scannerShadowQualityBand(sample.qualityScore);
    if (!band) continue;
    globalSamples.get(band)!.push(sample);
    let lane = laneSamples.get(sample.lane);
    if (!lane) {
      lane = new Map();
      for (const key of SHADOW_QUALITY_BANDS) lane.set(key, []);
      laneSamples.set(sample.lane, lane);
    }
    lane.get(band)!.push(sample);
  }
  const globalBands = emptyBands();
  for (const band of SHADOW_QUALITY_BANDS) {
    globalBands[band] = shadowBandAdjustment(globalSamples.get(band)!);
  }
  const lanes: ScannerShadowRankingCalibration['lanes'] = {};
  for (const [lane, bandMap] of laneSamples) {
    const bands = emptyBands();
    for (const band of SHADOW_QUALITY_BANDS) {
      const laneBandSamples = bandMap.get(band)!;
      bands[band] = laneBandSamples.length >= SHADOW_QUALITY_BAND_MIN_SAMPLES
        ? shadowBandAdjustment(laneBandSamples)
        : globalBands[band];
    }
    lanes[lane] = {
      samples: [...bandMap.values()].reduce((sum, list) => sum + list.length, 0),
      bands,
    };
  }
  const contextAdjustments = deriveContextAdjustments(samples);
  const used = [...globalSamples.values()].reduce((sum, list) => sum + list.length, 0);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    sampleCount: used,
    globalBands,
    lanes,
    contextAdjustments,
    note: `그림자 결산 ${used}건(반복 관측 중복 제거) 기준 품질점수·컨텍스트 구간별 랭킹 보정(관측용, 주문 권한 없음).`,
  };
}

interface MinimalCandidate {
  lane: string;
  qualityScore: number;
  symbol?: string;
  timeframe?: string;
  direction?: string;
  atMs?: number;
  volumeRatio?: number | null;
  htfScore?: number | null;
}

function parseCandidateMinimal(line: string): { id: string; candidate: MinimalCandidate } | null {
  try {
    const parsed = JSON.parse(line) as {
      id?: unknown; lane?: unknown; qualityScore?: unknown; symbol?: unknown;
      timeframe?: unknown; direction?: unknown; at?: unknown; features?: unknown; htfScore?: unknown;
    };
    if (typeof parsed.id !== 'string' || typeof parsed.lane !== 'string' || typeof parsed.qualityScore !== 'number') return null;
    const atMs = typeof parsed.at === 'string' ? Date.parse(parsed.at) : Number.NaN;
    const volumeRatio = Array.isArray(parsed.features) && typeof parsed.features[1] === 'number' && Number.isFinite(parsed.features[1])
      ? parsed.features[1]
      : null;
    return {
      id: parsed.id,
      candidate: {
        lane: parsed.lane,
        qualityScore: parsed.qualityScore,
        ...(typeof parsed.symbol === 'string' ? { symbol: parsed.symbol } : {}),
        ...(typeof parsed.timeframe === 'string' ? { timeframe: parsed.timeframe } : {}),
        ...(typeof parsed.direction === 'string' ? { direction: parsed.direction } : {}),
        ...(Number.isFinite(atMs) ? { atMs } : {}),
        volumeRatio,
        htfScore: typeof parsed.htfScore === 'number' && Number.isFinite(parsed.htfScore) ? parsed.htfScore : null,
      },
    };
  } catch {
    return null;
  }
}

function parseResolvedLabel(line: string): { id: string; netPct: number } | null {
  try {
    const parsed = JSON.parse(line) as { id?: unknown; outcome?: unknown; netPct?: unknown };
    if (typeof parsed.id !== 'string') return null;
    if (parsed.outcome !== 'TAKE' && parsed.outcome !== 'STOP' && parsed.outcome !== 'TIMEOUT') return null;
    if (typeof parsed.netPct !== 'number' || !Number.isFinite(parsed.netPct)) return null;
    return { id: parsed.id, netPct: parsed.netPct };
  } catch {
    return null;
  }
}

/**
 * 같은 종목·시간봉·방향의 반복 관측(같은 거래)을 하나의 표본으로 합친다.
 * 스캐너는 진행 중 신호를 다시 보여주며 과거 기록은 관측 시각이 달라 같은 거래가
 * 여러 행으로 남아 있다. 시간 정보가 없는 입력(테스트)은 개별 표본으로 유지한다.
 */
export function dedupeShadowCalibrationSamples(samples: readonly ShadowCalibrationSample[]): ShadowCalibrationSample[] {
  const timed: ShadowCalibrationSample[] = [];
  const untimed: ShadowCalibrationSample[] = [];
  for (const sample of samples) {
    if (sample.symbol && sample.timeframe && typeof sample.atMs === 'number' && Number.isFinite(sample.atMs)) timed.push(sample);
    else untimed.push(sample);
  }
  if (!timed.length) return [...samples];
  timed.sort((left, right) => (left.atMs as number) - (right.atMs as number));
  const { selected } = selectIndependentEpisodes(timed, {
    keyOf: (sample) => episodeKey({
      lane: sample.lane,
      symbol: sample.symbol as string,
      timeframe: sample.timeframe as string,
      direction: sample.direction ?? '',
    }),
    atMsOf: (sample) => sample.atMs as number,
    windowMsOf: (sample) => episodeWindowMs(sample.timeframe as string),
  });
  return [...selected, ...untimed];
}

/** 테스트·운영 공용: 두 jsonl 파일에서 보정값을 계산한다. 파일이 없으면 null. */
export async function computeScannerShadowRankingCalibration(
  dir = learningDir(),
  nowMs = Date.now(),
): Promise<ScannerShadowRankingCalibration | null> {
  let candidatesRaw: string;
  let labelsRaw: string;
  try {
    [candidatesRaw, labelsRaw] = await Promise.all([
      readFile(path.join(dir, 'candidates.jsonl'), 'utf8'),
      readFile(path.join(dir, 'labels.jsonl'), 'utf8'),
    ]);
  } catch {
    return null;
  }
  // 14k행 candidates + 5.6k행 labels 를 한 번에 파싱하면 이벤트루프가 0.5~1초 멈춘다.
  // 청크 단위로 양보해 다른 스캔 요청의 타이머·응답이 밀리지 않게 한다.
  const candidateById = new Map<string, MinimalCandidate>();
  const candidateLines = candidatesRaw.split('\n');
  for (let index = 0; index < candidateLines.length; index += 1) {
    const line = candidateLines[index];
    if (line.trim()) {
      const parsed = parseCandidateMinimal(line);
      if (parsed) candidateById.set(parsed.id, parsed.candidate);
    }
    if ((index + 1) % PARSE_CHUNK_LINES === 0) await yieldToEventLoop();
  }
  const samples: ShadowCalibrationSample[] = [];
  const labelLines = labelsRaw.split('\n');
  for (let index = 0; index < labelLines.length; index += 1) {
    const line = labelLines[index];
    if (line.trim()) {
      const label = parseResolvedLabel(line);
      const candidate = label ? candidateById.get(label.id) : undefined;
      if (label && candidate) {
        samples.push({
          lane: candidate.lane,
          qualityScore: candidate.qualityScore,
          netPct: label.netPct,
          ...(candidate.symbol ? { symbol: candidate.symbol } : {}),
          ...(candidate.timeframe ? { timeframe: candidate.timeframe } : {}),
          ...(candidate.direction ? { direction: candidate.direction } : {}),
          ...(candidate.atMs != null ? { atMs: candidate.atMs } : {}),
          volumeRatio: candidate.volumeRatio ?? null,
          htfScore: candidate.htfScore ?? null,
        });
      }
    }
    if ((index + 1) % PARSE_CHUNK_LINES === 0) await yieldToEventLoop();
  }
  return deriveScannerShadowRankingCalibration(dedupeShadowCalibrationSamples(samples), nowMs);
}

interface CalibrationCacheEntry {
  at: number;
  value: ScannerShadowRankingCalibration | null;
}

const calibrationCache = new Map<string, CalibrationCacheEntry>();
const calibrationInFlight = new Map<string, Promise<ScannerShadowRankingCalibration | null>>();

function cacheFilePath(dir: string): string {
  return path.join(dir, RANKING_CALIBRATION_CACHE_FILE);
}

async function readCalibrationCacheFile(dir: string): Promise<CalibrationCacheEntry | null> {
  try {
    const raw = await readFile(cacheFilePath(dir), 'utf8');
    const parsed = JSON.parse(raw) as { at?: unknown; value?: unknown };
    if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) return null;
    const value = parsed.value as Partial<ScannerShadowRankingCalibration> | null;
    if (!value || typeof value !== 'object' || typeof value.sampleCount !== 'number' || !value.lanes) return null;
    value.contextAdjustments = { ...emptyContextAdjustments(), ...(value.contextAdjustments ?? {}) };
    return { at: parsed.at, value: value as ScannerShadowRankingCalibration };
  } catch {
    return null;
  }
}

async function writeCalibrationCacheFile(dir: string, entry: CalibrationCacheEntry): Promise<void> {
  if (!entry.value) return;
  const target = cacheFilePath(dir);
  const temporary = `${target}.tmp-${process.pid}`;
  try {
    await writeFile(temporary, JSON.stringify(entry), 'utf8');
    await rename(temporary, target);
  } catch {
    // 캐시 파일 기록 실패는 스캔에 영향 없음 — 다음 요청에서 다시 계산한다.
  }
}

function refreshCalibration(dir: string, nowMs: number): Promise<ScannerShadowRankingCalibration | null> {
  const pending = calibrationInFlight.get(dir);
  if (pending) return pending;
  const promise = computeScannerShadowRankingCalibration(dir, nowMs)
    .then(async (value) => {
      calibrationCache.set(dir, { at: nowMs, value });
      if (value) await writeCalibrationCacheFile(dir, { at: nowMs, value });
      return value;
    })
    .catch(() => null)
    .finally(() => {
      calibrationInFlight.delete(dir);
    });
  calibrationInFlight.set(dir, promise);
  return promise;
}

/**
 * 보정값 로딩: TTL 내 값은 캐시로 즉시 반환한다.
 * TTL 이 지났거나 서버 기동 직후라도 이전 값(메모리→디스크 캐시)이 있으면 그 값을 즉시
 * 사용하고 갱신은 백그라운드에서 수행한다(stale-while-revalidate). 스캔 응답이
 * 14k행 jsonl 파싱을 기다리며 수 초 멈추지 않게 하기 위함이다.
 */
export async function loadScannerShadowRankingCalibration(options: {
  dir?: string;
  nowMs?: number;
  ttlMs?: number;
  force?: boolean;
} = {}): Promise<ScannerShadowRankingCalibration | null> {
  const dir = options.dir ?? learningDir();
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? SHADOW_RANKING_CALIBRATION_TTL_MS;
  const cached = calibrationCache.get(dir);
  if (!options.force && cached) {
    if (nowMs - cached.at < ttlMs) return cached.value;
    void refreshCalibration(dir, nowMs);
    return cached.value;
  }
  if (!options.force) {
    const disk = await readCalibrationCacheFile(dir);
    if (disk) {
      calibrationCache.set(dir, disk);
      if (nowMs - disk.at < ttlMs) return disk.value;
      void refreshCalibration(dir, nowMs);
      return disk.value;
    }
  }
  return refreshCalibration(dir, nowMs);
}

export function clearScannerShadowRankingCalibrationCache(): void {
  calibrationCache.clear();
  calibrationInFlight.clear();
}

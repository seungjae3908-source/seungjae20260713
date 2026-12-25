/**
 * 신호 그림자 학습 틱 — 후보 기록을 결산하고, 4시장별 메타 필터를 재학습·검증한다.
 *
 * 실행:
 *   node scripts/signal-shadow-tick.mjs --action resolve
 *   node scripts/signal-shadow-tick.mjs --action train
 *   node scripts/signal-shadow-tick.mjs --action resolve,train
 *
 * 원칙(정직성):
 *  - 주문 API를 호출하지 않는다. 봉 조회 + 파일 읽기/쓰기만 한다.
 *  - 실거래 플래그·자동매매 설정을 바꾸지 않는다. 여기서 만드는 파일은 '관찰 후보를
 *    거절 방향으로만 낮추는' 학습 필터이며, 게이트를 통과한 경우에만 활성화된다.
 *  - 표본이 부족하거나 검증 게이트를 통과하지 못하면 활성 필터를 내리고 이전 버전으로
 *    롤백한다. 성과를 지어내지 않는다.
 *  - 비용은 수수료+세금+스프레드+슬리피지+펀딩+FX 전부 반영한다(signal-quality.ts).
 */
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { trainLogistic, predictProbability, modelHash, type LogisticModel } from '../research/ml-model';
import { computePbo } from '../research/pbo';
import { computeRegimeDiagnostics, negativeRegimes } from '../research/regime-diagnostics';
import { episodeKey, episodeWindowMs, selectIndependentEpisodes } from '../research/episode-dedupe';
import { parseTrainTimeframes, trainTimeframeEligible } from '../research/train-timeframe';
import { sendTelegramMessage } from '../services/ml-ledger-telegram.service';
import { expectedSlotStarts, type ExchangeCalendarId } from '../services/market-trading-calendar';
import {
  NOISE_FEATURE_NAMES, aucScore, candleTimestampMs, closedQualityCandles, deflatedSharpeProbability,
  maxDrawdownFromReturns, settleShadowTrade, shadowHorizonBars, type QualityCandle, type SignalDirection, type SignalLane,
} from '../research/signal-quality';

type ShadowRecord = {
  id: string;
  at: string;
  lane: SignalLane;
  symbol: string;
  timeframe: string;
  direction: SignalDirection;
  signalId?: string;
  barAt: string;
  price: number;
  pass: boolean;
  reasons: string[];
  qualityScore: number;
  htfScore: number;
  targetPct: number | null;
  stopPct?: number | null;
  minTargetPct: number;
  atrPct?: number | null;
  costBps: number;
  features: number[];
  featureNames: string[];
  mlProbability: number | null;
};

type ShadowLabel = {
  id: string;
  lane: SignalLane;
  symbol: string;
  timeframe: string;
  direction: SignalDirection;
  barAt: string;
  outcome: 'TAKE' | 'STOP' | 'TIMEOUT' | 'NO_ENTRY' | 'EXPIRED';
  exitTs: string | null;
  exitPrice: number | null;
  grossPct: number | null;
  netPct: number | null;
  costBps: number;
  targetPct: number;
  stopPct: number;
  barsHeld: number | null;
  label: 0 | 1 | null;
  barrier?: 'ATR' | 'COST';
  resolvedAt: string;
  note: string;
};

const LANES: SignalLane[] = ['KR', 'US', 'SPOT', 'FUTURES'];
const LANE_API: Record<SignalLane, 'KR' | 'US' | 'UPBIT' | 'BITGET'> = { KR: 'KR', US: 'US', SPOT: 'UPBIT', FUTURES: 'BITGET' };

const GATES = {
  minLabels: 200,
  minSelectedTrades: 30,
  minOosAuc: 0.55,
  minAvgNetPct: 0.0001,
  minProfitFactor: 1.15,
  maxDrawdownPct: 15,
  maxPbo: 0.5,
  minDsr: 0.95,
};

// 학습 입력 시간봉은 화면·스캐너가 실제로 쓰는 시간봉(단타 5m · 스윙 4H)과 일치시킨다.
// 과거 수집분(15m/1H 등)을 섞으면 입력 분포가 다른 표본이 학습을 지배해 손실 방향 필터가
// 만들어지고, 정작 화면의 5m/4H 카드에는 맞지 않는 필터가 적용된다.
// (실측: labels.jsonl에 15m/1H가 다수 남아 FUTURES 15m LONG 승률 12.3% 등이 학습을 덮었다)
// env SIGNAL_LEARNING_TRAIN_TIMEFRAMES 로 조정 가능(빈 값이면 제한 없음).
const TRAIN_TIMEFRAMES = parseTrainTimeframes(process.env.SIGNAL_LEARNING_TRAIN_TIMEFRAMES);

function readArg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return process.env[`SIGNAL_LEARNING_${name.toUpperCase().replace(/-/gu, '_')}`] ?? fallback;
}

function normalizeTimeframe(tf: string): string {
  if (tf === '60m') return '1H';
  if (tf === '1H' || tf === '4H' || tf === '1D' || tf === '5m' || tf === '15m' || tf === '1m' || tf === '3m') return tf;
  return tf;
}

function candleUrl(base: string, api: 'KR' | 'US' | 'UPBIT' | 'BITGET', symbol: string, timeframe: string): string {
  const tf = normalizeTimeframe(timeframe);
  if (api === 'UPBIT') {
    const unitMap: Record<string, string> = { '1m': '1', '5m': '5', '15m': '15', '1H': '60', '4H': '240' };
    const unit = unitMap[tf];
    const marketCode = symbol.startsWith('KRW-') ? symbol : `KRW-${symbol}`;
    return unit
      ? `${base}/api/crypto/spot/candles?symbol=${encodeURIComponent(marketCode)}&unit=${unit}&count=200`
      : `${base}/api/crypto/spot/candles?symbol=${encodeURIComponent(marketCode)}&count=200`;
  }
  if (api === 'BITGET') {
    return `${base}/api/crypto/futures/candles?symbol=${encodeURIComponent(symbol)}&granularity=${encodeURIComponent(tf)}&limit=1000`;
  }
  return `${base}/api/stocks/${encodeURIComponent(symbol)}/candles?tf=${encodeURIComponent(tf)}`;
}

function normalizeCandles(payload: unknown): QualityCandle[] {
  const rows = (payload as { candles?: unknown[] } | null)?.candles;
  if (!Array.isArray(rows)) return [];
  const out: QualityCandle[] = [];
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    const stamp = row.time ?? row.ts ?? row.candleTime ?? row.openTime ?? row.timestamp;
    const ms = candleTimestampMs(stamp) ?? Number.NaN;
    const open = Number(row.open); const high = Number(row.high);
    const low = Number(row.low); const close = Number(row.close);
    const volume = Number(row.volume ?? row.baseVolume ?? 0);
    if (!Number.isFinite(ms) || ![open, high, low, close].every((value) => Number.isFinite(value) && value > 0)) continue;
    out.push({ ts: new Date(ms).toISOString(), open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  const seen = new Map<string, QualityCandle>();
  for (const candle of out) seen.set(String(candle.ts), candle);
  return [...seen.values()].sort((a, b) => Date.parse(String(a.ts)) - Date.parse(String(b.ts)));
}

function internalEmailFor(loginName: string): string {
  const normalized = loginName.trim().normalize('NFKC').toLowerCase();
  const digest = createHash('sha256').update(`seungjae-stock-account:${normalized}`).digest('hex');
  return `${digest.slice(0, 40)}@accounts.seungjae-stock.com`;
}

async function resolveToken(): Promise<string | null> {
  const bearer = readArg('bearer', '');
  if (bearer) return bearer;
  const loginId = readArg('login-id', '') || process.env.ML_LOGIN_ID || '';
  const loginPw = readArg('login-pw', '') || process.env.ML_LOGIN_PW || '';
  const url = process.env.SUPABASE_URL ?? '';
  const anonKey = process.env.SUPABASE_ANON_KEY ?? '';
  if (!loginId || !loginPw || !url || !anonKey) return null;
  try {
    const response = await fetch(`${url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: anonKey },
      body: JSON.stringify({ email: internalEmailFor(loginId), password: loginPw }),
    });
    if (!response.ok) return null;
    const body = await response.json() as { access_token?: string };
    return body.access_token ?? null;
  } catch {
    return null;
  }
}

async function readJsonl<T>(file: string): Promise<T[]> {
  try {
    const text = await readFile(file, 'utf8');
    return text.split('\n').filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line) as T]; } catch { return []; }
    });
  } catch {
    return [];
  }
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

const CALENDAR_BY_LANE: Partial<Record<SignalLane, ExchangeCalendarId>> = { KR: 'KRX', US: 'NYSE' };

/**
 * 신호 시각 이후 '완료된' 봉 개수. 주식은 거래소 달력(휴장일·주말·장외 시간 제외)으로,
 * 24시간 시장은 봉 경계 기준으로 센다. 장이 닫힌 동안에는 봉이 생기지 않으므로
 * 이 값이 지평(봉 개수)에 닿기 전에는 캔들을 조회하지 않는다.
 */
function completedBarsAfter(lane: SignalLane, recordAt: number, nowMs: number, barMs: number): number {
  if (!Number.isFinite(recordAt) || !(barMs > 0)) return 0;
  const calendar = CALENDAR_BY_LANE[lane];
  if (calendar) {
    return expectedSlotStarts(calendar, recordAt + 1, nowMs, barMs).filter((start) => start + barMs <= nowMs).length;
  }
  const grid = (value: number) => Math.floor(value / barMs);
  return Math.max(0, grid(nowMs - barMs) - grid(recordAt));
}

/**
 * 신호 시각 이후 첫 봉(진입 봉)의 시작 시각. 야간·주말·휴장일 동안 같은 종목에 대해 여러 번
 * 기록된 후보는 결국 같은 진입 봉에서 시작하므로, entryKey 로 묶어 한 번만 결산한다.
 */
function entryBarStartAfter(lane: SignalLane, recordAt: number, barMs: number): number | null {
  if (!Number.isFinite(recordAt) || !(barMs > 0)) return null;
  const calendar = CALENDAR_BY_LANE[lane];
  if (!calendar) return (Math.floor(recordAt / barMs) + 1) * barMs;
  const slots = expectedSlotStarts(calendar, recordAt + 1, recordAt + 14 * 86_400_000, barMs);
  return slots.length ? slots[0] : null;
}

async function actionResolve(dir: string, apiBase: string, token: string | null): Promise<Record<string, unknown>> {
  const records = await readJsonl<ShadowRecord>(path.join(dir, 'candidates.jsonl'));
  const labels = await readJsonl<ShadowLabel>(path.join(dir, 'labels.jsonl'));
  const labeledIds = new Set(labels.map((row) => row.id));
  const recordById = new Map<string, ShadowRecord>();
  for (const record of records) {
    if (!record?.id || !LANES.includes(record.lane)) continue;
    if (!recordById.has(record.id)) recordById.set(record.id, record);
  }
  const nowMs = Date.now();
  const pending = [...recordById.values()]
    .filter((record) => (
      !labeledIds.has(record.id)
      && (record.direction === 'LONG' || record.direction === 'SHORT')
      && Number.isFinite(Date.parse(record.barAt))
    ))
    .sort((left, right) => Date.parse(left.barAt) - Date.parse(right.barAt));
  // 같은 종목·시간봉·방향의 신호가 결산 지평 안에 반복 기록된 경우 한 번만 결산한다.
  // 겹치는 거래를 각각 라벨링하면 표본이 부풀고 학습/검증 분할이 오염된다.
  const episodeLast = new Map<string, number>();
  for (const label of labels) {
    const at = Date.parse(label.barAt);
    if (!Number.isFinite(at)) continue;
    const key = episodeKey({ lane: label.lane, symbol: label.symbol, timeframe: normalizeTimeframe(label.timeframe), direction: label.direction });
    const prev = episodeLast.get(key);
    if (prev == null || at > prev) episodeLast.set(key, at);
  }
  const candleCache = new Map<string, QualityCandle[]>();
  const newLabels: ShadowLabel[] = [];
  let pendingCount = 0;
  let deferredHorizon = 0;
  let deferredClosed = 0;
  let deferredBudget = 0;
  let skippedOld = 0;
  let skippedDuplicate = 0;
  let resolvedNow = 0;
  const resolvedByLane: Record<string, number> = {};
  const failures: Array<{ symbol: string; reason: string }> = [];

  // 전체 시간예산 — systemd/스크립트 타임아웃(420초) 전에 스스로 멈추고 진행분을 저장한다.
  const budgetMs = Math.max(30_000, Number(readArg('budget-ms', '330000')) || 330_000);
  const startedMs = Date.now();
  const budgetExceeded = () => Date.now() - startedMs >= budgetMs;
  const BAR_MS: Record<string, number> = {
    '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000,
    '1H': 3_600_000, '4H': 14_400_000, '1D': 86_400_000,
  };
  // 라벨은 25건마다 즉시 파일에 붙인다. 마지막에 한 번만 쓰면 프로세스가 타임아웃으로
  // 강제 종료될 때 그 틱의 결산이 통째로 사라져 영원히 진전이 없었다(실측 36회 연속 124).
  const flushLabels = async (force = false) => {
    if (!newLabels.length) return;
    if (!force && newLabels.length < 25) return;
    await mkdir(dir, { recursive: true });
    await appendFile(path.join(dir, 'labels.jsonl'), `${newLabels.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
    newLabels.splice(0, newLabels.length);
  };

  type EpisodeSlot = { record: ShadowRecord; api: 'KR' | 'US' | 'UPBIT' | 'BITGET'; tf: string; key: string };
  const dueSlots: EpisodeSlot[] = [];
  const episodeEntrySeen = new Set<string>();
  for (const record of pending) {
    const ageMs = nowMs - Date.parse(record.barAt);
    if (ageMs > 30 * 86_400_000) { skippedOld += 1; continue; }
    const api = LANE_API[record.lane];
    const tf = normalizeTimeframe(record.timeframe);
    const episode = episodeKey({ lane: record.lane, symbol: record.symbol, timeframe: tf, direction: record.direction });
    const recordAt = Date.parse(record.barAt);
    const lastEpisodeAt = episodeLast.get(episode);
    if (lastEpisodeAt != null && Math.abs(recordAt - lastEpisodeAt) < episodeWindowMs(tf)) { skippedDuplicate += 1; continue; }
    episodeLast.set(episode, recordAt);
    // 지평이 끝나기 전에는 결산이 PENDING(또는 조기 장벽 도달)에 그친다. 같은 봉을 매 틱
    // 다시 받아오면(실측 미결 3,982건·고유 캔들키 2,333개) 420초를 넘겨 타임아웃만 반복되고
    // 아무 라벨도 저장되지 않는다. 지평이 끝난 뒤 한 번만 평가하면 같은 결과가 나온다.
    // 휴장일·야간에는 봉이 생기지 않으므로 달력 시간이 아니라 '완료된 봉 개수'로 판정한다.
    const maxBars = shadowHorizonBars(tf);
    const barMs = BAR_MS[tf] ?? 3_600_000;
    const completedBars = completedBarsAfter(record.lane, recordAt, nowMs, barMs);
    if (completedBars < maxBars) {
      if (completedBars === 0) deferredClosed += 1; else deferredHorizon += 1;
      continue;
    }
    // 장이 닫힌 동안(야간·주말·휴장일) 같은 진입 봉을 가리키는 중복 후보는 대표 1건만 결산한다.
    const entryStart = entryBarStartAfter(record.lane, recordAt, barMs);
    if (entryStart != null) {
      const entryKey = `${episode}|${entryStart}`;
      if (episodeEntrySeen.has(entryKey)) { skippedDuplicate += 1; continue; }
      episodeEntrySeen.add(entryKey);
    }
    dueSlots.push({ record, api, tf, key: `${api}:${record.symbol}:${tf}` });
  }

  // 같은 종목·시간봉 캔들은 한 번만 조회한다. 주식 캔들 조회가 실측 2초까지 걸리고
  // 공급자 게이트 대기도 있어 4개 동시 조회 + 전체 예산으로 제한한다(예산 초과분은 다음 틱).
  const uniqueKeys: string[] = [];
  const keySlot = new Map<string, EpisodeSlot>();
  for (const slot of dueSlots) {
    if (!keySlot.has(slot.key)) { keySlot.set(slot.key, slot); uniqueKeys.push(slot.key); }
  }
  let nextKeyIndex = 0;
  const fetchWorker = async () => {
    for (;;) {
      if (budgetExceeded()) return;
      const index = nextKeyIndex;
      nextKeyIndex += 1;
      if (index >= uniqueKeys.length) return;
      const key = uniqueKeys[index];
      const slot = keySlot.get(key);
      if (!slot) continue;
      try {
        const response = await fetch(candleUrl(apiBase, slot.api, slot.record.symbol, slot.tf), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) {
          failures.push({ symbol: slot.record.symbol, reason: `HTTP_${response.status}` });
          candleCache.set(key, []);
          continue;
        }
        candleCache.set(key, closedQualityCandles(normalizeCandles(await response.json()), slot.tf, nowMs));
      } catch (error) {
        failures.push({ symbol: slot.record.symbol, reason: error instanceof Error ? error.message.slice(0, 80) : 'FETCH_FAILED' });
        candleCache.set(key, []);
      }
    }
  };
  await Promise.all([fetchWorker(), fetchWorker(), fetchWorker(), fetchWorker()]);

  for (const slot of dueSlots) {
    const record = slot.record;
    const tf = slot.tf;
    const candles = candleCache.get(slot.key);
    if (!candles) { deferredBudget += 1; continue; }
    if (!candles.length) continue;
    // 장벽은 변동성(ATR) 기반으로 잡는다. 비용 하한(목표=왕복비용×3, 손절=목표/2)만 쓰면
    // 15분봉처럼 변동성이 큰 시장에서 손절이 몇 봉 안에 먼저 맞아 라벨이 전멸한다.
    // ATR 은 신호 시점 피처(features[atrPct])로 고정되어 미래 참조가 없다.
    const atrFromRecord = Number(record.atrPct);
    const atrFeatureIndex = NOISE_FEATURE_NAMES.indexOf('atrPct');
    const atrRaw = Number.isFinite(atrFromRecord) && atrFromRecord > 0
      ? atrFromRecord
      : Array.isArray(record.features) ? Number(record.features[atrFeatureIndex]) : Number.NaN;
    const atrPct = Number.isFinite(atrRaw) && atrRaw > 0 ? atrRaw : 0;
    const planTarget = record.targetPct != null && record.targetPct > 0 ? record.targetPct : 0;
    const planStop = record.stopPct != null && Number.isFinite(record.stopPct) && record.stopPct > 0 ? record.stopPct : 0;
    const costTarget = record.minTargetPct > 0 ? record.minTargetPct : 0;
    let targetPct: number;
    let stopPct: number;
    let barrier: 'ATR' | 'COST';
    if (atrPct > 0) {
      barrier = 'ATR';
      // 카드에 표시된 손절(planStop)과 ATR 하한 중 넓은 쪽을 쓴다. 라벨이 카드보다
      // 좁은 손절(ATR×1.25만)로 평가하면 1~2봉 노이즈에 손절 라벨이 대량 생성돼
      // 표시된 계획과 통계가 어긋난다.
      stopPct = Math.max(0.2, Math.round(Math.max(atrPct * 1.25, planStop) * 1000) / 1000);
      const desired = Math.max(planTarget, costTarget, Math.round(atrPct * 2.5 * 1000) / 1000, stopPct * 2);
      // 목표는 손절의 최대 3배(3R)로 제한한다. 카드 목표가 비정상적으로 크면(일봉 30% 등)
      // 시험 지평 안에 닿지 못해 전부 TIMEOUT 으로 왜곡된다.
      targetPct = Math.min(desired, Math.round(stopPct * 3 * 1000) / 1000);
    } else {
      barrier = 'COST';
      targetPct = Math.max(planTarget, costTarget);
      stopPct = Math.max(0.2, planStop, targetPct / 2);
    }
    if (!(targetPct > 0)) continue;
    const settled = settleShadowTrade({
      candles,
      signalBarTs: record.barAt,
      direction: record.direction,
      targetPct,
      stopPct,
      costBps: record.costBps,
      maxBars: shadowHorizonBars(tf),
      nowMs,
    });
    if (settled.outcome === 'PENDING') { pendingCount += 1; continue; }
    if (settled.outcome === 'NO_ENTRY') continue;
    const netPct = settled.netPct;
    newLabels.push({
      id: record.id, lane: record.lane, symbol: record.symbol, timeframe: tf, direction: record.direction,
      barAt: record.barAt, outcome: settled.outcome, exitTs: settled.exitTs, exitPrice: settled.exitPrice,
      grossPct: settled.grossPct, netPct, costBps: record.costBps, targetPct, stopPct,
      barsHeld: settled.barsHeld,
      label: netPct == null ? null : netPct > 0 ? 1 : 0,
      barrier,
      resolvedAt: new Date(nowMs).toISOString(),
      note: '다음 봉 시가 진입 · 전 비용(수수료+세금+스프레드+슬리피지+펀딩+FX) 차감 · 관측용',
    });
    resolvedNow += 1;
    resolvedByLane[record.lane] = (resolvedByLane[record.lane] ?? 0) + 1;
    await flushLabels();
  }
  await flushLabels(true);
  const byLane: Record<string, { open: number; resolved: number }> = {};
  for (const lane of LANES) {
    byLane[lane] = {
      open: pending.filter((record) => record.lane === lane).length,
      resolved: resolvedByLane[lane] ?? 0,
    };
  }
  return {
    at: new Date(nowMs).toISOString(),
    action: 'resolve',
    records: recordById.size,
    labelsExisting: labels.length,
    resolvedNow,
    pending: pendingCount,
    dueEpisodes: dueSlots.length,
    candleKeys: uniqueKeys.length,
    fetchedKeys: candleCache.size,
    deferredHorizon,
    deferredClosed,
    deferredBudget,
    skippedOld,
    skippedDuplicate,
    elapsedMs: Date.now() - startedMs,
    byLane,
    failures: failures.slice(0, 10),
    note: '그림자 결산입니다. 주문 없음. 지평 종료 후 1회 평가, 4동시 조회, 시간예산 내 분할 저장.',
  };
}

interface TrainingRow {
  ts: string;
  x: number[];
  y: number;
  netPct: number;
}

function evaluateSelected(rows: TrainingRow[], probabilities: number[], threshold: number) {
  const selected: number[] = [];
  let wins = 0;
  for (let i = 0; i < rows.length; i += 1) {
    if (probabilities[i] < threshold) continue;
    selected.push(rows[i].netPct);
    if (rows[i].netPct > 0) wins += 1;
  }
  const trades = selected.length;
  const avg = trades ? selected.reduce((a, b) => a + b, 0) / trades : null;
  const gains = selected.filter((value) => value > 0).reduce((a, b) => a + b, 0);
  const losses = Math.abs(selected.filter((value) => value <= 0).reduce((a, b) => a + b, 0));
  const profitFactor = trades === 0 ? null : losses > 0 ? gains / losses : gains > 0 ? 99 : 0;
  const dsr = deflatedSharpeProbability(selected, Math.max(1, 7));
  return {
    trades,
    winRate: trades ? wins / trades : null,
    avgNetPct: avg,
    profitFactor,
    maxDrawdownPct: maxDrawdownFromReturns(selected),
    deflatedSharpe: dsr?.dsr ?? null,
    sharpe: dsr?.sharpe ?? null,
  };
}

function quantile(values: number[], q: number): number {
  if (!values.length) return 0.5;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[idx];
}

async function activePath(dir: string, lane: SignalLane): Promise<string> {
  return path.join(dir, `active-filter-${lane}.json`);
}

async function previousPath(dir: string, lane: SignalLane): Promise<string> {
  return path.join(dir, `previous-filter-${lane}.json`);
}

async function rollbackLane(dir: string, lane: SignalLane, reason: string): Promise<{ rolledBack: boolean; active: boolean }> {
  const active = await activePath(dir, lane);
  const previous = await previousPath(dir, lane);
  const historyDir = path.join(dir, 'history');
  await mkdir(historyDir, { recursive: true });
  let hadActive = false;
  try {
    const stat = await readFile(active, 'utf8');
    hadActive = true;
    await writeFile(path.join(historyDir, `rolled-back-${lane}-${Date.now()}.json`), stat, 'utf8');
    const prev = await readFile(previous, 'utf8');
    await writeFile(active, prev, 'utf8');
    return { rolledBack: true, active: true };
  } catch {
    if (hadActive) {
      try { await rename(active, path.join(historyDir, `deactivated-${lane}-${Date.now()}.json`)); } catch { /* ignore */ }
    }
    return { rolledBack: hadActive, active: false };
  }
}

/**
 * 활성화된 학습 필터의 사후 모니터링. 활성화 이후 결산된 라벨이 100건 이상 쌓였는데
 * 평균 순손익이 음수이거나 PF<1 이면 자동으로 비활성화한다(성적 악화 시 자동 강등).
 * 다시 켜는 일은 없다 — 재활성화는 다음 학습 게이트(PASS)가 결정한다.
 */
async function monitorActiveFilters(
  dir: string,
  labels: readonly ShadowLabel[],
): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {};
  for (const lane of LANES) {
    const active = await readJson<{ status?: string; version?: number; trainedAt?: string } | null>(await activePath(dir, lane), null);
    if (!active || active.status !== 'ACTIVE' || !active.trainedAt) continue;
    const since = Date.parse(active.trainedAt);
    const after = labels.filter((label) => label.lane === lane && label.label != null
      && Number.isFinite(label.netPct) && label.resolvedAt && Date.parse(label.resolvedAt) > since);
    if (after.length < 100) {
      results[lane] = { monitored: after.length, demoted: false, reason: 'MONITOR_SAMPLE_PENDING' };
      continue;
    }
    const nets = after.map((label) => Number(label.netPct));
    const avg = nets.reduce((a, b) => a + b, 0) / nets.length;
    const gains = nets.filter((v) => v > 0).reduce((a, b) => a + b, 0);
    const losses = Math.abs(nets.filter((v) => v <= 0).reduce((a, b) => a + b, 0));
    const profitFactor = losses > 0 ? gains / losses : gains > 0 ? 99 : 0;
    if (avg < 0 || profitFactor < 1) {
      const activeFile = await activePath(dir, lane);
      const historyDir = path.join(dir, 'history');
      await mkdir(historyDir, { recursive: true });
      try {
        await rename(activeFile, path.join(historyDir, `auto-demoted-${lane}-v${active.version ?? 1}-${Date.now()}.json`));
      } catch { /* 이미 없으면 무시 */ }
      await appendFile(path.join(dir, 'demotions.jsonl'), `${JSON.stringify({
        at: new Date().toISOString(), lane, version: active.version ?? null,
        samples: after.length, avgNetPct: Math.round(avg * 1000) / 1000, profitFactor: Math.round(profitFactor * 100) / 100,
        reason: 'AFTER_ACTIVATION_PERFORMANCE_DEGRADED',
      })}\n`, 'utf8');
      results[lane] = { monitored: after.length, demoted: true, avgNetPct: Math.round(avg * 1000) / 1000, profitFactor: Math.round(profitFactor * 100) / 100 };
    } else {
      results[lane] = { monitored: after.length, demoted: false, avgNetPct: Math.round(avg * 1000) / 1000, profitFactor: Math.round(profitFactor * 100) / 100 };
    }
  }
  return results;
}

async function actionTrain(dir: string): Promise<Record<string, unknown>> {
  const records = await readJsonl<ShadowRecord>(path.join(dir, 'candidates.jsonl'));
  const labels = await readJsonl<ShadowLabel>(path.join(dir, 'labels.jsonl'));
  const recordById = new Map<string, ShadowRecord>();
  for (const record of records) {
    if (record?.id && !recordById.has(record.id)) recordById.set(record.id, record);
  }
  const report: Record<string, unknown> = { at: new Date().toISOString(), action: 'train', gates: GATES, lanes: {} };
  const laneReports: Record<string, unknown> = {};

  for (const lane of LANES) {
    const candidateRows: Array<TrainingRow & { episode: string; windowMs: number }> = [];
    const skippedTimeframeLabels: Record<string, number> = {};
    for (const label of labels) {
      if (label.lane !== lane || label.label == null || !Number.isFinite(label.netPct)) continue;
      const record = recordById.get(label.id);
      if (!record || !Array.isArray(record.features) || record.features.length !== NOISE_FEATURE_NAMES.length) continue;
      if (!record.features.every((value) => Number.isFinite(value))) continue;
      const tf = normalizeTimeframe(label.timeframe);
      if (!trainTimeframeEligible(tf, TRAIN_TIMEFRAMES)) {
        skippedTimeframeLabels[tf] = (skippedTimeframeLabels[tf] ?? 0) + 1;
        continue;
      }
      candidateRows.push({
        ts: record.barAt, x: record.features, y: label.label, netPct: Number(label.netPct),
        episode: episodeKey({ lane, symbol: record.symbol ?? label.symbol, timeframe: tf, direction: label.direction }),
        windowMs: episodeWindowMs(tf),
      });
    }
    candidateRows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    // 같은 신호가 결산 지평 안에 여러 번 기록된 겹침 표본을 제거한다(분할 누수 방지).
    const deduped = selectIndependentEpisodes(candidateRows, {
      keyOf: (row) => row.episode,
      atMsOf: (row) => Date.parse(row.ts),
      windowMsOf: (row) => row.windowMs,
    });
    const rows: TrainingRow[] = deduped.selected.map(({ ts, x, y, netPct }) => ({ ts, x, y, netPct }));
    const labeledCount = rows.length;
    const regimeDiagnostics = computeRegimeDiagnostics(rows);
    const blockedRegimes = negativeRegimes(regimeDiagnostics);
    const base = {
      lane,
      labels: labeledCount,
      rawLabels: candidateRows.length,
      skippedOverlappingLabels: deduped.skipped,
      trainTimeframes: [...TRAIN_TIMEFRAMES],
      skippedTimeframeLabels,
      regimeDiagnostics,
      regimeNote: '국면별 진단입니다. 표본 30건 이상에서 평균 순손익 음수·PF<1인 국면은 학습 필터를 통과할 수 없습니다.',
    };
    if (labeledCount < GATES.minLabels) {
      laneReports[lane] = {
        ...base, verdict: 'INSUFFICIENT',
        reasons: [`LABELS_INSUFFICIENT: ${labeledCount} < ${GATES.minLabels}`],
        note: '표본이 부족해 학습하지 않습니다. 기존 활성 필터는 유지합니다(만료 시 비활성).',
        active: false,
      };
      continue;
    }
    const trainEnd = Math.floor(labeledCount * 0.6);
    const validEnd = Math.floor(labeledCount * 0.8);
    const trainRows = rows.slice(0, trainEnd);
    const validRows = rows.slice(trainEnd, validEnd);
    const testRows = rows.slice(validEnd);
    if (testRows.length < 30 || trainRows.length < 30) {
      laneReports[lane] = { ...base, verdict: 'INSUFFICIENT', reasons: [`SPLIT_TOO_SMALL: train ${trainRows.length} / valid ${validRows.length} / test ${testRows.length}`] };
      continue;
    }
    if (new Set(trainRows.map((row) => row.y)).size < 2) {
      laneReports[lane] = { ...base, verdict: 'INSUFFICIENT', reasons: ['TRAIN_SINGLE_CLASS: 학습 구간 라벨이 한 종류뿐입니다.'] };
      continue;
    }
    const { model } = trainLogistic(trainRows, { featureNames: [...NOISE_FEATURE_NAMES], epochs: 300, learningRate: 0.15, l2: 0.01 });
    const validProbs = validRows.map((row) => predictProbability(model, row.x));
    const testProbs = testRows.map((row) => predictProbability(model, row.x));
    const thresholds = [0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8]
      .filter((value, index, arr) => arr.indexOf(value) === index)
      .sort((a, b) => a - b);
    // 임계값은 검증 구간에서 고른다. 표본이 너무 적게 남는 높은 임계값은
    // OOS 표본 부족으로 이어지므로 최소 검증 표본(25%)을 요구한다.
    let bestThreshold = 0.5;
    let bestScore = -Infinity;
    const minValidTrades = Math.max(15, Math.ceil(validRows.length * 0.25));
    for (const threshold of thresholds) {
      const valid = evaluateSelected(validRows, validProbs, threshold);
      if (valid.avgNetPct == null || valid.trades < minValidTrades) continue;
      const score = Number(valid.avgNetPct) - Number(valid.maxDrawdownPct) * 0.02;
      if (score > bestScore) { bestScore = score; bestThreshold = threshold; }
    }
    const oos = evaluateSelected(testRows, testProbs, bestThreshold);
    const oosAuc = aucScore(testRows.map((row) => row.y), testProbs);
    const reasons: string[] = [];
    if (labeledCount < GATES.minLabels) reasons.push(`LABELS_INSUFFICIENT: ${labeledCount} < ${GATES.minLabels}`);
    if (oos.trades < GATES.minSelectedTrades) reasons.push(`TRADES_TOO_FEW: ${oos.trades} < ${GATES.minSelectedTrades}`);
    if (oosAuc == null || oosAuc < GATES.minOosAuc) reasons.push(`OOS_AUC_LOW: ${oosAuc == null ? 'null' : oosAuc.toFixed(3)} < ${GATES.minOosAuc}`);
    if (oos.avgNetPct == null || oos.avgNetPct <= GATES.minAvgNetPct) reasons.push(`OOS_NET_NOT_POSITIVE: ${oos.avgNetPct == null ? 'null' : oos.avgNetPct.toFixed(3)}%`);
    if (oos.profitFactor == null || oos.profitFactor < GATES.minProfitFactor) reasons.push(`PROFIT_FACTOR_LOW: ${oos.profitFactor == null ? 'null' : oos.profitFactor.toFixed(2)}`);
    if (oos.maxDrawdownPct > GATES.maxDrawdownPct) reasons.push(`MDD_EXCEEDED: ${oos.maxDrawdownPct.toFixed(2)}% > ${GATES.maxDrawdownPct}%`);
    if (oos.deflatedSharpe == null || oos.deflatedSharpe < GATES.minDsr) reasons.push(`DSR_LOW: ${oos.deflatedSharpe == null ? 'null' : oos.deflatedSharpe.toFixed(3)} < ${GATES.minDsr}`);

    // PBO — 임계값 변형(전략)별 테스트 구간 수익 시계열. 표본이 부족하면 INSUFFICIENT → 승격 불가.
    const pboStrategies = thresholds.slice(0, 6).map((threshold) => ({
      name: `threshold-${threshold}`,
      returns: testRows.map((row, index) => (testProbs[index] >= threshold ? row.netPct : 0)),
    }));
    const pbo = computePbo(pboStrategies, { blocks: 6 });
    if (pbo.pbo == null || pbo.verdict === 'INSUFFICIENT') {
      reasons.push(`PBO_INSUFFICIENT: ${pbo.reasons[0] ?? '표본 부족'}`);
    } else if (pbo.pbo > GATES.maxPbo) {
      reasons.push(`PBO_HIGH: ${pbo.pbo.toFixed(3)} > ${GATES.maxPbo} (${pbo.verdict})`);
    }

    for (const diag of blockedRegimes) {
      reasons.push(`REGIME_NEGATIVE: ${diag.regime} 거래 ${diag.trades}건 평균 ${diag.avgNetPct}% · PF ${diag.profitFactor} < 1`);
    }

    const verdict = reasons.length === 0 ? 'PASS' : 'FAIL';
    const summary = {
      ...base, verdict, reasons, threshold: bestThreshold,
      split: { train: trainRows.length, valid: validRows.length, test: testRows.length },
      oosAuc, oos: { ...oos, avgNetPct: oos.avgNetPct != null ? Math.round(oos.avgNetPct * 1000) / 1000 : null, maxDrawdownPct: Math.round(oos.maxDrawdownPct * 1000) / 1000 },
      pbo: { pbo: pbo.pbo, verdict: pbo.verdict, strategies: pbo.strategies, samples: pbo.samples },
      modelHash: modelHash(model),
      note: '관측용 학습 필터입니다. 게이트를 통과해야만 활성화되며 실거래 플래그는 바꾸지 않습니다.',
    };

    const active = await activePath(dir, lane);
    const previous = await previousPath(dir, lane);
    if (verdict === 'PASS') {
      const current = await readJson<{ version?: number }>(active, {});
      const version = (Number(current.version) || 0) + 1;
      try {
        const existing = await readFile(active, 'utf8');
        await copyFile(active, previous);
        const historyDir = path.join(dir, 'history');
        await mkdir(historyDir, { recursive: true });
        await writeFile(path.join(historyDir, `active-filter-${lane}-v${Number(current.version) || 1}.json`), existing, 'utf8');
      } catch { /* 첫 활성화 */ }
      const bundle = {
        status: 'ACTIVE',
        version,
        market: lane,
        model: model as LogisticModel,
        featureNames: [...NOISE_FEATURE_NAMES],
        threshold: bestThreshold,
        trainedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        validation: summary,
        note: '검증 게이트 통과. 관찰 후보를 거절 방향으로만 낮추는 필터입니다. 주문 지시 아님.',
      };
      await mkdir(dir, { recursive: true });
      await writeFile(active, JSON.stringify(bundle, null, 2), 'utf8');
      laneReports[lane] = { ...summary, active: true, version };
    } else {
      const rollback = await rollbackLane(dir, lane, reasons.join('; '));
      laneReports[lane] = { ...summary, active: rollback.active, rollback, note: '게이트 미통과 — 이전 버전으로 롤백했습니다.' };
    }
  }

  report.lanes = laneReports;
  report.activeFilterMonitor = await monitorActiveFilters(dir, labels);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'model-report.json'), JSON.stringify(report, null, 2), 'utf8');
  return report;
}

/**
 * 4시장 스캐너를 주기적으로 호출해 사용자 트래픽 없이도 그림자 후보 표본을 쌓는다.
 * 스캐너 응답 자체가 노이즈 필터를 태우므로 candidates.jsonl 기록은 서버 프로세스가 한다.
 * 주문/실거래 플래그 변경 없음. 조회(GET)만 수행한다.
 */
async function actionCollect(apiBase: string, token: string | null): Promise<Record<string, unknown>> {
  const at = new Date().toISOString();
  if (!token) return { at, action: 'collect', error: 'NO_TOKEN', lanes: {} };
  const slot = Math.floor(Date.now() / 1_800_000); // 30분 슬롯
  // 공급자 호출을 과하게 몰면 레이트리밋(provider_error)이 나므로 회당 6회로 제한하고
  // 슬롯마다 시간봉·커서를 번갈아 돌린다. (5m 는 결산 지평 2시간으로 라벨이 빨리 쌓임)
  // 커서를 10묶음(0~90)으로 돌려 상위 100종목까지 표본을 넓힌다(기존 4묶음=40종목).
  const stockCursor = (slot % 10) * 10;
  const odd = slot % 2 === 1;
  // 화면 전략 Profile(단타 5m · 스윙 4H)과 같은 시간봉·조건으로 수집한다.
  // 과거에는 15m/1H 를 섞어 모았는데, 그 데이터로 학습한 필터가 화면의 5m/4H
  // 카드에 적용되어 입력 분포가 어긋났다. 학습과 적용의 시간봉을 일치시킨다.
  const targets: Array<{ lane: SignalLane; url: string }> = [
    // 조건 문자열은 화면 프로필(getScannerUiProfile)과 동일하게 보낸다.
    // 과거에는 서버에 없는 volume,trend 를 보내 기본 조건으로 대체돼, 화면 카드와
    // 다른 분포로 학습 표본이 쌓였다.
    { lane: 'KR', url: odd
      ? `${apiBase}/api/market/scan?market=KR&strategy=swing&timeframe=4H&indicators=ma_breakout,volume_spike,ai_score&batchSize=10&cursor=${stockCursor}`
      : `${apiBase}/api/market/scan?market=KR&strategy=scalping&timeframe=5m&indicators=volume_spike,transaction_value,ma_breakout,rsi,macd&batchSize=10&cursor=${stockCursor}` },
    { lane: 'US', url: odd
      ? `${apiBase}/api/market/scan?market=US&strategy=swing&timeframe=4H&indicators=ma_breakout,volume_spike,ai_score&batchSize=10&cursor=${stockCursor}`
      : `${apiBase}/api/market/scan?market=US&strategy=scalping&timeframe=5m&indicators=volume_spike,transaction_value,ma_breakout,rsi,macd&batchSize=10&cursor=${stockCursor}` },
    // 업비트는 묶음을 크게 두 번 보내면 CAPACITY_EXHAUSTED 가 나므로 회당 1회, 슬롯마다 단타/스윙을 돌린다.
    { lane: 'SPOT', url: odd
      ? `${apiBase}/api/scanner/crypto/spot?strategy=swing&timeframe=4H&condition=trend&batchSize=25`
      : `${apiBase}/api/scanner/crypto/spot?strategy=scalping&timeframe=5m&condition=williams&batchSize=25` },
    { lane: 'FUTURES', url: odd
      ? `${apiBase}/api/scanner/crypto/futures?strategy=swing&timeframe=4H&condition=trend&batchSize=30`
      : `${apiBase}/api/scanner/crypto/futures?strategy=scalping&timeframe=5m&condition=williams&batchSize=20` },
  ];
  const lanes: Record<string, {
    ok: boolean; calls: number; cards: number; alerts: number;
    completed: number | null; dataSuccess: number | null; providerErrors: number | null;
    error?: string; elapsedMs: number;
  }> = {};
  for (const target of targets) {
    const started = Date.now();
    const lane = lanes[target.lane] ?? { ok: true, calls: 0, cards: 0, alerts: 0, completed: null, dataSuccess: null, providerErrors: null, elapsedMs: 0 };
    lanes[target.lane] = lane;
    lane.calls += 1;
    try {
      const response = await fetch(target.url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(45_000),
      });
      const body = await response.json().catch(() => null) as {
        ok?: boolean; error?: string; message?: string;
        cards?: unknown[]; alerts?: unknown[];
        execution?: { completedCount?: number; dataSuccessCount?: number; providerErrorCount?: number };
      } | null;
      const callOk = response.ok && body?.ok !== false;
      if (!callOk) lane.ok = false;
      lane.cards += Array.isArray(body?.cards) ? body.cards.length : 0;
      lane.alerts += Array.isArray(body?.alerts) ? body.alerts.length : 0;
      lane.completed = (lane.completed ?? 0) + (body?.execution?.completedCount ?? 0);
      lane.dataSuccess = (lane.dataSuccess ?? 0) + (body?.execution?.dataSuccessCount ?? 0);
      lane.providerErrors = (lane.providerErrors ?? 0) + (body?.execution?.providerErrorCount ?? 0);
      const error = body?.error ?? (response.ok ? undefined : `HTTP_${response.status}`);
      if (error && !lane.error) lane.error = error;
    } catch (error) {
      lane.ok = false;
      if (!lane.error) lane.error = error instanceof Error ? error.message.slice(0, 120) : 'FETCH_FAILED';
    }
    lane.elapsedMs += Date.now() - started;
    await new Promise((resolve) => setTimeout(resolve, 3_000)); // 동시성 제한(회원당 2) · 공급자 레이트리밋 회피
  }
  return { at, action: 'collect', cursorSlot: slot % 4, lanes, note: '4시장 스캐너 조회로 그림자 후보를 수집합니다. 주문 없음.' };
}

const PIPELINE_STATUS_FILE = 'pipeline-status.json';
// 주기(collect 30분·resolve 15분)의 3배를 넘으면 지연으로 본다. 2배 미만이면
// 재부팅·고부하로 한 번 늦어진 것도 잦은 오탐이 된다(2026-12-21 collect 오탐).
const ACTION_MAX_AGE_MS: Record<string, number> = {
  collect: 90 * 60_000,
  resolve: 45 * 60_000,
  train: 4.5 * 60 * 60_000,
};
// 운영 알림은 '거래 신호'가 아님을 문구에 명시한다(B등급 이하 알림 금지 규칙과 별개).
const OPS_ALERT_PREFIX = '[운영 알림 · 거래 신호 아님]';

type PipelineActionStamp = { at: string; ok?: boolean; summary?: unknown };

function summarizeOutput(action: string, output: Record<string, unknown>): unknown {
  if (action === 'collect') {
    return { lanes: (output.lanes as Record<string, unknown>) ?? {}, error: output.error ?? null };
  }
  if (action === 'resolve') {
    return {
      resolvedNow: output.resolvedNow ?? null,
      pending: output.pending ?? null,
      byLane: output.byLane ?? {},
      failures: Array.isArray(output.failures) ? output.failures.length : 0,
    };
  }
  if (action === 'train') {
    const lanes = (output.lanes as Record<string, { verdict?: string; labels?: number; reasons?: string[]; active?: boolean }>) ?? {};
    const verdicts: Record<string, unknown> = {};
    for (const [lane, value] of Object.entries(lanes)) {
      verdicts[lane] = { verdict: value?.verdict ?? null, labels: value?.labels ?? null, active: value?.active ?? false, reasons: (value?.reasons ?? []).slice(0, 4) };
    }
    return { verdicts };
  }
  return null;
}

async function buildDiagnostics(dir: string): Promise<Record<string, unknown>> {
  const records = await readJsonl<ShadowRecord>(path.join(dir, 'candidates.jsonl'));
  const labels = await readJsonl<ShadowLabel>(path.join(dir, 'labels.jsonl'));
  const labelCounts: Record<string, number> = {};
  const trainEligibleLabels: Record<string, number> = {};
  const skippedLegacyLabels: Record<string, number> = {};
  const recentLabels: Record<string, number> = {};
  for (const lane of LANES) { labelCounts[lane] = 0; trainEligibleLabels[lane] = 0; }
  const dayAgo = Date.now() - 86_400_000;
  for (const label of labels) {
    if (!LANES.includes(label.lane) || label.label == null) continue;
    labelCounts[label.lane] = (labelCounts[label.lane] ?? 0) + 1;
    const tf = normalizeTimeframe(label.timeframe);
    if (trainTimeframeEligible(tf, TRAIN_TIMEFRAMES)) {
      trainEligibleLabels[label.lane] = (trainEligibleLabels[label.lane] ?? 0) + 1;
    } else {
      skippedLegacyLabels[tf] = (skippedLegacyLabels[tf] ?? 0) + 1;
    }
    if (label.resolvedAt && Date.parse(label.resolvedAt) >= dayAgo) {
      recentLabels[label.lane] = (recentLabels[label.lane] ?? 0) + 1;
    }
  }
  const candidates: Record<string, { total: number; pass: number; last24h: number }> = {};
  for (const lane of LANES) candidates[lane] = { total: 0, pass: 0, last24h: 0 };
  const reasonCounts = new Map<string, number>();
  const window = records.slice(-3000);
  for (const record of window) {
    if (!LANES.includes(record.lane)) continue;
    candidates[record.lane].total += 1;
    if (record.at && Date.parse(record.at) >= dayAgo) candidates[record.lane].last24h += 1;
    if (record.pass === true) {
      candidates[record.lane].pass += 1;
      continue;
    }
    for (const reason of record.reasons ?? []) {
      const code = String(reason).split(':')[0].trim();
      if (code) reasonCounts.set(code, (reasonCounts.get(code) ?? 0) + 1);
    }
  }
  const rejectReasons = [...reasonCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([code, count]) => ({ code, count }));
  const activeFilters: Record<string, unknown> = {};
  for (const lane of LANES) {
    const active = await readJson<{ status?: string; version?: number; threshold?: number; trainedAt?: string; expiresAt?: string } | null>(await activePath(dir, lane), null);
    activeFilters[lane] = active && active.status === 'ACTIVE'
      ? { status: active.status, version: active.version ?? null, threshold: active.threshold ?? null, trainedAt: active.trainedAt ?? null, expiresAt: active.expiresAt ?? null }
      : { status: 'NONE' };
  }
  return {
    labels: labelCounts, trainEligibleLabels, trainTimeframes: [...TRAIN_TIMEFRAMES], skippedLegacyLabels,
    labelsLast24h: recentLabels, candidates, rejectReasons, activeFilters,
  };
}

async function updatePipelineStatus(dir: string, action: string, output: Record<string, unknown>): Promise<void> {
  const file = path.join(dir, PIPELINE_STATUS_FILE);
  const existing = await readJson<Record<string, unknown>>(file, {});
  const actions = { ...((existing.actions as Record<string, PipelineActionStamp>) ?? {}) };
  const at = typeof output.at === 'string' ? output.at : new Date().toISOString();
  actions[action] = { at, ok: !output.error, summary: summarizeOutput(action, output) };
  const diagnostics = await buildDiagnostics(dir);
  const status = {
    updatedAt: new Date().toISOString(),
    actions,
    ...diagnostics,
    note: '4시장 자동 검증 파이프라인 상태입니다. 주문 지시가 아닙니다.',
  };
  await mkdir(dir, { recursive: true });
  await writeFile(file, JSON.stringify(status, null, 2), 'utf8');
}

export function stalePipelineActions(nowMs: number, actions: Record<string, PipelineActionStamp>): string[] {
  const stale: string[] = [];
  for (const [action, maxAge] of Object.entries(ACTION_MAX_AGE_MS)) {
    const at = actions[action]?.at ? Date.parse(actions[action].at!) : Number.NaN;
    if (!Number.isFinite(at) || nowMs - at > maxAge) stale.push(action);
  }
  return stale;
}

async function configIntegrity(dir: string): Promise<string | null> {
  const costsPath = path.resolve(process.cwd(), '..', 'market-prediction-lab', 'docs', 'research-loop', 'costs.json');
  let hash: string;
  try {
    hash = createHash('sha256').update(await readFile(costsPath, 'utf8')).digest('hex');
  } catch {
    return null;
  }
  const manifestPath = path.join(dir, 'config-manifest.json');
  const manifest = await readJson<{ costsSha256?: string } | null>(manifestPath, null);
  if (!manifest) {
    await mkdir(dir, { recursive: true });
    await writeFile(manifestPath, JSON.stringify({ costsSha256: hash, recordedAt: new Date().toISOString() }, null, 2), 'utf8');
    return null;
  }
  if (manifest.costsSha256 && manifest.costsSha256 !== hash) {
    return `비용표 해시가 기준(${manifest.costsSha256.slice(0, 12)})과 다릅니다(현재 ${hash.slice(0, 12)}). 승인 기록 확인 필요.`;
  }
  return null;
}

async function sendOpsAlert(dir: string, text: string, key: string): Promise<{ sent: boolean; error?: string | null }> {
  const statePath = path.join(dir, 'ops-alert-state.json');
  const state = await readJson<Record<string, string>>(statePath, {});
  const last = state[key] ? Date.parse(state[key]) : 0;
  if (Number.isFinite(last) && Date.now() - last < 6 * 60 * 60_000) return { sent: false, error: 'THROTTLED' };
  const sent = await sendTelegramMessage({ text });
  if (sent.ok) {
    state[key] = new Date().toISOString();
    await writeFile(statePath, JSON.stringify(state, null, 2), 'utf8');
  }
  return { sent: sent.ok, error: sent.error };
}

async function actionReport(dir: string): Promise<Record<string, unknown>> {
  const status = await readJson<Record<string, any>>(path.join(dir, PIPELINE_STATUS_FILE), {});
  const actions = (status.actions ?? {}) as Record<string, PipelineActionStamp>;
  const labels = (status.labels ?? {}) as Record<string, number>;
  const candidates = (status.candidates ?? {}) as Record<string, { total: number; pass: number }>;
  const activeFilters = (status.activeFilters ?? {}) as Record<string, { status?: string; version?: number }>;
  const rejectReasons = (status.rejectReasons ?? []) as Array<{ code: string; count: number }>;
  const stale = stalePipelineActions(Date.now(), actions);
  const integrity = await configIntegrity(dir);
  const kst = (iso?: string) => iso ? new Date(Date.parse(iso) + 9 * 3600_000).toISOString().slice(5, 16).replace('T', ' ') : '기록 없음';
  const labelLine = LANES.map((lane) => `${lane} ${labels[lane] ?? 0}`).join(' · ');
  const passLine = LANES.map((lane) => `${lane} 통과 ${candidates[lane]?.pass ?? 0}/${candidates[lane]?.total ?? 0}`).join(' · ');
  const activeLine = LANES.map((lane) => `${lane} ${activeFilters[lane]?.status === 'ACTIVE' ? `활성 v${activeFilters[lane]?.version ?? 1}` : '없음'}`).join(' · ');
  const trainLanes = ((actions.train?.summary as { verdicts?: Record<string, { verdict?: string; reasons?: string[] }> } | undefined)?.verdicts) ?? {};
  const trainLine = LANES.map((lane) => {
    const value = trainLanes[lane];
    return `${lane} ${value?.verdict ?? '미실행'}${value?.reasons?.[0] ? `(${String(value.reasons[0]).split(':')[0]})` : ''}`;
  }).join(' · ');
  const rejectLine = rejectReasons.slice(0, 6).map((row) => `${row.code} ${row.count}`).join(', ') || '없음';
  // 라벨의 시간봉별 실제 손익 — 게이트 미통과가 표본 부족인지 기대값 마이너스인지 구분한다.
  const labelRows = await readJsonl<ShadowLabel>(path.join(dir, 'labels.jsonl'));
  const profitLine = LANES.map((lane) => {
    const rows = labelRows.filter((row) => row.lane === lane && row.label != null && Number.isFinite(row.netPct)
      && trainTimeframeEligible(normalizeTimeframe(row.timeframe), TRAIN_TIMEFRAMES));
    if (!rows.length) return `${lane} 표본 없음`;
    const avg = rows.reduce((sum, row) => sum + Number(row.netPct), 0) / rows.length;
    const winRate = Math.round(rows.filter((row) => Number(row.netPct) > 0).length / rows.length * 100);
    return `${lane} ${rows.length}건 평균 ${avg >= 0 ? '+' : ''}${avg.toFixed(2)}% 승률 ${winRate}%`;
  }).join(' · ');
  const lines = [
    `${OPS_ALERT_PREFIX} 일일 검증 리포트`,
    `라벨: ${labelLine}`,
    `후보 통과: ${passLine}`,
    `활성 필터: ${activeLine}`,
    `최근 학습: ${trainLine}`,
    `라벨 손익(5m·4H): ${profitLine}`,
    `상위 거절 사유: ${rejectLine}`,
    `자동 점검: 수집 ${kst(actions.collect?.at)} · 결산 ${kst(actions.resolve?.at)} · 학습 ${kst(actions.train?.at)} (KST)`,
    stale.length ? `지연 항목: ${stale.join(', ')}` : '지연 항목: 없음',
    integrity ? `설정 경고: ${integrity}` : null,
    '합격 0건이면 아직 3중 검증을 통과한 신호가 없다는 뜻이며, 기준은 낮추지 않습니다.',
  ].filter(Boolean) as string[];
  const text = lines.join('\n');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'ops-report-latest.txt'), `${text}\n`, 'utf8');
  const sent = await sendTelegramMessage({ text });
  return { at: new Date().toISOString(), action: 'report', text, stale, integrity, notify: { sent: sent.ok, error: sent.error } };
}

async function actionStatus(dir: string): Promise<Record<string, unknown>> {
  const records = await readJsonl<ShadowRecord>(path.join(dir, 'candidates.jsonl'));
  const labels = await readJsonl<ShadowLabel>(path.join(dir, 'labels.jsonl'));
  const lanes: Record<string, unknown> = {};
  for (const lane of LANES) {
    const active = await readJson<{ status?: string; version?: number; threshold?: number; trainedAt?: string; expiresAt?: string } | null>(await activePath(dir, lane), null);
    const laneLabels = labels.filter((row) => row.lane === lane && row.label != null);
    const wins = laneLabels.filter((row) => row.label === 1).length;
    const nets = laneLabels.map((row) => Number(row.netPct)).filter((value) => Number.isFinite(value));
    lanes[lane] = {
      candidates: records.filter((row) => row.lane === lane).length,
      labels: laneLabels.length,
      winRate: laneLabels.length ? Math.round((wins / laneLabels.length) * 1000) / 1000 : null,
      avgNetPct: nets.length ? Math.round((nets.reduce((a, b) => a + b, 0) / nets.length) * 1000) / 1000 : null,
      activeFilter: active && active.status === 'ACTIVE'
        ? { version: active.version, threshold: active.threshold, trainedAt: active.trainedAt, expiresAt: active.expiresAt }
        : null,
    };
  }
  return { at: new Date().toISOString(), action: 'status', lanes, note: '그림자 학습 현황입니다. 주문 없음.' };
}

async function main(): Promise<void> {
  const actions = readArg('action', 'resolve').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
  const dir = readArg('data-dir', process.env.SIGNAL_LEARNING_DIR?.trim() || '/opt/stock-app/data/ml/signal-shadow');
  const apiBase = readArg('api-base', 'http://127.0.0.1:8080').replace(/\/$/u, '');
  const outputs: Record<string, unknown> = {};
  for (const action of actions) {
    if (action === 'resolve') {
      const token = await resolveToken();
      outputs.resolve = await actionResolve(dir, apiBase, token);
    } else if (action === 'collect') {
      const token = await resolveToken();
      outputs.collect = await actionCollect(apiBase, token);
    } else if (action === 'train') {
      outputs.train = await actionTrain(dir);
    } else if (action === 'rollback') {
      const lane = readArg('lane', 'KR').toUpperCase() as SignalLane;
      outputs.rollback = { lane, ...(await rollbackLane(dir, lane, 'manual')) };
    } else if (action === 'status') {
      outputs.status = await actionStatus(dir);
    } else if (action === 'report') {
      outputs.report = await actionReport(dir);
    } else {
      outputs[action] = { error: `UNKNOWN_ACTION:${action}` };
    }
    if (['collect', 'resolve', 'train'].includes(action) && outputs[action]) {
      await updatePipelineStatus(dir, action, outputs[action] as Record<string, unknown>).catch(() => undefined);
    }
  }
  // 결산 틱에서 자동화 파이프라인 지연을 점검해 필요할 때만 운영 알림을 보낸다.
  if (actions.includes('resolve')) {
    try {
      const status = await readJson<Record<string, any>>(path.join(dir, PIPELINE_STATUS_FILE), {});
      const actionsMap = (status.actions ?? {}) as Record<string, PipelineActionStamp>;
      if (Object.keys(actionsMap).length > 0) {
        const stale = stalePipelineActions(Date.now(), actionsMap);
        if (stale.length > 0) {
          outputs.pipelineAlert = await sendOpsAlert(
            dir,
            `${OPS_ALERT_PREFIX} 자동 검증 파이프라인 지연: ${stale.join(', ')} — 마지막 시각을 확인해 주세요.`,
            `stale:${stale.join(',')}`,
          );
        }
      }
    } catch { /* 상태 파일이 없으면 첫 실행으로 보고 넘어간다 */ }
  }
  console.log(JSON.stringify(outputs, null, 2));
}

void main();

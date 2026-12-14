/**
 * ML 관측 후보 산출 — 저장된 모델로 '오늘의 마지막 확정 봉' 확률을 계산한다.
 *
 * 경계:
 *  - 이 도구는 주문을 내지 않는다. 후보 목록과 확률만 만들고, 화면에는 '관측용'으로 표시된다.
 *  - 학습 때 쓴 임계값(그 모델 OOS 확률의 95분위)을 넘는 종목만 후보로 남긴다.
 *  - 모델이 없거나 캔들이 부족하면 0건으로 두고 사유를 적는다(억지 후보 금지).
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildFeatureMatrix } from '../research/ml-features';
import { checkEntryAllowed } from '../research/disclosure-entry-guard';
import { readDisclosureEvents, type DisclosureEvent } from '../research/disclosure-avoidance';
import { predictProbability, type LogisticModel } from '../research/ml-model';
import type { Candle } from '../research/ml-split';

type Market = 'KR' | 'US' | 'UPBIT' | 'BITGET';

interface ModelBundle {
  model: LogisticModel;
  meta: {
    market: Market;
    symbol: string;
    timeframe: string;
    direction: 'long' | 'short';
    labelMode: 'surge' | 'triple';
    verdict: string;
    pooledAuc: number | null;
    threshold: number | null;
    dataEnd: string | null;
    createdAt: string;
  };
}

function readArg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return process.env[`ML_${name.toUpperCase().replace(/-/gu, '_')}`] ?? fallback;
}

export function internalEmailFor(loginName: string): string {
  const normalized = loginName.trim().normalize('NFKC').toLowerCase();
  const digest = createHash('sha256').update(`seungjae-stock-account:${normalized}`).digest('hex');
  return `${digest.slice(0, 40)}@accounts.seungjae-stock.com`;
}

async function passwordGrant(email: string, password: string, url: string, anonKey: string): Promise<string | null> {
  const response = await fetch(`${url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: anonKey },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) return null;
  const body = await response.json() as { access_token?: string };
  return body.access_token ?? null;
}

async function resolveToken(apiBase: string): Promise<string | null> {
  const bearer = readArg('bearer', '');
  if (bearer) return bearer;
  const loginId = readArg('login-id', '');
  const loginPw = readArg('login-pw', '');
  const supabaseUrl = process.env.SUPABASE_URL ?? null;
  const anonKey = process.env.SUPABASE_ANON_KEY ?? null;
  if (!loginId || !loginPw || !supabaseUrl || !anonKey) return null;
  return await passwordGrant(internalEmailFor(loginId), loginPw, supabaseUrl, anonKey);
}

function candleUrl(base: string, market: Market, symbol: string, timeframe: string): string {
  if (market === 'UPBIT') {
    const unitMap: Record<string, string> = { '1m': '1', '5m': '5', '15m': '15', '1H': '60', '4H': '240' };
    const unit = unitMap[timeframe];
    const marketCode = symbol.startsWith('KRW-') ? symbol : `KRW-${symbol}`;
    return unit
      ? `${base}/api/crypto/spot/candles?symbol=${encodeURIComponent(marketCode)}&unit=${unit}&count=200`
      : `${base}/api/crypto/spot/candles?symbol=${encodeURIComponent(marketCode)}&count=200`;
  }
  if (market === 'BITGET') {
    return `${base}/api/crypto/futures/candles?symbol=${encodeURIComponent(symbol)}&granularity=${encodeURIComponent(timeframe)}&limit=1000`;
  }
  return `${base}/api/stocks/${encodeURIComponent(symbol)}/candles?tf=${encodeURIComponent(timeframe)}`;
}

function normalizeCandles(payload: unknown): Candle[] {
  const rows = (payload as { candles?: unknown[] } | null)?.candles;
  if (!Array.isArray(rows)) return [];
  const seen = new Map<string, Candle>();
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    const stamp = row.time ?? row.ts ?? row.candleTime ?? row.openTime ?? row.timestamp;
    const ms = typeof stamp === 'number'
      ? (stamp < 1e12 ? stamp * 1000 : stamp)
      : typeof stamp === 'string' ? Date.parse(stamp) : Number.NaN;
    const open = Number(row.open); const high = Number(row.high);
    const low = Number(row.low); const close = Number(row.close);
    const volume = Number(row.volume ?? row.baseVolume ?? 0);
    if (!Number.isFinite(ms) || ![open, high, low, close].every((value) => Number.isFinite(value) && value > 0)) continue;
    const ts = new Date(ms).toISOString();
    seen.set(ts, { ts, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  return [...seen.values()].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

const LANE_PREFIX: Record<string, Market> = {
  US: 'US',
  KR: 'KR',
  SPOT: 'UPBIT',
  FUTURES: 'BITGET',
  UPBIT: 'UPBIT',
  BITGET: 'BITGET',
};

async function main(): Promise<void> {
  const laneArg = readArg('lane', 'US').toUpperCase();
  const lanePrefix = LANE_PREFIX[laneArg] ?? (laneArg as Market);
  const lane = laneArg;
  const modelsDir = readArg('models-dir', 'data/ml/models');
  const outDir = readArg('out-dir', 'data/ml');
  const apiBase = readArg('api-base', 'http://127.0.0.1:8080').replace(/\/$/u, '');
  const limit = Math.max(1, Math.min(20, Number(readArg('limit', '5')) || 5));
  const candlesDir = readArg('candles-dir', '');
  const eventsDir = readArg('events-dir', '/opt/stock-app/data/events');

  let files: string[] = [];
  try {
    files = (await readdir(modelsDir)).filter((name) => name.startsWith(`${lanePrefix}-`) && name.endsWith('.json'));
  } catch {
    files = [];
  }

  const token = files.length ? await resolveToken(apiBase) : null;
  const candidates: Array<Record<string, unknown>> = [];
  const skipped: Array<Record<string, unknown>> = [];
  const eventCache = new Map<string, DisclosureEvent[]>();

  for (const file of files) {
    let bundle: ModelBundle;
    try {
      bundle = JSON.parse(await readFile(path.join(modelsDir, file), 'utf8')) as ModelBundle;
    } catch {
      skipped.push({ file, reason: 'MODEL_READ_FAILED' });
      continue;
    }
    const { meta } = bundle;
    try {
      let candles: Candle[] = [];
      if (candlesDir) {
        try {
          const cached = JSON.parse(await readFile(`${candlesDir}/${meta.market}-${meta.symbol}-${meta.timeframe}.json`, 'utf8')) as { candles?: Candle[] };
          if (Array.isArray(cached.candles) && cached.candles.length) candles = normalizeCandles({ candles: cached.candles });
        } catch { candles = []; }
      }
      if (!candles.length) {
        const response = await fetch(candleUrl(apiBase, meta.market, meta.symbol, meta.timeframe), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) {
          skipped.push({ file, reason: `HTTP_${response.status}` });
          continue;
        }
        candles = normalizeCandles(await response.json());
        // 받은 봉을 캐시로 남긴다 — 30종목을 매번 다시 받으면 레인 1회가 10분을 넘긴다(실측 645초).
        if (candlesDir && candles.length) {
          try {
            await mkdir(candlesDir, { recursive: true });
            await writeFile(
              `${candlesDir}/${meta.market}-${meta.symbol}-${meta.timeframe}.json`,
              JSON.stringify({ generatedAt: new Date().toISOString(), market: meta.market, symbol: meta.symbol, timeframe: meta.timeframe, candles }),
              'utf8',
            );
          } catch {
            // 캐시 쓰기 실패는 치명적이지 않다.
          }
        }
      }
      if (candles.length < 120) {
        skipped.push({ file, reason: `INSUFFICIENT_CANDLES(${candles.length})` });
        continue;
      }
      // 피처는 '마지막 확정 봉'까지만 쓴다. 진행 중 봉은 버린다.
      const closed = candles.slice(0, Math.max(0, candles.length - 1));
      const features = buildFeatureMatrix(closed, {
        labelMode: meta.labelMode,
        direction: meta.direction,
        horizon: 12,
      });
      const latest = features.at(-1);
      if (!latest) {
        skipped.push({ file, reason: 'NO_FEATURE_ROW' });
        continue;
      }
      const probability = predictProbability(bundle.model, latest.x);
      const threshold = meta.threshold ?? 0.5;
      // 공시 직후 진입 차단 판정(막기만 한다). 코인은 대상 아님.
      let entryBlocked = false;
      let blockReason: string | null = null;
      let disclosureType: string | null = null;
      if (meta.market === 'KR' || meta.market === 'US') {
        const cacheKey = `${meta.market}:${meta.symbol}`;
        let events = eventCache.get(cacheKey);
        if (!events) {
          events = await readDisclosureEvents(eventsDir, meta.market, meta.symbol);
          eventCache.set(cacheKey, events);
        }
        const guard = checkEntryAllowed({
          market: meta.market,
          symbol: meta.symbol,
          candles: closed,
          signalBarTs: latest.ts,
          events,
        });
        entryBlocked = !guard.allowed;
        blockReason = guard.reason;
        disclosureType = guard.flag?.type ?? null;
      }
      candidates.push({
        market: meta.market,
        symbol: meta.symbol,
        timeframe: meta.timeframe,
        direction: meta.direction,
        labelMode: meta.labelMode,
        probability: Math.round(probability * 1000) / 1000,
        threshold,
        qualified: probability >= threshold,
        price: closed.at(-1)?.close ?? null,
        barAt: latest.ts,
        trainedAt: meta.createdAt,
        dataEnd: meta.dataEnd,
        verdict: meta.verdict,
        pooledAuc: meta.pooledAuc,
        entryBlocked,
        blockReason,
        disclosureType,
      });
    } catch (error) {
      skipped.push({ file, reason: error instanceof Error ? error.message : 'UNKNOWN' });
    }
  }

  candidates.sort((a, b) => Number(b.probability) - Number(a.probability));
  // 임계값 통과 후보 중 '공시 회피'는 진입 후보에서 빼고 avoided 로 따로 남긴다(기록은 유지).
  const qualified = candidates
    .filter((row) => row.qualified === true && row.entryBlocked !== true)
    .slice(0, limit);
  const avoided = candidates
    .filter((row) => row.qualified === true && row.entryBlocked === true)
    .slice(0, limit)
    .map((row) => ({ ...row, avoidNote: '공시 직후 신규 진입 금지(회피) — 매수 신호 아님' }));
  const payload = {
    generatedAt: new Date().toISOString(),
    lane: laneArg,
    modelCount: files.length,
    candidates: qualified,
    avoided,
    ranked: candidates.slice(0, limit),
    skipped: skipped.slice(0, 10),
    note: files.length === 0
      ? '아직 이 레인에 학습된 모델이 없습니다(후보 산출 불가).'
      : qualified.length
        ? '관측 후보입니다. 수익이 증명되지 않았고 주문 지시가 아닙니다.'
        : avoided.length
          ? '임계값 통과분이 전부 공시 회피 대상입니다(신규 진입 금지). 기록만 남깁니다.'
          : '오늘은 임계값을 넘는 후보가 없습니다(억지 추천 금지).',
  };
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, `candidates-${lane}.json`), JSON.stringify(payload, null, 2), 'utf8');
  console.log(JSON.stringify(payload, null, 2));
}

void main();

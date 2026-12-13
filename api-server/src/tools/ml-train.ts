/**
 * ML 학습 CLI — 실제 시세 API에서 봉을 받아 워크포워드 학습을 돌리고 기록을 남긴다.
 *
 * 실행:  node scripts/ml-train.mjs --symbols KR:005930,US:AAPL --timeframes 1D,1H
 *
 * 원칙:
 *  - 데이터가 없으면 학습하지 않는다(합성·추정 금지). 실패는 사유와 함께 그대로 보고한다.
 *  - 결과 기록은 append-only JSONL. 게이트를 통과하지 못한 모델도 REJECTED 로 남는다.
 *  - 이 CLI 는 주문을 내지 않는다. 어떤 경로로도 실주문과 연결돼 있지 않다.
 */
import { createHash } from 'node:crypto';
import { appendMlRecord } from '../research/ml-registry';
import { trainModel } from '../research/ml-pipeline';
import type { Candle } from '../research/ml-split';

type Market = 'KR' | 'US' | 'UPBIT' | 'BITGET';

interface CliOptions {
  apiBase: string;
  symbols: Array<{ market: Market; symbol: string }>;
  timeframes: string[];
  outFile: string;
  bearer: string | null;
  loginId: string | null;
  loginPw: string | null;
  supabaseUrl: string | null;
  supabaseAnonKey: string | null;
  horizon: number;
  targetPct: number;
}

function readArg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return process.env[`ML_${name.toUpperCase()}`] ?? fallback;
}

function parseSymbols(raw: string): Array<{ market: Market; symbol: string }> {
  const out: Array<{ market: Market; symbol: string }> = [];
  for (const token of raw.split(',').map((value) => value.trim()).filter(Boolean)) {
    const [maybeMarket, maybeSymbol] = token.includes(':') ? token.split(':') : ['KR', token];
    const market = (maybeMarket || 'KR').toUpperCase() as Market;
    const symbol = (maybeSymbol ?? '').trim().toUpperCase();
    if (!symbol) continue;
    if (!['KR', 'US', 'UPBIT', 'BITGET'].includes(market)) continue;
    out.push({ market, symbol });
  }
  return out;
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
    return `${base}/api/crypto/futures/candles?symbol=${encodeURIComponent(symbol)}&granularity=${encodeURIComponent(timeframe)}&limit=300`;
  }
  return `${base}/api/stocks/${encodeURIComponent(symbol)}/candles?tf=${encodeURIComponent(timeframe)}`;
}

function normalizeCandles(payload: unknown): Candle[] {
  const rows = (payload as { candles?: unknown[] } | null)?.candles;
  if (!Array.isArray(rows)) return [];
  const out: Candle[] = [];
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    const stamp = row.time ?? row.ts ?? row.candleTime ?? row.openTime ?? row.timestamp;
    const ts = typeof stamp === 'number'
      ? new Date(stamp < 1e12 ? stamp * 1000 : stamp).toISOString()
      : typeof stamp === 'string' ? new Date(stamp).toISOString() : null;
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    const volume = Number(row.volume ?? row.baseVolume ?? 0);
    if (!ts || Number.isNaN(new Date(ts).getTime())) continue;
    if (![open, high, low, close].every((value) => Number.isFinite(value) && value > 0)) continue;
    out.push({ ts, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  // 중복 제거 + 시간 오름차순(정렬되지 않은 봉은 학습을 오염시킨다).
  const seen = new Map<string, Candle>();
  for (const candle of out) seen.set(candle.ts, candle);
  return [...seen.values()].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

/**
 * 로그인 아이디 → 내부 이메일. stock-analyzer/src/lib/auth.tsx 와 같은 규칙이어야 한다:
 * sha256('seungjae-stock-account:' + normalize(아이디)).hex 앞 40자 @accounts.seungjae-stock.com
 */
export function internalEmailFor(loginName: string): string {
  const normalized = loginName.trim().normalize('NFKC').toLowerCase();
  const digest = createHash('sha256').update(`seungjae-stock-account:${normalized}`).digest('hex');
  return `${digest.slice(0, 40)}@accounts.seungjae-stock.com`;
}

async function passwordGrant(email: string, password: string, supabaseUrl: string, anonKey: string): Promise<string | null> {
  const response = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: anonKey },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) return null;
  const body = await response.json() as { access_token?: string };
  return body.access_token ?? null;
}

async function resolveToken(options: CliOptions): Promise<string | null> {
  if (options.bearer) return options.bearer;
  if (!options.loginId || !options.loginPw || !options.supabaseUrl || !options.supabaseAnonKey) return null;
  const internal = await passwordGrant(
    internalEmailFor(options.loginId),
    options.loginPw,
    options.supabaseUrl,
    options.supabaseAnonKey,
  );
  if (internal) return internal;
  // 아이디가 실제 이메일인 경우도 받아준다.
  return passwordGrant(options.loginId, options.loginPw, options.supabaseUrl, options.supabaseAnonKey);
}

async function main(): Promise<void> {
  const options: CliOptions = {
    apiBase: readArg('api-base', 'http://127.0.0.1:8080').replace(/\/$/u, ''),
    symbols: parseSymbols(readArg('symbols', 'KR:005930')),
    timeframes: readArg('timeframes', '1D').split(',').map((value) => value.trim()).filter(Boolean),
    outFile: readArg('out', 'data/ml/ml-models.jsonl'),
    bearer: readArg('bearer', '') || null,
    loginId: readArg('login-id', '') || null,
    loginPw: readArg('login-pw', '') || null,
    supabaseUrl: process.env.SUPABASE_URL ?? null,
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY ?? null,
    horizon: Number(readArg('horizon', '12')),
    targetPct: Number(readArg('target-pct', '2')),
  };

  const token = await resolveToken(options);
  const summary: Array<Record<string, unknown>> = [];

  for (const { market, symbol } of options.symbols) {
    for (const timeframe of options.timeframes) {
      const label = `${market}:${symbol}:${timeframe}`;
      try {
        const response = await fetch(candleUrl(options.apiBase, market, symbol, timeframe), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!response.ok) {
          summary.push({ label, ok: false, reason: `HTTP_${response.status}` });
          continue;
        }
        const candles = normalizeCandles(await response.json());
        if (candles.length < 120) {
          summary.push({ label, ok: false, reason: `INSUFFICIENT_CANDLES(${candles.length})` });
          continue;
        }
        const result = trainModel({
          market,
          timeframe,
          symbol,
          candles,
          featureOptions: { horizon: options.horizon, targetPct: options.targetPct },
        });
        await appendMlRecord(options.outFile, result.record);
        summary.push({
          label,
          ok: true,
          candles: candles.length,
          usableRows: result.usableRows,
          samples: result.record.samples,
          folds: result.record.folds,
          pooledAuc: result.record.pooledAuc,
          liftTop10: result.record.pooledLiftTop10,
          verdict: result.record.verdict,
          reasons: result.record.reasons,
          topFeatures: result.topFeatures.map((row) => `${row.feature}:${row.weight.toFixed(3)}`),
        });
      } catch (error) {
        summary.push({ label, ok: false, reason: error instanceof Error ? error.message : 'UNKNOWN' });
      }
    }
  }

  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), outFile: options.outFile, summary }, null, 2));
}

await main();

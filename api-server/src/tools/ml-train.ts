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
import { appendMlRecord, type MlBacktestSummary } from '../research/ml-registry';
import { trainModel } from '../research/ml-pipeline';
import { sweepThresholds, costApprovalState, quantileThresholds } from '../research/ml-backtest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { Candle } from '../research/ml-split';
import { parseCandleTimestamp } from '../research/candle-timestamp';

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
    return `${base}/api/crypto/futures/candles?symbol=${encodeURIComponent(symbol)}&granularity=${encodeURIComponent(timeframe)}&limit=1000`;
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
    // 키움 60분봉은 'YYYYMMDDHHmmss'(KST 벽시계) 문자열을 준다. 예전에는 new Date().toISOString() 이
    // RangeError("Invalid time value") 로 학습 전체를 실패시켰다(KR 1H 전 종목).
    const ts = parseCandleTimestamp(stamp);
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    const volume = Number(row.volume ?? row.baseVolume ?? 0);
    if (!ts) continue;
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

/**
 * 승인된 비용표에서 왕복 비용(bps)을 읽는다.
 * 비용표 sha256 이 승인 기록(cost-table-approvals.jsonl)에 없으면 costApproved=false 로 남기고
 * 그래도 숫자는 보여준다(관측값). 승격 근거로 쓰지 않는다는 표시가 함께 나간다.
 */
async function loadCostContext(costsPath: string, approvalsPath: string, marketKey: string) {
  try {
    const raw = await readFile(costsPath);
    const sha = createHash('sha256').update(raw).digest('hex');
    const table = JSON.parse(raw.toString('utf8')) as { markets?: Record<string, { roundTripBps?: number; assumedHorizonMoveBps?: number }> };
    const entry = table.markets?.[marketKey] ?? null;
    let approvedShas: string[] = [];
    try {
      const lines = (await readFile(approvalsPath, 'utf8')).split(/\r?\n/u).filter(Boolean);
      approvedShas = lines
        .map((line) => {
          try {
            return String((JSON.parse(line) as { sha256?: string }).sha256 ?? '');
          } catch {
            return '';
          }
        })
        .filter(Boolean);
    } catch {
      approvedShas = [];
    }
    return {
      marketKey,
      roundTripBps: typeof entry?.roundTripBps === 'number' ? entry.roundTripBps : null,
      tableSha256: sha,
      ...costApprovalState({ tableSha256: sha, approvedShas }),
    };
  } catch (error) {
    return {
      marketKey,
      roundTripBps: null,
      tableSha256: null,
      costApproved: false,
      note: `비용표를 읽지 못했습니다: ${error instanceof Error ? error.message : 'UNKNOWN'}`,
    };
  }
}

const MARKET_COST_KEY: Record<string, string> = {
  'KR:1D': 'kr-stock-1d',
  'KR:1H': 'kr-stock-1h',
  'US:1D': 'us-stock-1d',
  'US:1H': 'us-stock-1h',
  'UPBIT:4H': 'spot-upbit-4h',
  'UPBIT:1H': 'spot-upbit-4h',
  'BITGET:1H': 'crypto-futures-1h',
};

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
  const backtest = process.argv.includes('--backtest');
  // 백필 캐시(data/ml/candles)를 쓰면 업비트 200봉 제한을 우회해 더 긴 이력으로 학습한다.
  const candlesDir = readArg('candles-dir', '');
  const modelsDir = readArg('models-dir', 'data/ml/models');
  // 구간 분할 — 상승장/하락장에서 같은 규칙이 버티는지 따로 재기 위한 필터(YYYY-MM-DD).
  const fromDate = readArg('from', '');
  const labelMode = readArg('label', 'surge') === 'triple' ? 'triple' as const : 'surge' as const;
  const barrierStop = Number(readArg('barrier-stop', '1.5'));
  const barrierTake = Number(readArg('barrier-take', '3'));
  const toDate = readArg('to', '');
  // 롱/숏 대칭 학습 — 코인선물은 숏도 수익원이므로 한쪽만 재면 절반만 본 셈이다.
  const directions = readArg('directions', 'long')
    .split(',').map((value) => value.trim().toLowerCase())
    .filter((value): value is 'long' | 'short' => value === 'long' || value === 'short');
  const costsPath = readArg('costs', '../market-prediction-lab/docs/research-loop/costs.json');
  const approvalsPath = readArg('approvals', '../market-prediction-lab/docs/research-loop/cost-table-approvals.jsonl');

  const token = await resolveToken(options);
  const summary: Array<Record<string, unknown>> = [];

  for (const { market, symbol } of options.symbols) {
    for (const timeframe of options.timeframes) {
      for (const direction of (directions.length ? directions : ['long' as const])) {
      const label = `${market}:${symbol}:${timeframe}${direction === 'short' ? ':SHORT' : ''}${labelMode === 'triple' ? ':3B' : ''}`;
      try {
        // 공급자(Kiwoom 등)가 응답 없이 매달리면 학습 슬롯 전체를 잡아먹는다 → 30초 상한.
        let candles: Candle[] = [];
        let source = 'api';
        if (candlesDir) {
          try {
            const body = JSON.parse(await readFile(`${candlesDir}/${market}-${symbol}-${timeframe}.json`, 'utf8')) as { candles?: Candle[] };
            if (Array.isArray(body.candles) && body.candles.length > 0) {
              candles = normalizeCandles({ candles: body.candles });
              source = 'cache';
            }
          } catch {
            candles = [];
          }
        }
        if (!candles.length) {
          const response = await fetch(candleUrl(options.apiBase, market, symbol, timeframe), {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            signal: AbortSignal.timeout(30_000),
          });
          if (!response.ok) {
            summary.push({ label, ok: false, reason: `HTTP_${response.status}` });
            continue;
          }
          candles = normalizeCandles(await response.json());
        }
        if (fromDate || toDate) {
          const fromMs = fromDate ? Date.parse(`${fromDate}T00:00:00Z`) : Number.NEGATIVE_INFINITY;
          const toMs = toDate ? Date.parse(`${toDate}T23:59:59Z`) : Number.POSITIVE_INFINITY;
          candles = candles.filter((candle) => {
            const ms = Date.parse(candle.ts);
            return Number.isFinite(ms) && ms >= fromMs && ms <= toMs;
          });
        }
        if (candles.length < 120) {
          summary.push({ label, ok: false, reason: `INSUFFICIENT_CANDLES(${candles.length})` });
          continue;
        }
        const result = trainModel({
          market,
          timeframe,
          symbol,
          direction,
          candles,
          featureOptions: {
            horizon: options.horizon,
            targetPct: options.targetPct,
            labelMode,
            barrierStopPct: barrierStop,
            barrierTakePct: barrierTake,
          },
        });
        let backtestReport: unknown = null;
        let backtestSummary: MlBacktestSummary | null = null;
        if (backtest) {
          const marketKey = MARKET_COST_KEY[`${market}:${timeframe}`] ?? '';
          const cost = await loadCostContext(costsPath, approvalsPath, marketKey);
          const costBps = cost.roundTripBps ?? 20;
          const sweep = sweepThresholds(
            { timestamps: result.oos.timestamps, probabilities: result.oos.probabilities, candles },
            {
              horizon: options.horizon,
              costRoundTripBps: costBps,
              stopPct: 2,
              takePct: 4,
              direction: direction === 'short' ? 'SHORT' : 'LONG',
              // 기저율이 낮은 모델이라 고정 임계값 대신 OOS 확률 분포의 상위 분위를 쓴다.
              thresholds: quantileThresholds(result.oos.probabilities).map((value) => Math.round(value * 1000) / 1000),
            },
          );
          // 청산 규칙 그리드 — 같은 신호라도 손절/목표 폭에 따라 손익이 뒤집힌다.
          // 한 조합만 보고 '수익/손실'을 단정하지 않기 위해 여러 청산 규칙을 같이 잰다.
          const exitProfiles: Array<{ stopPct: number | null; takePct: number | null; regimeSma: number | null; label: string }> = [
            { stopPct: null, takePct: null, regimeSma: null, label: '지평 종가 청산' },
            { stopPct: 2, takePct: 4, regimeSma: null, label: '손절2·목표4' },
            { stopPct: 1.5, takePct: 3, regimeSma: null, label: '손절1.5·목표3' },
            { stopPct: 2, takePct: 2, regimeSma: null, label: '손절2·목표2(1:1)' },
            { stopPct: 1, takePct: 2, regimeSma: null, label: '손절1·목표2' },
            { stopPct: 0.8, takePct: 1.6, regimeSma: null, label: '손절0.8·목표1.6' },
            // 체제 필터 조합 — 상승 추세에서만 롱.
            { stopPct: 1.5, takePct: 3, regimeSma: 200, label: '추세200↑ · 손절1.5·목표3' },
            { stopPct: 2, takePct: 4, regimeSma: 200, label: '추세200↑ · 손절2·목표4' },
            { stopPct: 1.5, takePct: 3, regimeSma: 50, label: '추세50↑ · 손절1.5·목표3' },
          ];
          const thresholds = quantileThresholds(result.oos.probabilities).map((value) => Math.round(value * 1000) / 1000);
          const exitGrid = exitProfiles.map((profile) => {
            const rows = sweepThresholds(
              { timestamps: result.oos.timestamps, probabilities: result.oos.probabilities, candles },
              {
                horizon: options.horizon,
                costRoundTripBps: costBps,
                stopPct: profile.stopPct ?? undefined,
                takePct: profile.takePct ?? undefined,
                regimeSma: profile.regimeSma,
                direction: direction === 'short' ? 'SHORT' : 'LONG',
                thresholds,
              },
            );
            const eligibleRows = rows.filter((row) => row.trades >= 30);
            const best = (eligibleRows.length ? eligibleRows : rows)
              .slice()
              .sort((a, b) => (b.expectancyPct ?? -999) - (a.expectancyPct ?? -999))[0] ?? null;
            return { profile: profile.label, stopPct: profile.stopPct, takePct: profile.takePct, regimeSma: profile.regimeSma, best };
          });
          const sortedP = [...result.oos.probabilities].sort((a, b) => a - b);
          const matched = result.oos.timestamps.filter((ts) => candles.some((c) => c.ts === ts)).length;
          // '돈이 된 구간'을 고른다: 거래 30건 이상 중 기대값 최대. 없으면 거래 최다 구간(관측용).
          const eligible = sweep.filter((row) => row.trades >= 30);
          const chosen = (eligible.length ? eligible : sweep)
            .slice()
            .sort((a, b) => (b.expectancyPct ?? -999) - (a.expectancyPct ?? -999))[0] ?? null;
          backtestSummary = chosen ? {
            direction,
            marketKey,
            costBps,
            costApproved: cost.costApproved,
            horizon: options.horizon,
            chosenThreshold: chosen.threshold,
            trades: chosen.trades,
            winRate: chosen.winRate,
            avgGrossPct: chosen.avgGrossPct,
            expectancyPct: chosen.expectancyPct,
            profitFactor: chosen.profitFactor,
            maxDrawdownPct: chosen.maxDrawdownPct,
            verdict: chosen.verdict,
            sweep: sweep.map((row) => ({
              threshold: row.threshold,
              trades: row.trades,
              winRate: row.winRate,
              expectancyPct: row.expectancyPct,
              profitFactor: row.profitFactor,
              maxDrawdownPct: row.maxDrawdownPct,
              verdict: row.verdict,
            })),
            at: new Date().toISOString(),
          } : null;
          backtestReport = {
            chosen,
            exitGrid: exitGrid.map((entry) => ({
              profile: entry.profile,
              trades: entry.best?.trades ?? 0,
              winRate: entry.best?.winRate ?? null,
              expectancyPct: entry.best?.expectancyPct ?? null,
              profitFactor: entry.best?.profitFactor ?? null,
              maxDrawdownPct: entry.best?.maxDrawdownPct ?? null,
              verdict: entry.best?.verdict ?? null,
            })),
            diagnostics: {
              matchedTimestamps: matched,
              oosTimestamps: result.oos.timestamps.length,
              probMin: sortedP[0] ?? null,
              probMedian: sortedP[Math.floor(sortedP.length / 2)] ?? null,
              probMax: sortedP.at(-1) ?? null,
              probOver05: sortedP.filter((v) => v >= 0.5).length,
              qualifying0846: result.oos.probabilities.filter((v) => v >= 0.846).length,
              firstProbs: result.oos.probabilities.slice(0, 5).map((v) => Math.round(v * 1000) / 1000),
              firstTs: result.oos.timestamps.slice(0, 3),
            },
            marketKey,
            costBps,
            costApproved: cost.costApproved,
            costNote: cost.note,
            tableSha256: cost.tableSha256,
            oosSamples: result.oos.probabilities.length,
            sweep,
          };
        }
        // 모델 가중치를 저장해야 '오늘의 후보'를 계산할 수 있다(레지스트리는 해시·성적만 남긴다).
        if (result.model) {
          const sorted = [...result.oos.probabilities].sort((a, b) => a - b);
          const q95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)))] : 0.5;
          await mkdir(modelsDir, { recursive: true });
          await writeFile(
            `${modelsDir}/${market}-${symbol}-${timeframe}-${direction}.json`,
            JSON.stringify({
              model: result.model,
              meta: {
                market,
                symbol,
                timeframe,
                direction,
                labelMode,
                verdict: result.record.verdict,
                pooledAuc: result.record.pooledAuc,
                threshold: Math.round(q95 * 1000) / 1000,
                dataEnd: result.record.dataEnd,
                createdAt: result.record.createdAt,
                horizon: options.horizon,
              },
            }),
            'utf8',
          );
        }
        await appendMlRecord(options.outFile, { ...result.record, backtest: backtestSummary });
        summary.push({
          backtest: backtestReport,
          label,
          ok: true,
          source,
          candles: candles.length,
          usableRows: result.usableRows,
          samples: result.record.samples,
          folds: result.record.folds,
          pooledAuc: result.record.pooledAuc,
          liftTop10: result.record.pooledLiftTop10,
          verdict: result.record.verdict,
          reasons: result.record.reasons,
          ensemble: result.record.ensemble ?? null,
          calibration: result.calibrationNote,
          topFeatures: result.topFeatures.map((row) => `${row.feature}:${row.weight.toFixed(3)}`),
        });
      } catch (error) {
        summary.push({ label, ok: false, reason: error instanceof Error ? error.message : 'UNKNOWN' });
      }
      }
    }
  }

  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), outFile: options.outFile, summary }, null, 2));
}

await main();

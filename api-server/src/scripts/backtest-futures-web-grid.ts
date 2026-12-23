/**
 * 코인선물 거미줄 백테스터 CLI — ETHUSDT 5분봉(빗겟 히스토리)으로 10배 고정 최적 조건을 탐색한다.
 *
 * 실행:
 *   npx esbuild src/scripts/backtest-futures-web-grid.ts --bundle --platform=node --format=cjs \
 *     --outfile=/tmp/backtest-grid.cjs --external:node:* && node /tmp/backtest-grid.cjs
 *
 * 데이터: data/backtest/ethusdt-futures-5m.json (없으면 빗겟 history-candles 에서 90일 수집).
 * 출력: 콘솔 요약 + data/backtest/report-<ISO>.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_WEB_GRID_CONFIG, type WebGridConfig } from '../services/futures-web-grid-engine';
import {
  runWebGridBacktest,
  type BacktestCandle,
  type BacktestMetrics,
  type BacktestSignalFilter,
} from '../services/futures-web-grid-backtest';

const DATA_DIR = path.resolve(process.cwd(), 'data/backtest');
const CACHE_FILE = path.join(DATA_DIR, 'ethusdt-futures-5m.json');
const LEVERAGE_FIXED = 10;

type Candidate = {
  config: WebGridConfig;
  filter: BacktestSignalFilter;
  allowAdds: boolean;
};

type Scored = Candidate & { metrics: BacktestMetrics; label: string };

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

async function fetchCandles(days = 90): Promise<BacktestCandle[]> {
  const base = 'https://api.bitget.com/api/v2/mix/market/history-candles';
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const startMs = Date.now() - days * 86_400_000;
  let endTime = Date.now();
  const rows = new Map<number, BacktestCandle>();
  for (;;) {
    const url = `${base}?symbol=ETHUSDT&productType=USDT-FUTURES&granularity=5m&limit=200&endTime=${endTime}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`bitget http ${response.status}`);
    const body = await response.json() as { code?: string; msg?: string; data?: unknown[] };
    if (body.code !== '00000' || !Array.isArray(body.data) || body.data.length === 0) {
      throw new Error(`bitget api ${body.code ?? 'unknown'} ${body.msg ?? ''}`);
    }
    for (const raw of body.data) {
      if (!Array.isArray(raw) || raw.length < 6) continue;
      const candle: BacktestCandle = {
        openTimeMs: Number(raw[0]),
        open: Number(raw[1]),
        high: Number(raw[2]),
        low: Number(raw[3]),
        close: Number(raw[4]),
        volume: Number(raw[5]),
      };
      if (![candle.openTimeMs, candle.open, candle.high, candle.low, candle.close].every((v) => Number.isFinite(v))) continue;
      rows.set(candle.openTimeMs, candle);
    }
    const oldest = Number((body.data[0] as unknown[])[0]);
    if (oldest <= startMs || body.data.length < 200) break;
    endTime = oldest - 1;
    await sleep(60);
  }
  const candles = [...rows.values()].sort((a, b) => a.openTimeMs - b.openTimeMs).filter((c) => c.openTimeMs >= startMs);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify({
    symbol: 'ETHUSDT', productType: 'USDT-FUTURES', granularity: '5m',
    fetchedAt: new Date().toISOString(), source: 'bitget:/api/v2/mix/market/history-candles',
    count: candles.length, candles,
  }));
  return candles;
}

async function loadCandles(): Promise<BacktestCandle[]> {
  if (fs.existsSync(CACHE_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) as { candles?: BacktestCandle[] };
    if (Array.isArray(parsed.candles) && parsed.candles.length > 500) return parsed.candles;
  }
  return fetchCandles(90);
}

/** 탐색 출발점 — 리스크·쿨다운은 3단계에서 재탐색한다. */
const SEARCH_BASE: WebGridConfig = {
  ...DEFAULT_WEB_GRID_CONFIG,
  symbol: 'ETHUSDT',
  capitalUsdt: 100,
  leverageMin: LEVERAGE_FIXED,
  leverageMax: LEVERAGE_FIXED,
  riskPerTradePct: 3,
  dailyLossLimitPct: 10,
  consecutiveLossCooldown: 3,
  cooldownMinutes: 60,
  maxSlots: 1,
  firstSlotFraction: 1,
  addSlotFraction: 0,
};

function pct(v: number | null): string {
  return v == null ? '—' : `${v.toFixed(1)}%`;
}

function fmtMetrics(m: BacktestMetrics): string {
  return `거래 ${m.trades} · 승률 ${pct(m.winRatePct)} · 순손익 ${m.netPnlUsdt.toFixed(2)} USDT (${m.returnPct.toFixed(1)}%) · PF ${m.profitFactor ?? '—'} · MDD ${m.maxDrawdownPct.toFixed(1)}% · 연속패 ${m.maxConsecutiveLosses} · TP ${m.takeProfitCount}/SL ${m.stopLossCount}/시간 ${m.timeExitCount} · 평균칸 ${m.avgSlots ?? '—'} · 평균보유 ${m.avgHoldMinutes ?? '—'}분`;
}

function labelOf(c: WebGridConfig, f: BacktestSignalFilter): string {
  return [
    `TP${c.tpMarginPct}`,
    `SL${c.slMarginPct}`,
    `보유${c.maxHoldMinutes}m`,
    `칸${c.maxSlots}(${round4(c.firstSlotFraction)}/${round4(c.addSlotFraction)}·${c.addIntervalMinutes}m)`,
    `리스크${c.riskPerTradePct}%`,
    `일손실${c.dailyLossLimitPct}%`,
    `연속${c.consecutiveLossCooldown}회/${c.cooldownMinutes}m`,
    f.atrMinPct != null ? `ATR≥${f.atrMinPct}%` : null,
  ].filter(Boolean).join(' ');
}

function score(candles: BacktestCandle[], candidate: Candidate, minTrades: number): Scored | null {
  const result = runWebGridBacktest(candles, candidate.config, {
    filter: candidate.filter,
    allowGridAdds: candidate.allowAdds,
    leverageFixed: LEVERAGE_FIXED,
  });
  if (result.metrics.trades < minTrades) return null;
  return {
    ...candidate,
    metrics: result.metrics,
    label: labelOf(candidate.config, candidate.filter),
  };
}

function buildSweep(): Candidate[] {
  const out: Candidate[] = [];
  for (const atrMin of [0.35, 0.45, 0.5, 0.55, 0.6]) {
    for (const tp of [30, 35, 40, 45]) {
      for (const sl of [6, 8, 10, 12, 14]) {
        for (const hold of [960, 1440]) {
          for (const mode of ['1칸', '4칸60', '4칸120'] as const) {
            for (const risk of [2, 3, 4]) {
              for (const daily of [6, 10]) {
                const slotsPart: Partial<WebGridConfig> = mode === '1칸'
                  ? { maxSlots: 1, firstSlotFraction: 1, addSlotFraction: 0 }
                  : { maxSlots: 4, firstSlotFraction: 0.5, addSlotFraction: 0.1667, addIntervalMinutes: mode === '4칸60' ? 60 : 120 };
                out.push({
                  config: {
                    ...SEARCH_BASE, tpMarginPct: tp, slMarginPct: sl, maxHoldMinutes: hold,
                    entryAtrMinPct: atrMin, riskPerTradePct: risk, dailyLossLimitPct: daily,
                    ...slotsPart,
                  },
                  filter: { atrMinPct: atrMin },
                  allowAdds: mode !== '1칸',
                });
              }
            }
          }
        }
      }
    }
  }
  return out;
}

async function main() {
  const candles = await loadCandles();
  const from = new Date(candles[0].openTimeMs).toISOString();
  const to = new Date(candles[candles.length - 1].openTimeMs).toISOString();
  const lines: string[] = [];
  const log = (line: string) => { lines.push(line); console.log(line); };

  log(`[백테스트 데이터] ETHUSDT USDT-FUTURES 5m · ${candles.length}봉 · ${from} ~ ${to}`);

  const split = Math.floor(candles.length * 0.6);
  const inSample = candles.slice(0, split);
  const outSample = candles.slice(split);

  // 기준선 1: 이전 배포 기본값(변동성 30~50배, TP10/SL13/6칸/리스크5%)을 35배 고정으로 근사
  const legacyConfig: WebGridConfig = {
    ...DEFAULT_WEB_GRID_CONFIG, symbol: 'ETHUSDT', capitalUsdt: 100,
    maxSlots: 6, firstSlotFraction: 0.6, addSlotFraction: 0.08, addIntervalMinutes: 5,
    tpMarginPct: 10, slMarginPct: 13, maxHoldMinutes: 360,
    riskPerTradePct: 5, dailyLossLimitPct: 15, consecutiveLossCooldown: 3, cooldownMinutes: 60,
  };
  const legacy = runWebGridBacktest(candles, legacyConfig, { leverageFixed: 35, filter: {}, allowGridAdds: true });
  log(`[기준선 · 이전 기본값 35배 근사] ${fmtMetrics(legacy.metrics)}`);

  // 기준선 2: 현재 배포된 10배 설정(DEFAULT_WEB_GRID_CONFIG) 그대로
  const shippedConfig: WebGridConfig = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'ETHUSDT', capitalUsdt: 100 };
  const shippedFilter: BacktestSignalFilter = { atrMinPct: shippedConfig.entryAtrMinPct };
  const shippedAll = runWebGridBacktest(candles, shippedConfig, { leverageFixed: LEVERAGE_FIXED, filter: shippedFilter, allowGridAdds: true });
  const shippedIs = runWebGridBacktest(inSample, shippedConfig, { leverageFixed: LEVERAGE_FIXED, filter: shippedFilter, allowGridAdds: true });
  const shippedOos = runWebGridBacktest(outSample, shippedConfig, { leverageFixed: LEVERAGE_FIXED, filter: shippedFilter, allowGridAdds: true });
  log(`[10배 기본값 · 전체] ${fmtMetrics(shippedAll.metrics)}`);
  log(`  · 표본 내(앞 60%) ${fmtMetrics(shippedIs.metrics)}`);
  log(`  · 표본 외(뒤 40%) ${fmtMetrics(shippedOos.metrics)}`);

  // 10배 고정 전수 탐색(IS/OOS 동시 평가) — 두 표본 모두 (+)인 조합만 남기고 최소 PF 기준으로 순위.
  const sweep = buildSweep();
  const candidates: Array<Candidate & { label: string; inSample: BacktestMetrics; outSample: BacktestMetrics; full: BacktestMetrics }> = [];
  for (const candidate of sweep) {
    const inMetrics = runWebGridBacktest(inSample, candidate.config, { filter: candidate.filter, allowGridAdds: candidate.allowAdds, leverageFixed: LEVERAGE_FIXED }).metrics;
    if (inMetrics.trades < 8 || inMetrics.netPnlUsdt <= 0) continue;
    const outMetrics = runWebGridBacktest(outSample, candidate.config, { filter: candidate.filter, allowGridAdds: candidate.allowAdds, leverageFixed: LEVERAGE_FIXED }).metrics;
    if (outMetrics.trades < 15 || outMetrics.netPnlUsdt <= 0) continue;
    const fullMetrics = runWebGridBacktest(candles, candidate.config, { filter: candidate.filter, allowGridAdds: candidate.allowAdds, leverageFixed: LEVERAGE_FIXED }).metrics;
    if (fullMetrics.trades < 20) continue;
    candidates.push({ ...candidate, label: labelOf(candidate.config, candidate.filter), inSample: inMetrics, outSample: outMetrics, full: fullMetrics });
  }
  candidates.sort((a, b) => Math.min(b.inSample.profitFactor ?? 0, b.outSample.profitFactor ?? 0) - Math.min(a.inSample.profitFactor ?? 0, a.outSample.profitFactor ?? 0));
  log(`[10배 탐색] ${sweep.length}개 조합 중 IS·OOS 모두 (+) ${candidates.length}개 · 상위 8`);
  for (const row of candidates.slice(0, 8)) {
    log(`  · ${row.label} | FULL 순${row.full.netPnlUsdt} 승${pct(row.full.winRatePct)} 거${row.full.trades} PF${row.full.profitFactor} MDD${row.full.maxDrawdownPct}% | IS 순${row.inSample.netPnlUsdt} PF${row.inSample.profitFactor} | OOS 순${row.outSample.netPnlUsdt} PF${row.outSample.profitFactor} MDD${row.outSample.maxDrawdownPct}%`);
  }
  const bestRobust = candidates[0] ?? null;
  if (bestRobust) log(`[탐색 1위] ${bestRobust.label} → ${fmtMetrics(bestRobust.full)}`);

  // 배포 기본값이 탐색 상위권과 같은 안정 구간인지 확인.
  const shippedLabel = labelOf(shippedConfig, shippedFilter);
  const shippedRank = candidates.findIndex((row) => row.label === shippedLabel);
  log(`[배포 기본값] ${shippedLabel} → ${fmtMetrics(shippedAll.metrics)}`);
  log(`  · IS ${fmtMetrics(shippedIs.metrics)}`);
  log(`  · OOS ${fmtMetrics(shippedOos.metrics)}`);
  log(`  · 안정군 내 순위: ${shippedRank >= 0 ? `${shippedRank + 1}/${candidates.length}` : '목록 밖(직접 확인 필요)'}`);

  const report = {
    generatedAt: new Date().toISOString(),
    data: { symbol: 'ETHUSDT', granularity: '5m', candles: candles.length, from, to, source: 'bitget history-candles' },
    leverageFixed: LEVERAGE_FIXED,
    methodology: {
      entrySignal: '규칙 EMA20/60 + RSI14(+ATR 필터) — 런타임은 AI 13명 파이프라인 신호만 사용하므로 방향 신호는 대체, 변동성 필터는 런타임 entryAtrMinPct 로 동일 적용',
      gridAdds: '가격 역방향 조건(evaluateGridAdd)만 사용(런타임은 AI ADD 확신도 70+ 필요)',
      exits: '엔진 exitPrices/evaluateExit — 캔들 high/low 터치 시 TP/SL(둘 다면 SL 우선), 시간청산은 종가',
      costs: 'realizedPnlUsdt 왕복 비용(수수료 0.06%+슬리피지 0.02% 편도) 반영',
    },
    legacy: { label: '이전 기본값 35배 근사', metrics: legacy.metrics },
    shipped: { label: '10배 기본값', config: shippedConfig, all: shippedAll.metrics, inSample: shippedIs.metrics, outSample: shippedOos.metrics },
    robustTop: candidates.slice(0, 10).map((row) => ({
      label: row.label, config: row.config, filter: row.filter, allowAdds: row.allowAdds,
      full: row.full, inSample: row.inSample, outSample: row.outSample,
    })),
    shippedRank: shippedRank >= 0 ? shippedRank + 1 : null,
    robustCount: candidates.length,
    sweepSize: sweep.length,
    log: lines,
  };
  const outFile = path.join(DATA_DIR, `report-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
  console.log(`[저장] ${outFile}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

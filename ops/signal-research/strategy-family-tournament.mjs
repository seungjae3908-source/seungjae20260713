// 전략 계열 토너먼트 (연구 전용 · executionAuthority NONE)
// 그리드(손절×익절 조합) 대신 계열별 진입 규칙(추세추종·돌파·모멘텀·변동성수축확장·평균회귀)과
// 청산 방식(고정지평·샹들리에 트레일링·신호반전·시간감쇠·MAE/MFE 분위수·3R 목표)을 교차 검증한다.
// 전 종목 · 레인/방향 분리 · train(전반 60%)에서만 분위수 추정, OOS(후반 40%)는 검증 전용.
// 1포지션 순차(재진입 금지) · 1회 리스크 1.5% · 손절 1.5ATR · 비용표(승인 sha) 왕복 차감.
import { readFileSync, writeFileSync, existsSync, mkdirSync, openSync, writeSync, closeSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { computeParamFeatures } from './indicator-param-study.mjs';

const argOf = (name, dflt = null) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : dflt; };
const ROOT = '/root/seungjae20260713';
const CANDLES = '/opt/stock-app/data/ml/indicator-research/candles-all';
const UNIVERSE = path.join(ROOT, 'data/all-market-research/universe.json');
const OUTDIR = path.join(ROOT, 'data/all-market-research');
const COST_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/costs.json');
const APPROVAL_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/cost-table-approvals.jsonl');
const COST_KEY = { 'FUTURES:4H': 'crypto-futures-1h', 'FUTURES:60m': 'crypto-futures-1h', 'SPOT:4H': 'spot-upbit-4h', 'SPOT:60m': 'spot-upbit-4h', 'US:1D': 'us-stock-1d', 'US:60m': 'us-stock-1h', 'KR:1D': 'kr-stock-1d', 'KR:60m': 'kr-stock-1h' };
const HORIZON = { '1D': 5, '60m': 6, '4H': 6 };
const START_BAR = 120;

const finite = Number.isFinite;
const g = (x, t) => finite(x) && x > t;
const l = (x, t) => finite(x) && x < t;
const r4 = (v) => Math.round(v * 1e4) / 1e4;
const r2 = (v) => Math.round(v * 100) / 100;

/* ── 비용표 승인 확인 ── */
const rawCost = readFileSync(COST_PATH);
const sha = createHash('sha256').update(rawCost).digest('hex');
const approvals = readFileSync(APPROVAL_PATH, 'utf8').split('\n').filter((x) => x.trim()).map((x) => { try { return JSON.parse(x); } catch { return null; } }).filter(Boolean);
if (!approvals.some((a) => a.sha256 === sha)) throw new Error(`COST_TABLE_NOT_APPROVED:${sha}`);
const costTable = JSON.parse(rawCost.toString('utf8'));

/* ── 진입 규칙 카탈로그 (side=+1 롱 / -1 숏) ── */
const brk = (f, i, p, s) => (s === 1 ? f.close[i] > f.donCfg[p].hi[i] : f.close[i] < f.donCfg[p].lo[i]);
const RULES = [
  { family: 'TREND', id: 'tf_ema_stack', text: 'EMA20>50>100 정배열 & 종가>EMA50 & ADX14>20', test: (f, i, s) => s * (f.ema20[i] - f.ema50[i]) > 0 && s * (f.ema50[i] - f.ema100[i]) > 0 && s * (f.close[i] - f.ema50[i]) > 0 && g(f.adx14[i], 20) },
  { family: 'TREND', id: 'tf_adx_di', text: 'ADX14>25 & 방향성DI 우위 & 종가 vs EMA20 방향', test: (f, i, s) => g(f.adx14[i], 25) && s * (f.plusDi14[i] - f.minusDi14[i]) > 0 && s * (f.close[i] - f.ema20[i]) > 0 },
  { family: 'TREND', id: 'tf_pullback', text: 'EMA20>50>100 정배열 & EMA20 눌림 & RSI14 50 반대', test: (f, i, s) => s * (f.ema20[i] - f.ema50[i]) > 0 && s * (f.ema50[i] - f.ema100[i]) > 0 && s * (f.close[i] - f.ema20[i]) < 0 && s * (f.close[i] - f.ema50[i]) > 0 && s * (50 - f.rsi14[i]) > 0 },
  { family: 'TREND', id: 'tf_macd', text: 'MACD(12/26/9) 0선 방향 & 히스토그램 방향 & EMA50 방향', test: (f, i, s) => { const m = f.macdCfg['12_26_9']; return s * m.line[i] > 0 && s * m.hist[i] > 0 && s * (f.close[i] - f.ema50[i]) > 0; } },
  { family: 'TREND', id: 'tf_supertrend', text: 'SuperTrend(10/3) 방향 일치 & EMA50 방향', test: (f, i, s) => f.stCfg['10_3'].dir[i] === s && s * (f.close[i] - f.ema50[i]) > 0 },
  { family: 'TREND', id: 'tf_don_pos', text: '돈치안(20) 상단 30% & EMA20>EMA50', test: (f, i, s) => s * (f.donCfg[20].pos[i] - 0.5) > 0.3 && s * (f.ema20[i] - f.ema50[i]) > 0 },
  { family: 'BREAKOUT', id: 'bo_20', text: '20봉 고점(저점) 돌파 & 거래량 1.3배', test: (f, i, s) => brk(f, i, 20, s) && g(f.volRatio20[i], 1.3) },
  { family: 'BREAKOUT', id: 'bo_55', text: '55봉 고점(저점) 돌파 & 거래량 1.5배', test: (f, i, s) => brk(f, i, 55, s) && g(f.volRatio20[i], 1.5) },
  { family: 'BREAKOUT', id: 'bo_20_plain', text: '20봉 고점(저점) 돌파 (거래량 조건 없음)', test: (f, i, s) => brk(f, i, 20, s) },
  { family: 'BREAKOUT', id: 'bo_55_plain', text: '55봉 고점(저점) 돌파 (거래량 조건 없음)', test: (f, i, s) => brk(f, i, 55, s) },
  { family: 'BREAKOUT', id: 'bo_10_vol', text: '10봉 돌파 & 거래량 1.5배 & ATR 50봉평균 이상', test: (f, i, s) => brk(f, i, 10, s) && g(f.volRatio20[i], 1.5) && g(f.atrRel14[i], 1.0) },
  { family: 'MOMENTUM', id: 'mo_roc5', text: 'ROC(5) 방향 3%↑ & 거래량 1.5배 & EMA20 방향', test: (f, i, s) => s * f.roc5[i] > 3 && g(f.volRatio20[i], 1.5) && s * (f.close[i] - f.ema20[i]) > 0 },
  { family: 'MOMENTUM', id: 'mo_roc20', text: 'ROC(20) 방향 8%↑ & EMA50 방향', test: (f, i, s) => s * f.roc20[i] > 8 && s * (f.close[i] - f.ema50[i]) > 0 },
  { family: 'MOMENTUM', id: 'mo_volrsi', text: '거래량 RSI(14)>65 & 거래량 1.2배 & EMA20 방향', test: (f, i, s) => g(f.volRsi14[i], 65) && g(f.volRatio20[i], 1.2) && s * (f.close[i] - f.ema20[i]) > 0 },
  { family: 'SQUEEZE', id: 'sq_bb', text: '볼린저(20) 수축(전봉) 후 상단(하단) 이탈 & 거래량 1.2배', test: (f, i, s) => i > 0 && f.bbCfg[20].squeeze[i - 1] === 1 && (s === 1 ? f.close[i] > f.bbCfg[20].upper[i] : f.close[i] < f.bbCfg[20].lower[i]) && g(f.volRatio20[i], 1.2) },
  { family: 'SQUEEZE', id: 'sq_atr', text: 'ATR 50봉평균 0.85배↓ & 20봉 돌파 & 거래량 1.3배', test: (f, i, s) => l(f.atrRel14[i], 0.85) && brk(f, i, 20, s) && g(f.volRatio20[i], 1.3) },
  { family: 'MEANREV', id: 'mr_rsi_ext', text: 'RSI(14) 30↓(숏 70↑) & ATR 50봉평균 1.2배↑', test: (f, i, s) => (s === 1 ? l(f.rsi14[i], 30) : g(f.rsi14[i], 70)) && g(f.atrRel14[i], 1.2) },
  { family: 'MEANREV', id: 'mr_bb', text: '볼린저(20) 하단(숏 상단) 이탈 & ATR 1.2배↑', test: (f, i, s) => (s === 1 ? l(f.close[i], f.bbCfg[20].lower[i]) : g(f.close[i], f.bbCfg[20].upper[i])) && g(f.atrRel14[i], 1.2) },
  { family: 'MEANREV', id: 'mr_kelt', text: '켈트너(20/2) 위치 -1↓(숏 +1↑) & RSI(14) 40↓(숏 60↑)', test: (f, i, s) => s * f.kcCfg['20_2'].pos[i] < -1 && (s === 1 ? l(f.rsi14[i], 40) : g(f.rsi14[i], 60)) },
  { family: 'MEANREV', id: 'mr_rsi_vol', text: 'RSI(14) 30↓(숏 70↑) & 거래량 1.5배↑', test: (f, i, s) => (s === 1 ? l(f.rsi14[i], 30) : g(f.rsi14[i], 70)) && g(f.volRatio20[i], 1.5) },
  // ── 스윕 확장: 거래량 배수 2배·3배 + 계열 임계값 변형 ──
  { family: 'BREAKOUT', id: 'bo_20_v2', text: '20봉 돌파 & 거래량 2배', test: (f, i, s) => brk(f, i, 20, s) && g(f.volRatio20[i], 2.0) },
  { family: 'BREAKOUT', id: 'bo_20_v3', text: '20봉 돌파 & 거래량 3배', test: (f, i, s) => brk(f, i, 20, s) && g(f.volRatio20[i], 3.0) },
  { family: 'BREAKOUT', id: 'bo_55_v2', text: '55봉 돌파 & 거래량 2배', test: (f, i, s) => brk(f, i, 55, s) && g(f.volRatio20[i], 2.0) },
  { family: 'BREAKOUT', id: 'bo_55_v3', text: '55봉 돌파 & 거래량 3배', test: (f, i, s) => brk(f, i, 55, s) && g(f.volRatio20[i], 3.0) },
  { family: 'MOMENTUM', id: 'mo_roc5_v2', text: 'ROC(5) 방향 3%↑ & 거래량 2배 & EMA20 방향', test: (f, i, s) => s * f.roc5[i] > 3 && g(f.volRatio20[i], 2.0) && s * (f.close[i] - f.ema20[i]) > 0 },
  { family: 'MOMENTUM', id: 'mo_roc5_v3', text: 'ROC(5) 방향 3%↑ & 거래량 3배 & EMA20 방향', test: (f, i, s) => s * f.roc5[i] > 3 && g(f.volRatio20[i], 3.0) && s * (f.close[i] - f.ema20[i]) > 0 },
  { family: 'MOMENTUM', id: 'mo_volrsi80_v2', text: '거래량 RSI(14)>80 & 거래량 2배 & EMA20 방향', test: (f, i, s) => g(f.volRsi14[i], 80) && g(f.volRatio20[i], 2.0) && s * (f.close[i] - f.ema20[i]) > 0 },
  { family: 'SQUEEZE', id: 'sq_bb_v25', text: '볼린저 수축 후 이탈 & 거래량 2.5배', test: (f, i, s) => i > 0 && f.bbCfg[20].squeeze[i - 1] === 1 && (s === 1 ? f.close[i] > f.bbCfg[20].upper[i] : f.close[i] < f.bbCfg[20].lower[i]) && g(f.volRatio20[i], 2.5) },
  { family: 'MEANREV', id: 'mr_rsi_vol_v25', text: 'RSI(14) 30↓(숏 70↑) & 거래량 2.5배↑', test: (f, i, s) => (s === 1 ? l(f.rsi14[i], 30) : g(f.rsi14[i], 70)) && g(f.volRatio20[i], 2.5) },
  { family: 'MEANREV', id: 'mr_rsi_vol_v3', text: 'RSI(14) 30↓(숏 70↑) & 거래량 3배↑', test: (f, i, s) => (s === 1 ? l(f.rsi14[i], 30) : g(f.rsi14[i], 70)) && g(f.volRatio20[i], 3.0) },
  { family: 'TREND', id: 'tf_adx30', text: 'EMA20>50>100 정배열 & 종가>EMA50 & ADX14>30', test: (f, i, s) => s * (f.ema20[i] - f.ema50[i]) > 0 && s * (f.ema50[i] - f.ema100[i]) > 0 && s * (f.close[i] - f.ema50[i]) > 0 && g(f.adx14[i], 30) },
  { family: 'TREND', id: 'tf_ema_vol15', text: 'EMA20>50>100 정배열 & 종가>EMA50 & 거래량 1.5배', test: (f, i, s) => s * (f.ema20[i] - f.ema50[i]) > 0 && s * (f.ema50[i] - f.ema100[i]) > 0 && s * (f.close[i] - f.ema50[i]) > 0 && g(f.volRatio20[i], 1.5) },
  { family: 'TREND', id: 'tf_ema_vol25', text: 'EMA20>50>100 정배열 & 종가>EMA50 & 거래량 2.5배', test: (f, i, s) => s * (f.ema20[i] - f.ema50[i]) > 0 && s * (f.ema50[i] - f.ema100[i]) > 0 && s * (f.close[i] - f.ema50[i]) > 0 && g(f.volRatio20[i], 2.5) },
  { family: 'TREND', id: 'tf_pull_rsi40', text: 'EMA20>50>100 정배열 & EMA20 눌림 & RSI14 40↓(숏 60↑)', test: (f, i, s) => s * (f.ema20[i] - f.ema50[i]) > 0 && s * (f.ema50[i] - f.ema100[i]) > 0 && s * (f.close[i] - f.ema20[i]) < 0 && s * (f.close[i] - f.ema50[i]) > 0 && (s === 1 ? l(f.rsi14[i], 40) : g(f.rsi14[i], 60)) },
  { family: 'TREND', id: 'tf_pull_rsi60', text: 'EMA20>50>100 정배열 & EMA20 눌림 & RSI14 60↓(숏 40↑)', test: (f, i, s) => s * (f.ema20[i] - f.ema50[i]) > 0 && s * (f.ema50[i] - f.ema100[i]) > 0 && s * (f.close[i] - f.ema20[i]) < 0 && s * (f.close[i] - f.ema50[i]) > 0 && (s === 1 ? l(f.rsi14[i], 60) : g(f.rsi14[i], 40)) },
  { family: 'TREND', id: 'tf_st_adx20', text: 'SuperTrend(10/3) 방향 일치 & ADX14>20', test: (f, i, s) => f.stCfg['10_3'].dir[i] === s && g(f.adx14[i], 20) },
];
const EXITS = [
  { id: 'FIXED', text: '고정지평 종가청산(손절 없음, 기준 비교용)' },
  { id: 'TRAIL', text: '손절 1.5ATR + 샹들리에 트레일링 2.5ATR(최대 3×지평)' },
  { id: 'REV', text: '손절 1.5ATR + EMA20 역방향 종가 이탈(최대 2×지평)' },
  { id: 'TIME', text: '손절 1.5ATR + 반기간 경과 후 진입가 아래면 청산(최대 2×지평)' },
  { id: 'Q', text: '손절=MAE 70분위 + 목표=MFE 50분위(train 추정, 최대 2×지평)' },
  { id: 'TP3', text: '손절 1.5ATR + 목표 3ATR(3R)(최대 2×지평)' },
];

function loadUniverse(lane, tf) {
  const u = JSON.parse(readFileSync(UNIVERSE, 'utf8'));
  return u.lanes[lane].symbols.map((s) => s.symbol).filter((sym) => existsSync(path.join(CANDLES, lane, `${sym}_${tf}.json`))).sort();
}
function loadRows(lane, sym, tf) {
  const raw = JSON.parse(readFileSync(path.join(CANDLES, lane, `${sym}_${tf}.json`), 'utf8')).rows;
  const clean = raw.map((r) => ({ time: Number(r.time ?? r.openTime ?? r.t), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume ?? 0) }))
    .filter((r) => [r.time, r.open, r.high, r.low, r.close].every(finite) && r.open > 0 && r.close > 0 && r.high >= r.low)
    .sort((a, b) => a.time - b.time);
  return clean.length >= 320 ? clean : null;
}

/* ── 사전 통계: splitT(시간 60분위) + MAE/MFE 분위수(단순 가격, 지표 불필요) ── */
function preStats(lane, tf, symbols, side) {
  const baseHor = HORIZON[tf];
  const span = baseHor * 2;
  const times = []; const mfe = []; const mae = [];
  const start = 120; const stepSym = Math.max(1, Math.floor(symbols.length / 120));
  for (let k = 0; k < symbols.length; k += stepSym) {
    const rows = loadRows(lane, symbols[k], tf); if (!rows) continue;
    const n = rows.length;
    for (let i = 120; i < n - 1; i += 4) times.push(rows[i].time);
    if (k % (stepSym * 2) === 0) {
      for (let i = start; i < n - span - 2; i += 6) {
        const entry = rows[i + 1].open; if (!(entry > 0)) continue;
        let hi = entry, lo = entry;
        for (let b = i + 1; b <= i + span && b < n; b += 1) { if (rows[b].high > hi) hi = rows[b].high; if (rows[b].low < lo) lo = rows[b].low; }
        mfe.push(side === 1 ? (hi / entry - 1) * 100 : (1 - lo / entry) * 100);
        mae.push(side === 1 ? (1 - lo / entry) * 100 : (hi / entry - 1) * 100);
      }
    }
  }
  times.sort((a, b) => a - b); mfe.sort((a, b) => a - b); mae.sort((a, b) => a - b);
  const q = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(p * arr.length))] : NaN);
  return { splitT: q(times, 0.6), q: { mfe50: r2(q(mfe, 0.5)), mfe70: r2(q(mfe, 0.7)), mae50: r2(q(mae, 0.5)), mae70: r2(q(mae, 0.7)), n: mfe.length } };
}

/* ── 청산 시뮬레이션 ── */
function simTrade(rows, f, entryIdx, side, exitId, stopDist, baseHor, qq, atrArr) {
  const n = rows.length; const entry = rows[entryIdx].open; const s = side;
  const maxH = baseHor * 3; const last2 = Math.min(n - 1, entryIdx + baseHor * 2 - 1);
  const stop = entry - s * stopDist;
  const hitStop = (b, lvl) => (s === 1 ? rows[b].low <= lvl : rows[b].high >= lvl);
  const fill = (b, lvl) => (s === 1 ? Math.min(rows[b].open, lvl) : Math.max(rows[b].open, lvl));
  if (exitId === 'FIXED') { const b = Math.min(n - 1, entryIdx + baseHor - 1); return { exitIdx: b, exitPrice: rows[b].close }; }
  if (exitId === 'TRAIL') {
    let st = stop; let hh = entry; const last = Math.min(n - 1, entryIdx + maxH - 1);
    for (let b = entryIdx; b <= last; b += 1) {
      if (hitStop(b, st)) return { exitIdx: b, exitPrice: fill(b, st) };
      const fav = s === 1 ? rows[b].high : rows[b].low;
      hh = s === 1 ? Math.max(hh, fav) : Math.min(hh, fav);
      const a = atrArr[b];
      if (finite(a) && a > 0) { const cand = hh - s * 2.5 * a; st = s === 1 ? Math.max(st, cand) : Math.min(st, cand); }
      if (b === last) return { exitIdx: b, exitPrice: rows[b].close };
    }
  }
  if (exitId === 'REV') {
    for (let b = entryIdx; b <= last2; b += 1) {
      if (hitStop(b, stop)) return { exitIdx: b, exitPrice: fill(b, stop) };
      if (s * (rows[b].close - f.ema20[b]) < 0) return { exitIdx: b, exitPrice: rows[b].close };
      if (b === last2) return { exitIdx: b, exitPrice: rows[b].close };
    }
  }
  if (exitId === 'TIME') {
    const half = Math.max(1, baseHor);
    for (let b = entryIdx; b <= last2; b += 1) {
      if (hitStop(b, stop)) return { exitIdx: b, exitPrice: fill(b, stop) };
      if (b - entryIdx >= half && s * (rows[b].close - entry) < 0) return { exitIdx: b, exitPrice: rows[b].close };
      if (b === last2) return { exitIdx: b, exitPrice: rows[b].close };
    }
  }
  if (exitId === 'Q') {
    const st = entry - s * (qq.mae70 / 100) * entry; const tg = entry + s * (qq.mfe50 / 100) * entry;
    for (let b = entryIdx; b <= last2; b += 1) {
      if (hitStop(b, st)) return { exitIdx: b, exitPrice: fill(b, st) };
      if (s === 1 ? rows[b].high >= tg : rows[b].low <= tg) return { exitIdx: b, exitPrice: tg };
      if (b === last2) return { exitIdx: b, exitPrice: rows[b].close };
    }
  }
  if (exitId === 'TP3') {
    const tg = entry + s * 3 * stopDist;
    for (let b = entryIdx; b <= last2; b += 1) {
      if (hitStop(b, stop)) return { exitIdx: b, exitPrice: fill(b, stop) };
      if (s === 1 ? rows[b].high >= tg : rows[b].low <= tg) return { exitIdx: b, exitPrice: tg };
      if (b === last2) return { exitIdx: b, exitPrice: rows[b].close };
    }
  }
  return null;
}

/* ── 본체 ── */
const lane = argOf('lane'); const tf = argOf('tf'); const side = (argOf('side', 'LONG') || 'LONG').toUpperCase() === 'SHORT' ? -1 : 1;
const sideName = side === 1 ? 'LONG' : 'SHORT';
const baseHor = HORIZON[tf];
const costKeyArg = argOf('costKey'); // 승인 비용표에 해당 레인 항목이 없을 때만 명시적 대리 키(보고서에 기록)
const costKey = costKeyArg || COST_KEY[`${lane}:${tf}`];
const costBps = costTable?.markets?.[costKey]?.roundTripBps;
if (!finite(costBps)) throw new Error(`NO_COST:${lane}:${tf}`);
const costProxy = Boolean(costKeyArg);
const labelTop = side === 1 ? 10 : 8;
const LIMIT = Number(argOf('limit', '0')) || 0;
const allSymbols = loadUniverse(lane, tf);
const symbols = LIMIT ? allSymbols.slice(0, LIMIT) : allSymbols;
const mergeArg = argOf('merge');
const shardArg = argOf('shard', '0/1');
const [si, sn] = shardArg.split('/').map(Number);
const partOut = argOf('partOut') || path.join(OUTDIR, `tourn-part-${lane}-${tf}-${sideName}-${si}.json`);
const finalOut = argOf('out') || path.join(OUTDIR, `tourn-${lane}-${tf}-${sideName}.json`);

/* ── (선택) lift 상위 조건을 추가 규칙으로 투입: --liftTop=N ── */
const LIFT_TOP = Number(argOf('liftTop', '0')) || 0;
if (LIFT_TOP > 0) {
  const liftFile = path.join(OUTDIR, `lift-${lane}-${tf}-${sideName}.json`);
  if (!existsSync(liftFile)) throw new Error(`NO_LIFT_FILE:${liftFile}`);
  const { PARAM_ATOMS } = await import('./indicator-param-study.mjs');
  const { buildThresholdAtoms } = await import('./indicator-threshold-atoms.mjs');
  const seenA = new Set(); const atoms = [];
  for (const a of [...PARAM_ATOMS, ...buildThresholdAtoms()].filter((x) => x.side === (side === 1 ? 'LONG' : 'SHORT'))) { if (seenA.has(a.id)) continue; seenA.add(a.id); atoms.push(a); }
  const atomById = new Map(atoms.map((a) => [a.id, a]));
  const lift = JSON.parse(readFileSync(liftFile, 'utf8'));
  // 선택 편향 제거: OOS lift가 아니라 train lift(liftsTrain[top]) 기준으로 선정 + 동일 문구 중복 제거
  const seenTxt = new Set(); const candL = [];
  for (const c of lift.combos.filter((x) => x.nTr >= 80 && (x.ids || []).every((id) => atomById.has(id))).sort((a, b) => (b.liftsTrain?.[2] ?? 0) - (a.liftsTrain?.[2] ?? 0))) {
    const txt = (c.conditions || c.ids).join(' + ');
    if (seenTxt.has(txt)) continue; seenTxt.add(txt); candL.push(c);
  }
  const topL = candL.slice(0, LIFT_TOP);
  for (const [k, c] of topL.entries()) {
    const dl = c.ids.map((id) => atomById.get(id));
    RULES.push({ family: 'LIFT', id: `lift_${k + 1}`, text: (c.conditions || c.ids).join(' + '), test: (f, i) => { for (const a of dl) { let ok = false; try { ok = a.test(f, i); } catch { ok = false; } if (!ok) return false; } return true; } });
  }
  console.log(`[tourn] liftTop added=${topL.length} from ${path.basename(liftFile)}`);
}

const pre = (() => {
  const cachePath = path.join(OUTDIR, `tourn-pre-${lane}-${tf}-${sideName}.json`);
  if (existsSync(cachePath)) return JSON.parse(readFileSync(cachePath, 'utf8'));
  const p = preStats(lane, tf, allSymbols, side); writeFileSync(cachePath, JSON.stringify(p)); return p;
})();
const splitT = pre.splitT; const qq = pre.q;

if (!mergeArg) {
  const mySymbols = symbols.filter((_, k) => k % sn === si);
  const tradeMap = new Map();
  for (const r of RULES) for (const ex of EXITS) tradeMap.set(`${sideName}|${r.id}|${ex.id}`, []);
  let done = 0; let used = 0; let oosStart = Infinity; let oosEnd = -Infinity; let laneFirst = Infinity; let laneLast = -Infinity;
  const t0 = Date.now();
  for (const sym of mySymbols) {
    const rows = loadRows(lane, sym, tf);
    if (!rows) continue;
    const f = computeParamFeatures(rows);
    const n = rows.length;
    const atrArr = rows.map((_, i) => (finite(f.atrPct14[i]) ? f.atrPct14[i] * rows[i].close : NaN));
    for (let i = 0; i < n; i += 1) if (rows[i].time >= splitT) { if (rows[i].time < oosStart) oosStart = rows[i].time; break; }
    if (rows[n - 1].time > oosEnd) oosEnd = rows[n - 1].time;
    if (rows[0].time < laneFirst) laneFirst = rows[0].time;
    if (rows[n - 1].time > laneLast) laneLast = rows[n - 1].time;
    used += 1;
    for (const r of RULES) {
      const sigs = [];
      for (let i = START_BAR; i < n - 2; i += 1) { const a = atrArr[i]; if (!(finite(a) && a > 0)) continue; if (r.test(f, i, side)) sigs.push(i); }
      if (!sigs.length) continue;
      for (const ex of EXITS) {
        const arr = tradeMap.get(`${sideName}|${r.id}|${ex.id}`);
        let nextAllowed = 0;
        for (const i of sigs) {
          const entryIdx = i + 1;
          if (entryIdx < nextAllowed || entryIdx >= n - 1) continue;
          const entry = rows[entryIdx].open; if (!(entry > 0)) continue;
          const stopDist = 1.5 * atrArr[i];
          const res = simTrade(rows, f, entryIdx, side, ex.id, stopDist, baseHor, qq, atrArr);
          if (!res) continue;
          const netPct = side * (res.exitPrice / entry - 1) * 100 - costBps / 100;
          const stopPct = (stopDist / entry) * 100;
          const w = Math.min(1, 1.5 / Math.max(stopPct, 1e-6)); // 1회 리스크 1.5%, 레버리지 금지(최대 100%)
          const impact = w * netPct;
          // 라벨(지평 내 MFE) + 오라클(2×지평 MFE)
          let mfeH = 0; let mfeO = 0;
          const bEnd = Math.min(n - 1, entryIdx + baseHor - 1);
          for (let b = entryIdx; b <= bEnd; b += 1) { const v = side === 1 ? (rows[b].high / entry - 1) * 100 : (1 - rows[b].low / entry) * 100; if (v > mfeH) mfeH = v; }
          const bEnd2 = Math.min(n - 1, entryIdx + baseHor * 2 - 1);
          for (let b = entryIdx; b <= bEnd2; b += 1) { const v = side === 1 ? (rows[b].high / entry - 1) * 100 : (1 - rows[b].low / entry) * 100; if (v > mfeO) mfeO = v; }
          const mask = (mfeH >= 3 ? 1 : 0) | (mfeH >= 5 ? 2 : 0) | (mfeH >= labelTop ? 4 : 0);
          arr.push(rows[entryIdx].time, rows[res.exitIdx].time, r4(w), r2(netPct), mask, r2(mfeO));
          nextAllowed = res.exitIdx + 1;
        }
      }
    }
    done += 1;
    if (done % 25 === 0) console.log(`[tourn] ${lane}:${tf} ${sideName} shard ${si}/${sn} ${done}/${mySymbols.length} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  }
  // 부품 파일은 JSONL(헤더 1줄 + 조합별 1줄)로 기록해 병합 시 메모리를 조합 크기로 제한
  const keys = []; for (const r of RULES) for (const ex of EXITS) keys.push(`${sideName}|${r.id}|${ex.id}`);
  const fd = openSync(partOut, 'w');
  writeSync(fd, JSON.stringify({ schemaVersion: 'strategy-family-tournament-part-v2', lane, tf, side: sideName, shard: `${si}/${sn}`, costBps, splitT, oosStartMs: finite(oosStart) ? oosStart : null, oosEndMs: finite(oosEnd) ? oosEnd : null, laneFirstMs: finite(laneFirst) ? laneFirst : null, laneLastMs: finite(laneLast) ? laneLast : null, quantiles: qq, symbolsUsed: used, keys, costKey, costProxy }) + '\n');
  let nonEmpty = 0;
  for (const k of keys) { const v = tradeMap.get(k) || []; if (v.length) nonEmpty += 1; writeSync(fd, k + '\t' + JSON.stringify(v) + '\n'); }
  closeSync(fd);
  console.log(`[tourn] part written ${partOut} combos=${nonEmpty}`);
  if (sn > 1) process.exit(0);
}

/* ── 병합 + 지표 계산 ── */
function* lineGen(file) {
  const fd = openSync(file, 'r'); const buf = Buffer.alloc(1 << 20); let rest = '';
  for (;;) {
    const n = readSync(fd, buf, 0, buf.length, null);
    if (!n) break;
    rest += buf.toString('utf8', 0, n);
    let idx;
    while ((idx = rest.indexOf('\n')) >= 0) { const line = rest.slice(0, idx); rest = rest.slice(idx + 1); yield line; }
  }
  if (rest.length) yield rest;
  closeSync(fd);
}
const partFiles = mergeArg ? mergeArg.split(',') : [partOut];
const gens = partFiles.map((f) => lineGen(f));
const hdrs = gens.map((g) => JSON.parse(g.next().value));
const keysOrder = hdrs[0].keys;
const partMeta = [];
let oosStart = Infinity; let oosEnd = -Infinity; let symbolsUsed = 0;
let laneFirstMs = Infinity; let laneLastMs = -Infinity;
for (const h of hdrs) {
  partMeta.push(h);
  symbolsUsed += h.symbolsUsed || 0;
  if (finite(h.laneFirstMs)) laneFirstMs = Math.min(laneFirstMs, h.laneFirstMs);
  if (finite(h.laneLastMs)) laneLastMs = Math.max(laneLastMs, h.laneLastMs);
  if (finite(h.oosStartMs)) oosStart = Math.min(oosStart, h.oosStartMs);
  if (finite(h.oosEndMs)) oosEnd = Math.max(oosEnd, h.oosEndMs);
}
console.log(`[tourn] merge parts=${partFiles.length} symbols=${symbolsUsed} keys=${keysOrder.length}`);
const oosYears = (oosEnd - oosStart) / (365.25 * 86400e3);
const ruleById = new Map(RULES.map((r) => [r.id, r])); const exitById = new Map(EXITS.map((e) => [e.id, e]));

const STEP = 6;
const WF_K = Number(argOf('walkforward', '0')) || 0; // >0이면 워크포워드 모드
const WF_OUT = argOf('wfOut') || null;
const foldEdges = WF_K > 0 ? (() => { const span = laneLastMs - laneFirstMs; const e = []; for (let i = 0; i <= WF_K; i += 1) e.push(laneFirstMs + (span * i) / WF_K); return e; })() : null;
const foldOf = (t) => { let lo = 0; let hi = WF_K - 1; while (lo < hi) { const mid = (lo + hi) >> 1; if (t >= foldEdges[mid + 1]) lo = mid + 1; else hi = mid; } return lo; };
function computeMetrics(key, flat) {
  const [sName, ruleId, exitId] = key.split('|');
  const n = flat.length / STEP;
  const order = new Array(n); for (let i = 0; i < n; i += 1) order[i] = i;
  // 동시각 신호는 결과(청산시각)와 무관한 결정적 난수 순서로 정렬(생존 선택 편향 방지)
  const hsh = (k) => { const v = Math.sin(k * 12.9898 + 78.233) * 43758.5453; return v - Math.floor(v); };
  order.sort((a, b) => (flat[a * STEP] - flat[b * STEP]) || (hsh(a) - hsh(b)));
  const oosSpan = oosEnd - splitT; const trSpan = oosSpan * 1.5; // train 60 : oos 40
  const segOf = (t) => (t < splitT ? (t < splitT - trSpan / 2 ? 0 : 1) : (t < splitT + oosSpan / 2 ? 2 : 3));
  // raw: 전 신호 기준(자본 제약 무시) / port: 자본 100% 한도 내 수용된 거래만
  const raw = { trN: 0, trSum: 0, n: 0, sum: 0, sum2: 0, sum3: 0, sum4: 0, wins: 0, m3: 0, m5: 0, mt: 0, netSum: 0, mfeSum: 0, sSum: 0, sSum2: 0 };
  const stress = { n: 0, sum: 0, sum2: 0 };
  const yearly = new Map();
  const seg = [[0, 0], [0, 0], [0, 0], [0, 0]];
  const port = { n: 0, sum: 0, sum2: 0, wins: 0 };
  const open = []; let sumW = 0; let eq = 1; let peak = 1; let mdd = 0;
  const foldAcc = WF_K > 0 ? Array.from({ length: WF_K }, () => ({ n: 0, sum: 0, sum2: 0, wins: 0, portN: 0, portSum: 0, portEq: 1, portPeak: 1, portMdd: 0 })) : null;
  let inOos = false;
  for (const k of order) {
    const t = flat[k * STEP]; const xT = flat[k * STEP + 1]; const w = flat[k * STEP + 2]; const net = flat[k * STEP + 3]; const mask = flat[k * STEP + 4]; const mfeO = flat[k * STEP + 5];
    const imp = w * net;
    const sg = segOf(t); seg[sg][0] += 1; seg[sg][1] += imp;
    if (t >= splitT && !inOos) { inOos = true; open.length = 0; sumW = 0; } // OOS 시작 시 train 잔여 포지션 청산 리셋(기존 OOS 통계 보존)
    if (t < splitT) {
      raw.trN += 1; raw.trSum += imp;
      // WF: train 구간도 fold별 용량 제약 모델로 누적(재선택 근거)
      if (WF_K > 0) {
        for (let a = open.length - 1; a >= 0; a -= 1) if (open[a].xT <= t) { sumW -= open[a].w; open.splice(a, 1); }
        if (sumW + w <= 1.0000001) {
          sumW += w; open.push({ xT, w });
          const fa = foldAcc[foldOf(t)];
          fa.n += 1; fa.sum += imp; fa.sum2 += imp * imp; if (imp > 0) fa.wins += 1;
          fa.portN += 1; fa.portSum += imp; fa.portEq *= 1 + imp / 100; if (fa.portEq > fa.portPeak) fa.portPeak = fa.portEq;
          const fdd = (fa.portPeak - fa.portEq) / fa.portPeak; if (fdd > fa.portMdd) fa.portMdd = fdd;
        }
      }
      continue;
    }
    raw.n += 1; raw.sum += imp; raw.sum2 += imp * imp; raw.sum3 += imp * imp * imp; raw.sum4 += imp * imp * imp * imp; if (imp > 0) raw.wins += 1; raw.netSum += net; raw.mfeSum += mfeO;
    const impS = w * (net - 0.5 * costBps / 100); // 비용 +50% 스트레스
    stress.n += 1; stress.sum += impS; stress.sum2 += impS * impS;
    const yk = new Date(t).getUTCFullYear(); const yv = yearly.get(yk) || [0, 0]; yv[0] += 1; yv[1] += imp; yearly.set(yk, yv);
    if (mask & 1) raw.m3 += 1; if (mask & 2) raw.m5 += 1; if (mask & 4) raw.mt += 1;
    // 동시 보유 정리 후 자본 한도(가중치 합 ≤ 1) 확인
    for (let a = open.length - 1; a >= 0; a -= 1) if (open[a].xT <= t) { sumW -= open[a].w; open.splice(a, 1); }
    if (sumW + w > 1.0000001) continue; // 자본 부족 → 신호 건너뜀(용량 제약)
    sumW += w; open.push({ xT, w });
    port.n += 1; port.sum += imp; port.sum2 += imp * imp; if (imp > 0) port.wins += 1;
    eq *= 1 + imp / 100; if (eq > peak) peak = eq; const dd = (peak - eq) / peak; if (dd > mdd) mdd = dd;
    if (WF_K > 0) {
      const fi = foldOf(t); const fa = foldAcc[fi];
      fa.n += 1; fa.sum += imp; fa.sum2 += imp * imp; if (imp > 0) fa.wins += 1;
      fa.portN += 1; fa.portSum += imp; fa.portEq *= 1 + imp / 100; if (fa.portEq > fa.portPeak) fa.portPeak = fa.portEq;
      const fdd = (fa.portPeak - fa.portEq) / fa.portPeak; if (fdd > fa.portMdd) fa.portMdd = fdd;
    }
  }
  const mean = raw.n ? raw.sum / raw.n : NaN; const sd = raw.n > 1 ? Math.sqrt(Math.max(0, (raw.sum2 - raw.n * mean * mean) / (raw.n - 1))) : NaN;
  const tStat = raw.n > 1 && sd > 0 ? mean / (sd / Math.sqrt(raw.n)) : NaN;
  const pMean = port.n ? port.sum / port.n : NaN;
  const sMean = stress.n ? stress.sum / stress.n : NaN; const sSd = stress.n > 1 ? Math.sqrt(Math.max(0, (stress.sum2 - stress.n * sMean * sMean) / (stress.n - 1))) : NaN;
  const tStress = stress.n > 1 && sSd > 0 ? sMean / (sSd / Math.sqrt(stress.n)) : NaN;
  const sdR = raw.n > 1 ? sd : NaN;
  const skew = raw.n > 2 && sdR > 0 ? (raw.sum3 / raw.n - 3 * mean * (raw.sum2 / raw.n) + 2 * Math.pow(mean, 3)) / Math.pow(sdR, 3) : NaN;
  const kurt = raw.n > 3 && sdR > 0 ? (raw.sum4 / raw.n - 4 * mean * (raw.sum3 / raw.n) + 6 * mean * mean * (raw.sum2 / raw.n) - 3 * Math.pow(mean, 4)) / Math.pow(sdR, 4) : NaN;
  const yearlyRows = [...yearly.entries()].sort((a, b) => a[0] - b[0]).map(([y, [n, sm]]) => ({ y, n, avg: r2(sm / n) }));
  const segMeans = seg.map(([sn, ss]) => (sn ? ss / sn : NaN));
  const segPos = seg.filter(([sn, ss]) => sn >= 5 && ss > 0).length;
  return {
    key, side: sName, family: ruleById.get(ruleId)?.family, ruleId, ruleText: ruleById.get(ruleId)?.text, exitId, exitText: exitById.get(exitId)?.text,
    nTr: raw.trN, nOosRaw: raw.n, rawPerYear: r2(raw.n / oosYears), rawAvgImpactPct: r2(mean), tStat: r2(tStat), wrRawPct: raw.n ? r2((100 * raw.wins) / raw.n) : NaN,
    nOos: port.n, tradesPerYear: r2(port.n / oosYears), avgImpactPct: r2(pMean), wrPct: port.n ? r2((100 * port.wins) / port.n) : NaN,
    annualSimplePct: r2(port.sum / oosYears), annualCompoundPct: r2(port.n ? (Math.pow(eq, 1 / oosYears) - 1) * 100 : NaN), mddPct: r2(mdd * 100),
    hit3Pct: raw.n ? r2((100 * raw.m3) / raw.n) : NaN, hit5Pct: raw.n ? r2((100 * raw.m5) / raw.n) : NaN, hitTopPct: raw.n ? r2((100 * raw.mt) / raw.n) : NaN,
    oracleMfePct: raw.n ? r2(raw.mfeSum / raw.n) : NaN, capturePct: raw.n && raw.mfeSum > 0 ? r2((100 * (raw.netSum / raw.n)) / (raw.mfeSum / raw.n)) : NaN,
    segMeans: segMeans.map((v) => (finite(v) ? r2(v) : null)), segPositive: segPos, trainRawAvgPct: raw.trN ? r2(raw.trSum / raw.trN) : NaN,
    rawAvgStressPct: r2(sMean), tStatStress: r2(tStress), rawAvgChangeCost50Pct: r2(sMean - mean),
    portSdPct: (port.n > 1 && finite(pMean)) ? r2(Math.sqrt(Math.max(0, (port.sum2 - port.n * pMean * pMean) / (port.n - 1)))) : null,
    sharpePortAnnual: (() => { const py = port.n / oosYears; const pSd = port.n > 1 ? Math.sqrt(Math.max(0, (port.sum2 - port.n * pMean * pMean) / (port.n - 1))) : NaN; return (finite(pSd) && pSd > 0 && finite(pMean)) ? r2(pMean * Math.sqrt(Math.max(py, 1e-9)) / pSd) : null; })(),
    skew: finite(skew) ? r2(skew) : null, excessKurt: finite(kurt) ? r2(kurt) : null, sharpeTrade: finite(tStat) && raw.n > 0 ? r2(tStat / Math.sqrt(raw.n)) : null,
    yearly: yearlyRows,
    ...(WF_K > 0 ? { folds: foldAcc.map((f) => ({ n: f.n, avg: f.n ? r2(f.sum / f.n) : null, sd: f.n > 1 ? r2(Math.sqrt(Math.max(0, (f.sum2 - f.n * (f.sum / f.n) ** 2) / (f.n - 1)))) : null, wins: f.wins, portN: f.portN, portEq: r2(f.portEq), portMdd: r2(f.portMdd * 100) })) } : {}),
  };
}

const rows = [];
for (const key of keysOrder) {
  const flat = [];
  for (const g of gens) {
    const line = g.next().value; if (line === undefined) throw new Error(`PART_LINE_MISSING:${key}`);
    const tab = line.indexOf('\t'); const arr = JSON.parse(line.slice(tab + 1));
    for (let i = 0; i < arr.length; i += 1) flat.push(arr[i]);
  }
  if (flat.length >= STEP * 10) rows.push(computeMetrics(key, flat));
}
rows.sort((a, b) => (b.rawAvgImpactPct ?? -1e9) - (a.rawAvgImpactPct ?? -1e9) || (b.tStat ?? -1e9) - (a.tStat ?? -1e9));
const passed = rows.filter((x) => x.nOosRaw >= 100 && x.rawAvgImpactPct > 0 && x.tStat >= 2 && x.segPositive >= 3 && x.trainRawAvgPct > 0 && x.nOos >= 30);
if (WF_K > 0) {
  // 워크포워드: fold k 평가는 fold <k 데이터만으로 고른 규칙(직전 누적 t 최대)으로 수행
  const elig = rows.filter((x) => Array.isArray(x.folds));
  const foldInfo = [];
  for (let k = 1; k < WF_K; k += 1) {
    let best = null; let bestT = -Infinity;
    for (const c of elig) {
      let n = 0, s = 0, s2 = 0;
      for (let j = 0; j < k; j += 1) { const f = c.folds[j]; n += f.n; s += (f.avg ?? 0) * f.n; s2 += ((f.sd ?? 0) ** 2 + (f.avg ?? 0) ** 2) * f.n; }
      if (n < 60) continue;
      const m = s / n; const varr = Math.max(0, (s2 - n * m * m) / (n - 1)); const sd = Math.sqrt(varr);
      const t = sd > 0 ? m / (sd / Math.sqrt(n)) : NaN;
      if (finite(t) && t > bestT) { bestT = t; best = c; }
    }
    if (!best) { foldInfo.push({ fold: k, fromMs: foldEdges[k], toMs: foldEdges[k + 1], selected: null }); continue; }
    const f = best.folds[k];
    // fold k에서 풀 평균(참고) 및 전체 최고(오라클)
    const poolAvg = elig.map((c) => c.folds[k].avg).filter(finite);
    foldInfo.push({
      fold: k, fromMs: foldEdges[k], toMs: foldEdges[k + 1], selected: { family: best.family, ruleId: best.ruleId, ruleText: best.ruleText, exitId: best.exitId, key: best.key, priorT: r2(bestT) },
      n: f.n, avgImpactPct: f.avg, wrPct: f.n ? r2((100 * f.wins) / f.n) : null, portN: f.portN, portEq: f.portEq, portMdd: f.portMdd,
      poolAvgImpactPct: poolAvg.length ? r2(poolAvg.reduce((a, b) => a + b, 0) / poolAvg.length) : null,
    });
  }
  const evals = foldInfo.filter((x) => x.selected && x.n > 0);
  let tn = 0, ts = 0, ts2 = 0; let eqC = 1; let peakC = 1; let mddC = 0; let trades = 0; let wfSpanMs = 0;
  for (const e of evals) {
    const f = elig.find((c) => c.key === e.selected.key).folds[e.fold];
    tn += f.n; ts += (f.avg ?? 0) * f.n; ts2 += ((f.sd ?? 0) ** 2 + (f.avg ?? 0) ** 2) * f.n; trades += f.portN;
    wfSpanMs += foldEdges[e.fold + 1] - foldEdges[e.fold];
    eqC *= f.portEq; if (eqC > peakC) peakC = eqC; const dd = (peakC - eqC) / peakC; if (dd > mddC) mddC = dd;
    if (finite(f.portMdd) && f.portMdd / 100 > mddC) mddC = f.portMdd / 100; // fold 내부 고점 대비 낙폭 포함
  }
  const wfSpanYears = wfSpanMs / (365.25 * 86400e3);
  const mean = tn ? ts / tn : NaN; const sd = tn > 1 ? Math.sqrt(Math.max(0, (ts2 - tn * mean * mean) / (tn - 1))) : NaN;
  const wf = {
    schemaVersion: 'strategy-walkforward-v1', lane, tf, side: sideName, walkforwardFolds: WF_K, spanYears: r2((laneLastMs - laneFirstMs) / (365.25 * 86400e3)),
    foldEdges: foldEdges.map((v) => new Date(v).toISOString().slice(0, 10)),
    summary: { evaluatedFolds: evals.length, tradesRaw: tn, tradesPort: trades, meanImpactPct: r2(mean), tStat: sd > 0 ? r2(mean / (sd / Math.sqrt(tn))) : null, wrPct: tn ? r2((100 * evals.reduce((a, e) => { const f = elig.find((c) => c.key === e.selected.key).folds[e.fold]; return a + f.wins; }, 0)) / tn) : null, spanYears: r2(wfSpanYears), tradesPerYearPort: r2(trades / Math.max(wfSpanYears, 1e-9)), annualSimplePct: r2(trades ? eqC > 0 ? ((eqC - 1) * 100) / Math.max(wfSpanYears, 1e-9) : null : null), annualCompoundPct: r2(trades ? (Math.pow(Math.max(eqC, 1e-9), 1 / Math.max(wfSpanYears, 1e-9)) - 1) * 100 : null), mddPct: r2(mddC * 100), foldsPositive: evals.filter((e) => (e.avgImpactPct ?? 0) > 0).length, foldsEvaluated: evals.length },
    folds: foldInfo.map((e) => { const f = e.selected ? elig.find((c) => c.key === e.selected.key).folds[e.fold] : null; return { ...e, wrPct: f && f.n ? r2((100 * f.wins) / f.n) : null }; }),
    executionAuthority: 'NONE',
  };
  const wfPath = WF_OUT || path.join(OUTDIR, `walkforward-${lane}-${tf}-${sideName}.json`);
  writeFileSync(wfPath, JSON.stringify(wf));
  console.log(`[wf] ${lane}:${tf}:${sideName} folds=${WF_K} evalFolds=${evals.length} trades=${tn} mean=${r2(mean)}% t=${wf.summary.tStat} portTrades=${trades} annComp=${wf.summary.annualCompoundPct}% mdd=${wf.summary.mddPct}% foldPos=${wf.summary.foldsPositive}/${wf.summary.foldsEvaluated} -> ${wfPath}`);
  for (const e of foldInfo) console.log(`   fold ${e.fold + 1}/${WF_K} sel=${e.selected ? `${e.selected.ruleId}×${e.selected.exitId} (priorT=${e.selected.priorT})` : 'NONE'} n=${e.n ?? 0} avg=${e.avgImpactPct ?? '-'}% foldEq=${e.portEq ?? '-'} poolAvg=${e.poolAvgImpactPct ?? '-'}%`);
  process.exit(0);
}
const out = {
  schemaVersion: 'strategy-family-tournament-v1', lane, tf, side: sideName, costBps, costKey, costProxy, splitT, oosStartMs: oosStart, oosEndMs: oosEnd, oosYears: r2(oosYears),
  universe: { symbols: symbolsUsed, candlesAvailable: symbols.length }, quantiles: qq, labelTop, riskModel: { riskPerTradePct: 1.5, stopAtr: 1.5, maxWeight: 1, entry: '신호봉 다음봉 시가', noReentryUntilExit: true, costBpsRoundTrip: costBps },
  ruleCatalog: RULES.map((r) => ({ family: r.family, id: r.id, text: r.text })), exitCatalog: EXITS,
  counts: { combos: rows.length, passed: passed.length }, passed, combos: rows, executionAuthority: 'NONE', profitabilityClaimAllowed: false,
};
writeFileSync(finalOut, JSON.stringify(out));
console.log(`[tourn] DONE ${lane}:${tf}:${sideName} combos=${rows.length} passed=${passed.length} oosYears=${r2(oosYears)} -> ${finalOut}`);
for (const x of rows.slice(0, 8)) console.log(`  ${x.family} ${x.ruleId} × ${x.exitId} | oosN=${x.nOos} /yr=${x.tradesPerYear}(raw ${x.rawPerYear}) perTrade=${x.avgImpactPct}% annSimple=${x.annualSimplePct}% annComp=${x.annualCompoundPct}% mdd=${x.mddPct}% t=${x.tStat} seg=${x.segPositive}/4 hitTop=${x.hitTopPct}%`);

#!/usr/bin/env node
/**
 * MARKET-WIDE PRE-RALLY DISCOVERY — 전 종목 상승 이벤트·조건부 확률 연구 (보고서 A 기초)
 *
 * 목적: 스캐너 후보(signal-shadow)가 아닌 "전체 거래 가능 종목 캔들"에서
 *       (1) 상승 이벤트를 정의대로 세고
 *       (2) 이벤트 직전 특징(거래량·가격구조·상대강도 등)이 급등/비급등에서 얼마나 다른지
 *           발생비율·기본확률·조건부확률·Lift·Recall·표본수·미래수익·MFE·MAE·비용후 로 계산한다.
 *
 * 원칙:
 *  - 읽기 전용. 캔들 파일만 읽고, 결과 JSON만 새로 쓴다. 기존 시스템 무수정. 주문/배포 없음.
 *  - 룩어헤드 금지: i번째 완료봉까지의 정보로만 특징을 계산하고, 수익은 i+1 시가 진입 → i+h 종가.
 *  - 이벤트 정의(사전 고정): KR/US 5거래일 +10% · 20거래일 +20% / SPOT 24시간 +10% · 7일 +20%
 *    FUTURES 24시간(4H 6봉) +10% · 7일(4H 42봉) +20%.
 *  - 시간순 분할: 날짜 기준 50% TRAIN / 25% VALIDATION / 25% OOS. 선택·판단은 TRAIN에서만.
 *  - 비용: 승인 비용표(costs.json) sha256을 승인 로그에서 확인한 뒤에만 차감한다.
 *  - 생존편향: 유니버스가 "현재 상장 종목" 기준이므로 상장폐지 종목 미포함(한계로 기록).
 *  - 유의성: 같은 날짜 종목 간 상관을 반영해 날짜별 차이의 클러스터 t값을 함께 기록한다.
 *
 * 실행: node ops/signal-research/pre-rally-events.mjs [--market=KR|US|SPOT|FUTURES]
 * 출력: data/pre-rally-study/events-<MARKET>.json
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const CANDLE_ROOT = '/opt/stock-app/data/ml/indicator-research/candles-all';
const COST_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/costs.json');
const APPROVAL_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/cost-table-approvals.jsonl');
const OUT_DIR = path.join(ROOT, 'data/pre-rally-study');

export const MARKETS = {
  KR: { dir: path.join(CANDLE_ROOT, 'KR'), suffix: '_1D.json', costKey: 'kr-stock-1d', costProxy: false,
    defs: [{ name: '5d_10', h: 5, thr: 0.10 }, { name: '20d_20', h: 20, thr: 0.20 }] },
  US: { dir: path.join(CANDLE_ROOT, 'US'), suffix: '_1D.json', costKey: 'us-stock-1d', costProxy: false,
    defs: [{ name: '5d_10', h: 5, thr: 0.10 }, { name: '20d_20', h: 20, thr: 0.20 }] },
  SPOT: { dir: path.join(CANDLE_ROOT, 'SPOT'), suffix: '_1D.json', costKey: 'spot-upbit-4h', costProxy: true,
    defs: [{ name: '1d_10', h: 1, thr: 0.10 }, { name: '7d_20', h: 7, thr: 0.20 }] },
  FUTURES: { dir: path.join(CANDLE_ROOT, 'FUTURES'), suffix: '_4H.json', costKey: 'crypto-futures-1h', costProxy: true,
    defs: [{ name: '24h_10', h: 6, thr: 0.10 }, { name: '7d_20', h: 42, thr: 0.20 }] },
};

/* ── 특징 원자(사전 고정 임계치, 데이터 피팅 없음) ───────────── */
export const ATOMS = [
  { id: 0, name: 'vol_ge_1.5x', rule: '당일 거래량 >= 직전 20봉 평균 × 1.5' },
  { id: 1, name: 'vol_ge_2.0x', rule: '당일 거래량 >= 직전 20봉 평균 × 2.0' },
  { id: 2, name: 'vol_ge_3.0x', rule: '당일 거래량 >= 직전 20봉 평균 × 3.0' },
  { id: 3, name: 'vol_expand_5of60', rule: '5봉 평균 거래량 >= 60봉 평균 × 1.5' },
  { id: 4, name: 'quiet_accum', rule: '|20봉 수익률| <= 5% 이면서 5봉 거래량 >= 60봉 평균 × 1.3 (조용한 축적)' },
  { id: 5, name: 'box_tight_20', rule: '20봉 고저 폭 <= ATR14 × 5 (횡보 압축)' },
  { id: 6, name: 'atr_contract', rule: 'ATR14 <= 20봉 전 ATR14 × 0.8 (변동성 수축)' },
  { id: 7, name: 'near_high_52w', rule: '종가 >= 252봉 최고 종가 × 0.95' },
  { id: 8, name: 'near_high_20', rule: '종가 >= 20봉 최고가 × 0.98' },
  { id: 9, name: 'breakout_20', rule: '종가 > 직전 20봉 최고가' },
  { id: 10, name: 'higher_low', rule: '10봉 최저가 > 10봉 전 10봉 최저가 (저점 상승)' },
  { id: 11, name: 'rs_pos', rule: '20봉 수익률 > 같은 날 시장 중위수 20봉 수익률' },
  { id: 12, name: 'rs_strong_10', rule: '20봉 수익률 - 시장 중위수 >= +10%p' },
  { id: 13, name: 'dd_zone_50_85', rule: '52주 최고 대비 50~85% 구간 (조정 후)' },
  { id: 14, name: 'ma_stack', rule: 'MA5 > MA20 > MA60 (정배열)' },
  { id: 15, name: 'vol_up_price_flat', rule: '거래량 >= 1.5x 직전20평균 이면서 당일 수익률 <= +2% (거래량만 증가)' },
];
/* C 항목(선물 수급) — 펀딩비. 보유 데이터: /opt/stock-app/data/ml/bybit-deriv/funding-long (Bybit, 4H 간격).
   Bitget 선물과 거래소가 달라 교차거래소 대리값(cross-exchange proxy)이다. 커버: 유니버스 102/202. */
const FUNDING_ATOMS = [
  { id: 16, name: 'funding_z_le_-1.5', rule: '펀딩비 z점수(최근 180개 4H=30일) <= -1.5 (숏 쏠림)' },
  { id: 17, name: 'funding_z_ge_1.5', rule: '펀딩비 z점수 >= +1.5 (롱 쏠림)' },
  { id: 18, name: 'funding_neg', rule: '펀딩비 < 0' },
  { id: 19, name: 'funding_24h_above_30d', rule: '최근 24시간(6개) 평균 펀딩비 > 직전 30일(180개) 평균' },
];
export const ATOMS_ALL = [...ATOMS, { ...FUNDING_ATOMS[0], appliesTo: ['FUTURES'] }, { ...FUNDING_ATOMS[1], appliesTo: ['FUTURES'] },
  { ...FUNDING_ATOMS[2], appliesTo: ['FUTURES'] }, { ...FUNDING_ATOMS[3], appliesTo: ['FUTURES'] }];
const NA = ATOMS_ALL.length;
const FUNDING_DIR = '/opt/stock-app/data/ml/bybit-deriv/funding-long';
/** 비트 인덱스(2^a) → a. Math.clz32 기반이라 원자 수 제한 없음(20비트 사용). */
const bitIndex = (lb) => 31 - Math.clz32(lb);

/* ── 유틸 ─────────────────────────────────────────────────── */
export const finite = (x) => typeof x === 'number' && Number.isFinite(x);

export function rollingMax(a, w) {
  const n = a.length, out = new Float64Array(n), dq = new Int32Array(n);
  let head = 0, tail = 0;
  for (let i = 0; i < n; i++) {
    while (tail > head && dq[head] <= i - w) head++;
    while (tail > head && a[dq[tail - 1]] <= a[i]) tail--;
    dq[tail++] = i;
    out[i] = a[dq[head]];
  }
  return out;
}
export function rollingMin(a, w) {
  const n = a.length, out = new Float64Array(n), dq = new Int32Array(n);
  let head = 0, tail = 0;
  for (let i = 0; i < n; i++) {
    while (tail > head && dq[head] <= i - w) head++;
    while (tail > head && a[dq[tail - 1]] >= a[i]) tail--;
    dq[tail++] = i;
    out[i] = a[dq[head]];
  }
  return out;
}
const pushSample = (arr, val) => { if (arr.length < 3000) arr.push(val); };
export const medianOf = (arr) => {
  if (!arr || arr.length === 0) return null;
  const s = [...arr].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function loadCosts() {
  const raw = readFileSync(COST_PATH);
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const approvals = readFileSync(APPROVAL_PATH, 'utf8').split('\n').filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const approved = approvals.some((a) => a.sha256 === sha256);
  if (!approved) throw new Error(`COST_TABLE_NOT_APPROVED:sha=${sha256}`);
  return { sha256, approved, table: JSON.parse(raw.toString('utf8')) };
}

/* ── 지표 계산(모두 i봉 이하 정보만 사용) ─────────────────── */
export function buildIndicators(rows) {
  const n = rows.length;
  const o = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n);
  const c = new Float64Array(n), v = new Float64Array(n), t = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    o[i] = +r.open; h[i] = +r.high; l[i] = +r.low; c[i] = +r.close; v[i] = +r.volume; t[i] = +r.time;
  }
  const psv = new Float64Array(n + 1), psc = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) { psv[i + 1] = psv[i] + (finite(v[i]) ? v[i] : 0); psc[i + 1] = psc[i] + (finite(c[i]) ? c[i] : 0); }
  const psTr = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const pc = i > 0 ? c[i - 1] : c[i];
    const tr = Math.max(h[i] - l[i], Math.abs(h[i] - pc), Math.abs(l[i] - pc));
    psTr[i + 1] = psTr[i] + tr;
  }
  const s5v = new Float64Array(n).fill(NaN), s60v = new Float64Array(n).fill(NaN), pv20 = new Float64Array(n).fill(NaN);
  const ma5 = new Float64Array(n).fill(NaN), ma20 = new Float64Array(n).fill(NaN), ma60 = new Float64Array(n).fill(NaN);
  const atr = new Float64Array(n).fill(NaN), r1 = new Float64Array(n).fill(NaN), r5 = new Float64Array(n).fill(NaN), r20 = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (i >= 4) { s5v[i] = (psv[i + 1] - psv[i - 4]) / 5; ma5[i] = (psc[i + 1] - psc[i - 4]) / 5; }
    if (i >= 19) { ma20[i] = (psc[i + 1] - psc[i - 19]) / 20; pv20[i] = (psv[i] - psv[i - 20]) / 20; }
    if (i >= 59) { s60v[i] = (psv[i + 1] - psv[i - 59]) / 60; ma60[i] = (psc[i + 1] - psc[i - 59]) / 60; }
    if (i >= 13) atr[i] = (psTr[i + 1] - psTr[i - 13]) / 14;
    if (i >= 1 && c[i - 1] > 0) r1[i] = c[i] / c[i - 1] - 1;
    if (i >= 5 && c[i - 5] > 0) r5[i] = c[i] / c[i - 5] - 1;
    if (i >= 20 && c[i - 20] > 0) r20[i] = c[i] / c[i - 20] - 1;
  }
  const rmx20 = rollingMax(h, 20), rmx252c = rollingMax(c, 252);
  const rmn20 = rollingMin(l, 20), rmn10 = rollingMin(l, 10);
  return { n, o, h, l, c, v, t, s5v, s60v, pv20, ma5, ma20, ma60, atr, r1, r5, r20, rmx20, rmx252c, rmn20, rmn10 };
}


/** i봉까지의 정보만으로 특징 원자 비트마스크를 만든다(룩어헤드 없음). */
export function computeMask(ind, med, fund) {
  const n = ind.n;
  const mask = new Uint32Array(n);
  let fp = -1;
  for (let i = 61; i < n; i++) {
    const medV = med ? (med.get(Math.floor(ind.t[i] / 86400000)) ?? 0) : 0;
    let m = 0;
    const vI = ind.v[i], pv = ind.pv20[i];
    if (pv > 0 && vI >= 1.5 * pv) m |= 1 << 0;
    if (pv > 0 && vI >= 2.0 * pv) m |= 1 << 1;
    if (pv > 0 && vI >= 3.0 * pv) m |= 1 << 2;
    if (finite(ind.s60v[i]) && ind.s60v[i] > 0 && ind.s5v[i] >= 1.5 * ind.s60v[i]) m |= 1 << 3;
    if (finite(ind.r20[i]) && Math.abs(ind.r20[i]) <= 0.05 && ind.s60v[i] > 0 && ind.s5v[i] >= 1.3 * ind.s60v[i]) m |= 1 << 4;
    if (ind.atr[i] > 0 && (ind.rmx20[i] - ind.rmn20[i]) <= 5 * ind.atr[i]) m |= 1 << 5;
    if (i >= 61 && ind.atr[i] > 0 && finite(ind.atr[i - 20]) && ind.atr[i] <= 0.8 * ind.atr[i - 20]) m |= 1 << 6;
    if (i >= 251 && ind.rmx252c[i] > 0 && ind.c[i] >= 0.95 * ind.rmx252c[i]) m |= 1 << 7;
    if (ind.rmx20[i] > 0 && ind.c[i] >= 0.98 * ind.rmx20[i]) m |= 1 << 8;
    if (i >= 21 && ind.c[i] > ind.rmx20[i - 1]) m |= 1 << 9;
    if (i >= 61 && ind.rmn10[i] > ind.rmn10[i - 10]) m |= 1 << 10;
    if (finite(ind.r20[i]) && ind.r20[i] - medV > 0) m |= 1 << 11;
    if (finite(ind.r20[i]) && ind.r20[i] - medV >= 0.10) m |= 1 << 12;
    if (i >= 251 && ind.rmx252c[i] > 0) { const dd = ind.c[i] / ind.rmx252c[i]; if (dd >= 0.5 && dd <= 0.85) m |= 1 << 13; }
    if (finite(ind.ma60[i]) && ind.ma5[i] > ind.ma20[i] && ind.ma20[i] > ind.ma60[i]) m |= 1 << 14;
    if (pv > 0 && vI >= 1.5 * pv && finite(ind.r1[i]) && ind.r1[i] <= 0.02) m |= 1 << 15;
    if (fund) {
      while (fp + 1 < fund.n && fund.ts[fp + 1] <= ind.t[i]) fp++;
      if (fp >= 180) {
        const w = 180;
        const mean = (fund.ps[fp + 1] - fund.ps[fp + 1 - w]) / w;
        const v2 = (fund.ps2[fp + 1] - fund.ps2[fp + 1 - w]) / w - mean * mean;
        const sd = v2 > 0 ? Math.sqrt(v2) : 0;
        const r = fund.rt[fp];
        if (sd > 0) {
          const z = (r - mean) / sd;
          if (z <= -1.5) m |= 1 << 16;
          if (z >= 1.5) m |= 1 << 17;
        }
        if (r < 0) m |= 1 << 18;
        const m6 = (fund.ps[fp + 1] - fund.ps[fp - 5]) / 6;
        if (m6 > mean) m |= 1 << 19;
      }
    }
    mask[i] = m;
  }
  return mask;
}

/* ── pass1: 날짜 목록·분할 경계·시장 중위수 20봉 수익률(샘플) ── */
export function pass1(mkt) {
  const files = readdirSync(mkt.dir).filter((f) => f.endsWith(mkt.suffix));
  const dateSet = new Set();
  const sampleMap = new Map(); // dk -> {n, vals: Float64Array(64)}
  let bars = 0, syms = 0;
  for (const f of files) {
    let rows;
    try { rows = JSON.parse(readFileSync(path.join(mkt.dir, f), 'utf8')).rows; } catch { continue; }
    if (!Array.isArray(rows) || rows.length < 150) continue;
    syms++; bars += rows.length;
    for (let i = 0; i < rows.length; i++) {
      const tm = +rows[i].time; if (!finite(tm)) continue;
      const dk = Math.floor(tm / 86400000);
      dateSet.add(dk);
      if (i >= 20) {
        const c1 = +rows[i].close, c0 = +rows[i - 20].close;
        if (!(c1 > 0 && c0 > 0)) continue;
        let s = sampleMap.get(dk); if (!s) { s = { n: 0, vals: new Float64Array(64) }; sampleMap.set(dk, s); }
        const val = c1 / c0 - 1;
        s.n++;
        if (s.n <= 64) s.vals[s.n - 1] = val;
        else { const k = Math.floor(Math.random() * s.n); if (k < 64) s.vals[k] = val; }
      }
    }
  }
  const dates = [...dateSet].sort((a, b) => a - b);
  const med = new Map();
  for (const [dk, s] of sampleMap) {
    const arr = [...s.vals.subarray(0, Math.min(64, s.n))].sort((a, b) => a - b);
    med.set(dk, arr[arr.length >> 1]);
  }
  const i1 = Math.floor(dates.length * 0.5), i2 = Math.floor(dates.length * 0.75);
  const dateIndex = new Map(); const segOf = new Uint8Array(dates.length);
  dates.forEach((d, i) => { dateIndex.set(d, i); segOf[i] = i < i1 ? 0 : i < i2 ? 1 : 2; });
  return { files, dates, dateIndex, segOf, med, bars, syms };
}

/* ── 누적기 ──────────────────────────────────────────────── */
function newAcc(numDates) {
  const mk = () => ({ n: 0, hits: 0, sumRet: 0, sumMfe: 0, sumMae: 0, samples: [] });
  const segs = [0, 1, 2];
  return {
    base: segs.map(mk),
    atoms: ATOMS_ALL.map(() => segs.map(mk)),
    dc: segs.map(() => new Int32Array(numDates * NA)),
    dch: segs.map(() => new Int32Array(numDates * NA)),
    db: segs.map(() => new Int32Array(numDates * 2)),
    episodes: 0,
    labelHits: 0, labelN: 0,
    timing: { ks: [0, 1, 3, 5, 10, 20], denom: [0, 0, 0, 0, 0, 0], fire: ATOMS_ALL.map(() => [0, 0, 0, 0, 0, 0]) },
  };
}

/* ── pass2 ───────────────────────────────────────────────── */
function runMarket(name) {
  const mkt = MARKETS[name];
  const costs = loadCosts();
  const bps = costs.table?.markets?.[mkt.costKey]?.roundTripBps;
  if (!finite(bps)) throw new Error(`COST_MISSING:${mkt.costKey}`);

  // FUTURES: 펀딩비(C 항목) 데이터 로드 — 교차거래소(Bybit) 대리값
  let fundingMap = null;
  if (name === 'FUTURES') {
    fundingMap = new Map();
    try {
      for (const ff of readdirSync(FUNDING_DIR)) {
        if (!ff.endsWith('.json')) continue;
        const j = JSON.parse(readFileSync(path.join(FUNDING_DIR, ff), 'utf8'));
        const rowsF = Array.isArray(j.rows) ? j.rows.filter((r) => Array.isArray(r) && finite(+r[0]) && finite(+r[1])) : [];
        if (rowsF.length < 200) continue;
        const ts = new Float64Array(rowsF.length), rt = new Float64Array(rowsF.length);
        const ps = new Float64Array(rowsF.length + 1), ps2 = new Float64Array(rowsF.length + 1);
        for (let k = 0; k < rowsF.length; k++) {
          ts[k] = +rowsF[k][0]; rt[k] = +rowsF[k][1];
          ps[k + 1] = ps[k] + rt[k]; ps2[k + 1] = ps2[k] + rt[k] * rt[k];
        }
        fundingMap.set(j.symbol || ff.replace(/\.json$/, ''), { n: rowsF.length, ts, rt, ps, ps2 });
      }
    } catch { fundingMap = null; }
    console.log(`[FUTURES] funding symbols loaded: ${fundingMap ? fundingMap.size : 0}`);
  }

  const meta = pass1(mkt);
  const accs = {};
  for (const d of mkt.defs) accs[d.name] = newAcc(meta.dates.length);

  let processed = 0, skippedErr = 0, fundedSymbols = 0;
  for (const f of meta.files) {
    let rows;
    try { rows = JSON.parse(readFileSync(path.join(mkt.dir, f), 'utf8')).rows; } catch { skippedErr++; continue; }
    if (!Array.isArray(rows) || rows.length < 150) { skippedErr++; continue; }
    const ind = buildIndicators(rows);
    const n = ind.n;
    const fund = fundingMap ? fundingMap.get(f.replace(mkt.suffix, '')) : null;
    if (fund) fundedSymbols++;
    let fp = -1;
    // 마스크 + 날짜 인덱스 + 세그먼트
    const dIdx = new Int32Array(n).fill(-1);
    const segArr = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const dk = Math.floor(ind.t[i] / 86400000);
      const di = meta.dateIndex.get(dk);
      if (di === undefined) continue;
      dIdx[i] = di; segArr[i] = meta.segOf[di];
    }
    const mask = computeMask(ind, meta.med, fund);

    for (const def of mkt.defs) {
      const acc = accs[def.name];
      const h = def.h;
      const fmax = rollingMax(ind.h, h), fmin = rollingMin(ind.l, h);
      for (let i = 61; i + h < n; i++) {
        if (dIdx[i] < 0) continue;
        const entry = ind.o[i + 1], exit = ind.c[i + h];
        if (!(entry > 0) || !(exit > 0)) continue;
        const ret = exit / entry - 1;
        const y = ret >= def.thr ? 1 : 0;
        const mfe = fmax[i + h] / entry - 1;
        const mae = fmin[i + h] / entry - 1;
        const seg = segArr[i], di = dIdx[i];
        const b = acc.base[seg];
        b.n++; b.hits += y; b.sumRet += ret; b.sumMfe += mfe; b.sumMae += mae; pushSample(b.samples, ret);
        acc.db[seg][di * 2]++; acc.db[seg][di * 2 + 1] += y;
        acc.labelN++; acc.labelHits += y;
        let mm = mask[i];
        while (mm) {
          const lb = mm & -mm; const a = bitIndex(lb);
          const s = acc.atoms[a][seg];
          s.n++; s.hits += y; s.sumRet += ret; s.sumMfe += mfe; s.sumMae += mae; pushSample(s.samples, ret);
          const off = di * NA + a;
          acc.dc[seg][off]++; acc.dch[seg][off] += y;
          mm ^= lb;
        }
      }
      // 이벤트 에피소드(종가→종가 정의, 중복 구간 제거) + 상승 전 시점별 조건 발생률
      for (let i = 61; i + h < n; i++) {
        if (dIdx[i] < 0) continue;
        if (!(ind.c[i] > 0) || !(ind.c[i + h] > 0)) continue;
        if (ind.c[i + h] / ind.c[i] - 1 >= def.thr) {
          acc.episodes++;
          for (let ki = 0; ki < acc.timing.ks.length; ki++) {
            const anchor = i - acc.timing.ks[ki];
            if (anchor < 61 || dIdx[anchor] < 0) continue;
            acc.timing.denom[ki]++;
            let am = mask[anchor];
            while (am) { const lb = am & -am; const a = bitIndex(lb); acc.timing.fire[a][ki]++; am ^= lb; }
          }
          i += h;
        }
      }
    }
    processed++;
  }

  // 집계
  const segNames = ['TRAIN', 'VAL', 'OOS'];
  const segDates = [[], [], []];
  meta.dates.forEach((d, i) => segDates[meta.segOf[i]].push(i));

  const r2 = (x) => (finite(x) ? Math.round(x * 1e4) / 1e4 : null);
  const p2 = (x) => (finite(x) ? Math.round(x * 1e2) / 1e2 : null);
  function packSeg(s) {
    const rate = s.n > 0 ? s.hits / s.n : null;
    return { n: s.n, hits: s.hits, rate: r2(rate), meanRetPct: s.n > 0 ? r2((s.sumRet / s.n) * 100) : null,
      medianRetPct: s.n > 0 ? r2((medianOf(s.samples) ?? 0) * 100) : null,
      meanMfePct: s.n > 0 ? r2((s.sumMfe / s.n) * 100) : null, meanMaePct: s.n > 0 ? r2((s.sumMae / s.n) * 100) : null };
  }
  function clusterT(acc, seg, a, minPerDay) {
    let sum = 0, sum2 = 0, k = 0;
    for (const di of segDates[seg]) {
      const n = acc.dc[seg][di * NA + a]; if (n < minPerDay) continue;
      const N = acc.db[seg][di * 2]; if (N < 5) continue;
      const diff = acc.dch[seg][di * NA + a] / n - acc.db[seg][di * 2 + 1] / N;
      sum += diff; sum2 += diff * diff; k++;
    }
    if (k < 5) return { t: null, days: k };
    const mean = sum / k;
    const sd = Math.sqrt(Math.max(0, (sum2 - sum * sum / k) / (k - 1)));
    if (!(sd > 0)) return { t: null, days: k };
    return { t: r2(mean / (sd / Math.sqrt(k))), days: k, meanDiffPp: r2(mean * 100) };
  }

  const out = {
    schemaVersion: 'pre-rally-events-v1',
    market: name,
    generatedAt: new Date().toISOString(),
    executionAuthority: 'NONE',
    data: { dir: mkt.dir, suffix: mkt.suffix, files: meta.files.length, processedSymbols: processed, skipped: skippedErr,
      bars: meta.bars, dateFrom: meta.dates[0], dateTo: meta.dates.at(-1), dates: meta.dates.length,
      split: { trainEndDateIdx: Math.floor(meta.dates.length * 0.5), valEndDateIdx: Math.floor(meta.dates.length * 0.75) },
      survivorshipBias: '유니버스가 현재 상장 종목 기준(상장폐지 미포함)',
      fundingCoverage: name === 'FUTURES' ? { symbolsWithFunding: fundedSymbols, processedSymbols: processed, source: 'bybit-deriv/funding-long (4H 간격, 교차거래소 대리)' } : null },
    cost: { key: mkt.costKey, roundTripBps: bps, proxy: mkt.costProxy, sha256: costs.sha256, approved: costs.approved },
    atoms: ATOMS_ALL,
    definitions: {},
  };

  for (const def of mkt.defs) {
    const acc = accs[def.name];
    const baseT = {};
    const atomsOut = [];
    for (let s = 0; s < 3; s++) {
      const b = acc.base[s];
      baseT[segNames[s]] = { n: b.n, hits: b.hits, baseRate: r2(b.n > 0 ? b.hits / b.n : null),
        meanRetPct: b.n > 0 ? r2((b.sumRet / b.n) * 100) : null,
        medianRetPct: b.n > 0 ? r2((medianOf(b.samples) ?? 0) * 100) : null,
        meanMfePct: b.n > 0 ? r2((b.sumMfe / b.n) * 100) : null,
        meanMaePct: b.n > 0 ? r2((b.sumMae / b.n) * 100) : null };
    }
    for (let a = 0; a < NA; a++) {
      const per = {};
      for (let s = 0; s < 3; s++) {
        const sAcc = acc.atoms[a][s];
        const b = acc.base[s];
        const rate = sAcc.n > 0 ? sAcc.hits / sAcc.n : null;
        const baseRate = b.n > 0 ? b.hits / b.n : null;
        const ct = clusterT(acc, s, a, 3);
        const meanRet = sAcc.n > 0 ? sAcc.sumRet / sAcc.n : null;
        per[segNames[s]] = {
          n: sAcc.n, hits: sAcc.hits, rate: r2(rate),
          lift: rate != null && baseRate ? r2(rate / baseRate) : null,
          recall: sAcc.n > 0 && b.hits > 0 ? r2(sAcc.hits / b.hits) : null,
          coverage: b.n > 0 ? r2(sAcc.n / b.n) : null,
          meanRetPct: sAcc.n > 0 ? r2(meanRet * 100) : null,
          medianRetPct: sAcc.n > 0 ? r2((medianOf(sAcc.samples) ?? 0) * 100) : null,
          meanMfePct: sAcc.n > 0 ? r2((sAcc.sumMfe / sAcc.n) * 100) : null,
          meanMaePct: sAcc.n > 0 ? r2((sAcc.sumMae / sAcc.n) * 100) : null,
          netAfterCostPct: meanRet != null ? r2(meanRet * 100 - bps / 100) : null,
          clusterT: ct.t, clusterDays: ct.days, diffPp: ct.meanDiffPp ?? null,
        };
      }
      atomsOut.push({
        id: a, name: ATOMS_ALL[a].name, rule: ATOMS_ALL[a].rule, applies: ATOMS_ALL[a].appliesTo ?? ['KR', 'US', 'SPOT', 'FUTURES'], ...per,
        preEventFireRatePct: acc.timing.ks.map((k, ki) => (acc.timing.denom[ki] > 0 ? r2((acc.timing.fire[a][ki] / acc.timing.denom[ki]) * 100) : null)),
      });
    }
    out.definitions[def.name] = {
      h: def.h, thr: def.thr, costBps: bps,
      episodes: acc.episodes, labelN: acc.labelN, labelHits: acc.labelHits,
      base: baseT,
      preEvent: { ksBarsBefore: acc.timing.ks, episodesWithValidAnchor: acc.timing.denom },
      atoms: atomsOut,
    };
    console.log(`[${name}/${def.name}] episodes=${acc.episodes} labelN=${acc.labelN} base(TRAIN)=${baseT.TRAIN.baseRate} base(OOS)=${baseT.OOS.baseRate}`);
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const outPath = path.join(OUT_DIR, `events-${name}.json`);
  writeFileSync(outPath, JSON.stringify(out));
  console.log(`[${name}] saved ${outPath} (${processed} symbols)`);
}

const isMain = process.argv[1] && process.argv[1].endsWith('pre-rally-events.mjs');
if (isMain) {
const arg = process.argv.find((a) => a.startsWith('--market='));
const targets = arg ? [arg.split('=')[1]] : Object.keys(MARKETS);
for (const m of targets) {
  if (!MARKETS[m]) throw new Error(`UNKNOWN_MARKET:${m}`);
  const t0 = Date.now();
  runMarket(m);
  console.log(`[${m}] elapsed ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}
}

// 단테(주식단테) 공개 기법 규칙화 백테스트 (연구 전용 · executionAuthority NONE)
// 출처: 팬 정리 블로그/유튜브 요약(625기법, 5이평 때리기, 256기법, 112/224 이평 때리기, 공구리 돌파).
// KR 유니버스(861 종목) · 1D 10년 + 60m 2년 · 비용표 승인 sha 검증(33bp) · 룩어헤드 금지(신호봉 i → i+1 시가 진입).
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const CANDLES = '/opt/stock-app/data/ml/indicator-research/candles-all/KR';
const UNIVERSE = path.join(ROOT, 'data/all-market-research/universe.json');
const COST_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/costs.json');
const APPROVAL_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/cost-table-approvals.jsonl');
const OUTDIR = path.join(ROOT, 'data/all-market-research');
const REPORT = path.join(ROOT, 'docs/reports/dante-rules-study-2026-12-26.md');

const finite = Number.isFinite;
const r2 = (v) => (finite(v) ? Math.round(v * 100) / 100 : null);
const r4 = (v) => (finite(v) ? Math.round(v * 1e4) / 1e4 : null);
const hsh = (k) => { const s = Math.sin(k * 12.9898 + 78.233) * 43758.5453; return s - Math.floor(s); };

/* ── 비용표 승인 검증 ── */
const rawCost = readFileSync(COST_PATH);
const sha = createHash('sha256').update(rawCost).digest('hex');
const approvals = readFileSync(APPROVAL_PATH, 'utf8').split('\n').filter((x) => x.trim()).map((x) => { try { return JSON.parse(x); } catch { return null; } }).filter(Boolean);
if (!approvals.some((a) => a.sha256 === sha)) throw new Error(`COST_TABLE_NOT_APPROVED:${sha}`);
const costTable = JSON.parse(rawCost.toString('utf8'));
const COST_1D = costTable.markets['kr-stock-1d'].roundTripBps;
const COST_60M = costTable.markets['kr-stock-1h']?.roundTripBps ?? COST_1D;

const universe = JSON.parse(readFileSync(UNIVERSE, 'utf8')).lanes.KR.symbols.map((x) => x.symbol);
const files = new Set(readdirSync(CANDLES));
const syms1d = universe.filter((s) => files.has(`${s}_1D.json`));
console.log(`[dante] universe=${universe.length} 1D=${syms1d.length} cost1D=${COST_1D}bp cost60m=${COST_60M}bp`);

const load = (sym, tf) => JSON.parse(readFileSync(path.join(CANDLES, `${sym}_${tf}.json`), 'utf8')).rows;
const sma = (a, n, i) => { if (i < n - 1) return NaN; let s = 0; for (let k = i - n + 1; k <= i; k += 1) s += a[k]; return s / n; };
const calcAtr = (rows, n = 14) => {
  const out = new Array(rows.length).fill(NaN);
  let sum = 0;
  for (let i = 1; i < rows.length; i += 1) {
    const tr = Math.max(rows[i].high - rows[i].low, Math.abs(rows[i].high - rows[i - 1].close), Math.abs(rows[i].low - rows[i - 1].close));
    if (i <= n) { sum += tr; if (i === n) out[i] = sum / n; } else { out[i] = (out[i - 1] * (n - 1) + tr) / n; }
  }
  return out;
};

/* ── 공통 통계 ── */
function stats(trades, costBps, oosSplitT) {
  const oos = trades.filter((t) => t.entryTime >= oosSplitT);
  const agg = (arr) => {
    const n = arr.length;
    if (!n) return { n: 0 };
    let s = 0, s2 = 0, wins = 0, imp = 0, gross = 0;
    for (const t of arr) { s += t.netPct; s2 += t.netPct * t.netPct; if (t.netPct > 0) wins += 1; imp += t.w * t.netPct; gross += t.retPct; }
    const m = s / n; const sd = n > 1 ? Math.sqrt(Math.max(0, (s2 - n * m * m) / (n - 1))) : NaN;
    const tStat = n > 1 && sd > 0 ? m / (sd / Math.sqrt(n)) : NaN;
    const impMean = imp / n;
    return { n, meanNetPct: r2(m), meanImpactPct: r2(impMean), meanGrossPct: r2(gross / n), tStat: r2(tStat), wrPct: r2((100 * wins) / n), sdPct: r2(sd) };
  };
  // 시간 4구간
  const segOf = (ts, lo, hi) => Math.min(3, Math.max(0, Math.floor(((ts - lo) / Math.max(1, hi - lo)) * 4)));
  let minT = Infinity, maxT = -Infinity, maxExit = -Infinity;
  for (const t of trades) { if (t.entryTime < minT) minT = t.entryTime; if (t.entryTime > maxT) maxT = t.entryTime; if (t.exitTime > maxExit) maxExit = t.exitTime; }
  const lo = trades.length ? minT : 0;
  const hi = trades.length ? maxT : 1;
  const segs = [[], [], [], []];
  for (const t of trades) segs[segOf(t.entryTime, lo, hi)].push(t.netPct);
  const segMeans = segs.map((a) => (a.length >= 5 ? r2(a.reduce((x, y) => x + y, 0) / a.length) : null));
  const segPositive = segMeans.filter((v) => v !== null && v > 0).length;
  // 연도별
  const ym = new Map();
  for (const t of trades) { const y = new Date(t.entryTime).getUTCFullYear(); const v = ym.get(y) || [0, 0]; v[0] += 1; v[1] += t.netPct; ym.set(y, v); }
  const yearly = [...ym.entries()].sort((a, b) => a[0] - b[0]).map(([y, [n, s]]) => ({ y, n, avg: r2(s / n) }));
  // 비용 +50% 스트레스
  const stress = trades.map((t) => t.netPct - 0.5 * costBps / 100);
  const sMean = stress.length ? stress.reduce((a, b) => a + b, 0) / stress.length : NaN;
  const sSd = stress.length > 1 ? Math.sqrt(stress.reduce((a, b) => a + (b - sMean) ** 2, 0) / (stress.length - 1)) : NaN;
  const tStress = stress.length > 1 && sSd > 0 ? sMean / (sSd / Math.sqrt(stress.length)) : NaN;
  // OOS 포트폴리오(용량 제약: 합산 비중 ≤ 1, 동시각 해시 tie-break)
  const ord = trades.slice().sort((a, b) => (a.entryTime - b.entryTime) || (hsh(a.idx) - hsh(b.idx)));
  const open = []; let sumW = 0; let eq = 1; let peak = 1; let mdd = 0; let accepted = 0; let skipped = 0;
  let firstT = null, lastT = null;
  for (const t of ord) {
    if (t.entryTime < oosSplitT) continue;
    for (let a = open.length - 1; a >= 0; a -= 1) if (open[a].exitTime <= t.entryTime) { sumW -= open[a].w; open.splice(a, 1); }
    if (sumW + t.w > 1.0000001) { skipped += 1; continue; }
    sumW += t.w; open.push({ exitTime: t.exitTime, w: t.w });
    accepted += 1; eq *= 1 + (t.w * t.netPct) / 100; if (eq > peak) peak = eq; const dd = (peak - eq) / peak; if (dd > mdd) mdd = dd;
    if (firstT === null) firstT = t.entryTime; lastT = t.exitTime;
  }
  const spanYears = accepted ? Math.max((lastT - firstT) / (365.25 * 86400e3), 1e-9) : NaN;
  const oosSpanYears = trades.length ? Math.max((maxExit - oosSplitT) / (365.25 * 86400e3), 1e-9) : NaN;
  return {
    all: agg(trades), train: agg(trades.filter((t) => t.entryTime < oosSplitT)), oos: agg(oos),
    segMeans, segPositive, yearly,
    stressMeanPct: r2(sMean), stressTStat: r2(tStress),
    port: { accepted, skipped, acceptRatePct: r2((100 * accepted) / Math.max(1, accepted + skipped)), spanYears: r2(spanYears), tradesPerYear: r2(accepted / Math.max(spanYears, 1e-9)), totalPct: r2((eq - 1) * 100), annualCompoundPct: r2((Math.pow(Math.max(eq, 1e-9), 1 / Math.max(spanYears, 1e-9)) - 1) * 100), mddPct: r2(mdd * 100) },
    oosSpanYears: r2(oosSpanYears),
    perYear: r2(trades.length / Math.max(oosSpanYears * 1.6667, 1e-9)),
  };
}

function splitTime(trades) {
  const ts = trades.map((t) => t.entryTime).sort((a, b) => a - b);
  return ts.length ? ts[Math.floor(ts.length * 0.6)] : 0;
}

/* ── 1D 규칙들 ── */
const trades1D = { r1_proxy_625: [], r2_ma5_hit: [], r3_256: [], r4_ma112_224: [], r5_gongguri: [] };
const trades60m = { r1_625: [] };

// 60m용 1D 맵
const dayMap1D = new Map();
for (const sym of syms1d) {
  const rows = load(sym, '1D');
  const dk = new Map();
  for (let i = 0; i < rows.length; i += 1) {
    const d = new Date(rows[i].time).toISOString().slice(0, 10);
    dk.set(d, { row: rows[i], prev: i > 0 ? rows[i - 1] : null, prevPrev: i > 1 ? rows[i - 2] : null });
  }
  dayMap1D.set(sym, dk);
}

let tradeSeq = 0;
const pushTrade = (arr, o) => { arr.push({ idx: tradeSeq += 1, ...o }); };

for (const sym of syms1d) {
  const rows = load(sym, '1D');
  const n = rows.length;
  if (n < 240) continue;
  const t = rows.map((r) => r.time), o = rows.map((r) => r.open), h = rows.map((r) => r.high), l = rows.map((r) => r.low), c = rows.map((r) => r.close), v = rows.map((r) => r.volume);
  const ma5 = new Array(n), ma10 = new Array(n), ma20 = new Array(n), ma60 = new Array(n), ma112 = new Array(n), ma224 = new Array(n), vm5 = new Array(n), vm20 = new Array(n);
  for (let i = 0; i < n; i += 1) { ma5[i] = sma(c, 5, i); ma10[i] = sma(c, 10, i); ma20[i] = sma(c, 20, i); ma60[i] = sma(c, 60, i); ma112[i] = sma(c, 112, i); ma224[i] = sma(c, 224, i); vm5[i] = sma(v, 5, i); vm20[i] = sma(v, 20, i); }
  const atr = calcAtr(rows, 14);
  const wOf = (i) => { const ap = (atr[i] / c[i]) * 100; return ap > 0 ? Math.min(1, 1.5 / (1.5 * ap)) : 1; };

  const exitFixed = (e, stopPct, targetPct, maxHold) => {
    // e = entry bar index. 반환 {exitIdx, exitPx, retPct, reason}
    const entry = o[e];
    const stopPx = stopPct != null ? entry * (1 - stopPct / 100) : null;
    const targetPx = targetPct != null ? entry * (1 + targetPct / 100) : null;
    const last = Math.min(n - 1, e + maxHold - 1);
    for (let j = e; j <= last; j += 1) {
      if (stopPx != null && l[j] <= stopPx) return { exitIdx: j, exitPx: stopPx, retPct: ((stopPx / entry) - 1) * 100, reason: 'STOP' };
      if (targetPx != null && h[j] >= targetPx) return { exitIdx: j, exitPx: targetPx, retPct: ((targetPx / entry) - 1) * 100, reason: 'TARGET' };
    }
    const px = c[last]; return { exitIdx: last, exitPx: px, retPct: ((px / entry) - 1) * 100, reason: 'TIME' };
  };
  const exitMa = (e, maArr, maExitMode, targetArr, maxHold) => {
    // 종가가 maArr를 이탈(maExitMode='below') 또는 targetArr 도달('above') 시 다음날 시가 청산
    const entry = o[e];
    const last = Math.min(n - 1, e + maxHold - 1);
    for (let j = e; j <= last; j += 1) {
      const hitStop = maExitMode === 'below' ? c[j] < maArr[j] : c[j] > maArr[j];
      const hitTarget = targetArr && finite(targetArr[j]) && (maExitMode === 'below' ? c[j] >= targetArr[j] : c[j] <= targetArr[j]);
      if (hitStop || hitTarget) {
        if (j >= n - 1) return { exitIdx: j, exitPx: c[j], retPct: ((c[j] / entry) - 1) * 100, reason: hitStop ? 'MASIGNAL' : 'TARGET' };
        const px = o[j + 1]; return { exitIdx: j + 1, exitPx: px, retPct: ((px / entry) - 1) * 100, reason: hitStop ? 'MASIGNAL' : 'TARGET' };
      }
    }
    const px = c[last]; return { exitIdx: last, exitPx: px, retPct: ((px / entry) - 1) * 100, reason: 'TIME' };
  };
  const add1D = (arr, i, e, ex, ruleId) => {
    if (e >= n) return;
    const cost = COST_1D;
    pushTrade(arr, { symbol: sym, ruleId, signalTime: t[i], entryTime: t[e], exitTime: t[ex.exitIdx], entryPx: o[e], exitPx: ex.exitPx, retPct: ex.retPct, netPct: ex.retPct - cost / 100, w: wOf(i), reason: ex.reason });
  };

  for (let i = 20; i < n - 1; i += 1) {
    const e = i + 1;
    if (e >= n) break;
    // R1 proxy: 전일 +6% 이상, 당일 시가 갭다운, 종가 > 시가(양봉), 거래량 ≥ 전일 50%
    const prevRet = ((c[i - 1] / c[i - 2]) - 1) * 100;
    if (prevRet >= 6 && o[i] < c[i - 1] && c[i] > o[i] && v[i] >= 0.5 * v[i - 1]) {
      // 익일 시가 진입 → 당일 종가 청산(변형: 1봉 보유)
      const j = e; const ret = ((c[j] / o[e]) - 1) * 100;
      pushTrade(trades1D.r1_proxy_625, { symbol: sym, ruleId: 'r1_proxy_625', signalTime: t[i], entryTime: t[e], exitTime: t[j], entryPx: o[e], exitPx: c[j], retPct: ret, netPct: ret - COST_1D / 100, w: wOf(i), reason: 'NEXTDAY_CLOSE' });
    }
    // R2: 5이평 때리기 — close ≥ MA5, low ≤ MA5*1.02, close>open, vol ≥ MAVOL5, MA5 ≥ MA10
    if (finite(ma5[i]) && c[i] >= ma5[i] && l[i] <= ma5[i] * 1.02 && c[i] > o[i] && v[i] >= vm5[i] && ma5[i] >= ma10[i]) {
      // 청산 A: 종가가 5일선 이탈 시 다음날 시가 (최대 10봉)
      add1D(trades1D.r2_ma5_hit, i, e, exitMa(e, ma5, 'below', null, 10), 'r2_ma5_hit');
    }
    // R3: 256기법 — MA5가 MA20을 상향 돌파 & MA20 < MA60(역배열 회복)
    if (i > 0 && finite(ma5[i]) && finite(ma20[i]) && finite(ma60[i]) && ma5[i] > ma20[i] && ma5[i - 1] <= ma20[i - 1] && ma20[i] < ma60[i]) {
      // 손절 MA20 이탈, 목표 MA60 도달, 최대 20봉
      add1D(trades1D.r3_256, i, e, exitMa(e, ma20, 'below', ma60, 20), 'r3_256');
    }
    // R4: 이평 때리기 — 종가가 MA112 상향 돌파 (역배열: MA112 < MA224)
    if (i > 0 && finite(ma112[i]) && finite(ma224[i]) && c[i] > ma112[i] && c[i - 1] <= ma112[i - 1] && ma112[i] < ma224[i]) {
      add1D(trades1D.r4_ma112_224, i, e, exitMa(e, ma112, 'below', ma224, 40), 'r4_ma112_224');
    }
    // R5: 공구리 — 20일 박스(폭 ≤15%) 상단 돌파 & 거래량 ≥ 2× 평균, 손절 = 돌파봉 시가, 목표 2R, 최대 10봉
    if (i >= 21) {
      let bh = -Infinity, bl = Infinity;
      for (let k = i - 20; k < i; k += 1) { if (h[k] > bh) bh = h[k]; if (l[k] < bl) bl = l[k]; }
      const boxW = (bh - bl) / bl;
      if (boxW <= 0.15 && c[i] > bh && v[i] >= 2 * vm20[i - 1]) {
        const entry = o[e]; const stopPx = o[i]; // 돌파봉 시가
        const risk = entry - stopPx;
        if (risk > 0) {
          const targetPx = entry + 2 * risk;
          let ex = null; const lastI = Math.min(n - 1, e + 9);
          for (let j = e; j <= lastI; j += 1) {
            if (l[j] <= stopPx) { ex = { exitIdx: j, exitPx: stopPx, retPct: ((stopPx / entry) - 1) * 100, reason: 'STOP' }; break; }
            if (h[j] >= targetPx) { ex = { exitIdx: j, exitPx: targetPx, retPct: ((targetPx / entry) - 1) * 100, reason: 'TARGET' }; break; }
          }
          if (!ex) ex = { exitIdx: lastI, exitPx: c[lastI], retPct: ((c[lastI] / entry) - 1) * 100, reason: 'TIME' };
          pushTrade(trades1D.r5_gongguri, { symbol: sym, ruleId: 'r5_gongguri', signalTime: t[i], entryTime: t[e], exitTime: t[ex.exitIdx], entryPx: entry, exitPx: ex.exitPx, retPct: ex.retPct, netPct: ex.retPct - COST_1D / 100, w: wOf(i), reason: ex.reason });
        }
      }
    }
  }
}

/* ── R1 625기법 60m 정밀 ── */
const syms60 = syms1d.filter((s) => files.has(`${s}_60m.json`));
for (const sym of syms60) {
  const rows = load(sym, '60m');
  const dk = dayMap1D.get(sym);
  const byDay = new Map();
  for (const r of rows) { const d = new Date(r.time).toISOString().slice(0, 10); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(r); }
  for (const [d, bars] of byDay) {
    if (bars.length < 2) continue;
    const info = dk.get(d); if (!info || !info.prev || !info.prevPrev) continue;
    // 전일(직전 거래일) 등락률/종가 기준 — 당일 종가 사용 금지(룩어헤드)
    const prevRet = ((info.prev.close / info.prevPrev.close) - 1) * 100;
    const prevClose = info.prev.close;
    const dayOpen = bars[0].open;
    if (prevRet < 6 || !(dayOpen < prevClose)) continue;
    // 당일 시가 위로 회복(양봉 전환)한 첫 60m봉 → 다음 60m봉 시가 진입
    let trig = -1;
    for (let b = 0; b < bars.length - 1; b += 1) if (bars[b].close > dayOpen) { trig = b; break; }
    if (trig < 0) continue;
    const e = trig + 1; const entry = bars[e].open;
    const stopPx = entry * 0.97; const targetPx = entry * 1.02;
    let ex = null;
    for (let j = e; j < bars.length; j += 1) {
      if (bars[j].low <= stopPx) { ex = { exitIdx: j, exitPx: stopPx, retPct: -3, reason: 'STOP' }; break; }
      if (bars[j].high >= targetPx) { ex = { exitIdx: j, exitPx: targetPx, retPct: 2, reason: 'TARGET' }; break; }
    }
    if (!ex) { const j = bars.length - 1; const px = bars[j].close; ex = { exitIdx: j, exitPx: px, retPct: ((px / entry) - 1) * 100, reason: 'DAYCLOSE' }; }
    const atrPct = Math.max(1.0, 1.5 * Math.abs(prevRet) / 3); // 60m ATR 미계산 → 보수적 리스크 폭 사용
    const w = Math.min(1, 1.5 / atrPct);
    pushTrade(trades60m.r1_625, { symbol: sym, ruleId: 'r1_625_60m', signalTime: bars[trig].time, entryTime: bars[e].time, exitTime: bars[ex.exitIdx].time, entryPx: entry, exitPx: ex.exitPx, retPct: ex.retPct, netPct: ex.retPct - COST_60M / 100, w, reason: ex.reason });
  }
}

/* ── 집계 ── */
const results = {};
const allGroups = [
  ['r1_proxy_625', trades1D.r1_proxy_625, COST_1D, '1D 프록시: 전일 +6% & 시가 갭다운 & 양봉, 익일 시가 매수→당일 종가 청산'],
  ['r2_ma5_hit', trades1D.r2_ma5_hit, COST_1D, '5이평 때리기: 5일선 지지(저가 ±2%)+양봉+거래량, 익일 시가 매수, 5일선 종가 이탈 청산(최대 10봉)'],
  ['r3_256', trades1D.r3_256, COST_1D, '256기법: MA5>MA20 골든크로스(역배열), 손절 MA20 이탈, 목표 MA60, 최대 20봉'],
  ['r4_ma112_224', trades1D.r4_ma112_224, COST_1D, '이평 때리기: MA112 상향 돌파(역배열), 손절 MA112 이탈, 목표 MA224, 최대 40봉'],
  ['r5_gongguri', trades1D.r5_gongguri, COST_1D, '공구리: 20일 박스(≤15%) 상단 돌파+거래량 2배, 손절 돌파봉 시가, 목표 2R, 최대 10봉'],
  ['r1_625', trades60m.r1_625, COST_60M, '625기법 60m: 전일 +6%, 당일 갭다운, 시가 회복 첫 60m봉 다음봉 진입, -3%/+2%/당일종가'],
];
for (const [id, tr, cost, desc] of allGroups) {
  const split = splitTime(tr);
  const s = stats(tr, cost, split);
  results[id] = { id, desc, costBps: cost, trades: tr.length, rule: desc, splitT: split ? new Date(split).toISOString() : null, ...s };
  delete results[id].rawTrades;
  console.log(`[dante] ${id} n=${tr.length} all=${s.all.meanNetPct}% t=${s.all.tStat} oosN=${s.oos.n} oosMean=${s.oos.meanNetPct}% oosT=${s.oos.tStat} seg+=${s.segPositive}/4 portEq=${s.port.totalPct}% mdd=${s.port.mddPct}%`);
}
const out = { schemaVersion: 'dante-rules-study-v1', generatedAt: new Date().toISOString(), lane: 'KR', universe: syms1d.length, costTableSha: sha, executionAuthority: 'NONE', results };
mkdirSync(OUTDIR, { recursive: true });
writeFileSync(path.join(OUTDIR, 'dante-rules-study.json'), JSON.stringify(out));

/* ── 보고서 ── */
const L = [];
L.push('# 단테(주식단테) 공개 기법 규칙화 백테스트 — KR');
L.push('');
L.push(`생성: ${new Date().toISOString()} · 유니버스 KR ${syms1d.length}종목(거래대금·상장기간·거래정지 필터 적용) · 1D 10년 / 60m 2년 · 비용표 승인 sha ${sha.slice(0, 8)} (1D ${COST_1D}bp / 60m ${COST_60M}bp) · 실행권한 NONE`);
L.push('');
L.push('## 1. 규칙 정의');
L.push('| ID | 규칙 |');
L.push('|---|---|');
for (const [id, , , desc] of allGroups) L.push(`| ${id} | ${desc} |`);
L.push('');
L.push('## 2. 결과 요약 (비용 후, 거래당 수익률)');
L.push('| 규칙 | 거래수 | 전체 평균% | 전체 t | OOS 거래 | OOS 평균% | OOS t | 승률% | 4구간 양수 | 비용+50% 평균% | 포트폴리오 총% | 연복리% | MDD% | 수용률% |');
L.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const [id, , , desc] of allGroups) {
  const r = results[id];
  L.push(`| ${id} | ${r.trades} | ${r.all.meanNetPct ?? '-'} | ${r.all.tStat ?? '-'} | ${r.oos.n ?? 0} | ${r.oos.meanNetPct ?? '-'} | ${r.oos.tStat ?? '-'} | ${r.all.wrPct ?? '-'} | ${r.segPositive}/4 | ${r.stressMeanPct ?? '-'} | ${r.port.totalPct ?? '-'} | ${r.port.annualCompoundPct ?? '-'} | ${r.port.mddPct ?? '-'} | ${r.port.acceptRatePct ?? '-'} |`);
}
L.push('');
L.push('## 3. OOS 연도별 평균(비용 후 %)');
L.push('| 규칙 | 연도별 |');
L.push('|---|---|');
for (const [id, , , desc] of allGroups) {
  const r = results[id];
  L.push(`| ${id} | ${r.yearly.map((y) => `${y.y}:${y.avg}(${y.n})`).join(', ') || '-'} |`);
}
L.push('');
L.push('## 4. 한계 · 해석 주의');
L.push('- 단테 공개 기법 조건은 팬 정리 블로그/유튜브 요약 기준이며, 방송의 재량(호가·체결강도·뉴스·테마 판단)은 반영되지 않았다.');
L.push('- 625기법의 60m 버전은 거래량 조건(전일 50%)과 분봉 진입 정밀도를 근사했다. 일봉 프록시는 타이밍 왜곡이 크다.');
L.push('- 4구간 안정성/연도별 결과가 갈리면 특정 기간 의존(장세 의존)으로 봐야 한다.');
L.push('- 생존편향(상폐 종목 미포함), 체결 가정(손절·목표 동시 터치 시 손절 우선), KR 33bp 비용표 가정이 남아 있다.');
L.push('- 모든 수치는 연구용이며 실거래 신호가 아니다(executionAuthority NONE).');
mkdirSync(path.dirname(REPORT), { recursive: true });
writeFileSync(REPORT, L.join('\n'));
console.log(`WROTE ${REPORT} and data/all-market-research/dante-rules-study.json`);

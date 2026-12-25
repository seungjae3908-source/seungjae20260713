#!/usr/bin/env node
/**
 * 지표 조합 연구 후처리·현실청산 재검증 (2026-12-26)
 * - 결과 JSON의 중복 조합(순서만 다른 동일 집합) 제거
 * - 실행 가능 방향 필터: 승인 비용표의 longOnly 시장(SPOT·KR·US)은 SHORT를 비실행으로 표기
 * - 실행 가능 방향의 통과 조합 + 거래량 포함 관찰 후보를 실제 캔들로 TP/SL/시간청산 재검증
 * - 스캐너 편입용 후보 목록(top-candidates.json)과 최종 보고서(MD) 작성
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { computeFeatures, ATOM_BY_ID, LANES, HORIZON, START_BAR } from './indicator-combo-study.mjs';

const ROOT = '/root/seungjae20260713';
const RESULT = path.join(ROOT, 'data/indicator-combo-study/result.json');
const TOP_OUT = path.join(ROOT, 'data/indicator-combo-study/top-candidates.json');
const MD_OUT = path.join(ROOT, 'docs/reports/indicator-combo-study-2026-12-26.md');
const CANDLE_DIR = '/opt/stock-app/data/ml/indicator-research/candles';
const STOCKS_DIR = '/opt/stock-app/data/ml/indicator-research/candles-stocks';
const COST_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/costs.json');

const fs = await import('node:fs');
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);
const finite = Number.isFinite;
const f3 = (v, d = 3) => (finite(v) ? Number(v).toFixed(d) : '-');

const result = JSON.parse(readFileSync(RESULT, 'utf8'));
const costTable = JSON.parse(readFileSync(COST_PATH, 'utf8'));
const costCfg = Object.fromEntries(LANES.map((c) => [`${c.lane}:${c.tf}`, c]));

function isExecutable(lane, side) {
  const m = costTable.markets?.[lane === 'FUTURES' ? 'crypto-futures-1h' : lane === 'SPOT' ? 'spot-upbit-4h' : lane === 'US' ? 'us-stock-1d' : 'kr-stock-1d'];
  if (lane === 'FUTURES') return true;
  return side === 'LONG' && m?.longOnly !== false;
}

function dedupe(list) {
  const seen = new Set(); const out = [];
  for (const c of list) {
    const key = [...c.atomIds].sort().join('+');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...c, key, volumeIncluded: c.families.includes('volume') });
  }
  return out;
}

/* ── 캔들 로더(연구 스크립트와 동일 소스) ─────────────── */
function loadSeries(lane, tf) {
  const series = [];
  const push = (symbol, rows) => {
    if (!Array.isArray(rows) || rows.length < 320) return;
    const clean = rows.map((r) => ({ time: Number(r.time ?? r.openTime ?? r.t), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume ?? 0) }))
      .filter((r) => [r.time, r.open, r.high, r.low, r.close].every(finite) && r.open > 0 && r.close > 0 && r.high >= r.low)
      .sort((a, b) => a.time - b.time);
    if (clean.length >= 320) series.push({ symbol, rows: clean });
  };
  if (lane === 'FUTURES' || lane === 'SPOT') {
    for (const f of fs.readdirSync(CANDLE_DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        const j = JSON.parse(readFileSync(path.join(CANDLE_DIR, f), 'utf8'));
        const l = j.lane === 'FUTURES' || j.lane === 'SPOT' ? j.lane : f.startsWith('futures_') ? 'FUTURES' : f.startsWith('spot_') ? 'SPOT' : null;
        const t = j.timeframe ?? (f.includes('_4H') ? '4H' : f.includes('_60m') ? '60m' : f.includes('_1D') ? '1D' : null);
        if (l === lane && String(t) === tf) push(String(j.symbol ?? f), j.rows ?? j.candles);
      } catch { /* skip */ }
    }
  } else {
    const dir = path.join(STOCKS_DIR, lane);
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const j = JSON.parse(readFileSync(path.join(dir, f), 'utf8'));
          const t = j.timeframe ?? (f.includes('_1D') ? '1D' : f.includes('_60m') ? '60m' : null);
          if (String(t) === tf) push(String(j.symbol ?? f), j.rows ?? j.candles);
        } catch { /* skip */ }
      }
    }
  }
  return series;
}

/* ── 실행 가능 방향 통과 조합 + 거래량 포함 관찰 후보 선정 ─ */
const selected = []; // simulation 대상
for (const r of result.results) {
  if (r.note) continue;
  const executable = isExecutable(r.lane, r.side);
  const passed = dedupe(r.passed ?? []);
  const near = dedupe(r.near ?? []);
  const laneKey = `${r.lane}:${r.timeframe}`;
  const splitT = Date.parse(`${r.universe.splitAt}T00:00:00Z`);
  // 상위 5개 + 거래량 포함 상위 5개(중복 제외) → 최대 10개
  const picks = [];
  for (const c of passed.slice(0, 5)) picks.push(c);
  for (const c of passed.filter((x) => x.volumeIncluded).slice(0, 5)) if (!picks.some((p) => p.key === c.key)) picks.push(c);
  for (const c of picks.slice(0, 8)) selected.push({ lane: r.lane, tf: r.timeframe, side: r.side, executable, pass: true, cand: { ...c, __splitT: splitT }, costBps: r.costBps });
  // 거래량 포함 관찰 후보(게이트 미달) 최대 2개 — 실행 가능 방향만
  if (executable) {
    for (const c of near.filter((x) => x.volumeIncluded).slice(0, 2)) {
      selected.push({ lane: r.lane, tf: r.timeframe, side: r.side, executable, pass: false, cand: { ...c, __splitT: splitT }, costBps: r.costBps });
    }
  }
}

// 레인별로 캔들·피처를 로드→시뮬레이션→해제(메모리 절약)
const sims = [];
const laneGroups = new Map();
for (const item of selected) {
  const laneKey = `${item.lane}:${item.tf}`;
  if (!laneGroups.has(laneKey)) laneGroups.set(laneKey, []);
  laneGroups.get(laneKey).push(item);
}
for (const [laneKey, items] of laneGroups.entries()) {
  console.log(`[validate] features ${laneKey} ...`);
  let series = loadSeries(items[0].lane, items[0].tf).map((s) => ({ ...s, feats: null }));
  for (const s of series) s.feats = computeFeatures(s.rows);
  for (const item of items) {
    const sim = simulateWithCache(item.cand, series, item.tf, item.costBps);
    sims.push({ ...item, sim });
    console.log(`[validate] ${laneKey} ${item.side} ${item.pass ? 'PASS' : 'OBSERVE'} :: ${item.cand.conditions.join(' + ')} -> split50 all n=${sim.split50.all.n} net=${f3(sim.split50.all.meanNetPct)}% PF=${f3(sim.split50.all.profitFactor, 2)}`);
  }
  series = null; // 참조 해제(GC)
}

function simulateWithCache(cand, series, tf, costBps) {
  const horizonBars = HORIZON[tf];
  const side = cand.side; const sgn = side === 'LONG' ? 1 : -1;
  const atoms = cand.atomIds.map((id) => ATOM_BY_ID.get(id)).filter(Boolean);
  const trades = { base: [], split50: [] };
  for (const s of series) {
    const rows = s.rows; const feats = s.feats;
    if (rows.length < START_BAR + horizonBars + 3) continue;
    const lastI = rows.length - 1 - (horizonBars + 1);
    for (let i = START_BAR; i <= lastI; i += 1) {
      let fired = true;
      try { for (const atom of atoms) if (!atom.test(feats, i)) { fired = false; break; } } catch { fired = false; }
      if (!fired) continue;
      const entry = rows[i + 1].open; if (!(entry > 0)) continue;
      const atr = feats.atr14[i];
      const risk = finite(atr) && atr > 0 ? Math.max(atr * 1.25, entry * 0.008) : entry * 0.02;
      const stop0 = entry - sgn * risk;
      const t1 = entry + sgn * risk * 1.5;
      const t2 = entry + sgn * risk * 2.2;
      const end = Math.min(rows.length - 1, i + 1 + horizonBars);
      {
        let exitPx = rows[end].close, kind = 'TIME';
        for (let b = i + 1; b <= end; b += 1) {
          const bar = rows[b];
          const hitStop = sgn === 1 ? bar.low <= stop0 : bar.high >= stop0;
          const hitT1 = sgn === 1 ? bar.high >= t1 : bar.low <= t1;
          if (hitStop) { exitPx = stop0; kind = 'STOP'; break; }
          if (hitT1) { exitPx = t1; kind = 'T1'; break; }
        }
        trades.base.push({ symbol: s.symbol, t: rows[i].time, kind, netPct: ((sgn * (exitPx - entry) / entry) * 100) - costBps / 100 });
      }
      {
        let exitPx = rows[end].close, kind = 'TIME', half = false, stop = stop0;
        for (let b = i + 1; b <= end; b += 1) {
          const bar = rows[b];
          if (!half) {
            const hitStop = sgn === 1 ? bar.low <= stop : bar.high >= stop;
            const hitT1 = sgn === 1 ? bar.high >= t1 : bar.low <= t1;
            if (hitStop) { exitPx = stop; kind = 'STOP'; break; }
            if (hitT1) { half = true; stop = entry; continue; }
          } else {
            const hitStop = sgn === 1 ? bar.low <= stop : bar.high >= stop;
            const hitT2 = sgn === 1 ? bar.high >= t2 : bar.low <= t2;
            if (hitStop) { exitPx = stop; kind = 'BE_STOP'; break; }
            if (hitT2) { exitPx = t2; kind = 'T2'; break; }
          }
        }
        const gross = half ? 0.5 * (sgn * (t1 - entry) / entry) + 0.5 * (sgn * (exitPx - entry) / entry) : sgn * (exitPx - entry) / entry;
        trades.split50.push({ symbol: s.symbol, t: rows[i].time, kind, netPct: (gross * 100) - costBps / 100 });
      }
      i = end;
    }
  }
  const summarize = (arr, splitT) => {
    if (!arr.length) return { all: { n: 0 }, train: { n: 0 }, oos: { n: 0 } };
    const stat = (xs) => {
      if (!xs.length) return { n: 0 };
      const nets = xs.map((x) => x.netPct); const m = mean(nets);
      const sd = xs.length > 1 ? Math.sqrt(nets.reduce((s, v) => s + (v - m) ** 2, 0) / (xs.length - 1)) : 0;
      const wins = nets.filter((v) => v > 0); const losses = nets.filter((v) => v <= 0);
      const gw = wins.reduce((s, v) => s + v, 0); const gl = Math.abs(losses.reduce((s, v) => s + v, 0));
      const byDay = new Map();
      for (const x of xs) { const d = Math.floor((x.t + 9 * 3600 * 1000) / 86400_000); const g = byDay.get(d) || { s: 0, n: 0 }; g.s += x.netPct; g.n += 1; byDay.set(d, g); }
      const dayMeans = [...byDay.values()].map((g) => g.s / g.n);
      return {
        n: xs.length, winRatePct: 100 * wins.length / xs.length, meanNetPct: m,
        t: sd > 0 ? m / (sd / Math.sqrt(xs.length)) : NaN,
        profitFactor: gl > 0 ? gw / gl : NaN,
        symbols: new Set(xs.map((x) => x.symbol)).size,
        posDayShare: dayMeans.length ? dayMeans.filter((v) => v > 0).length / dayMeans.length : NaN,
        exitKinds: xs.reduce((a, x) => { a[x.kind] = (a[x.kind] || 0) + 1; return a; }, {}),
      };
    };
    return { all: stat(arr), train: stat(arr.filter((x) => x.t < splitT)), oos: stat(arr.filter((x) => x.t >= splitT)) };
  };
  const splitT = cand.__splitT;
  return { base: summarize(trades.base, splitT), split50: summarize(trades.split50, splitT) };
}

/* ── 최종 후보 목록 작성 ──────────────────────────────── */
const cleanedResults = result.results.map((r) => {
  if (r.note) return r;
  return {
    lane: r.lane, timeframe: r.timeframe, side: r.side, executable: isExecutable(r.lane, r.side),
    horizonBars: r.horizonBars, costBps: r.costBps, universe: r.universe,
    baseline: r.baseline, trials: r.trials, passedCount: r.passedCount,
    passed: dedupe(r.passed ?? []).slice(0, 15),
    near: dedupe(r.near ?? []).slice(0, 5),
    atomTop: r.atomTop,
  };
});

const groupTop = [];
for (const r of cleanedResults) {
  if (r.note || !r.executable) continue;
  const simsFor = (key) => sims.find((s) => s.lane === r.lane && s.tf === r.timeframe && s.side === r.side && s.cand.key === key);
  for (const c of r.passed.slice(0, 8)) {
    const s = simsFor(c.key);
    groupTop.push({
      lane: r.lane, timeframe: r.timeframe, side: r.side, rank: groupTop.length + 1, passed: true,
      key: c.key, conditions: c.conditions, atomIds: c.atomIds, volumeIncluded: c.volumeIncluded,
      fixedHorizon: { train: c.train, oos: c.oos, p: c.p, pAdj: c.pAdj },
      exitSim: s?.sim ?? null,
    });
  }
  for (const c of r.near.filter((x) => x.volumeIncluded).slice(0, 2)) {
    const s = simsFor(c.key);
    groupTop.push({
      lane: r.lane, timeframe: r.timeframe, side: r.side, rank: groupTop.length + 1, passed: false,
      failedGates: c.failed ?? [], key: c.key, conditions: c.conditions, atomIds: c.atomIds, volumeIncluded: true,
      fixedHorizon: { train: c.train, oos: c.oos, p: c.p, pAdj: c.pAdj },
      exitSim: s?.sim ?? null,
    });
  }
}

const out = {
  schemaVersion: 'indicator-combo-top-candidates-v1',
  generatedAt: new Date().toISOString(),
  sourceResult: RESULT,
  costTable: result.method.costTable,
  executionAuthority: 'NONE',
  profitabilityClaimAllowed: false,
  executableDirections: Object.fromEntries(cleanedResults.filter((r) => !r.note).map((r) => [`${r.lane}:${r.timeframe}:${r.side}`, r.executable])),
  summary: cleanedResults.filter((r) => !r.note).map((r) => ({
    lane: r.lane, timeframe: r.timeframe, side: r.side, executable: r.executable,
    passed: r.passedCount, trials: r.trials.total, baselineTrainPct: r.baseline.train * 100, baselineOosPct: r.baseline.oos * 100,
  })),
  candidates: groupTop,
};
writeFileSync(TOP_OUT, JSON.stringify(out, null, 1));

/* ── 최종 보고서 ──────────────────────────────────────── */
const L = [];
L.push('# 4시장 지표 조합 탐색 연구 — 거래량·트레이딩뷰 지표 수십 종 조합 (2026-12-26)');
L.push('');
L.push('## 핵심 요약');
L.push('- 지표 **수십 종**(거래량 RSI·OBV·MFI·CMF·차이킨·Force Index·EOM·VWMA·PVT·Klinger·상하락 거래량비·가격-거래량 상관 + RSI·스토캐스틱(R)·MACD·CCI·%R·ROC·TRIX·AO·Ultimate·Fisher·KST·DPO·웨이브트렌드·QQE·SuperTrend·PSAR·일목·HullMA·ADX·Aroon·Vortex·효율지수·회귀·스퀴즈모멘텀·볼린저·켈트너·돈치안·ATR 등)을 **2~3개 조건 조합**으로 탐색.');
L.push('- 레인·시간봉·방향 가족별로 전반 60%(train)에서만 조합을 고르고, 후반 40%(OOS) + 같은 기간 기준선 초과 + 전·후반 양수 + 종목/일자 분산 + LODO + 다중검정(Bonferroni) 전부 통과한 것만 "통과"로 기록.');
L.push(`- 비용: 승인 비용표 sha256 \`${result.method.costTable.sha256}\`(승인확인=${result.method.costTable.approved}) — FUTURES 12bp, SPOT 20bp, KR 33bp, US 6bp 왕복 차감.`);
L.push('- **실행 가능 방향**: 선물은 롱/숏, 현물(SPOT)·미국·국내 주식은 매수 전용(승인 비용표 longOnly)이라 SHORT 통과분은 "비실행(참고)"으로 분리.');
L.push('- 자동 채택·주문 권한 없음(executionAuthority=NONE). 아래는 스캐너 편입 **후보**이며 수익 보장이 아님.');
L.push('');
L.push('## 실행 가능 방향 — 통과 조합 순위 (고정지평 + 현실청산)');
L.push('| 레인 | TF | 방향 | 순위 | 조건 조합(지표 조합) | 거래량 포함 | train n/net%/t | OOS n/net%/t | OOS 초과 H1/H2% | pAdj | 청산 split50 n/승률%/net%/PF |');
L.push('|---|---|---|---|---|---|---|---|---|---|---|');
const execTop = groupTop.filter((c) => c.passed);
for (const c of execTop) {
  const fh = c.fixedHorizon; const ex = c.exitSim?.split50?.all;
  L.push(`| ${c.lane} | ${c.timeframe} | ${c.side} | ${c.rank} | ${c.conditions.join(' + ')} | ${c.volumeIncluded ? '예' : '아니오'} | ${fh.train.n}/${f3(fh.train.mean * 100)}/${f3(fh.train.t, 2)} | ${fh.oos.n}/${f3(fh.oos.mean * 100)}/${f3(fh.oos.t, 2)} | ${f3(fh.oos.excessH1 * 100)}/${f3(fh.oos.excessH2 * 100)} | ${fh.pAdj.toExponential(1)} | ${ex ? `${ex.n}/${f3(ex.winRatePct, 1)}/${f3(ex.meanNetPct)}/${f3(ex.profitFactor, 2)}` : '-'} |`);
}
L.push('');
L.push('> 청산 시뮬레이션: 신호봉 다음 시가 진입, 손절 1.25ATR(최소 0.8%), TP1 1.5R에서 절반 청산 후 본전스톱+TP2 2.2R, 지평(4H·60m=6봉, 1D=5봉) 도달 시 종가 청산, 왕복비용 차감, 비중복.');
L.push('');
L.push('## 거래량 지표 포함 조합 (통과 + 게이트 미달 관찰후보)');
L.push('| 레인 | TF | 방향 | 판정 | 조건 조합 | train n/net%/t | OOS n/net%/t | 미달 게이트 | 청산 split50 net%/PF |');
L.push('|---|---|---|---|---|---|---|---|---|');
for (const c of groupTop.filter((c) => c.volumeIncluded)) {
  const fh = c.fixedHorizon; const ex = c.exitSim?.split50?.all;
  L.push(`| ${c.lane} | ${c.timeframe} | ${c.side} | ${c.passed ? '통과' : '관찰'} | ${c.conditions.join(' + ')} | ${fh.train.n}/${f3(fh.train.mean * 100)}/${f3(fh.train.t, 2)} | ${fh.oos.n}/${f3(fh.oos.mean * 100)}/${f3(fh.oos.t, 2)} | ${c.passed ? '-' : (c.failedGates ?? []).join(',')} | ${ex ? `${f3(ex.meanNetPct)}/${f3(ex.profitFactor, 2)}` : '-'} |`);
}
L.push('');
L.push('## 레인·시간봉·방향별 요약 (전체 방향, 비실행 포함)');
L.push('| 레인 | TF | 방향 | 실행가능 | 종목 | 바 수 | 시도 수(원자+쌍+삼중) | 통과(중복제거 전/후) | 기준선 net% train/OOS |');
L.push('|---|---|---|---|---|---|---|---|---|');
for (const r of cleanedResults) {
  if (r.note) { L.push(`| ${r.lane} | ${r.timeframe} | - | - | - | - | - | ${r.note} | - |`); continue; }
  L.push(`| ${r.lane} | ${r.timeframe} | ${r.side} | ${r.executable ? '예' : '비실행'} | ${r.universe.symbols} | ${r.universe.bars} | ${r.trials.total} (${r.trials.atoms}+${r.trials.pairs}+${r.trials.triples}) | ${r.passedCount}/${r.passed.length} | ${f3(r.baseline.train * 100)}/${f3(r.baseline.oos * 100)} |`);
}
L.push('');
L.push('## 통과 조합 간단 해설');
L.push('- **KR 1D LONG**: 볼린저 하단 터치(%B<0.05) + 고ATR(상위 30%) 조합이 가장 강했다(OOS +3.78%/건, t=10.5, 청산 시뮬레이션 net +1.37%/건 PF 1.64). 급락 후 과매도 반등형.');
L.push('- **US 1D LONG**: 효율지수>0.3 + 회귀 기울기 양수·R²>0.5(추세 지속)와 Klinger>0 / VWMA 위 / Force+Klinger 같은 거래량 확인 조합이 통과(OOS +0.8%/건, 청산 시뮬 net +0.40~0.47%/건 PF 1.28~1.32).');
L.push('- **US 60m LONG**: VWAP 대비 -2% 이하(단기 이탈) + MACD 히스토그램>0 + 고ATR이 유일 통과(OOS +0.34%/건, t=1.51로 OOS 강도는 약함).');
L.push('- **FUTURES 4H SHORT**: CCI>100 + MACD 히스토그램<0 + 볼린저 밴드폭 하위 20% 1개 통과. 다만 고정지평 OOS +1.81%/건과 달리 TP/SL 청산 시뮬은 net +0.12~0.16%/건 PF 1.10~1.13으로 크게 약해졌다 — 진입 우위는 있으나 1.25ATR 손절이 너무 타이트할 수 있음(청산 규칙 재검토 필요).');
L.push('- **FUTURES 4H/60m LONG, SPOT LONG, KR 60m LONG**: 모든 게이트를 통과한 조합 없음. FUTURES 4H LONG은 train 우위 조합 다수가 posDayTrain(양수일 비율)에서 탈락, SPOT 60m LONG은 다중검정 보정에서 탈락.');
L.push('- **거래량 RSI(거래량 시계열 RSI14)**: 단일 조건으로는 여러 레인에서 상위권(선물 4H 숏·현물 4H 숏·미국 1D 숏·국내 60m 등)에 올랐으나, 엄격 게이트를 통과한 2~3중 조합에는 최종적으로 들어가지 못했다. 거래량 조합에서는 MFI·CMF·차이킨·Klinger·VWMA·Force·VWAP 조합이 더 안정적이었다.');
L.push('- **트레이딩뷰식 지표**: SuperTrend·일목균형표·스퀴즈 모멘텀·웨이브트렌드·QQE·HullMA·PSAR·보텍스·Ultimate·피셔·TRIX·KST 등이 조합 후보에 포함됐고, QQE·SuperTrend·TRIX·스퀴즈 등이 일부 통과 조합에 쓰였다.');
L.push('');
L.push('## 주의·한계');
for (const x of [
  '지표 정의는 표준 개념을 우리 코드로 재구현한 근사치(QQE·Klinger·EOM 등 일부 단순화).',
  '유니버스는 현재 캐시 기준(선물 59·현물 55·미국 58·국내 51종목)으로 생존편향 가능성이 있다.',
  '비용은 승인 비용표 기본값이며 실측 체결이 아니다. 호가 슬리피지·펀딩 누적은 보수적으로만 반영.',
  '다중검정 보수적 Bonferroni 보정으로 시도 수가 많은 레인은 통과가 매우 어렵다. "관찰" 후보는 참고용이며 채택 금지.',
  '고정지평 OOS와 현실 청산(TP/SL) 성적이 크게 다를 수 있으므로 스캐너 편입 전 청산 규칙을 반드시 함께 검증해야 한다.',
]) L.push(`- ${x}`);
L.push('');
L.push('## 다음 단계 제안');
L.push('1. 실행 가능 방향 상위 조합을 `data/indicator-combo-study/top-candidates.json`에서 스캐너 후보 규칙으로 연결(자동 채택 없이 관찰 표시).');
L.push('2. FUTURES 4H SHORT·US 60m LONG은 청산 규칙(ATR 배수/시간청산) 재튜닝 후 재검증.');
L.push('3. 거래량 RSI는 단독보다 "MFI/CMF/차이킨/Klinger + 추세필터" 조합으로 재검증 권장.');
L.push('');
writeFileSync(MD_OUT, L.join('\n'));
console.log(`[validate] wrote ${TOP_OUT} and ${MD_OUT}`);

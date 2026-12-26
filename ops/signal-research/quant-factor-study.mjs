#!/usr/bin/env node
/**
 * 그림자 라벨 기반 퀀트 팩터 연구 (4시장).
 *
 * 입력: /opt/stock-app/data/ml/signal-shadow/{candidates.jsonl, labels.jsonl}
 *  - labels.jsonl: 스캐너 관측 후보의 실제 결산(다음 봉 시가 진입, TP/STOP/TIMEOUT, 전 비용 차감 netPct).
 *  - candidates.jsonl: 후보 시점의 피처(품질점수·HTF·거래량비·ATR%·스프레드·유동성·비용배수·시각)와 게이트 통과 여부.
 *
 * 원칙:
 *  - 데이터를 만들지 않는다. 결산된 라벨만 사용한다.
 *  - 같은 종목·시간봉·방향의 겹침 표본은 결산 지평만큼 떨어진 것만 독립으로 남긴다(분할 누수 방지).
 *  - 피처 구간(5분위)별 평균 net%와, 시간순 전60% train / 후40% OOS 를 함께 기록한다.
 *  - 표본 30건 미만 버킷은 결론으로 쓰지 않는다.
 *
 * 실행: node ops/signal-research/quant-factor-study.mjs
 * 출력: data/quant-study/result.json, docs/reports/quant-factor-study-2026-12-24.md
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const SHADOW_DIR = process.env.SIGNAL_LEARNING_DIR?.trim() || '/opt/stock-app/data/ml/signal-shadow';
const OUT_DIR = path.join(ROOT, 'data/quant-study');
const OUT_JSON = path.join(OUT_DIR, 'result.json');
const OUT_MD = path.join(ROOT, 'docs/reports/quant-factor-study-2026-12-24.md');

function readJsonl(file) {
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch { /* skip bad line */ }
  }
  return out;
}
const normTf = (tf) => (tf === '60m' ? '1H' : String(tf || ''));
const horizonHours = (tf) => ({ '1m': 1, '3m': 2, '5m': 2, '15m': 4, '30m': 4, '1H': 6, '4H': 24, '1D': 120 }[tf] ?? 24);

const candidates = readJsonl(path.join(SHADOW_DIR, 'candidates.jsonl'));
const labels = readJsonl(path.join(SHADOW_DIR, 'labels.jsonl'));
const byId = new Map();
for (const r of candidates) if (r?.id && !byId.has(r.id)) byId.set(r.id, r);

const rows = [];
let missingRecord = 0;
for (const l of labels) {
  if (l?.label == null || !Number.isFinite(l?.netPct)) continue;
  const r = byId.get(l.id);
  if (!r || !Array.isArray(r.features)) { missingRecord += 1; continue; }
  const tf = normTf(l.timeframe);
  const barAtMs = Date.parse(r.barAt ?? l.barAt ?? r.at ?? l.at ?? '');
  if (!Number.isFinite(barAtMs)) continue;
  const f = {};
  (r.featureNames ?? []).forEach((n, i) => { f[n] = Number(r.features[i]); });
  rows.push({
    id: l.id, lane: l.lane, symbol: l.symbol ?? r.symbol, timeframe: tf, direction: l.direction ?? r.direction,
    barAtMs, y: Number(l.label), netPct: Number(l.netPct), outcome: l.outcome,
    pass: r.pass === true, qualityScore: Number(r.qualityScore ?? f.qualityScore ?? NaN),
    htfScore: Number(r.htfScore ?? f.trendScore ?? NaN), targetPct: Number(r.targetPct ?? NaN),
    costBps: Number(l.costBps ?? r.costBps ?? NaN), features: f,
  });
}
rows.sort((a, b) => a.barAtMs - b.barAtMs);

// 겹침 제거: 같은 (lane, symbol, tf, direction, pass) 에서 지평 시간 이상 떨어진 표본만 남긴다.
const deduped = [];
const lastSeen = new Map();
let skippedOverlap = 0;
for (const r of rows) {
  const key = `${r.lane}:${r.symbol}:${r.timeframe}:${r.direction}:${r.pass ? 'P' : 'W'}`;
  const win = Math.max(10 * 60_000, horizonHours(r.timeframe) * 3_600_000);
  const prev = lastSeen.get(key);
  if (prev != null && r.barAtMs - prev < win) { skippedOverlap += 1; continue; }
  lastSeen.set(key, r.barAtMs);
  deduped.push(r);
}

function summarize(list) {
  if (!list.length) return { n: 0, winrate: null, avgNet: null, sumNet: 0, pf: null };
  let win = 0, sum = 0, ws = 0, ls = 0;
  for (const r of list) {
    sum += r.netPct;
    if (r.y === 1) win += 1;
    if (r.netPct > 0) ws += r.netPct; else ls += r.netPct;
  }
  return {
    n: list.length,
    winrate: +((win / list.length) * 100).toFixed(1),
    avgNet: +(sum / list.length).toFixed(3),
    sumNet: +sum.toFixed(2),
    pf: ls < 0 ? +(ws / Math.abs(ls)).toFixed(2) : null,
  };
}
const splitOf = (list) => {
  if (!list.length) return { train: [], test: [] };
  const cut = list[Math.floor(list.length * 0.6)].barAtMs;
  return { train: list.filter((r) => r.barAtMs < cut), test: list.filter((r) => r.barAtMs >= cut) };
};
const withSplit = (list) => { const s = splitOf(list); return { all: summarize(list), train: summarize(s.train), test: summarize(s.test) }; };

const result = {
  generatedAt: new Date().toISOString(),
  source: SHADOW_DIR,
  totals: { labels: labels.length, candidates: candidates.length, joined: rows.length, missingRecord, deduped: deduped.length, skippedOverlap },
  byLaneTimeframe: {},
  gates: {},
  factors: {},
};

const LANES = ['FUTURES', 'SPOT', 'KR', 'US'];

/* ── 1. 레인×시간봉×방향 성과 ───────────────────────────── */
for (const lane of LANES) {
  for (const r of deduped.filter((x) => x.lane === lane)) {
    const k = `${r.timeframe}:${r.direction}`;
    (result.byLaneTimeframe[lane] ??= {});
    (result.byLaneTimeframe[lane][k] ??= []).push(r);
  }
}
for (const lane of Object.keys(result.byLaneTimeframe)) {
  for (const k of Object.keys(result.byLaneTimeframe[lane])) {
    result.byLaneTimeframe[lane][k] = withSplit(result.byLaneTimeframe[lane][k]);
  }
}

/* ── 2. 기존 게이트/조건별 성과 ─────────────────────────── */
const CONDITIONS = {
  pass_true: (r) => r.pass,
  pass_false: (r) => !r.pass,
  htf_nonneg: (r) => Number.isFinite(r.htfScore) && r.htfScore >= 0,
  htf_neg: (r) => Number.isFinite(r.htfScore) && r.htfScore < 0,
  vol_ge_1_2: (r) => Number.isFinite(r.features.volumeRatio) && r.features.volumeRatio >= 1.2,
  vol_lt_1_0: (r) => Number.isFinite(r.features.volumeRatio) && r.features.volumeRatio < 1.0,
  costMult_ge_1: (r) => Number.isFinite(r.features.costMultiple) && r.features.costMultiple >= 1,
  quality_ge_70: (r) => Number.isFinite(r.qualityScore) && r.qualityScore >= 70,
  quality_lt_70: (r) => Number.isFinite(r.qualityScore) && r.qualityScore < 70,
  atr_lt_3: (r) => Number.isFinite(r.features.atrPct) && r.features.atrPct < 3,
  atr_ge_3: (r) => Number.isFinite(r.features.atrPct) && r.features.atrPct >= 3,
  pass_and_htf: (r) => r.pass && Number.isFinite(r.htfScore) && r.htfScore >= 0,
};
for (const lane of LANES) {
  const laneRows = deduped.filter((r) => r.lane === lane);
  (result.gates[lane] ??= {});
  for (const [name, fn] of Object.entries(CONDITIONS)) {
    const hit = laneRows.filter((r) => { try { return fn(r); } catch { return false; } });
    if (hit.length) result.gates[lane][name] = withSplit(hit);
  }
}

/* ── 3. 피처 5분위 단조성 ───────────────────────────────── */
const FACTOR_NAMES = ['htfScore', 'volumeRatio', 'atrPct', 'spreadPct', 'liquidityLog10', 'costMultiple', 'qualityScore', 'targetPct'];
function quintiles(list, pick) {
  const vals = list.map(pick).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (vals.length < 50) return null;
  const qs = [0.2, 0.4, 0.6, 0.8].map((p) => vals[Math.min(vals.length - 1, Math.floor(vals.length * p))]);
  const buckets = [[], [], [], [], []];
  for (const r of list) {
    const v = pick(r);
    if (!Number.isFinite(v)) continue;
    let b = 0;
    while (b < 4 && v > qs[b]) b += 1;
    buckets[b].push(r);
  }
  return { cuts: qs.map((v) => +v.toFixed(3)), buckets: buckets.map((b) => summarize(b)) };
}
for (const lane of LANES) {
  const laneRows = deduped.filter((r) => r.lane === lane);
  result.factors[lane] = {};
  for (const name of FACTOR_NAMES) {
    const pick = name === 'htfScore' ? (r) => r.htfScore
      : name === 'qualityScore' ? (r) => r.qualityScore
      : name === 'targetPct' ? (r) => r.targetPct
      : (r) => r.features[name];
    const q = quintiles(laneRows, pick);
    if (q) {
      const bins = q.buckets.filter((b) => b.n >= 30);
      const spread = bins.length >= 2 ? +(bins[bins.length - 1].avgNet - bins[0].avgNet).toFixed(3) : null;
      result.factors[lane][name] = { cuts: q.cuts, buckets: q.buckets, spreadTopBottom: spread };
    }
  }
}

/* ── 저장 ───────────────────────────────────────────────── */
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_JSON, JSON.stringify(result, null, 1));

/* ── 마크다운 ───────────────────────────────────────────── */
const lines = [];
lines.push('# 그림자 라벨 퀀트 팩터 연구 (2026-12-24)', '');
lines.push('## 방법');
lines.push(`- 입력: ${SHADOW_DIR} labels.jsonl ${labels.length}건 / candidates.jsonl ${candidates.length}건.`);
lines.push(`- 조인 성공 ${rows.length}건, 레코드 누락 ${missingRecord}건, 겹침 제거 후 독립표본 ${deduped.length}건(제거 ${skippedOverlap}건).`);
lines.push('- 결산: 다음 봉 시가 진입, 목표/손절 선도달 판정, 전 비용 차감 netPct. label=1 이 목표 선도달(승).');
lines.push('- 분할: 시간순 전60%=train, 후40%=test(OOS). 표본 30건 미만 버킷은 결론으로 쓰지 않는다.', '');
lines.push('## 1. 레인 × 시간봉 × 방향 (독립표본)');
lines.push('| 레인 | 시간봉:방향 | n | 승률% | 전체 net% | train net% | OOS n | OOS net% |');
lines.push('|---|---|---|---|---|---|---|---|');
for (const lane of Object.keys(result.byLaneTimeframe)) {
  for (const [k, s] of Object.entries(result.byLaneTimeframe[lane])) {
    lines.push(`| ${lane} | ${k} | ${s.all.n} | ${s.all.winrate ?? '-'} | ${s.all.avgNet ?? '-'} | ${s.train.avgNet ?? '-'} | ${s.test.n} | ${s.test.avgNet ?? '-'} |`);
  }
}
lines.push('', '## 2. 조건/게이트별 성과');
lines.push('| 레인 | 조건 | n | 승률% | 전체 net% | train n/net% | OOS n/net% |');
lines.push('|---|---|---|---|---|---|---|');
for (const lane of Object.keys(result.gates)) {
  for (const [name, s] of Object.entries(result.gates[lane])) {
    lines.push(`| ${lane} | ${name} | ${s.all.n} | ${s.all.winrate ?? '-'} | ${s.all.avgNet ?? '-'} | ${s.train.n}/${s.train.avgNet ?? '-'} | ${s.test.n}/${s.test.avgNet ?? '-'} |`);
  }
}
lines.push('', '## 3. 피처 5분위 평균 net% (Q1=최저 … Q5=최고)');
lines.push('| 레인 | 피처 | Q1 | Q2 | Q3 | Q4 | Q5 | Q5-Q1 |');
lines.push('|---|---|---|---|---|---|---|---|');
for (const lane of Object.keys(result.factors)) {
  for (const [name, f] of Object.entries(result.factors[lane])) {
    const cell = (b) => (b.n ? `${b.avgNet}(${b.n})` : '-');
    lines.push(`| ${lane} | ${name} | ${cell(f.buckets[0])} | ${cell(f.buckets[1])} | ${cell(f.buckets[2])} | ${cell(f.buckets[3])} | ${cell(f.buckets[4])} | ${f.spreadTopBottom ?? '-'} |`);
  }
}
fs.mkdirSync(path.dirname(OUT_MD), { recursive: true });
fs.writeFileSync(OUT_MD, `${lines.join('\n')}\n`);
console.log(JSON.stringify(result.totals));
for (const lane of Object.keys(result.byLaneTimeframe)) {
  const top = Object.entries(result.byLaneTimeframe[lane]).filter(([, s]) => s.all.n >= 30)
    .map(([k, s]) => `${k}[n${s.all.n} wr${s.all.winrate} net${s.all.avgNet} oos${s.test.avgNet}]`);
  console.log(`[${lane}]`, top.join(' | '));
}

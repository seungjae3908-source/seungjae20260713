/**
 * Stage 2 집계 스크립트 — trades-ledger.jsonl / fold-results.json / test-predictions.jsonl 을 읽어
 * 15개 필수 지표를 시장(그룹)·모델·비용 시나리오별로 집계한다. 원본 아티팩트는 읽지 않는다.
 *
 * 실행: node docs/candidate-quarantine/20261202-stage2-cost-oos/repro/summarize.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";

const OUT_ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..");
const readJson = (name) => JSON.parse(readFileSync(resolve(OUT_ROOT, name), "utf8"));
const readJsonl = (name) => readFileSync(resolve(OUT_ROOT, name), "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

const ledgerSummary = readJson("cost-ledger-summary.json");
const folds = readJson("fold-results.json");
const predictions = readJsonl("test-predictions.jsonl");
const trades = readJsonl("trades-ledger.jsonl");
const quality = readJson("data-quality.json");

const round = (value, digits = 2) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);

function aggregate(tradeRows) {
  if (tradeRows.length === 0) {
    return { trades: 0, grossBps: 0, feeBpsPaid: 0, slippageBps: 0, fundingBps: 0, netBps: 0, netEvBpsPerTrade: null, hitRate: null, profitFactor: null, mddBps: null };
  }
  let equity = 0, peak = 0, mdd = 0, winSum = 0, lossSum = 0, wins = 0;
  for (const trade of tradeRows) {
    equity += trade.netBps;
    peak = Math.max(peak, equity);
    mdd = Math.min(mdd, equity - peak);
    if (trade.netBps > 0) { wins += 1; winSum += trade.netBps; } else { lossSum += -trade.netBps; }
  }
  return {
    trades: tradeRows.length,
    grossBps: round(tradeRows.reduce((s, t) => s + t.grossBps, 0)),
    feeBpsPaid: round(tradeRows.reduce((s, t) => s + t.feeBps, 0)),
    slippageBps: round(tradeRows.reduce((s, t) => s + t.slippageBps, 0)),
    fundingBps: round(tradeRows.reduce((s, t) => s + t.fundingBps, 0)),
    netBps: round(equity),
    netEvBpsPerTrade: round(equity / tradeRows.length),
    hitRate: round(wins / tradeRows.length, 4),
    profitFactor: lossSum > 0 ? round(winSum / lossSum, 4) : null,
    mddBps: round(mdd),
    netUsdtPer1000Notional: round(equity / 10, 2),
  };
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const out = { schema: "stage2-verification-summary-v1", generatedAt: new Date().toISOString(), groups: {} };

for (const group of ["crypto-futures-15m", "crypto-futures-1h"]) {
  const groupPredictions = predictions.filter((row) => row.group === group);
  const anchors = new Map();
  for (const row of groupPredictions) anchors.set(`${row.dataset}|${row.anchorTimestamp}`, row);
  const anchorCount = groupPredictions.filter((row) => row.version === "v1").length;

  const entry = {
    testAnchors: anchorCount,
    datasets: [...new Set(groupPredictions.map((row) => row.dataset))],
    labelDistribution: Object.fromEntries(["bullish", "neutral", "bearish"].map((label) => [
      label,
      groupPredictions.filter((row) => row.version === "v1" && row.labelDirection === label).length,
    ])),
    signalDistribution: {},
    costs: {},
  };
  for (const version of ["v1", "v2"]) {
    const rows = groupPredictions.filter((row) => row.version === version);
    entry.signalDistribution[version] = {
      long: rows.filter((row) => row.argmax === "bullish").length,
      short: rows.filter((row) => row.argmax === "bearish").length,
      noTrade: rows.filter((row) => row.argmax === "neutral").length,
      noTradeRatio: round(rows.filter((row) => row.argmax === "neutral").length / rows.length, 4),
    };
  }

  for (const scenario of ["assumed_costsjson", "measured_maker", "measured_taker"]) {
    const block = { scenario, results: {} };
    for (const version of ["v1", "v2"]) {
      const rows = trades.filter((trade) => trade.group === group && trade.version === version && trade.scenario === undefined ? false : false);
      void rows;
      const scenarioRows = ledgerSummary.results.filter((result) => result.group === group && result.version === version && result.scenario === scenario);
      const perDataset = Object.fromEntries(scenarioRows.map((result) => [result.dataset, {
        all: result.all, long: result.long, short: result.short,
        noTradeAnchors: result.noTradeAnchors, noTradeRatio: result.noTradeRatio,
      }]));
      const pooled = aggregateTradesFor(group, version, scenario);
      block.results[version] = { pooled, perDataset };
    }
    entry.costs[scenario] = block;
  }
  out.groups[group] = entry;
}

/** 원장(trades-ledger.jsonl)은 assumed_costsjson 시나리오만 담고 있으므로,
 *  measured 시나리오는 요약(cost-ledger-summary.json)의 per-dataset 값을 합산해 pooled 를 만든다. */
function aggregateTradesFor(group, version, scenario) {
  const rows = ledgerSummary.results.filter((result) => result.group === group && result.version === version && result.scenario === scenario);
  const sum = (key) => round(rows.reduce((total, row) => total + (row.all[key] ?? 0), 0));
  const tradeCount = rows.reduce((total, row) => total + row.all.trades, 0);
  const anchorCount = rows.reduce((total, row) => total + row.testAnchors, 0);
  const noTrade = rows.reduce((total, row) => total + row.noTradeAnchors, 0);
  const longs = rows.reduce((total, row) => total + row.long.trades, 0);
  const shorts = rows.reduce((total, row) => total + row.short.trades, 0);
  // pooled MDD 는 dataset 별 MDD 의 최악값(합산 불가) — 명시적으로 구분한다.
  const worstMdd = rows.length ? Math.min(...rows.map((row) => row.all.mddBps ?? 0)) : null;
  const hitWeighted = tradeCount > 0
    ? round(rows.reduce((total, row) => total + (row.all.hitRate ?? 0) * row.all.trades, 0) / tradeCount, 4)
    : null;
  const winSum = rows.reduce((total, row) => total + (row.all.profitFactor ?? 0) * 0, 0);
  void winSum;
  return {
    trades: tradeCount,
    anchors: anchorCount,
    noTrade,
    noTradeRatio: anchorCount ? round(noTrade / anchorCount, 4) : null,
    grossBps: sum("grossBps"),
    feeBpsPaid: sum("feeBpsPaid"),
    slippageBps: sum("slippageBps"),
    fundingBps: sum("fundingBps"),
    netBps: sum("netBps"),
    netEvBpsPerTrade: tradeCount ? round(sum("netBps") / tradeCount) : null,
    hitRate: hitWeighted,
    profitFactor: null,
    mddBps: worstMdd,
    mddBasis: "dataset 별 MDD 중 최악값(구간이 겹치지 않아 합산 불가)",
    netUsdtPer1000Notional: round(sum("netBps") / 10, 2),
    longTrades: longs,
    shortTrades: shorts,
  };
}

out.folds = folds.folds;
out.quality = quality;

const foldSummary = folds.folds.map((entry) => ({
  group: entry.group,
  version: entry.version,
  dataset: entry.dataset,
  positiveFolds: entry.folds.filter((fold) => (fold.netEvBpsPerTrade ?? -1) > 0).length,
  foldNetEvBpsPerTrade: entry.folds.map((fold) => fold.netEvBpsPerTrade),
  foldsWithZeroTrades: entry.folds.filter((fold) => fold.trades === 0).length,
}));
out.foldSummary = foldSummary;

// 거래 편중: assumed 시나리오 원장에서 상위 20% 거래가 순손익에서 차지하는 비중
const concentration = {};
for (const group of ["crypto-futures-15m", "crypto-futures-1h"]) {
  for (const version of ["v1", "v2"]) {
    const rows = trades.filter((trade) => trade.group === group && trade.version === version);
    if (rows.length === 0) { concentration[`${group}|${version}`] = { trades: 0 }; continue; }
    const sorted = [...rows].sort((a, b) => b.netBps - a.netBps);
    const top = sorted.slice(0, Math.max(1, Math.ceil(sorted.length * 0.2)));
    const total = rows.reduce((s, t) => s + t.netBps, 0);
    const firstHalf = rows.filter((t) => t.anchorTimestamp < median(rows.map((row) => row.anchorTimestamp)));
    concentration[`${group}|${version}`] = {
      trades: rows.length,
      totalNetBps: round(total),
      top20PctTradesNetBps: round(top.reduce((s, t) => s + t.netBps, 0)),
      top20PctShareOfPositiveTotal: null,
      firstHalfNetBps: round(firstHalf.reduce((s, t) => s + t.netBps, 0)),
      secondHalfNetBps: round(total - firstHalf.reduce((s, t) => s + t.netBps, 0)),
    };
  }
}
out.concentration = concentration;

writeFileSync(resolve(OUT_ROOT, "verification-summary.json"), `${JSON.stringify(out, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
console.log(JSON.stringify({
  groups: Object.fromEntries(Object.entries(out.groups).map(([group, entry]) => [group, {
    testAnchors: entry.testAnchors,
    signal: entry.signalDistribution,
    assumed: {
      v1: entry.costs.assumed_costsjson.results.v1.pooled,
      v2: entry.costs.assumed_costsjson.results.v2.pooled,
    },
    measuredMaker: {
      v1: entry.costs.measured_maker.results.v1.pooled.netEvBpsPerTrade,
      v2: entry.costs.measured_maker.results.v2.pooled.netEvBpsPerTrade,
    },
    measuredTaker: {
      v1: entry.costs.measured_taker.results.v1.pooled.netEvBpsPerTrade,
      v2: entry.costs.measured_taker.results.v2.pooled.netEvBpsPerTrade,
    },
  }])),
  foldSummary,
  concentration,
}, null, 2));

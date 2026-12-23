#!/usr/bin/env node
/**
 * research-center-status.js — AI 연구센터 10개 영역 통합 현황/보고 생성기.
 *
 * 원칙
 *  - 새 계산식을 만들지 않는다. 이미 있는 산출물(history.jsonl, shadow experiments.jsonl,
 *    paper-ledger, suite 결과, gate-policy, crontab)을 읽어 "연결 상태"를 그대로 요약한다.
 *  - 값이 없으면 null / MISSING. 0 이나 낙관적 기본값으로 채우지 않는다.
 *  - 승격 판정은 trading-gate.js 의 상태 기계를 그대로 호출한다(중복 구현 금지).
 *
 * 사용
 *   node scripts/research-center-status.js [--json]
 * 산출
 *   docs/research-loop/research-center-status.json
 *   docs/research-loop/research-center-status.md
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readHistory, summarizeFailureMemory } from "./lib/auto-dev/failure-memory.js";
import {
  PROMOTION_STATES,
  SHADOW_SOURCES,
  evaluatePromotionGate,
  loadGatePolicy,
  loadPaperForward,
} from "./lib/auto-dev/trading-gate.js";
import { TARGETS } from "./lib/auto-dev/suite-gate.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_LAB_ROOT = resolve(HERE, "..");
export const STATUS_RELATIVE = "docs/research-loop/research-center-status.json";
export const STATUS_MARKDOWN_RELATIVE = "docs/research-loop/research-center-status.md";

export const RESEARCH_AREAS = Object.freeze([
  { id: "discovery", label: "AI 전략 자동 발굴" },
  { id: "strategy", label: "새로운 전략 생성 및 실험" },
  { id: "ml", label: "머신러닝 학습 및 개선" },
  { id: "failure", label: "실패 원인 분석 및 재학습" },
  { id: "backtest", label: "자동 백테스트" },
  { id: "oos", label: "독립 OOS 검증" },
  { id: "paper", label: "Paper Trading 및 Forward 검증" },
  { id: "promotion", label: "전략 승격 및 폐기 관리" },
  { id: "markets", label: "4개 시장별 연구 관리" },
  { id: "cron", label: "크론 자동 실행 및 결과 보고" },
]);

const finite = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
const readJson = (path) => {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
};

export function parseCrontab(text) {
  const jobs = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.includes("MARKET_PRED_AUTO_DEV")) continue;
    const paused = line.startsWith("#PAUSED-");
    const body = paused ? line.replace(/^#PAUSED-[^#]*#/, "") : line;
    const target = /--target[= ]([\w-]+)/.exec(body)?.[1] ?? null;
    const tag = /MARKET_PRED_AUTO_DEV_([A-Z0-9_]+)/.exec(body)?.[1] ?? null;
    const schedule = body.trim().split(/\s+/).slice(0, 5).join(" ");
    jobs.push({ target, tag, paused, schedule });
  }
  return jobs;
}

function readCrontab() {
  try {
    return execFileSync("crontab", ["-l"], { encoding: "utf8" });
  } catch {
    return "";
  }
}

function latestEntryFor(entries, marketKey) {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.target === marketKey) return entry;
  }
  return null;
}

function mlGateFromEntry(entry) {
  if (!entry) return { pass: false, aborted: true, reasons: ["no_history_entry"], source: "none" };
  if (entry.ml && typeof entry.ml === "object") {
    return { pass: entry.ml.pass === true, aborted: entry.ml.aborted === true, reasons: entry.ml.reasons ?? [], source: `history@${entry.ts}` };
  }
  const legacyPass = entry.gate === "PASS" || entry.gate === "PROMOTED";
  return { pass: legacyPass, aborted: false, reasons: entry.reasons ?? [], source: `history@${entry.ts}` };
}

function shadowSummary(marketKey) {
  const source = SHADOW_SOURCES[marketKey];
  if (!source) return { available: false, reason: "unknown_market" };
  const file = resolve(source.dir, "experiments.jsonl");
  if (!existsSync(file)) return { available: false, reason: "experiments_missing", dir: source.dir };
  let last = null;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row?.result) last = row;
    } catch { /* skip malformed */ }
  }
  if (!last) return { available: false, reason: "no_result_records", dir: source.dir };
  const pooled = last.result.pooled ?? {};
  return {
    available: true,
    at: last.at ?? null,
    status: last.status ?? null,
    source: `${source.dir.replace("/opt/stock-app/ops/", "ops/")}/experiments.jsonl`,
    costBps: finite(last.result.config?.costBps),
    folds: (last.result.folds ?? []).length,
    trades: finite(pooled.trades),
    meanEvBps: finite(pooled.meanEvBps),
    worstMddBps: finite(pooled.worstMddBps),
    positiveEvFolds: finite(pooled.positiveEvFolds),
    directionStatus: pooled.direction?.status ?? "unavailable",
  };
}

function fileStatus(absPath) {
  return { path: absPath, exists: existsSync(absPath) };
}

export async function buildResearchCenterStatus({ labRoot = DEFAULT_LAB_ROOT, crontab = readCrontab(), generatedAt = new Date().toISOString() } = {}) {
  const entries = await readHistory(resolve(labRoot, "docs/research-loop/history.jsonl"));
  const memory = summarizeFailureMemory(entries);
  const policy = loadGatePolicy(labRoot);
  const jobs = parseCrontab(crontab);
  const markets = {};

  for (const marketKey of Object.keys(SHADOW_SOURCES)) {
    const target = TARGETS[marketKey] ?? null;
    const entry = latestEntryFor(entries, marketKey);
    const ml = mlGateFromEntry(entry);
    const gate = evaluatePromotionGate({ labRoot, marketKey, ml, policy });
    const paper = loadPaperForward({ labRoot, marketKey });
    // cron 은 --target SPOT_UPBIT_4H 처럼 라벨을 쓰기도 한다 → target id/label 둘 다 매칭.
    const job = jobs.find((row) => row.target === marketKey || row.target === target?.label) ?? null;
    markets[marketKey] = {
      target: target ? { id: target.id, market: target.market, resultPath: target.resultPath } : null,
      latestExperiment: entry ? { ts: entry.ts ?? null, state: entry.state ?? entry.gate ?? null, signature: entry.signature ?? null, experimentKey: entry.experimentKey ?? null, failedStage: entry.failedStage ?? null, reasons: entry.reasons ?? [] } : null,
      ml: { pass: ml.pass, aborted: ml.aborted, reasons: ml.reasons, source: ml.source },
      shadow: shadowSummary(marketKey),
      trading: {
        verdict: gate.trading.verdict,
        blockers: gate.trading.blockers,
        failReasons: gate.trading.failReasons,
        warnings: gate.trading.warnings,
        summary: gate.trading.summary,
        folds: gate.trading.checks.folds ?? null,
        sample: gate.trading.checks.sample ?? null,
        mdd: gate.trading.checks.mdd ?? null,
        direction: gate.trading.checks.direction ?? null,
        riskProposal: gate.trading.riskProposal ?? null,
      },
      paper: { status: paper.status, verified: paper.verified, evidencePresent: paper.evidencePresent ?? false, ledger: paper.ledger, blockers: paper.blockers },
      promotion: { state: gate.state, reasons: gate.reasons, policySource: gate.policySource },
      cron: job ? { schedule: job.schedule, paused: job.paused, tag: job.tag } : { schedule: null, paused: null, tag: null },
      promotedModule: fileStatus(resolve(labRoot, "docs/research-loop/auto-features", `${marketKey}.last-good.js`)),
    };
  }

  const states = Object.values(markets).map((market) => market.promotion.state);
  const allPaused = jobs.length > 0 && jobs.every((job) => job.paused);
  const candidateLog = resolve(labRoot, "docs/research-loop/paper-candidates.jsonl");

  const areas = {
    discovery: {
      status: entries.length > 0 ? "linked" : "missing",
      evidence: ["docs/research-loop/history.jsonl"],
      detail: { cycles: entries.length, lastProvider: entries.at(-1)?.model ?? null, lastSource: entries.at(-1)?.source ?? null },
    },
    strategy: {
      status: entries.some((entry) => entry.experimentKey) ? "linked" : "partial",
      evidence: ["docs/research-loop/history.jsonl", "docs/research-loop/paper-candidates.jsonl", "src/features/auto-features.js"],
      detail: {
        experimentKeys: entries.filter((entry) => entry.experimentKey).length,
        candidateSnapshots: existsSync(candidateLog) ? readFileSync(candidateLog, "utf8").split(/\r?\n/).filter(Boolean).length : 0,
        codeCandidatesAccepted: entries.filter((entry) => entry.code?.accepted).length,
      },
    },
    ml: {
      status: Object.values(markets).every((market) => market.target) ? "linked" : "partial",
      evidence: Object.values(markets).map((market) => market.target?.resultPath).filter(Boolean),
      detail: { suiteResultExists: Object.values(markets).filter((market) => market.target && existsSync(resolve(labRoot, market.target.resultPath))).length },
    },
    failure: {
      status: entries.length > 0 ? "linked" : "missing",
      evidence: ["scripts/lib/auto-dev/failure-memory.js", "docs/research-loop/history.jsonl"],
      detail: { stats: memory.stats, reasonCounts: memory.stats?.reasonCounts ?? {}, guidanceLines: (memory.text ?? "").split("\n").filter((line) => line.startsWith("- ")).length },
    },
    backtest: {
      status: Object.values(markets).some((market) => market.shadow.available) ? "linked" : "missing",
      evidence: [SHADOW_SOURCES["crypto-futures-1h"].dir, SHADOW_SOURCES["us-stock-1d"].dir],
      detail: {
        marketsWithExperiments: Object.entries(markets).filter(([, market]) => market.shadow.available).map(([key]) => key),
        foldsPerMarket: Object.fromEntries(Object.entries(markets).map(([key, market]) => [key, market.shadow.folds ?? null])),
      },
    },
    oos: {
      status: Object.values(markets).some((market) => (market.trading.folds?.count ?? 0) > 0) ? "linked" : "missing",
      evidence: ["scripts/lib/auto-dev/trading-gate.js", "tests/auto-dev-trading-gate.test.js", "tests/temporal-*.test.js"],
      detail: {
        foldEvPerMarket: Object.fromEntries(Object.entries(markets).map(([key, market]) => [key, market.trading.folds?.evBps ?? null])),
        positiveEvFolds: Object.fromEntries(Object.entries(markets).map(([key, market]) => [key, market.trading.summary?.positiveEvFolds ?? null])),
      },
    },
    paper: {
      status: Object.values(markets).some((market) => market.paper.evidencePresent || market.paper.status !== "MISSING") ? "linked" : "partial",
      evidence: ["docs/research-loop/paper-forward", "scripts/build-paper-forward-evidence.js"],
      detail: Object.fromEntries(Object.entries(markets).map(([key, market]) => [key, { status: market.paper.status, verified: market.paper.verified, ledger: market.paper.ledger }])),
    },
    promotion: {
      status: "linked",
      evidence: ["scripts/lib/auto-dev/trading-gate.js", "docs/research-loop/gate-policy.json", "docs/research-loop/auto-features"],
      detail: { states, policySource: policy.loadedFrom, enforcedThresholds: { mddLimitBps: policy.tradingGate.mddLimitBps, maxConsecutiveLosses: policy.tradingGate.maxConsecutiveLosses, maxFoldConcentration: policy.tradingGate.maxFoldConcentration } },
    },
    markets: {
      status: Object.keys(markets).length === 4 ? "linked" : "partial",
      evidence: Object.values(SHADOW_SOURCES).map((source) => source.dir),
      detail: Object.fromEntries(Object.entries(markets).map(([key, market]) => [key, { state: market.promotion.state, longOnly: market.trading.summary?.longOnly ?? null, direction: market.trading.summary?.directionStatus ?? null }])),
    },
    cron: {
      status: jobs.length > 0 ? "linked" : "missing",
      evidence: ["crontab", "scripts/research-center-status.js", "scripts/notify-auto-dev-telegram.js"],
      detail: { jobs, allPaused, requireAiInCron: jobs.every((job) => /--require-ai/.test(crontab)) },
    },
  };

  return {
    schema: "research-center-status-v1",
    generatedAt,
    labRoot,
    markets,
    areas,
    history: { cycles: entries.length, lastAt: entries.at(-1)?.ts ?? null, lastState: entries.at(-1)?.state ?? entries.at(-1)?.gate ?? null },
    knownGaps: {
      cryptoDirectionRecords: markets["crypto-futures-1h"]?.trading.direction?.status ?? null,
      paperForwardVerifiedMarkets: Object.entries(markets).filter(([, market]) => market.paper.verified).map(([key]) => key),
      enforcedRiskThresholds: policy.tradingGate,
    },
  };
}

function pct(value) {
  const n = finite(value);
  return n === null ? "-" : `${n}`;
}

export function renderMarkdown(status) {
  const lines = [];
  lines.push(`# AI 연구센터 통합 현황 — ${status.generatedAt}`);
  lines.push("");
  lines.push("> 자동 생성: `node scripts/research-center-status.js` (값이 없으면 `-`/MISSING, 임의 보정 없음)");
  lines.push("");
  lines.push("## 1) 4개 시장 상태");
  lines.push("");
  lines.push("| 시장 | 최종 판정 | ML | 거래 verdict | 순 EV(bps) | 거래수 | fold(+) | 방향 | Paper | cron |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const [key, market] of Object.entries(status.markets)) {
    const positive = market.trading.summary?.positiveEvFolds;
    const folds = market.trading.folds?.count;
    lines.push([
      key,
      market.promotion.state,
      market.ml.pass ? "pass" : (market.ml.aborted ? "abort" : "fail"),
      market.trading.verdict,
      pct(market.trading.summary?.meanEvBps),
      pct(market.trading.summary?.trades),
      `${positive ?? "-"}/${folds ?? "-"}`,
      market.trading.summary?.directionStatus ?? "-",
      market.paper.status,
      market.cron.schedule ? `${market.cron.schedule}${market.cron.paused ? " (PAUSED)" : ""}` : "-",
    ].map((cell) => String(cell)).join(" | ").replace(/^/, "| ").replace(/$/, " |"));
  }
  lines.push("");
  lines.push("## 2) 영역별 연동 상태");
  lines.push("");
  lines.push("| # | 영역 | 상태 | 근거 |");
  lines.push("| --- | --- | --- | --- |");
  RESEARCH_AREAS.forEach((area, index) => {
    const row = status.areas[area.id] ?? { status: "missing", evidence: [] };
    lines.push(`| ${index + 1} | ${area.label} | ${row.status} | ${(row.evidence ?? []).join("<br>")} |`);
  });
  lines.push("");
  lines.push("## 3) 상태 정의별 사유");
  lines.push("");
  for (const [key, market] of Object.entries(status.markets)) {
    const reasons = [...new Set([...(market.trading.blockers ?? []), ...(market.trading.failReasons ?? []), ...(market.promotion.reasons ?? [])])];
    lines.push(`- **${key}** → ${market.promotion.state}${reasons.length ? `: ${reasons.join(", ")}` : ""}`);
  }
  lines.push("");
  lines.push("## 4) 알려진 공백");
  lines.push("");
  lines.push(`- crypto 방향 기록: ${status.knownGaps.cryptoDirectionRecords ?? "unknown"}`);
  lines.push(`- Paper Forward 검증 완료 시장: ${status.knownGaps.paperForwardVerifiedMarkets.length ? status.knownGaps.paperForwardVerifiedMarkets.join(", ") : "없음"}`);
  lines.push(`- 강제 중인 위험 임계값: MDD=${status.knownGaps.enforcedRiskThresholds.mddLimitBps}, 연속손실=${status.knownGaps.enforcedRiskThresholds.maxConsecutiveLosses}, fold집중=${status.knownGaps.enforcedRiskThresholds.maxFoldConcentration} (null=미강제)`);
  return `${lines.join("\n")}\n`;
}

export async function writeResearchCenterStatus({ labRoot = DEFAULT_LAB_ROOT, crontab, generatedAt } = {}) {
  const status = await buildResearchCenterStatus({ labRoot, crontab, generatedAt });
  const jsonAbs = resolve(labRoot, STATUS_RELATIVE);
  mkdirSync(dirname(jsonAbs), { recursive: true });
  writeFileSync(jsonAbs, `${JSON.stringify(status, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
  writeFileSync(resolve(labRoot, STATUS_MARKDOWN_RELATIVE), renderMarkdown(status), { encoding: "utf8", mode: 0o644 });
  return status;
}

async function main() {
  const status = await writeResearchCenterStatus({});
  const asJson = process.argv.includes("--json");
  if (asJson) {
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return;
  }
  process.stdout.write(renderMarkdown(status));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

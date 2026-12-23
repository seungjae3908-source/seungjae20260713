/**
 * trading-gate.js — stage-5 (실전 성과) 승격 게이트.
 *
 * 설계 원칙
 *  1) 새 거래 시뮬레이터를 만들지 않는다. shadow-multi / shadow-crypto-1h 엔진이
 *     이미 산출한 fold 결과(trades, evBpsPerTrade, mddBps, realizedNetBpsPerTrade)를
 *     그대로 읽는다.
 *  2) 비용은 두 번 차감하지 않는다. shadow 엔진은 config.costBps 를 이미 순손익에
 *     반영했으므로, 이 게이트는 "엔진이 쓴 costBps == costs.json roundTripBps" 인지
 *     검증만 하고 EV 를 다시 깎지 않는다. 불일치하면 ABORT.
 *  3) costs.json 값이 없으면 낙관적 기본값으로 대체하지 않고 MISSING → 승격 차단.
 *  4) ML 지표(logLoss/ECE/macroF1/accuracy)와 거래 성과는 완전히 분리 기록.
 *  5) 최소 거래 수/MDD/연속손실 임계값은 데이터에서 유도한 "제안값"으로만 기록하고,
 *     policy 에 사람이 명시하지 않는 한 enforce 하지 않는다.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { barMsForTimeframe, computeFreshness } from "./data-freshness.js";

/* ------------------------------------------------------------------ */
/* 상태 정의                                                            */
/* ------------------------------------------------------------------ */

export const PROMOTION_STATES = Object.freeze([
  "PASS",
  "PAPER_CANDIDATE",
  "PAPER_PENDING",
  "PROMOTED",
  "ROLLBACK",
  "ABORT",
]);

export const COST_PROVENANCE_PATH = "docs/research-loop/cost-table-approvals.jsonl";
export const COST_TABLE_PATH = "docs/research-loop/costs.json";
export const GATE_POLICY_PATH = "docs/research-loop/gate-policy.json";
export const PAPER_CANDIDATE_DIR = "docs/research-loop/paper-candidates";

const SHADOW_MULTI_STATE = "/opt/stock-app/ops/shadow-multi/state";
const SHADOW_CRYPTO_STATE = "/opt/stock-app/ops/shadow-crypto-1h/state";

/** target id -> shadow 산출물 위치 + 방향 정책 */
export const SHADOW_SOURCES = Object.freeze({
  "crypto-futures-1h": { kind: "crypto", dir: SHADOW_CRYPTO_STATE, pipelineKey: "crypto-futures-1h", longOnly: false },
  "spot-upbit-4h": { kind: "multi", dir: join(SHADOW_MULTI_STATE, "spot-upbit-4h"), pipelineKey: "spot-upbit-4h", longOnly: true },
  "kr-stock-1d": { kind: "multi", dir: join(SHADOW_MULTI_STATE, "kr-stock-1d"), pipelineKey: "kr-stock-1d", longOnly: true },
  "us-stock-1d": { kind: "multi", dir: join(SHADOW_MULTI_STATE, "us-stock-1d"), pipelineKey: "us-stock-1d", longOnly: true },
});

/* ------------------------------------------------------------------ */
/* 비용 테이블 (MISSING 을 정직하게 전달, 기본값 대체 금지)              */
/* ------------------------------------------------------------------ */

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function finiteOrNull(value) {
  // null/undefined/"" 는 0 이 아니라 "값 없음"이다(Number(null) === 0 함정 방지).
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function sha256OfFile(path) {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * costs.json 은 시장마다 구성 항목 이름이 다르다.
 *  - crypto / spot : feeBpsPerSide + slippageBpsPerSide (+ funding)
 *  - kr / us       : commissionBpsPerSide + spreadBpsPerSide + slippageBpsPerSide (+ sellTaxBpsSell)
 * feeBpsPerSide 만 찾으면 kr/us 가 항상 MISSING 이 되는 오탐이 생긴다.
 * 0 은 "없음"이 아니라 "측정된 0"(예: us commission 0bp) 이므로 결측으로 보지 않는다.
 */
function normalizeCostComponents(raw) {
  const c = raw ?? {};
  const fee = finiteOrNull(c.feeBpsPerSide) ?? finiteOrNull(c.commissionBpsPerSide);
  return {
    feeBpsPerSide: fee,
    feeField: finiteOrNull(c.feeBpsPerSide) !== null ? "feeBpsPerSide" : finiteOrNull(c.commissionBpsPerSide) !== null ? "commissionBpsPerSide" : null,
    commissionBpsPerSide: finiteOrNull(c.commissionBpsPerSide),
    spreadBpsPerSide: finiteOrNull(c.spreadBpsPerSide),
    slippageBpsPerSide: finiteOrNull(c.slippageBpsPerSide),
    sellTaxBpsSell: finiteOrNull(c.sellTaxBpsSell),
    fundingBpsPerRoundTrip: finiteOrNull(c.fundingBpsPerRoundTrip),
  };
}

/** 구성 항목을 왕복 기준으로 합산(참고용). 매도 전용 세금은 1회만 더한다. */
function componentSumBps(components) {
  const known = [components.feeBpsPerSide, components.spreadBpsPerSide, components.slippageBpsPerSide];
  if (known.every((value) => value === null)) return null;
  const perSide = known.reduce((sum, value) => sum + (value ?? 0), 0);
  return Number((perSide * 2 + (components.sellTaxBpsSell ?? 0) + (components.fundingBpsPerRoundTrip ?? 0)).toFixed(2));
}

/**
 * @returns {{ok:boolean, path:string, sha256:string|null, markets:object, missing:string[]}}
 */
export function loadCostTable(labRoot) {
  const abs = resolve(labRoot, COST_TABLE_PATH);
  const sha256 = sha256OfFile(abs);
  const raw = readJson(abs);
  const marketsRaw = raw?.markets ?? {};
  const markets = {};
  for (const [id, entry] of Object.entries(marketsRaw)) {
    const components = normalizeCostComponents(entry?.components);
    const missing = [];
    const warnings = [];
    const roundTripBps = finiteOrNull(entry?.roundTripBps);
    const assumedHorizonMoveBps = finiteOrNull(entry?.assumedHorizonMoveBps);
    if (roundTripBps === null) missing.push("roundTripBps");
    if (components.feeBpsPerSide === null) missing.push("components.fee(commission)");
    if (components.slippageBpsPerSide === null) missing.push("components.slippageBpsPerSide");
    if (assumedHorizonMoveBps === null) missing.push("assumedHorizonMoveBps");
    // 펀딩은 보유 기간 비용이므로 선물에서만 필수.
    if (id.includes("futures") && components.fundingBpsPerRoundTrip === null) {
      missing.push("components.fundingBpsPerRoundTrip");
    }
    const componentSum = componentSumBps(components);
    if (roundTripBps !== null && componentSum !== null && Math.abs(componentSum - roundTripBps) > 0.5) {
      // 합산과 선언값의 차이는 승격을 막지 않는다. 순손익은 선언값으로 계산됐고,
      // 그 값이 엔진 costBps 와 일치하는지는 별도로 검증한다. 사람이 볼 기록만 남긴다.
      warnings.push(`component_sum_mismatch:sum=${componentSum},declared=${roundTripBps}`);
    }
    markets[id] = {
      id,
      roundTripBps,
      assumedHorizonMoveBps,
      longOnly: entry?.longOnly === true,
      components,
      componentSumBps: componentSum,
      status: missing.length === 0 ? "OK" : "MISSING",
      missing,
      warnings,
    };
  }
  const missing = Object.keys(markets).length === 0 ? ["markets"] : [];
  return { ok: missing.length === 0, path: COST_TABLE_PATH, sha256, markets, missing };
}

/**
 * 사람 승인 이력. costs.json 이 보호 파일이라 AI 가 바꾸더라도, 승인 기록에
 * 없는 해시는 게이트에서 차단된다.
 */
export function loadCostProvenance(labRoot) {
  const abs = resolve(labRoot, COST_PROVENANCE_PATH);
  if (!existsSync(abs)) return { approved: false, reason: "no_approval_record", records: [], matches: [] };
  const records = [];
  for (const line of readFileSync(abs, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") records.push(parsed);
    } catch {
      /* ignore malformed audit lines */
    }
  }
  return { approved: true, reason: null, records, matches: records };
}

export function verifyCostProvenance({ costTable, provenance }) {
  const current = costTable?.sha256 ?? null;
  if (!current) return { ok: false, reason: "cost_table_unreadable" };
  if (!provenance?.approved) return { ok: false, reason: provenance?.reason ?? "no_approval_record" };
  const hit = (provenance.matches ?? []).filter((record) => record.sha256 === current);
  if (hit.length === 0) return { ok: false, reason: "cost_table_hash_not_approved" };
  const last = hit.at(-1);
  return { ok: true, approvedAt: last.approvedAt ?? null, approvedBy: last.approvedBy ?? null, sha256: current };
}

/* ------------------------------------------------------------------ */
/* shadow 성과 로딩 (기존 산출물 재사용)                                */
/* ------------------------------------------------------------------ */

function normalizeFold(fold) {
  if (!fold || typeof fold !== "object") return null;
  const ev = finiteOrNull(fold.evBpsPerTrade ?? fold.ev);
  const mdd = finiteOrNull(fold.mddBps ?? fold.mdd);
  const trades = finiteOrNull(fold.trades);
  const hit = finiteOrNull(fold.hitRate ?? fold.hit);
  if (ev === null && trades === null) return null;
  return {
    fold: finiteOrNull(fold.fold) ?? null,
    evBps: ev,
    hitRate: hit,
    trades,
    mddBps: mdd,
    netPnlBps: finiteOrNull(fold.pnlBps ?? fold.pnl),
    testStart: fold.testStart ?? null,
    testEnd: fold.testEnd ?? null,
  };
}

function normalizePooled(pooled, folds) {
  const usable = (folds ?? []).filter((f) => f && f.trades > 0);
  const meanEv = finiteOrNull(pooled?.meanEvBps ?? pooled?.meanEv);
  const worstMdd = finiteOrNull(pooled?.worstMddBps);
  const positiveEvFolds = finiteOrNull(pooled?.positiveEvFolds)
    ?? (usable.length ? usable.filter((f) => (f.evBps ?? 0) > 0).length : null);
  return {
    folds: finiteOrNull(pooled?.folds) ?? (folds?.length ?? 0),
    trades: finiteOrNull(pooled?.trades) ?? (usable.reduce((sum, f) => sum + (f.trades ?? 0), 0) || null),
    meanEvBps: meanEv,
    worstEvBps: finiteOrNull(pooled?.worstEvBps),
    bestEvBps: finiteOrNull(pooled?.bestEvBps ?? pooled?.bestFoldEv),
    worstMddBps: worstMdd,
    meanHitRate: finiteOrNull(pooled?.meanHitRate),
    positiveEvFolds,
    totalPnlBps: finiteOrNull(pooled?.totalPnlBps),
    testSamples: finiteOrNull(pooled?.testSamples),
  };
}

/** 실험 기록에서 가장 최근(=최신) 결과를 고른다. */
function latestExperimentRecord(dir) {
  const file = join(dir, "experiments.jsonl");
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]);
      if (parsed?.result) return parsed;
    } catch {
      /* skip malformed line */
    }
  }
  return null;
}

/**
 * 방향별 성과. 기존 산출물에는 거래 단위 레코드가 없으므로, 제공된 경우에만 계산한다.
 * @param {Array<{side:"long"|"short", netBps:number}>|null} trades
 */
export function computeDirectionStats(trades) {
  if (!Array.isArray(trades) || trades.length === 0) {
    return { status: "unavailable", reason: "per_trade_records_absent", long: null, short: null };
  }
  const sides = { long: [], short: [] };
  for (const trade of trades) {
    const side = trade?.side === "short" ? "short" : trade?.side === "long" ? "long" : null;
    if (!side) continue;
    const net = finiteOrNull(trade?.netBps);
    if (net === null) continue;
    sides[side].push(net);
  }
  const summarize = (list) => {
    if (list.length === 0) return { trades: 0, netEvBps: null, hitRate: null, mddBps: null, maxConsecutiveLosses: null };
    const wins = list.filter((v) => v > 0).length;
    let equity = 0; let peak = 0; let mdd = 0; let streak = 0; let maxStreak = 0;
    for (const net of list) {
      equity += net;
      peak = Math.max(peak, equity);
      mdd = Math.min(mdd, equity - peak);
      if (net < 0) { streak += 1; maxStreak = Math.max(maxStreak, streak); } else streak = 0;
    }
    return {
      trades: list.length,
      netEvBps: Number((list.reduce((a, b) => a + b, 0) / list.length).toFixed(2)),
      hitRate: Number((wins / list.length).toFixed(4)),
      mddBps: Number(mdd.toFixed(2)),
      maxConsecutiveLosses: maxStreak,
    };
  };
  return { status: "available", reason: null, long: summarize(sides.long), short: summarize(sides.short) };
}

/**
 * 1순위: experiments.jsonl 레코드에 실린 방향 통계(엔진 pooled.direction / fold.byDirection).
 * 엔진(engine.mjs / experiment.mjs)이 비용 차감 후 순손익으로 직접 집계한 값이라
 * 게이트가 다시 계산하지 않는다(중복 계산·불일치 방지).
 */
function readDirectionFromRecord(chosen) {
  for (const candidate of [chosen?.pooled?.direction, chosen?.direction]) {
    if (!candidate || typeof candidate !== "object") continue;
    if (candidate.status === "available" && (candidate.long || candidate.short)) {
      return { ...candidate, source: "experiments.jsonl:pooled.direction" };
    }
  }
  return null;
}

/**
 * 2순위: 엔진이 별도 산출물(direction-stats.json / trades.jsonl)을 남긴 경우.
 * 둘 다 없으면 null 을 돌려주고 호출부가 unavailable 로 처리한다.
 *  - direction-stats.json : {long:{...}, short:{...}} (엔진이 직접 집계한 경우)
 *  - trades.jsonl         : {side:"long"|"short", netBps:number} 한 줄씩
 * 어느 것도 없으면 null 을 돌려주고 호출부가 unavailable 로 처리한다.
 */
function loadDirectionArtifact(dir) {
  const precomputed = readJson(join(dir, "direction-stats.json"));
  if (precomputed?.long && precomputed?.short) {
    return { status: "available", reason: null, source: "direction-stats.json", long: precomputed.long, short: precomputed.short };
  }
  const tradesPath = join(dir, "trades.jsonl");
  if (!existsSync(tradesPath)) return null;
  const rows = [];
  for (const line of readFileSync(tradesPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") rows.push(parsed);
    } catch {
      /* skip malformed trade row */
    }
  }
  if (rows.length === 0) return null;
  const stats = computeDirectionStats(rows);
  return stats.status === "available" ? { ...stats, source: "trades.jsonl" } : null;
}

/**
 * shadow 산출물에서 성과를 읽는다.
 * 우선순위: pipeline latest(교차시장 요약) → best.json → experiments.jsonl
 */
/**
 * 평가 데이터 최신성 복원/계산 — 두 시점을 모두 남긴다.
 *  - atRun: 실험을 실행한 시점에 최신 데이터를 썼는가(수집·정규화 지연 검출)
 *  - now  : 지금 판정에 쓰는 평가 구간이 여전히 최신 봉까지 닿는가(오래된 결과 오인 방지)
 *  - 저장된 data.freshness 가 있으면 그 값을, 없으면(레거시) 기록된 봉과 horizon 으로 복원한다.
 *    horizon 절단은 정상 동작이므로 rawLastBar = evaluationLastBar + horizon*barMs 로 되돌린다.
 */
const MARKET_SESSIONS = Object.freeze({
  "us-stock-1d": Object.freeze({ barAtMs: 14.5 * 60 * 60 * 1000, sessionMs: 4 * 60 * 60 * 1000 }),
  "kr-stock-1d": Object.freeze({ barAtMs: 0, sessionMs: 6.5 * 60 * 60 * 1000 }),
});

function resolveFreshness({ chosen, capturedAt, timeframe, tradingDays, marketKey }) {
  const stored = chosen?.data?.freshness;
  const barMs = stored?.barMs
    ?? barMsForTimeframe(timeframe ?? (marketKey === "crypto-futures-1h" ? "1h" : marketKey === "spot-upbit-4h" ? "4h" : "1d"), 86400000);
  const evaluationLastBar = stored?.evaluationLastBar
    ? Date.parse(stored.evaluationLastBar)
    : finiteOrNull(Date.parse(chosen?.data?.evaluationLastBar ?? chosen?.data?.lastBar ?? ""));
  const horizonBars = finiteOrNull(stored?.horizonBars) ?? finiteOrNull(chosen?.config?.horizon) ?? 0;
  const rawLastBar = stored?.rawLastBar ? Date.parse(stored.rawLastBar) : null;
  const runAt = finiteOrNull(Date.parse(capturedAt ?? "")) ?? finiteOrNull(Date.parse(stored?.observedAt ?? ""));

  const build = (observedAt) => {
    if (evaluationLastBar === null || !Number.isFinite(observedAt)) {
      return { status: "UNKNOWN", reason: "freshness_inputs_missing", lagBars: null, cause: "unknown", observedAt: null };
    }
    return computeFreshness({
      observedAt,
      barMs,
      rawLastBar: Number.isFinite(rawLastBar) ? rawLastBar : evaluationLastBar + horizonBars * barMs,
      evaluationLastBar,
      horizonBars,
      tradingDays: tradingDays === true,
      barAtMs: MARKET_SESSIONS[marketKey]?.barAtMs ?? 0,
      sessionMs: MARKET_SESSIONS[marketKey]?.sessionMs ?? 6.5 * 60 * 60 * 1000,
    });
  };

  // 엔진이 실행 시점에 계산해 둔 판정은 신뢰한다(시장 세션 파라미터를 엔진이 알고 있다).
  const atRun = stored && stored.status ? { ...stored } : build(runAt);
  const now = build(Date.now());
  return {
    ...atRun,
    // 게이트 계약: status 는 "실행 시점 최신성"이고, 현재성은 now 상태로 함께 본다.
    status: atRun.status,
    stored: stored ? true : false,
    atRun,
    now,
  };
}

export function loadShadowPerformance({ marketKey, source = SHADOW_SOURCES[marketKey] } = {}) {
  if (!source) return { available: false, reason: "unknown_market", marketKey };
  const dir = source.dir;
  const base = { available: false, marketKey, source: "none", capturedAt: null, engineCostBps: null, folds: [], pooled: null, direction: { status: "unavailable", reason: "no_artifacts", long: null, short: null }, longOnly: source.longOnly };

  const record = latestExperimentRecord(dir);
  const best = readJson(join(dir, "best.json"));
  const chosen = record?.result ?? best?.result ?? null;
  if (!chosen) return { ...base, reason: "shadow_artifacts_missing", searchedDir: dir };

  const folds = (chosen.folds ?? []).map(normalizeFold).filter(Boolean);
  const pooled = normalizePooled(chosen.pooled, folds);
  const engineCostBps = finiteOrNull(chosen.config?.costBps ?? chosen.config?.costBps);

  // 거래 단위 레코드가 있으면 방향 분해 (없으면 unavailable — 정직하게 표기)
  const trades = Array.isArray(chosen.trades) ? chosen.trades : Array.isArray(chosen.tradeLog) ? chosen.tradeLog : null;
  const direction = source.longOnly
    ? { status: "long_only", reason: "market_policy_long_only", long: null, short: null, source: "market_policy" }
    : readDirectionFromRecord(chosen) ?? loadDirectionArtifact(dir) ?? computeDirectionStats(trades);

  // 2단계 2차(작업 1): 평가 데이터 최신성. 엔진이 기록한 값을 우선 쓰고, 없으면
  // 기록된 시점/봉으로 같은 모듈에서 복원한다(값이 없으면 UNKNOWN — 0 으로 보정 금지).
  const freshness = resolveFreshness({ chosen, capturedAt: record?.at ?? best?.at ?? null, timeframe: source.timeframe, tradingDays: source.longOnly === true, marketKey });

  return {
    available: true,
    marketKey,
    source: record ? `experiments.jsonl@${record.at ?? record.date ?? "unknown"}` : `best.json@${best?.at ?? "unknown"}`,
    capturedAt: record?.at ?? best?.at ?? null,
    freshness,
    engineCostBps,
    folds,
    pooled,
    direction,
    longOnly: source.longOnly,
    scoringGates: record?.scoring?.gates ?? best?.scoring?.gates ?? null,
    searchedDir: dir,
  };
}

/* ------------------------------------------------------------------ */
/* Paper Forward 상태                                                  */
/* ------------------------------------------------------------------ */

const PAPER_EVIDENCE_GLOBS = [
  "docs/research-loop/paper-forward",
  "docs/paper-forward",
];

function listJsonFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    try {
      if (statSync(abs).isFile() && name.endsWith(".json")) out.push(abs);
    } catch {
      /* ignore */
    }
  }
  return out;
}

/**
 * Paper Forward 산출물 확인.
 * - 증거 artifact(ready/READY) + 실제 ledger 엔트리가 모두 있어야 verified.
 * - 없으면 status MISSING → 상위에서 PAPER_PENDING.
 */
export function loadPaperForward({ labRoot, marketKey, source = SHADOW_SOURCES[marketKey] } = {}) {
  const artifacts = [];
  for (const relative of PAPER_EVIDENCE_GLOBS) {
    for (const abs of listJsonFiles(resolve(labRoot, relative))) {
      const data = readJson(abs);
      if (!data) continue;
      // 이 디렉터리에는 다른 목적의 JSON(예: 공개 데이터 레인 준비도 검증 결과)도 놓일 수 있다.
      // Paper Forward "성과" 증거는 원장 블록을 가진 우리 스키마만 인정한다(오인 방지).
      const isPerformanceEvidence = data.schema === "paper-forward-evidence-v1"
        && Boolean(data.ledger && typeof data.ledger === "object");
      if (!isPerformanceEvidence) {
        artifacts.push({
          path: abs.replace(`${labRoot}/`, ""),
          file: abs.split("/").at(-1),
          market: data.market ?? null,
          ready: false,
          status: data.status ?? null,
          ledgerEntries: null,
          nonEvidence: true,
          blockers: [`unrecognized_evidence_schema:${data.schema ?? "none"}`],
        });
        continue;
      }
      const ready = data.ready === true || data.status === "READY";
      artifacts.push({
        path: abs.replace(`${labRoot}/`, ""),
        file: abs.split("/").at(-1),
        market: data.market ?? null,
        ready,
        status: data.status ?? null,
        ledgerEntries: finiteOrNull(data.ledger?.entries),
        blockers: data.blockers ?? data.reason ?? null,
      });
    }
  }
  // 시장별 산출물이 있으면 그 시장 파일만 본다(다른 시장 파일이 증거로 오인되지 않도록).
  const own = artifacts.filter((artifact) => artifact.file === `${marketKey}.json` || artifact.market === marketKey);
  const ledgerPath = source ? join(source.dir, "paper-ledger.jsonl") : null;
  let entries = 0;
  let withNet = 0;
  if (ledgerPath && existsSync(ledgerPath)) {
    for (const line of readFileSync(ledgerPath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      entries += 1;
      try {
        const row = JSON.parse(trimmed);
        if (finiteOrNull(row?.netBps) !== null) withNet += 1;
      } catch {
        /* ignore */
      }
    }
  }
  const relevant = own.length > 0 ? own : artifacts;
  const readyArtifacts = relevant.filter((a) => a.ready);
  const verified = readyArtifacts.length > 0 && withNet > 0;
  // 증거가 실제로 쌓였는가: READY 산출물, 원장 netBps 실측, 또는 산출물에 기록된 원장 건수.
  // (원장이 비어 있는 ABSENT 산출물만 있는 경우는 후보로 승격시키지 않는다)
  const artifactEntries = relevant.reduce((sum, artifact) => sum + (finiteOrNull(artifact.ledgerEntries) ?? 0), 0);
  const evidencePresent = readyArtifacts.length > 0 || withNet > 0 || artifactEntries > 0;
  return {
    status: verified
      ? "VERIFIED"
      : (relevant.some((a) => a.status && a.status !== "ABSENT") || entries > 0)
        ? "PRESENT_UNVERIFIED"
        : "MISSING",
    verified,
    evidencePresent,
    artifacts: relevant,
    ledger: { path: ledgerPath ? ledgerPath.replace(/^\/opt\/stock-app\/ops\//, "ops/") : null, entries, withNet },
    blockers: verified
      ? []
      : [
        ...(readyArtifacts.length === 0 ? ["paper_forward_evidence_not_ready"] : []),
        ...(withNet === 0 ? ["paper_ledger_has_no_net_pnl"] : []),
      ],
  };
}

/* ------------------------------------------------------------------ */
/* 임계값 정책 (데이터 기반 제안, 자동 적용 금지)                        */
/* ------------------------------------------------------------------ */

export const DEFAULT_GATE_POLICY = Object.freeze({
  schemaVersion: 1,
  paperForward: { required: true },
  tradingGate: {
    requireAllFoldsPositive: false,
    mddLimitBps: null,
    maxConsecutiveLosses: null,
    maxFoldConcentration: null,
    // 최소 거래 수는 정책으로 고정하지 않고, 관측 승률 대비 비용 손익분기점에서 유도한다.
    minimumTradesMode: "derived_from_hit_rate_confidence",
    confidenceZ: 1.96,
  },
});

export function loadGatePolicy(labRoot) {
  const abs = resolve(labRoot, GATE_POLICY_PATH);
  const raw = readJson(abs);
  return {
    ...DEFAULT_GATE_POLICY,
    ...(raw ?? {}),
    tradingGate: { ...DEFAULT_GATE_POLICY.tradingGate, ...(raw?.tradingGate ?? {}) },
    paperForward: { ...DEFAULT_GATE_POLICY.paperForward, ...(raw?.paperForward ?? {}) },
    loadedFrom: raw ? GATE_POLICY_PATH : "defaults",
  };
}

/** 관측 승률로 "비용 손익분기점을 이겼다"를 95% 신뢰로 말하기 위한 최소 표본. */
export function requiredTrades({ hitRate, roundTripBps, assumedMoveBps, z = 1.96 }) {
  const p = finiteOrNull(hitRate);
  const cost = finiteOrNull(roundTripBps);
  const move = finiteOrNull(assumedMoveBps);
  if (p === null || cost === null || move === null || move <= 0) return { required: null, basis: "inputs_missing" };
  const breakeven = 0.5 * (1 + cost / move);
  const edge = p - breakeven;
  if (edge <= 0) return { required: null, basis: "observed_hit_rate_not_above_breakeven", breakeven: Number(breakeven.toFixed(4)) };
  const n = Math.ceil((z * z * p * (1 - p)) / (edge * edge));
  return { required: n, basis: "two_sided_95_interval_vs_breakeven", breakeven: Number(breakeven.toFixed(4)), edge: Number(edge.toFixed(4)) };
}

/* ------------------------------------------------------------------ */
/* 거래 게이트 판정                                                     */
/* ------------------------------------------------------------------ */

/**
 * @returns {{
 *   verdict:"pass"|"fail"|"blocked",
 *   blockers:string[], failReasons:string[], warnings:string[],
 *   checks:object, summary:object, riskProposal:object
 * }}
 */
export function evaluateTradingGate({ marketKey, costTable, costProvenance, performance, policy = DEFAULT_GATE_POLICY }) {
  const blockers = [];
  const failReasons = [];
  const warnings = [];
  const checks = {};

  const cost = costTable?.markets?.[marketKey] ?? null;
  if (!cost) blockers.push(`cost_market_missing:${marketKey}`);
  else if (cost.status !== "OK") blockers.push(`cost_missing:${cost.missing.join("+")}`);
  if (cost) {
    // 어떤 비용 항목이 반영됐고 무엇이 모델링되지 않았는지 그대로 남긴다.
    checks.cost = {
      roundTripBps: cost.roundTripBps,
      assumedHorizonMoveBps: cost.assumedHorizonMoveBps,
      components: cost.components,
      componentSumBps: cost.componentSumBps ?? null,
      assumptions: cost.warnings ?? [],
    };
    warnings.push(...(cost.warnings ?? []));
  }

  const provenance = verifyCostProvenance({ costTable, provenance: costProvenance });
  checks.costProvenance = provenance;
  if (!provenance.ok) blockers.push(`cost_table_unapproved:${provenance.reason}`);

  if (!performance?.available) blockers.push(`shadow_performance_missing:${performance?.reason ?? "unknown"}`);

  // 중복 차감 방지: 엔진이 쓴 비용과 테이블 값이 같아야 한다.
  if (cost && performance?.available) {
    checks.costApplied = {
      engineCostBps: performance.engineCostBps,
      tableRoundTripBps: cost.roundTripBps,
      consistent: finiteOrNull(performance.engineCostBps) === finiteOrNull(cost.roundTripBps),
    };
    if (!checks.costApplied.consistent) {
      blockers.push(`cost_assumption_mismatch:engine=${performance.engineCostBps},table=${cost.roundTripBps}`);
    }
  }

  /* 평가 데이터 최신성 (작업 1/4) -------------------------------------
   * 오래된 데이터로 현재 성과를 판정하지 않는다: 실행 시점에 최신 봉이 아니었거나
   * 지금 시점에 이미 봉이 밀렸으면 "판정 불가"로 차단한다(성과 악화 ROLLBACK 과 구분). */
  const freshness = performance?.freshness ?? null;
  checks.dataFreshness = freshness;
  if (performance?.available && freshness) {
    if (freshness.status === "UNKNOWN") {
      // 최신성을 확인할 수 없으면 판정하지 않는다(0 으로 보정 금지).
      blockers.push(`evaluation_freshness_unverified:${freshness.reason ?? "freshness_missing"}`);
    } else if (freshness.atRun?.status === "STALE") {
      blockers.push(`stale_evaluation_data:at_run:${freshness.atRun.cause}:lag=${freshness.atRun.lagBars}:last=${freshness.atRun.evaluationLastBar}`);
    } else {
      // 현재성: 봉 간격 1개까지는 스케줄 리듬으로 허용한다(연속 2봉 이상 밀리면 STALE).
      const lagNow = finiteOrNull(freshness.now?.lagBars);
      const toleranceBars = 1;
      if (lagNow !== null && lagNow > toleranceBars) {
        blockers.push(`stale_evaluation_data:now:lag=${lagNow}bar(s):last=${freshness.now.evaluationLastBar}`);
      }
    }
  }

  const pooled = performance?.pooled ?? null;
  const folds = performance?.folds ?? [];
  const trades = finiteOrNull(pooled?.trades);
  const meanEv = finiteOrNull(pooled?.meanEvBps);
  const minTrades = requiredTrades({
    hitRate: pooled?.meanHitRate,
    roundTripBps: cost?.roundTripBps,
    assumedMoveBps: cost?.assumedHorizonMoveBps,
    z: policy?.tradingGate?.confidenceZ ?? 1.96,
  });
  checks.sample = { trades, ...minTrades, folds: folds.length, positiveEvFolds: pooled?.positiveEvFolds ?? null };

  if (trades === null) blockers.push("trade_count_unavailable");
  else if (minTrades.required === null) {
    failReasons.push(`net_ev_not_provable:${minTrades.basis}`);
  } else if (trades < minTrades.required) {
    blockers.push(`insufficient_trades:have=${trades},need=${minTrades.required}`);
  }

  if (meanEv !== null && meanEv <= 0) failReasons.push(`net_ev_not_positive:${meanEv}bps`);
  if (meanEv === null) blockers.push("net_ev_unavailable");

  // fold 편중 / 일관성 (기록 필수, enforce 는 policy 로만)
  const foldEvs = folds.map((f) => f.evBps).filter((v) => v !== null);
  const absSum = foldEvs.reduce((sum, v) => sum + Math.abs(v), 0);
  const maxShare = absSum > 0 ? Number((Math.max(...foldEvs.map(Math.abs)) / absSum).toFixed(4)) : null;
  checks.folds = {
    count: folds.length,
    evBps: foldEvs,
    positive: foldEvs.filter((v) => v > 0).length,
    negative: foldEvs.filter((v) => v < 0).length,
    maxFoldShare: maxShare,
  };
  const policyFold = policy?.tradingGate?.requireAllFoldsPositive === true;
  if (policyFold && foldEvs.length > 0 && foldEvs.some((v) => v <= 0)) failReasons.push("fold_ev_not_all_positive");
  if (policy?.tradingGate?.maxFoldConcentration != null && maxShare != null && maxShare > policy.tradingGate.maxFoldConcentration) {
    failReasons.push(`fold_concentration_exceeded:${maxShare}`);
  } else if (maxShare != null && maxShare > 0.5) {
    warnings.push(`fold_concentration_high:${maxShare}`);
  }

  // MDD / 연속손실
  const worstMdd = finiteOrNull(pooled?.worstMddBps);
  checks.mdd = { worstMddBps: worstMdd, foldMddBps: folds.map((f) => f.mddBps), limitBps: policy?.tradingGate?.mddLimitBps ?? null };
  if (worstMdd === null) warnings.push("mdd_unavailable");
  if (policy?.tradingGate?.mddLimitBps != null && worstMdd !== null && worstMdd < policy.tradingGate.mddLimitBps) {
    failReasons.push(`mdd_limit_breached:${worstMdd}<${policy.tradingGate.mddLimitBps}`);
  }

  const direction = performance?.direction ?? { status: "unavailable" };
  checks.direction = direction;
  if (!performance?.longOnly) {
    if (direction.status !== "available") {
      blockers.push(`direction_breakdown_unavailable:${direction.reason ?? "unknown"}`);
    } else {
      for (const side of ["long", "short"]) {
        const stats = direction[side];
        const sideLabel = side === "long" ? "LONG" : "SHORT";
        if (!stats || !stats.trades) { blockers.push(`direction_no_trades:${sideLabel}`); continue; }
        if (stats.netEvBps === null || stats.netEvBps <= 0) failReasons.push(`direction_${sideLabel}_net_ev_not_positive:${stats.netEvBps}`);
        const sideMin = requiredTrades({ hitRate: stats.hitRate, roundTripBps: cost?.roundTripBps, assumedMoveBps: cost?.assumedHorizonMoveBps, z: policy?.tradingGate?.confidenceZ ?? 1.96 });
        if (sideMin.required !== null && stats.trades < sideMin.required) blockers.push(`direction_${sideLabel}_insufficient_trades:have=${stats.trades},need=${sideMin.required}`);
        const maxStreak = policy?.tradingGate?.maxConsecutiveLosses;
        if (maxStreak != null && stats.maxConsecutiveLosses != null && stats.maxConsecutiveLosses > maxStreak) {
          failReasons.push(`direction_${sideLabel}_consecutive_losses:${stats.maxConsecutiveLosses}>${maxStreak}`);
        }
      }
    }
  }

  const verdict = blockers.length > 0 ? "blocked" : failReasons.length > 0 ? "fail" : "pass";

  return {
    verdict,
    blockers,
    failReasons,
    warnings,
    checks,
    summary: {
      marketKey,
      trades,
      meanEvBps: meanEv,
      worstMddBps: worstMdd,
      positiveEvFolds: pooled?.positiveEvFolds ?? null,
      folds: folds.length,
      roundTripBps: cost?.roundTripBps ?? null,
      engineCostBps: performance?.engineCostBps ?? null,
      longOnly: Boolean(performance?.longOnly),
      directionStatus: direction.status,
      directionSource: direction.source ?? (direction.status === "available" ? "unknown" : null),
    },
    riskProposal: {
      // 근거 데이터에서 유도한 제안값. policy 에 명시되기 전에는 enforce 하지 않는다.
      mddLimitBps: worstMdd === null ? null : Number((worstMdd * 1.5).toFixed(2)),
      mddBasis: "observed worst fold MDD x1.5 (not enforced until policy sets mddLimitBps)",
      maxConsecutiveLosses: direction.status === "available" ? Math.max(direction.long?.maxConsecutiveLosses ?? 0, direction.short?.maxConsecutiveLosses ?? 0) : null,
      consecutiveLossBasis: direction.status === "available" ? "observed max streak (not enforced until policy sets maxConsecutiveLosses)" : "per-trade records absent — cannot propose",
    },
  };
}

/* ------------------------------------------------------------------ */
/* 최종 상태 결정                                                       */
/* ------------------------------------------------------------------ */

/**
 * ML(연구 품질) / 거래 성과 / Paper Forward 를 순서대로 적용한다.
 * @returns {{state:string, reasons:string[], ml:object, trading:object, paper:object}}
 */
export function decidePromotionState({ ml, trading, paper, policy = DEFAULT_GATE_POLICY }) {
  const reasons = [];
  if (ml?.aborted) return { state: "ABORT", reasons: [...(ml.reasons ?? []), ...(ml.abortReasons ?? [])], ml, trading, paper };
  if (trading?.verdict === "blocked") return { state: "ABORT", reasons: [...trading.blockers], ml, trading, paper };
  if (!ml?.pass) return { state: "ROLLBACK", reasons: [...(ml?.reasons ?? ["ml_gate_failed"])], ml, trading, paper };
  if (trading?.verdict === "fail") return { state: "ROLLBACK", reasons: [...trading.failReasons], ml, trading, paper };

  // 연구(ML+Temporal+OOS+비용 EV) 통과
  const paperRequired = policy?.paperForward?.required !== false;
  if (!paperRequired) return { state: "PASS", reasons: ["paper_forward_not_required_by_policy"], ml, trading, paper };
  if (paper?.verified) return { state: "PROMOTED", reasons: ["research_and_paper_forward_verified"], ml, trading, paper };
  const evidencePresent = paper?.evidencePresent ?? ((paper?.artifacts?.length ?? 0) > 0 || (paper?.ledger?.entries ?? 0) > 0);
  if (evidencePresent) {
    return { state: "PAPER_CANDIDATE", reasons: [...(paper?.blockers ?? []), "paper_forward_present_unverified"], ml, trading, paper };
  }
  return { state: "PAPER_PENDING", reasons: ["paper_forward_artifacts_missing"], ml, trading, paper };
}

/** 편의: 파일에서 모두 읽어 판정까지. */
export function evaluatePromotionGate({ labRoot, marketKey, ml, policy = loadGatePolicy(labRoot) }) {
  const costTable = loadCostTable(labRoot);
  const costProvenance = loadCostProvenance(labRoot);
  const performance = loadShadowPerformance({ marketKey });
  const paper = loadPaperForward({ labRoot, marketKey });
  const trading = evaluateTradingGate({ marketKey, costTable, costProvenance, performance, policy });
  const decision = decidePromotionState({ ml, trading, paper, policy });
  return {
    ...decision,
    costTable: { sha256: costTable.sha256, markets: Object.keys(costTable.markets), path: costTable.path },
    costProvenance,
    performance: { available: performance.available, source: performance.source, capturedAt: performance.capturedAt },
    policySource: policy.loadedFrom,
  };
}

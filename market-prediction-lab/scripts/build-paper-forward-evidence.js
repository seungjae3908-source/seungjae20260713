#!/usr/bin/env node
/**
 * build-paper-forward-evidence.js — Paper Forward 산출물 생성기.
 *
 * 목적: shadow 원장(ops/shadow-multi|shadow-crypto-1h 의 state/<market>/paper-ledger.jsonl)을
 *       auto-dev 승격 게이트가
 *       읽는 정규 산출물(docs/research-loop/paper-forward/<market>.json)로 변환한다.
 *
 * 원칙
 *  - 새 시뮬레이터를 만들지 않는다. 이미 쌓인 paper-ledger 행만 집계한다.
 *  - 값이 없으면 0 이 아니라 null, 상태는 MISSING/INSUFFICIENT 로 남긴다.
 *  - shadowOnly=true 행(모의 체결)은 "실전 Forward" 증거가 아니므로 ready=false.
 *  - costs.json 해시가 사람 승인 이력에 없으면 ready=false.
 *
 * 사용
 *   node scripts/build-paper-forward-evidence.js [--json] [--market <id>]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  COST_PROVENANCE_PATH,
  COST_TABLE_PATH,
  SHADOW_SOURCES,
  loadCostProvenance,
  loadCostTable,
  verifyCostProvenance,
} from "./lib/auto-dev/trading-gate.js";

export const EVIDENCE_DIR = "docs/research-loop/paper-forward";
export const EVIDENCE_SCHEMA = "paper-forward-evidence-v1";

const HERE = dirname(fileURLToPath(import.meta.url));
const LAB_ROOT = resolve(HERE, "..");

const finite = (value) => {
  // null/undefined/"" 는 0 이 아니라 "값 없음"이다(Number(null) === 0 함정 방지).
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

function ledgerPathFor(marketKey) {
  const source = SHADOW_SOURCES[marketKey];
  return source ? join(source.dir, "paper-ledger.jsonl") : null;
}

/**
 * 원장 한 줄 = 실현된 1건(진입→청산) 기록.
 * @returns {{status:string, ready:boolean, blockers:string[], ledger:object, realized:object}}
 */
export function summarizeLedger({ marketKey, rows, costApproved }) {
  const entries = rows.length;
  const withNet = rows.filter((row) => finite(row?.netBps) !== null).length;
  const shadowOnly = rows.filter((row) => row.shadowOnly === true).length;
  const missingCost = rows.filter((row) => {
    const cost = finite(row?.costBps);
    return cost === null || cost <= 0;
  }).length;
  const slipAnomalies = rows.filter((row) => row.slipAnomaly === true).length;
  const nets = rows.map((row) => finite(row?.netBps)).filter((value) => value !== null);

  let equity = 0;
  let peak = 0;
  let mdd = 0;
  for (const net of nets) {
    equity += net;
    peak = Math.max(peak, equity);
    mdd = Math.min(mdd, equity - peak);
  }

  const realized = {
    entries: nets.length,
    meanNetBps: nets.length ? Number((nets.reduce((a, b) => a + b, 0) / nets.length).toFixed(2)) : null,
    winRate: nets.length ? Number((nets.filter((v) => v > 0).length / nets.length).toFixed(4)) : null,
    pnlBps: nets.length ? Number(equity.toFixed(2)) : null,
    mddBps: nets.length ? Number(mdd.toFixed(2)) : null,
  };

  const blockers = [];
  if (entries === 0) blockers.push("paper_ledger_absent");
  if (entries > 0 && withNet !== entries) blockers.push(`paper_ledger_missing_net_pnl:${entries - withNet}/${entries}`);
  if (missingCost > 0) blockers.push(`paper_ledger_missing_cost_bps:${missingCost}/${entries}`);
  if (shadowOnly > 0) blockers.push(`shadow_only_ledger_not_forward:${shadowOnly}/${entries}`);
  if (costApproved === false) blockers.push("cost_table_unapproved");

  const status = entries === 0
    ? "ABSENT"
    : blockers.length > 0
      ? (shadowOnly > 0 ? "SHADOW_ONLY" : "INSUFFICIENT")
      : "READY";

  return {
    status,
    ready: status === "READY",
    blockers,
    ledger: { entries, withNet, shadowOnly, missingCost, slipAnomalies },
    realized,
  };
}

export function buildPaperForwardEvidence({ labRoot = LAB_ROOT, marketKey, generatedAt = new Date().toISOString(), ledgerPath = ledgerPathFor(marketKey) }) {
  const costTable = loadCostTable(labRoot);
  const provenance = loadCostProvenance(labRoot);
  const costCheck = verifyCostProvenance({ costTable, provenance });
  const marketCost = costTable.markets?.[marketKey] ?? null;

  let rows = [];
  let readError = null;
  if (ledgerPath && existsSync(ledgerPath)) {
    try {
      rows = readFileSync(ledgerPath, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .map((line) => {
          try { return JSON.parse(line); } catch { return null; }
        })
        .filter((row) => row && typeof row === "object");
    } catch (error) {
      readError = String(error?.message ?? error).slice(0, 200);
    }
  }

  const summary = summarizeLedger({ marketKey, rows, costApproved: costCheck.ok });
  const blockers = [...summary.blockers];
  if (!marketCost) blockers.push(`cost_market_missing:${marketKey}`);
  if (readError) blockers.push(`paper_ledger_unreadable:${readError}`);

  return {
    schema: EVIDENCE_SCHEMA,
    market: marketKey,
    generatedAt,
    status: blockers.includes("paper_ledger_absent") ? "ABSENT" : summary.status,
    ready: summary.ready && blockers.length === 0,
    blockers,
    ledger: {
      path: ledgerPath ? ledgerPath.replace(/^\/opt\/stock-app\/ops\//, "ops/") : null,
      exists: Boolean(ledgerPath && existsSync(ledgerPath)),
      ...summary.ledger,
    },
    realized: summary.realized,
    cost: {
      tablePath: COST_TABLE_PATH,
      sha256: costTable.sha256,
      approved: costCheck.ok,
      approvedAt: costCheck.approvedAt ?? null,
      roundTripBps: marketCost?.roundTripBps ?? null,
      components: marketCost?.components ?? null,
    },
    provenancePath: COST_PROVENANCE_PATH,
    sourceNote: "paper-ledger.jsonl (ops shadow 원장) 집계 — 새 시뮬레이션 없음",
  };
}

export function writePaperForwardEvidence({ labRoot = LAB_ROOT, marketKey, generatedAt, ledgerPath } = {}) {
  const evidence = buildPaperForwardEvidence({ labRoot, marketKey, generatedAt, ledgerPath });
  const abs = resolve(labRoot, EVIDENCE_DIR, `${marketKey}.json`);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(evidence, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
  return { evidence, path: `${EVIDENCE_DIR}/${marketKey}.json` };
}

export function sha256Of(path) {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const asJson = argv.includes("--json");
  const marketArg = argv.indexOf("--market");
  const only = marketArg >= 0 ? argv[marketArg + 1] : null;
  const markets = only ? [only] : Object.keys(SHADOW_SOURCES);
  const written = markets.map((marketKey) => writePaperForwardEvidence({ marketKey }));
  if (asJson) {
    process.stdout.write(`${JSON.stringify(written.map((w) => w.evidence), null, 2)}\n`);
    return;
  }
  for (const { evidence, path } of written) {
    process.stdout.write(`${evidence.market.padEnd(18)} status=${evidence.status.padEnd(12)} ready=${String(evidence.ready).padEnd(5)} entries=${evidence.ledger.entries} ${evidence.blockers.length ? `blockers=${evidence.blockers.join(",")}` : ""} -> ${path}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

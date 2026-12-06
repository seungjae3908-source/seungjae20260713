/**
 * Paper Forward 산출물 생성기 + 게이트 연결 회귀 테스트.
 *
 * 증명 대상: shadow 원장 → docs/research-loop/paper-forward/<market>.json →
 *           trading-gate.loadPaperForward() → decidePromotionState(PROMOTED) 경로.
 * 모든 fixture 는 임시 디렉터리에서 만들고 실제 원장/게이트 정책은 건드리지 않는다.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildPaperForwardEvidence,
  summarizeLedger,
  writePaperForwardEvidence,
} from "../scripts/build-paper-forward-evidence.js";
import {
  DEFAULT_GATE_POLICY,
  decidePromotionState,
  loadPaperForward,
} from "../scripts/lib/auto-dev/trading-gate.js";

const LAB_ROOT = new URL("..", import.meta.url).pathname;

function tempLab() {
  const root = mkdtempSync(join(tmpdir(), "paper-evidence-lab-"));
  mkdirSync(join(root, "docs/research-loop"), { recursive: true });
  copyFileSync(join(LAB_ROOT, "docs/research-loop/costs.json"), join(root, "docs/research-loop/costs.json"));
  copyFileSync(join(LAB_ROOT, "docs/research-loop/cost-table-approvals.jsonl"), join(root, "docs/research-loop/cost-table-approvals.jsonl"));
  return root;
}

function ledgerRows({ count = 12, shadowOnly = false, net = 40, cost = 6 } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    market: "us-stock-1d",
    symbol: "aapl",
    barAt: `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
    pred: "bullish",
    prob: 0.6,
    realizedMoveBps: net + cost,
    costBps: cost,
    netBps: net,
    slippageBps: 2,
    recordedAt: "2026-11-30T00:00:00.000Z",
    ...(shadowOnly ? { shadowOnly: true } : {}),
  }));
}

/* -------------------------- summarizeLedger -------------------------- */

test("원장 없음 → ABSENT/ready=false (0 으로 채우지 않음)", () => {
  const summary = summarizeLedger({ marketKey: "us-stock-1d", rows: [], costApproved: true });
  assert.equal(summary.status, "ABSENT");
  assert.equal(summary.ready, false);
  assert.deepEqual(summary.blockers, ["paper_ledger_absent"]);
  assert.equal(summary.realized.meanNetBps, null);
});

test("shadowOnly 원장은 실전 Forward 증거가 아니다 → SHADOW_ONLY", () => {
  const summary = summarizeLedger({ marketKey: "us-stock-1d", rows: ledgerRows({ shadowOnly: true }), costApproved: true });
  assert.equal(summary.status, "SHADOW_ONLY");
  assert.equal(summary.ready, false);
  assert.ok(summary.blockers.some((b) => b.startsWith("shadow_only_ledger_not_forward")));
  assert.equal(summary.realized.entries, 12);
});

test("netBps 누락/비용 누락 → INSUFFICIENT", () => {
  const rows = ledgerRows({ count: 4 });
  rows[0] = { ...rows[0], netBps: null };
  rows[1] = { ...rows[1], costBps: 0 };
  const summary = summarizeLedger({ marketKey: "us-stock-1d", rows, costApproved: true });
  assert.equal(summary.status, "INSUFFICIENT");
  assert.ok(summary.blockers.some((b) => b.startsWith("paper_ledger_missing_net_pnl")));
  assert.ok(summary.blockers.some((b) => b.startsWith("paper_ledger_missing_cost_bps")));
});

test("실전 원장 + 비용 반영 + 승인된 비용표 → READY", () => {
  const summary = summarizeLedger({ marketKey: "us-stock-1d", rows: ledgerRows(), costApproved: true });
  assert.equal(summary.status, "READY");
  assert.equal(summary.ready, true);
  assert.equal(summary.blockers.length, 0);
  assert.equal(summary.realized.meanNetBps, 40);
  assert.equal(summary.realized.winRate, 1);
  assert.equal(summary.realized.pnlBps, 480);
});

/* --------------------- 파일 생성 → 게이트 판독 연결 --------------------- */

test("생성된 산출물을 게이트가 읽어 VERIFIED/PROMOTED 까지 도달한다", () => {
  const labRoot = tempLab();
  const stateDir = join(labRoot, "ops/state");
  mkdirSync(stateDir, { recursive: true });
  const ledgerPath = join(stateDir, "paper-ledger.jsonl");
  writeFileSync(ledgerPath, `${ledgerRows().map((row) => JSON.stringify(row)).join("\n")}\n`);

  const { evidence } = writePaperForwardEvidence({ labRoot, marketKey: "us-stock-1d", ledgerPath });
  assert.equal(evidence.status, "READY");
  assert.equal(evidence.ready, true);
  assert.equal(evidence.cost.approved, true);

  const paper = loadPaperForward({ labRoot, marketKey: "us-stock-1d", source: { dir: stateDir, longOnly: true } });
  assert.equal(paper.status, "VERIFIED");
  assert.equal(paper.verified, true);
  assert.deepEqual(paper.blockers, []);
  assert.equal(paper.evidencePresent, true);

  const trading = { verdict: "pass", blockers: [], failReasons: [] };
  const decision = decidePromotionState({ ml: { pass: true, aborted: false }, trading, paper, policy: DEFAULT_GATE_POLICY });
  assert.equal(decision.state, "PROMOTED");
});

test("shadowOnly 원장 산출물은 게이트에서 PAPER_CANDIDATE 로만 남는다", () => {
  const labRoot = tempLab();
  const ledgerPath = join(labRoot, "shadow-ledger.jsonl");
  writeFileSync(ledgerPath, `${ledgerRows({ shadowOnly: true }).map((row) => JSON.stringify(row)).join("\n")}\n`);
  writePaperForwardEvidence({ labRoot, marketKey: "us-stock-1d", ledgerPath });

  const paper = loadPaperForward({ labRoot, marketKey: "us-stock-1d", source: { dir: labRoot, longOnly: true } });
  assert.equal(paper.verified, false);
  assert.equal(paper.evidencePresent, true);
  const decision = decidePromotionState({ ml: { pass: true, aborted: false }, trading: { verdict: "pass", blockers: [], failReasons: [] }, paper, policy: DEFAULT_GATE_POLICY });
  assert.equal(decision.state, "PAPER_CANDIDATE");
});

test("원장이 없는 시장의 산출물은 PAPER_PENDING (다른 시장 파일을 증거로 오인하지 않음)", () => {
  const labRoot = tempLab();
  const written = writePaperForwardEvidence({ labRoot, marketKey: "kr-stock-1d", ledgerPath: join(labRoot, "missing.jsonl") });
  assert.equal(written.evidence.status, "ABSENT");

  const paper = loadPaperForward({ labRoot, marketKey: "kr-stock-1d", source: { dir: join(labRoot, "empty"), longOnly: true } });
  assert.equal(paper.status, "MISSING");
  assert.equal(paper.evidencePresent, false);
  assert.equal(paper.artifacts.length, 1, "자기 시장 산출물만 본다");
  const decision = decidePromotionState({ ml: { pass: true, aborted: false }, trading: { verdict: "pass", blockers: [], failReasons: [] }, paper, policy: DEFAULT_GATE_POLICY });
  assert.equal(decision.state, "PAPER_PENDING");
});

test("비용표 미승인 해시면 ready=false 로 승격을 막는다", () => {
  const root = mkdtempSync(join(tmpdir(), "paper-evidence-unapproved-"));
  mkdirSync(join(root, "docs/research-loop"), { recursive: true });
  copyFileSync(join(LAB_ROOT, "docs/research-loop/costs.json"), join(root, "docs/research-loop/costs.json"));
  const ledgerPath = join(root, "ledger.jsonl");
  writeFileSync(ledgerPath, `${ledgerRows().map((row) => JSON.stringify(row)).join("\n")}\n`);

  const evidence = buildPaperForwardEvidence({ labRoot: root, marketKey: "us-stock-1d", ledgerPath });
  assert.equal(evidence.cost.approved, false);
  assert.equal(evidence.ready, false);
  assert.ok(evidence.blockers.includes("cost_table_unapproved"));
});

test("다른 목적의 JSON(성과 원장 아님)은 승격 증거로 오인되지 않는다", () => {
  const labRoot = tempLab();
  // run-paper-forward-schedule 계열 검증기는 ready:true 를 "데이터 레인 준비" 의미로 출력한다.
  const dir = join(labRoot, "docs/research-loop/paper-forward");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "us-stock-1d.json"), JSON.stringify({
    contract: { version: "paper-forward-evidence-runtime-v1", scheduleActive: false },
    ready: true,
    lanes: [{ market: "US_STOCK", status: "READY" }],
  }));

  const paper = loadPaperForward({ labRoot, marketKey: "us-stock-1d", source: { dir: join(labRoot, "none"), longOnly: true } });
  assert.equal(paper.verified, false, "스키마가 다르면 verified 아님");
  assert.equal(paper.evidencePresent, false, "성과 증거로 세지 않는다");
  assert.equal(paper.artifacts[0].nonEvidence, true);
  assert.ok(paper.artifacts[0].blockers.some((b) => b.startsWith("unrecognized_evidence_schema")));

  const decision = decidePromotionState({ ml: { pass: true, aborted: false }, trading: { verdict: "pass", blockers: [], failReasons: [] }, paper, policy: DEFAULT_GATE_POLICY });
  assert.equal(decision.state, "PAPER_PENDING");
});

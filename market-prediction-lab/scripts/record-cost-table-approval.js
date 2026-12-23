#!/usr/bin/env node
/**
 * record-cost-table-approval.js — 사람 승인 절차 (operator only).
 *
 * costs.json 은 protected-lock 으로 AI 가 수정할 수 없지만, "사람이 승인한 표"인지
 * 증명하는 기록이 필요하다. 이 스크립트가 현재 costs.json 의 sha256 을 append-only
 * 감사 로그(docs/research-loop/cost-table-approvals.jsonl)에 남긴다.
 * 승격 게이트는 로그에 없는 해시를 ABORT(cost_table_unapproved) 처리한다.
 *
 * usage: node scripts/record-cost-table-approval.js --by "operator name" --note "..."
 */

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const ROOT = process.cwd();
const COSTS = resolve(ROOT, "docs/research-loop/costs.json");
const LOG = resolve(ROOT, "docs/research-loop/cost-table-approvals.jsonl");

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};

if (!existsSync(COSTS)) {
  console.error(JSON.stringify({ ok: false, reason: "costs_json_missing", path: COSTS }));
  process.exit(2);
}

const approvedBy = String(flag("--by", "")).trim();
if (!approvedBy) {
  console.error(JSON.stringify({ ok: false, reason: "approver_required", hint: "pass --by \"name\"" }));
  process.exit(2);
}

const sha256 = createHash("sha256").update(readFileSync(COSTS)).digest("hex");
let existing = [];
if (existsSync(LOG)) {
  existing = readFileSync(LOG, "utf8").split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}
if (existing.some((row) => row.sha256 === sha256)) {
  console.log(JSON.stringify({ ok: true, changed: false, reason: "already_approved", sha256 }));
  process.exit(0);
}

const record = {
  approvedAt: new Date().toISOString(),
  approvedBy,
  sha256,
  note: String(flag("--note", "")).slice(0, 300),
  tablePath: "docs/research-loop/costs.json",
  previousSha256: existing.at(-1)?.sha256 ?? null,
};
mkdirSync(dirname(LOG), { recursive: true });
appendFileSync(LOG, `${JSON.stringify(record)}\n`);
console.log(JSON.stringify({ ok: true, changed: true, ...record }));

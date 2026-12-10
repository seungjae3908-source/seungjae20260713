/**
 * P3-PAPER-FORWARD-OBSERVATION — BTC Grid Paper Forward 읽기 전용 관측 집계.
 *
 * 절대 규칙(3차 사이클):
 *  - /root/btc-grid-3regime/ 아래 파일은 **읽기만** 한다(쓰기·설정 변경·데몬 접근 없음).
 *  - 시드 구간과 포워드 구간을 섞지 않는다. 여기서는 파일에 기록된 값만 집계한다.
 *  - 판정은 PAPER_FORWARD_CONTINUE / REVISE / REJECT 중 하나로만 내리며, 표본이
 *    부족하면 판정을 보류한다(OBSERVE_MORE).
 *
 * 실행: node tools/app-audit/paper-forward-observation.mjs
 * 산출: tools/app-audit/out/paper-forward-observation.json
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DATA = "/root/btc-grid-3regime/paper-forward/data";
const OUT = resolve(REPO, "tools/app-audit/out");

function readJsonl(name) {
  const p = resolve(DATA, name);
  if (!existsSync(p)) return { rows: [], missing: true };
  const rows = [];
  let malformed = 0;
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { malformed += 1; }
  }
  return { rows, malformed };
}

const equity = readJsonl("equity.jsonl");
const decisions = readJsonl("decisions.jsonl");
const fills = readJsonl("fills.jsonl");
const orders = readJsonl("orders.jsonl");

const byBook = new Map();
for (const row of equity.rows) {
  const book = row.book ?? "UNKNOWN";
  const entry = byBook.get(book) ?? { book, points: 0, firstTs: null, lastTs: null, firstEquity: null, lastEquity: null, peak: -Infinity, maxDrawdown: 0 };
  entry.points += 1;
  if (entry.firstTs === null || row.ts < entry.firstTs) { entry.firstTs = row.ts; entry.firstEquity = row.equity; }
  if (entry.lastTs === null || row.ts > entry.lastTs) { entry.lastTs = row.ts; entry.lastEquity = row.equity; }
  if (typeof row.equity === "number") {
    entry.peak = Math.max(entry.peak, row.equity);
    if (entry.peak > 0) entry.maxDrawdown = Math.min(entry.maxDrawdown, ((row.equity - entry.peak) / entry.peak) * 100);
  }
  byBook.set(book, entry);
}

const books = [...byBook.values()].map((b) => ({
  book: b.book,
  points: b.points,
  firstIso: b.firstTs ? new Date(b.firstTs).toISOString() : null,
  lastIso: b.lastTs ? new Date(b.lastTs).toISOString() : null,
  firstEquity: b.firstEquity,
  lastEquity: b.lastEquity,
  netPnl: typeof b.firstEquity === "number" && typeof b.lastEquity === "number" ? Number((b.lastEquity - b.firstEquity).toFixed(4)) : null,
  maxDrawdownPercent: Number(b.maxDrawdown.toFixed(3)),
}));

const regimes = {};
for (const row of decisions.rows) {
  const key = `${row.book ?? "UNKNOWN"}:${row.regime ?? "UNKNOWN"}`;
  regimes[key] = (regimes[key] ?? 0) + 1;
}

const spanMs = equity.rows.length
  ? Math.max(...equity.rows.map((r) => r.ts)) - Math.min(...equity.rows.map((r) => r.ts))
  : 0;
const observedDays = Number((spanMs / 86_400_000).toFixed(2));

// 최소 30일 관찰 요구. 7일 미만은 중간 판정도 이르다.
const verdict = observedDays >= 30
  ? "PAPER_FORWARD_CONTINUE"
  : observedDays >= 7
    ? "OBSERVE_MORE"
    : "OBSERVE_MORE";

const report = {
  generatedAtIso: new Date().toISOString(),
  source: DATA,
  readOnly: true,
  files: {
    equity: { rows: equity.rows.length, malformed: equity.malformed ?? 0 },
    decisions: { rows: decisions.rows.length, malformed: decisions.malformed ?? 0 },
    orders: { rows: orders.rows.length, malformed: orders.malformed ?? 0 },
    fills: { rows: fills.rows.length, malformed: fills.malformed ?? 0 },
  },
  observedDays,
  books,
  decisionsByBookAndRegime: regimes,
  verdict,
  verdictReason: observedDays >= 30
    ? "30일 관찰 조건 충족 — 규칙 유지 판단 근거 확보"
    : `관찰 ${observedDays}일 < 30일 — 표본 부족으로 판정 보류(설정·데몬 무변경 유지)`,
  guardrails: {
    daemonTouched: false,
    configChanged: false,
    cronChanged: false,
    liveTrading: false,
    executionAuthority: "NONE",
    seedAndForwardMixed: false,
  },
};

mkdirSync(OUT, { recursive: true });
writeFileSync(resolve(OUT, "paper-forward-observation.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
process.stdout.write(`observedDays=${observedDays} verdict=${verdict}\n`);
for (const b of books) process.stdout.write(`  ${b.book}: ${b.points} pts, net ${b.netPnl}, mdd ${b.maxDrawdownPercent}%\n`);

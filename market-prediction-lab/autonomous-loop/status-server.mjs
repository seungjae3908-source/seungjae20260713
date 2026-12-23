/**
 * P1-1 — 자율 연구 루프 상태 조회 API (읽기 전용, 로컬 전용)
 *
 * 설계 원칙
 *  - 운영 앱(api-server) 코드를 건드리지 않는다 → 배포 리스크 0.
 *  - 127.0.0.1 에만 바인딩하고, 화이트리스트 필드만 노출한다(경로·환경변수·시크릿 비노출).
 *  - 쓰기/실행 엔드포인트 없음. 조회만 가능하다.
 *
 * 실행: node status-server.mjs [--port 18111]
 *   GET /health          → {ok:true}
 *   GET /status          → 현재 상태 + 다음 실행 예정
 *   GET /history?limit=  → 최근 실행 이력(최대 50)
 *   GET /hypotheses      → 가설 큐(시도 여부 포함)
 */
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { readJsonFile, inspectLedger, summarizeLedgerIntegrity, dedupeKeyOf, DEFAULT_DIR } from "./loop.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const portArg = process.argv.indexOf("--port");
const PORT = portArg >= 0 ? Number(process.argv[portArg + 1]) : 18111;
const DIR = process.env.AUTO_LOOP_DIR ? resolve(process.env.AUTO_LOOP_DIR) : resolve(HERE, "state");

const statePath = resolve(DIR, "loop-state.json");
const historyPath = resolve(DIR, "history.jsonl");
const hypothesesPath = resolve(DIR, "hypotheses.json");

function ledgerCounts(history) {
  return {
    ledgerRows: history.length,
    distinctHypotheses: new Set(history.map((row) => row.hypothesisId).filter(Boolean)).size,
    accepted: history.filter((r) => r.outcome === "ACCEPT").length,
    rejected: history.filter((r) => r.outcome === "REJECT").length,
    skippedDuplicate: history.filter((r) => r.outcome === "SKIPPED_DUPLICATE").length,
    errors: history.filter((r) => r.outcome === "ERROR").length,
  };
}

/**
 * 보고서 단계의 상태 요약. 손상된 원장/상태를 "0건"으로 표시하지 않는다.
 * dir 를 인자로 받아 테스트에서 임시 디렉터리를 대조할 수 있다.
 */
export function buildPublicState(dir = DIR) {
  const statePath = resolve(dir, "loop-state.json");
  const historyPath = resolve(dir, "history.jsonl");
  const hypothesesPath = resolve(dir, "hypotheses.json");
  const ledgerReport = inspectLedger(historyPath);
  const ledgerIntegrity = summarizeLedgerIntegrity(ledgerReport);
  const history = ledgerReport.rows;
  const state = readJsonFile(statePath, null);
  if (!state) {
    // 상태 파일이 없거나 손상됐어도 원장에 실험이 있으면 "이력 없음"으로 위장하지 않는다.
    if (ledgerIntegrity.exists && history.length > 0) {
      return {
        ok: true,
        status: "STATE_UNAVAILABLE",
        message: `상태 파일이 없거나 손상되었습니다. 원장에는 ${history.length}건의 실험이 있으므로 정상(0건)으로 간주하지 않습니다.`,
        ledgerIntegrity,
        counts: ledgerCounts(history),
        integrityStatus: ledgerIntegrity.ok ? "STATE_UNAVAILABLE" : "LEDGER_CORRUPT",
        executionAuthority: "NONE",
        liveTrading: false,
        promoted: false,
      };
    }
    return {
      ok: true,
      state: "NO_STATE",
      message: "아직 실행 이력이 없습니다. `node loop.mjs --max-cycles N` 으로 시작하세요.",
      ledgerIntegrity,
      executionAuthority: "NONE",
      liveTrading: false,
      promoted: false,
    };
  }
  const attempted = new Set(state.attemptedIds ?? []);
  const registry = readJsonFile(hypothesesPath, []);
  const next = registry.find((h) => h.id === state.nextHypothesisId) ?? null;
  const ledgerHypotheses = new Set(history.map((row) => row.hypothesisId).filter(Boolean));
  const ledgerFailures = history.filter((r) => !["ACCEPT", "SKIPPED_DUPLICATE"].includes(r.outcome)).length;
  return {
    ok: true,
    status: state.status,
    stopReason: state.stopReason ?? null,
    cycle: state.cycle,
    failures: state.failures,
    elapsedMs: Math.round(state.elapsedMs ?? 0),
    lastOutcome: state.lastOutcome ?? null,
    currentHypothesisId: state.currentHypothesisId ?? null,
    next: next
      ? {
          hypothesisId: next.id,
          dedupeKey: dedupeKeyOf(next),
          executor: next.executor ?? "smoke-trend",
          window: {
            fromIso: new Date(next.window.from).toISOString(),
            toIso: new Date(next.window.to).toISOString(),
          },
          alreadyAttempted: attempted.has(next.id),
        }
      : null,
    nextRunAtIso: state.nextRunAtIso ?? null,
    counts: {
      hypotheses: registry.length,
      attempted: attempted.size,
      ...ledgerCounts(history),
    },
    ledgerIntegrity,
    integrityStatus: ledgerIntegrity.ok ? "OK" : "LEDGER_INTEGRITY_WARNING",
    integrity: {
      ledger: ledgerIntegrity,
      failuresMatchLedger: state.failures === ledgerFailures,
      ledgerFailures,
      ledgerHypothesesMissingFromAttemptedIds: [...ledgerHypotheses].filter((id) => !attempted.has(id)),
      attemptedIdsNotInLedger: [...attempted].filter((id) => !ledgerHypotheses.has(id)),
    },
    guardrails: {
      executionAuthority: "NONE",
      liveTrading: false,
      promoted: false,
      virginHoldoutSealed: true,
      oneHourResearchHold: true,
    },
  };
}

const send = (res, code, body) => {
  const payload = `${JSON.stringify(body)}\n`;
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(payload);
};

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method !== "GET") return send(res, 405, { ok: false, error: "READ_ONLY_SURFACE" });
  if (url.pathname === "/health") return send(res, 200, { ok: true, service: "autonomous-loop-status", readOnly: true });
  if (url.pathname === "/status") return send(res, 200, buildPublicState());
  if (url.pathname === "/history") {
    const limit = Math.max(1, Math.min(50, Number(url.searchParams.get("limit") ?? 20) || 20));
    const ledgerReport = inspectLedger(historyPath);
    const rows = ledgerReport.rows.slice(-limit).map((row) => ({
      tsIso: row.tsIso,
      cycle: row.cycle,
      hypothesisId: row.hypothesisId,
      outcome: row.outcome,
      reason: row.reason ?? null,
      metrics: row.metrics ?? null,
      promoted: false,
      executionAuthority: "NONE",
    }));
    return send(res, 200, {
      ok: true,
      count: rows.length,
      rows,
      ledgerIntegrity: summarizeLedgerIntegrity(ledgerReport),
    });
  }
  if (url.pathname === "/hypotheses") {
    const registry = readJsonFile(hypothesesPath, []);
    const attempted = new Set(readJsonFile(resolve(DIR, "loop-state.json"), {})?.attemptedIds ?? []);
    return send(res, 200, {
      ok: true,
      count: registry.length,
      hypotheses: registry.map((h) => ({ id: h.id, executor: h.executor ?? "smoke-trend", dedupeKey: dedupeKeyOf(h), attempted: attempted.has(h.id) })),
    });
  }
  return send(res, 404, { ok: false, error: "NOT_FOUND" });
});

if (process.argv[1] && process.argv[1].endsWith("status-server.mjs")) {
  server.listen(PORT, "127.0.0.1", () => {
    process.stdout.write(`autonomous-loop status API on http://127.0.0.1:${PORT} (read-only, dir=${existsSync(DIR) ? "present" : "missing"})\n`);
  });
}

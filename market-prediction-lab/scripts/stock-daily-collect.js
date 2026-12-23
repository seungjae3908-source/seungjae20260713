#!/usr/bin/env node
/**
 * 일봉 수집 cron 래퍼 — 로깅/신선도/exit code 보강.
 *
 * 왜 필요한가(실측 2026-12-01):
 *  - logs/stock-{us,kr}-daily.log 에는 dataset 별 JSON 과 최종 리포트 JSON 만 쌓여서
 *    "언제 시작/종료했는지, 어느 마켓인지, exit code 가 무엇인지, 데이터가 최신인지"를
 *    로그만으로 알 수 없었다.
 *  - run-stock-market-suite.js 는 dataset 의 lastTimestamp 를 기록하지만 현재 시각과
 *    비교하지 않아, 오래된 봉을 받아도 status:"pass" 로 남을 수 있었다.
 *  - run-stock-market-suite.js 는 보호 파일(protected-manifest 40개)이라 수정하지 않고,
 *    이 래퍼가 자식 프로세스로 실행한 뒤 로그/판정만 덧붙인다(코드 무변경).
 *
 * usage:
 *   node scripts/stock-daily-collect.js --group us-stock-1d [--tolerance-hours 96]
 *
 * exit code:
 *   0  수집·학습 성공 + 데이터 FRESH
 *   1  수집/학습 실패 (자식 프로세스 exit code 그대로 전달)
 *   2  성공했지만 마지막 봉이 오래됨(STALE) → 운영자 확인 필요
 *   3  실행/리포트 파일 문제(리포트 없음/파싱 불가) — "성공"으로 처리하지 않음
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateReportFreshness, isSessionOpen } from "./lib/stock-daily/freshness.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const GROUPS = Object.freeze({
  "us-stock-1d": Object.freeze({
    market: "US_STOCK",
    outputRoot: "live-stock-market-suite/us-stock-1d",
    reportPath: "docs/stock-market-suite-result.us-stock-1d.json",
    candidateRoot: "docs/stock-candidate-models/us-stock-1d",
  }),
  "kr-stock-1d": Object.freeze({
    market: "KR_STOCK",
    outputRoot: "live-stock-market-suite/kr-stock-1d",
    reportPath: "docs/stock-market-suite-result.kr-stock-1d.json",
    candidateRoot: "docs/stock-candidate-models/kr-stock-1d",
  }),
});

function parseArgs(argv) {
  const args = { group: null, toleranceHours: 96, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--group") args.group = argv[++i] ?? null;
    else if (token.startsWith("--group=")) args.group = token.slice("--group=".length);
    else if (token === "--tolerance-hours") args.toleranceHours = Number(argv[++i]);
    else if (token.startsWith("--tolerance-hours=")) args.toleranceHours = Number(token.split("=")[1]);
    else if (token === "--dry-run") args.dryRun = true;
  }
  if (!Number.isFinite(args.toleranceHours) || args.toleranceHours <= 0) args.toleranceHours = 96;
  return args;
}

function isoKst(ms) {
  // cron/CRON_TZ 가 UTC 로 평가되므로 로그에는 UTC 와 KST 를 함께 남긴다.
  const shifted = new Date(ms + 9 * 60 * 60 * 1000);
  return `${shifted.toISOString().replace("Z", "")}+09:00`;
}

function log(event, payload = {}) {
  const at = new Date();
  const line = {
    event,
    at: at.toISOString(),
    atKst: isoKst(at.getTime()),
    ...payload,
  };
  console.log(`[stock-daily] ${JSON.stringify(line)}`);
}

function readReport(reportPath) {
  try {
    return { report: JSON.parse(fs.readFileSync(reportPath, "utf8")), error: null };
  } catch (error) {
    return { report: null, error };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();
  const group = args.group;
  const config = GROUPS[group];
  if (!config) {
    log("error", { code: "UNKNOWN_GROUP", group, known: Object.keys(GROUPS) });
    process.exitCode = 3;
    return;
  }

  const reportAbs = path.resolve(ROOT, config.reportPath);
  const sessionOpen = isSessionOpen({ market: config.market, atMs: startedAt });
  log("start", {
    group,
    market: config.market,
    reportPath: config.reportPath,
    pid: process.pid,
    toleranceHours: args.toleranceHours,
    sessionOpen,
    dryRun: args.dryRun,
  });
  if (sessionOpen === true) {
    log("warning", {
      code: "collection_during_open_session",
      market: config.market,
      note: "정규장 진행 중 수집 — 마지막 일봉이 미완성일 수 있음",
    });
  }

  const suitePath = path.resolve(ROOT, "scripts/run-stock-market-suite.js");
  const childArgs = [
    suitePath,
    config.outputRoot,
    config.reportPath,
    config.candidateRoot,
  ];
  const commandLine = `MPL_SUITE_GROUPS=${group} node ${path.relative(ROOT, suitePath)} ${config.outputRoot} ${config.reportPath} ${config.candidateRoot}`;

  let childExit = 0;
  if (!args.dryRun) {
    childExit = await new Promise((resolve) => {
      const child = spawn(process.execPath, childArgs, {
        cwd: ROOT,
        env: { ...process.env, MPL_SUITE_GROUPS: group },
        stdio: "inherit",
      });
      child.on("error", (error) => {
        log("error", { code: "SPAWN_FAILED", message: String(error?.message ?? error) });
        resolve(3);
      });
      child.on("close", (code, signal) => resolve(Number.isFinite(code) ? code : (signal ? 1 : 3)));
    });
  } else {
    log("skip", { reason: "dry_run", commandLine });
  }

  const observedAt = Date.now();
  const { report, error } = readReport(reportAbs);
  const freshness = evaluateReportFreshness({
    report: report ?? {},
    observedAt,
    toleranceHours: args.toleranceHours,
  });

  log("end", {
    group,
    market: config.market,
    commandLine,
    exitCode: childExit,
    durationMs: observedAt - startedAt,
    suiteStatus: report?.status ?? null,
    datasetCount: report?.datasets?.length ?? 0,
    failedDatasetCount: (report?.datasets ?? []).filter((row) => row?.status !== "pass").length,
    modelStatuses: Object.fromEntries(
      Object.entries(report?.models ?? {}).map(([name, value]) => [name, value?.status ?? null]),
    ),
    reportReadError: error ? String(error.message ?? error) : null,
    freshness: {
      status: freshness.status,
      oldestAgeHours: freshness.oldestAgeHours,
      toleranceHours: freshness.toleranceHours,
      staleDatasetIds: freshness.staleDatasetIds,
      unknownDatasetIds: freshness.unknownDatasetIds,
      lastBarAts: freshness.datasets.map((row) => ({
        id: row.id,
        lastBarAt: row.lastBarAt ? new Date(row.lastBarAt).toISOString() : null,
        ageHours: row.ageHours,
        status: row.status,
      })),
    },
  });

  if (childExit !== 0) process.exitCode = childExit;
  else if (!report) process.exitCode = 3;
  else if (freshness.status === "STALE") process.exitCode = 2;
  else if (freshness.status === "UNKNOWN") process.exitCode = 3;
  else process.exitCode = 0;
}

main().catch((error) => {
  log("error", { code: "UNHANDLED", message: String(error?.message ?? error), stack: String(error?.stack ?? "").split("\n").slice(0, 6) });
  process.exitCode = 1;
});

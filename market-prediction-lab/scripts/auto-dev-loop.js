#!/usr/bin/env node
/**
 * auto-dev-loop.js — unattended research/feature improvement loop.
 *
 * One cycle:
 *   1. Guard   : verify every grader/evaluator is byte-identical to the manifest.
 *   2. Recall  : read history.jsonl -> Failure Memory block.
 *   3. Propose : Gemini (free) -> Groq (free) fallback, deterministic parsing.
 *   4. Apply   : latest-cycle.json + apply-hypothesis-params.js (params)
 *                and, if a validated code block came back, src/features/auto-features.js.
 *   5. Grade   : npm run check -> npm run test:temporal -> target research suite
 *                (+ offline shadow feature gate for code changes).
 *   6. Promote : auto-dev commit + last-good refresh.
 *      Rollback: restore the exact pre-cycle auto-features.js + last-good params,
 *                record the reason in history.jsonl, exit non-zero.
 *
 * Hard rules enforced here:
 *   - The ONLY writable source file is src/features/auto-features.js.
 *   - Signal scanners (sig-*, watch_*_signals.mjs) and live trading paths are
 *     never read or written by this pipeline.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  loadProviderEnv,
  providerAvailability,
  routeDualAi,
  parseHypothesisPayload,
  pickCandidateCode,
  staticValidateCandidate,
  dynamicValidateCandidate,
} from "./lib/auto-dev/dual-ai-router.js";
import { readHistory, summarizeFailureMemory, hypothesisSignature } from "./lib/auto-dev/failure-memory.js";
import {
  MUTABLE_PATHS,
  assertMutablePath,
  computeManifest,
  verifyProtectedIntegrity,
  writeManifest,
} from "./lib/auto-dev/protected-lock.js";
import {
  DEFAULT_TARGET,
  resolveTarget,
  readTargetMetrics,
  readSuiteStatus,
  loadBaselineMetrics,
  judgeSuiteOutcome,
  judgeSuiteOutcomeRelative,
  buildBaselineRecord,
  resultPathCandidates,
  describeSuiteCommand,
  readTrainedFeatureOrder,
  BASELINE_METRICS_RELATIVE_PATH,
  OBSERVED_METRICS_RELATIVE_PATH,
} from "./lib/auto-dev/suite-gate.js";
import { evaluateAutoFeatures } from "./lib/auto-dev/shadow-feature-eval.js";
import { estimateEconomics, extractMetricsNode, loadCostConfig, resolveMarketCost } from "./lib/auto-dev/cost-model.js";
import {
  LEGACY_PROMOTED_FEATURE_RELATIVE_PATH,
  normalizeMarket,
  promotedPathFor,
  revertedDirFor,
} from "../src/features/auto-feature-plan.js";

const MUTABLE_FEATURE_FILE = MUTABLE_PATHS[0];
const LOOP_DIR = "docs/research-loop";
const HISTORY_PATH = `${LOOP_DIR}/history.jsonl`;
const CYCLE_PATH = `${LOOP_DIR}/latest-cycle.json`;
const ACTIVE_PARAMS_PATH = `${LOOP_DIR}/active-params.json`;
const LAST_GOOD_PARAMS_PATH = `${LOOP_DIR}/last-good-params.json`;
const MANIFEST_PATH = `${LOOP_DIR}/protected-manifest.json`;

/* Stage-2 promoted-feature isolation --------------------------------
 * Each market owns its promoted module (docs/research-loop/auto-features/
 * {market}.last-good.js). The pre-stage-2 global file stays on disk as a
 * read-only fallback and is never written again. */
const LEGACY_LAST_GOOD_CODE_PATH = LEGACY_PROMOTED_FEATURE_RELATIVE_PATH;

/** Relative promoted-module path for a target (legacy global if the id is unknown). */
function promotedCodePathRelative(targetId) {
  const market = normalizeMarket(targetId);
  return market ? promotedPathFor(market) : LEGACY_LAST_GOOD_CODE_PATH;
}

function promotedCodePath(labRoot, targetId) {
  return resolve(labRoot, promotedCodePathRelative(targetId));
}

/** Every directory that may hold de-promoted evidence modules. */
function depromotedSearchDirs(labRoot) {
  return [resolve(labRoot, revertedDirFor()), resolve(labRoot, LOOP_DIR)];
}

const REVERTED_FILE_PATTERN = /^auto-features\.reverted-.*\.js$/;

/** Atomic JSON write so two market crons can never leave a truncated file. */
function writeJsonAtomicSync(absPath, value) {
  mkdirSync(dirname(absPath), { recursive: true });
  const temp = `${absPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temp, absPath);
}

const EXIT = Object.freeze({ PASS: 0, ROLLBACK: 1, GUARD: 2, AI_REQUIRED: 3 });

const DETERMINISTIC_HYPOTHESES = Object.freeze({
  "crypto-futures-1h": {
    hypothesis:
      "Balance calibration against class recall on 1h futures: raise l2 modestly (x1.25) so the temperature search stops saturating, keeping accuracy and macroF1 inside tolerance while logLoss/ECE improve.",
    focus: "calibration",
    params: { l2FromMultiplier: 1.25 },
  },
  "spot-upbit-4h": {
    hypothesis:
      "Require rebound confirmation before dampening bullish/bearish logits so spot 4h accuracy and macroF1 do not regress while logLoss still improves.",
    focus: "long_rebound",
    params: {},
  },
  "kr-stock-1d": {
    hypothesis:
      "Pair a causal benchmark-return feature with a volume-spike flow proxy, without future leakage, to lift macroF1 alongside logLoss on KR daily bars.",
    focus: "general",
    params: {},
  },
  "us-stock-1d": {
    hypothesis:
      "Cap the neutral prior during trending regimes to improve bullish/bearish recall together with logLoss on US daily bars.",
    focus: "general",
    params: {},
  },
});

const SYSTEM_PROMPT = [
  "You are the research engineer of a quantitative lab. You only ever propose ONE small, auditable, mechanism-level change per cycle.",
  "Never suggest touching evaluators, backtest scoring, temporal-leak tests, syntax checks or promotion rules.",
  "Never reference future bars or any data that is not already observed at the decision timestamp.",
  "Objectives, in order: (1) logLoss must improve, (2) ECE should improve, (3) accuracy and macroF1 must NOT regress.",
  "Answer with a single compact JSON object and, only when you intend a code change, one ```js fenced block.",
].join(" ");

function userPrompt({ summary, memory, target, historyStats }) {
  return [
    `TARGET (fixed for this cycle): ${target.id}`,
    "",
    "CURRENT MARKET METRICS:",
    summary || "(no suite result files found)",
    "",
    memory.text,
    "",
    "ALLOWED ACTIONS:",
    "A) params only -> {\"target\":\"<id>\",\"hypothesis\":\"...\",\"focus\":\"calibration|general|long_rebound|short_distribution\",\"params\":{\"learningRate\"?:number,\"l2\"?:number,\"epochs\"?:int,\"patience\"?:int,\"maxTemperature\"?:number}}",
    "B) feature code -> same JSON plus \"codeIntent\": true and a ```js block containing a FULL replacement for src/features/auto-features.js",
    "",
    "CODE RULES (a violation means immediate rejection):",
    "- export function deriveAutoFeatures(input) plus export const AUTO_FEATURE_KEYS",
    "- pure and deterministic: no imports, no require, no fs/net/process, no Date/Math.random, no eval, no unbounded loops",
    "- inputs may be missing/NaN/Infinity/strings; treat them as 0",
    "- every returned value must be a finite number with |value| <= 8",
    "- never throw; deriveAutoFeatures must tolerate null",
    "",
    `History stats: ${JSON.stringify(historyStats)}`,
    "Reply with the JSON object first, then the optional code block.",
  ].join("\n");
}

/* ---------------------------------- utils --------------------------------- */

function parseArgs(argv) {
  const args = { target: DEFAULT_TARGET, dryRun: false, code: true, commit: true, suite: true, ai: true, requireAi: false, json: false, maxCycles: 1, baselineMode: "relative", overlay: true, adoptCurrent: true };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--dry-run": args.dryRun = true; break;
      case "--no-code": args.code = false; break;
      case "--code": args.code = true; break;
      case "--no-commit": args.commit = false; break;
      case "--commit": args.commit = true; break;
      case "--run-suite": args.suite = true; break;
      case "--skip-suite": args.suite = false; break;
      case "--no-ai": args.ai = false; break;
      case "--require-ai": args.requireAi = true; break;
      case "--json": args.json = true; break;
      case "--baseline-mode": args.baselineMode = argv[index + 1] ?? args.baselineMode; index += 1; break;
      case "--absolute-baseline": args.baselineMode = "absolute"; break;
      case "--relative-baseline": args.baselineMode = "relative"; break;
      case "--no-overlay": args.overlay = false; break;
      case "--adopt-current": args.adoptCurrent = true; break;
      case "--no-adopt-current": args.adoptCurrent = false; break;
      case "--help": args.help = true; break;
      case "-h": args.help = true; break;
      case "--refresh-manifest": args.refreshManifest = true; break;
      case "--verify-manifest": args.verifyManifestOnly = true; break;
      case "--target": args.target = argv[index + 1] ?? args.target; index += 1; break;
      case "--max-cycles": args.maxCycles = Math.max(1, Number(argv[index + 1] ?? 1) || 1); index += 1; break;
      default:
        if (arg.startsWith("--target=")) args.target = arg.slice(9);
        else if (arg.startsWith("--max-cycles=")) args.maxCycles = Math.max(1, Number(arg.slice(13)) || 1);
        break;
    }
  }
  if (args.dryRun) {
    args.commit = false;
    args.suite = false;
  }
  return args;
}

function runCommand(command, commandArgs, { cwd, timeoutMs = 600_000, env = process.env } = {}) {
  return new Promise((resolveRun) => {
    const startedAt = Date.now();
    const child = spawn(command, commandArgs, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5_000);
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolveRun({ ok: false, status: null, stdout, stderr: `${stderr}\n${error.message}`, durationMs: Date.now() - startedAt, timedOut });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolveRun({ ok: status === 0 && !timedOut, status, stdout, stderr, durationMs: Date.now() - startedAt, timedOut });
    });
  });
}

function tail(text, lines = 12, maxChars = 1500) {
  const sliced = String(text ?? "").trim().split(/\r?\n/).slice(-lines).join("\n");
  return sliced.length > maxChars ? `...${sliced.slice(-maxChars)}` : sliced;
}

async function readJsonIfExists(absPath) {
  if (!existsSync(absPath)) return null;
  try {
    return JSON.parse(await readFile(absPath, "utf8"));
  } catch {
    return null;
  }
}

/** Read a target's suite artifact: canonical per-market file first, legacy shared file second. */
async function readSuiteArtifact(labRoot, target) {
  for (const relative of resultPathCandidates(target)) {
    const data = await readJsonIfExists(resolve(labRoot, relative));
    if (data) return { path: relative, data };
  }
  return { path: target.resultPath, data: null };
}

function appendHistory(labRoot, entry) {
  const absPath = resolve(labRoot, HISTORY_PATH);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, `${JSON.stringify(entry)}\n`, { flag: "a" });
}

function buildCompactSummary(labRoot) {
  const read = (relativePath) => {
    const absPath = resolve(labRoot, relativePath);
    if (!existsSync(absPath)) return null;
    try {
      return JSON.parse(readFileSync(absPath, "utf8"));
    } catch {
      return null;
    }
  };
  const fmt = (metrics) => {
    if (!metrics) return "n/a";
    const part = (key, digits = 3) => (Number.isFinite(Number(metrics[key])) ? Number(metrics[key]).toFixed(digits) : "n/a");
    return `acc=${part("accuracy")} f1=${part("macroF1")} ll=${part("logLoss")} ece=${part("expectedCalibrationError")}`;
  };
  const lines = [];
  const derivatives = read("docs/derivatives-suite-result.json");
  for (const group of ["crypto-futures-15m", "crypto-futures-1h"]) {
    const node = derivatives?.models?.[group];
    if (node) lines.push(`${group.toUpperCase()}: status=${node.status} v2=${fmt(node.v2Test)} reasons=${(node.promotion?.reasons ?? []).join(",") || "none"}`);
  }
  const spot = read("docs/upbit-spot-suite-result.json");
  if (spot) lines.push(`SPOT_UPBIT_4H: status=${spot.status} cand=${fmt(spot.candidateTest)} reasons=${(spot.comparison?.reasons ?? []).join(",") || "none"}`);
  // Stage-2: KR and US stocks may live in separate per-market artifacts. Try the
  // per-market file first and the legacy shared file last, so the AI prompt never
  // looks empty just because the markets were split.
  const stockGroups = ["kr-stock-1d", "us-stock-1d"];
  const stockArtifacts = stockGroups
    .flatMap((group) => resultPathCandidates(resolveTarget(group)).map((relative) => read(relative)))
    .filter(Boolean);
  for (const group of stockGroups) {
    let node = null;
    for (const artifact of stockArtifacts) {
      if (artifact?.models?.[group]) { node = artifact.models[group]; break; }
    }
    if (node) lines.push(`${group.toUpperCase()}: status=${node.status} cand=${fmt(node.candidateTest)} reasons=${(node.comparison?.reasons ?? []).join(",") || "none"}`);
  }
  return lines.join("\n");
}

/* -------------------------------- the cycle ------------------------------- */

async function runCycle({ labRoot, args, cycleIndex }) {
  const target = resolveTarget(args.target);
  if (!target) throw new Error(`unknown --target ${args.target}`);
  const report = {
    cycle: cycleIndex,
    startedAt: new Date().toISOString(),
    dryRun: args.dryRun,
    target: target.id,
    baselineModeLabel: args.baselineMode,
    stages: [],
    guard: null,
    proposal: null,
    code: null,
    gates: {},
    outcome: "unknown",
    reasons: [],
    commits: [],
  };

  /* 1. guard ------------------------------------------------------------- */
  const guard = await verifyProtectedIntegrity(labRoot, { createIfMissing: !args.dryRun });
  report.guard = guard;
  if (!guard.ok) {
    report.outcome = "ABORTED";
    report.reasons.push(guard.reason ?? "protected_files_modified");
    return { report, exitCode: EXIT.GUARD };
  }

  /* 2. recall ------------------------------------------------------------ */
  const historyEntries = await readHistory(resolve(labRoot, HISTORY_PATH));
  const memory = summarizeFailureMemory(historyEntries, { maxRecent: 8 });
  const summary = buildCompactSummary(labRoot);
  const envMap = await loadProviderEnv(labRoot);
  const availability = providerAvailability(envMap);
  report.providers = availability;

  /* 3. propose ----------------------------------------------------------- */
  const prompt = userPrompt({ summary, memory, target, historyStats: memory.stats });
  let routed = { ok: false, provider: null, model: null, text: null, attempts: [], fellBack: true };
  if (args.ai && (availability.gemini || availability.groq)) {
    routed = await routeDualAi({
      envMap,
      prompt,
      system: SYSTEM_PROMPT,
      maxOutputTokens: 1200,
      timeoutMs: 25_000,
      accept: (text) => parseHypothesisPayload(text, { fallbackTarget: target.id }).ok,
    });
  }
  report.ai = { available: availability, ok: routed.ok, provider: routed.provider, model: routed.model, fellBack: routed.fellBack, attempts: routed.attempts };

  let proposal;
  let codeCandidate = null;
  const parsed = routed.ok ? parseHypothesisPayload(routed.text, { fallbackTarget: target.id }) : null;
  if (parsed?.ok) {
    proposal = { ...parsed.payload, source: routed.provider, model: routed.model, warnings: parsed.warnings };
    codeCandidate = args.code ? parsed.code : null;
  } else {
    const fallback = DETERMINISTIC_HYPOTHESES[target.id] ?? DETERMINISTIC_HYPOTHESES[DEFAULT_TARGET];
    proposal = {
      target: target.id,
      hypothesis: fallback.hypothesis,
      focus: fallback.focus,
      params: {},
      codeIntent: false,
      notes: "",
      source: "deterministic-fallback",
      model: null,
      warnings: parsed ? parsed.warnings : ["ai_unavailable_or_unparsable"],
    };
    if (args.requireAi && !routed.ok) {
      report.outcome = "ABORTED";
      report.reasons.push("ai_required_but_unavailable");
      return { report, exitCode: EXIT.AI_REQUIRED };
    }
  }
  report.proposal = { ...proposal };

  /* 4a. code gate (before touching anything) ----------------------------- */
  const originalCode = readFileSync(resolve(labRoot, MUTABLE_FEATURE_FILE), "utf8");
  const originalDigest = createHash("sha256").update(originalCode).digest("hex");
  report.code = { proposed: Boolean(codeCandidate), accepted: false, applied: false, originalDigest, static: null, dynamic: null, shadow: null, reasons: [] };

  if (codeCandidate) {
    const staticVerdict = staticValidateCandidate(codeCandidate.code);
    report.code.static = staticVerdict;
    if (!staticVerdict.ok) {
      report.code.reasons.push(...staticVerdict.reasons);
    } else {
      const stagingDir = args.dryRun ? join(tmpdir(), "auto-dev-staging") : resolve(labRoot, `${LOOP_DIR}/.staging`);
      const dynamicVerdict = await dynamicValidateCandidate(codeCandidate.code, { labRoot, stagingDir });
      report.code.dynamic = dynamicVerdict;
      if (!dynamicVerdict.ok) {
        report.code.reasons.push(...dynamicVerdict.reasons);
      } else {
        // Score the candidate in isolation using the real training stack.
        const stagingFile = resolve(stagingDir, "candidate-auto-features.mjs");
        mkdirSync(dirname(stagingFile), { recursive: true });
        writeFileSync(stagingFile, codeCandidate.code, { encoding: "utf8", mode: 0o600 });
        try {
          const shadow = await evaluateAutoFeatures({ modulePath: stagingFile, labRoot });
          report.code.shadow = shadow;
          if (!shadow.promoted) {
            report.code.reasons.push(...(shadow.comparison?.reasons ?? ["shadow_not_promoted"]));
          } else {
            report.code.accepted = true;
          }
        } catch (error) {
          report.code.reasons.push(`shadow_eval_failed:${String(error?.message ?? error).slice(0, 160)}`);
        } finally {
          try { rmSync(stagingFile, { force: true }); } catch { /* best effort */ }
        }
        if (!args.dryRun) {
          try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
        }
      }
    }
  }

  /* 4a-2. adopt the current (already validated) feature module -----------------
   * If the AI proposal was rejected but the on-disk src/features/auto-features.js
   * itself passes the same static/dynamic/shadow gates, promote it as the
   * starting point. This runs BEFORE the gates so the suite in this very cycle
   * trains with the promoted feature set (real integration, not just a snapshot).
   * A module that was already de-promoted for regression is never re-adopted. */
  const targetPromotedPath = promotedCodePath(labRoot, target.id);
  report.code.promotedFeaturePath = promotedCodePathRelative(target.id);
  if (args.adoptCurrent && !report.code.applied && !existsSync(targetPromotedPath)) {
    const currentSource = originalCode;
    const currentHash = createHash("sha256").update(currentSource).digest("hex");
    const alreadyReverted = depromotedSearchDirs(labRoot)
      .filter((dir) => existsSync(dir))
      .flatMap((dir) => readdirSync(dir).filter((name) => REVERTED_FILE_PATTERN.test(name)).map((name) => resolve(dir, name)))
      .some((absPath) => {
        try {
          return createHash("sha256").update(readFileSync(absPath)).digest("hex") === currentHash;
        } catch {
          return false;
        }
      });
    if (alreadyReverted) {
      report.code.adoption = { adopted: false, reason: "previous_regression_blocks_readoption" };
    } else {
      const staticVerdict = staticValidateCandidate(currentSource);
      const dynamicVerdict = staticVerdict.ok
        ? await dynamicValidateCandidate(currentSource, {
          labRoot,
          stagingDir: args.dryRun ? join(tmpdir(), "auto-dev-staging") : resolve(labRoot, `${LOOP_DIR}/.staging`),
        })
        : { ok: false, reasons: staticVerdict.reasons };
      let shadow = null;
      if (dynamicVerdict.ok) {
        try {
          shadow = await evaluateAutoFeatures({ modulePath: resolve(labRoot, MUTABLE_FEATURE_FILE), labRoot });
        } catch (error) {
          shadow = { promoted: false, comparison: { reasons: [`shadow_eval_failed:${String(error?.message ?? error).slice(0, 120)}`] } };
        }
      }
      const adopted = Boolean(staticVerdict.ok && dynamicVerdict.ok && shadow?.promoted);
      report.code.adoption = { adopted, static: staticVerdict, dynamic: dynamicVerdict, shadow };
      if (adopted) {
        if (!args.dryRun) {
          mkdirSync(dirname(targetPromotedPath), { recursive: true });
          copyFileSync(resolve(labRoot, MUTABLE_FEATURE_FILE), targetPromotedPath);
        }
        report.code.adoptedCurrent = true;
        report.code.acceptedKeys = shadow?.keys ?? [];
      } else {
        report.code.reasons.push(...new Set([
          ...(staticVerdict.ok ? [] : staticVerdict.reasons),
          ...(dynamicVerdict.ok ? [] : dynamicVerdict.reasons),
          ...(shadow?.comparison?.reasons ?? []),
        ]));
      }
      if (!args.dryRun) {
        try { rmSync(resolve(labRoot, `${LOOP_DIR}/.staging`), { recursive: true, force: true }); } catch { /* best effort */ }
      }
    }
  }

  /* 4b. write artifacts -------------------------------------------------- */
  const cycleRecord = {
    generatedAt: new Date().toISOString(),
    signalScannersUntouched: true,
    mode: args.dryRun ? "dry-run" : "auto-dev",
    providersAvailable: availability,
    compactSummary: summary,
    failureMemory: { stats: memory.stats, text: memory.text },
    suggestion: {
      source: proposal.source,
      model: proposal.model,
      target: proposal.target,
      hypothesis: proposal.hypothesis,
      focus: proposal.focus,
      params: proposal.params ?? {},
      warnings: proposal.warnings ?? [],
      codeIntent: Boolean(proposal.codeIntent),
      codeAccepted: report.code.accepted,
      codeAdoptedCurrent: Boolean(report.code.adoptedCurrent),
      codeReasons: report.code.reasons,
    },
    gates: {},
  };

  const storedGood = (await loadBaselineMetrics(labRoot))?.[target.id] ?? null;
  const storedObserved = (await readJsonIfExists(resolve(labRoot, OBSERVED_METRICS_RELATIVE_PATH)))?.[target.id] ?? null;
  const preRunSuite = await readSuiteArtifact(labRoot, target);
  const preRunArtifact = readTargetMetrics(preRunSuite.data, target);
  report.preRunArtifactPath = preRunSuite.path;
  const before = storedGood ?? storedObserved ?? (preRunArtifact ? { metrics: preRunArtifact.metrics, status: preRunArtifact.status, reasons: preRunArtifact.reasons } : null);
  report.baselineSource = storedGood ? "last-good" : storedObserved ? "last-observed" : preRunArtifact ? "pre-run-artifact" : "none";

  if (args.dryRun) {
    report.outcome = "DRY_RUN";
    report.reasons.push("dry_run_no_writes");
    report.plannedCycleRecord = cycleRecord;
    return { report, exitCode: EXIT.PASS };
  }

  mkdirSync(resolve(labRoot, LOOP_DIR), { recursive: true });
  await writeFile(resolve(labRoot, CYCLE_PATH), `${JSON.stringify(cycleRecord, null, 2)}\n`, "utf8");

  const applied = await runCommand(process.execPath, ["scripts/apply-hypothesis-params.js", "apply"], { cwd: labRoot, timeoutMs: 60_000 });
  report.apply = { ok: applied.ok, stdout: tail(applied.stdout, 4), stderr: tail(applied.stderr, 6) };
  if (!applied.ok) {
    report.outcome = "ABORTED";
    report.reasons.push("apply_hypothesis_params_failed");
    return { report, exitCode: EXIT.ROLLBACK };
  }

  if (report.code.accepted) {
    assertMutablePath(MUTABLE_FEATURE_FILE);
    await writeFile(resolve(labRoot, MUTABLE_FEATURE_FILE), codeCandidate.code, { encoding: "utf8", mode: 0o644 });
    report.code.applied = true;
  }

  /* 5. gates ------------------------------------------------------------- */
  const gates = {};
  const fail = (stage, details, reasons) => {
    gates[stage] = { ok: false, ...details };
    report.gates = gates;
    report.failedStage = stage;
    report.reasons.push(...reasons);
  };

  const check = await runCommand("npm", ["run", "check"], { cwd: labRoot, timeoutMs: 180_000 });
  gates.check = { ok: check.ok, exitCode: check.status, durationMs: check.durationMs, stdout: tail(check.stdout, 2, 300), stderr: tail(check.stderr, 8) };
  if (!check.ok) fail("check", gates.check, ["syntax_check_failed"]);

  if (!report.failedStage) {
    const temporal = await runCommand("npm", ["run", "test:temporal"], { cwd: labRoot, timeoutMs: 900_000 });
    gates.temporal = { ok: temporal.ok, exitCode: temporal.status, durationMs: temporal.durationMs, stdout: tail(temporal.stdout, 6, 600), stderr: tail(temporal.stderr, 10) };
    if (!temporal.ok) fail("temporal", gates.temporal, ["temporal_test_failed"]);
  }

  if (!report.failedStage && args.suite) {
    // MPL_AUTO_FEATURES=on: the suite must train with the promoted feature set so
    // an accepted code change actually shows up in the model, not just in the record.
    // MPL_MARKET: the overlay must resolve THIS market's promoted features, never
    // another market's (stage-2 isolation).
    const suiteCommand = describeSuiteCommand(target);
    const suiteEnv = {
      ...process.env,
      ...suiteCommand.env,
      ...(args.overlay ? { MPL_AUTO_FEATURES: "on" } : {}),
      MPL_MARKET: target.market ?? target.id,
    };
    const suite = await runCommand(suiteCommand.command, suiteCommand.args, { cwd: labRoot, timeoutMs: target.timeBudgetMs, env: suiteEnv });
    const suiteArtifact = await readSuiteArtifact(labRoot, target);
    const suiteResult = suiteArtifact.data;
    report.suiteArtifactPath = suiteArtifact.path;
    const after = readTargetMetrics(suiteResult, target);
    const judgement = args.baselineMode === "absolute"
      ? judgeSuiteOutcome({ target, before, after, suiteStatus: readSuiteStatus(suiteResult) })
      : judgeSuiteOutcomeRelative({ target, before, after, suiteStatus: readSuiteStatus(suiteResult) });
    report.trainedFeatureOrder = readTrainedFeatureOrder(suiteResult, target);
    gates.suite = {
      ok: suite.ok && judgement.pass,
      script: suiteCommand.kind === "script" ? target.suiteScript : target.npmScript,
      artifactPath: suiteArtifact.path,
      exitCode: suite.status,
      durationMs: suite.durationMs,
      stdout: tail(suite.stdout, 3, 400),
      stderr: tail(suite.stderr, 10),
      judgement,
    };
    if (!suite.ok) fail("suite", gates.suite, ["suite_run_failed"]);
    else if (!judgement.pass) fail("suite", gates.suite, judgement.reasons.length ? judgement.reasons : ["suite_judgement_failed"]);
    report.suiteAfter = after;

    /* Cost-aware OBSERVATION (never a gate) ------------------------------
     * Classification metrics are cost-blind. We publish EV / turnover /
     * NO-TRADE next to them so the operator can see whether an "improvement"
     * could survive fees+slippage. `gating:false` is carried in the payload and
     * nothing below this block reads these numbers for promotion. */
    try {
      const costConfig = loadCostConfig(labRoot);
      const cost = resolveMarketCost(costConfig.config, target.market ?? target.id);
      const metricsNode = extractMetricsNode(suiteResult, target);
      report.economics = estimateEconomics({
        market: target.market ?? target.id,
        metrics: metricsNode,
        cost,
        meta: {
          target: target.id,
          artifact: suiteArtifact.path,
          costConfigPath: costConfig.path,
          costWarnings: costConfig.warnings,
          featureOrderLength: report.trainedFeatureOrder?.length ?? null,
          autoFeatureCount: report.trainedFeatureOrder?.autoFeatures ?? 0,
        },
      });
    } catch (error) {
      report.economics = { available: false, observational: true, gating: false, reason: `economics_failed:${String(error?.message ?? error).slice(0, 100)}` };
    }
  } else if (!report.failedStage && !args.suite) {
    gates.suite = { ok: true, skipped: true, reason: "skip_suite_flag" };
  }
  report.gates = gates;

  // Always remember what we just measured, pass or fail: relative mode compares
  // the next cycle against reality, not against a frozen baseline.
  if (report.suiteAfter?.metrics) {
    const observed = (await readJsonIfExists(resolve(labRoot, OBSERVED_METRICS_RELATIVE_PATH))) ?? {};
    observed[target.id] = {
      updatedAt: new Date().toISOString(),
      metrics: report.suiteAfter.metrics,
      status: report.suiteAfter.status,
      reasons: report.suiteAfter.reasons,
      baselineSource: report.baselineSource,
      featureOrderLength: report.trainedFeatureOrder?.length ?? null,
      autoFeatureCount: report.trainedFeatureOrder?.autoFeatures ?? 0,
      featureKeys: report.trainedFeatureOrder?.keys ?? null,
      economics: report.economics ?? null,
    };
    writeJsonAtomicSync(resolve(labRoot, OBSERVED_METRICS_RELATIVE_PATH), observed);
  }

  /* 5b. guard again: nobody may have edited a protected file ------------- */
  const postGuard = await verifyProtectedIntegrity(labRoot);
  report.postGuard = postGuard;
  if (!postGuard.ok) {
    report.failedStage = "post_guard";
    report.reasons.push(...(postGuard.changed.length ? postGuard.changed.map((file) => `protected_changed:${file}`) : [postGuard.reason ?? "protected_violation"]));
  }

  /* 6. promote / roll back ---------------------------------------------- */
  const currentCode = readFileSync(resolve(labRoot, MUTABLE_FEATURE_FILE), "utf8");
  const currentDigest = createHash("sha256").update(currentCode).digest("hex");

  if (!report.failedStage) {
    const commitParams = await runCommand(process.execPath, ["scripts/apply-hypothesis-params.js", "commit"], { cwd: labRoot, timeoutMs: 30_000 });
    report.lastGoodParams = { ok: commitParams.ok, stderr: tail(commitParams.stderr, 4) };
    if (report.code.applied || currentDigest !== originalDigest) {
      mkdirSync(dirname(targetPromotedPath), { recursive: true });
      copyFileSync(resolve(labRoot, MUTABLE_FEATURE_FILE), targetPromotedPath);
      report.code.promotedFeatureWritten = promotedCodePathRelative(target.id);
    }
    if (report.suiteAfter?.metrics) {
      const baseline = await loadBaselineMetrics(labRoot).catch(() => null) ?? {};
      baseline[target.id] = buildBaselineRecord({
        target,
        after: report.suiteAfter,
        metrics: report.suiteAfter.metrics,
        extra: {
          model: proposal.model,
          source: proposal.source,
          featureOrderLength: report.trainedFeatureOrder?.length ?? null,
          autoFeatureCount: report.trainedFeatureOrder?.autoFeatures ?? 0,
        },
      });
      writeJsonAtomicSync(resolve(labRoot, BASELINE_METRICS_RELATIVE_PATH), baseline);
    }
    report.outcome = "PROMOTED";
  } else {
    if (currentDigest !== originalDigest) {
      await writeFile(resolve(labRoot, MUTABLE_FEATURE_FILE), originalCode, { encoding: "utf8", mode: 0o644 });
      report.code.restored = true;
    }
    // Safety valve: if the failure happened while a *previously promoted* feature
    // set was active in training, de-promote it (keep the file as evidence) so the
    // next cycle starts from the frozen baseline instead of a regressing overlay.
    const overlayWasUsed = (report.trainedFeatureOrder?.autoFeatures ?? 0) > 0;
    const metricRegression = report.reasons.some((reason) => /logLoss|macroF1|accuracy|not_improved/i.test(reason));
    // Attribution guard: only blame the promoted features when the comparison
    // baseline was measured with the same (augmented) feature set. A 15-feature
    // baseline vs a 25-feature run is confounded by live-data drift, so we keep
    // the promotion and record it as inconclusive instead of silently reverting.
    const baselineWasAugmented = (storedGood?.autoFeatureCount ?? 0) > 0 || (storedObserved?.autoFeatureCount ?? 0) > 0;
    if (overlayWasUsed && metricRegression && !baselineWasAugmented) {
      report.reasons.push("overlay_attribution_inconclusive");
      report.depromotionSkipped = true;
    } else if (overlayWasUsed && metricRegression) {
      const promotedPath = targetPromotedPath;
      if (existsSync(promotedPath)) {
        const parked = resolve(labRoot, `${revertedDirFor()}/auto-features.reverted-${Date.now()}.js`);
        try {
          mkdirSync(dirname(parked), { recursive: true });
          renameSync(promotedPath, parked);
          report.depromoted = { from: promotedCodePathRelative(target.id), to: `reverted/auto-features.reverted-${Date.now()}.js` };
          report.reasons.push("promoted_features_regressed_depromoted");
        } catch (error) {
          report.reasons.push(`depromote_failed:${String(error?.message ?? error).slice(0, 80)}`);
        }
      }
    }
    const rollbackParams = await runCommand(process.execPath, ["scripts/apply-hypothesis-params.js", "rollback"], { cwd: labRoot, timeoutMs: 30_000 });
    report.rollback = { params: rollbackParams.ok, codeRestored: Boolean(report.code.restored), depromoted: Boolean(report.depromoted) };
    report.outcome = "ROLLBACK";
  }

  /* 7. record + commit --------------------------------------------------- */
  const entry = {
    ts: new Date().toISOString(),
    gate: report.outcome === "PROMOTED" ? "PASS" : "ROLLBACK",
    mode: "auto-dev",
    target: proposal.target,
    focus: proposal.focus,
    hypothesis: proposal.hypothesis,
    signature: hypothesisSignature({ target: proposal.target, focus: proposal.focus, hypothesis: proposal.hypothesis }),
    model: proposal.model,
    source: proposal.source,
    providerAttempts: routed.attempts,
    failedStage: report.failedStage ?? null,
    reasons: [...new Set(report.reasons)],
    code: {
      proposed: report.code.proposed,
      accepted: report.code.accepted,
      applied: report.code.applied,
      restored: Boolean(report.code.restored),
      adoptedCurrent: Boolean(report.code.adoptedCurrent),
      depromoted: Boolean(report.depromoted),
      shadowFingerprint: report.code.shadow?.fingerprint ?? null,
      adoptionFingerprint: report.code.adoption?.shadow?.fingerprint ?? null,
    },
    featureOrder: report.trainedFeatureOrder ?? null,
    economics: report.economics ?? null,
    baselineSource: report.baselineSource ?? null,
    metrics: report.suiteAfter?.metrics ?? null,
    baseline: before?.metrics ?? null,
    activeParams: await readJsonIfExists(resolve(labRoot, ACTIVE_PARAMS_PATH)),
  };
  appendHistory(labRoot, entry);
  report.historyEntry = entry;

  if (report.outcome === "PROMOTED" && args.commit) {
    const params = entry.activeParams ?? {};
    const message = [
      "auto-dev:",
      `${proposal.target}`,
      `focus=${proposal.focus}`,
      Number.isFinite(Number(params.learningRate)) ? `lr=${params.learningRate}` : null,
      Number.isFinite(Number(params.l2)) ? `l2=${params.l2}` : null,
      Number.isFinite(Number(params.epochs)) ? `epochs=${params.epochs}` : null,
      report.code.applied ? "features=updated" : "features=unchanged",
      report.suiteAfter?.metrics?.logLoss !== undefined ? `ll=${Number(report.suiteAfter.metrics.logLoss).toFixed(4)}` : null,
    ].filter(Boolean).join(" ");

    const files = [MUTABLE_FEATURE_FILE, LOOP_DIR].filter((relative) => existsSync(resolve(labRoot, relative)));
    const add = await runCommand("git", ["add", "--", ...files], { cwd: labRoot, timeoutMs: 60_000 });
    const commit = add.ok
      ? await runCommand("git", ["commit", "-m", message, "--", ...files], { cwd: labRoot, timeoutMs: 120_000 })
      : { ok: false, stdout: "", stderr: add.stderr };
    report.commits.push({ message, ok: commit.ok, stdout: tail(commit.stdout, 4, 400), stderr: tail(commit.stderr, 6) });
    if (!commit.ok) report.reasons.push("git_commit_failed");
  }

  if (report.outcome === "PROMOTED") {
    const refreshed = await computeManifest(labRoot);
    await writeManifest(labRoot, { files: refreshed.manifest, note: `refreshed after cycle ${report.startedAt}` });
  }

  report.finishedAt = new Date().toISOString();
  return { report, exitCode: report.outcome === "PROMOTED" ? EXIT.PASS : EXIT.ROLLBACK };
}

/* ---------------------------------- main --------------------------------- */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const labRoot = process.cwd();
  if (!existsSync(resolve(labRoot, "package.json"))) {
    console.error(`auto-dev-loop: ${labRoot} is not the lab root (package.json missing)`);
    process.exit(EXIT.GUARD);
  }
  for (const relative of ["sig-", "watch_"]) {
    if (labRoot.includes(relative)) {
      console.error("auto-dev-loop: refusing to run inside a signal-scanner directory");
      process.exit(EXIT.GUARD);
    }
  }

  if (args.help) {
    console.log([
      "usage: node scripts/auto-dev-loop.js [options]",
      "",
      "  --target <id>            crypto-futures-1h (default) | spot-upbit-4h | kr-stock-1d | us-stock-1d",
      "  --dry-run                propose + validate only (no writes, no suite, no commit)",
      "  --baseline-mode <mode>   relative (default) | absolute",
      "  --no-overlay             do not pass MPL_AUTO_FEATURES=on to the suite run",
      "  env MPL_MARKET           set for the suite so features resolve per market (auto)",
      "  --no-adopt-current       do not adopt the current validated feature module as last-good",
      "  --no-code                ignore code proposals, params only",
      "  --skip-suite             skip stage-3 suite (smoke only)",
      "  --no-commit              promote without git commit",
      "  --no-ai | --require-ai   skip AI call | abort when AI is unavailable",
      "  --max-cycles <n>         consecutive cycles (stops at first failure)",
      "  --json                   machine readable output",
      "  --refresh-manifest       operator only: re-lock protected files",
      "  --verify-manifest        check protected files only",
    ].join("\n"));
    process.exit(EXIT.PASS);
  }

  // Operator-only maintenance: re-lock the referee after an intentional change.
  // The AI loop itself can never call this path.
  if (args.refreshManifest || args.verifyManifestOnly) {
    const manifest = await computeManifest(labRoot);
    if (manifest.missing.length > 0) {
      console.error(`auto-dev-loop: protected paths missing: ${manifest.missing.join(", ")}`);
      process.exit(EXIT.GUARD);
    }
    if (args.refreshManifest) {
      await writeManifest(labRoot, { files: manifest.manifest, note: `operator refresh ${new Date().toISOString()}` });
      console.log(`protected manifest refreshed: ${Object.keys(manifest.manifest).length} files -> ${MANIFEST_PATH}`);
      process.exit(EXIT.PASS);
    }
    const verification = await verifyProtectedIntegrity(labRoot);
    console.log(JSON.stringify({ verified: verification.ok, changed: verification.changed, reason: verification.reason }, null, 2));
    process.exit(verification.ok ? EXIT.PASS : EXIT.GUARD);
  }

  const reports = [];
  let exitCode = EXIT.PASS;
  for (let cycleIndex = 1; cycleIndex <= args.maxCycles; cycleIndex += 1) {
    const { report, exitCode: code } = await runCycle({ labRoot, args, cycleIndex });
    reports.push(report);
    exitCode = code;
    if (code !== EXIT.PASS) break;
  }

  const output = { labRoot, args, reports, exitCode };
  if (args.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    for (const report of reports) {
      const lines = [];
      lines.push(`=== auto-dev cycle ${report.cycle} (${report.dryRun ? "dry-run" : "live"}) ===`);
      lines.push(`outcome      : ${report.outcome}`);
      lines.push(`target       : ${report.target}`);
      lines.push(`providers    : ${JSON.stringify(report.providers ?? {})}`);
      if (report.ai) {
        lines.push(`ai           : ok=${report.ai.ok} provider=${report.ai.provider ?? "n/a"} model=${report.ai.model ?? "n/a"} fellBack=${report.ai.fellBack}`);
        for (const attempt of report.ai.attempts ?? []) {
          lines.push(`  attempt    : ${attempt.provider}/${attempt.model ?? "-"} -> ${attempt.code}${attempt.status ? ` (http ${attempt.status})` : ""}`);
        }
      }
      if (report.proposal) {
        lines.push(`hypothesis   : ${report.proposal.hypothesis}`);
        lines.push(`focus/params : ${report.proposal.focus} ${JSON.stringify(report.proposal.params ?? {})}`);
      }
      if (report.baselineSource) lines.push(`baseline     : mode=${report.baselineModeLabel ?? "relative"} source=${report.baselineSource}`);
      if (report.code?.promotedFeaturePath) lines.push(`promotedPath : ${report.code.promotedFeaturePath}${report.code.promotedFeatureWritten ? " (written)" : ""}`);
      if (report.suiteArtifactPath) lines.push(`suiteArtifact: ${report.suiteArtifactPath}`);
      if (report.economics?.available) {
        const e = report.economics;
        lines.push(`economics    : ev=${e.evBpsPerTrade ?? "n/a"}bps/trade ev/signal=${e.evBpsPerSignal ?? "n/a"}bps hit=${e.hitRateMarginBps === null ? "n/a" : `${e.stats.hitRate}`} breakeven=${e.breakevenHitRate} cost=${e.roundTripBps}bps no-trade=${e.noTradeRatio} turnover=${e.turnoverProxy} (observation only)`);
        if (e.notes?.length) lines.push(`  econNotes  : ${e.notes.join(",")}`);
      } else if (report.economics) {
        lines.push(`economics    : unavailable (${report.economics.reason}) (observation only)`);
      }
      if (report.trainedFeatureOrder) {
        lines.push(`featureOrder : ${report.trainedFeatureOrder.length} features (auto=${report.trainedFeatureOrder.autoFeatures}) ${report.trainedFeatureOrder.keys.join(",")}`);
      }
      if (report.code) {
        lines.push(`code         : proposed=${report.code.proposed} accepted=${report.code.accepted} applied=${report.code.applied} restored=${Boolean(report.code.restored)}`);
        if (report.code.shadow) {
          const shadow = report.code.shadow;
          lines.push(`  shadow     : base ll=${shadow.baseline.logLoss.toFixed(4)} f1=${shadow.baseline.macroF1.toFixed(4)} acc=${shadow.baseline.accuracy.toFixed(4)} | cand ll=${shadow.candidate.logLoss.toFixed(4)} f1=${shadow.candidate.macroF1.toFixed(4)} acc=${shadow.candidate.accuracy.toFixed(4)} | promoted=${shadow.promoted}`);
        }
        if (report.code.adoptedCurrent) lines.push(`  adopted    : current auto-features.js passed all gates (shadow promoted=${report.code.adoption?.shadow?.promoted})`);
        if (report.code.adoption && !report.code.adoption.adopted) {
          const skipReason = report.code.adoption.reason ?? ((report.code.adoption.shadow?.comparison?.reasons ?? []).join(",") || "gates_failed");
          lines.push(`  adoptSkip  : ${skipReason}`);
        }
        if (report.code.reasons?.length) lines.push(`  codeReasons: ${[...new Set(report.code.reasons)].join(",")}`);
      }
      for (const stage of ["check", "temporal", "suite"]) {
        const gate = report.gates?.[stage];
        if (!gate) continue;
        lines.push(`gate ${stage.padEnd(8)}: ${gate.ok ? "PASS" : "FAIL"}${gate.skipped ? " (skipped)" : ""} ${gate.durationMs ? `${(gate.durationMs / 1000).toFixed(1)}s` : ""}`.trimEnd());
        if (stage === "suite" && gate.judgement?.reasons?.length) lines.push(`  suiteReasons: ${gate.judgement.reasons.join(",")}`);
        if (!gate.ok && gate.stderr) lines.push(`  stderr     : ${String(gate.stderr).replace(/\n/g, " | ").slice(0, 400)}`);
      }
      if (report.reasons.length) lines.push(`reasons      : ${[...new Set(report.reasons)].join(",")}`);
      for (const commit of report.commits ?? []) lines.push(`commit       : ${commit.ok ? "OK" : "FAILED"} ${commit.message}`);
      if (report.plannedCycleRecord) lines.push(`dry-run      : suggestion=${JSON.stringify(report.plannedCycleRecord.suggestion).slice(0, 400)}`);
      console.log(lines.join("\n"));
    }
    console.log(`AUTO_DEV_RESULT: ${reports.at(-1)?.outcome} exit=${exitCode}`);
  }
  process.exit(exitCode);
}

main().catch((error) => {
  console.error(`auto-dev-loop failed: ${error?.stack ?? error}`);
  process.exit(EXIT.ROLLBACK);
});

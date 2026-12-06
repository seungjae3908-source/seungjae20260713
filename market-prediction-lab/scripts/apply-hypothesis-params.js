/**
 * apply-hypothesis-params.js — apply / commit / rollback the tunable model params.
 *
 * Fixed in the 2026-11-30 hardening pass:
 *   - an EMPTY params object ({}) is no longer treated as "explicit params".
 *     Before this fix `if (suggestion.params && typeof ... === "object")` was
 *     truthy for {}, so the keyword-intent branch below it was unreachable and
 *     NO parameter ever changed while every cycle still ran the full gate chain.
 *   - the dead `l2FromMultiplier` convention is gone; intent parsing lives in
 *     scripts/lib/auto-dev/param-intent.js and is shared with the loop.
 *   - the result is machine readable and verified by reading the file back, so a
 *     caller can refuse to enter the validation stage when nothing changed.
 *
 * Exit codes: 0 = applied/committed/rolled back, 2 = unverifiable, 3 = no change.
 */

import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { PARAM_DEFAULTS, PARAM_KEYS, normalizeParams, paramChanges, resolveParams } from "./lib/auto-dev/param-intent.js";

const ROOT = process.cwd();
const LOOP_DIR = resolve(ROOT, "docs/research-loop");
const CYCLE_PATH = resolve(LOOP_DIR, "latest-cycle.json");
const ACTIVE_PATH = resolve(LOOP_DIR, "active-params.json");
const GOOD_PATH = resolve(LOOP_DIR, "last-good-params.json");

const EXIT = Object.freeze({ OK: 0, UNVERIFIED: 2, NO_CHANGE: 3 });

async function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

function emit(payload) {
  console.log(JSON.stringify(payload));
}

function sameParams(a, b) {
  return PARAM_KEYS.every((key) => Number(a?.[key]) === Number(b?.[key]));
}

async function main() {
  const mode = process.argv[2] || "apply";
  await mkdir(LOOP_DIR, { recursive: true });

  if (mode === "rollback") {
    if (!existsSync(GOOD_PATH)) {
      emit({ ok: true, action: "rollback", changed: false, reason: "no_last_good_params" });
      return EXIT.OK;
    }
    await copyFile(GOOD_PATH, ACTIVE_PATH);
    emit({ ok: true, action: "rollback", changed: false, reason: "active_restored_from_last_good" });
    return EXIT.OK;
  }

  if (mode === "commit") {
    if (!existsSync(ACTIVE_PATH)) {
      emit({ ok: true, action: "commit", changed: false, reason: "no_active_params" });
      return EXIT.OK;
    }
    await copyFile(ACTIVE_PATH, GOOD_PATH);
    emit({ ok: true, action: "commit", changed: false, reason: "last_good_refreshed" });
    return EXIT.OK;
  }

  if (mode !== "apply") {
    emit({ ok: false, action: mode, reason: "unknown_mode" });
    return EXIT.UNVERIFIED;
  }

  const cycle = await loadJson(CYCLE_PATH, {});
  const suggestion = cycle.suggestion ?? {};

  // A skipped cycle must never touch parameters (defence in depth: the loop
  // does not call apply for skips, but a manual invocation must be safe too).
  if (cycle.skipped === true) {
    emit({ ok: true, action: "apply", changed: false, reason: "cycle_skipped" });
    return EXIT.OK;
  }

  const existingActive = normalizeParams(await loadJson(ACTIVE_PATH, PARAM_DEFAULTS));
  if (!existsSync(GOOD_PATH)) {
    await writeFile(GOOD_PATH, `${JSON.stringify(existingActive, null, 2)}\n`, "utf8");
  }

  const intentText = [suggestion.hypothesis, suggestion.notes, suggestion.focus].filter(Boolean).join(" ");
  // resolveParams treats an empty explicit object as "no explicit params" and
  // therefore falls through to deterministic intent parsing.
  const resolved = resolveParams({ explicit: suggestion.params ?? {}, intentText, current: existingActive });

  if (resolved.changes.length === 0) {
    const unchanged = { ok: true, action: "apply", changed: false, reason: "no_parameter_change", source: resolved.source, params: existingActive };
    emit(unchanged);
    return EXIT.NO_CHANGE;
  }

  await writeFile(ACTIVE_PATH, `${JSON.stringify(resolved.params, null, 2)}\n`, "utf8");

  const readback = await loadJson(ACTIVE_PATH, null);
  if (!readback || !sameParams(readback, resolved.params)) {
    emit({ ok: false, action: "apply", changed: false, reason: "apply_unverified", expected: resolved.params, readback });
    return EXIT.UNVERIFIED;
  }

  emit({
    ok: true,
    action: "apply",
    changed: true,
    source: resolved.source,
    intents: resolved.intents ?? [],
    changes: paramChanges(existingActive, resolved.params),
    before: existingActive,
    params: resolved.params,
    warnings: resolved.warnings ?? [],
  });
  return EXIT.OK;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`apply-hypothesis-params failed: ${error?.message ?? error}`);
    process.exit(EXIT.UNVERIFIED);
  });

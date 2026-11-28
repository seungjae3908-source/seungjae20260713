import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = process.cwd();
const LOOP_DIR = resolve(ROOT, "docs/research-loop");
const CYCLE_PATH = resolve(LOOP_DIR, "latest-cycle.json");
const ACTIVE_PATH = resolve(LOOP_DIR, "active-params.json");
const GOOD_PATH = resolve(LOOP_DIR, "last-good-params.json");

const DEFAULTS = {
  learningRate: 0.025,
  l2: 0.06,
  epochs: 650,
  patience: 75,
  maxTemperature: 5,
};

const BOUNDS = {
  learningRate: [0.001, 0.2],
  l2: [0.0001, 0.5],
  epochs: [100, 2000],
  patience: [10, 300],
  maxTemperature: [0.5, 5],
};

function clamp(val, [min, max], isInt = false) {
  const num = Number(val);
  if (!Number.isFinite(num)) return min;
  const clamped = Math.min(max, Math.max(min, num));
  return isInt ? Math.round(clamped) : Number(clamped.toFixed(6));
}

function parseFromText(text, current) {
  const lower = String(text || "").toLowerCase();
  const next = { ...current };
  if (lower.includes("stronger regularization") || lower.includes("higher l2") || lower.includes("regularization")) {
    next.l2 = clamp(current.l2 * 1.25, BOUNDS.l2, false);
  }
  if (lower.includes("weaker regularization") || lower.includes("lower l2")) {
    next.l2 = clamp(current.l2 * 0.8, BOUNDS.l2, false);
  }
  if (lower.includes("lower learning rate") || lower.includes("smaller lr")) {
    next.learningRate = clamp(current.learningRate * 0.8, BOUNDS.learningRate, false);
  }
  if (lower.includes("higher learning rate") || lower.includes("larger lr")) {
    next.learningRate = clamp(current.learningRate * 1.2, BOUNDS.learningRate, false);
  }
  return next;
}

async function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(await readFile(path, "utf8"));
}

async function main() {
  const mode = process.argv[2] || "apply";
  await mkdir(LOOP_DIR, { recursive: true });

  if (mode === "rollback") {
    if (!existsSync(GOOD_PATH)) {
      console.log("rollback skipped: no last-good-params.json");
      return;
    }
    await copyFile(GOOD_PATH, ACTIVE_PATH);
    console.log("rolled back active-params.json from last-good-params.json");
    return;
  }

  if (mode === "commit") {
    if (existsSync(ACTIVE_PATH)) {
      await copyFile(ACTIVE_PATH, GOOD_PATH);
      console.log("committed active-params.json to last-good-params.json");
    }
    return;
  }

  const cycle = await loadJson(CYCLE_PATH, {});
  const suggestion = cycle.suggestion || {};
  const existingActive = await loadJson(ACTIVE_PATH, DEFAULTS);
  if (!existsSync(GOOD_PATH)) {
    await writeFile(GOOD_PATH, `${JSON.stringify(existingActive, null, 2)}\n`, "utf8");
  }

  let candidate = { ...existingActive };
  if (suggestion.params && typeof suggestion.params === "object") {
    for (const key of Object.keys(DEFAULTS)) {
      if (key in suggestion.params) {
        const isInt = key === "epochs" || key === "patience";
        candidate[key] = clamp(suggestion.params[key], BOUNDS[key], isInt);
      }
    }
  } else {
    candidate = parseFromText(`${suggestion.hypothesis || ""} ${suggestion.focus || ""}`, candidate);
  }

  await writeFile(ACTIVE_PATH, `${JSON.stringify(candidate, null, 2)}\n`, "utf8");
  console.log("active-params:", JSON.stringify(candidate));
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});

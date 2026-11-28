import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const LAB_ROOT = process.cwd();
const ENV_CANDIDATES = [
  resolve(LAB_ROOT, "../api-server/.env"),
  "/root/seungjae20260713/api-server/.env",
  "/root/alpha-scanner/.env",
];

const FALLBACK_HYPOTHESES = [
  { target: "crypto-futures-1h", hypothesis: "Lower temperature search ceiling and test class-balanced weighting to reduce neutral collapse on 1h futures.", action: "npm run research:funding" },
  { target: "upbit-spot-4h", hypothesis: "Require bottom-proximity plus rebound confirmation before dampening bullish/bearish logits so accuracy and macroF1 do not regress.", action: "npm run research:spot:upbit" },
  { target: "us-stock-1d", hypothesis: "Cap neutral prior bias during trending regimes to improve bullish/bearish recall alongside logLoss.", action: "npm run research:stocks" },
  { target: "kr-stock-1d", hypothesis: "Pair causal benchmark return with volume-spike flow proxy without future leakage.", action: "npm run research:stocks" },
];

async function loadEnvKeys() {
  const keys = ["GEMINI_API_KEY", "GEMINI_MODEL", "GROQ_API_KEY", "GROQ_MODEL"];
  const envMap = {};
  for (const k of keys) {
    if (process.env[k]) envMap[k] = process.env[k].trim();
  }
  for (const filePath of ENV_CANDIDATES) {
    try {
      const raw = await readFile(filePath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const name = trimmed.slice(0, eq).trim();
        if (!keys.includes(name) || envMap[name]) continue;
        let val = trimmed.slice(eq + 1).trim();
        if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (val) envMap[name] = val;
      }
    } catch {}
  }
  return envMap;
}

async function safeReadJson(relPath) {
  try {
    return JSON.parse(await readFile(resolve(LAB_ROOT, relPath), "utf8"));
  } catch {
    return null;
  }
}

function fmtMetric(m) {
  if (!m) return "n/a";
  const acc = typeof m.accuracy === "number" ? m.accuracy.toFixed(3) : "n/a";
  const f1 = typeof m.macroF1 === "number" ? m.macroF1.toFixed(3) : "n/a";
  const ll = typeof m.logLoss === "number" ? m.logLoss.toFixed(3) : "n/a";
  const ece = typeof m.expectedCalibrationError === "number" ? m.expectedCalibrationError.toFixed(3) : "n/a";
  return `acc=${acc} f1=${f1} ll=${ll} ece=${ece}`;
}

function buildCompactSummary(deriv, spot, stocks) {
  const lines = [];
  const f15 = deriv?.models?.["crypto-futures-15m"];
  const f1h = deriv?.models?.["crypto-futures-1h"];
  if (f15) lines.push(`FUTURES_15M: status=${f15.status} v2=${fmtMetric(f15.v2Test)} reasons=${(f15.promotion?.reasons || []).join(",") || "none"}`);
  if (f1h) lines.push(`FUTURES_1H: status=${f1h.status} v2=${fmtMetric(f1h.v2Test)} reasons=${(f1h.promotion?.reasons || []).join(",") || "none"}`);
  if (spot) lines.push(`SPOT_UPBIT_4H: status=${spot.status} cand=${fmtMetric(spot.candidateTest)} reasons=${(spot.comparison?.reasons || []).join(",") || "none"}`);
  const kr = stocks?.models?.["kr-stock-1d"];
  const us = stocks?.models?.["us-stock-1d"];
  if (kr) lines.push(`KR_STOCK_1D: status=${kr.status} cand=${fmtMetric(kr.candidateTest)} reasons=${(kr.comparison?.reasons || []).join(",") || "none"}`);
  if (us) lines.push(`US_STOCK_1D: status=${us.status} cand=${fmtMetric(us.candidateTest)} reasons=${(us.comparison?.reasons || []).join(",") || "none"}`);
  return lines.join("\n");
}

async function askGroq(envMap, summary) {
  if (!envMap.GROQ_API_KEY) return null;
  const model = envMap.GROQ_MODEL || "openai/gpt-oss-120b";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${envMap.GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 450,
        messages: [
          { role: "system", content: "Return compact JSON only: {\"target\":string,\"hypothesis\":string,\"focus\":\"long_rebound|short_distribution|calibration|general\"}." },
          { role: "user", content: summary },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content?.trim() || "";
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    return { provider: "groq", model, parsed: JSON.parse(match[0]) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function askGemini(envMap, summary) {
  if (!envMap.GEMINI_API_KEY) return null;
  const rawModel = envMap.GEMINI_MODEL || "gemini-2.5-flash";
  const model = rawModel.startsWith("models/") ? rawModel.slice(7) : rawModel;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(envMap.GEMINI_API_KEY)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        generationConfig: { temperature: 0.2, maxOutputTokens: 180 },
        contents: [{ parts: [{ text: `Return compact JSON only: {"target":string,"hypothesis":string,"focus":string}.\n${summary}` }] }],
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    return { provider: "gemini", model, parsed: JSON.parse(match[0]) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has("--dry-run");
  const runSuite = args.has("--run-suite");
  const targetArgIdx = process.argv.indexOf("--target");
  const forcedTarget = targetArgIdx >= 0 ? process.argv[targetArgIdx + 1] : null;
  const envMap = await loadEnvKeys();
  const deriv = await safeReadJson("docs/derivatives-suite-result.json");
  const spot = await safeReadJson("docs/upbit-spot-suite-result.json");
  const stocks = await safeReadJson("docs/stock-market-suite-result.json");
  const summary = buildCompactSummary(deriv, spot, stocks);

  const aiSuggestion = (await askGroq(envMap, summary)) || (await askGemini(envMap, summary));
  const fallback = forcedTarget ? (FALLBACK_HYPOTHESES.find((h) => h.target.toLowerCase().includes(forcedTarget.toLowerCase())) || FALLBACK_HYPOTHESES[0]) : FALLBACK_HYPOTHESES[Math.floor(Date.now() / 1000) % FALLBACK_HYPOTHESES.length];
  const chosen = aiSuggestion ? {
    source: aiSuggestion.provider,
    model: aiSuggestion.model,
    target: forcedTarget || aiSuggestion.parsed.target || fallback.target,
    hypothesis: forcedTarget ? `[Focus 1h logLoss & ECE] ${aiSuggestion.parsed.hypothesis || fallback.hypothesis}` : (aiSuggestion.parsed.hypothesis || fallback.hypothesis),
    focus: aiSuggestion.parsed.focus || "general",
  } : {
    source: "deterministic-fallback",
    model: null,
    target: fallback.target,
    hypothesis: fallback.hypothesis,
    focus: "general",
  };

  let suiteCheck = { executed: false, status: "skipped_dry_run" };
  if (!dryRun && runSuite) {
    const cmd = chosen.target.includes("futures")
      ? "research:funding"
      : chosen.target.includes("spot")
        ? "research:spot:upbit"
        : "research:stocks";
    await execFileAsync("npm", ["run", cmd], { cwd: LAB_ROOT, timeout: 240000 });
    await execFileAsync("npm", ["run", "test:temporal"], { cwd: LAB_ROOT, timeout: 120000 });
    suiteCheck = { executed: true, script: cmd, temporalTests: "passed" };
  }

  const stateDir = resolve(LAB_ROOT, "docs/research-loop");
  await mkdir(stateDir, { recursive: true });
  const record = {
    generatedAt: new Date().toISOString(),
    signalScannersUntouched: true,
    providersAvailable: {
      groq: Boolean(envMap.GROQ_API_KEY),
      gemini: Boolean(envMap.GEMINI_API_KEY),
    },
    compactSummary: summary,
    suggestion: chosen,
    suiteCheck,
  };
  await writeFile(resolve(stateDir, "latest-cycle.json"), `${JSON.stringify(record, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(record, null, 2));
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});

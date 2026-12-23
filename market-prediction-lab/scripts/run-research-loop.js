import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  callWithProviderFallback,
  resolveCachePath,
} from "../../shared/ai-model-resolver.js";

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

/**
 * Gemini/Groq 호출 — 공용 리졸버 사용 (2026-12-01)
 *
 * 변경 이유: 기존 코드는 모델명을 하드코딩했고(gemini-2.5-flash → 404 만료,
 * openai/gpt-oss-120b), 실패 시 재시도·대체 모델이 없어 429/404 한 번에 AI 제안이 통째로 사라졌다.
 * 이제는 캐시된 정상 모델 → 환경변수 모델 → 우선순위/자동탐색 순으로 로테이션하고,
 * Gemini·Groq 가 모두 실패하면 결정론적 폴백으로 넘어간다(루프는 절대 죽지 않는다).
 *
 * 주의: 이 함수는 "가설 텍스트 생성"만 담당한다. 백테스트·누수 판정·승격 판정은
 * 기존 결정론적 코드가 그대로 수행한다.
 */
const AI_JSON_INSTRUCTION = 'Return compact JSON only: {"target":string,"hypothesis":string,"focus":"long_rebound|short_distribution|calibration|general"}.';

async function invokeProvider(provider, model, signal, summary, envMap) {
  if (provider === "gemini") {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": envMap.GEMINI_API_KEY },
        body: JSON.stringify({
          generationConfig: { temperature: 0.2, maxOutputTokens: 180 },
          contents: [{ parts: [{ text: `${AI_JSON_INSTRUCTION}\n${summary}` }] }],
        }),
        signal,
      },
    );
    const body = await res.json().catch(() => null);
    const text = body?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
    return { status: res.status, value: text, error: res.status >= 400 ? body?.error?.message : undefined };
  }
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${envMap.GROQ_API_KEY}` },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      max_tokens: 450,
      messages: [
        { role: "system", content: AI_JSON_INSTRUCTION },
        { role: "user", content: summary },
      ],
    }),
    signal,
  });
  const body = await res.json().catch(() => null);
  const text = body?.choices?.[0]?.message?.content?.trim() || "";
  return { status: res.status, value: text, error: res.status >= 400 ? body?.error?.message : undefined };
}

function parseSuggestion(text) {
  const match = String(text || "").match(/\{[\s\S]*\}/);
  if (!match) return null;
  try { return JSON.parse(match[0]); } catch { return null; }
}

async function askAi(envMap, summary) {
  // 키는 클로저(envMap)로만 전달한다 — process.env 에 복사하지 않는다(자식 프로세스/로그 유출 방지).
  {
    const result = await callWithProviderFallback({
      providers: [
        { provider: "gemini", apiKey: envMap.GEMINI_API_KEY, envModels: [envMap.GEMINI_MODEL, envMap.GEMINI_FALLBACK_MODEL].filter(Boolean) },
        { provider: "groq", apiKey: envMap.GROQ_API_KEY, envModels: [envMap.GROQ_MODEL, envMap.GROQ_FALLBACK_MODEL].filter(Boolean) },
      ],
      cachePath: resolveCachePath(process.env.AI_MODEL_CACHE_PATH),
      timeoutMs: 15000,
      maxModelAttempts: 3,
      invoke: (provider, model, signal) => invokeProvider(provider, model, signal, summary, envMap),
    });
    const attempts = (result.attempts || []).map((a) => ({
      provider: a.provider, model: a.model, status: a.status, reason: a.reason,
    }));
    if (!result.ok) {
      return { ok: false, degraded: true, reason: result.reason, attempts, message: result.message };
    }
    const parsed = parseSuggestion(result.value);
    if (!parsed) {
      return { ok: false, degraded: true, reason: "UNPARSABLE_ANSWER", provider: result.provider, model: result.model, attempts };
    }
    return { ok: true, provider: result.provider, model: result.model, parsed, attempts };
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

  const aiResult = await askAi(envMap, summary);
  const aiSuggestion = aiResult.ok ? aiResult : null;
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
    degradedReason: aiResult.reason || null,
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
    aiModelAttempts: aiResult.attempts,
    aiDegraded: Boolean(aiResult.degraded),
    aiCachePath: resolveCachePath(process.env.AI_MODEL_CACHE_PATH),
    suiteCheck,
  };
  await writeFile(resolve(stateDir, "latest-cycle.json"), `${JSON.stringify(record, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(record, null, 2));
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

function loadEnvFile(filePath) {
  if (!existsSync(filePath)) return;
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

loadEnvFile("/root/seungjae20260713/.env");
loadEnvFile(resolve(".env"));

const token = process.env.TELEGRAM_BOT_TOKEN || "";
const chatId = process.env.TELEGRAM_RESEARCH_CHAT_ID || "-1004422126380";
const threadIdRaw = process.env.TELEGRAM_RESEARCH_THREAD_ID ?? "1635";
const threadId = threadIdRaw && Number.isFinite(Number(threadIdRaw)) ? Number(threadIdRaw) : undefined;

const MARKET_LABELS = {
  "crypto-futures-1h": "코인 선물 1시간봉",
  "SPOT_UPBIT_4H": "코인 현물 4시간봉 (업비트)",
  "spot-upbit-4h": "코인 현물 4시간봉 (업비트)",
  "kr-stock-1d": "국내 주식 일봉",
  "KR_STOCK_1D": "국내 주식 일봉",
  "us-stock-1d": "해외 주식 일봉",
  "US_STOCK_1D": "해외 주식 일봉"
};

const TARGET_ALIASES = {
  "SPOT_UPBIT_4H": ["SPOT_UPBIT_4H", "spot-upbit-4h"],
  "spot-upbit-4h": ["spot-upbit-4h", "SPOT_UPBIT_4H"],
  "KR_STOCK_1D": ["KR_STOCK_1D", "kr-stock-1d"],
  "kr-stock-1d": ["kr-stock-1d", "KR_STOCK_1D"],
  "US_STOCK_1D": ["US_STOCK_1D", "us-stock-1d"],
  "us-stock-1d": ["us-stock-1d", "US_STOCK_1D"]
};

function cleanOneLine(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function readJsonSafe(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function getAutoFeatureNames() {
  const featPath = resolve("src/features/auto-features.js");
  if (!existsSync(featPath)) return [];
  const src = readFileSync(featPath, "utf8");
  const matches = [...src.matchAll(/name\s*:\s*["'`]([a-zA-Z0-9_]+)["'`]/g)].map((m) => m[1]);
  return [...new Set(matches)];
}

function formatStatus(raw) {
  const s = String(raw || "").toUpperCase();
  if (s.includes("PROMOT")) return "✅ 승격 (기준선 갱신)";
  if (s.includes("ROLLBACK") || s.includes("REVERT")) return "🔄 롤백 (기존 모델 유지)";
  if (s.includes("HOLD")) return "⏸ 보류 (개선폭 부족 · 기존 유지)";
  if (s.includes("FAIL") || s.includes("ERROR")) return "⚠️ 검증 실패 (기존 유지)";
  return `ℹ️ ${cleanOneLine(raw) || "완료"}`;
}

function formatKst(isoStr) {
  const d = isoStr ? new Date(isoStr) : new Date();
  const valid = Number.isNaN(d.getTime()) ? new Date() : d;
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(valid) + " KST";
}

function fmtMetric(cur, base, digits = 4, isPct = false) {
  if (typeof cur !== "number" || !Number.isFinite(cur)) return "-";
  const scale = isPct ? 100 : 1;
  const suffix = isPct ? "%" : "";
  const curStr = (cur * scale).toFixed(digits) + suffix;
  if (typeof base !== "number" || !Number.isFinite(base)) return curStr;
  const baseStr = (base * scale).toFixed(digits) + suffix;
  const diff = (cur - base) * scale;
  const sign = diff > 0 ? "+" : "";
  const diffUnit = isPct ? "%p" : "";
  return `${curStr} / ${baseStr} (${sign}${diff.toFixed(digits)}${diffUnit})`;
}

function findLastHistoryForTarget(target) {
  const histPath = resolve("docs/research-loop/history.jsonl");
  if (!existsSync(histPath)) return null;
  const aliases = new Set(TARGET_ALIASES[target] || [target]);
  const rows = readFileSync(histPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
  for (let i = rows.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(rows[i]);
      if (!target || aliases.has(obj.target)) return obj;
    } catch {}
  }
  return null;
}

function pickByAlias(obj, target) {
  if (!obj) return null;
  const aliases = TARGET_ALIASES[target] || [target];
  for (const key of aliases) {
    if (obj[key]) return obj[key];
  }
  return null;
}

function buildMessage() {
  const targetArg = process.argv.find((a) => a.startsWith("--target="))?.split("=")[1];
  const target = targetArg || "crypto-futures-1h";
  const marketTitle = MARKET_LABELS[target] || target;

  const lastEntry = findLastHistoryForTarget(target);
  const obsAll = readJsonSafe(resolve("docs/research-loop/metrics-observed.json"));
  const baseAll = readJsonSafe(resolve("docs/research-loop/metrics-baseline.json"));
  const latestCycle = readJsonSafe(resolve("docs/research-loop/latest-cycle.json"));

  const obs = pickByAlias(obsAll, target);
  const base = pickByAlias(baseAll, target);

  const rawStatus = lastEntry?.outcome || lastEntry?.gate || lastEntry?.status || obs?.status || "research_hold";
  const model = cleanOneLine(lastEntry?.model || lastEntry?.ai?.model || obs?.model || "gemini/groq");
  const featLen = lastEntry?.featureOrderLength ?? obs?.featureOrderLength ?? 25;
  const autoFeat = lastEntry?.autoFeatureCount ?? obs?.autoFeatureCount ?? 10;
  const baseFeat = Math.max(0, Number(featLen) - Number(autoFeat));

  const autoNames = getAutoFeatureNames();
  const autoNamesStr = autoNames.length > 0
    ? `${autoNames.slice(0, 3).join(", ")}${autoNames.length > 3 ? ` 외 ${autoNames.length - 3}개` : ""}`
    : "변동성·캔들비율·수급 파생 피처";

  const rawHyp = (lastEntry?.target === target ? lastEntry?.hypothesis : null)
    || (latestCycle?.target === target ? latestCycle?.hypothesis : null);
  const hypothesis = rawHyp ? cleanOneLine(rawHyp) : "";

  const m = lastEntry?.metrics || obs?.metrics || {};
  const b = base?.metrics || {};

  const reasons = lastEntry?.reasons || lastEntry?.reason || obs?.reasons;
  const reasonText = cleanOneLine(Array.isArray(reasons) ? reasons.join(", ") : (reasons || ""));

  const lines = [
    `📊 [자율연구루프] ${marketTitle}`,
    ``,
    `• 판정: ${formatStatus(rawStatus)}`,
    `• 모델: ${model}`,
    ``,
    `🧩 입력 피처: 총 ${featLen}개 (기본 ${baseFeat}개 + AI 파생 ${autoFeat}개)`,
    `  └ 기본 ${baseFeat}개: 시가·고가·저가·종가·거래량·수익률·변동성·추세`,
    `  └ AI 파생 ${autoFeat}개: ${autoNamesStr}`,
    ...(hypothesis ? [`  └ 실험 가설: ${hypothesis}`] : []),
    ``,
    `📈 성능 지표 (현재 / 기준 / 변화)`,
    `• 예측오차(logLoss): ${fmtMetric(m.logLoss, b.logLoss, 4, false)}`,
    `  └ 예측 확률과 실제 결과의 오차 (낮을수록 좋음)`,
    `• 신뢰오차(ECE): ${fmtMetric(m.expectedCalibrationError, b.expectedCalibrationError, 4, false)}`,
    `  └ "70% 확신"일 때 실제 맞은 비율과의 거품 오차 (낮을수록 좋음)`,
    `• 균형점수(macroF1): ${fmtMetric(m.macroF1, b.macroF1, 4, false)}`,
    `  └ 상승·하락·횡보를 고르게 맞힌 점수 (높을수록 좋음)`,
    `• 방향적중률(Acc): ${fmtMetric(m.accuracy, b.accuracy, 1, true)}`,
    `  └ 전체 구간 중 방향을 정확히 맞힌 비율 (높을수록 좋음)`,
    ``,
    ...(reasonText ? [`• 판정 사유: ${reasonText}`] : []),
    `• 완료 시각: ${formatKst(lastEntry?.timestamp || obs?.updatedAt)}`
  ];

  return lines.join("\n");
}

async function main() {
  if (!token) {
    console.error("TELEGRAM_BOT_TOKEN missing");
    process.exit(0);
  }
  const customText = process.argv.slice(2).filter((a) => !a.startsWith("--")).join(" ").trim();
  const text = customText || buildMessage();
  const payload = { chat_id: chatId, text };
  if (threadId !== undefined && process.env.TELEGRAM_DISABLE_THREAD !== "1") {
    payload.message_thread_id = threadId;
  }

  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) {
    console.error("TELEGRAM_SEND_FAILED:", res.status, JSON.stringify(body));
    process.exit(0);
  }
  console.log("TELEGRAM_SENT_OK message_id=", body.result?.message_id);
}

main().catch((err) => {
  console.error("TELEGRAM_ERR:", err.message);
  process.exit(0);
});

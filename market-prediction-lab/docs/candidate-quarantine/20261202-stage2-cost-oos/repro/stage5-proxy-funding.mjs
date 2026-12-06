/**
 * Stage 5 보조 — 펀딩 이력 PROXY 수집 (Binance USDⓈ-M 공개 API, 인증 없음)
 *
 * 왜 필요한가
 *  - Bitget 공개 API `history-fund-rate` 는 보관 기간이 3개월(2026-09-03T08:00Z 부터)뿐이다.
 *    실측으로 pageNo 1..3 이후 EMPTY(총 270건)임을 확인했다.
 *  - crypto-futures 추론 계약(engine.js)은 fundingRate 를 필수 증거로 요구하므로,
 *    펀딩이 없는 구간은 training record 자체를 만들 수 없다(MISSING_REQUIRED_FEATURE:fundingRate).
 *  - 따라서 train/validation 구간의 펀딩은 **다른 거래소의 공개 펀딩을 PROXY 로 사용**하고,
 *    실제 Bitget 펀딩이 있는 구간(2026-09-03 이후)과 겹치는 구간에서 상관·부호일치·평균절대차를 측정해
 *    PROXY 의 충실도를 별도 보고한다. PROXY 값을 ACTUAL 로 표기하지 않는다.
 *
 * 실행: node docs/candidate-quarantine/20261202-stage2-cost-oos/repro/stage5-proxy-funding.mjs
 */
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
const LAB_ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../../../..");
const OUT_ROOT = resolve(LAB_ROOT, "docs/candidate-quarantine/20261202-stage2-cost-oos");
const SYMBOLS = ["BTCUSDT", "ETHUSDT"];
const BASE = "https://fapi.binance.com/fapi/v1/fundingRate";
const FETCH_FROM = Date.parse("2025-10-20T00:00:00Z");

const round = (v, d = 4) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);

async function fetchJson(url, attempt = 1) {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) {
    if (attempt < 4) {
      await new Promise((r) => setTimeout(r, 500 * attempt));
      return fetchJson(url, attempt + 1);
    }
    throw new Error(`HTTP ${res.status} ${url}`);
  }
  return res.json();
}

async function fetchFunding(symbol) {
  const endTime = Date.now();
  const byTs = new Map();
  let cursor = FETCH_FROM;
  for (let page = 0; page < 20; page += 1) {
    const url = `${BASE}?symbol=${symbol}&startTime=${cursor}&endTime=${endTime}&limit=1000`;
    const rows = await fetchJson(url);
    if (!Array.isArray(rows)) throw new TypeError(`binance funding payload invalid for ${symbol}`);
    if (rows.length === 0) break;
    for (const row of rows) {
      const ts = Number(row.fundingTime);
      const rate = Number(row.fundingRate);
      if (!Number.isFinite(ts) || !Number.isFinite(rate)) continue;
      byTs.set(ts, { timestamp: ts, rate, rateRaw: String(row.fundingRate) });
    }
    const newest = Math.max(...rows.map((r) => Number(r.fundingTime)));
    if (rows.length < 1000 || newest >= endTime) break;
    cursor = newest + 1;
    process.stdout.write(`  ${symbol} page ${page + 1}: +${rows.length} newest ${new Date(newest).toISOString()}\n`);
  }
  const records = [...byTs.values()].sort((a, b) => a.timestamp - b.timestamp);
  return records;
}

/** Bitget(ACTUAL) vs Binance(PROXY) 겹치는 구간 충실도 */
function fidelity(actual, proxy) {
  const proxyMap = new Map(proxy.map((r) => [r.timestamp, r.rate]));
  const matched = actual.filter((r) => proxyMap.has(r.timestamp));
  const pairs = matched.map((r) => ({ a: r.rate * 1e4, b: proxyMap.get(r.timestamp) * 1e4 }));
  if (pairs.length < 10) return { samples: pairs.length, note: "겹치는 정산 시각 부족 — PROXY 충실도 측정 불가" };
  const meanA = pairs.reduce((s, p) => s + p.a, 0) / pairs.length;
  const meanB = pairs.reduce((s, p) => s + p.b, 0) / pairs.length;
  let cov = 0, varA = 0, varB = 0, absDiff = 0, signAgree = 0;
  for (const p of pairs) {
    cov += (p.a - meanA) * (p.b - meanB);
    varA += (p.a - meanA) ** 2;
    varB += (p.b - meanB) ** 2;
    absDiff += Math.abs(p.a - p.b);
    if (Math.sign(p.a) === Math.sign(p.b)) signAgree += 1;
  }
  return {
    samples: pairs.length,
    fromIso: new Date(matched[0].timestamp).toISOString(),
    toIso: new Date(matched.at(-1).timestamp).toISOString(),
    corr: varA > 0 && varB > 0 ? round(cov / Math.sqrt(varA * varB), 4) : null,
    meanAbsDiffBps: round(absDiff / pairs.length, 3),
    meanActualBps: round(meanA, 3),
    meanProxyBps: round(meanB, 3),
    signAgreementRate: round(signAgree / pairs.length, 4),
    unit: "bps per settlement",
  };
}

const main = async () => {
  const out = {
    schema: "stage5-proxy-funding-v1",
    purpose: "Bitget 공개 펀딩 3개월 보관 한계 보완 — train/validation 펀딩 PROXY",
    provider: "binance-usdm-public",
    endpoints: [BASE],
    auth: "NONE (public market data only, no account/order API)",
    fetchedAtIso: new Date().toISOString(),
    symbols: {},
  };
  for (const symbol of SYMBOLS) {
    process.stdout.write(`${symbol} binance funding from ${new Date(FETCH_FROM).toISOString()}\n`);
    const records = await fetchFunding(symbol);
    if (!records.length) throw new Error(`no proxy funding for ${symbol}`);
    out.symbols[symbol] = {
      symbol,
      recordCount: records.length,
      firstIso: new Date(records[0].timestamp).toISOString(),
      lastIso: new Date(records.at(-1).timestamp).toISOString(),
      intervalHours: records.length > 1 ? round((records.at(-1).timestamp - records[0].timestamp) / 3600000 / (records.length - 1), 3) : null,
      records,
    };
    process.stdout.write(`  ${symbol} records=${records.length} ${out.symbols[symbol].firstIso} ~ ${out.symbols[symbol].lastIso}\n`);
  }
  await mkdir(OUT_ROOT, { recursive: true });
  await writeFile(resolve(OUT_ROOT, "stage5-proxy-funding.json"), `${JSON.stringify(out, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  process.stdout.write(`wrote stage5-proxy-funding.json\n`);
};

main().catch((e) => { process.stderr.write(`${e?.stack ?? e}\n`); process.exitCode = 1; });

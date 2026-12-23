// 리치(AI 13인 분석) 공개 신호 기록기 — 읽기 전용. 주문·인증 없음.
// 근거: richtrading.github.io/j 앱 코드(lib/hub.js)의 공개 GET /v1/analysis/latest·/v1/analysis/results
// 목적: AI 신호의 적중률(방향·확신도·TP/SL)을 사후 검증하기 위한 원천 기록.
import { readFile, writeFile, appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const HUB = 'https://richtrade.tail03e06c.ts.net';
const DATA = process.env.RICH_TRACKER_DIR ?? '/root/seungjae20260713/data/rich-ai-tracker';
const SYM_MAP = { BTC: 'BTCUSDT', ETH: 'ETHUSDT', SOL: 'SOLUSDT', XRP: 'XRPUSDT', DOGE: 'DOGEUSDT' };

async function getJson(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: ctl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; } finally { clearTimeout(timer); }
}

async function binancePrice(sym) {
  const k = await getJson(`https://fapi.binance.com/fapi/v1/ticker/price?symbol=${sym}USDT`);
  const v = Number(k?.price);
  return Number.isFinite(v) && v > 0 ? v : null;
}

async function main() {
  await mkdir(DATA, { recursive: true });
  const seenFile = path.join(DATA, 'seen.json');
  const sigFile = path.join(DATA, 'signals.jsonl');
  const resFile = path.join(DATA, 'results-snapshots.jsonl');
  let seen = {};
  try { seen = JSON.parse(await readFile(seenFile, 'utf8')); } catch { seen = {}; }
  const latest = await getJson(`${HUB}/v1/analysis/latest`);
  const nowIso = new Date().toISOString();
  const added = [];
  if (latest && latest.ok === true) {
    const rows = [];
    if (latest.analysis && latest.analysis.id) rows.push(latest.analysis);
    for (const s of Array.isArray(latest.bySymbol) ? latest.bySymbol : []) rows.push(s);
    for (const row of rows) {
      if (!row || !row.id || !row.symbol) continue;
      const key = `${row.id}:${row.symbol}`;
      if (seen[key]) continue;
      const binSym = SYM_MAP[row.symbol] ?? null;
      const price = binSym ? await binancePrice(row.symbol) : null;
      const rec = {
        key, firstSeenAt: nowIso, hubAt: row.at ?? null, id: row.id, symbol: row.symbol,
        action: row.action ?? null, confidence: row.confidence ?? null,
        plan: row.plan ?? null, pm: row.pm ?? row.pmDecision ?? null,
        binanceSymbol: binSym, firstSeenBinancePrice: price,
        mode: row.mode ?? latest.analysis?.mode ?? null,
      };
      seen[key] = nowIso;
      // plan 이 나중에 붙는 경우(bySymbol에는 없음)는 그대로 두고, analysis 행은 plan 포함.
      await appendFile(sigFile, JSON.stringify(rec) + '\n');
      added.push(rec);
    }
    if (latest.sched) {
      // 스케줄러 상태는 매번 기록(작은 파일)
      await appendFile(path.join(DATA, 'sched.jsonl'), JSON.stringify({ at: nowIso, sched: latest.sched, autopilot: latest.autopilot ?? null }) + '\n');
    }
  }
  const results = await getJson(`${HUB}/v1/analysis/results`);
  if (results && results.ok === true) {
    await appendFile(resFile, JSON.stringify({ at: nowIso, days: results.days ?? null, summary: results.summary ?? null, items: results.items ?? [] }) + '\n');
  }
  await writeFile(seenFile, JSON.stringify(seen));
  console.log(JSON.stringify({ at: nowIso, added: added.length, okHub: !!latest?.ok, resultsSummary: results?.summary ?? null }));
}

main().catch((e) => { console.error('TRACK_FAIL', String(e?.message ?? e)); process.exitCode = 1; });

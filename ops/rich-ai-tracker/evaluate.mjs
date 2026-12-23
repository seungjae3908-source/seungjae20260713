// 리치 AI 신호 적중률 평가기 — signals.jsonl의 신호를 바이낸스 선물 1분봉으로 사후 채점한다.
// 지표: 방향 적중(15m/1h/4h/24h), 확신도 구간별 승률, 자동모드 규칙(50x, TP +10% ROE=가격 0.2%, SL -90% ROE=가격 1.8%) 선착 순서.
import { readFile, writeFile } from 'node:fs/promises';

const DATA = process.env.RICH_TRACKER_DIR ?? '/root/seungjae20260713/data/rich-ai-tracker';
const HORIZONS = [['15m', 15], ['1h', 60], ['4h', 240], ['24h', 1440]];
const TP_PCT = 0.2 / 100;   // 50x, +10% margin
const SL_PCT = 1.8 / 100;   // 50x, -90% margin

async function getJson(url) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 12000);
  try { const r = await fetch(url, { signal: ctl.signal }); return r.ok ? await r.json() : null; } catch { return null; } finally { clearTimeout(t); }
}
async function klines(sym, startMs, endMs) {
  const out = [];
  let cur = startMs;
  while (cur < endMs) {
    const part = await getJson(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=1m&startTime=${cur}&endTime=${endMs}&limit=1000`);
    if (!Array.isArray(part) || part.length === 0) break;
    for (const k of part) out.push({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4] });
    const last = part[part.length - 1][0];
    if (last + 60_000 <= cur) break;
    cur = last + 60_000;
    if (part.length < 1000) break;
  }
  return out;
}

function rankOf(conf) { return conf == null ? 'unknown' : conf >= 60 ? '60+' : conf >= 50 ? '50-59' : 'lt50'; }

async function main() {
  let lines = [];
  try { lines = (await readFile(`${DATA}/signals.jsonl`, 'utf8')).split('\n').filter(Boolean); } catch { lines = []; }
  const signals = [];
  const seen = new Set();
  for (const l of lines) {
    try { const r = JSON.parse(l); if (!seen.has(r.key)) { seen.add(r.key); signals.push(r); } } catch {}
  }
  const now = Date.now();
  const out = [];
  for (const s of signals) {
    if (!s.binanceSymbol || !['BUY', 'SELL'].includes(s.action)) continue;
    const at = Number(s.hubAt ?? Date.parse(s.firstSeenAt));
    if (!Number.isFinite(at)) continue;
    const ageMin = (now - at) / 60000;
    if (ageMin < 15) continue;
    const needMin = Math.min(1440, Math.ceil(ageMin));
    const bars = await klines(s.binanceSymbol, at, at + needMin * 60000);
    if (bars.length === 0) continue;
    const firstSeenMs = Date.parse(s.firstSeenAt);
    const freshAtFirstSeen = Number.isFinite(firstSeenMs) && Math.abs(firstSeenMs - at) <= 5 * 60000;
    const base = (freshAtFirstSeen && s.firstSeenBinancePrice) ? s.firstSeenBinancePrice : bars[0].o;
    const dir = s.action === 'BUY' ? 1 : -1;
    const fwd = {};
    for (const [name, mins] of HORIZONS) {
      if (ageMin < mins + 1) { fwd[name] = null; continue; }
      let bar = null;
      for (const b of bars) { if (b.t >= at + mins * 60000) { bar = b; break; } }
      if (!bar) bar = bars[bars.length - 1];
      fwd[name] = (dir * (bar.c / base - 1)) * 100;
    }
    // TP/SL 선착 (봉내 고가/저가 순서: 보수적으로 같은 봉이면 SL 먼저)
    let outcome = null; let hitAtMin = null;
    const tp = base * (1 + dir * TP_PCT), sl = base * (1 - dir * SL_PCT);
    for (const b of bars) {
      const hitTp = dir === 1 ? b.h >= tp : b.l <= tp;
      const hitSl = dir === 1 ? b.l <= sl : b.h >= sl;
      if (hitSl && hitTp) { outcome = 'sl'; hitAtMin = Math.round((b.t - at) / 60000); break; }
      if (hitSl) { outcome = 'sl'; hitAtMin = Math.round((b.t - at) / 60000); break; }
      if (hitTp) { outcome = 'tp'; hitAtMin = Math.round((b.t - at) / 60000); break; }
    }
    if (!outcome && ageMin >= 1440) outcome = 'end';
    out.push({ key: s.key, at, action: s.action, symbol: s.symbol, confidence: s.confidence, confRank: rankOf(s.confidence), base, fwd, outcome, hitAtMin, ageMin: Math.round(ageMin) });
  }
  // 집계
  const agg = {};
  for (const r of out) {
    const a = (agg[r.confRank] ??= { n: 0, dirHit: { '15m': 0, '1h': 0, '4h': 0, '24h': 0 }, dirN: { '15m': 0, '1h': 0, '4h': 0, '24h': 0 }, tp: 0, sl: 0, end: 0, sumFwd: { '15m': 0, '1h': 0, '4h': 0, '24h': 0 } });
    a.n += 1;
    for (const [h] of HORIZONS) {
      if (r.fwd[h] == null) continue;
      a.dirN[h] += 1; if (r.fwd[h] > 0) a.dirHit[h] += 1; a.sumFwd[h] += r.fwd[h];
    }
    if (r.outcome) a[r.outcome] = (a[r.outcome] ?? 0) + 1;
  }
  const summary = {};
  for (const [k, a] of Object.entries(agg)) {
    const g = { n: a.n, tp: a.tp, sl: a.sl, end: a.end, hitRate: {}, avgDirFwdPct: {} };
    for (const [h] of HORIZONS) {
      if (a.dirN[h] > 0) { g.hitRate[h] = Math.round(1000 * a.dirHit[h] / a.dirN[h]) / 10; g.avgDirFwdPct[h] = Math.round(100 * a.sumFwd[h] / a.dirN[h]) / 100; g.dirN = g.dirN ?? {}; g.dirN[h] = a.dirN[h]; }
    }
    summary[k] = g;
  }
  const payload = { generatedAt: new Date().toISOString(), signals: out.length, summary, rows: out };
  await writeFile(`${DATA}/evaluation.json`, JSON.stringify(payload, null, 2));
  console.log(JSON.stringify({ signals: out.length, summary }));
}
main().catch((e) => { console.error('EVAL_FAIL', String(e?.message ?? e)); process.exitCode = 1; });

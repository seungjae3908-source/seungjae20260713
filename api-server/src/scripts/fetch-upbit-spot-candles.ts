import { writeFileSync } from 'node:fs';
const MARKETS = ['KRW-BTC', 'KRW-ETH', 'KRW-SOL', 'KRW-XRP', 'KRW-DOGE', 'KRW-ADA', 'KRW-LINK', 'KRW-AVAX'];
const DAYS = Number(process.argv[2] ?? 90);
const OUT = process.argv[3] ?? `/tmp/spot-bt-candles-${DAYS}.json`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Candle = { openTimeMs: number; open: number; high: number; low: number; close: number; volume: number };
async function fetchPage(market: string, to?: string) {
  const url = new URL('https://api.upbit.com/v1/candles/minutes/5');
  url.searchParams.set('market', market); url.searchParams.set('count', '200');
  if (to) url.searchParams.set('to', to);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (res.ok) return await res.json() as Array<Record<string, unknown>>;
      if (res.status === 429) { await sleep(900); continue; }
    } catch { /* retry */ }
    await sleep(400);
  }
  return [];
}
async function fetchCandles(market: string): Promise<Candle[]> {
  const cutoff = Date.now() - DAYS * 24 * 60 * 60_000;
  const byTime = new Map<number, Candle>();
  let to: string | undefined;
  for (let page = 0; page < Math.ceil((DAYS * 288) / 200) + 10; page += 1) {
    const rows = await fetchPage(market, to);
    if (rows.length === 0) break;
    let oldestMs = Number.POSITIVE_INFINITY; let oldestIso = '';
    for (const row of rows) {
      const iso = String(row.candle_date_time_utc ?? '');
      const openTimeMs = Date.parse(`${iso}Z`);
      if (!Number.isFinite(openTimeMs)) continue;
      byTime.set(openTimeMs, {
        openTimeMs, open: Number(row.opening_price), high: Number(row.high_price),
        low: Number(row.low_price), close: Number(row.trade_price), volume: Number(row.candle_acc_trade_volume),
      });
      if (openTimeMs < oldestMs) { oldestMs = openTimeMs; oldestIso = iso; }
    }
    if (oldestMs <= cutoff || !oldestIso) break;
    to = oldestIso;
    await sleep(110);
  }
  return [...byTime.values()].sort((a, b) => a.openTimeMs - b.openTimeMs).filter((c) => c.openTimeMs >= cutoff);
}
async function main() {
  const data: Record<string, Candle[]> = {};
  for (const market of MARKETS) {
    data[market] = await fetchCandles(market);
    console.log(`${market}: ${data[market]!.length}`);
  }
  writeFileSync(OUT, JSON.stringify(data));
  console.log('saved', OUT);
}
main().catch((e) => { console.error(e); process.exit(1); });

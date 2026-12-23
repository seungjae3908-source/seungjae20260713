/**
 * 코인 소셜·뉴스 스냅샷 수집기 (공시가 없는 코인 시장용).
 *
 * - Bluesky(공개 API, 트위터 대체) + Google News/Cointelegraph RSS 를 기존 코인 뉴스 서비스로 조회한다.
 * - Reddit·X(트위터)는 이 서버 IP/무료 등급에서 막히는 경우가 많아 상태만 정직하게 기록한다(우회·스크래핑 금지).
 * - 결과는 JSONL 스냅샷으로 저장해 향후 학습·분석의 맥락 자료로만 쓴다(TIER_5_UNVERIFIED, 신호 근거 아님).
 * - 주문·실거래 플래그·DB 를 건드리지 않는다.
 */
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getCryptoCommunityUpdates } from '../services/crypto-news.service';
import {
  DEFAULT_CRYPTO_SOCIAL_UNIVERSE,
  computeCryptoSocialFeatures,
  normalizeSocialSymbol,
} from '../research/crypto-social-features';

type Args = { outDir: string; symbols: string[]; lookbackDays: number };

function parseArgs(argv: string[]): Args {
  let outDir = process.env.CRYPTO_SOCIAL_OUT_DIR?.trim() || '/opt/stock-app/data/ml/social';
  let symbols: string[] = [...DEFAULT_CRYPTO_SOCIAL_UNIVERSE];
  let lookbackDays = 3;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out-dir' && argv[i + 1]) { outDir = argv[++i]; continue; }
    if (a === '--symbols' && argv[i + 1]) { symbols = argv[++i].split(',').map((s) => s.trim()).filter(Boolean); continue; }
    if (a === '--lookback-days' && argv[i + 1]) { lookbackDays = Math.max(1, Number(argv[++i]) || 3); continue; }
  }
  return { outDir, symbols: [...new Set(symbols.map(normalizeSocialSymbol).filter(Boolean))], lookbackDays };
}

async function probeReddit(): Promise<{ provider: string; ok: boolean; count: number; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch('https://old.reddit.com/r/CryptoCurrency/new.json?limit=25', {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; seungjae-stock-app/1.0)' },
      signal: controller.signal,
    });
    if (!res.ok) return { provider: 'reddit', ok: false, count: 0, error: `HTTP_${res.status}` };
    const json = await res.json().catch(() => null) as any;
    const count = Array.isArray(json?.data?.children) ? json.data.children.length : 0;
    return { provider: 'reddit', ok: true, count };
  } catch (error) {
    return { provider: 'reddit', ok: false, count: 0, error: error instanceof Error ? error.name === 'AbortError' ? 'TIMEOUT' : error.message.slice(0, 80) : 'unknown' };
  } finally {
    clearTimeout(timer);
  }
}

function probeTwitterConfig(): { provider: string; ok: boolean; count: number; error?: string } {
  const hasBearer = Boolean(process.env.X_BEARER_TOKEN?.trim() || process.env.TWITTER_BEARER_TOKEN?.trim());
  return hasBearer
    ? { provider: 'twitter', ok: false, count: 0, error: 'NOT_IMPLEMENTED_FREE_TIER' }
    : { provider: 'twitter', ok: false, count: 0, error: 'NOT_CONFIGURED' };
}

function kstDate(now = new Date()): string {
  return new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await mkdir(args.outDir, { recursive: true });
  const nowMs = Date.now();
  const at = new Date(nowMs).toISOString();
  const [reddit, twitter] = [await probeReddit(), probeTwitterConfig()];
  const snapshots: Array<Record<string, unknown>> = [];
  const failures: Array<{ symbol: string; error: string }> = [];
  for (const symbol of args.symbols) {
    try {
      const result = await getCryptoCommunityUpdates(symbol);
      const features = computeCryptoSocialFeatures(result.items, args.lookbackDays, nowMs);
      snapshots.push({
        at,
        symbol,
        ok: true,
        providers: result.providers,
        features,
        items: result.items.map((item) => ({
          kind: item.kind, title: item.title.slice(0, 200), url: item.url, source: item.source.slice(0, 80), publishedAt: item.publishedAt,
        })),
        note: '비공식 소셜·뉴스 맥락입니다. 공시 대체나 매매 신호 근거가 아닙니다.',
      });
    } catch (error) {
      failures.push({ symbol, error: error instanceof Error ? error.message.slice(0, 80) : 'unknown' });
      snapshots.push({ at, symbol, ok: false, error: error instanceof Error ? error.message.slice(0, 80) : 'unknown' });
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const okCount = snapshots.filter((row) => row.ok).length;
  const file = path.join(args.outDir, `crypto-social-${kstDate()}.jsonl`);
  await appendFile(file, `${snapshots.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  const bySymbol: Record<string, unknown> = {};
  for (const row of snapshots) if (row.ok) bySymbol[String(row.symbol)] = row;
  const latest = {
    at,
    lookbackDays: args.lookbackDays,
    tier: 'TIER_5_UNVERIFIED',
    usage: 'context-only-learning',
    providers: { reddit, twitter },
    symbols: bySymbol,
    failures,
  };
  const tmp = path.join(args.outDir, `latest.json.tmp-${process.pid}`);
  await writeFile(tmp, JSON.stringify(latest, null, 1), 'utf8');
  await rename(tmp, path.join(args.outDir, 'latest.json'));
  console.log(JSON.stringify({
    at, requested: args.symbols.length, ok: okCount, failed: failures.length,
    reddit: reddit.ok ? 'ok' : (reddit.error ?? 'failed'),
    twitter: twitter.error,
    file,
  }));
  process.exitCode = okCount > 0 ? 0 : 1;
}

await main();

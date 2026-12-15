/**
 * 코인 관련 소식 — 공시(DART/SEC)가 없는 코인 시장용 대체 정보원.
 *
 * 소스:
 *  - Google News RSS(코인 심볼 검색, 최신 3일) — 한국어/영어 기사 제목·원문 링크
 *  - Bluesky 공개 검색 API — 트위터·레딧 같은 공개 소셜 피드
 *    (Reddit 은 이 서버 IP 에서 403/429 로 차단되어 사용하지 않는다)
 *
 * 원칙:
 *  - 응답에 없는 기사·게시물을 만들지 않는다.
 *  - 검색어(심볼)가 제목/본문에 실제로 들어간 항목만 남긴다(다른 종목 기사 섞임 방지).
 *  - 날짜를 읽을 수 없거나 3일 창 밖인 항목은 버린다.
 */
import { cached } from '../lib/cache';
import { rssDateToIso } from '../lib/rss-date';

export type CryptoCommunityItem = {
  kind: 'news' | 'social';
  title: string;
  url: string;
  source: string;
  publishedAt: string;
  /** 제공처 설명/게시물 본문. 제목 반복이거나 없으면 null. */
  summary: string | null;
};

type SourceResult = {
  provider: string;
  ok: boolean;
  items: CryptoCommunityItem[];
  error?: string;
};

const CACHE_TTL_MS = 60_000;
const WINDOW_DAYS = 3;
const MAX_ITEMS = 8;
const USER_AGENT = 'Mozilla/5.0 (compatible; seungjae-stock-app/1.0)';

/** 한국어 기사에서 심볼 대신 쓰는 코인 이름(제목 매칭용). */
const COIN_ALIASES: Record<string, string[]> = {
  BTC: ['비트코인', 'bitcoin'],
  ETH: ['이더리움', 'ethereum', 'ether'],
  XRP: ['리플', 'ripple'],
  SOL: ['솔라나', 'solana'],
  DOGE: ['도지코인', '도지', 'dogecoin'],
  ADA: ['에이다', 'cardano'],
  STRK: ['스타크넷', 'starknet'],
  AVAX: ['아발란체', 'avalanche'],
  DOT: ['폴카닷', 'polkadot'],
  LINK: ['체인링크', 'chainlink'],
  ARB: ['아비트럼', 'arbitrum'],
  SUI: ['수이', 'sui'],
  SEI: ['세이', 'sei'],
  APT: ['앱토스', 'aptos'],
  NEAR: ['니어', 'near'],
  ATOM: ['코스모스', 'cosmos'],
  TRX: ['트론', 'tron'],
  BNB: ['비앤비', 'bnb'],
  PEPE: ['페페', 'pepe'],
  WIF: ['dogwifhat', 'wif'],
  ENA: ['에테나', 'ethena'],
};

/** 'FIGHTUSDT' · 'KRW-XRP' · 'XRP' → 검색용 코인 심볼('FIGHT' · 'XRP' · 'XRP'). */
export function normalizeCryptoSymbol(raw: string): string {
  const upper = String(raw ?? '').trim().toUpperCase();
  const stripped = upper.replace(/^(KRW-|USD-|USDT-)/, '');
  const withoutQuote = stripped.replace(/(USDT|USDC|BUSD|KRW|USD)$/, '');
  return withoutQuote || stripped || upper;
}

function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');
}

function xmlTag(block: string, tag: string): string {
  const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block);
  if (!match) return '';
  return decodeXml(match[1]).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function cleanSummary(raw: string, title: string, source: string): string | null {
  const text = decodeXml(String(raw ?? ''))
    .replace(/&nbsp;/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  let rest = text;
  for (const part of [title, source]) {
    if (part && rest.includes(part)) rest = rest.split(part).join(' ');
  }
  rest = rest.replace(/\s+/g, ' ').trim();
  if (rest.length < 12) return null;
  if (rest.toLowerCase() === title.trim().toLowerCase()) return null;
  return rest.slice(0, 400);
}

function textMatchesToken(text: string, token: string): boolean {
  const lower = text.toLowerCase();
  const aliases = COIN_ALIASES[token] ?? [];
  if (aliases.some((alias) => lower.includes(alias.toLowerCase()))) return true;
  // 영문 심볼은 대문자 단어 경계로만 맞춘다 — 'FIGHT'(종목)와 일반 영단어 'fight' 를 구분한다.
  if (/^[A-Z0-9]{2,12}$/.test(token)) {
    const boundary = new RegExp(`(^|[^A-Za-z0-9])${token}([^A-Za-z0-9]|$)`);
    return boundary.test(text);
  }
  return text.toUpperCase().includes(token);
}

function withinWindow(iso: string | null, fromMs: number, untilMs: number): iso is string {
  if (!iso) return false;
  const at = Date.parse(iso);
  return Number.isFinite(at) && at >= fromMs && at <= untilMs;
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 8000): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP_${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextWithTimeout(url: string, timeoutMs = 8000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/xml;q=0.9, */*;q=0.8' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP_${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGoogleNews(token: string, fromMs: number, untilMs: number): Promise<CryptoCommunityItem[]> {
  const query = `"${token}" crypto when:7d`;
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=ko&gl=KR&ceid=KR:ko`;
  const xml = await fetchTextWithTimeout(url);
  const items: CryptoCommunityItem[] = [];
  for (const block of xml.match(/<item>[\s\S]*?<\/item>/g) ?? []) {
    const source = xmlTag(block, 'source') || 'Google News';
    let title = xmlTag(block, 'title');
    const suffix = source ? ` - ${source}` : '';
    if (suffix && title.endsWith(suffix)) title = title.slice(0, -suffix.length).trim();
    const link = xmlTag(block, 'link');
    const publishedAt = rssDateToIso(xmlTag(block, 'pubDate'));
    if (!title || !/^https?:\/\//i.test(link)) continue;
    if (!textMatchesToken(title, token)) continue;
    if (!withinWindow(publishedAt, fromMs, untilMs)) continue;
    items.push({ kind: 'news', title, url: link, source, publishedAt, summary: cleanSummary(xmlTag(block, 'description'), title, source) });
  }
  return items;
}

async function fetchCointelegraph(token: string, fromMs: number, untilMs: number): Promise<CryptoCommunityItem[]> {
  const xml = await fetchTextWithTimeout('https://cointelegraph.com/rss');
  const items: CryptoCommunityItem[] = [];
  for (const block of xml.match(/<item>[\s\S]*?<\/item>/g) ?? []) {
    const title = xmlTag(block, 'title');
    const link = xmlTag(block, 'link');
    const publishedAt = rssDateToIso(xmlTag(block, 'pubDate'));
    if (!title || !/^https?:\/\//i.test(link)) continue;
    if (!textMatchesToken(title, token)) continue;
    if (!withinWindow(publishedAt, fromMs, untilMs)) continue;
    items.push({ kind: 'news', title, url: link, source: 'Cointelegraph', publishedAt, summary: cleanSummary(xmlTag(block, 'description'), title, 'Cointelegraph') });
  }
  return items;
}

async function fetchBingNews(token: string, fromMs: number, untilMs: number): Promise<CryptoCommunityItem[]> {
  const url = `https://www.bing.com/news/search?q=${encodeURIComponent(`${token} crypto`)}&format=RSS`;
  const xml = await fetchTextWithTimeout(url);
  const items: CryptoCommunityItem[] = [];
  for (const block of xml.match(/<item>[\s\S]*?<\/item>/g) ?? []) {
    const title = xmlTag(block, 'title');
    const rawLink = xmlTag(block, 'link');
    const source = xmlTag(block, 'News:Source') || 'Bing News';
    const publishedAt = rssDateToIso(xmlTag(block, 'pubDate'));
    if (!title || !rawLink) continue;
    if (!textMatchesToken(title, token)) continue;
    if (!withinWindow(publishedAt, fromMs, untilMs)) continue;
    // Bing RSS 링크는 apiclick 리다이렉트라 원문 url 파라미터를 꺼내 쓴다.
    let link = rawLink;
    const redirect = /[?&]url=([^&]+)/.exec(rawLink);
    if (redirect) {
      try {
        const decoded = decodeURIComponent(redirect[1]);
        if (/^https?:\/\//i.test(decoded)) link = decoded;
      } catch { /* 원문 링크를 못 꺼내면 원래 링크를 쓴다 */ }
    }
    items.push({ kind: 'news', title, url: link, source, publishedAt, summary: cleanSummary(xmlTag(block, 'description'), title, source) });
  }
  return items;
}

function blueskyPostUrl(uri: string, handle: string | null | undefined, url: string | null | undefined): string | null {
  if (url && /^https?:\/\//i.test(url)) return url;
  if (!handle) return null;
  const match = /^at:\/\/[^/]+\/app\.bsky\.feed\.post\/([^/]+)$/.exec(uri ?? '');
  if (!match) return null;
  return `https://bsky.app/profile/${handle}/post/${match[1]}`;
}

async function fetchBluesky(token: string, fromMs: number, untilMs: number): Promise<CryptoCommunityItem[]> {
  const url = `https://api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=${encodeURIComponent(`${token} crypto`)}&limit=30&sort=latest`;
  const payload = await fetchJsonWithTimeout(url);
  const posts: any[] = Array.isArray(payload?.posts) ? payload.posts : [];
  const items: CryptoCommunityItem[] = [];
  for (const post of posts) {
    const text = String(post?.record?.text ?? '').replace(/\s+/g, ' ').trim();
    if (text.length < 12) continue;
    if (!textMatchesToken(text, token)) continue;
    const createdAt = typeof post?.record?.createdAt === 'string' ? post.record.createdAt : null;
    const iso = withinWindow(createdAt, fromMs, untilMs) ? createdAt : null;
    if (!iso) continue;
    const handle = String(post?.author?.handle ?? '').trim();
    const link = blueskyPostUrl(String(post?.uri ?? ''), handle, post?.record?.embed?.external?.uri ?? null);
    if (!link) continue;
    const title = text.length > 140 ? `${text.slice(0, 140)}…` : text;
    items.push({
      kind: 'social',
      title,
      url: link,
      source: handle ? `@${handle} · Bluesky` : 'Bluesky',
      publishedAt: new Date(iso).toISOString(),
      summary: text.length > title.length ? text.slice(0, 400) : null,
    });
  }
  return items;
}

function dedupeAndSort(items: CryptoCommunityItem[]): CryptoCommunityItem[] {
  const seen = new Set<string>();
  const out: CryptoCommunityItem[] = [];
  for (const item of items.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))) {
    const key = `${item.kind}:${item.url}:${item.title.slice(0, 40)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

async function loadCryptoCommunityUpdates(rawSymbol: string): Promise<{
  ok: boolean;
  symbol: string;
  windowDays: number;
  items: CryptoCommunityItem[];
  providers: Array<{ provider: string; ok: boolean; count: number; error?: string }>;
  updatedAt: string;
}> {
  const token = normalizeCryptoSymbol(rawSymbol);
  const nowMs = Date.now();
  const fromMs = nowMs - WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const untilMs = nowMs + 60_000;

  const run = async (provider: string, loader: () => Promise<CryptoCommunityItem[]>): Promise<SourceResult> => {
    try {
      return { provider, ok: true, items: await loader() };
    } catch (error) {
      return { provider, ok: false, items: [], error: error instanceof Error ? error.message : 'unknown' };
    }
  };

  // 뉴스: Google News 우선, 실패·0건이면 Bing News → Cointelegraph 순으로 보완. 소셜: Bluesky.
  const newsMain = await run('google-news', () => fetchGoogleNews(token, fromMs, untilMs));
  const newsExtra: SourceResult[] = [];
  if (!newsMain.ok || newsMain.items.length === 0) {
    const bing = await run('bing-news', () => fetchBingNews(token, fromMs, untilMs));
    newsExtra.push(bing);
    if (!bing.ok || bing.items.length === 0) {
      newsExtra.push(await run('cointelegraph', () => fetchCointelegraph(token, fromMs, untilMs)));
    }
  }
  const social = await run('bluesky', () => fetchBluesky(token, fromMs, untilMs));

  const results = [newsMain, ...newsExtra, social];
  if (results.every((result) => !result.ok)) {
    throw new Error('CRYPTO_NEWS_ALL_PROVIDERS_FAILED');
  }
  const newsItems = results.filter((result) => result.provider !== 'bluesky').flatMap((result) => result.items);
  const socialItems = social.ok ? social.items.slice(0, 4) : [];
  const items = dedupeAndSort([...newsItems, ...socialItems]).slice(0, MAX_ITEMS);
  return {
    ok: true,
    symbol: token,
    windowDays: WINDOW_DAYS,
    items,
    providers: results.map((result) => ({
      provider: result.provider,
      ok: result.ok,
      count: result.items.length,
      ...(result.ok ? {} : { error: result.error }),
    })),
    updatedAt: new Date(nowMs).toISOString(),
  };
}

export function getCryptoCommunityUpdates(rawSymbol: string) {
  const token = normalizeCryptoSymbol(rawSymbol);
  if (!token) return Promise.reject(new Error('CRYPTO_SYMBOL_REQUIRED'));
  return cached(`crypto:community:${token}`, CACHE_TTL_MS, () => loadCryptoCommunityUpdates(token));
}

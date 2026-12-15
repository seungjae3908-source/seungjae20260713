/**
 * 종합분석에 붙이는 외부 근거(공시·뉴스·재무·수급) 정리.
 *
 * 원칙:
 * - 최신 3일 이내 항목만 남긴다(대표 지시).
 * - 응답에 없는 값·오래된 값(예: 2018년 재무)을 최신처럼 쓰지 않는다. 없으면 null.
 * - 뉴스·공시 '제목'은 방향 점수에 넣지 않는다. 제목에 위험 키워드가 보이면
 *   '제목에 포함됨' 사실만 알린다(감성 추정 금지).
 */

export type EvidenceKind = 'news' | 'disclosure';

export type EvidenceItem = {
  kind: EvidenceKind;
  title: string;
  url: string | null;
  source: string | null;
  atMs: number;
  dateLabel: string;
  /** 제공처가 함께 준 짧은 설명. 제목을 그대로 반복하거나 없으면 null. */
  summary: string | null;
};

export type EvidenceBundle = {
  news: EvidenceItem[];
  disclosures: EvidenceItem[];
  /** 제목에서 발견된 위험 키워드(사실 표시용) */
  cautionKeywords: string[];
  windowDays: number;
  /** 3일 창 안의 전체 개수(표시 목록은 maxPerKind 로 자른다) */
  newsTotal: number;
  disclosureTotal: number;
};

export type FinancialEvidence = {
  period: string;
  revenueYoY: number | null;
  operatingIncomeYoY: number | null;
  netIncomeYoY: number | null;
};

export type FlowEvidence = {
  label: string;
  value: string;
  read: string;
  tone: 'ok' | 'warn' | 'error' | 'idle';
};

const CAUTION_KEYWORDS = [
  '유상증자',
  '전환사채',
  '신주인수권',
  '감자',
  '상장폐지',
  '거래정지',
  '관리종목',
  '최대주주 변경',
  '최대주주변경',
  '횡령',
  '배임',
  '불성실공시',
];

const KST_FORMATTER = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** epoch ms → 'MM.DD HH:mm'(KST) */
export function kstShortLabel(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const parts = KST_FORMATTER.formatToParts(new Date(ms));
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const month = pick('month').replace(/[^0-9]/g, '');
  const day = pick('day').replace(/[^0-9]/g, '');
  const hour = pick('hour').replace(/[^0-9]/g, '');
  const minute = pick('minute').replace(/[^0-9]/g, '');
  return `${pad(Number(month))}.${pad(Number(day))} ${pad(Number(hour))}:${pad(Number(minute))}`;
}

/** DART(YYYYMMDD) · SEC(YYYY-MM-DD) · ISO · epoch 를 모두 ms 로 읽는다. */
export function parseEvidenceStamp(value: unknown, market?: 'KR' | 'US'): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value > 1e9 ? value * 1000 : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  let match = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (match) {
    const ms = Date.parse(`${match[1]}-${match[2]}-${match[3]}T00:00:00+09:00`);
    return Number.isFinite(ms) ? ms : null;
  }
  match = /^(\d{4})[.\-/](\d{2})[.\-/](\d{2})$/.exec(text);
  if (match) {
    const zone = market === 'US' ? '-05:00' : '+09:00';
    const ms = Date.parse(`${match[1]}-${match[2]}-${match[3]}T00:00:00${zone}`);
    return Number.isFinite(ms) ? ms : null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function textOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed : null;
}

function urlOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

/**
 * 제공처 요약 — 제목을 그대로 반복하는 값(Google News RSS description 등)은 버린다.
 * 남는 설명이 없으면 null 을 돌려주고, 화면은 원문 링크만 안내한다(요약을 지어내지 않는다).
 */
function summaryOf(row: Record<string, unknown>, title: string): string | null {
  const raw = textOf(row.summary) ?? textOf(row.description) ?? textOf(row.abstract) ?? textOf(row.snippet);
  if (!raw) return null;
  const cleaned = raw.replace(/&nbsp;/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  const compact = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
  const titleKey = compact(title);
  const cleanedKey = compact(cleaned);
  if (cleanedKey === titleKey || cleanedKey.includes(titleKey)) return null;
  if (titleKey.includes(cleanedKey)) return null;
  return cleaned;
}

function asRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object') : [];
}

/**
 * 공시·뉴스 응답에서 최신 N일 이내 항목만 뽑는다.
 * 날짜를 읽을 수 없는 행은 버린다(언제 것인지 모르는 자료를 최신으로 넣지 않는다).
 */
export function collectRecentMarketEvidence(input: {
  news?: unknown;
  disclosures?: unknown;
  nowMs: number;
  windowDays?: number;
  market?: 'KR' | 'US';
  maxPerKind?: number;
}): EvidenceBundle {
  const windowDays = input.windowDays ?? 3;
  const maxPerKind = input.maxPerKind ?? 4;
  const windowMs = windowDays * 24 * 60 * 60 * 1000;
  const from = input.nowMs - windowMs;
  const until = input.nowMs + 60_000; // 약간의 시계 오차 허용

  const collect = (
    kind: EvidenceKind,
    raw: unknown,
    stampFields: string[],
    kindLabel: string,
  ): EvidenceItem[] => {
    const seen = new Set<string>();
    const items: EvidenceItem[] = [];
    for (const row of asRows(raw)) {
      const title = textOf(row.title) ?? textOf(row.report_nm) ?? textOf(row.headline);
      if (!title) continue;
      let atMs: number | null = null;
      for (const field of stampFields) {
        atMs = parseEvidenceStamp(row[field], input.market);
        if (atMs != null) break;
      }
      if (atMs == null || atMs < from || atMs > until) continue;
      const url = urlOf(row.url) ?? urlOf(row.link);
      const source = textOf(row.source) ?? textOf(row.flr_nm) ?? textOf(row.press) ?? kindLabel;
      const dedupeKey = `${url ?? ''}|${title}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      items.push({ kind, title, url, source, atMs, dateLabel: kstShortLabel(atMs), summary: summaryOf(row, title) });
    }
    items.sort((left, right) => right.atMs - left.atMs);
    return items;
  };

  const newsAll = collect('news', input.news, ['publishedAt', 'pubDate', 'date', 'updatedAt'], '뉴스');
  const disclosuresAll = collect(
    'disclosure',
    input.disclosures,
    ['acceptedAt', 'publishedAt', 'date', 'filingDate', 'rcept_dt'],
    '공시',
  );
  const titles = [...disclosuresAll, ...newsAll].map((item) => item.title);
  const cautionKeywords = CAUTION_KEYWORDS.filter((keyword) => titles.some((title) => title.includes(keyword)));

  return {
    news: newsAll.slice(0, maxPerKind),
    disclosures: disclosuresAll.slice(0, maxPerKind),
    cautionKeywords,
    windowDays,
    newsTotal: newsAll.length,
    disclosureTotal: disclosuresAll.length,
  };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function yoyPercent(current: number | null, previous: number | null): number | null {
  if (current == null || previous == null) return null;
  if (previous === 0) return null;
  return ((current - previous) / Math.abs(previous)) * 100;
}

/**
 * 연간 재무에서 전년 대비 증감률을 뽑는다.
 * - 최근 2년 안의 연간 데이터만 쓴다(오래된 자료를 최신처럼 보여주지 않는다).
 * - 매출·영업이익·순이익이 모두 없으면 null.
 */
export function extractFinancialEvidence(payload: unknown, nowMs: number): FinancialEvidence | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const nested = (root.financials && typeof root.financials === 'object' ? root.financials : root) as Record<string, unknown>;
  const annual = asRows(nested.annual ?? root.annual);
  if (annual.length < 2) return null;

  const byYear = new Map<number, { period: string; row: Record<string, unknown> }>();
  for (const row of annual) {
    const period = textOf(row.period);
    if (!period) continue;
    const match = /^(\d{4})$/.exec(period);
    if (!match) continue; // 분기·월 표기는 연간 비교에서 제외한다
    const year = Number(match[1]);
    if (!byYear.has(year)) byYear.set(year, { period, row });
  }
  const years = [...byYear.keys()].sort((a, b) => b - a);
  if (years.length < 2) return null;
  const latestYear = years[0];
  const currentYear = new Date(nowMs).getUTCFullYear();
  if (latestYear < currentYear - 2) return null; // 너무 오래된 재무는 쓰지 않는다
  const previousYear = years.find((year) => year === latestYear - 1);
  if (previousYear == null) return null;

  const latest = byYear.get(latestYear)!;
  const previous = byYear.get(previousYear)!;
  const revenueYoY = yoyPercent(finiteNumber(latest.row.revenue), finiteNumber(previous.row.revenue));
  const operatingIncomeYoY = yoyPercent(finiteNumber(latest.row.operatingIncome), finiteNumber(previous.row.operatingIncome));
  const netIncomeYoY = yoyPercent(finiteNumber(latest.row.netIncome), finiteNumber(previous.row.netIncome));
  if (revenueYoY == null && operatingIncomeYoY == null && netIncomeYoY == null) return null;
  return { period: latest.period, revenueYoY, operatingIncomeYoY, netIncomeYoY };
}

/** 비트겟 공개 롱/숏 비중(/api/crypto/futures/:symbol/flow) */
export function extractFuturesFlow(payload: unknown): FlowEvidence | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const data = (root.data && typeof root.data === 'object' ? root.data : root) as Record<string, unknown>;
  const longRatio = finiteNumber(data.longRatio);
  const shortRatio = finiteNumber(data.shortRatio);
  if (longRatio == null && shortRatio == null) return null;
  const longPercent = longRatio != null ? longRatio * 100 : null;
  const shortPercent = shortRatio != null ? shortRatio * 100 : null;
  const longText = longPercent != null ? `${longPercent.toFixed(1)}%` : '—';
  const shortText = shortPercent != null ? `${shortPercent.toFixed(1)}%` : '—';
  const bias = longPercent != null && shortPercent != null
    ? (longPercent > shortPercent ? '롱 우세' : longPercent < shortPercent ? '숏 우세' : '균형')
    : '방향 미확정';
  return {
    label: '선물 수급(공개)',
    value: `롱 ${longText} · 숏 ${shortText}`,
    read: `비트겟 공개 포지션 비중으로 ${bias}입니다. 방향 점수에는 넣지 않고 참고로만 표시합니다.`,
    tone: 'idle',
  };
}

function signedCount(value: number | null): string {
  if (value == null) return '—';
  const rounded = Math.round(value);
  return `${rounded >= 0 ? '+' : ''}${rounded.toLocaleString('ko-KR')}`;
}

/** 국내 수급(/api/stocks/:ticker/market-flow) — 제공처 응답이 없으면 null */
export function extractKrFlow(payload: unknown): FlowEvidence | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  if (root.available !== true) return null;
  const rows = asRows(root.rows);
  const latest = rows[0];
  if (!latest) return null;
  const foreign = finiteNumber(latest.foreign);
  const institution = finiteNumber(latest.institution);
  if (foreign == null && institution == null) return null;
  const date = textOf(latest.date) ?? null;
  return {
    label: '투자자 수급(최근)',
    value: `외국인 순매매 ${signedCount(foreign)} · 기관 순매매 ${signedCount(institution)}`,
    read: `${date ? `${date} 기준 · ` : ''}네이버 금융 공개 표의 순매매 값입니다. 방향 점수에는 넣지 않고 참고로만 표시합니다.`,
    tone: 'idle',
  };
}

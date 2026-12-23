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
  /** 밸류에이션·수익성 지표(제공처가 준 값만, 없으면 null) */
  per?: number | null;
  pbr?: number | null;
  roe?: number | null;
  debtRatio?: number | null;
  marketCap?: number | null;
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
    // 국내(DART)는 '2024', 해외(SEC 10-K)는 '2025-09'처럼 기간 끝 월이 붙는다.
    // 연간 배열만 받으므로 연도만 읽어 비교한다(예전에는 4자리만 통과시켜 해외 재무가 통째로 빠졌다).
    const match = /^(\d{4})(?:[.\-/]\d{1,2})?$/.exec(period);
    if (!match) continue;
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
  const ratiosSource = (
    nested.ratios && typeof nested.ratios === 'object'
      ? nested.ratios
      : root.ratios && typeof root.ratios === 'object'
        ? root.ratios
        : {}
  ) as Record<string, unknown>;
  const per = finiteNumber(ratiosSource.per) ?? finiteNumber(latest.row.per);
  const pbr = finiteNumber(ratiosSource.pbr) ?? finiteNumber(latest.row.pbr);
  const roe = finiteNumber(ratiosSource.roe) ?? finiteNumber(latest.row.roe);
  const debtRatio = finiteNumber(ratiosSource.debtRatio) ?? finiteNumber(latest.row.debtRatio);
  const marketCap = finiteNumber(nested.marketCap) ?? finiteNumber(root.marketCap);
  const hasYoY = revenueYoY != null || operatingIncomeYoY != null || netIncomeYoY != null;
  const hasRatio = per != null || pbr != null || roe != null || debtRatio != null;
  if (!hasYoY && !hasRatio) return null;
  const periodLabel = /^\d{4}$/.test(latest.period) ? latest.period : String(latestYear);
  return { period: periodLabel, revenueYoY, operatingIncomeYoY, netIncomeYoY, per, pbr, roe, debtRatio, marketCap };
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
  const longLiq = finiteNumber(data.longLiquidationAmount);
  const shortLiq = finiteNumber(data.shortLiquidationAmount);
  const liqCount = finiteNumber(data.liquidationCount);
  const liqNote = liqCount != null && liqCount > 0 && (longLiq != null || shortLiq != null)
    ? ` 최근 공개 청산 ${Math.round(liqCount)}건(롱 ${compactNumber(longLiq)} / 숏 ${compactNumber(shortLiq)}).`
    : '';
  return {
    label: '선물 롱·숏 비중(공개)',
    value: `롱 ${longText} · 숏 ${shortText}`,
    read: `비트겟 공개 포지션 비중으로 ${bias}입니다.${liqNote} 방향 점수에는 넣지 않고 참고로만 표시합니다.`,
    tone: 'idle',
  };
}

function compactNumber(value: number | null): string {
  if (value == null) return '—';
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return value.toLocaleString('ko-KR', { maximumFractionDigits: 4 });
}

/** 비트겟 선물 스냅샷(/api/crypto/futures/:symbol/snapshot) — 미결제약정(OI)·펀딩비·베이시스 */
export function extractFuturesPosition(payload: unknown): FlowEvidence | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const data = (root.data && typeof root.data === 'object' ? root.data : root) as Record<string, unknown>;
  const openInterest = finiteNumber(data.openInterest);
  const oiChange = finiteNumber(data.openInterestChangePercent);
  const fundingRate = finiteNumber(data.fundingRate);
  const basisPercent = finiteNumber(data.basisPercent);
  const priceChange = finiteNumber(data.change24hPercent);
  if (openInterest == null && fundingRate == null && basisPercent == null) return null;
  const parts: string[] = [];
  if (openInterest != null) {
    parts.push(`OI ${compactNumber(openInterest)}${oiChange != null ? ` (${oiChange >= 0 ? '+' : ''}${oiChange.toFixed(2)}%)` : ''}`);
  }
  if (fundingRate != null) parts.push(`펀딩 ${(fundingRate * 100).toFixed(4)}%`);
  if (basisPercent != null) parts.push(`베이시스 ${basisPercent >= 0 ? '+' : ''}${basisPercent.toFixed(3)}%`);
  const readParts: string[] = [];
  // OI 설명 — 용어를 모르면 숫자만으로는 의미를 알 수 없어 항상 뜻을 먼저 붙인다.
  if (openInterest != null) {
    readParts.push('OI(미결제약정)는 청산되지 않고 남아 있는 선물 계약 수로, 늘면 신규 포지션 유입·줄면 청산이 많은 것입니다.');
  }
  if (oiChange != null) {
    if (Math.abs(oiChange) < 0.5) {
      readParts.push(`OI 변화(${oiChange >= 0 ? '+' : ''}${oiChange.toFixed(2)}%)는 보합 수준이라 포지션 유입·청산이 크지 않습니다.`);
    } else if (priceChange != null) {
      const oiUp = oiChange > 0;
      const priceUp = priceChange > 0;
      readParts.push(
        oiUp && priceUp
          ? `OI가 ${oiChange.toFixed(2)}% 늘고 가격도 ${priceChange.toFixed(2)}% 올라 신규 롱(매수) 포지션 유입으로 해석됩니다.`
          : oiUp && !priceUp
            ? `OI가 ${oiChange.toFixed(2)}% 늘었는데 가격은 ${priceChange.toFixed(2)}% 빠져 신규 숏(매도) 포지션 유입으로 해석됩니다.`
            : !oiUp && priceUp
              ? `OI가 ${Math.abs(oiChange).toFixed(2)}% 줄고 가격이 ${priceChange.toFixed(2)}% 올라 숏 청산(숏 커버링)에 따른 상승으로 해석됩니다.`
              : `OI가 ${Math.abs(oiChange).toFixed(2)}% 줄고 가격도 ${priceChange.toFixed(2)}% 빠져 롱 청산(투매)이 나온 것으로 해석됩니다.`,
      );
    } else {
      readParts.push(Math.abs(oiChange) >= 1.5
        ? `OI가 24시간 전 대비 ${Math.abs(oiChange).toFixed(2)}% ${oiChange > 0 ? '늘어 신규 포지션 유입' : '줄어 포지션 청산'}을 보입니다.`
        : `OI 변화(${oiChange >= 0 ? '+' : ''}${oiChange.toFixed(2)}%)는 보합 수준입니다.`);
    }
  } else {
    readParts.push('이전 OI 표본이 아직 없어 변화율은 계산되지 않았습니다(수집이 쌓이면 표시됩니다).');
  }
  if (fundingRate != null) {
    readParts.push(fundingRate > 0
      ? `펀딩이 양수(${(fundingRate * 100).toFixed(4)}%)라 롱이 숏에게 비용을 부담합니다(롱 과열 신호일 수 있음).`
      : fundingRate < 0
        ? `펀딩이 음수(${(fundingRate * 100).toFixed(4)}%)라 숏이 롱에게 비용을 부담합니다(숏 과열 신호일 수 있음).`
        : '펀딩이 0으로 롱·숏 비용이 균형입니다.');
  }
  return {
    label: '선물 OI·펀딩',
    value: parts.join(' · '),
    read: `${readParts.join(' ')} 비트겟 공개 스냅샷 기준이며 방향 점수에는 넣지 않고 참고로만 표시합니다.`,
    tone: 'idle',
  };
}

/** 업비트 현물 호가 잔량(/api/crypto/spot/orderbook) — 매수/매도 잔량 비중 */
export function extractSpotOrderbook(payload: unknown): FlowEvidence | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const ask = finiteNumber(root.totalAskSize);
  const bid = finiteNumber(root.totalBidSize);
  if (ask == null || bid == null || ask + bid <= 0) return null;
  const bidPercent = (bid / (ask + bid)) * 100;
  const bias = bidPercent >= 60 ? '매수 우세' : bidPercent <= 40 ? '매도 우세' : '균형';
  return {
    label: '현물 호가 수급',
    value: `매수 ${bidPercent.toFixed(1)}% · 매도 ${(100 - bidPercent).toFixed(1)}%`,
    read: `업비트 호가 잔량 기준으로 ${bias}입니다. 방향 점수에는 넣지 않고 참고로만 표시합니다.`,
    tone: 'idle',
  };
}

/** 업비트 현물 24시간 거래대금·고저 위치(/api/crypto/spot/tickers) */
export function extractSpotTrading(payload: unknown): FlowEvidence | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const rows = asRows(root.tickers);
  const row = (rows[0] ?? root) as Record<string, unknown>;
  const tradingValue = finiteNumber(row.tradingValue24h);
  const high = finiteNumber(row.high24h);
  const low = finiteNumber(row.low24h);
  const price = finiteNumber(row.price);
  if (tradingValue == null && high == null && low == null) return null;
  const valueText = tradingValue != null ? `${(tradingValue / 1e8).toFixed(1)}억원` : '—';
  let rangeText = '';
  let rangeRead = '';
  if (high != null && low != null && price != null && high > low) {
    const position = ((price - low) / (high - low)) * 100;
    rangeText = ` · 24h 위치 ${position.toFixed(0)}%`;
    rangeRead = position >= 80
      ? '24시간 고점 부근입니다.'
      : position <= 20
        ? '24시간 저점 부근입니다.'
        : '24시간 범위 중간입니다.';
  }
  return {
    label: '현물 24h 거래대금',
    value: `${valueText}${rangeText}`,
    read: `업비트 24시간 누적 거래대금 ${valueText}입니다. ${rangeRead} 방향 점수에는 넣지 않고 참고로만 표시합니다.`,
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

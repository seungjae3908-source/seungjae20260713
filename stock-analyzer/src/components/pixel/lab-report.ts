/**
 * 연구실 4개 부서(국내주식·해외주식·코인현물·코인선물) — 규칙 기반 에이전트 보고서.
 *
 * - AI(LLM)를 쓰지 않는다. 각 실무 에이전트가 만든 실제 응답(DeptState)을 부서장 에이전트가
 *   정해진 문장 틀에 숫자만 끼워 넣어 "리포터 보고서"로 조립한다.
 * - 데이터가 없으면 지어내지 않고 '자료 없음'으로 적는다.
 * - 매수 추천·목표가·수익 보장 표현을 쓰지 않는다(주문 지시 아님).
 */
import { PIXEL } from '@/lib/pixel-floor';
import type { DeptPick, DeptState, ShortTrendRow } from './departments-board';
import type { SpriteKey } from './sprites';

export type LabLane = 'KR' | 'US' | 'SPOT' | 'FUTURES';
export type LabTone = 'ok' | 'warn' | 'error' | 'idle';

export type LabLaneConfig = {
  key: LabLane;
  label: string;
  desk: string;
  accent: string;
  head: { sprite: SpriteKey; tag: string };
  staff: ReadonlyArray<{ sprite: SpriteKey; tag: string }>;
};

export const LAB_LANES: ReadonlyArray<LabLaneConfig> = Object.freeze([
  {
    key: 'KR', label: '국내주식', desk: '국내주식 데스크', accent: PIXEL.red,
    head: { sprite: 'kr', tag: '데스크장' },
    staff: [{ sprite: 'chartA', tag: '차트' }, { sprite: 'disclosure', tag: '공시' }],
  },
  {
    key: 'US', label: '해외주식', desk: '해외주식 데스크', accent: '#5b8fd6',
    head: { sprite: 'us', tag: '데스크장' },
    staff: [{ sprite: 'news', tag: '뉴스' }, { sprite: 'chartA', tag: '차트' }],
  },
  {
    key: 'SPOT', label: '코인현물', desk: '코인현물 데스크', accent: PIXEL.green,
    head: { sprite: 'spot', tag: '데스크장' },
    staff: [{ sprite: 'strategy', tag: '전략' }, { sprite: 'quality', tag: '품질' }],
  },
  {
    key: 'FUTURES', label: '코인선물', desk: '코인선물 데스크', accent: PIXEL.purple,
    head: { sprite: 'futures', tag: '데스크장' },
    staff: [{ sprite: 'risk', tag: '리스크' }, { sprite: 'ml', tag: 'ML' }],
  },
]);

export function laneConfig(lane: LabLane): LabLaneConfig {
  return LAB_LANES.find((item) => item.key === lane) ?? LAB_LANES[0];
}

export type LabLaneData = {
  laneState: DeptState | null;
  marketState: DeptState | null;
  chartState?: DeptState | null;
  disclosureState?: DeptState | null;
  newsState?: DeptState | null;
  riskState?: DeptState | null;
  qualityState?: DeptState | null;
  researchState?: DeptState | null;
  fundamentalsState?: DeptState | null;
  flowState?: DeptState | null;
  candidates?: DeptPick[];
  candidatesAsOf?: string | null;
  candidatesNote?: string | null;
};

export type LabFinding = { role: string; text: string; tone: LabTone };

export type LabReportLink = { label: string; href: string };
export type LabReportSection = { title: string; lines: string[]; links?: LabReportLink[]; hint?: string };
export type LabEventItem = {
  kind: '공시' | '뉴스' | '소셜';
  title: string;
  meta: string;
  explanation?: string;
  href?: string;
  note?: string;
};
export type LabStockCard = {
  key: string;
  rank: number;
  name: string;
  ticker: string;
  side: string;
  score: number | null;
  price: number | null;
  changePercent: number | null;
  badge: string;
  /** 이 종목 카드의 한 줄 요지(규칙 에이전트가 근거·위험 문구에서 요약). */
  summary: string;
  thesis: string[];
  risks: string[];
  chart?: { status: string; metrics: string[]; details: Array<{ label: string; value: string }> };
  fundamentals?: { status: string; metrics: string[]; rows: Array<{ label: string; value: string }>; extra: Array<{ label: string; value: string; href?: string }> };
  flow?: { status: string; metrics: string[]; rows: Array<{ label: string; value: string }>; trend?: ShortTrendRow[] };
  events?: { disclosures: LabEventItem[]; news: LabEventItem[]; social: LabEventItem[] };
  notes: string[];
};
export type LabComparisonRow = { name: string; ticker: string; side: string; score: string; change: string; reason: string; risk: string };
export type LabReport = {
  headline: string;
  lead: string;
  /** 보고서 핵심 요약 — 시장·후보·1순위·데이터 상태를 한 줄씩. */
  summary: string[];
  sections: LabReportSection[];
  stocks: LabStockCard[];
  comparison: LabComparisonRow[];
  comparisonNote?: string;
  footer: string[];
  disclaimer: string;
};

const DISCLAIMER = '규칙 기반 에이전트가 실제 서버 응답만으로 자동 정리한 보고서입니다. 주문 지시·수익 보장이 아니며, 자동매매는 승격된 전략만 주문합니다.';
const RISK_EXPLAINER = '용어 안내: 위험 항목의 "되돌림 우려"는 가격이 오른 뒤 일부 되돌려질 가능성이 있다는 위험 표시이며, 매수·매도 지시가 아닙니다.';

/** 서버 위험 문구를 방향 지시로 오해하지 않게 뜻을 덧붙인다. */
function explainRisk(text: string): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (!clean) return '위험 문구 없음(서버 응답)';
  if (clean.includes('되돌림')) return `${clean} → 급등분 일부가 조정될 수 있다는 위험 표시(방향 지시 아님)`;
  return clean;
}

function metricValue(state: DeptState | null | undefined, label: string): string | null {
  const hit = state?.metrics.find((metric) => metric.label === label);
  const value = hit?.value?.trim();
  return value && value !== '—' ? value : null;
}

function metricEntries(state: DeptState | null | undefined): Array<{ label: string; value: string }> {
  return (state?.metrics ?? [])
    .map((metric) => ({ label: metric.label, value: metric.value?.trim() ?? '' }))
    .filter((metric) => metric.value && metric.value !== '—');
}

function detailValue(state: DeptState | null | undefined, label: string): string | null {
  const hit = state?.details.find((row) => row.label === label);
  return hit?.value?.trim() || null;
}

function pctIn(text: string | null | undefined): number | null {
  if (!text) return null;
  const hit = text.match(/([+-]?\d+(?:\.\d+)?)\s*%/u);
  if (!hit) return null;
  const parsed = Number(hit[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function directionWord(pct: number | null): string {
  if (pct == null) return '혼조';
  if (pct > 0.05) return '강세';
  if (pct < -0.05) return '약세';
  return '보합';
}

function signedPct(pct: number | null): string {
  if (pct == null) return '—';
  return `${pct > 0 ? '+' : ''}${pct.toFixed(2)}%`;
}

/** 받침 유무에 따라 '였습니다/이었습니다'를 고른다(강세였습니다·보합이었습니다). */
function copula(word: string): string {
  const code = word.trim().slice(-1).charCodeAt(0);
  if (code >= 0xac00 && code <= 0xd7a3) return (code - 0xac00) % 28 ? '이었습니다' : '였습니다';
  return '이었습니다';
}

function moodWord(marketState: DeptState | null): string | null {
  const mood = metricValue(marketState, '기조');
  if (!mood) return null;
  return mood.split(/[\s(]/u)[0] || null;
}

function findIndexLine(marketState: DeptState | null, key: 'KOSPI' | 'NASDAQ'): string | null {
  const hit = metricEntries(marketState).find((metric) => metric.value.toUpperCase().includes(key));
  return hit ? hit.value : null;
}

/** 국내는 기조 지표, 해외는 NASDAQ 등락으로 그 시장의 방향을 읽는다. */
function laneMoodWord(lane: LabLane, marketState: DeptState | null): string | null {
  if (lane === 'US') {
    const line = findIndexLine(marketState, 'NASDAQ');
    return line ? directionWord(pctIn(line)) : null;
  }
  return moodWord(marketState);
}

function isLaneIndexLine(lane: LabLane, text: string): boolean {
  return lane === 'KR'
    ? /KOSPI|KOSDAQ|코스피|코스닥/u.test(text)
    : /NASDAQ|S&P|나스닥|다우|DOW/iu.test(text);
}

function pickSide(pick: DeptPick): string {
  return pick.direction === 'SHORT' ? '숏' : '롱';
}

function pickScore(pick: DeptPick): string {
  return pick.score != null ? ` ${pick.score.toFixed(1)}` : '';
}

function topPickSummary(pick: DeptPick): string {
  return `${pick.name}(${pickSide(pick)}${pickScore(pick)})`;
}

function countPhrase(top: DeptPick | undefined, count: number, noun: string): string {
  if (!top || count <= 0) return '';
  return count === 1 ? `${top.name} 1종목 ${noun}` : `${top.name} 등 ${count}종목 ${noun}`;
}

function clamp(text: string, max = 88): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** 리포트 종목 분류 — 고정 3종목이 아니라 "기준 충족(톱픽) / 나머지(관찰)"로 나눈다. */
const TOP_PICK_MIN_SCORE = 75;
const FUTURES_TOP_MIN_SCORE = 80;
const WATCH_LIST_MAX = 8;

/** 공시 제목을 규칙으로 한 줄 풀이한다(LLM 미사용). */
const FILING_RULES: ReadonlyArray<[RegExp, string]> = [
  [/유상증자/u, '유상증자 · 자금 조달(지분 희석 가능)'],
  [/무상증자/u, '무상증자 · 주식 수 증가(주가 조정)'],
  [/전환사채|신주인수권부사채|교환사채/u, '사채(CB/BW/EB) 발행 · 잠재 희석 가능'],
  [/유형자산.*취득|타법인주식.*취득|출자증권.*취득/u, '자산·지분 취득 · 투자 결정'],
  [/최대주주|대량보유|주요주주.*변동/u, '최대주주·대량보유 변동 · 지배구조 변화'],
  [/주주명부폐쇄|기준일설정/u, '주주명부 기준일 · 배당·권리 행사 기준'],
  [/거래계획/u, '임원·주요주주 거래계획 · 내부자 매매 예고'],
  [/배당/u, '배당 관련 공시'],
  [/합병|분할|영업양수|영업양도/u, '합병·분할·영업 양수도 · 기업 구조 변화'],
  [/공급계약|단일판매/u, '공급계약 체결 · 실적 관련'],
  [/영업\s*\(?잠정\)?\s*실적/u, '실적 공시 · 손익 변동'],
  [/소송/u, '소송·분쟁'],
  [/감사보고서|회계/u, '감사·회계 관련'],
  [/자기주식/u, '자기주식 취득·처분'],
  [/공개매수/u, '공개매수'],
  [/유상감자|감자/u, '자본 감소'],
  [/소유상황|특정증권등/u, '임원·주요주주 지분 변동 보고'],
  [/풍문|보도에\s*대한\s*해명|조회공시/u, '풍문·보도 해명(조회공시)'],
  [/투자판단관련주요경영사항|주요경영사항/u, '주요 경영사항 공시(투자판단 관련)'],
  [/사업보고서|반기보고서|분기보고서/u, '정기보고서(사업·반기·분기)'],
  [/증권발행실적|자금사용내역/u, '증권 발행·자금 사용 실적'],
  [/최대주주등소유주식변동|소유주식변동/u, '최대주주 지분 변동'],
  [/단기차입금|사채권자집회|담보제공/u, '차입·담보·사채 관련'],
];

function explainFiling(title: string): string | undefined {
  const clean = title.replace(/\s+/gu, ' ').trim();
  if (!clean) return undefined;
  if (/^(4)(\s*제출)?$/u.test(clean)) return 'Form 4 · 임원·주요주주 지분 변동';
  if (/^(3|144)(\s*제출)?$/u.test(clean)) return 'Form 3/144 · 내부자 지분·매도 관련';
  if (/8-K/u.test(clean)) return 'Form 8-K · 주요 사건 수시 공시';
  if (/10-Q/u.test(clean)) return 'Form 10-Q · 분기보고서';
  if (/10-K/u.test(clean)) return 'Form 10-K · 연간보고서';
  if (/S-1|S-3/u.test(clean)) return '등록신고서 · 증권 발행·상장 관련';
  if (/424B/u.test(clean)) return '증권 발행 설명서(최종)';
  if (/13G|13D/u.test(clean)) return '대량보유 보고(5%↑)';
  if (/DEF 14A/u.test(clean)) return '주주총회 위임장';
  if (/4 제출/u.test(clean)) return 'Form 4 · 임원·주요주주 지분 변동';
  for (const [pattern, text] of FILING_RULES) {
    if (pattern.test(clean)) return text;
  }
  return undefined;
}

function buildEventItems(data: LabLaneData): { disclosures: LabEventItem[]; news: LabEventItem[]; social: LabEventItem[] } {
  const disclosures: LabEventItem[] = [];
  for (const row of data.disclosureState?.details ?? []) {
    if (row.label === '안내') continue;
    const title = row.value.replace(/\s+/gu, ' ').trim();
    disclosures.push({
      kind: '공시',
      title,
      meta: row.label && row.label !== title && row.label !== '공시' ? row.label : '공시',
      explanation: explainFiling(title) ?? (row.label !== '공시' ? explainFiling(row.label) : undefined),
      href: row.href,
      note: row.note,
    });
  }
  const news: LabEventItem[] = [];
  const social: LabEventItem[] = [];
  for (const row of data.newsState?.details ?? []) {
    if (row.label === '안내') continue;
    const isSocial = /Bluesky|소셜/u.test(row.label);
    const item: LabEventItem = {
      kind: isSocial ? '소셜' : '뉴스',
      title: row.value.replace(/\s+/gu, ' ').trim(),
      meta: row.label && row.label !== '뉴스' ? row.label : '뉴스',
      href: row.href,
      note: row.note,
    };
    (isSocial ? social : news).push(item);
  }
  return { disclosures, news, social };
}

function buildDeepParts(data: LabLaneData) {
  const chart = data.chartState ? {
    status: data.chartState.status,
    metrics: metricEntries(data.chartState).map((m) => `${m.label} ${m.value}`),
    details: data.chartState.details.filter((row) => row.label !== '안내').map((row) => ({ label: row.label, value: row.value })),
  } : undefined;
  const fundamentals = data.fundamentalsState ? (() => {
    const state = data.fundamentalsState;
    const rows: Array<{ label: string; value: string }> = [];
    const extra: Array<{ label: string; value: string; href?: string }> = [];
    for (const row of state.details) {
      if (/실적|재무상태|현금흐름|최근 분기/u.test(row.label)) rows.push({ label: row.label, value: row.value });
      else extra.push({ label: row.label, value: row.value, href: row.href });
    }
    return { status: state.status, metrics: metricEntries(state).map((m) => `${m.label} ${m.value}`), rows, extra };
  })() : undefined;
  const flow = data.flowState ? {
    status: data.flowState.status,
    metrics: metricEntries(data.flowState).map((m) => `${m.label} ${m.value}`),
    rows: data.flowState.details.map((row) => ({ label: row.label, value: row.value })),
    trend: data.flowState.shortTrend,
  } : undefined;
  const events = (data.disclosureState || data.newsState) ? buildEventItems(data) : undefined;
  return { chart, fundamentals, flow, events };
}

function splitSwing(lane: LabLane, data: LabLaneData): { candidates: DeptPick[]; topPicks: DeptPick[]; watchPicks: DeptPick[]; threshold: number } {
  const lanePicks = data.laneState?.picks ?? [];
  const pool = data.candidates && data.candidates.length ? data.candidates : lanePicks;
  const threshold = lane === 'FUTURES' ? FUTURES_TOP_MIN_SCORE : TOP_PICK_MIN_SCORE;
  let topPicks: DeptPick[] = [];
  if (lane === 'FUTURES') {
    const longs = pool.filter((p) => pickSide(p) === '롱' && (p.score ?? 0) >= threshold);
    const shorts = pool.filter((p) => pickSide(p) === '숏' && (p.score ?? 0) >= threshold);
    topPicks = [longs[0], shorts[0]].filter((p): p is DeptPick => Boolean(p));
  } else {
    topPicks = pool.filter((p) => (p.score ?? 0) >= threshold).slice(0, 2);
  }
  const topSet = new Set(topPicks.map((p) => `${p.ticker}:${p.direction ?? ''}`));
  const watchPicks = pool.filter((p) => !topSet.has(`${p.ticker}:${p.direction ?? ''}`)).slice(0, WATCH_LIST_MAX);
  return { candidates: pool, topPicks, watchPicks, threshold };
}

function cardForPick(lane: LabLane, pick: DeptPick, rank: number, badge: string, deep: boolean, data: LabLaneData): LabStockCard {
  const notes: string[] = [];
  const card: LabStockCard = {
    key: `${pick.ticker}:${pick.direction ?? ''}:${badge}`,
    rank,
    name: pick.name,
    ticker: pick.ticker,
    side: pickSide(pick),
    score: pick.score ?? null,
    price: pick.price ?? null,
    changePercent: pick.changePercent ?? null,
    badge,
    summary: [
      `${badge} ${pickSide(pick)}${pick.score != null ? ` ${pick.score.toFixed(1)}점` : ''}`,
      pick.reasons[0] ? clamp(pick.reasons[0], 70) : '근거 문구 없음(서버 응답)',
      pick.risks[0] ? `위험: ${clamp(explainRisk(pick.risks[0]), 56)}` : null,
    ].filter((part): part is string => Boolean(part)).join(' · '),
    thesis: pick.reasons.map((reason) => reason.replace(/\s+/gu, ' ').trim()),
    risks: pick.risks.map((risk) => explainRisk(risk)),
    notes,
  };
  if (deep) {
    const parts = buildDeepParts(data);
    if (parts.chart) card.chart = parts.chart;
    if (parts.fundamentals && parts.fundamentals.rows.length + parts.fundamentals.extra.length + parts.fundamentals.metrics.length > 0) card.fundamentals = parts.fundamentals;
    if (parts.flow && (parts.flow.rows.length + parts.flow.metrics.length > 0)) card.flow = parts.flow;
    if (parts.events) card.events = parts.events;
    const eventCount = parts.events ? parts.events.disclosures.length + parts.events.news.length + parts.events.social.length : 0;
    if (!eventCount) {
      notes.push(lane === 'KR' || lane === 'US'
        ? '이 종목의 최근 공시·뉴스·소셜을 확인하지 못했습니다.'
        : '최근 3일 이내 뉴스·소셜이 확인되지 않았습니다.');
    }
    notes.push(lane === 'KR' || lane === 'US'
      ? '차트·재무·수급·공시·뉴스는 이 종목(1순위) 기준입니다.'
      : '뉴스·소셜·재무는 이 종목(1순위) 기준이며, 공시는 코인 시장에 없습니다.');
  } else {
    notes.push('차트·재무·수급·공시·뉴스 심층 분석은 1순위 종목만 취재했습니다.');
  }
  return card;
}

/** 부서별 실무 에이전트가 낸 한 줄 판정(취재 흐름). */
export function buildLaneFindings(lane: LabLane, data: LabLaneData, report: LabReport): LabFinding[] {
  const findings: LabFinding[] = [];
  const laneState = data.laneState;
  const isStock = lane === 'KR' || lane === 'US';
  const split = splitSwing(lane, data);

  if (isStock) {
    const mood = laneMoodWord(lane, data.marketState);
    const indexLine = findIndexLine(data.marketState, lane === 'KR' ? 'KOSPI' : 'NASDAQ')
      ?? data.marketState?.status
      ?? null;
    findings.push({
      role: '시황',
      text: [mood ? `기조 ${mood}` : null, indexLine].filter(Boolean).join(' · ') || '시황 자료를 확인하지 못했습니다.',
      tone: data.marketState?.tone ?? 'idle',
    });
  } else {
    const issue = metricValue(laneState, '오늘의 이슈');
    findings.push({
      role: '시세',
      text: [laneState?.status, issue ? `이슈 ${issue}` : null].filter(Boolean).join(' · ') || '시세 자료를 확인하지 못했습니다.',
      tone: laneState?.tone ?? 'idle',
    });
  }

  if (data.chartState) findings.push({ role: '차트분석', text: data.chartState.status, tone: data.chartState.tone });
  if (data.disclosureState) findings.push({ role: '공시', text: data.disclosureState.status, tone: data.disclosureState.tone });
  if (data.newsState) findings.push({ role: '뉴스·소셜', text: data.newsState.status, tone: data.newsState.tone });
  if (data.fundamentalsState) findings.push({ role: '실적', text: data.fundamentalsState.status, tone: data.fundamentalsState.tone });
  if (data.flowState) findings.push({ role: '수급', text: data.flowState.status, tone: data.flowState.tone });
  if (!isStock && laneState) {
    const volume = metricValue(laneState, '추천 3종목');
    if (volume) findings.push({ role: '거래대금', text: `상위 ${volume}`, tone: 'idle' });
    const signals = metricValue(laneState, '스캐너 신호');
    if (signals) findings.push({ role: '스캐너', text: `신호 ${signals}`, tone: 'idle' });
  }

  findings.push({
    role: '후보선별',
    text: split.candidates.length
      ? `후보 ${split.candidates.length}종목 · 기준(${split.threshold}점↑) 톱픽 ${split.topPicks.length} · 관찰 ${split.watchPicks.length}`
      : laneState?.status ?? '후보 자료를 확인하지 못했습니다.',
    tone: split.topPicks.length ? 'ok' : laneState?.tone ?? 'idle',
  });
  if (data.riskState) findings.push({ role: '리스크', text: data.riskState.status, tone: data.riskState.tone });
  if (data.qualityState) findings.push({ role: '품질', text: data.qualityState.status, tone: data.qualityState.tone });
  if (data.researchState) findings.push({ role: '연구', text: data.researchState.status, tone: data.researchState.tone });
  findings.push({ role: '데스크장', text: report.headline, tone: laneState?.tone ?? 'idle' });

  return findings;
}

/** 부서장 에이전트 — 실무 판정을 증권사 리서치 형식(종목 카드)의 보고서로 조립한다. */
export function buildLaneReport(lane: LabLane, data: LabLaneData): LabReport {
  const config = laneConfig(lane);
  const laneState = data.laneState;
  const isStock = lane === 'KR' || lane === 'US';
  const split = splitSwing(lane, data);
  const { candidates, topPicks, watchPicks, threshold } = split;
  const top = topPicks[0] ?? (topPicks.length === 0 && candidates.length > 0 ? candidates[0] : undefined);
  const count = candidates.length;

  const indexKey = lane === 'KR' ? 'KOSPI' : 'NASDAQ';
  const indexLine = isStock ? findIndexLine(data.marketState, indexKey) : null;
  const indexPct = pctIn(indexLine);
  const mood = isStock
    ? (lane === 'KR' ? moodWord(data.marketState) ?? directionWord(indexPct) : directionWord(indexPct))
    : null;

  // ── 헤드라인 ──────────────────────────────────────────────
  let headline: string;
  if (isStock) {
    const indexPart = indexLine ? `(${indexKey} ${signedPct(indexPct)})` : '';
    const moodPart = `${mood ?? '흐름'}${indexPart}`;
    if (!count) headline = `${config.label}, ${moodPart} — 근거 기준 통과 종목 없음`;
    else if (topPicks.length) headline = `${config.label}, ${moodPart} — ${topPicks[0].name} 등 매수 근거 상위 ${topPicks.length}종목 · 관찰 ${watchPicks.length}`;
    else headline = `${config.label}, ${moodPart} — 기준 통과 없음 · 관찰 ${watchPicks.length}종목`;
  } else {
    const issue = metricValue(laneState, '오늘의 이슈');
    const issuePart = issue ? `${clamp(issue, 34)} — ` : '';
    const noun = lane === 'FUTURES' ? '롱·숏 톱픽' : '매수 근거 상위';
    if (!count) headline = `${config.label}, ${issuePart}근거 기준 통과 종목 없음`;
    else if (topPicks.length) headline = `${config.label}, ${issuePart}${topPicks[0].name} 등 ${noun} ${topPicks.length}종목 · 관찰 ${watchPicks.length}`;
    else headline = `${config.label}, ${issuePart}기준 통과 없음 · 관찰 ${watchPicks.length}종목`;
  }

  // ── 리드 ──────────────────────────────────────────────────
  const leadParts: string[] = [];
  if (isStock) {
    const moodMetric = laneMoodWord(lane, data.marketState);
    const indexLines = metricEntries(data.marketState)
      .filter((metric) => metric.label !== '기조' && isLaneIndexLine(lane, `${metric.label} ${metric.value}`))
      .map((metric) => {
        const pct = pctIn(metric.value);
        const name = metric.value.split(' ')[0] ?? metric.label;
        return `${name} ${signedPct(pct)}`;
      });
    const marketMood = moodMetric ?? mood ?? '흐름 미상';
    const marketSentence = indexLines.length
      ? `오늘 ${config.label} 시장은 ${indexLines.slice(0, 2).join('·')}로 ${marketMood}${copula(marketMood)}.`
      : `오늘 ${config.label} 시장 지수는 확인되지 않았습니다.`;
    leadParts.push(marketSentence);
    leadParts.push(count
      ? `서버 매수 근거 점수 상위 ${count}종목을 훑어 기준(${threshold}점 이상)을 넘은 톱픽 ${topPicks.length}종목과 관찰 후보 ${watchPicks.length}종목으로 나눴습니다.`
      : '오늘은 매수 근거 기준을 넘는 종목이 없었습니다.');
    if (data.chartState) leadParts.push(`1순위 후보 차트분석은 "${data.chartState.status}"입니다.`);
  } else {
    const issue = metricValue(laneState, '오늘의 이슈');
    const volume = metricValue(laneState, '추천 3종목');
    leadParts.push(`오늘 ${config.label}은 ${laneState?.status ?? '자료 미확인'} 상태로 정리됐습니다.`);
    if (issue) leadParts.push(`오늘의 이슈는 ${clamp(issue, 60)}입니다.`);
    if (volume) leadParts.push(`거래대금 상위는 ${clamp(volume, 60)}입니다.`);
    if (count) {
      const noun = lane === 'FUTURES' ? '롱·숏 각 1종목' : '톱픽';
      leadParts.push(`후보 ${count}종목 중 기준(${threshold}점 이상)을 넘은 ${noun} ${topPicks.length}종목과 관찰 후보 ${watchPicks.length}종목으로 나눴습니다.`);
    }
  }
  const lead = leadParts.join(' ');

  // ── 종목별 카드 — 종목 하나에 차트·재무·수급·공시·뉴스를 같이 묶는다 ──
  const stocks: LabStockCard[] = [];
  topPicks.forEach((pick, index) => {
    const badge = lane === 'FUTURES' ? `${pickSide(pick)} 톱픽` : index === 0 ? '톱픽 1순위' : '톱픽';
    stocks.push(cardForPick(lane, pick, index + 1, badge, index === 0, data));
  });
  // 기준 통과 종목이 없어도 1순위 종목의 근거 데이터는 '관찰 1순위' 카드로 보여 준다.
  const fallbackPick = topPicks.length === 0 && candidates.length > 0 ? candidates[0] : null;
  const watchSource = fallbackPick ? watchPicks.filter((p) => p !== fallbackPick) : watchPicks;
  if (fallbackPick) {
    const badge = lane === 'FUTURES' ? `${pickSide(fallbackPick)} 관찰 1순위` : '관찰 1순위';
    stocks.push(cardForPick(lane, fallbackPick, 1, badge, true, data));
  }

  // ── 관찰 후보 비교 ─────────────────────────────────────────
  const comparison: LabComparisonRow[] = watchSource.map((pick) => ({
    name: pick.name,
    ticker: pick.ticker,
    side: pickSide(pick),
    score: pick.score != null ? pick.score.toFixed(1) : '—',
    change: pick.changePercent != null ? signedPct(pick.changePercent) : '—',
    reason: clamp(pick.reasons[0] ?? '근거 문구 없음(서버 응답)', 70),
    risk: clamp(pick.risks[0] ? explainRisk(pick.risks[0]) : '위험 문구 없음(서버 응답)', 70),
  }));

  // ── 공통 섹션 ─────────────────────────────────────────────
  const sections: LabReportSection[] = [];

  // 시장 상황
  const marketLines: string[] = [];
  if (isStock) {
    const moodMetric = lane === 'KR' ? metricValue(data.marketState, '기조') : laneMoodWord(lane, data.marketState);
    if (moodMetric) marketLines.push(lane === 'KR' ? `기조: ${moodMetric}` : `기조: ${moodMetric}(NASDAQ 등락 기준)`);
    for (const metric of metricEntries(data.marketState)) {
      if (metric.label === '기조') continue;
      if (isLaneIndexLine(lane, `${metric.label} ${metric.value}`)) {
        marketLines.push(`${metric.value}`);
      }
    }
    const stale = detailValue(data.marketState, '지연');
    if (stale) marketLines.push(`지연: ${stale}`);
    if (!marketLines.length) marketLines.push('시장 지표를 확인하지 못했습니다.');
  } else {
    marketLines.push(`감시 현황: ${laneState?.status ?? '자료 미확인'}`);
    for (const metric of metricEntries(laneState)) marketLines.push(`${metric.label}: ${clamp(metric.value, 70)}`);
    if (!metricEntries(laneState).length) marketLines.push('시세 지표를 확인하지 못했습니다.');
  }
  sections.push({ title: '시장 상황', lines: marketLines });

  // 품질·위험 점검
  const checkLines: string[] = [];
  if (data.qualityState) {
    checkLines.push(`데이터 품질: ${data.qualityState.status}`);
    for (const metric of metricEntries(data.qualityState).slice(0, 4)) checkLines.push(`· ${metric.label}: ${clamp(metric.value, 90)}`);
  }
  if (data.riskState) {
    checkLines.push(`안전게이트: ${data.riskState.status}`);
    const reason = detailValue(data.riskState, '사유');
    if (reason && reason !== '사유 미제공(서버 응답)') checkLines.push(`차단 사유: ${clamp(reason, 180)}`);
    for (const metric of metricEntries(data.riskState).slice(0, 3)) checkLines.push(`· ${metric.label}: ${metric.value}`);
  }
  if (data.researchState) {
    checkLines.push(`연구 파이프라인: ${data.researchState.status}`);
    for (const row of data.researchState.details.slice(0, 3)) {
      if (row.label === '안내') continue;
      checkLines.push(`· ${row.label}: ${clamp(row.value, 110)}`);
    }
  }
  if (checkLines.length) sections.push({ title: '품질·위험 점검', lines: checkLines });

  // 다음 관전 포인트
  const watchLines: string[] = [];
  if (data.researchState?.status.includes('적응형 정책 대표 승인 대기')) {
    watchLines.push('연구 파이프라인은 적응형 정책 대표 승인 기록을 기다리고 있습니다. 승인이 기록되면 전진 검증 사이클이 재개됩니다.');
  }
  if (data.riskState?.status.includes('차단')) {
    watchLines.push('자동주문은 안전게이트에서 차단 중입니다(의도된 안전 동작).');
  }
  if (top) {
    watchLines.push(`${topPicks.length ? '톱픽' : '관찰 1순위'} ${top.name}의 ${pickSide(top)} 근거가 다음 갱신에서도 유지되는지 확인합니다.`);
  }
  if (count) watchLines.push('같은 종목이라도 점수·위험 문구가 바뀌면 부서 책상을 다시 눌러 최신 응답으로 확인합니다.');
  if (isStock) watchLines.push('해외 지수·환율·금리 등 외부 변수는 이 보고서에 포함되지 않습니다.');
  if (watchLines.length) sections.push({ title: '다음 관전 포인트', lines: watchLines });

  // ── 핵심 요약 — 보고서 맨 위에 한 곳으로 모아 보여 준다 ──────
  const summary: string[] = [];
  if (isStock) {
    const moodMetric = laneMoodWord(lane, data.marketState);
    const indexParts = metricEntries(data.marketState)
      .filter((metric) => metric.label !== '기조' && isLaneIndexLine(lane, `${metric.label} ${metric.value}`))
      .slice(0, 3)
      .map((metric) => clamp(metric.value, 42));
    summary.push(indexParts.length
      ? `시장: ${indexParts.join(' · ')}${moodMetric ? ` (${moodMetric})` : ''}`
      : '시장: 지수 자료를 확인하지 못했습니다.');
  } else {
    const issue = metricValue(laneState, '오늘의 이슈');
    summary.push(`시세: ${laneState?.status ?? '자료 미확인'}${issue ? ` · 이슈 ${clamp(issue, 58)}` : ''}`);
  }
  summary.push(count
    ? `후보 ${count}종목 → 기준(${threshold}점↑) 톱픽 ${topPicks.length} · 관찰 ${watchPicks.length}`
    : '후보 자료를 확인하지 못했습니다.');
  const leadPick = topPicks[0] ?? candidates[0];
  if (leadPick) {
    const leadReason = leadPick.reasons[0];
    const leadRisk = leadPick.risks[0];
    summary.push(`${topPicks.length ? '1순위' : '관찰 1순위'} ${leadPick.name}(${pickSide(leadPick)}${leadPick.score != null ? ` ${leadPick.score.toFixed(1)}점` : ''}): ${clamp(leadReason ?? '근거 문구 없음(서버 응답)', 80)}${leadRisk ? ` / 위험: ${clamp(explainRisk(leadRisk), 56)}` : ''}`);
  }
  if (data.chartState) summary.push(`차트: ${clamp(data.chartState.status, 88)}`);
  if (data.fundamentalsState) summary.push(`실적·재무: ${clamp(data.fundamentalsState.status, 88)}`);
  if (data.flowState) summary.push(`수급: ${clamp(data.flowState.status, 88)}`);
  if (data.disclosureState) summary.push(`공시: ${clamp(data.disclosureState.status, 88)}`);
  if (data.newsState) summary.push(`뉴스·소셜: ${clamp(data.newsState.status, 88)}`);
  if (data.riskState?.status.includes('차단')) summary.push('자동주문은 안전게이트에서 차단 중입니다(의도된 안전 동작).');

  // ── 각주 ────────────────────────────────────────────────
  const sources = ['시세·지수', '매수 근거 점수'];
  if (data.chartState) sources.push('일봉 차트');
  if (data.fundamentalsState) sources.push('재무·평가');
  if (data.flowState) sources.push('수급·공매도');
  if (data.disclosureState) sources.push('공시');
  if (data.newsState) sources.push('뉴스·소셜');
  if (data.riskState) sources.push('안전게이트');
  if (data.qualityState) sources.push('데이터 품질');
  if (data.researchState) sources.push('연구 현황');
  const asOf = [
    candidates.length ? data.candidatesAsOf : null,
    laneState?.asOf,
    data.marketState?.asOf,
    data.chartState?.asOf,
    data.fundamentalsState?.asOf,
    data.flowState?.asOf,
    data.disclosureState?.asOf,
    data.newsState?.asOf,
  ].filter((value): value is string => Boolean(value)).sort().reverse()[0] ?? null;
  const footer = [
    `자료: ${sources.join(' · ')}`,
    `데이터 기준: ${asOf ?? '방금 조회한 서버 응답'}`,
    RISK_EXPLAINER,
  ];

  return {
    headline,
    lead,
    summary,
    sections,
    stocks,
    comparison,
    comparisonNote: data.candidatesNote ?? undefined,
    footer,
    disclaimer: DISCLAIMER,
  };
}

/**
 * 부서 보드 — 7개 부서(시황·국내·해외·현물·선물·신호검색·연구실)를 캐릭터 카드로 보여준다.
 *
 * 규칙:
 * - 카드의 모든 숫자는 서버 응답에서만 나온다. 모르면 '확인 불가' (0 이나 '정상'으로 지어내지 않는다).
 * - 카드를 누르면 카드 아래로 상세가 펼쳐진다(모달 아님 — 지금 무엇을 보는지 잃지 않게).
 * - 상세는 최대 5줄까지만 보여주고, 더 보려면 각 부서 화면으로 이동한다.
 */
import { useCallback, useEffect, useState } from 'react';
import { DEPARTMENTS, PIXEL, PIXEL_MONO, PIXEL_SANS, type RoomId, toneColour } from '@/lib/pixel-floor';
import { authorizedFetch } from '@/lib/auth-fetch';
import { wilderRsi } from '@/lib/chart-indicator-engine';
import { SPRITE_ACCENT, type SpriteKey } from './sprites';

type Tone = 'ok' | 'warn' | 'error' | 'idle';

type DeptLine = { label: string; value: string; tone?: Tone; href?: string; note?: string };

/**
 * 부서가 오늘 실제로 "선별한 종목". 대표 지시(12/13): 각 부서는 자기 시장에서 종목을 골라
 * 이유와 함께 보여주고, 누르면 이유 팝업 → 차트 이동. 값은 서버 응답에서만 만든다.
 */
export type DeptPick = {
  ticker: string;
  name: string;
  /** 차트 화면에서 열 시장 */
  market: 'KR' | 'US' | 'SPOT' | 'FUTURES';
  price: number | null;
  changePercent: number | null;
  /** 선물은 롱·숏 후보를 나눠 보여준다. 주식·현물은 LONG(매수 관점)만 쓴다. */
  direction?: 'LONG' | 'SHORT';
  /** 매수 근거 점수(서버 계산). 없으면 undefined */
  score?: number;
  /** 왜 이 종목을 골랐는지 (실제 수치) */
  reasons: string[];
  /** 함께 봐야 할 위험 */
  risks: string[];
  /** 데이터 기준 시각 */
  asOf: string | null;
};

/** 공매도 일별 추이 한 줄(국내만 제공). date 오름차순으로 정렬해 넘긴다. */
export type ShortTrendRow = {
  date: string;
  ratio: number | null;
  shortVolume: number | null;
  balanceRatio: number | null;
};

export type DeptState = {
  /** 카드에 한 줄로 쓰는 상태 */
  status: string;
  tone: Tone;
  /** 카드 본문 핵심 3개 */
  metrics: DeptLine[];
  /** 펼쳤을 때 자세히 */
  details: DeptLine[];
  /** 데이터 기준 시각 */
  asOf: string | null;
  /** 실제 알림이 아니라 대체 소스로 채운 경우 화면에 붙이는 표식(예: '시세 변동') */
  badge?: string;
  /** 오늘 이 부서가 선별한 종목(최대 3). 없으면 undefined — 0건을 지어내지 않는다. */
  picks?: DeptPick[];
  /** 공매도 일별 추이(최근 22거래일, 오래된 순). 제공처 응답에 있을 때만 채운다. */
  shortTrend?: ShortTrendRow[];
};

// 화면에는 개발자 용어(엔드포인트·공급자·null)를 쓰지 않는다. 사용자는 원인 대신 '다음 행동'만 알면 된다.
const UNKNOWN: DeptState = {
  status: '일시적인 연결 지연이 발생했습니다',
  tone: 'idle',
  metrics: [],
  details: [{ label: '안내', value: '잠시 후 [다시 조회] 버튼을 눌러주세요.' }],
  asOf: null,
};

/** 서버가 영문 상태 코드를 주더라도 화면에는 한글만 적는다. 모르는 코드는 단정하지 않는다. */
function statusKo(value: string | null): string | null {
  if (!value) return null;
  const table: Record<string, string> = {
    COMPLETED: '완료',
    SUCCESS: '완료',
    RUNNING: '진행 중',
    IN_PROGRESS: '진행 중',
    PENDING: '대기',
    QUEUED: '대기',
    BLOCKED: '보류',
    BLOCKED_DATA: '데이터 보류',
    BLOCKED_POLICY_MISSING: '정책 승인 대기',
    BLOCKED_NO_READY_PROFILES: '데이터 준비 대기',
    FAILED: '중단',
    ERROR: '중단',
    CANCELLED: '취소',
    ATTENTION: '점검 필요',
    HEALTHY: '정상',
    OK: '정상',
    DEGRADED: '주의',
    CRITICAL: '중단',
    READY: '준비됨',
    CAUTION: '주의',
    WARN: '주의',
    DANGER: '위험',
    SAFE: '안전',
    ALLOWED: '허용',
    BLOCK: '차단',
  };
  return table[value.trim().toUpperCase()] ?? '상태 확인 중';
}

/** 연구 파이프라인이 멈춰 있는 이유를 화면 문장으로 바꾼다(코드 그대로 보여주지 않는다). */
const RESEARCH_BLOCKER_COPY: Record<string, string> = {
  HUMAN_APPROVED_ADAPTIVE_POLICY_MISSING: '적응형 정책 대표 승인 대기',
  ADAPTIVE_POLICY_RECORD_INVALID: '적응형 정책 기록 점검 필요',
  MARKET_PROFILE_DATA_READINESS_MISSING: '시장 데이터 준비 대기',
  DEVELOPMENT_DIAGNOSTIC_REQUIRED: '개발 진단 자료 대기',
  DATA_FACTORY_NOT_READY: '시장 데이터 수집 준비 중',
};

/** 응답의 영문 코드·반복 구두점을 화면 문장으로 정리한다. */
export function cleanRuleText(value: string | null | undefined, maxLength = 160): string {
  if (!value) return '';
  return value
    .replace(/\b[A-Z][A-Z0-9_]{3,}\s*:\s*/gu, '')
    .replace(/\s*\.\.+\s*/gu, '. ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLength);
}

/** 값이 없을 때 쓰는 짧은 표식 — '확인 불가' 대신 조용한 줄표. */
const UNKNOWN_TEXT = '—';
const LOADING_TEXT = '시장 데이터를 불러오는 중입니다…';

/**
 * 코인현물 감시 목록 — 업비트 KRW 마켓에서 거래대금 상위권인 종목만 지정한다.
 * 전체 마켓(200여 개) 일괄 조회는 공급자 응답이 25초를 넘겨 화면이 비었다(확인됨).
 */
const SPOT_WATCHLIST = 'BTC,ETH,XRP,SOL,DOGE,USDT,ADA,AVAX,SUI,LINK,TRX,HBAR';

/** 수동 '다시 조회' 때는 방금 받은 값을 쓰지 않고 서버를 다시 읽는다. */
export function clearDeptCache(): void {
  responseCache.clear();
}

function textOf(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stamp(value: unknown): string | null {
  const raw = textOf(value);
  if (!raw) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function rowsOf(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is Record<string, unknown> => row !== null && typeof row === 'object');
}

/**
 * 같은 경로를 20초 안에 다시 부르면 서버를 다시 두드리지 않고 방금 받은 값을 쓴다.
 * (시황실과 품질실이 /api/market/summary 를 동시에 부르면 공급자가 한 번 더 계산하느라 늦어진다.)
 */
const RESPONSE_CACHE_MS = 20_000;
const responseCache = new Map<string, { at: number; body: Record<string, unknown> | null }>();
/**
 * 마지막으로 실제 서버가 내려준 값(정상 응답만 저장).
 * 공급자가 잠시 막혀도(스캐너 409 중복 실행·업비트 지연) 방금 전에 받은 실제 값을 그대로 보여준다.
 * 값은 지어내지 않는다 — 서버가 준 값만, 10분 안의 것만 쓴다.
 */
const LAST_GOOD_MS = 600_000;
const lastGoodReads = new Map<string, { at: number; body: Record<string, unknown> }>();
/** 같은 경로를 동시에 두 번 부르면 한 요청으로 합친다(중복 호출은 공급자 경합만 만든다). */
const inFlightReads = new Map<string, Promise<Record<string, unknown> | null>>();

/** 첫 호출은 공급자 캐시가 비어 늦다 — 다음 시도는 서버 캐시로 빠르다. 시도마다 시간을 늘린다. */
function attemptTimeouts(timeoutMs: number): number[] {
  return [Math.max(3_000, Math.round(timeoutMs * 0.5)), timeoutMs, Math.round(timeoutMs * 1.5)];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { window.setTimeout(resolve, ms); });
}

async function readJsonOnce(path: string, signal: AbortSignal, timeoutMs: number): Promise<Record<string, unknown> | null> {
  // 공급자가 늦으면 화면이 영원히 '조회 중'이 된다. 시간을 끊고 다음 시도로 넘긴다.
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort);
  try {
    const response = await authorizedFetch(path, { signal: controller.signal, headers: { accept: 'application/json' } });
    if (!response.ok) return null;
    const body: unknown = await response.json().catch(() => null);
    return body !== null && typeof body === 'object' ? body as Record<string, unknown> : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

async function readJson(path: string, signal: AbortSignal, timeoutMs = 10000, options: { fresh?: boolean } = {}): Promise<Record<string, unknown> | null> {
  const cached = responseCache.get(path);
  if (!options.fresh && cached && Date.now() - cached.at < RESPONSE_CACHE_MS) return cached.body;

  const running = inFlightReads.get(path);
  if (running) return running;

  const attempt = (async () => {
    const timeouts = attemptTimeouts(timeoutMs);
    for (let index = 0; index < timeouts.length; index += 1) {
      if (signal.aborted) return null;
      if (index > 0) await sleep(index === 1 ? 500 : 1_200);
      if (signal.aborted) return null;
      const body = await readJsonOnce(path, signal, timeouts[index]);
      if (body) {
        responseCache.set(path, { at: Date.now(), body });
        lastGoodReads.set(path, { at: Date.now(), body });
        return body;
      }
    }
    // 잠시 막혀도(스캐너 409 중복 실행·업비트 지연) 최근 10분 내 실제 서버 값이 있으면 그대로 쓴다.
    // 값은 지어내지 않는다 — 서버가 준 마지막 값만 보여주고, 기준 시각도 그 값의 시각이다.
    const lastGood = lastGoodReads.get(path);
    if (lastGood && Date.now() - lastGood.at < LAST_GOOD_MS) return lastGood.body;
    return null;
  })();

  inFlightReads.set(path, attempt);
  try {
    return await attempt;
  } finally {
    inFlightReads.delete(path);
  }
}

/** 테마 목록에서 종목을 뽑아 상위 후보로 쓴다(실제 시세·등락률 포함). */
function themeStocks(themes: Record<string, unknown> | null): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const theme of rowsOf(themes?.themes).slice(0, 4)) {
    for (const stock of rowsOf(theme.stocks).slice(0, 2)) {
      rows.push({ ...stock, theme: theme.label ?? theme.name ?? theme.key });
    }
  }
  return rows;
}

function themeLabel(row: Record<string, unknown>): string | null {
  return textOf(row.label) ?? textOf(row.name) ?? textOf(row.theme) ?? textOf(row.key);
}

/** 조건 표 — 부서별 실제 엔드포인트만 쓴다. */
function pctText(value: number | null): string {
  if (value == null) return UNKNOWN_TEXT;
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
}

function moneyText(value: number | null): string {
  if (value == null) return UNKNOWN_TEXT;
  if (value >= 100_000_000) return `${(value / 100_000_000).toFixed(1)}억`;
  if (value >= 10_000) return `${Math.round(value / 10_000)}만`;
  return String(Math.round(value));
}

/** 24시간 고가·저가 사이에서 지금 가격이 어디인지(0~100). 값이 없으면 null. */
function rangePosition(row: Record<string, unknown>): number | null {
  const price = num(row.price);
  const high = num(row.high24h);
  const low = num(row.low24h);
  if (price == null || high == null || low == null || high <= low) return null;
  return Math.max(0, Math.min(100, ((price - low) / (high - low)) * 100));
}

/**
 * "거래대금 순위"가 아니라 '지금 사서 벌 수 있는 근거'로 후보를 고른다.
 * 근거는 실데이터 3가지뿐이다 — ①당일 범위에서 가격 위치 ②등락(모멘텀) ③평가 점수.
 * 값이 없으면 점수를 만들지 않는다(null). 확률·목표가를 지어내지 않는다.
 */
function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function stockCandidateScore(row: Record<string, unknown>): {
  score: number;
  position: number;
  change: number | null;
  ratingScore: number | null;
  rating: string | null;
  tradingValue: number | null;
} | null {
  const price = num(row.price);
  const high = num(row.high);
  const low = num(row.low);
  if (price == null || high == null || low == null || high <= low) return null;
  const position = clamp01((price - low) / (high - low)) * 100;
  const change = num(row.changePercent);
  const ratingRow = (row.rating && typeof row.rating === 'object') ? row.rating as Record<string, unknown> : null;
  const ratingScore = num(ratingRow?.score);
  const rating = textOf(ratingRow?.rating);
  const tradingValue = num(row.tradingValue);
  // 매수 관점 점수: 범위 상단(수급 우위) 45 + 모멘텀 35 + 평가 20
  const momentum = clamp01(((change ?? 0) + 5) / 10);
  const quality = clamp01((ratingScore ?? 50) / 100);
  const score = 45 * (position / 100) + 35 * momentum + 20 * quality;
  return { score, position, change, ratingScore, rating, tradingValue };
}

/** 선물 숏 후보 점수: 범위 하단 + 약한 모멘텀 + 롱 쏠림(양의 펀딩). */
function futuresShortScore(row: Record<string, unknown>): number | null {
  const price = num(row.price) ?? num(row.lastPrice);
  const high = num(row.high24h) ?? num(row.high);
  const low = num(row.low24h) ?? num(row.low);
  if (price == null || high == null || low == null || high <= low) return null;
  const position = clamp01((price - low) / (high - low)) * 100;
  const change = num(row.changePercent) ?? 0;
  const funding = num(row.fundingRatePercent) ?? 0;
  const weakness = clamp01((-change + 5) / 10);
  const fundingCrowd = clamp01((funding + 0.05) / 0.1);
  return 45 * ((100 - position) / 100) + 35 * weakness + 20 * fundingCrowd;
}

/** 지수 등락으로 오늘 기조를 계산한다(값이 없으면 '확인 불가'). */
function derivedMood(indices: Array<Record<string, unknown>>): string {
  const changes = indices.map((row) => num(row.changePercent)).filter((value): value is number => value != null);
  if (!changes.length) return UNKNOWN_TEXT;
  const up = changes.filter((value) => value > 0).length;
  const down = changes.filter((value) => value < 0).length;
  if (up > down) return `강세 (${up}↑/${down}↓)`;
  if (down > up) return `약세 (${up}↑/${down}↓)`;
  return `혼조 (${up}↑/${down}↓)`;
}

function derivedMoodTone(indices: Array<Record<string, unknown>>): 'ok' | 'warn' | 'idle' {
  const changes = indices.map((row) => num(row.changePercent)).filter((value): value is number => value != null);
  if (!changes.length) return 'idle';
  const up = changes.filter((value) => value > 0).length;
  const down = changes.filter((value) => value < 0).length;
  return up > down ? 'ok' : down > up ? 'warn' : 'idle';
}

function nameOf(row: Record<string, unknown>): string {
  return textOf(row.name) ?? textOf(row.symbol) ?? textOf(row.ticker) ?? '?';
}

/** 해외 종목 정식 명칭의 꼬리표('Common Stock', 'Inc.')를 떼어 말풍선에 들어가게 줄인다. */
function shortName(value: string): string {
  return value
    .replace(/\s*-\s*Common Stock$/iu, '')
    .replace(/\s+Common Stock$/iu, '')
    .replace(/\s+Class [A-Z]\s+Common Stock$/iu, '')
    .replace(/,?\s+Inc\.?$/iu, '')
    .replace(/,\s+(?:The)$/iu, '')
    .replace(/\s+Company \(The\)$/iu, '')
    .replace(/\s+Corporation$/iu, '')
    .trim() || value;
}

/** 부서별 실제 엔드포인트. 여러 소스를 함께 읽어 빈 화면을 줄인다(값이 없으면 '확인 불가'). */
/**
 * 4시장 후보를 서버 계산(/api/research/picks) 한 번으로 받는다.
 * 분석실·텔레그램과 같은 계산이라 화면마다 순위가 달라지지 않고, 응답도 1초 안에 온다.
 * 후보가 없으면 null 을 돌려 기존(느린) 경로로 넘긴다.
 */
async function loadLanePicksState(lane: 'KR' | 'US' | 'SPOT' | 'FUTURES', signal: AbortSignal): Promise<DeptState | null> {
  const body = await readJson(`/api/research/picks?lane=${lane}&limit=3`, signal, 12_000) as
    | { picks?: Array<Record<string, unknown>>; dataStatus?: string; note?: string | null; asOf?: string | null }
    | null;
  if (!body || body.dataStatus !== 'ok') return null;
  const rows = rowsOf(body.picks);
  const laneLabelEarly = lane === 'KR' ? '국내주식' : lane === 'US' ? '해외주식' : lane === 'SPOT' ? '코인현물' : '코인선물';
  if (!rows.length) {
    // 후보 0건은 공급자 실패가 아니라 '기준 미달'이다. 억지 추천 대신 이유를 적는다.
    return {
      picks: [],
      status: `후보 없음 (${laneLabelEarly}) · ${textOf(body.note) ?? '기준 미달'}`,
      tone: 'warn',
      metrics: [
        { label: '후보', value: '0종목', tone: 'idle' },
        { label: '기준', value: '근거 점수 하한', tone: 'idle' },
        { label: '판정', value: '기준 미달', tone: 'warn' },
      ],
      details: [
        { label: '안내', value: textOf(body.note) ?? '오늘은 근거 점수 기준을 넘는 종목이 없습니다.' },
        { label: '원칙', value: '억지 추천을 하지 않습니다. 기준을 넘는 후보가 생기면 다시 표시됩니다.' },
      ],
      asOf: stamp(body.asOf),
    };
  }
  const picks: DeptPick[] = rows.map((row) => ({
    ticker: textOf(row.ticker) ?? '',
    name: shortName(textOf(row.name) ?? textOf(row.ticker) ?? ''),
    market: lane,
    price: num(row.price),
    changePercent: num(row.changePercent),
    direction: textOf(row.direction) === 'SHORT' ? 'SHORT' as const : 'LONG' as const,
    score: num(row.score) ?? undefined,
    reasons: Array.isArray(row.reasons) ? row.reasons.map(String) : [],
    risks: Array.isArray(row.risks) ? row.risks.map(String) : [],
    asOf: textOf(row.asOf) ?? null,
  })).filter((pick) => pick.ticker.length > 0);
  if (!picks.length) return null;
  const best = rows[0];
  const bestScore = num(best?.score);
  const topPick = picks[0];
  const sideText = topPick.direction === 'SHORT' ? '숏' : '롱';
  const restCount = picks.length - 1;
  return {
    picks,
    // 말풍선에는 개수 대신 1순위 종목을 적는다(개수만 보이면 '무슨 종목인지' 알 수 없다).
    status: `${topPick.name} ${sideText} ${bestScore != null ? bestScore.toFixed(1) : UNKNOWN_TEXT}${restCount > 0 ? ` · 외 ${restCount}` : ''}`,
    tone: 'ok',
    metrics: [
      { label: '후보', value: `${picks.length}종목`, tone: 'ok' },
      { label: '1순위', value: `${topPick.name} ${sideText}`, tone: 'ok' },
      { label: '최고 근거', value: bestScore != null ? bestScore.toFixed(1) : UNKNOWN_TEXT, tone: 'ok' },
    ],
    details: picks.map((pick) => ({
      label: `${pick.direction === 'SHORT' ? '숏 ' : '롱 '}${pick.name}`,
      value: [
        pick.ticker,
        pctText(pick.changePercent),
        pick.reasons.slice(0, 2).join(' · '),
        pick.risks[0] ? `위험: ${pick.risks[0]}` : null,
      ].filter(Boolean).join(' · '),
    })).slice(0, 4),
    asOf: stamp(body.asOf),
  };
}

/** DART 접수일(20261209) 같은 압축 날짜도 표시 가능한 시각으로 바꾼다. */
function disclosureStamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return stamp(value);
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  const compact = /^(\d{4})(\d{2})(\d{2})$/u.exec(text);
  if (compact) return `${compact[1].slice(2)}-${compact[2]}-${compact[3]}`;
  return stamp(text);
}

async function buildDisclosureState(target: KrTarget, signal: AbortSignal): Promise<DeptState> {
    const ticker = target.ticker;
    const label = krTargetLabel(target);
    let body = await readJson(`/api/stocks/${ticker}/disclosures`, signal, 15000);
    let items = rowsOf(body?.items);
    if (!items.length) {
      // 최근 창에서 비면 전체 이력으로 한 번 더 본다(공시는 빈 구간이 흔하다).
      body = await readJson(`/api/stocks/${ticker}/disclosures?all=1`, signal, 15000);
      items = rowsOf(body?.items);
    }
    if (!items.length) {
      const configured = body?.providerConfigured !== false;
      const providerLabel = textOf(body?.provider) ?? '공시';
      return {
        status: configured ? `${label} 최근 공시 없음` : `${providerLabel} 연결 안 됨`,
        tone: configured ? 'idle' : 'warn',
        metrics: [
          { label: '종목', value: label },
          { label: '공시', value: '0건' },
          { label: '공급자', value: configured ? `${providerLabel} 연결됨` : `${providerLabel} 키 미설정`, tone: configured ? 'ok' : 'warn' },
        ],
        details: [{
          label: '안내',
          value: configured
            ? '최근 확인된 공시가 없습니다.'
            : `${providerLabel} 키가 서버에 없어 공시를 가져오지 못했습니다. "공시 없음"이 아니라 "조회 불가"입니다.`,
        }],
        asOf: stamp(body?.updatedAt),
      };
    }
    return {
      status: `${label} 최신 공시 ${items.length}건`,
      tone: 'ok',
      metrics: [
        { label: '종목', value: label },
        { label: '공시', value: `${items.length}건` },
        { label: '최신', value: disclosureStamp(items[0].publishedAt) ?? disclosureStamp(items[0].date) ?? UNKNOWN_TEXT },
      ],
      details: items.slice(0, 6).map((row) => ({
        label: textOf(row.materialEventLabels ? undefined : row.report) ?? '공시',
        value: (textOf(row.report) ?? textOf(row.title) ?? UNKNOWN_TEXT).replace(/\s+/gu, ' ').trim(),
        href: textOf(row.url) ?? undefined,
      })),
      asOf: disclosureStamp(items[0].publishedAt) ?? disclosureStamp(items[0].date),
    };
}

async function buildNewsState(target: KrTarget, signal: AbortSignal): Promise<DeptState> {
    const ticker = target.ticker;
    const label = krTargetLabel(target);
    const body = await readJson(`/api/stocks/${ticker}/news`, signal, 15000);
    const items = rowsOf(body?.items);
    if (!items.length) {
      return {
        status: `${label} 관련 뉴스 없음`,
        tone: 'idle',
        metrics: [{ label: '종목', value: label }, { label: '뉴스', value: '0건' }],
        details: [{ label: '안내', value: '최근 관련 뉴스가 없습니다.' }],
        asOf: null,
      };
    }
    return {
      status: `${label} 최신 뉴스 ${items.length}건`,
      tone: 'ok',
      metrics: [
        { label: '종목', value: label },
        { label: '뉴스', value: `${items.length}건` },
        { label: '최신', value: disclosureStamp(items[0].publishedAt) ?? disclosureStamp(items[0].date) ?? UNKNOWN_TEXT },
      ],
      details: items.slice(0, 8).map((row) => {
        const title = textOf(row.title) ?? UNKNOWN_TEXT;
        const desc = (textOf(row.description) ?? textOf(row.summary) ?? '').replace(/\s+/gu, ' ').trim();
        return {
          label: textOf(row.source) ?? '뉴스',
          value: title,
          href: textOf(row.url) ?? textOf(row.link) ?? undefined,
          note: desc && desc.length >= 12 && desc.replace(/\s+/gu, ' ').trim() !== title.replace(/\s+/gu, ' ').trim() ? desc.slice(0, 240) : undefined,
        };
      }),
      asOf: disclosureStamp(items[0].publishedAt) ?? disclosureStamp(items[0].date),
    };
}

async function buildChartState(target: KrTarget, signal: AbortSignal, market: 'KR' | 'US'): Promise<DeptState> {
    const ticker = target.ticker;
    const label = krTargetLabel(target);
    const body = await readJson(`/api/stocks/${ticker}/candles?tf=1D`, signal, 15000);
    const rows = rowsOf(body?.candles);
    const closes = rows.map(closeOf).filter((value): value is number => value != null);
    if (closes.length < 20) return UNKNOWN;
    const last = closes[closes.length - 1];
    const ma20 = closes.slice(-20).reduce((sum, value) => sum + value, 0) / 20;
    const ma20prev = closes.slice(-25, -5).reduce((sum, value) => sum + value, 0) / 20;
    const slope = ma20prev > 0 ? ((ma20 - ma20prev) / ma20prev) * 100 : 0;
    const gap = ma20 > 0 ? ((last - ma20) / ma20) * 100 : 0;
    const rsiValue = rsi(closes);
    const atr = atrPercent(rows);
    const volMult = volumeMultiple(rows);
    // 주가 통계 — 일봉 확정 종가만 쓴다(거래일 21/63/252 ≈ 1개월/3개월/1년).
    const periodReturn = (bars: number): number | null => {
      if (closes.length <= bars) return null;
      const base = closes[closes.length - 1 - bars];
      if (base == null || base <= 0) return null;
      return ((last - base) / base) * 100;
    };
    const returnText = (value: number | null): string => (value == null ? UNKNOWN_TEXT : `${value > 0 ? '+' : ''}${value.toFixed(2)}%`);
    const r1m = periodReturn(21);
    const r3m = periodReturn(63);
    const r1y = periodReturn(252);
    const hasReturn = r1m != null || r3m != null || r1y != null;
    const yearRows = rows.slice(-252);
    const yearHighs = yearRows.map(highOf).filter((value): value is number => value != null && value > 0);
    const yearLows = yearRows.map(lowOf).filter((value): value is number => value != null && value > 0);
    const high52 = yearHighs.length ? Math.max(...yearHighs) : null;
    const low52 = yearLows.length ? Math.min(...yearLows) : null;
    const priceText = (value: number): string => (market === 'KR' ? Math.round(value).toLocaleString('ko-KR') : value >= 1000 ? Math.round(value).toLocaleString('en-US') : value.toFixed(2));
    const gapFrom = (target: number | null): number | null => (target != null && target > 0 ? ((last - target) / target) * 100 : null);
    const highGap = gapFrom(high52);
    const lowGap = gapFrom(low52);
    const trend = slope > 0.3 ? '상승' : slope < -0.3 ? '하락' : '횡보';
    const grade = trend === '상승' && gap > 0 && (rsiValue ?? 50) < 70 ? 'A'
      : trend !== '하락' && (rsiValue ?? 50) < 75 ? 'B' : 'C';
    const chartPick: DeptPick = {
      ticker,
      name: target.name,
      market,
      price: last,
      changePercent: null,
      reasons: [
        `추세 ${trend} (MA20 ${slope > 0 ? '+' : ''}${slope.toFixed(2)}%)`,
        `RSI(14) ${rsiValue != null ? rsiValue.toFixed(1) : UNKNOWN_TEXT}`,
        volMult != null ? `거래량 ${volMult.toFixed(2)}배` : `ATR(14) ${atr != null ? `${atr.toFixed(2)}%` : UNKNOWN_TEXT}`,
      ],
      risks: [
        grade === 'C' ? '추세 약화 또는 과열 — 신규 진입 주의' : '확정봉 기준이며 확률·수익 보장이 아닙니다',
        rsiValue != null && rsiValue > 70 ? `RSI ${rsiValue.toFixed(1)} 과열` : '봉 개수가 적으면 등급 신뢰도가 낮습니다',
      ],
      asOf: stamp(body?.updatedAt) ?? stamp(body?.fetchedAt),
    };
    return {
      picks: [chartPick],
      status: `${label} ${trend} · 등급 ${grade}`,
      tone: grade === 'A' ? 'ok' : grade === 'B' ? 'warn' : 'idle',
      metrics: [
        { label: '추세', value: `${trend} (MA20 ${slope > 0 ? '+' : ''}${slope.toFixed(2)}%)`, tone: trend === '상승' ? 'ok' : trend === '하락' ? 'warn' : 'idle' },
        { label: 'RSI(14)', value: rsiValue != null ? rsiValue.toFixed(1) : UNKNOWN_TEXT, tone: rsiValue != null && rsiValue > 70 ? 'warn' : 'ok' },
        { label: 'ATR(14)', value: atr != null ? `${atr.toFixed(2)}%` : UNKNOWN_TEXT },
      ],
      details: [
        { label: '기준 종목', value: `${label} · 봉 ${rows.length}개` },
        { label: 'MA20 괴리', value: `${gap > 0 ? '+' : ''}${gap.toFixed(2)}%` },
        { label: '거래량 배수', value: volMult != null ? `${volMult.toFixed(2)}배` : UNKNOWN_TEXT },
        {
          label: '주가 통계',
          value: hasReturn
            ? `1개월 ${returnText(r1m)} · 3개월 ${returnText(r3m)} · 1년 ${returnText(r1y)} (거래일 21/63/252 기준)`
            : '주가 통계를 계산할 봉이 부족합니다(확인 불가)',
        },
        {
          label: '52주 고저',
          value: high52 != null && low52 != null
            ? `고가 ${priceText(high52)} (현재 ${highGap != null ? returnText(highGap) : UNKNOWN_TEXT}) · 저가 ${priceText(low52)} (현재 ${lowGap != null ? returnText(lowGap) : UNKNOWN_TEXT})`
            : '52주 고저를 계산할 봉이 부족합니다(확인 불가)',
        },
        { label: '등급 사유', value: grade === 'A' ? '상승 추세 + MA 위 + RSI 여유' : grade === 'B' ? '추세 유지·과열 아님' : '추세 약화 또는 과열' },
        { label: '주의', value: '확정봉 기준이며 확률·수익 보장이 아닙니다.' },
      ],
      asOf: stamp(body?.updatedAt) ?? stamp(body?.fetchedAt),
    };
}

/** 코인 뉴스·소셜(Bluesky) — /api/crypto/:symbol/news 실제 응답만 쓴다. */
async function buildCoinNewsState(target: KrTarget, signal: AbortSignal): Promise<DeptState> {
  const symbol = target.ticker;
  const label = krTargetLabel(target);
  const body = await readJson(`/api/crypto/${encodeURIComponent(symbol)}/news`, signal, 15000);
  const items = rowsOf(body?.items);
  if (!items.length) {
    return {
      status: `${label} 관련 뉴스·소셜 없음`,
      tone: 'idle',
      metrics: [{ label: '종목', value: label }, { label: '뉴스·소셜', value: '0건' }],
      details: [{ label: '안내', value: '최근 3일 이내 관련 뉴스·소셜 소식을 확인하지 못했습니다.' }],
      asOf: null,
    };
  }
  const newsCount = items.filter((row) => textOf(row.kind) !== 'social').length;
  const socialCount = items.filter((row) => textOf(row.kind) === 'social').length;
  return {
    status: `${label} 뉴스·소셜 ${items.length}건${socialCount ? ` (소셜 ${socialCount})` : ''}`,
    tone: 'ok',
    metrics: [
      { label: '종목', value: label },
      { label: '뉴스', value: `${newsCount}건` },
      { label: '소셜', value: `${socialCount}건` },
      { label: '최신', value: disclosureStamp(items[0].publishedAt) ?? UNKNOWN_TEXT },
    ],
    details: items.slice(0, 8).map((row) => {
      const isSocial = textOf(row.kind) === 'social';
      const title = textOf(row.title) ?? UNKNOWN_TEXT;
      const summary = textOf(row.summary) ?? '';
      return {
        label: isSocial ? `${textOf(row.source) ?? 'Bluesky'} · 소셜` : `${textOf(row.source) ?? '뉴스'} · 뉴스`,
        value: title,
        href: textOf(row.url) ?? undefined,
        note: summary && summary.length >= 12 && summary.replace(/\s+/gu, ' ').trim() !== title.replace(/\s+/gu, ' ').trim() ? summary.slice(0, 240) : undefined,
      };
    }),
    asOf: disclosureStamp(items[0].publishedAt),
  };
}

/** 코인현물·코인선물: 1순위 후보의 뉴스·소셜(Bluesky)을 원문 링크와 함께 읽는다. */
export async function loadCoinNewsState(lane: 'SPOT' | 'FUTURES', signal: AbortSignal): Promise<DeptState> {
  const picks = await readJson(`/api/research/picks?lane=${lane}&limit=1`, signal, 8000);
  const top = rowsOf(picks?.picks)[0];
  const ticker = textOf(top?.ticker);
  if (!ticker) return UNKNOWN;
  return buildCoinNewsState({ ticker, name: shortName(textOf(top?.name) ?? ticker) }, signal);
}

/** 시장별 후보 목록(가변) — 리포트의 톱픽/관찰 리스트용으로 상위 limit개를 읽는다. */
export async function loadLaneCandidates(
  lane: 'KR' | 'US' | 'SPOT' | 'FUTURES',
  signal: AbortSignal,
  limit = 8,
): Promise<{ picks: DeptPick[]; asOf: string | null; note: string | null }> {
  const body = await readJson(`/api/research/picks?lane=${lane}&limit=${limit}`, signal, 12_000) as
    | { picks?: Array<Record<string, unknown>>; dataStatus?: string; note?: string | null; asOf?: string | null }
    | null;
  if (!body || body.dataStatus !== 'ok') return { picks: [], asOf: null, note: textOf(body?.note) };
  const picks: DeptPick[] = rowsOf(body.picks).map((row) => ({
    ticker: textOf(row.ticker) ?? '',
    name: shortName(textOf(row.name) ?? textOf(row.ticker) ?? ''),
    market: lane,
    price: num(row.price),
    changePercent: num(row.changePercent),
    direction: textOf(row.direction) === 'SHORT' ? 'SHORT' as const : 'LONG' as const,
    score: num(row.score) ?? undefined,
    reasons: Array.isArray(row.reasons) ? row.reasons.map(String) : [],
    risks: Array.isArray(row.risks) ? row.risks.map(String) : [],
    asOf: textOf(row.asOf) ?? null,
  })).filter((pick) => pick.ticker.length > 0);
  return { picks, asOf: textOf(body.asOf), note: textOf(body.note) };
}

/** 금액 표기 — 국내는 원화(조/억/만), 해외는 달러(B/M/K)로 읽기 쉽게 줄인다. */
function compactMoney(value: number | null, currency: 'KRW' | 'USD'): string {
  if (value == null || !Number.isFinite(value)) return UNKNOWN_TEXT;
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  const v = Math.abs(value);
  if (currency === 'USD') {
    if (abs >= 1e9) return `${sign}$${(v / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${sign}$${(v / 1e6).toFixed(1)}M`;
    if (abs >= 1e3) return `${sign}$${(v / 1e3).toFixed(0)}K`;
    return `${sign}$${v.toFixed(0)}`;
  }
  if (abs >= 1e12) return `${sign}${(v / 1e12).toFixed(2)}조원`;
  if (abs >= 1e8) return `${sign}${(v / 1e8).toFixed(1)}억원`;
  if (abs >= 1e4) return `${sign}${Math.round(v / 1e4)}만원`;
  return `${sign}${Math.round(v)}원`;
}

function ratingKo(value: unknown): string {
  const code = (textOf(value) ?? '').toUpperCase();
  const table: Record<string, string> = {
    STRONG_BUY: '강한 긍정', BUY: '긍정', HOLD: '중립', SELL: '부정', STRONG_SELL: '강한 부정',
  };
  return table[code] ?? (code || UNKNOWN_TEXT);
}

function periodOf(row: Record<string, unknown>): string {
  return textOf(row.periodLabel) ?? textOf(row.period) ?? '기간 미표시';
}

/** 리포트용 근거 데이터 — 재무·밸류에이션·평가·기업개요를 실제 응답에서만 만든다. */
async function buildFundamentalsState(target: KrTarget, lane: 'KR' | 'US', signal: AbortSignal): Promise<DeptState> {
  const ticker = target.ticker;
  const label = krTargetLabel(target);
  const currency: 'KRW' | 'USD' = lane === 'US' ? 'USD' : 'KRW';
  const [finBody, ratingBody, profileBody] = await Promise.all([
    readJson(`/api/stocks/${ticker}/financials`, signal, 15000).catch(() => null),
    readJson(`/api/stocks/${ticker}/rating`, signal, 12000).catch(() => null),
    readJson(`/api/stocks/${ticker}/profile`, signal, 12000).catch(() => null),
  ]);
  const annualRaw = rowsOf(finBody?.annual).length ? rowsOf(finBody?.annual) : rowsOf(finBody?.yearly);
  const quarterlyRaw = rowsOf(finBody?.quarterly).length ? rowsOf(finBody?.quarterly) : rowsOf(finBody?.quarters);
  // 제공처마다 연도 정렬이 달라(국내 오름차순·해외 내림차순) 기간 문자열 내림차순으로 최신을 앞에 둔다.
  const byPeriodDesc = (a: Record<string, unknown>, b: Record<string, unknown>) => periodOf(b).localeCompare(periodOf(a));
  const annual = [...annualRaw].sort(byPeriodDesc);
  const quarterly = [...quarterlyRaw].sort(byPeriodDesc);
  const finInner = (finBody?.financials && typeof finBody.financials === 'object' ? finBody.financials : {}) as Record<string, unknown>;
  const ratios = (finBody?.ratios ?? finInner.ratios ?? {}) as Record<string, unknown>;
  const latest = annual[0] ?? {};
  const hasFin = annual.length > 0;
  const metrics: DeptState['metrics'] = [];
  if (hasFin) {
    metrics.push(
      { label: '매출', value: compactMoney(num(latest.revenue), currency) },
      { label: '영업이익', value: compactMoney(num(latest.operatingIncome), currency) },
      { label: '순이익', value: compactMoney(num(latest.netIncome), currency) },
    );
    if (num(ratios.roe) != null) metrics.push({ label: 'ROE', value: `${num(ratios.roe)!.toFixed(1)}%` });
    if (num(ratios.debtRatio) != null) metrics.push({ label: '부채비율', value: `${num(ratios.debtRatio)!.toFixed(1)}%` });
  }
  const details: DeptState['details'] = [];
  if (hasFin) {
    for (const row of annual.slice(0, 3)) {
      details.push({
        label: `${periodOf(row)} 실적`,
        value: `매출 ${compactMoney(num(row.revenue), currency)} · 영업이익 ${compactMoney(num(row.operatingIncome), currency)} · 순이익 ${compactMoney(num(row.netIncome), currency)}`,
      });
    }
    const liabilities = num(latest.liabilities) ?? num(latest.debt);
    const equity = num(latest.equity);
    const assets = num(latest.assets) ?? (liabilities != null && equity != null ? liabilities + equity : null);
    const cash = num(latest.cash);
    const sheetParts = [
      assets != null ? `자산 ${compactMoney(assets, currency)}` : null,
      liabilities != null ? `부채 ${compactMoney(liabilities, currency)}` : null,
      equity != null ? `자본 ${compactMoney(equity, currency)}` : null,
      cash != null && cash > 0 ? `현금 ${compactMoney(cash, currency)}` : null,
    ].filter(Boolean);
    if (sheetParts.length) details.push({ label: '재무상태(최신)', value: sheetParts.join(' · ') });
    const cfRow = latest.operatingCashFlow != null || latest.investingCashFlow != null || latest.financingCashFlow != null ? latest : (quarterly[0] ?? {});
    const cfParts = [
      num(cfRow.operatingCashFlow) != null ? `영업 ${compactMoney(num(cfRow.operatingCashFlow), currency)}` : null,
      num(cfRow.investingCashFlow) != null ? `투자 ${compactMoney(num(cfRow.investingCashFlow), currency)}` : null,
      num(cfRow.financingCashFlow) != null ? `재무 ${compactMoney(num(cfRow.financingCashFlow), currency)}` : null,
    ].filter(Boolean);
    if (cfParts.length) details.push({ label: `현금흐름(${periodOf(cfRow)})`, value: cfParts.join(' · ') });
    if (quarterly[0]) {
      const q = quarterly[0];
      details.push({
        label: `최근 분기(${periodOf(q)})`,
        value: `매출 ${compactMoney(num(q.revenue), currency)} · 영업이익 ${compactMoney(num(q.operatingIncome), currency)} · 순이익 ${compactMoney(num(q.netIncome), currency)}`,
      });
    }
    const per = num(ratios.per);
    const pbr = num(ratios.pbr);
    const valParts = [
      per != null ? `PER ${per.toFixed(1)}` : null,
      pbr != null ? `PBR ${pbr.toFixed(2)}` : null,
      num(ratios.psr) != null ? `PSR ${num(ratios.psr)!.toFixed(2)}` : null,
    ].filter(Boolean);
    details.push({
      label: '밸류에이션 지표',
      value: valParts.length ? valParts.join(' · ') : 'PER·PBR 값이 제공처에서 오지 않아 계산하지 않았습니다(확인 불가)',
    });
  } else {
    details.push({ label: '안내', value: '재무 데이터를 제공처에서 불러오지 못했습니다. 근거 없는 숫자는 표시하지 않습니다.' });
  }
  const rating = ratingBody?.rating && typeof ratingBody.rating === 'object' ? ratingBody.rating as Record<string, unknown> : null;
  if (rating) {
    details.push({
      label: '서버 평가',
      value: `${ratingKo(rating.rating)}${num(rating.confidence) != null ? ` · 신뢰도 ${num(rating.confidence)}` : ''}${num(rating.score) != null ? ` · 점수 ${num(rating.score)}` : ''} (투자 의견이 아닌 규칙 점수)`,
    });
  }
  const profile = profileBody && typeof profileBody === 'object' ? profileBody as Record<string, unknown> : null;
  if (profile && (textOf(profile.name) || textOf(profile.ceo))) {
    const bits = [
      textOf(profile.name),
      textOf(profile.ceo) ? `대표 ${textOf(profile.ceo)}` : null,
      textOf(profile.establishedAt) ? `설립 ${textOf(profile.establishedAt)}` : null,
      textOf(profile.sector) || textOf(profile.industry) ? `${textOf(profile.sector) ?? ''}${textOf(profile.industry) ?? ''}` : null,
    ].filter(Boolean);
    const website = textOf(profile.website) ?? undefined;
    details.push({ label: '기업 개요', value: bits.join(' · '), href: website });
  }
  return {
    status: hasFin
      ? `${label} ${periodOf(latest)} 실적: 매출 ${compactMoney(num(latest.revenue), currency)} · 영업이익 ${compactMoney(num(latest.operatingIncome), currency)}`
      : `${label} 재무 데이터 확인 불가`,
    tone: hasFin ? 'ok' : 'idle',
    metrics,
    details,
    asOf: stamp(finBody?.updatedAt ?? finInner.updatedAt),
  };
}

/** 리포트용 근거 데이터 — 투자자별 수급·공매도(국내) 실제 응답. */
async function buildFlowState(target: KrTarget, lane: 'KR' | 'US', signal: AbortSignal): Promise<DeptState> {
  const ticker = target.ticker;
  const label = krTargetLabel(target);
  const [flowBody, shortBody] = await Promise.all([
    readJson(`/api/stocks/${ticker}/market-flow`, signal, 15000).catch(() => null),
    lane === 'KR' ? readJson(`/api/stocks/${ticker}/short-selling`, signal, 15000).catch(() => null) : Promise.resolve(null),
  ]);
  const flowAvailable = flowBody?.available === true && rowsOf(flowBody?.rows).length > 0;
  const totals = (flowBody?.totals ?? {}) as Record<string, unknown>;
  const numberText = (value: unknown): string | null => {
    const n = num(value);
    if (n == null) return null;
    return `${n > 0 ? '+' : ''}${Math.round(n).toLocaleString('ko-KR')}`;
  };
  const details: DeptState['details'] = [];
  const metrics: DeptState['metrics'] = [];
  let shortTrend: ShortTrendRow[] | undefined;
  if (flowAvailable) {
    for (const [key, name] of [['foreign', '외국인'], ['institution', '기관'], ['individual', '개인'], ['program', '프로그램']] as const) {
      const text = numberText(totals[key]);
      if (text) details.push({ label: name, value: text });
    }
    const tradeValue = numberText(totals.tradeValue ?? totals.value);
    if (tradeValue) details.push({ label: '거래대금', value: tradeValue });
    details.push({ label: '기준', value: `${textOf(flowBody?.periodStart) ?? '—'} ~ ${textOf(flowBody?.periodEnd) ?? '—'} (${textOf(flowBody?.source) ?? '제공처'})` });
    if (textOf(flowBody?.note)) details.push({ label: '참고', value: textOf(flowBody?.note)! });
  } else {
    details.push({
      label: '수급',
      value: textOf(flowBody?.message) ?? textOf(flowBody?.note) ?? '투자자별 수급 데이터를 제공처에서 확인하지 못했습니다.',
    });
  }
  if (lane === 'KR') {
    const latestShort = (shortBody?.latest ?? null) as Record<string, unknown> | null;
    const availableShort = shortBody?.available === true && latestShort != null;
    if (availableShort) {
      const ratio = num(latestShort.ratio);
      const volume = num(latestShort.shortVolume);
      if (ratio != null) metrics.push({ label: '공매도 비중', value: `${ratio.toFixed(2)}%`, tone: ratio >= 5 ? 'warn' : 'idle' });
      details.push({
        label: '공매도(최근)',
        value: [
          textOf(latestShort.date) ?? '',
          ratio != null ? `비중 ${ratio.toFixed(2)}%` : null,
          volume != null ? `수량 ${Math.round(volume).toLocaleString('ko-KR')}` : null,
        ].filter(Boolean).join(' · ') || UNKNOWN_TEXT,
      });
      // 최근 22거래일 추이 — 제공처 응답을 그대로 쓴다(오래된 날짜가 앞에 오게 뒤집는다).
      const trendRows = rowsOf(shortBody?.rows)
        .map((row) => ({
          date: textOf(row.date) ?? '',
          ratio: num(row.ratio),
          shortVolume: num(row.shortVolume),
          balanceRatio: num(row.balanceRatio),
        }))
        .filter((row) => row.date.length > 0)
        .slice(0, 22)
        .reverse();
      if (trendRows.length) {
        shortTrend = trendRows;
        const ratios = trendRows.map((row) => row.ratio).filter((value): value is number => value != null);
        if (ratios.length) {
          const avg = ratios.reduce((sum, value) => sum + value, 0) / ratios.length;
          const max = Math.max(...ratios);
          const min = Math.min(...ratios);
          details.push({
            label: `공매도 ${trendRows.length}일 추이`,
            value: `평균 ${avg.toFixed(2)}% · 최고 ${max.toFixed(2)}% · 최저 ${min.toFixed(2)}% (${trendRows[0].date} ~ ${trendRows[trendRows.length - 1].date})`,
          });
        }
      }
    } else {
      details.push({ label: '공매도', value: textOf(shortBody?.message) ?? '공매도 데이터를 확인하지 못했습니다.' });
    }
  }
  const foreignText = numberText(totals.foreign);
  return {
    status: flowAvailable
      ? `${label} 수급: 외국인 ${foreignText ?? UNKNOWN_TEXT}`
      : `${label} 수급 확인 불가${textOf(flowBody?.message) ? ` — ${textOf(flowBody?.message)}` : ''}`,
    tone: flowAvailable ? 'ok' : 'idle',
    metrics,
    details,
    asOf: stamp(flowBody?.updatedAt ?? flowBody?.asOf),
    shortTrend,
  };
}

/** 관찰 후보 미니 카드 — 지정한 종목의 차트·재무·수급을 실제 응답으로 읽는다. */
export type TickerEvidence = {
  chart: DeptState | null;
  fundamentals: DeptState | null;
  flow: DeptState | null;
};

export async function loadTickerEvidence(
  ticker: string,
  name: string,
  lane: 'KR' | 'US',
  signal: AbortSignal,
): Promise<TickerEvidence> {
  const clean = ticker.trim();
  const valid = lane === 'KR' ? /^\d{6}$/.test(clean) : /^[A-Za-z0-9.\-^]{1,12}$/.test(clean);
  if (!valid) return { chart: null, fundamentals: null, flow: null };
  const target: KrTarget = { ticker: clean, name: name.trim() || clean };
  const [chart, fundamentals, flow] = await Promise.all([
    buildChartState(target, signal, lane).catch(() => null),
    buildFundamentalsState(target, lane, signal).catch(() => null),
    buildFlowState(target, lane, signal).catch(() => null),
  ]);
  return { chart, fundamentals, flow };
}

/** 리포트용 근거 데이터 묶음(선택 시장 1순위 종목 기준). */
export async function loadFocusEvidence(
  lane: 'KR' | 'US',
  signal: AbortSignal,
): Promise<{ fundamentalsState: DeptState | null; flowState: DeptState | null }> {
  const target = await focusTarget(lane, signal);
  if (!target) return { fundamentalsState: null, flowState: null };
  const [fundamentalsState, flowState] = await Promise.all([
    buildFundamentalsState(target, lane, signal).catch(() => null),
    buildFlowState(target, lane, signal).catch(() => null),
  ]);
  return { fundamentalsState, flowState };
}

/** 부서 보고서용: 선택한 시장(국내/해외)의 1순위 후보로 차트·공시·뉴스를 읽는다. */
export async function loadFocusExtraState(
  lane: 'KR' | 'US',
  kind: 'chart' | 'disclosure' | 'news',
  signal: AbortSignal,
): Promise<DeptState> {
  const target = await focusTarget(lane, signal);
  if (!target) return UNKNOWN;
  if (kind === 'chart') return buildChartState(target, signal, lane);
  if (kind === 'disclosure') return buildDisclosureState(target, signal);
  return buildNewsState(target, signal);
}

export async function loadDept(id: RoomId, signal: AbortSignal): Promise<DeptState> {
  // 4시장 공통 빠른 경로: 서버가 계산한 매수 근거 후보를 먼저 쓴다(분석실·텔레그램과 동일 계산).
  if (id === 'kr' || id === 'us' || id === 'spot' || id === 'futures') {
    const lane = id === 'kr' ? 'KR' : id === 'us' ? 'US' : id === 'spot' ? 'SPOT' : 'FUTURES';
    const fast = await loadLanePicksState(lane, signal).catch(() => null);
    if (fast) return fast;
  }

  // 시황 + 거시 — 브리핑과 지수를 함께 읽는다.
  if (id === 'market') {
    // /api/market/briefing 은 공급자 응답이 느려 화면이 멈춘다(확인됨). 지수·지표 요약으로 대체한다.
    const [home, summary] = await Promise.all([
      readJson('/api/market/home', signal, 15000),
      readJson('/api/market/summary', signal, 15000),
    ]);
    const briefing = null as unknown as Record<string, unknown> | null;
    const summaryItems = rowsOf(summary?.items);
    const summaryOk = summaryItems.filter((row) => row.ok === true).length;
    // /api/market/home 이 비면 지표 요약(items)에서 지수를 만든다 — 같은 실제 시세다.
    const fallbackIndices = summaryItems
      .filter((row) => row.ok === true && ['kospi', 'kosdaq', 'nasdaq'].includes(String(row.key ?? '').toLowerCase()))
      .map((row) => ({ key: String(row.key ?? '').toUpperCase(), label: row.label, value: row.price, price: row.price, changePercent: row.changePercent }));
    const indices = rowsOf(home?.indices).length ? rowsOf(home?.indices) : fallbackIndices;
    const headline = textOf(briefing?.headline);
    if (!briefing && !indices.length && !summaryItems.length) return UNKNOWN;
    const strong = rowsOf(briefing?.strongSectors).slice(0, 3).map((row) => textOf(row.name) ?? textOf(row.sector)).filter(Boolean) as string[];
    const weak = rowsOf(briefing?.weakSectors).slice(0, 3).map((row) => textOf(row.name) ?? textOf(row.sector)).filter(Boolean) as string[];
    const lines = rowsOf(briefing?.lines).slice(0, 3).map((row) => textOf(row.text) ?? textOf(row.title)).filter(Boolean) as string[];
    const indexText = (row: Record<string, unknown>) => {
      const value = num(row.value) ?? num(row.price);
      return `${textOf(row.key) ?? textOf(row.label) ?? '지수'} ${value != null ? value.toFixed(2) : UNKNOWN_TEXT} ${pctText(num(row.changePercent))}`;
    };
    return {
      status: headline
        ? headline.slice(0, 60)
        : indices.map(indexText).slice(0, 2).join(' · ') || UNKNOWN_TEXT,
      tone: indices.length || summaryOk ? (derivedMoodTone(indices) === 'warn' ? 'warn' : 'ok') : 'warn',
      metrics: [
        { label: '기조', value: textOf(briefing?.mood) ?? derivedMood(indices), tone: derivedMoodTone(indices) },
        ...(indices[0] ? [{ label: textOf(indices[0].label) ?? textOf(indices[0].key) ?? '지수', value: indexText(indices[0]), tone: (num(indices[0].changePercent) ?? 0) < 0 ? 'warn' as const : 'ok' as const }] : []),
        ...(indices[1] ? [{ label: textOf(indices[1].label) ?? textOf(indices[1].key) ?? '지수', value: indexText(indices[1]), tone: (num(indices[1].changePercent) ?? 0) < 0 ? 'warn' as const : 'ok' as const }] : []),
        ...(indices[2] ? [{ label: textOf(indices[2].label) ?? textOf(indices[2].key) ?? '지수', value: indexText(indices[2]), tone: (num(indices[2].changePercent) ?? 0) < 0 ? 'warn' as const : 'ok' as const }] : []),
      ].slice(0, 4),
      details: [
        // 브리핑(강세·약세 섹터)이 없을 때 '없음'이라고 단정하지 않는다 — 지수 등락을 그대로 나열한다.
        ...(briefing
          ? [
              ...lines.map((line, index) => ({ label: `브리핑 ${index + 1}`, value: line })),
              { label: '강세', value: strong.length ? strong.join('·') : UNKNOWN_TEXT, tone: 'ok' as const },
              { label: '약세', value: weak.length ? weak.join('·') : UNKNOWN_TEXT, tone: 'warn' as const },
            ]
          : indices.map((row) => ({
              label: textOf(row.label) ?? textOf(row.key) ?? '지수',
              value: indexText(row),
              tone: (num(row.changePercent) ?? 0) < 0 ? 'warn' as const : 'ok' as const,
            }))),
        ...(home?.stale === true || summary?.stale === true
          ? [{ label: '지연', value: `잠시 지연 · 마지막 정상값 ${stamp(home?.cachedAt) ?? stamp(summary?.cachedAt) ?? ''}`.trim(), tone: 'warn' as const }]
          : []),
      ].slice(0, 5),
      asOf: stamp(briefing?.asOf) ?? stamp(home?.updatedAt),
    };
  }

  // 국내·해외주식 — 추천 + 실제 거래대금 상위 + 테마를 함께 읽는다.
  if (id === 'kr' || id === 'us') {
    const market = id === 'kr' ? 'KR' : 'US';
    const [rec, movers, themes] = await Promise.all([
      readJson(`/api/market/recommendations?market=${market}`, signal),
      readJson(`/api/market/movers?market=${market}`, signal),
      readJson(`/api/market/themes?market=${market}`, signal),
    ]);
    const recRows = rowsOf(rec?.rows);
    const popular = rowsOf(movers?.popular);
    const gainers = rowsOf(movers?.gainers);
    const moversRecommended = rowsOf(movers?.recommended);
    const fromThemes = themeStocks(themes);
    // 후보 풀은 넓게 잡고(추천·상승률·내부점수·거래대금), 고르는 기준은 '매수 근거 점수'다.
    const candidateMap = new Map<string, Record<string, unknown>>();
    for (const row of [...recRows, ...gainers, ...moversRecommended, ...popular, ...fromThemes]) {
      const ticker = textOf(row.ticker) ?? textOf(row.symbol);
      if (!ticker || candidateMap.has(ticker)) continue;
      candidateMap.set(ticker, row);
    }
    const candidates = [...candidateMap.values()];
    // 유동성 하한(이보다 작으면 사고팔기 어렵다): 국내 50억, 해외 3천만 달러 상당.
    const minTradingValue = market === 'KR' ? 5_000_000_000 : 30_000_000;
    const scored = candidates
      .map((row) => ({ row, scored: stockCandidateScore(row) }))
      .filter((item): item is { row: Record<string, unknown>; scored: NonNullable<ReturnType<typeof stockCandidateScore>> } => item.scored !== null)
      .filter((item) => item.scored.tradingValue == null || item.scored.tradingValue >= minTradingValue)
      .sort((a, b) => b.scored.score - a.scored.score);
    const rows = (scored.length ? scored.slice(0, 3).map((item) => item.row) : candidates.slice(0, 3));
    const themeNames = rowsOf(themes?.themes)
      .slice(0, 3)
      .map((row) => themeLabel(row))
      .filter(Boolean) as string[];
    if (!rows.length && !themeNames.length) {
      // 해외 개별종목이 응답하지 않을 때(휴장·지연) 지수만이라도 실제 값으로 보여준다.
      const home = await readJson('/api/market/home', signal, 15000);
      const indexRows = rowsOf(home?.indices).filter((row) => ['NASDAQ', 'SP500', 'DJI', 'US2000'].includes(String(row.key ?? '').toUpperCase()));
      if (!indexRows.length) return UNKNOWN;
      const indexText = (row: Record<string, unknown>) => `${textOf(row.label) ?? textOf(row.key) ?? '지수'} ${(num(row.value) ?? num(row.price) ?? 0).toFixed(2)} ${pctText(num(row.changePercent))}`;
      return {
        status: `해외 지수 ${indexRows.length}개 표시 중`,
        tone: 'warn',
        metrics: [
          ...indexRows.slice(0, 3).map((row) => ({ label: textOf(row.label) ?? textOf(row.key) ?? '지수', value: indexText(row), tone: ((num(row.changePercent) ?? 0) < 0 ? 'warn' : 'ok') as 'warn' | 'ok' })),
        ],
        details: [
          { label: '안내', value: '개별 종목은 잠시 후 [다시 조회]로 불러옵니다.', tone: 'warn' as const },
        ],
        asOf: stamp(home?.updatedAt) ?? null,
      };
    }
    const source = scored.length ? '매수 근거 점수' : recRows.length ? '추천' : popular.length ? '거래대금 상위' : '테마 상위';
    // 부서 산출물: 오늘 선별한 종목 3개 + 이유(서버가 준 실제 수치만 쓴다).
    const stockPicks: DeptPick[] = scored.slice(0, 3).map(({ row, scored: detail }) => {
      const reasons: string[] = [
        `당일 범위 ${detail.position.toFixed(0)}% 상단(수급 우위)`,
        `등락 ${pctText(detail.change)}`,
      ];
      if (detail.rating && detail.ratingScore != null) reasons.push(`평가 ${detail.rating} ${detail.ratingScore}점`);
      else if (detail.tradingValue != null) reasons.push(`거래대금 ${moneyText(detail.tradingValue)}`);
      const risks: string[] = [];
      if (detail.change != null && detail.change <= -3) risks.push(`당일 ${pctText(detail.change)} — 추세 이탈 주의`);
      if (detail.change != null && detail.change >= 12) risks.push(`단기 급등 ${pctText(detail.change)} — 추격 주의`);
      if (detail.rating === 'SELL' || detail.rating === 'STRONG_SELL') risks.push(`평가 ${detail.rating} — 매도 우위`);
      if (detail.position >= 97) risks.push('당일 고점 부근 — 눌림 확인');
      if (!risks.length) risks.push('실적·공시 일정은 차트 화면에서 확인');
      return {
        ticker: textOf(row.ticker) ?? textOf(row.symbol) ?? '',
        name: nameOf(row),
        market: market as 'KR' | 'US',
        price: num(row.price),
        changePercent: detail.change,
        direction: 'LONG' as const,
        reasons: reasons.slice(0, 3),
        risks: risks.slice(0, 2),
        asOf: stamp(row.updatedAt) ?? stamp(movers?.updatedAt) ?? null,
      };
    }).filter((pick) => pick.ticker.length > 0);
    return {
      picks: stockPicks.length ? stockPicks : undefined,
      status: themeNames.length
        ? `대표 테마 ${themeNames[0]} · ${source} ${rows.length}종목`
        : `${source} ${rows.length}종목`,
      tone: rows.length ? 'ok' : 'warn',
      metrics: [
        { label: '오늘의 테마', value: themeNames.slice(0, 2).join('·') || '테마 없음' },
        { label: '추천 3종목', value: rows.map(nameOf).join('·') || UNKNOWN_TEXT },
        { label: '기준', value: source, tone: 'idle' },
      ],
      details: [
        ...rows.map((row) => ({
          label: nameOf(row),
          value: [
            textOf(row.ticker) ?? textOf(row.symbol),
            pctText(num(row.changePercent)),
            num(row.tradingValue) != null ? `거래대금 ${moneyText(num(row.tradingValue))}` : null,
            textOf(row.theme) ? `테마 ${textOf(row.theme)}` : null,
            recRows.length && num(row.score) != null ? `점수 ${num(row.score)}` : null,
          ].filter(Boolean).join(' · '),
        })),
        ...themeNames.map((name, index) => ({ label: `테마 ${index + 1}`, value: name })),
        ...(rec?.stale === true || movers?.stale === true || themes?.stale === true
          ? [{ label: '지연', value: `잠시 지연 · 마지막 정상값 ${stamp(movers?.cachedAt) ?? stamp(rec?.cachedAt) ?? stamp(themes?.cachedAt) ?? ''}`.trim(), tone: 'warn' as const }]
          : []),
      ].slice(0, 5),
      asOf: stamp(rec?.asOf) ?? stamp(movers?.updatedAt) ?? stamp(themes?.updatedAt),
    };
  }

  // 코인현물 — 업비트 실시간 티커 + 스캐너 신호.
  if (id === 'spot') {
    // 업비트 KRW 마켓 전체(200여 종목)를 한 번에 받는 호출은 25초 넘게 응답이 없다(확인됨).
    // 감시 목록을 지정하면 업비트 호출 1회로 끝나 0.5초 안에 온다 — 같은 실제 시세다.
    const [scanner, tickers] = await Promise.all([
      readJson('/api/scanner/crypto/spot?strategy=scalping&timeframe=5m', signal),
      readJson(`/api/crypto/spot/tickers?markets=${SPOT_WATCHLIST}`, signal, 8000),
    ]);
    const cards = rowsOf(scanner?.cards).slice(0, 3);
    let list = rowsOf(tickers?.tickers);
    // 스캐너가 409(중복 실행)로 막히고 감시 목록 응답까지 비면, 대표 종목(BTC·ETH)만 다시 읽는다.
    if (!cards.length && !list.length) {
      const fallback = await readJson('/api/crypto/spot/tickers?markets=BTC,ETH', signal, 6000);
      list = rowsOf(fallback?.tickers);
    }
    const byChange = [...list]
      .filter((row) => num(row.changePercent) != null)
      .sort((a, b) => (num(b.changePercent) ?? 0) - (num(a.changePercent) ?? 0))
      .slice(0, 3);
    const byValue = [...list]
      .sort((a, b) => (num(b.tradingValue24h) ?? 0) - (num(a.tradingValue24h) ?? 0))
      .slice(0, 3);
    if (!cards.length && !list.length) {
      // 티커까지 비면 이 칸이 '확인 불가'로 굳는다. 마켓 목록(0.8초)이라도 실제 값으로 채운다.
      const markets = await readJson('/api/crypto/spot/markets', signal, 8000);
      const marketRows = rowsOf(markets?.markets);
      if (!marketRows.length) return UNKNOWN;
      return {
        status: `마켓 ${marketRows.length}개 확인 중`,
        tone: 'warn',
        metrics: [
          { label: '거래소', value: textOf(markets?.exchange) ?? 'UPBIT' },
          { label: 'KRW 마켓', value: `${marketRows.length}개` },
          { label: '시세', value: '불러오는 중', tone: 'idle' },
        ],
        details: [
          { label: '안내', value: '시세를 불러오는 중입니다. 잠시만 기다려주세요.' },
        ],
        asOf: stamp(markets?.updatedAt),
      };
    }
    // 부서 산출물: 매수 근거 점수 상위 3종목(거래대금 순위가 아니다).
    // 스테이블코인은 '선별 종목'이 아니므로 제외한다(가격이 1달러에 고정).
    const STABLE = new Set(['USDT', 'USDC', 'DAI', 'TUSD', 'BUSD', 'USDE', 'FDUSD', 'PYUSD']);
    const spotScored = list
      .filter((row) => {
        const code = (textOf(row.market) ?? textOf(row.symbol) ?? nameOf(row)).replace(/^KRW-/, '').toUpperCase();
        return !STABLE.has(code);
      })
      .map((row) => {
        const pos = rangePosition(row);
        const change = num(row.changePercent);
        const tradingValue = num(row.tradingValue24h);
        if (pos == null) return null;
        // 범위 상단 50 + 모멘텀 30 + 유동성 20 (값이 없으면 그 항목은 0으로 두지 않고 제외한다)
        const momentum = clamp01(((change ?? 0) + 3) / 6);
        const liquidity = clamp01((tradingValue ?? 0) / 20_000_000_000);
        return { row, pos, change, tradingValue, score: 50 * (pos / 100) + 30 * momentum + 20 * liquidity };
      })
      .filter((item): item is { row: Record<string, unknown>; pos: number; change: number | null; tradingValue: number | null; score: number } => item !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    const spotPicks: DeptPick[] = spotScored.map(({ row, pos, change, tradingValue, score }) => {
      const reasons: string[] = [
        `24h 범위 ${pos.toFixed(0)}% 상단(수급 우위)`,
        `등락 ${pctText(change)}`,
        tradingValue != null ? `24h 거래대금 ${moneyText(tradingValue)}` : '거래대금 확인 불가',
      ];
      const risks: string[] = [];
      if (change != null && change > 15) risks.push(`단기 급등 ${pctText(change)} — 추격 주의`);
      if (pos > 90) risks.push('24h 고점 근처 — 되돌림 주의');
      if (!risks.length) risks.push('유동성은 거래대금 기준으로 확인');
      return {
        ticker: (textOf(row.market) ?? textOf(row.symbol) ?? nameOf(row)).replace(/^KRW-/, ''),
        name: nameOf(row),
        market: 'SPOT' as const,
        score: Math.round(score * 10) / 10,
        price: num(row.price) ?? num(row.tradePrice),
        changePercent: change,
        reasons: reasons.slice(0, 3),
        risks: risks.slice(0, 2),
        asOf: stamp(tickers?.updatedAt) ?? null,
      };
    }).filter((pick) => pick.ticker.length > 0);
    return {
      picks: spotPicks.length ? spotPicks : undefined,
      status: `${list.length}종목 감시 · 신호 ${cards.length}건`,
      tone: cards.length ? 'ok' : 'warn',
      metrics: [
        { label: '오늘의 이슈', value: byChange[0] ? `${nameOf(byChange[0])} ${pctText(num(byChange[0].changePercent))} 급등` : UNKNOWN_TEXT, tone: 'warn' },
        { label: '추천 3종목', value: byValue.map(nameOf).join('·') || UNKNOWN_TEXT },
        { label: '스캐너 신호', value: `${cards.length}건`, tone: cards.length ? 'ok' : 'idle' },
      ],
      details: [
        ...cards.map((row) => ({
          label: nameOf(row),
          value: [textOf(row.side) ?? textOf(row.direction), num(row.score) != null ? `점수 ${num(row.score)}` : null].filter(Boolean).join(' · ') || '신호 근거 없음',
        })),
        ...byValue.map((row) => {
          const pos = rangePosition(row);
          return {
            label: nameOf(row),
            value: [
              `거래대금 ${moneyText(num(row.tradingValue24h))}`,
              pctText(num(row.changePercent)),
              pos != null ? `24h 범위 ${pos.toFixed(0)}%` : null,
            ].filter(Boolean).join(' · '),
          };
        }),
      ].slice(0, 5),
      asOf: stamp(tickers?.updatedAt) ?? stamp(scanner?.generatedAt),
    };
  }

  // 코인선물 — 비트겟 실시간 티커(펀딩 포함) + 스캐너 신호.
  if (id === 'futures') {
    const [scanner, tickers] = await Promise.all([
      readJson('/api/scanner/crypto/futures?strategy=scalping&timeframe=5m', signal),
      readJson('/api/crypto/futures/tickers', signal),
    ]);
    const cards = rowsOf(scanner?.cards).slice(0, 3);
    const list = rowsOf(tickers?.tickers);
    const byFunding = [...list]
      .filter((row) => num(row.fundingRatePercent) != null)
      .sort((a, b) => Math.abs(num(b.fundingRatePercent) ?? 0) - Math.abs(num(a.fundingRatePercent) ?? 0))
      .slice(0, 2);
    const byValue = [...list]
      .sort((a, b) => (num(b.tradingValue24h) ?? 0) - (num(a.tradingValue24h) ?? 0))
      .slice(0, 2);
    if (!cards.length && !list.length) return UNKNOWN;
    // 부서 산출물: 롱 후보와 숏 후보를 따로 고른다(대표 지시 12/13).
    // 롱 = 범위 상단 + 상승 모멘텀 / 숏 = 범위 하단 + 하락 모멘텀 + 롱 쏠림(양의 펀딩).
    const fundingOf = (row: Record<string, unknown>) => num(row.fundingRatePercent);
    const longScored = list
      .map((row) => {
        const price = num(row.price) ?? num(row.lastPrice);
        const high = num(row.high24h) ?? num(row.high);
        const low = num(row.low24h) ?? num(row.low);
        if (price == null || high == null || low == null || high <= low) return null;
        const position = clamp01((price - low) / (high - low)) * 100;
        const change = num(row.changePercent) ?? 0;
        const funding = fundingOf(row) ?? 0;
        const momentum = clamp01((change + 5) / 10);
        const fundingEdge = clamp01((-funding + 0.05) / 0.1);
        return { row, position, change, funding, score: 45 * (position / 100) + 35 * momentum + 20 * fundingEdge };
      })
      .filter((item): item is { row: Record<string, unknown>; position: number; change: number; funding: number; score: number } => item !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    const shortScored = list
      .map((row) => ({ row, score: futuresShortScore(row) }))
      .filter((item): item is { row: Record<string, unknown>; score: number } => item.score !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    const toFuturesPick = (
      row: Record<string, unknown>,
      direction: 'LONG' | 'SHORT',
      extra: { position?: number; change?: number | null; funding?: number | null },
    ): DeptPick => {
      const change = extra.change ?? num(row.changePercent);
      const funding = extra.funding ?? fundingOf(row);
      const reasons: string[] = [];
      if (extra.position != null) reasons.push(`${direction === 'LONG' ? '범위 상단' : '범위 하단'} ${direction === 'LONG' ? extra.position.toFixed(0) : (100 - extra.position).toFixed(0)}%`);
      if (change != null) reasons.push(`등락 ${pctText(change)}`);
      if (funding != null) reasons.push(`펀딩 ${pctText(funding)}${direction === 'LONG' ? ' (숏 쏠림이면 유리)' : ' (롱 쏠림이면 유리)'}`);
      const risks: string[] = [];
      if (funding != null && Math.abs(funding) >= 0.05) risks.push(`펀딩 극값 ${pctText(funding)} — 쏠림 되돌림 주의`);
      if (change != null && Math.abs(change) > 15) risks.push(`단기 변동 ${pctText(change)} — 레버리지 주의`);
      if (!risks.length) risks.push('선물은 청산가·레버리지를 함께 확인');
      return {
        ticker: (textOf(row.symbol) ?? textOf(row.market) ?? nameOf(row)).replace(/^KRW-/, ''),
        name: nameOf(row),
        market: 'FUTURES' as const,
        direction,
        price: num(row.price) ?? num(row.lastPrice),
        changePercent: change,
        reasons: reasons.slice(0, 3),
        risks: risks.slice(0, 2),
        asOf: stamp(tickers?.updatedAt) ?? null,
      };
    };

    const futuresPicks: DeptPick[] = [
      ...longScored.map((item) => toFuturesPick(item.row, 'LONG', { position: item.position, change: item.change, funding: item.funding })),
      ...shortScored.map((item) => toFuturesPick(item.row, 'SHORT', { change: num(item.row.changePercent), funding: fundingOf(item.row) })),
    ].filter((pick) => pick.ticker.length > 0);

    return {
      picks: futuresPicks.length ? futuresPicks : undefined,
      status: `${list.length}심볼 감시 · 신호 ${cards.length}건`,
      tone: cards.length ? 'ok' : 'warn',
      metrics: [
        { label: '오늘의 이슈', value: byFunding[0] ? `펀딩 ${pctText(num(byFunding[0].fundingRatePercent))} ${nameOf(byFunding[0])}` : UNKNOWN_TEXT, tone: 'warn' },
        { label: '추천 3종목', value: byValue.map(nameOf).join('·') || UNKNOWN_TEXT },
        { label: '스캐너 신호', value: `${cards.length}건`, tone: cards.length ? 'ok' : 'idle' },
      ],
      details: [
        ...cards.map((row) => ({
          label: nameOf(row),
          value: [textOf(row.side) ?? textOf(row.direction), num(row.score) != null ? `점수 ${num(row.score)}` : null].filter(Boolean).join(' · ') || '신호 근거 없음',
        })),
        ...byFunding.map((row) => ({ label: nameOf(row), value: `펀딩 ${pctText(num(row.fundingRatePercent))} · ${pctText(num(row.changePercent))}` })),
        ...byValue.map((row) => {
          const pos = rangePosition(row);
          return {
            label: nameOf(row),
            value: [
              `거래대금 ${moneyText(num(row.tradingValue24h))}`,
              pos != null ? `24h 범위 ${pos.toFixed(0)}%` : null,
            ].filter(Boolean).join(' · '),
          };
        }),
      ].slice(0, 5),
      asOf: stamp(tickers?.updatedAt) ?? stamp(scanner?.generatedAt),
    };
  }

  // 공시 — 대표 종목의 최신 공시를 주기적으로 모은다(제목 누르면 원문).
  if (id === 'disclosure') {
    const target = await topKrTarget(signal);
    if (!target) return UNKNOWN;
    return buildDisclosureState(target, signal);
  }

  // 뉴스 — 대표 종목 관련 최신 뉴스(제목 누르면 원문).
  if (id === 'news') {
    const target = await topKrTarget(signal);
    if (!target) return UNKNOWN;
    return buildNewsState(target, signal);
  }

  // 차트분석 — 확정봉으로 추세·RSI·ATR·거래량 배수를 계산한다.
  if (id === 'chartA') {
    const target = await topKrTarget(signal);
    if (!target) return UNKNOWN;
    return buildChartState(target, signal, 'KR');
  }

  // 리스크 — 자동매매 안전게이트.
  if (id === 'risk') {
    const body = await readJson('/api/trade-automation/safety-gate', signal, 4000);
    if (!body) {
      return {
        status: '안전 점검 지연',
        tone: 'warn',
        metrics: [
          { label: '안전 점검', value: '점검 중', tone: 'warn' },
          { label: '자동매매', value: '대기' },
        ],
        details: [
          { label: '안내', value: '잠시 후 자동매매 화면에서 다시 확인하세요.' },
          { label: '근거', value: '안전 점검 지연' },
        ],
        asOf: null,
      };
    }
    const blocked = body.blocked === true;
    const enabled = body.automaticEnabled === true;
    const overall = textOf(body.overall) ?? UNKNOWN_TEXT;
    // 차단은 '고장'이 아니라 '안전게이트가 설계대로 동작 중'이라는 뜻이다.
    // 빨간 오류로 칠하면 대표가 장애로 오해하고, 게이트를 급히 열게 된다.
    // 서버 계약: blockedReasons: [{ code, label, scope, severity }]
    // 같은 사유가 시장별(국내·해외)로 중복돼 온다 — 중복을 지워 한 줄로 보여준다.
    const reasons = Array.isArray(body.blockedReasons)
      ? [...new Set((body.blockedReasons as Array<Record<string, unknown>>)
        .map((row) => textOf(row.label) ?? textOf(row.code))
        .filter((row): row is string => Boolean(row)))]
      : [];
    const overallKo = statusKo(overall) ?? overall;
    return {
      status: blocked ? `자동주문 차단(안전) · ${overallKo}` : `주문 가능 · ${overallKo}`,
      tone: blocked ? 'warn' : 'ok',
      metrics: [
        { label: '안전게이트', value: overallKo },
        { label: '자동주문', value: blocked ? '차단' : '허용', tone: blocked ? 'warn' : 'ok' },
        { label: '자동매매', value: enabled ? '가동' : '대기', tone: enabled ? 'ok' : 'idle' },
      ],
      details: [
        {
          label: '판정',
          value: blocked
            ? '정상 동작: 안전게이트가 실주문을 막고 있습니다. 개방은 대표 승인 후 별도 절차로만 합니다.'
            : '주문 가능 상태입니다. 실거래 스위치는 별도입니다.',
        },
        { label: '사유', value: reasons.length ? reasons.slice(0, 3).join(' · ') : '사유 미제공(서버 응답)' },
        { label: '근거', value: '자동매매 안전 점검 결과' },
      ],
      asOf: stamp(body.checkedAt) ?? stamp(body.asOf) ?? stamp(new Date().toISOString()),
    };
  }

  // 이벤트 — 공시·뉴스·지수·시세 변동을 한 목록으로 모은다.
  // /api/market/alerts 는 상장목록 공급자가 죽으면 200 + 빈 배열을 준다. 그 값만 믿으면 화면이
  // '알림 없음'으로 굳는다(공급자 실패를 0건으로 착각). 실제로 응답이 오는 소스(지수·공시·뉴스)를
  // 함께 읽어 채우고, 넷 다 실패하면 '알림 없음'이 아니라 '조회 실패'로 적는다. 값은 서버 응답만 쓴다.
  if (id === 'events') {
    // 대표 종목 조회(후보 1순위 → 테마 → 거래대금)를 다른 소스와 동시에 시작한다.
    // 순차로 기다리면 이 카드만 12초 넘게 '조회 중'으로 남았다.
    const targetTask = topKrTarget(signal).then(async (target) => {
      if (!target) return { disclosures: null as Record<string, unknown> | null, news: null as Record<string, unknown> | null };
      const [disclosures, news] = await Promise.all([
        readJson(`/api/stocks/${target.ticker}/disclosures`, signal, 12000),
        readJson(`/api/stocks/${target.ticker}/news`, signal, 12000),
      ]);
      return { disclosures, news };
    }).catch(() => ({ disclosures: null, news: null }));
    const [firstAlertBody, summary, targetBodies, firstMoverBody] = await Promise.all([
      readJson('/api/market/alerts?market=KR', signal, 12000),
      readJson('/api/market/summary', signal, 12000),
      targetTask,
      // 상장목록 공급자가 간헐 실패하면 /api/market/alerts 가 빈 배열을 준다(확인됨: 같은 화면에서 18건/0건이
      // 번갈아 나왔다). 그때는 등락률 상위(movers)를 같은 '시세 변동' 소스로 쓴다. 값은 서버 응답만 쓴다.
      readJson('/api/market/movers?market=KR', signal, 12000),
    ]);
    const disclosureBody = targetBodies.disclosures;
    const newsBody = targetBodies.news;

    // 알림 공급자는 200 + 빈 배열로 실패를 숨긴다(확인됨: 같은 화면에서 18건/0건이 번갈아 나왔다).
    // 실패(null)만 재시도하면 빈 배열은 영원히 0건이므로, 1.5초 뒤 한 번 더 실제 알림을 요청한다.
    let alertBody = firstAlertBody;
    let moverBody = firstMoverBody;
    if (rowsOf(alertBody?.alerts).length === 0) {
      await sleep(1_500);
      const retried = await readJson('/api/market/alerts?market=KR', signal, 12000, { fresh: true });
      if (retried) alertBody = retried;
    }
    // 알림이 끝내 비면 대체 소스(시세 변동)도 한 번 더 시도한다 — 두 번째는 서버 캐시로 빠르다.
    if (rowsOf(alertBody?.alerts).length === 0 && rowsOf(moverBody?.popular).length === 0) {
      await sleep(1_000);
      const retried = await readJson('/api/market/movers?market=KR', signal, 12000, { fresh: true });
      if (retried) moverBody = retried;
    }

    type AlertRow = { label: string; value: string; href?: string; high: boolean; at: string | null };
    const rows: AlertRow[] = [];
    let sourcesOk = 0;
    // 알림 공급자가 비면 시세 변동으로 채운다 — 화면에 '실제 알림이 아니다'를 명시하기 위한 플래그.
    let moversUsed = false;

    const alerts = rowsOf(alertBody?.alerts);
    if (alerts.length) sourcesOk += 1;
    for (const row of alerts.slice(0, 8)) {
      rows.push({
        label: '알림',
        value: textOf(row.title) ?? UNKNOWN_TEXT,
        high: textOf(row.importance) === 'high',
        at: stamp(row.time),
      });
    }

    const items = rowsOf(summary?.items);
    if (items.length) sourcesOk += 1;
    for (const row of items) {
      const key = textOf(row.key)?.toLowerCase();
      if (key !== 'kospi' && key !== 'kosdaq' && key !== 'nasdaq') continue;
      const change = num(row.changePercent);
      if (row.ok !== true || change == null) continue;
      rows.push({
        label: '지수',
        value: `${textOf(row.label) ?? key.toUpperCase()} ${change >= 0 ? '상승' : '하락'} ${Math.abs(change).toFixed(2)}%`,
        high: Math.abs(change) >= 1,
        at: stamp(summary?.updatedAt),
      });
    }

    const disclosures = rowsOf(disclosureBody?.items);
    if (disclosures.length) sourcesOk += 1;
    for (const row of disclosures.slice(0, 4)) {
      rows.push({
        label: '공시',
        value: (textOf(row.report) ?? textOf(row.title) ?? UNKNOWN_TEXT).replace(/\s+/gu, ' ').trim(),
        href: textOf(row.url) ?? undefined,
        high: Array.isArray(row.materialEventLabels) && row.materialEventLabels.length > 0,
        at: stamp(row.publishedAt) ?? stamp(row.date),
      });
    }

    const news = rowsOf(newsBody?.items);
    if (news.length) sourcesOk += 1;
    for (const row of news.slice(0, 3)) {
      rows.push({
        label: '뉴스',
        value: textOf(row.title) ?? UNKNOWN_TEXT,
        href: textOf(row.url) ?? textOf(row.link) ?? undefined,
        high: false,
        at: stamp(row.publishedAt) ?? stamp(row.date),
      });
    }

    const moverPool = [
      ...rowsOf(moverBody?.gainers),
      ...rowsOf(moverBody?.losers),
      ...rowsOf(moverBody?.popular),
    ];
    if (moverPool.length) sourcesOk += 1;
    // 같은 종목이 여러 목록에 중복된다 — 티커로 한 번만. 값은 서버 응답만 쓴다.
    const seenMoverTickers = new Set<string>();
    let moverAdded = 0;
    for (const row of moverPool) {
      if (moverAdded >= 4) break;
      const tickerOf = textOf(row.ticker);
      const change = num(row.changePercent);
      if (!tickerOf || change == null || seenMoverTickers.has(tickerOf)) continue;
      seenMoverTickers.add(tickerOf);
      const name = textOf(row.name) ?? tickerOf;
      rows.push({
        label: '시세 변동',
        value: `${name} ${change >= 0 ? '▲' : '▼'} ${Math.abs(change).toFixed(2)}%`,
        high: Math.abs(change) >= 5,
        at: stamp(moverBody?.updatedAt),
      });
      moverAdded += 1;
    }
    if (moverAdded > 0) moversUsed = true;

    if (!rows.length) {
      // 화면에는 API 주소·기술 용어를 쓰지 않는다. 사용자는 원인 대신 '다음 행동'만 알면 된다.
      return {
        status: '일시적인 연결 지연이 발생했습니다',
        tone: 'idle',
        metrics: [
          { label: '상태', value: '잠시 후 다시 시도', tone: 'idle' },
        ],
        details: [
          { label: '안내', value: '현재 시장 데이터를 불러오지 못했습니다. 잠시 후 [다시 조회] 버튼을 눌러주세요.' },
        ],
        asOf: null,
      };
    }

    const highRows = rows.filter((row) => row.high);
    const latest = rows.map((row) => row.at).filter((value): value is string => !!value).sort().reverse()[0] ?? null;
    const sortedRows = [...rows].sort((a, b) => Number(b.high) - Number(a.high));
    const alertCount = rows.filter((row) => row.label === '알림').length;
    const moverRows = rows.filter((row) => row.label === '시세 변동');
    // 대체 소스(시세 변동)로 채운 경우, 상세 목록이 5줄에서 잘려 라벨이 화면에서 사라지지 않도록
    // 시세 변동 줄을 앞에 배치한다(중요 알림 뒤로 밀려 라벨이 안 보이던 문제).
    const orderedRows = moversUsed
      ? [...moverRows.slice(0, 2), ...sortedRows.filter((row) => row.label !== '시세 변동')]
      : sortedRows;
    return {
      status: moversUsed
        ? `알림 ${alertCount}건 · 시세 변동 ${moverRows.length}건`
        : `알림 ${alertCount}건 · 지표 ${rows.length - alertCount}건 · 중요 ${highRows.length}건`,
      tone: highRows.length ? 'warn' : 'ok',
      badge: moversUsed ? '시세 변동' : undefined,
      metrics: [
        { label: '전체', value: `${rows.length}건` },
        { label: '중요', value: `${highRows.length}건`, tone: highRows.length ? 'warn' : 'ok' },
        { label: '수집', value: `${sourcesOk}/5`, tone: sourcesOk >= 2 ? 'ok' : 'warn' },
      ],
      details: [
        ...(moversUsed
          ? [{ label: '안내', value: "현재 뉴스 알림이 지연되어, 대신 '실시간 시세 변동'을 보여드립니다." }]
          : []),
        ...orderedRows.slice(0, 5).map((row) => ({ label: row.label, value: row.value, href: row.href })),
      ],
      asOf: latest,
    };
  }

  // 데이터 품질 — 지표 응답 성공/실패.
  if (id === 'quality') {
    const body = await readJson('/api/market/summary', signal);
    if (!body) return UNKNOWN;
    const items = rowsOf(body.items);
    if (!items.length) return UNKNOWN;
    const okRows = items.filter((row) => row.ok === true);
    const failed = items.filter((row) => row.ok !== true);
    return {
      status: `정상 ${okRows.length}/${items.length} · 확인 대기 ${failed.length}`,
      tone: failed.length ? (okRows.length ? 'warn' : 'error') : 'ok',
      metrics: [
        { label: '정상', value: `${okRows.length}개`, tone: 'ok' },
        { label: '확인 대기', value: `${failed.length}개`, tone: failed.length ? 'warn' : 'ok' },
        { label: '기준', value: stamp(body.updatedAt) ?? UNKNOWN_TEXT },
      ],
      details: (failed.length ? failed : okRows).slice(0, 5).map((row) => ({
        label: textOf(row.label) ?? textOf(row.key) ?? '시장 항목',
        value: row.ok === true
          ? `${num(row.price) != null ? num(row.price) : UNKNOWN_TEXT}${num(row.changePercent) != null ? ` (${num(row.changePercent)}%)` : ''}`
          : '아직 값이 없습니다',
      })),
      asOf: stamp(body.updatedAt),
    };
  }

  // AI 연구 — 연구 파이프라인 결과(질문이 아니라 결과/상태).
  if (id === 'research') {
    const body = await readJson('/api/research/overview', signal);
    if (!body) return UNKNOWN;
    const state = (body.state ?? {}) as Record<string, unknown>;
    const research = (body.research ?? {}) as Record<string, unknown>;
    const cycles = rowsOf(research.cycles);
    if (state.present !== true && !cycles.length) {
      return {
        status: '연구 기록 없음',
        tone: 'idle',
        metrics: [{ label: '기록', value: '없음' }],
        details: [{ label: '안내', value: '아직 저장된 연구 결과가 없습니다.' }],
        asOf: null,
      };
    }
    // 런타임이 멈춘 경우(사이클 누락)는 "확인 중"이 아니라 "정지"다.
    // 자동 연구 크론이 PAUSED 인 동안 화면이 영원히 '확인 중'으로 보이면 운영자가 원인을 알 수 없다.
    const liveness = (state.runtimeLiveness ?? {}) as Record<string, unknown>;
    const missed = num(liveness.missedCycles);
    const staleRuntime = liveness.stale === true || (missed != null && missed > 0);
    const factory = (body.factory ?? {}) as Record<string, unknown>;
    const blocker = RESEARCH_BLOCKER_COPY[textOf(factory.firstZero) ?? ''] ?? null;
    const blockedCount = num(research.blockedDataTasks) ?? 0;
    const failedCount = num(research.failedTasks) ?? 0;
    const statusKoText = statusKo(textOf(research.status)) ?? UNKNOWN_TEXT;
    // 'attention' 같은 원인 코드를 그대로 쓰지 않는다. 막힌 이유(정책 승인 대기 등)를 한 줄로 적는다.
    const normalStatus = blocker
      ? `연구 점검 필요 · ${blocker}`
      : num(research.blockedDataTasks) || failedCount
        ? `연구 ${statusKoText} · 보류 ${blockedCount} · 실패 ${failedCount}`
        : `연구 ${statusKoText} · 사이클 ${cycles.length}회`;
    return {
      status: staleRuntime
        ? `자동 연구 정지 · 마지막 사이클 ${stamp(state.latestCycleAt) ?? UNKNOWN_TEXT}${missed ? ` · ${missed}사이클 누락` : ''}`
        : normalStatus,
      tone: staleRuntime ? 'warn' : (statusKoText === '정상' && !blocker && !blockedCount && !failedCount) ? 'ok' : 'warn',
      metrics: [
        { label: '연구 상태', value: staleRuntime ? '정지(사이클 누락)' : statusKoText, tone: staleRuntime || statusKoText !== '정상' ? 'warn' : 'ok' },
        { label: blocker ? '막힌 이유' : '최근 사이클', value: blocker ?? stamp(state.latestCycleAt) ?? UNKNOWN_TEXT, tone: blocker ? 'warn' : undefined },
        { label: '보류/실패', value: `${blockedCount} / ${failedCount}`, tone: blockedCount || failedCount ? 'warn' : 'ok' },
      ],
      details: [
        ...(blocker ? [{ label: '다음 조치', value: `${blocker} — 이 항목이 해소되면 연구 사이클이 재개됩니다.`, tone: 'warn' as const }] : []),
        ...cycles.slice(0, 4).map((row) => ({
          label: textOf(row.profile) ?? '사이클',
          value: [
            statusKo(textOf(row.status)) ?? UNKNOWN_TEXT,
            `성공 ${num(row.successCount) ?? 0}`,
            `보류 ${num(row.blockedDataCount) ?? 0}`,
            num(row.failedCount) ? `실패 ${num(row.failedCount)}` : null,
            stamp(row.generatedAt ?? row.cycleAt ?? row.completedAt) ?? '시각 미상',
          ].filter(Boolean).join(' · '),
        })),
      ],
      asOf: stamp(body.generatedAt),
    };
  }

  // 전략 — 전략 연구·검증 진행 상황(/api/research/overview).
  // 예전에는 tauric 질문 답변 기록을 읽어 '비트코인을 한 문장으로 설명해줘' 같은 시험 질문이
  // 전략 기록처럼 보였다(2026-12-22 대표 지적). 실제 검증 진행(사이클·paper 표본·수익 증명)을 쓴다.
  if (id === 'strategy') {
    const body = await readJson('/api/research/overview', signal);
    if (!body) return UNKNOWN;
    const research = (body.research ?? {}) as Record<string, unknown>;
    const paper = (body.paper ?? {}) as Record<string, unknown>;
    const runtime = (paper.runtime ?? {}) as Record<string, unknown>;
    const ledger = (paper.ledger ?? {}) as Record<string, unknown>;
    const profitability = (body.profitability ?? {}) as Record<string, unknown>;
    const factory = (body.factory ?? {}) as Record<string, unknown>;
    const cycles = rowsOf(research.cycles);
    const lanes = rowsOf(runtime.lanes);
    if (!cycles.length && !lanes.length) return UNKNOWN;
    const sampleCount = num(ledger.sampleCount) ?? 0;
    const proven = profitability.proven === true;
    const blockedLanes = lanes
      .filter((row) => textOf(row.status) === 'BLOCKED_DATA')
      .map((row) => textOf(row.market))
      .filter((row): row is string => Boolean(row));
    const blocker = RESEARCH_BLOCKER_COPY[textOf(factory.firstZero) ?? ''] ?? null;
    return {
      status: sampleCount > 0
        ? `paper 표본 ${sampleCount}건 · 수익 ${proven ? '증명됨' : '미증명'}`
        : 'paper 표본 0건 · 검증 진행 중',
      tone: proven ? 'ok' : 'warn',
      metrics: [
        { label: '연구 사이클', value: `${cycles.length}회` },
        { label: 'paper 표본', value: `${sampleCount}건`, tone: sampleCount > 0 ? 'ok' : 'idle' },
        { label: '수익 증명', value: proven ? '증명됨' : '미증명', tone: proven ? 'ok' : 'warn' },
      ],
      details: [
        ...(blocker ? [{ label: '다음 조치', value: `${blocker} — 해소되면 전진 검증이 시작됩니다.`, tone: 'warn' as const }] : []),
        ...(blockedLanes.length ? [{ label: '데이터 보류 시장', value: blockedLanes.join(' · '), tone: 'warn' as const }] : []),
        ...cycles.slice(0, 3).map((row) => ({
          label: textOf(row.profile) ?? '사이클',
          value: `${statusKo(textOf(row.status)) ?? UNKNOWN_TEXT} · ${stamp(row.generatedAt ?? row.cycleAt) ?? '시각 미상'}`,
        })),
      ],
      asOf: stamp(body.generatedAt),
    };
  }

  // 머신러닝 — 실제 학습 기록(/api/research/ml/models)만 보여준다.
  // 기록이 없으면 '학습 기록 없음'이고, 검증 표본이 모자란 모델은 INSUFFICIENT 그대로 적는다.
  if (id === 'ml') {
    const body = await readJson('/api/research/ml/models', signal) as
      | {
        models?: Array<Record<string, unknown>>;
        shadowReady?: unknown;
        rejected?: unknown;
        insufficient?: unknown;
        latestAt?: unknown;
        withBacktest?: unknown;
        observationOnly?: unknown;
        noEdge?: unknown;
        costDominated?: unknown;
        profitableProven?: unknown;
        bestBacktest?: Record<string, unknown> | null;
      }
      | null;
    const models = Array.isArray(body?.models) ? body.models : [];
    if (!body || !models.length) {
      return {
        status: '학습 기록 없음',
        tone: 'idle',
        metrics: [
          { label: '모델', value: '0건', tone: 'idle' },
          { label: '검증', value: '기록 없음', tone: 'idle' },
        ],
        details: [
          { label: '안내', value: '실제 봉으로 학습을 실행하면 이 자리에 검증 결과가 쌓입니다.' },
          { label: '주문 반영', value: '아니오' },
        ],
        asOf: null,
      };
    }
    const best = models[0];
    const aucText = (value: unknown): string => {
      const parsed = num(value);
      return parsed == null ? '—' : parsed.toFixed(3);
    };
    const ready = num(body.shadowReady) ?? 0;
    const withBacktest = num(body.withBacktest) ?? 0;
    const bestBacktest = body.bestBacktest ?? null;
    const backtestLine = (() => {
      if (!bestBacktest) return '아직 없음 (학습만 됨 · 비용 백테스트 미실행)';
      const trades = num(bestBacktest.trades);
      const expectancy = num(bestBacktest.expectancyPct);
      const pf = num(bestBacktest.profitFactor);
      const mdd = num(bestBacktest.maxDrawdownPct);
      return [
        `${textOf(bestBacktest.market) ?? '—'} ${textOf(bestBacktest.symbol) ?? '—'} ${textOf(bestBacktest.timeframe) ?? '—'} ${textOf(bestBacktest.direction) === 'short' ? '숏' : '롱'}`,
        `${trades ?? 0}건`,
        `순기대 ${expectancy == null ? '—' : `${expectancy.toFixed(3)}%`}`,
        `PF ${pf == null ? '—' : pf.toFixed(2)}`,
        `MDD ${mdd == null ? '—' : `${mdd.toFixed(2)}%`}`,
        textOf(bestBacktest.verdict) ?? '판정 없음',
        Boolean(bestBacktest.costApproved) ? '비용표 승인' : '비용표 미승인(관측값)',
      ].join(' · ');
    })();
    const calibrationLine = (() => {
      const calibration = (best?.calibration ?? null) as Record<string, unknown> | null;
      if (!calibration) return '판정 불가(표본 부족)';
      const before = (calibration.before ?? {}) as Record<string, unknown>;
      const after = (calibration.after ?? {}) as Record<string, unknown>;
      const beforeEce = num(before.ece);
      const afterEce = num(after.ece);
      const temperature = num(calibration.temperature);
      if (beforeEce == null || afterEce == null) return '판정 불가(구간 부족)';
      return `ECE ${beforeEce.toFixed(3)} → ${afterEce.toFixed(3)} (${afterEce <= beforeEce ? '개선' : '개선 없음'}, T=${temperature ?? 1})`;
    })();
    return {
      status: `모델 ${models.length}개 · 검증통과 ${ready}건 · 백테스트 ${withBacktest}건 · 수익증명 0건`,
      tone: ready > 0 ? 'ok' : 'warn',
      metrics: [
        { label: '모델', value: `${models.length}개`, tone: 'ok' },
        { label: '검증통과', value: `${ready}건`, tone: ready > 0 ? 'ok' : 'idle' },
        { label: '백테스트', value: `${withBacktest}건`, tone: withBacktest > 0 ? 'ok' : 'idle' },
        { label: '최고 OOS AUC', value: aucText(best?.pooledAuc) },
      ],
      // 화면은 상세 행을 일부만 보여준다. 가장 중요한 것(오늘 후보·수익 증명)을 앞에 둔다.
      // 카드 상세는 5줄 제한이 있어, 결정에 직접 쓰이는 5개만 남기고 나머지는 같은 줄에 붙인다.
      details: [
        { label: '오늘의 관측 후보', value: await mlCandidateLine() },
        { label: '관측 원장(4시장)', value: await mlLedgerLine() },
        { label: '승격 준비도', value: `${await mlPromotionLine()} / ${await mlPaperShort()}` },
        { label: '횡단면·메타 검증', value: `${await mlValidationLine()} / ${await mlPboShort()}` },
        { label: '공시 이벤트 검증', value: await mlEventStudyLine() },
        { label: '수익 증명', value: `0건 — 관측 ${num(body.observationOnly) ?? 0} · 비용초과 ${num(body.costDominated) ?? 0} · 엣지없음 ${num(body.noEdge) ?? 0} (백테스트는 승격 근거가 아닙니다)` },
        { label: 'OOS 백테스트', value: backtestLine },
        { label: '확률 보정', value: calibrationLine },
        ...models.slice(0, 2).map((model) => ({
          label: `${textOf(model.market) ?? '—'} ${textOf(model.symbol) ?? '—'} ${textOf(model.timeframe) ?? '—'}${textOf(model.direction) === 'short' ? ' 숏' : ''}`,
          value: `${textOf(model.verdict) ?? '판정 없음'} · AUC ${aucText(model.pooledAuc)} · lift ${aucText(model.liftTop10)}`,
        })),
        { label: '주문 반영', value: '아니오 (ML은 후보 순위일 뿐)' },
      ],
      asOf: stamp(body.latestAt),
    };
  }

  return UNKNOWN;
}

type KrTarget = { ticker: string; name: string };

/**
 * 시장별 대표 종목 — 오늘 매수 근거 1순위(4시장 공통 계산). 종목명도 함께 준다.
 * 국내는 후보가 비면 테마 상위 → 거래대금 상위 → 대표 종목(삼성전자) 순으로 내려간다.
 */
async function focusTarget(lane: 'KR' | 'US', signal: AbortSignal): Promise<KrTarget | null> {
  const picks = await readJson(`/api/research/picks?lane=${lane}&limit=1`, signal, 8000);
  const topPick = rowsOf(picks?.picks)[0];
  const pickTicker = textOf(topPick?.ticker);
  if (picks?.dataStatus === 'ok' && pickTicker) {
    return { ticker: pickTicker, name: shortName(textOf(topPick?.name) ?? pickTicker) };
  }
  if (lane === 'US') return null;
  const [themes, movers] = await Promise.all([
    readJson('/api/market/themes?market=KR', signal),
    readJson('/api/market/movers?market=KR', signal),
  ]);
  const fromTheme = themeStocks(themes)[0];
  const themeTicker = textOf(fromTheme?.ticker);
  if (themeTicker) return { ticker: themeTicker, name: textOf(fromTheme?.name) ?? themeTicker };
  const popular = rowsOf(movers?.popular)[0];
  const popTicker = textOf(popular?.ticker);
  if (popTicker) return { ticker: popTicker, name: textOf(popular?.name) ?? popTicker };
  // 응답까지 비면 대표 종목(삼성전자)으로 고정한다(빈 화면 대신 실제 시세를 읽는다).
  return { ticker: '005930', name: '삼성전자' };
}

async function topKrTarget(signal: AbortSignal): Promise<KrTarget | null> {
  return focusTarget('KR', signal);
}

function krTargetLabel(target: KrTarget): string {
  return target.name && target.name !== target.ticker ? `${target.name}(${target.ticker})` : target.ticker;
}

function closeOf(row: Record<string, unknown>): number | null {
  return num(row.c) ?? num(row.close) ?? num(row.closePrice);
}
function highOf(row: Record<string, unknown>): number | null {
  return num(row.h) ?? num(row.high);
}
function lowOf(row: Record<string, unknown>): number | null {
  return num(row.l) ?? num(row.low);
}
function volumeOf(row: Record<string, unknown>): number | null {
  return num(row.v) ?? num(row.volume);
}

/** RSI(14) — 확정봉 종가만 쓰고 Wilder 평활(엔진과 동일 규칙). */
function rsi(closes: number[], period = 14): number | null {
  return wilderRsi(closes, period);
}

/** ATR(14) — 가격 대비 변동성(%). */
function atrPercent(rows: Array<Record<string, unknown>>, period = 14): number | null {
  if (rows.length < period + 1) return null;
  const trs: number[] = [];
  for (let i = rows.length - period; i < rows.length; i += 1) {
    const high = highOf(rows[i]);
    const low = lowOf(rows[i]);
    const prevClose = closeOf(rows[i - 1]);
    if (high == null || low == null || prevClose == null) continue;
    trs.push(Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose)));
  }
  if (!trs.length) return null;
  const atr = trs.reduce((sum, value) => sum + value, 0) / trs.length;
  const last = closeOf(rows[rows.length - 1]);
  if (!last || last <= 0) return null;
  return (atr / last) * 100;
}

/** 최근 5봉 평균 거래량 대비 배수. */
function volumeMultiple(rows: Array<Record<string, unknown>>): number | null {
  const vols = rows.slice(-21, -1).map(volumeOf).filter((value): value is number => value != null && value > 0);
  const last = volumeOf(rows[rows.length - 1]);
  if (!vols.length || last == null) return null;
  const avg = vols.reduce((sum, value) => sum + value, 0) / vols.length;
  return avg > 0 ? last / avg : null;
}


/** ML 관측 후보 한 줄 — 4시장 전부. 주문 지시가 아니라는 문구를 항상 붙인다. */
async function mlCandidateLine(): Promise<string> {
  const lanes = ['KR', 'US', 'SPOT', 'FUTURES'] as const;
  const signal = new AbortController().signal;
  const results = await Promise.all(lanes.map(async (lane) => {
    const body = await readJson(`/api/research/ml/candidates?lane=${lane}`, signal, 6000) as
      | { candidates?: Array<Record<string, unknown>>; avoided?: Array<Record<string, unknown>>; note?: unknown }
      | null;
    return {
      lane,
      rows: Array.isArray(body?.candidates) ? body.candidates : [],
      blockedRows: Array.isArray(body?.avoided) ? body.avoided : [],
      note: body?.note,
    };
  }));
  const hits = results.flatMap(({ lane, rows }) => rows.slice(0, 2).map((row) => {
    const probability = num(row.probability);
    const direction = textOf(row.direction) === 'short' ? '숏' : '롱';
    return `${lane} ${textOf(row.symbol) ?? '—'} ${direction} ${probability == null ? '' : probability.toFixed(3)}`;
  }));
  const blocked = results.flatMap(({ lane, blockedRows }) => blockedRows.slice(0, 1).map((row) => {
    const type = textOf(row.disclosureType) ?? 'OTHER';
    return `${lane} ${textOf(row.symbol) ?? '—'} ${type}`;
  }));
  const blockedText = blocked.length ? ` · 공시회피로 진입차단: ${blocked.join(', ')}` : '';
  const missing = results.filter(({ rows }) => rows.length === 0).map(({ lane }) => lane);
  if (!hits.length) {
    return blocked.length
      ? `4시장 임계값 통과분 전부 공시 회피(신규 진입 금지)${blockedText} (주문 지시 아님)`
      : '4시장 임계값 통과 0건 (억지 추천 안 함 · 주문 지시 아님)';
  }
  const suffix = missing.length ? ` · 후보 0건: ${missing.join('·')}` : '';
  return `${hits.join(' / ')} (관측용 · 주문 지시 아님)${suffix}${blockedText}`;
}

/** 횡단면(상위 K 담기)·메타 필터 검증 한 줄 — 저장된 관측 결과만 읽는다. */
async function mlValidationLine(): Promise<string> {
  const signal = new AbortController().signal;
  const [cross, meta] = await Promise.all([
    readJson('/api/research/ml/cross-section', signal, 6000) as Promise<Record<string, unknown> | null>,
    readJson('/api/research/ml/meta-filter', signal, 6000) as Promise<Record<string, unknown> | null>,
  ]);
  const parts: string[] = [];
  if (cross) {
    const verdict = textOf(cross.verdict) ?? '판정 없음';
    const alpha = num(cross.alphaPct);
    const avg = num(cross.avgNetPct);
    const bench = num(cross.benchmarkAvgPct);
    const sharpe = num(cross.sharpe);
    const days = num(cross.days);
    if (days == null || days === 0) {
      parts.push(`횡단면: ${verdict} (평가 0회)`);
    } else {
      parts.push(`횡단면 ${days}회 · 건당 ${avg == null ? '—' : `${avg > 0 ? '+' : ''}${avg.toFixed(3)}%`} · 벤치 ${bench == null ? '—' : `${bench.toFixed(3)}%`} · 알파 ${alpha == null ? '—' : `${alpha > 0 ? '+' : ''}${alpha.toFixed(3)}%`} · 샤프 ${sharpe == null ? '—' : sharpe.toFixed(2)} · ${verdict}`);
    }
  } else {
    parts.push('횡단면: 기록 없음');
  }
  if (meta) {
    const verdict = textOf(meta.verdict) ?? '판정 없음';
    const base = num(meta.basePrecision);
    const after = num(meta.metaPrecision);
    const trades = num(meta.metaTrades);
    if (base == null) {
      parts.push(`메타: ${verdict}`);
    } else {
      parts.push(`메타 정밀도 ${(base * 100).toFixed(1)}% → ${after == null ? '—' : `${(after * 100).toFixed(1)}%`} (${trades ?? 0}건) · ${verdict}`);
    }
  } else {
    parts.push('메타: 기록 없음');
  }
  return parts.join(' / ');
}

/** PBO 한 줄 — 변형 선택이 평가 구간에서도 유지되는지(과최적화 확률). */
async function mlPboLine(): Promise<string> {
  const body = await readJson('/api/research/ml/pbo', new AbortController().signal, 6000) as
    | { pbo?: Record<string, unknown> | null; note?: unknown }
    | null;
  if (!body) return '확인 불가(응답 없음)';
  const pbo = (body.pbo ?? null) as Record<string, unknown> | null;
  if (!pbo) return '아직 스윕 기록 없음 (6시간 검증이 실행되면 쌓입니다)';
  const value = num(pbo.pbo);
  const verdict = textOf(pbo.verdict) ?? '판정 없음';
  const variants = num(pbo.strategies);
  const samples = num(pbo.commonSamples) ?? num(pbo.samples);
  const median = num(pbo.medianOosRank);
  if (value == null) return `${verdict} — 계산 불가(변형·표본 부족)`;
  return `PBO ${(value * 100).toFixed(0)}% · ${verdict} · 변형 ${variants ?? 0}개 · 공통표본 ${samples ?? 0}개 · 중위 OOS순위 ${median == null ? '—' : median.toFixed(2)}`;
}

/**
 * 공시 이벤트 한 줄 — 유형별 초과수익(대조군 대비, 중첩 제거).
 * 여기서 나오는 신호는 전부 '회피'(사지 말 것)다. 매수 신호로 쓰지 않는다.
 */
async function mlEventStudyLine(): Promise<string> {
  const signal = new AbortController().signal;
  const [body, magnitude] = await Promise.all([
    readJson('/api/research/ml/event-study', signal, 6000) as Promise<
      { buckets?: Array<Record<string, unknown>>; dedupe?: unknown; market?: unknown; note?: unknown } | null
    >,
    readJson('/api/research/ml/event-magnitude', signal, 6000) as Promise<
      { buckets?: Array<Record<string, unknown>> } | null
    >,
  ]);
  if (!body) return '확인 불가(응답 없음)';
  const buckets = Array.isArray(body.buckets) ? body.buckets : [];
  if (!buckets.length) return '기록 없음 (6시간 검증이 실행되면 쌓입니다)';
  const TYPE_LABEL: Record<string, string> = {
    CAPITAL_RAISE: '유상증자·CB',
    EARNINGS: '실적공시',
    BUYBACK: '자사주',
    OWNERSHIP: '지분공시',
    MATERIAL: '주요사항',
    LEGAL: '소송·제재',
    OTHER: '기타',
  };
  type Row = { type: string; horizon: number; samples: number; excess: number; t: number };
  const rows: Row[] = [];
  for (const bucket of buckets) {
    const type = textOf(bucket.type) ?? 'OTHER';
    const horizons = Array.isArray(bucket.horizons) ? bucket.horizons : [];
    for (const entry of horizons) {
      const record = entry as Record<string, unknown>;
      const excess = num(record.excessNetPct);
      const t = num(record.excessTStat);
      const samples = num(record.samples);
      const horizon = num(record.horizon);
      if (excess == null || t == null || horizon == null) continue;
      if ((samples ?? 0) < 30) continue;
      rows.push({ type, horizon, samples: samples ?? 0, excess, t });
    }
  }
  if (!rows.length) return '표본 30건 이상 유형 없음 (판정 보류)';
  // 유의한 회피 신호: 초과수익이 음수이고 |t|>=2.
  // h1(다음 봉)을 먼저 보여준다 — 실제로 행동이 걸리는 지평이고, 같은 유형이 h1·h5 로
  // 중복 표시되면 유형이 몇 개 없는 것처럼 보이기 때문이다.
  const avoidCandidates = rows.filter((row) => row.excess < 0 && Math.abs(row.t) >= 2)
    .sort((a, b) => (a.horizon === 1 ? -1 : b.horizon === 1 ? 1 : 0) || a.excess - b.excess);
  const avoid: Row[] = [];
  const seenTypes = new Set<string>();
  for (const row of avoidCandidates) {
    if (seenTypes.has(row.type)) continue;
    seenTypes.add(row.type);
    avoid.push(row);
    if (avoid.length === 2) break;
  }
  const positive = rows.filter((row) => row.excess > 0 && Math.abs(row.t) >= 2)
    .sort((a, b) => b.excess - a.excess)
    .slice(0, 1);
  const fmt = (row: Row) => `${TYPE_LABEL[row.type] ?? row.type} h${row.horizon} ${row.excess > 0 ? '+' : ''}${row.excess.toFixed(2)}% (t=${row.t.toFixed(2)}, ${row.samples}건)`;
  const parts: string[] = [];
  if (avoid.length) parts.push(`회피 ${avoid.map(fmt).join(' · ')}`);
  if (positive.length) parts.push(`매수후보 ${positive.map(fmt).join(' · ')}`);
  const dedupe = body.dedupe === true ? '중첩제거' : '중첩미제거';
  const market = textOf(body.market) ?? 'KR';
  if (!parts.length) return `${market} ${dedupe} · 유의한 초과수익 없음 (공시만으로 매매 근거 없음)`;
  parts.push('회피는 신규매수 금지용 · 매수 신호 아님');
  // 규모별 대조 — 소형/대형 중 어느 쪽이 더 나쁜지. 표본 20건 미만은 말하지 않는다.
  if (magnitude && Array.isArray(magnitude.buckets)) {
    const pickMagnitude = (typeKey: string): string | null => {
      const bucket = magnitude.buckets?.find((item) => textOf(item.type) === typeKey);
      const horizons = Array.isArray(bucket?.horizons) ? bucket?.horizons as Array<Record<string, unknown>> : [];
      const h1 = horizons.find((row) => num(row.horizon) === 1);
      const samples = num(h1?.samples) ?? 0;
      const excess = num(h1?.excessNetPct);
      const t = num(h1?.excessTStat);
      if (samples < 20 || excess == null || t == null) return null;
      return `${excess > 0 ? '+' : ''}${excess.toFixed(2)}%(t=${t.toFixed(2)}, ${samples}건)`;
    };
    const small = pickMagnitude('CAPITAL_RAISE:SMALL');
    const large = pickMagnitude('CAPITAL_RAISE:LARGE');
    if (small && large) parts.push(`유상증자 규모별 h1 소형 ${small} vs 대형 ${large}`);
  }
  return `${market} ${dedupe} · ${parts.join(' · ')}`;
}

/** 모의 체결 짧은 요약 — 승격 줄에 붙여 쓴다(카드 상세는 줄 수 제한이 있다). */
async function mlPaperShort(): Promise<string> {
  const body = await readJson('/api/research/ml/paper', new AbortController().signal, 6000) as
    | { trades?: unknown; avgNetPct?: unknown } | null;
  if (!body) return '모의 확인 불가';
  const trades = num(body.trades) ?? 0;
  const avg = num(body.avgNetPct);
  return `모의 ${trades}/100건${avg == null ? '' : ` · 건당 ${avg > 0 ? '+' : ''}${avg.toFixed(3)}%`}`;
}

/** PBO 짧은 요약 — 횡단면 줄에 붙인다. */
async function mlPboShort(): Promise<string> {
  const body = await readJson('/api/research/ml/pbo', new AbortController().signal, 6000) as
    | { pbo?: Record<string, unknown> | null } | null;
  const pbo = (body?.pbo ?? null) as Record<string, unknown> | null;
  if (!pbo) return 'PBO 기록 없음';
  const value = num(pbo.pbo);
  const verdict = textOf(pbo.verdict) ?? '판정 없음';
  return value == null ? `PBO ${verdict}` : `PBO ${(value * 100).toFixed(0)}% ${verdict}`;
}

/**
 * 승격 준비도 한 줄 — 실거래로 넘어가려면 무엇이 빠졌는지 보여준다.
 * 이 줄은 '켜졌다/꺼졌다'를 말하지 않는다. 조건 체크리스트만 말한다.
 */
async function mlPromotionLine(): Promise<string> {
  const body = await readJson('/api/research/ml/promotion', new AbortController().signal, 6000) as
    | { verdict?: unknown; checklist?: Array<Record<string, unknown>>; blockingCount?: unknown; nextAction?: unknown }
    | null;
  if (!body) return '확인 불가(응답 없음)';
  const verdict = textOf(body.verdict);
  const checklist = Array.isArray(body.checklist) ? body.checklist : [];
  if (!verdict || !checklist.length) return '기록 없음 (10분 틱이 실행되면 생성됩니다)';
  const blocking = checklist.filter((item) => item.met !== true);
  const head = verdict === 'READY_FOR_OWNER_REVIEW'
    ? '조건 충족 · 대표 검토 단계'
    : `미충족 ${blocking.length}개`;
  const detail = blocking.slice(0, 3).map((item) => `${textOf(item.label) ?? '—'} ${textOf(item.current) ?? ''}`.trim()).join(' · ');
  return `${head}${detail ? ` — ${detail}` : ''} (실주문 아님)`;
}

/**
 * 모의 체결 한 줄 — 관측 원장 결산에 체결률·추가 슬리피지를 적용한 별도 계좌.
 * 주문이 아니며, 차단된 후보는 세지 않는다.
 */
async function mlPaperLine(): Promise<string> {
  const body = await readJson('/api/research/ml/paper', new AbortController().signal, 6000) as
    | {
      trades?: unknown; winRate?: unknown; avgNetPct?: unknown; avgLedgerNetPct?: unknown;
      equityKrw?: unknown; returnPct?: unknown; maxDrawdownPct?: unknown;
      skipped?: Record<string, unknown> | null;
    }
    | null;
  if (!body) return '확인 불가(응답 없음)';
  const paperTrades = num(body.trades) ?? 0;
  const skipped = (body.skipped ?? {}) as Record<string, unknown>;
  const skippedText = `결산 전·차단 건 제외(차단 ${num(skipped.blocked) ?? 0} / 가격없음 ${num(skipped.noPrice) ?? 0})`;
  if (!paperTrades) return `모의 체결 0건 — ${skippedText}`;
  const winRate = num(body.winRate);
  const avg = num(body.avgNetPct);
  const ledgerAvg = num(body.avgLedgerNetPct);
  const equity = num(body.equityKrw);
  const returnPct = num(body.returnPct);
  const mdd = num(body.maxDrawdownPct);
  const pct = (value: number | null) => (value == null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(3)}%`);
  const perf = `승률 ${winRate == null ? '—' : `${(winRate * 100).toFixed(0)}%`} · 건당 ${pct(avg)}${ledgerAvg == null ? '' : ` (원장 ${pct(ledgerAvg)})`}`;
  const account = `모의자본 ${equity == null ? '—' : `${Math.round(equity).toLocaleString('ko-KR')}원`}${returnPct == null ? '' : ` (${pct(returnPct)})`}${mdd == null ? '' : ` · MDD ${mdd.toFixed(2)}%`}`;
  return `${paperTrades}건 · ${perf} / ${account} (주문 아님)`;
}

/** 관측 원장 한 줄 — 10분 틱이 남긴 실제 기록만 읽는다. 결산 전에는 승률을 —로 둔다. */
async function mlLedgerLine(): Promise<string> {
  const body = await readJson('/api/research/ml/ledger', new AbortController().signal, 6000) as
    | {
      totalEntries?: unknown; open?: unknown; closed?: unknown; blocked?: unknown;
      markets?: Record<string, Record<string, unknown>>;
      gate?: Record<string, unknown>;
      disclosure?: Record<string, unknown> | null;
    }
    | null;
  if (!body) return '확인 불가(응답 없음)';
  const total = num(body.totalEntries) ?? 0;
  const open = num(body.open) ?? 0;
  const closed = num(body.closed) ?? 0;
  if (!total) return '아직 기록 0건 (10분 틱이 실행되면 쌓입니다)';
  const perMarket = (['KR', 'US', 'SPOT', 'FUTURES'] as const).map((lane) => {
    const bucket = (body.markets ?? {})[lane] ?? {};
    const weight = num(bucket.avgSizeWeight);
    return `${lane} ${num(bucket.entries) ?? 0}${weight == null ? '' : `(${weight.toFixed(2)})`}`;
  }).join(' · ');
  const closedBuckets = (['KR', 'US', 'SPOT', 'FUTURES'] as const)
    .map((lane) => ({ lane, bucket: (body.markets ?? {})[lane] ?? {} }))
    .filter(({ bucket }) => (num(bucket.closed) ?? 0) > 0);
  const performance = closedBuckets.length
    ? closedBuckets.map(({ lane, bucket }) => {
      const winRate = num(bucket.winRate);
      const avg = num(bucket.avgNetPct);
      return `${lane} 승률 ${winRate == null ? '—' : `${(winRate * 100).toFixed(0)}%`} · 건당 ${avg == null ? '—' : `${avg > 0 ? '+' : ''}${avg.toFixed(3)}%`}`;
    }).join(' / ')
    : '결산 0건 — 승률·기대값 판정 불가';
  const gate = (body.gate ?? null) as Record<string, unknown> | null;
  const gateLabel: Record<string, string> = {
    INSUFFICIENT_SAMPLE: '표본 부족',
    INSUFFICIENT_DAYS: '기간 부족',
    NEGATIVE_EDGE: '엣지 없음',
    UNSTABLE_SEGMENTS: '구간 불안정',
    PROMOTION_READY: '조건 통과(모의 100건·대표 승인 필요)',
  };
  const gateText = gate
    ? ` / 게이트 ${gateLabel[String(gate.verdict)] ?? String(gate.verdict)} (결산 ${num(gate.closed) ?? 0}/${num(gate.requiredClosed) ?? 100} · 경과 ${num(gate.elapsedDays) ?? 0}/${num(gate.requiredDays) ?? 14}일)`
    : '';
  const disclosure = (body.disclosure ?? null) as Record<string, unknown> | null;
  let disclosureText = '';
  if (disclosure) {
    const tagged = num(disclosure.tagged) ?? 0;
    const avoidClosed = num(disclosure.avoidClosed) ?? 0;
    const avoidAvg = num(disclosure.avoidAvgNetPct);
    const cleanClosed = num(disclosure.cleanClosed) ?? 0;
    const cleanAvg = num(disclosure.cleanAvgNetPct);
    if (tagged > 0) {
      disclosureText = (avoidClosed > 0 && cleanClosed > 0)
        ? ` / 공시회피 ${tagged}건(결산 ${avoidClosed}) 건당 ${avoidAvg == null ? '—' : `${avoidAvg > 0 ? '+' : ''}${avoidAvg.toFixed(3)}%`} vs 비회피 ${cleanClosed}건 ${cleanAvg == null ? '—' : `${cleanAvg > 0 ? '+' : ''}${cleanAvg.toFixed(3)}%`}`
        : ` / 공시회피 태그 ${tagged}건 (결산 대기)`;
    }
  }
  const blockedCount = num(body.blocked) ?? 0;
  const blockedText = blockedCount > 0 ? ` · 공시회피 진입차단 ${blockedCount}건` : '';
  return `누적 ${total}건 · 결산 ${closed} · 진행 ${open} · ${perMarket} / ${performance}${gateText}${disclosureText}${blockedText}`;
}

function StatusDot({ tone }: { tone: Tone }) {
  const colour = toneColour(tone);
  return (
    <span
      aria-hidden
      className={tone === 'ok' ? 'px-blink' : undefined}
      style={{ width: 6, height: 6, background: colour, display: 'inline-block', flexShrink: 0 }}
    />
  );
}

/** 로딩 스피너 — 재시도 중에는 문구 대신 이것만 조용히 돈다. */
function Spinner({ size = 10 }: { size?: number }) {
  return (
    <span
      aria-hidden
      data-testid="dept-spinner"
      className="px-spin"
      style={{
        width: size,
        height: size,
        display: 'inline-block',
        flexShrink: 0,
        border: `1.5px solid ${PIXEL.line}`,
        borderTopColor: PIXEL.gold,
        borderRadius: '50%',
      }}
    />
  );
}

export function DepartmentsBoard({ onOpen, title = '부서 현황판' }: { onOpen: (href: string) => void; title?: string }) {
  const [states, setStates] = useState<Partial<Record<RoomId, DeptState>>>({});
  const [openId, setOpenId] = useState<RoomId | null>(null);
  const [retrying, setRetrying] = useState<RoomId | null>(null);

  // 실패한 카드만 다시 읽는다 — 방금 받은 캐시를 비우고 서버를 새로 두드린다(전체 재조회는 하지 않는다).
  const retry = useCallback(async (id: RoomId) => {
    clearDeptCache();
    setRetrying(id);
    const controller = new AbortController();
    try {
      const next = await loadDept(id, controller.signal);
      setStates((current) => ({ ...current, [id]: next }));
    } finally {
      setRetrying(null);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    void (async () => {
      // 14개를 한꺼번에 부르면 공급자 경합으로 늦어진다. 2개씩 순차로 채운다.
      for (let index = 0; index < DEPARTMENTS.length; index += 2) {
        if (index > 0) await new Promise((resolve) => { window.setTimeout(resolve, 300); });
        if (!alive || controller.signal.aborted) return;
        const chunk = DEPARTMENTS.slice(index, index + 2);
        const results = await Promise.all(chunk.map(async (dept) => [dept.id, await loadDept(dept.id, controller.signal)] as const));
        if (!alive || controller.signal.aborted) return;
        setStates((current) => ({ ...current, ...Object.fromEntries(results) }));
      }
    })();
    return () => { alive = false; controller.abort(); };
  }, []);

  const toggle = useCallback((id: RoomId) => {
    setOpenId((current) => (current === id ? null : id));
  }, []);

  return (
    <section
      data-testid="departments-board"
      style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}
    >
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 13, color: PIXEL.text }}>
          {title} <span style={{ color: PIXEL.textMuted, fontSize: 11 }}>7개 부서 · 카드를 누르면 상세가 펼쳐집니다</span>
        </h2>
        <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
          실시간 데이터
        </span>
      </div>

      <div className="pixel-dept-grid">
        {DEPARTMENTS.map((dept) => {
          const state = states[dept.id] ?? null;
          const tone = state?.tone ?? 'idle';
          const open = openId === dept.id;
          return (
            <div key={dept.id} style={{ minWidth: 0 }}>
              <button
                type="button"
                onClick={() => toggle(dept.id)}
                aria-expanded={open}
                data-testid={`dept-card-${dept.id}`}
                style={{
                  width: '100%',
                  height: '100%',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  padding: 10,
                  textAlign: 'left',
                  background: open ? PIXEL.panelAlt : tone === 'idle' ? '#eef2f8' : PIXEL.panel,
                  border: `1px solid ${open ? SPRITE_ACCENT[dept.id as SpriteKey] : tone === 'idle' ? PIXEL.lineSoft : PIXEL.line}`,
                  cursor: 'pointer',
                  fontFamily: PIXEL_SANS,
                  color: PIXEL.text,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <span style={{ width: 6, height: 6, background: SPRITE_ACCENT[dept.id as SpriteKey], flexShrink: 0 }} aria-hidden />
                  <span style={{ fontFamily: PIXEL_SANS, fontSize: 12, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {dept.label}
                  </span>
                  <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                    <StatusDot tone={tone} />
                    {state ? null : <Spinner size={8} />}
                    <span style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, color: toneColour(tone) }}>
                      {state ? (tone === 'ok' ? '정상' : tone === 'warn' ? '주의' : tone === 'error' ? '위험' : '준비 중') : '불러오는 중'}
                    </span>
                  </span>
                </div>

                <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, minWidth: 0 }}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <p style={{ margin: 0, fontSize: 11.5, color: PIXEL.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {dept.agent}
                    </p>
                    <p
                      style={{
                        margin: '1px 0 0',
                        fontSize: 10,
                        color: PIXEL.textMuted,
                        lineHeight: 1.45,
                        display: '-webkit-box',
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: 'vertical',
                        overflow: 'hidden',
                      }}
                    >
                      {dept.agentLine}
                    </p>
                    <p style={{ margin: '2px 0 0', fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted, lineHeight: 1.4 }}>
                      {dept.who}
                    </p>
                    <p
                      style={{
                        margin: '3px 0 0',
                        fontFamily: PIXEL_MONO,
                        fontSize: 10,
                        color: toneColour(tone),
                        display: '-webkit-box',
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: 'vertical',
                        overflow: 'hidden',
                        lineHeight: 1.45,
                      }}
                    >
                      {state ? state.status : '불러오는 중…'}
                    </p>
                  </div>
                </div>

                {state && state.metrics.length ? (
                  <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                    {state.metrics.slice(0, 3).map((row) => (
                      <li key={row.label} style={{ display: 'flex', gap: 6, minWidth: 0, fontFamily: PIXEL_MONO, fontSize: 9.5 }}>
                        <span style={{ color: PIXEL.textMuted, flexShrink: 0 }}>{row.label}</span>
                        <span style={{ color: row.tone ? toneColour(row.tone) : PIXEL.text, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {row.value}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </button>

              {open ? (
                <div
                  data-testid={`dept-detail-${dept.id}`}
                  style={{
                    border: `1px solid ${PIXEL.line}`,
                    borderTop: 'none',
                    background: PIXEL.bg,
                    padding: 10,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
                        {state?.asOf ? `기준 ${state.asOf}` : '기준 시각 없음'}
                      </span>
                      {state?.badge ? (
                        <span
                          data-testid={`dept-badge-${dept.id}`}
                          style={{
                            fontFamily: PIXEL_MONO,
                            fontSize: 9.5,
                            padding: '1px 6px',
                            border: `1px solid ${PIXEL.gold}`,
                            background: PIXEL.panelAlt,
                            color: PIXEL.gold,
                            lineHeight: 1.6,
                          }}
                        >
                          {state.badge}
                        </span>
                      ) : null}
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 'auto' }}>
                      <button
                        type="button"
                        onClick={() => void retry(dept.id)}
                        disabled={retrying === dept.id}
                        data-testid={`dept-refresh-${dept.id}`}
                        style={{
                          fontFamily: PIXEL_SANS,
                          fontSize: 10.5,
                          padding: '3px 8px',
                          background: PIXEL.panelAlt,
                          color: PIXEL.text,
                          border: `1px solid ${PIXEL.gold}`,
                          cursor: retrying === dept.id ? 'progress' : 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                        }}
                      >
                        {retrying === dept.id ? (<><Spinner size={9} /> 불러오는 중</>) : '다시 조회'}
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpen(dept.href)}
                        style={{
                          fontFamily: PIXEL_SANS,
                          fontSize: 10.5,
                          padding: '3px 8px',
                          background: PIXEL.panelAlt,
                          color: PIXEL.text,
                          border: `1px solid ${PIXEL.line}`,
                          cursor: 'pointer',
                        }}
                      >
                        부서 화면 열기 →
                      </button>
                    </span>
                  </div>

                  {state && state.details.length ? (
                    <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
                      {state.details.slice(0, 7).map((row, index) => (
                        <li key={`${row.label}-${index}`} style={{ display: 'flex', gap: 8, minWidth: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.5 }}>
                          <span style={{ color: PIXEL.gold, flexShrink: 0 }}>{row.label}</span>
                          <span style={{ color: PIXEL.text, minWidth: 0, wordBreak: 'break-word' }}>{row.value}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
                      {state ? '표시할 상세가 없습니다.' : LOADING_TEXT}
                    </p>
                  )}

                  <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>
                    AI 참고 정보입니다. 매수·매도 권유가 아니며 판단은 본인 책임입니다.
                  </p>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export default DepartmentsBoard;

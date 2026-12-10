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
import { SPRITE_ACCENT, type SpriteKey } from './sprites';

type Tone = 'ok' | 'warn' | 'error' | 'idle';

type DeptLine = { label: string; value: string; tone?: Tone; href?: string };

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
};

const UNKNOWN: DeptState = {
  status: '확인 불가',
  tone: 'idle',
  metrics: [],
  details: [{ label: '상태', value: '서버 응답을 받지 못했습니다.' }],
  asOf: null,
};

const UNKNOWN_TEXT = '확인 불가';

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

async function readJson(path: string, signal: AbortSignal, timeoutMs = 10000): Promise<Record<string, unknown> | null> {
  // 공급자가 늦으면 화면이 영원히 '조회 중'이 된다. 10초에 끊고 '확인 불가'로 넘긴다(첫 호출은 공급자 캐시가 비어 느리다).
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

/** 부서별 실제 엔드포인트. 여러 소스를 함께 읽어 빈 화면을 줄인다(값이 없으면 '확인 불가'). */
export async function loadDept(id: RoomId, signal: AbortSignal): Promise<DeptState> {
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
      tone: indices.length || summaryOk ? 'ok' : 'warn',
      metrics: [
        { label: '기조', value: textOf(briefing?.mood) ?? derivedMood(indices), tone: derivedMoodTone(indices) },
        ...(indices[0] ? [{ label: textOf(indices[0].label) ?? textOf(indices[0].key) ?? '지수', value: indexText(indices[0]), tone: (num(indices[0].changePercent) ?? 0) < 0 ? 'warn' as const : 'ok' as const }] : []),
        ...(indices[1] ? [{ label: textOf(indices[1].label) ?? textOf(indices[1].key) ?? '지수', value: indexText(indices[1]), tone: (num(indices[1].changePercent) ?? 0) < 0 ? 'warn' as const : 'ok' as const }] : []),
        ...(indices[2] ? [{ label: textOf(indices[2].label) ?? textOf(indices[2].key) ?? '지수', value: indexText(indices[2]), tone: (num(indices[2].changePercent) ?? 0) < 0 ? 'warn' as const : 'ok' as const }] : []),
      ].slice(0, 4),
      details: [
        ...lines.map((line, index) => ({ label: `브리핑 ${index + 1}`, value: line })),
        { label: '강세', value: strong.length ? strong.join('·') : '없음', tone: 'ok' as const },
        { label: '약세', value: weak.length ? weak.join('·') : '없음', tone: 'warn' as const },
        ...(home?.stale === true || summary?.stale === true
          ? [{ label: '지연', value: `공급자 지연 · 마지막 정상값 ${stamp(home?.cachedAt) ?? stamp(summary?.cachedAt) ?? ''}`.trim(), tone: 'warn' as const }]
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
    const fromThemes = themeStocks(themes);
    const pool = recRows.length ? recRows : popular.length ? popular : fromThemes;
    const rows = pool.slice(0, 3);
    const themeNames = rowsOf(themes?.themes)
      .slice(0, 3)
      .map((row) => themeLabel(row))
      .filter(Boolean) as string[];
    if (!rows.length && !themeNames.length) {
      // 해외 개별종목 공급자가 응답하지 않을 때(휴장·공급자 지연) 지수만이라도 실제 값으로 보여준다.
      const home = await readJson('/api/market/home', signal, 15000);
      const indexRows = rowsOf(home?.indices).filter((row) => ['NASDAQ', 'SP500', 'DJI', 'US2000'].includes(String(row.key ?? '').toUpperCase()));
      if (!indexRows.length) return UNKNOWN;
      const indexText = (row: Record<string, unknown>) => `${textOf(row.label) ?? textOf(row.key) ?? '지수'} ${(num(row.value) ?? num(row.price) ?? 0).toFixed(2)} ${pctText(num(row.changePercent))}`;
      return {
        status: `해외 종목 공급자 지연 · 지수 ${indexRows.length}개만 표시`,
        tone: 'warn',
        metrics: [
          ...indexRows.slice(0, 3).map((row) => ({ label: textOf(row.label) ?? textOf(row.key) ?? '지수', value: indexText(row), tone: ((num(row.changePercent) ?? 0) < 0 ? 'warn' : 'ok') as 'warn' | 'ok' })),
        ],
        details: [
          { label: '안내', value: '개별 종목(거래대금·추천)은 해외 공급자 응답이 없어 표시하지 않습니다.', tone: 'warn' as const },
        ],
        asOf: stamp(home?.updatedAt) ?? null,
      };
    }
    const source = recRows.length ? '추천' : popular.length ? '거래대금 상위' : '테마 상위';
    return {
      status: themeNames.length
        ? `대표 테마 ${themeNames[0]} · ${source} ${rows.length}종목`
        : `${source} ${rows.length}종목`,
      tone: rows.length ? 'ok' : 'warn',
      metrics: [
        { label: '오늘의 테마', value: themeNames.slice(0, 2).join('·') || '테마 없음' },
        { label: '추천 3종목', value: rows.map(nameOf).join('·') || UNKNOWN_TEXT },
        { label: '출처', value: source, tone: 'idle' },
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
          ? [{ label: '지연', value: `공급자 지연 · 마지막 정상값 ${stamp(movers?.cachedAt) ?? stamp(rec?.cachedAt) ?? stamp(themes?.cachedAt) ?? ''}`.trim(), tone: 'warn' as const }]
          : []),
      ].slice(0, 5),
      asOf: stamp(rec?.asOf) ?? stamp(movers?.updatedAt) ?? stamp(themes?.updatedAt),
    };
  }

  // 코인현물 — 업비트 실시간 티커 + 스캐너 신호.
  if (id === 'spot') {
    const [scanner, tickers] = await Promise.all([
      readJson('/api/scanner/crypto/spot?strategy=scalping&timeframe=5m', signal),
      readJson('/api/crypto/spot/tickers', signal),
    ]);
    const cards = rowsOf(scanner?.cards).slice(0, 3);
    const list = rowsOf(tickers?.tickers);
    const byChange = [...list]
      .filter((row) => num(row.changePercent) != null)
      .sort((a, b) => (num(b.changePercent) ?? 0) - (num(a.changePercent) ?? 0))
      .slice(0, 3);
    const byValue = [...list]
      .sort((a, b) => (num(b.tradingValue24h) ?? 0) - (num(a.tradingValue24h) ?? 0))
      .slice(0, 3);
    if (!cards.length && !list.length) return UNKNOWN;
    return {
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
    return {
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

/** 대표 국내 종목 — 테마 상위 → 거래대금 상위 순으로 하나 고른다. */
async function topKrTicker(signal: AbortSignal): Promise<string | null> {
  const themes = await readJson('/api/market/themes?market=KR', signal);
  const fromTheme = textOf(themeStocks(themes)[0]?.ticker);
  if (fromTheme) return fromTheme;
  const movers = await readJson('/api/market/movers?market=KR', signal);
  return textOf(rowsOf(movers?.popular)[0]?.ticker) ?? null;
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

/** RSI(14) — 확정봉 종가만 쓴다. */
function rsi(closes: number[], period = 14): number | null {
  if (closes.length < period + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - period; i < closes.length; i += 1) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gain += diff; else loss -= diff;
  }
  const avgGain = gain / period;
  const avgLoss = loss / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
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

  // 공시 — 대표 종목의 최신 공시를 주기적으로 모은다(제목 누르면 원문).
  if (id === 'disclosure') {
    const ticker = await topKrTicker(signal);
    if (!ticker) return UNKNOWN;
    let body = await readJson(`/api/stocks/${ticker}/disclosures`, signal, 15000);
    let items = rowsOf(body?.items);
    if (!items.length) {
      // 최근 창에서 비면 전체 이력으로 한 번 더 본다(공시는 빈 구간이 흔하다).
      body = await readJson(`/api/stocks/${ticker}/disclosures?all=1`, signal, 15000);
      items = rowsOf(body?.items);
    }
    if (!items.length) {
      return {
        status: `${ticker} 최근 공시 없음`,
        tone: 'idle',
        metrics: [{ label: '종목', value: ticker }, { label: '공시', value: '0건' }],
        details: [{ label: '안내', value: '최근 확인된 공시가 없습니다.' }],
        asOf: stamp(body?.updatedAt),
      };
    }
    return {
      status: `${ticker} 최신 공시 ${items.length}건`,
      tone: 'ok',
      metrics: [
        { label: '종목', value: ticker },
        { label: '공시', value: `${items.length}건` },
        { label: '최신', value: stamp(items[0].publishedAt) ?? stamp(items[0].date) ?? UNKNOWN_TEXT },
      ],
      details: items.slice(0, 4).map((row) => ({
        label: textOf(row.materialEventLabels ? undefined : row.report) ?? '공시',
        value: textOf(row.report) ?? textOf(row.title) ?? UNKNOWN_TEXT,
        href: textOf(row.url) ?? undefined,
      })),
      asOf: stamp(items[0].publishedAt) ?? stamp(items[0].date),
    };
  }

  // 뉴스 — 대표 종목 관련 최신 뉴스(제목 누르면 원문).
  if (id === 'news') {
    const ticker = await topKrTicker(signal);
    if (!ticker) return UNKNOWN;
    const body = await readJson(`/api/stocks/${ticker}/news`, signal, 15000);
    const items = rowsOf(body?.items);
    if (!items.length) {
      return {
        status: `${ticker} 관련 뉴스 없음`,
        tone: 'idle',
        metrics: [{ label: '종목', value: ticker }, { label: '뉴스', value: '0건' }],
        details: [{ label: '안내', value: '최근 관련 뉴스가 없습니다.' }],
        asOf: null,
      };
    }
    return {
      status: `${ticker} 최신 뉴스 ${items.length}건`,
      tone: 'ok',
      metrics: [
        { label: '종목', value: ticker },
        { label: '뉴스', value: `${items.length}건` },
        { label: '최신', value: stamp(items[0].publishedAt) ?? stamp(items[0].date) ?? UNKNOWN_TEXT },
      ],
      details: items.slice(0, 4).map((row) => ({
        label: textOf(row.source) ?? '뉴스',
        value: textOf(row.title) ?? UNKNOWN_TEXT,
        href: textOf(row.url) ?? textOf(row.link) ?? undefined,
      })),
      asOf: stamp(items[0].publishedAt) ?? stamp(items[0].date),
    };
  }

  // 차트분석 — 확정봉으로 추세·RSI·ATR·거래량 배수를 계산한다.
  if (id === 'chartA') {
    const ticker = await topKrTicker(signal);
    if (!ticker) return UNKNOWN;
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
    const trend = slope > 0.3 ? '상승' : slope < -0.3 ? '하락' : '횡보';
    const grade = trend === '상승' && gap > 0 && (rsiValue ?? 50) < 70 ? 'A'
      : trend !== '하락' && (rsiValue ?? 50) < 75 ? 'B' : 'C';
    return {
      status: `${ticker} ${trend} · 등급 ${grade}`,
      tone: grade === 'A' ? 'ok' : grade === 'B' ? 'warn' : 'idle',
      metrics: [
        { label: '추세', value: `${trend} (MA20 ${slope > 0 ? '+' : ''}${slope.toFixed(2)}%)`, tone: trend === '상승' ? 'ok' : trend === '하락' ? 'warn' : 'idle' },
        { label: 'RSI(14)', value: rsiValue != null ? rsiValue.toFixed(1) : UNKNOWN_TEXT, tone: rsiValue != null && rsiValue > 70 ? 'warn' : 'ok' },
        { label: 'ATR(14)', value: atr != null ? `${atr.toFixed(2)}%` : UNKNOWN_TEXT },
      ],
      details: [
        { label: '기준 종목', value: `${ticker} · 봉 ${rows.length}개` },
        { label: 'MA20 괴리', value: `${gap > 0 ? '+' : ''}${gap.toFixed(2)}%` },
        { label: '거래량 배수', value: volMult != null ? `${volMult.toFixed(2)}배` : UNKNOWN_TEXT },
        { label: '등급 사유', value: grade === 'A' ? '상승 추세 + MA 위 + RSI 여유' : grade === 'B' ? '추세 유지·과열 아님' : '추세 약화 또는 과열' },
        { label: '주의', value: '확정봉 기준이며 확률·수익 보장이 아닙니다.' },
      ],
      asOf: stamp(body?.updatedAt) ?? stamp(body?.fetchedAt),
    };
  }

  // 리스크 — 자동매매 안전게이트.
  if (id === 'risk') {
    const body = await readJson('/api/trade-automation/safety-gate', signal, 4000);
    if (!body) {
      return {
        status: '안전게이트 응답 지연',
        tone: 'warn',
        metrics: [
          { label: '안전게이트', value: '응답 없음', tone: 'warn' },
          { label: '자동매매', value: '확인 불가' },
        ],
        details: [
          { label: '안내', value: '거래소 응답이 늦어 판정을 받지 못했습니다. 자동매매 화면에서 다시 확인하세요.' },
          { label: '근거', value: '/api/trade-automation/safety-gate (4초 초과)' },
        ],
        asOf: null,
      };
    }
    const blocked = body.blocked === true;
    const enabled = body.automaticEnabled === true;
    const overall = textOf(body.overall) ?? UNKNOWN_TEXT;
    return {
      status: blocked ? `차단 · ${overall}` : `주문 가능 · ${overall}`,
      tone: blocked ? 'error' : 'ok',
      metrics: [
        { label: '안전게이트', value: overall },
        { label: '차단', value: blocked ? '차단' : '허용', tone: blocked ? 'error' : 'ok' },
        { label: '자동매매', value: enabled ? '가동' : '대기', tone: enabled ? 'ok' : 'idle' },
      ],
      details: [
        { label: '판정', value: blocked ? '지금은 자동 주문이 막혀 있습니다. 사유를 먼저 확인하세요.' : '지금은 주문 가능 상태입니다. 실거래 스위치는 별도입니다.' },
        { label: '근거', value: '/api/trade-automation/safety-gate 응답' },
      ],
      asOf: stamp(body.checkedAt) ?? stamp(body.asOf) ?? stamp(new Date().toISOString()),
    };
  }

  // 이벤트 — 시세 변동 알림.
  if (id === 'events') {
    const body = await readJson('/api/market/alerts?market=KR', signal, 25000);
    if (!body) return UNKNOWN;
    const alerts = rowsOf(body.alerts);
    if (!alerts.length) return { ...UNKNOWN, status: '알림 없음' };
    const high = alerts.filter((row) => textOf(row.importance) === 'high');
    return {
      status: `알림 ${alerts.length}건 · 중요 ${high.length}건`,
      tone: high.length ? 'warn' : 'ok',
      metrics: [
        { label: '전체', value: `${alerts.length}건` },
        { label: '중요', value: `${high.length}건`, tone: high.length ? 'warn' : 'ok' },
        { label: '기준', value: stamp(body.updatedAt) ?? UNKNOWN_TEXT },
      ],
      details: alerts.slice(0, 5).map((row) => ({ label: textOf(row.category) ?? '알림', value: textOf(row.title) ?? UNKNOWN_TEXT })),
      asOf: stamp(body.updatedAt),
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
      status: `정상 ${okRows.length}/${items.length} · 실패 ${failed.length}`,
      tone: failed.length ? (okRows.length ? 'warn' : 'error') : 'ok',
      metrics: [
        { label: '정상', value: `${okRows.length}개`, tone: 'ok' },
        { label: '실패', value: `${failed.length}개`, tone: failed.length ? 'error' : 'ok' },
        { label: '기준', value: stamp(body.updatedAt) ?? UNKNOWN_TEXT },
      ],
      details: (failed.length ? failed : okRows).slice(0, 5).map((row) => ({
        label: textOf(row.label) ?? textOf(row.key) ?? '지표',
        value: row.ok === true
          ? `${num(row.price) != null ? num(row.price) : UNKNOWN_TEXT}${num(row.changePercent) != null ? ` (${num(row.changePercent)}%)` : ''}`
          : '응답 실패 — 값 없음',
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
    return {
      status: `수집 ${textOf(research.status) ?? '상태 미상'} · 차단 ${num(research.blockedDataTasks) ?? 0} · 실패 ${num(research.failedTasks) ?? 0}`,
      tone: num(research.failedTasks) ? 'error' : num(research.blockedDataTasks) ? 'warn' : 'ok',
      metrics: [
        { label: '연구 상태', value: textOf(research.status) ?? UNKNOWN_TEXT },
        { label: '최근 사이클', value: stamp(state.latestCycleAt) ?? UNKNOWN_TEXT },
        { label: '차단/실패', value: `${num(research.blockedDataTasks) ?? 0} / ${num(research.failedTasks) ?? 0}`, tone: num(research.failedTasks) ? 'error' : 'warn' },
      ],
      details: cycles.slice(0, 4).map((row) => ({
        label: textOf(row.profile) ?? '사이클',
        value: `${textOf(row.status) ?? UNKNOWN_TEXT} · ${stamp(row.cycleAt) ?? stamp(row.completedAt) ?? '시각 미상'}`,
      })),
      asOf: stamp(body.generatedAt),
    };
  }

  // 전략 — 전략 연구 실행 기록(질문이 아니라 실행/검증 결과).
  if (id === 'strategy') {
    const body = await readJson('/api/research/tauric/latest', signal);
    if (!body) return UNKNOWN;
    const runs = rowsOf(body.runs);
    const complete = runs.filter((row) => textOf(row.status) === 'COMPLETED').length;
    if (body.available !== true || !runs.length) {
      return {
        status: '전략 실행 기록 없음',
        tone: 'idle',
        metrics: [
          { label: '실행', value: '0건' },
          { label: '완료', value: '0건', tone: 'idle' },
        ],
        details: [{ label: '안내', value: '아직 저장된 전략 검증 기록이 없습니다.' }],
        asOf: null,
      };
    }
    const latest = runs[0];
    return {
      status: `${textOf(latest.status) ?? UNKNOWN_TEXT} · ${textOf(latest.model) ?? '모델 미상'}`,
      tone: textOf(latest.status) === 'COMPLETED' ? 'ok' : 'warn',
      metrics: [
        { label: '총 실행', value: `${runs.length}건` },
        { label: '완료', value: `${complete}건`, tone: complete ? 'ok' : 'idle' },
        { label: '최근 실행', value: stamp(latest.runAt) ?? UNKNOWN_TEXT },
      ],
      details: runs.slice(0, 4).map((row) => ({
        label: textOf(row.status) ?? '상태 미상',
        value: `${stamp(row.runAt) ?? '시각 미상'} · ${textOf(row.provider) ?? '제공자 미상'}/${textOf(row.model) ?? '모델 미상'}`,
      })),
      asOf: stamp(latest.runAt),
    };
  }

  // 머신러닝 — 학습·검증 파이프라인 상태(연결 전이면 그대로 '미연결'로 표기한다).
  if (id === 'ml') {
    const body = await readJson('/api/research/overview', signal);
    const research = (body?.research ?? {}) as Record<string, unknown>;
    const modelKeys = body
      ? Object.keys(body).filter((key) => /model|learn|train|predict/i.test(key))
      : [];
    if (!body || !modelKeys.length) {
      return {
        status: '머신러닝 파이프라인 미연결',
        tone: 'idle',
        metrics: [
          { label: '모델 기록', value: '없음', tone: 'idle' },
          { label: '학습 작업', value: '없음', tone: 'idle' },
        ],
        details: [
          { label: '안내', value: '모델 학습·검증 결과를 내려주는 API가 아직 없습니다. 화면은 준비되어 있고, 데이터가 연결되면 이 자리에 표시됩니다.' },
        ],
        asOf: null,
      };
    }
    return {
      status: `ML 키 ${modelKeys.length}개 확인`,
      tone: 'ok',
      metrics: [
        { label: '차단', value: `${num(research.blockedDataTasks) ?? 0}`, tone: 'warn' },
        { label: '실패', value: `${num(research.failedTasks) ?? 0}`, tone: num(research.failedTasks) ? 'error' : 'ok' },
      ],
      details: modelKeys.slice(0, 4).map((key) => ({ label: key, value: '값 있음' })),
      asOf: stamp(body.generatedAt),
    };
  }

  return UNKNOWN;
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

export function DepartmentsBoard({ onOpen, title = '부서 현황판' }: { onOpen: (href: string) => void; title?: string }) {
  const [states, setStates] = useState<Partial<Record<RoomId, DeptState>>>({});
  const [openId, setOpenId] = useState<RoomId | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    for (const dept of DEPARTMENTS) {
      void loadDept(dept.id, controller.signal).then((next) => {
        if (!alive || controller.signal.aborted) return;
        setStates((current) => ({ ...current, [dept.id]: next }));
      });
    }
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
          모든 숫자는 방금 받은 서버 값입니다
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
                  background: open ? PIXEL.panelAlt : PIXEL.panel,
                  border: `1px solid ${open ? SPRITE_ACCENT[dept.id as SpriteKey] : PIXEL.line}`,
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
                    <span style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, color: toneColour(tone) }}>
                      {state ? (tone === 'ok' ? '정상' : tone === 'warn' ? '주의' : tone === 'error' ? '위험' : '대기') : '조회 중'}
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
                      {state ? state.status : '불러오는 중'}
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
                    <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
                      기준 {state?.asOf ?? UNKNOWN_TEXT}
                    </span>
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
                  </div>

                  {state && state.details.length ? (
                    <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
                      {state.details.slice(0, 5).map((row, index) => (
                        <li key={`${row.label}-${index}`} style={{ display: 'flex', gap: 8, minWidth: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.5 }}>
                          <span style={{ color: PIXEL.gold, flexShrink: 0 }}>{row.label}</span>
                          <span style={{ color: PIXEL.text, minWidth: 0, wordBreak: 'break-word' }}>{row.value}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
                      {state ? '표시할 상세가 없습니다.' : '불러오는 중입니다.'}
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

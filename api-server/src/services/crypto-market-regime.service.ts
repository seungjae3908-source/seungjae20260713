/**
 * 시장 전체 레짐 감시자 — 종목별 감시와 별개로 시장 전체 위험도를 판정한다.
 *
 * 입력: BTC 5분봉(EMA20/60 추세) · BTC 24시간 변동률 · 추적 종목 상승 비율(breadth)
 * 판정: risk_on(강세) / neutral(중립) / risk_off(위험)
 * 적용: risk_off 에서는 신규 롱 금지(숏만 허용), risk_on 에서는 신규 숏 금지(롱만 허용).
 * 원칙: 데이터가 부족하면 neutral(판단 보류, 지어내지 않음).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { webGridDataDir } from './futures-web-grid-store';

export type MarketRegime = 'risk_on' | 'neutral' | 'risk_off';

export type CryptoMarketRegime = {
  at: string;
  regime: MarketRegime;
  score: number;
  btcTrend: 'up' | 'down' | 'flat' | null;
  btcPrice: number | null;
  btcChange24hPct: number | null;
  breadthUpPct: number | null;
  symbolsTracked: number;
  reasons: string[];
};

export const MARKET_REGIME_FILE = 'market_regime.json';
export const MARKET_REGIME_MAX_AGE_MS = 15 * 60_000;

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let value = values[0]!;
  for (let i = 1; i < values.length; i += 1) value = values[i]! * k + value * (1 - k);
  return value;
}

export function computeCryptoMarketRegime(input: {
  btcCandles: Array<{ openTimeMs: number; close: number }>;
  btcChange24hPct: number | null;
  symbolChanges: Array<{ symbol: string; change24hPct: number | null }>;
  nowMs?: number;
}): CryptoMarketRegime {
  const nowMs = input.nowMs ?? Date.now();
  const closed = input.btcCandles.slice(0, -1);
  const closes = closed.map((candle) => candle.close).filter((value) => finite(value) && value > 0);
  const ema20 = ema(closes, 20);
  const ema60 = ema(closes, 60);
  const btcPrice = input.btcCandles.length > 0 ? input.btcCandles[input.btcCandles.length - 1]!.close : null;
  let btcTrend: CryptoMarketRegime['btcTrend'] = null;
  if (ema20 != null && ema60 != null) {
    const diffPct = ((ema20 - ema60) / ema60) * 100;
    btcTrend = diffPct > 0.05 ? 'up' : diffPct < -0.05 ? 'down' : 'flat';
  }
  const tracked = input.symbolChanges.filter((row) => finite(row.change24hPct));
  const upCount = tracked.filter((row) => (row.change24hPct as number) > 0).length;
  const breadthUpPct = tracked.length > 0 ? Math.round((upCount / tracked.length) * 1000) / 10 : null;
  const btcChange = finite(input.btcChange24hPct) ? input.btcChange24hPct : null;

  const reasons: string[] = [];
  let score = 0;
  if (btcTrend === 'up') { score += 1; reasons.push('BTC_EMA_UP'); }
  else if (btcTrend === 'down') { score -= 1; reasons.push('BTC_EMA_DOWN'); }
  if (btcChange != null) {
    if (btcChange >= 1) { score += 1; reasons.push(`BTC_24H_POSITIVE:${btcChange.toFixed(2)}`); }
    else if (btcChange <= -2) { score -= 2; reasons.push(`BTC_24H_DROP:${btcChange.toFixed(2)}`); }
    else if (btcChange <= -1) { score -= 1; reasons.push(`BTC_24H_WEAK:${btcChange.toFixed(2)}`); }
  }
  if (breadthUpPct != null) {
    if (breadthUpPct >= 55) { score += 1; reasons.push(`BREADTH_UP:${breadthUpPct}`); }
    else if (breadthUpPct <= 35) { score -= 2; reasons.push(`BREADTH_WEAK:${breadthUpPct}`); }
    else if (breadthUpPct <= 45) { score -= 1; reasons.push(`BREADTH_SOFT:${breadthUpPct}`); }
  }

  // 데이터가 전혀 없으면 판단 보류.
  const hasData = btcTrend != null || btcChange != null || breadthUpPct != null;
  let regime: MarketRegime = 'neutral';
  if (hasData) {
    if (score <= -2) regime = 'risk_off';
    else if (score >= 2) regime = 'risk_on';
    // 급락 단독 조건(BTC 24h -4% 이하)은 즉시 risk_off.
    if (btcChange != null && btcChange <= -4) regime = 'risk_off';
  }
  return {
    at: new Date(nowMs).toISOString(),
    regime,
    score,
    btcTrend,
    btcPrice: finite(btcPrice) && btcPrice > 0 ? btcPrice : null,
    btcChange24hPct: btcChange,
    breadthUpPct,
    symbolsTracked: tracked.length,
    reasons,
  };
}

export function marketRegimeFile(dir = webGridDataDir()): string {
  return path.join(dir, MARKET_REGIME_FILE);
}

export function readCryptoMarketRegime(dir = webGridDataDir()): CryptoMarketRegime | null {
  try {
    const raw = JSON.parse(readFileSync(marketRegimeFile(dir), 'utf-8')) as CryptoMarketRegime;
    if (!raw || (raw.regime !== 'risk_on' && raw.regime !== 'neutral' && raw.regime !== 'risk_off')) return null;
    return raw;
  } catch {
    return null;
  }
}

export function writeCryptoMarketRegime(regime: CryptoMarketRegime, dir = webGridDataDir()): void {
  try {
    mkdirSync(dir, { recursive: true });
    const file = marketRegimeFile(dir);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(regime, null, 2), 'utf-8');
    renameSync(tmp, file);
  } catch (error) {
    console.warn('[market-regime] write failed', error instanceof Error ? error.message : 'UNKNOWN');
  }
}

/** 최신 레짐이 신선(기본 15분)하면 반환, 오래됐거나 없으면 null. */
export function readFreshCryptoMarketRegime(
  dir = webGridDataDir(),
  nowMs = Date.now(),
  maxAgeMs = MARKET_REGIME_MAX_AGE_MS,
): CryptoMarketRegime | null {
  const regime = readCryptoMarketRegime(dir);
  if (!regime) return null;
  const atMs = Date.parse(regime.at);
  if (!Number.isFinite(atMs) || nowMs - atMs > maxAgeMs) return null;
  return regime;
}

/** 방향별 진입 허용 여부 — risk_off 에서 롱 금지, risk_on 에서 숏 금지. */
export function marketRegimeAllowsSide(regime: MarketRegime | null | undefined, side: 'long' | 'short'): { allowed: boolean; reason: string | null } {
  if (!regime || regime === 'neutral') return { allowed: true, reason: null };
  if (regime === 'risk_off' && side === 'long') return { allowed: false, reason: 'MARKET_REGIME_RISK_OFF' };
  if (regime === 'risk_on' && side === 'short') return { allowed: false, reason: 'MARKET_REGIME_RISK_ON' };
  return { allowed: true, reason: null };
}

export const MARKET_REGIME_LABEL: Record<MarketRegime, string> = {
  risk_on: '위험선호(강세)',
  neutral: '중립',
  risk_off: '위험회피(약세)',
};

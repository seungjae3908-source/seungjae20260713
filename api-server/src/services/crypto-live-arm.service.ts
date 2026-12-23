import type { TradingPlanInput } from './trade-automation.types';

/**
 * Owner "작동" button → crypto-only live arming.
 *
 * The dashboard button writes this record through an admin endpoint. It only
 * ever authorises CRYPTO_SPOT / CRYPTO_FUTURES live entries and only up to the
 * hard cap below; stock lanes are unaffected and stay paper. Every other gate
 * (kill switch, connection, capability, order cap, spread, price drift,
 * leverage, native protection) still applies.
 */
export type CryptoLiveArm = {
  armedAt: string;
  expiresAt: string;
  markets: string[];
  maximumOrderKrw: number;
  armedBy: string;
  /** true 면 감독 프로세스가 만료 전 자동 연장(24시간 상시 운용). 기본 false. */
  autoRenew?: boolean;
};

export const CRYPTO_LIVE_ARM_HARD_CAP_KRW = 20_000;
export const CRYPTO_LIVE_ARM_MAX_TTL_MINUTES = 24 * 60;
export const CRYPTO_LIVE_ARM_MARKETS = ['CRYPTO_SPOT', 'CRYPTO_FUTURES'] as const;

const POSITIVE = (value: unknown): number | null => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

export function normalizeCryptoLiveArm(value: unknown, now = new Date()): CryptoLiveArm | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const armedAt = typeof row.armedAt === 'string' ? row.armedAt : '';
  const expiresAt = typeof row.expiresAt === 'string' ? row.expiresAt : '';
  const armedAtMs = Date.parse(armedAt);
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(armedAtMs) || !Number.isFinite(expiresAtMs)) return null;
  if (expiresAtMs <= armedAtMs) return null;
  // 작성자(감독/라우트)가 상한을 1초라도 넘기면 무장이 통째로 무효가 되어
  // 자동매매가 조용히 멈춘다. 1분 여유를 허용한다.
  if (expiresAtMs - armedAtMs > CRYPTO_LIVE_ARM_MAX_TTL_MINUTES * 60_000 + 60_000) return null;
  if (armedAtMs > now.getTime() + 5 * 60_000) return null;
  const markets = Array.isArray(row.markets)
    ? row.markets.filter((market): market is string => typeof market === 'string')
      .map((market) => market.trim().toUpperCase())
      .filter((market) => (CRYPTO_LIVE_ARM_MARKETS as readonly string[]).includes(market))
    : [];
  if (markets.length === 0) return null;
  const maximumOrderKrw = POSITIVE(row.maximumOrderKrw);
  if (maximumOrderKrw === null || maximumOrderKrw > CRYPTO_LIVE_ARM_HARD_CAP_KRW) return null;
  const armedBy = typeof row.armedBy === 'string' && row.armedBy.trim() ? row.armedBy.trim() : null;
  if (!armedBy) return null;
  return { armedAt: new Date(armedAtMs).toISOString(), expiresAt: new Date(expiresAtMs).toISOString(),
    markets: [...new Set(markets)], maximumOrderKrw, armedBy,
    ...(row.autoRenew === true ? { autoRenew: true } : {}) };
}

export function cryptoLiveArmLane(plan: Pick<TradingPlanInput, 'exchange'>): string | null {
  if (plan.exchange === 'upbit') return 'CRYPTO_SPOT';
  if (plan.exchange === 'bitget') return 'CRYPTO_FUTURES';
  return null;
}

export type CryptoLiveArmDecision = { allowed: boolean; blockCode: string | null };

export function cryptoLiveArmDecision(
  plan: TradingPlanInput,
  arm: unknown,
  now = new Date(),
): CryptoLiveArmDecision {
  const normalized = normalizeCryptoLiveArm(arm, now);
  if (!normalized) return { allowed: false, blockCode: 'CRYPTO_LIVE_ARM_NOT_ACTIVE' };
  if (Date.parse(normalized.expiresAt) <= now.getTime()) {
    return { allowed: false, blockCode: 'CRYPTO_LIVE_ARM_EXPIRED' };
  }
  if (plan.accountMode !== 'live') return { allowed: false, blockCode: 'CRYPTO_LIVE_ARM_LIVE_ONLY' };
  const lane = cryptoLiveArmLane(plan);
  if (!lane) return { allowed: false, blockCode: 'CRYPTO_LIVE_ARM_MARKET_NOT_ALLOWED' };
  if (!normalized.markets.includes(lane)) return { allowed: false, blockCode: 'CRYPTO_LIVE_ARM_MARKET_NOT_ALLOWED' };
  if (plan.reduceOnly === true) return { allowed: false, blockCode: 'CRYPTO_LIVE_ARM_ENTRY_ONLY' };
  const estimated = POSITIVE(plan.estimatedKrw);
  if (estimated === null) return { allowed: false, blockCode: 'CRYPTO_LIVE_ARM_AMOUNT_REQUIRED' };
  if (estimated > normalized.maximumOrderKrw) {
    return { allowed: false, blockCode: 'CRYPTO_LIVE_ARM_AMOUNT_EXCEEDS_CAP' };
  }
  if (lane === 'CRYPTO_SPOT') {
    if (plan.leverage != null || plan.marginMode != null) {
      return { allowed: false, blockCode: 'CRYPTO_LIVE_ARM_SPOT_LEVERAGE_NOT_APPLICABLE' };
    }
    return { allowed: true, blockCode: null };
  }
  if (plan.marginMode !== 'isolated') return { allowed: false, blockCode: 'CRYPTO_LIVE_ARM_ISOLATED_MARGIN_REQUIRED' };
  const leverage = Number(plan.leverage);
  if (!Number.isInteger(leverage) || leverage < 2 || leverage > 10) {
    return { allowed: false, blockCode: 'CRYPTO_LIVE_ARM_LEVERAGE_INVALID' };
  }
  return { allowed: true, blockCode: null };
}

/** 만료 12시간 전부터 자동 연장 대상. */
export const CRYPTO_LIVE_ARM_RENEW_WINDOW_MS = 12 * 60 * 60_000;

/**
 * autoRenew 무장을 만료 전에 24시간으로 다시 연장한 기록을 돌려준다(대표 지시 2026-12-19: 24/7 자동매매).
 * autoRenew 가 아니거나, 아직 연장 시점(만료 12시간 전)이 아니면 null.
 */
export function renewedAutoRenewArm(arm: unknown, now = new Date()): CryptoLiveArm | null {
  const normalized = normalizeCryptoLiveArm(arm, now);
  if (!normalized || normalized.autoRenew !== true) return null;
  const expiresMs = Date.parse(normalized.expiresAt);
  if (!Number.isFinite(expiresMs)) return null;
  if (expiresMs - now.getTime() > CRYPTO_LIVE_ARM_RENEW_WINDOW_MS) return null;
  const renewedAt = new Date(now.getTime()).toISOString();
  return normalizeCryptoLiveArm({
    ...normalized,
    armedAt: renewedAt,
    expiresAt: new Date(now.getTime() + CRYPTO_LIVE_ARM_MAX_TTL_MINUTES * 60_000).toISOString(),
  }, now);
}

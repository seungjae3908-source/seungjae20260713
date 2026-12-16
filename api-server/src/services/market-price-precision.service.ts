import { isEtp, type AssetType } from '../data/asset-type';

const US_RULE_612_NEW_TICK_COMPLIANCE_AT = Date.UTC(2026, 10, 2);

export function krxPriceTick(price: number, assetType: AssetType): number | null {
  if (!Number.isFinite(price) || price <= 0) return null;
  if (isEtp(assetType)) return 5;
  if (price < 2_000) return 1;
  if (price < 5_000) return 5;
  if (price < 20_000) return 10;
  if (price < 50_000) return 50;
  if (price < 200_000) return 100;
  if (price < 500_000) return 500;
  return 1_000;
}

export function usNmsPriceTick(price: number, asOfMs = Date.now()): number | null {
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(asOfMs)) return null;
  // 개정 Rule 612 이후(2026-11-02~) 거래소별 종목 tick 배정이 필요하지만, 이 앱은
  // 주문을 내지 않고(executionAuthority NONE) 신호검색기의 계획(진입/손절/목표)만
  // 계산한다. 배정 데이터가 없다고 null 을 돌려주면 미국주식 전 종목의 목표가가 비어
  // TARGET_UNVERIFIED 로 4시장 중 US 만 영구히 후보 0 이 됐다(실측 389/389 목표 없음).
  // 계획 표기에는 가장 보수적인 표준 호가단위($1 이상 0.01, 미만 0.0001)를 사용하고,
  // 실제 주문 단계에서는 거래소 tick 배정을 별도로 확인해야 한다.
  if (asOfMs >= US_RULE_612_NEW_TICK_COMPLIANCE_AT) {
    return price >= 1 ? 0.01 : 0.0001;
  }
  return price >= 1 ? 0.01 : 0.0001;
}

export function bitgetContractPriceTick(pricePlace: unknown, priceEndStep: unknown): number | null {
  const places = Number(pricePlace);
  const endStep = Number(priceEndStep);
  if (!Number.isInteger(places) || places < 0 || places > 12) return null;
  if (!Number.isFinite(endStep) || endStep <= 0) return null;
  const tick = endStep * 10 ** -places;
  return Number.isFinite(tick) && tick > 0 ? tick : null;
}

export function roundPriceToTick(value: number, tick: number): number | null {
  if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(tick) || tick <= 0) return null;
  const rounded = Math.round(value / tick) * tick;
  const decimals = tick >= 1 ? 0 : Math.min(12, Math.max(0, Math.ceil(-Math.log10(tick)) + 2));
  const normalized = Number(rounded.toFixed(decimals));
  return Number.isFinite(normalized) && normalized > 0 ? normalized : null;
}

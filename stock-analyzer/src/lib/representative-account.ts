/**
 * 시장별 대표계좌 규칙.
 *
 * - 시장 4개(국내주식·미국주식·코인현물·코인선물) 각각 대표는 1개.
 * - 같은 시장에서 다른 계좌를 대표로 지정하면 이전 대표는 자동 해제된다.
 * - 주문은 대표계좌로만 나간다. 나머지는 조회 전용.
 * - 대표가 지정되지 않은 시장은 주문을 거부한다.
 * - 실거래 스위치·PM2 는 이 모듈이 건드리지 않는다.
 */

export type MarketId = 'KR_STOCK' | 'US_STOCK' | 'CRYPTO_SPOT' | 'CRYPTO_FUTURES';
export type BrokerId = 'kiwoom' | 'toss' | 'upbit' | 'bitget';

export const MARKET_LABELS: Record<MarketId, string> = {
  KR_STOCK: '국내주식',
  US_STOCK: '미국주식',
  CRYPTO_SPOT: '코인 현물',
  CRYPTO_FUTURES: '코인 선물',
};

export const STOCK_BROKERS: BrokerId[] = ['kiwoom', 'toss'];
export const BROKER_LABELS: Record<BrokerId, string> = {
  kiwoom: '키움',
  toss: '토스',
  upbit: '업비트',
  bitget: '비트겟',
};

export type MarketAccountSettings = {
  /** 시장별로 고른 증권사/거래소. 주식은 국내·해외가 서로 독립이다. */
  broker: Record<MarketId, BrokerId>;
  /** 시장별 대표계좌. 대표로 지정된 계좌에만 주문이 나간다. */
  representative: Partial<Record<MarketId, BrokerId>>;
};

const STORAGE_PREFIX = 'stockai.representative-account.v1';

export function defaultMarketAccountSettings(): MarketAccountSettings {
  return {
    broker: {
      KR_STOCK: 'kiwoom',
      US_STOCK: 'toss',
      CRYPTO_SPOT: 'upbit',
      CRYPTO_FUTURES: 'bitget',
    },
    representative: {},
  };
}

function storageKey(userId: string | null): string {
  return `${STORAGE_PREFIX}:${userId ?? 'anonymous'}`;
}

function safeStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadMarketAccountSettings(userId: string | null): MarketAccountSettings {
  const fallback = defaultMarketAccountSettings();
  const store = safeStorage();
  if (!store) return fallback;
  try {
    const raw = store.getItem(storageKey(userId));
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<MarketAccountSettings> | null;
    if (!parsed || typeof parsed !== 'object') return fallback;
    const broker = { ...fallback.broker };
    const representative: Partial<Record<MarketId, BrokerId>> = {};
    for (const market of Object.keys(broker) as MarketId[]) {
      const value = parsed.broker?.[market];
      if (value && isBrokerAllowed(market, value)) broker[market] = value;
      const rep = parsed.representative?.[market];
      if (rep && isBrokerAllowed(market, rep)) representative[market] = rep;
    }
    return { broker, representative };
  } catch {
    return fallback;
  }
}

export function saveMarketAccountSettings(userId: string | null, settings: MarketAccountSettings): void {
  const store = safeStorage();
  if (!store) return;
  try {
    store.setItem(storageKey(userId), JSON.stringify(settings));
  } catch {
    // 저장 실패는 화면이 직접 '확인 불가'로 표시한다. 0 이나 '정상'으로 지어내지 않는다.
  }
}

export function isBrokerAllowed(market: MarketId, broker: BrokerId): boolean {
  if (market === 'KR_STOCK' || market === 'US_STOCK') return STOCK_BROKERS.includes(broker);
  if (market === 'CRYPTO_SPOT') return broker === 'upbit';
  return broker === 'bitget';
}

/** 대표계좌 지정. 같은 시장의 이전 대표는 자동으로 해제된다. */
export function designateRepresentative(
  settings: MarketAccountSettings,
  market: MarketId,
  broker: BrokerId,
): MarketAccountSettings {
  return {
    broker: { ...settings.broker, [market]: broker },
    representative: { ...settings.representative, [market]: broker },
  };
}

/** 대표계좌 해제. 해제하면 그 시장은 주문이 차단된다(조회 전용). */
export function clearRepresentative(
  settings: MarketAccountSettings,
  market: MarketId,
): MarketAccountSettings {
  const representative = { ...settings.representative };
  delete representative[market];
  return { broker: { ...settings.broker }, representative };
}

export type OrderRoutingDecision =
  | { allowed: true; market: MarketId; broker: BrokerId }
  | { allowed: false; market: MarketId; reason: 'NO_REPRESENTATIVE_ACCOUNT'; message: string };

/**
 * 주문 직전 게이트. 대표계좌가 없으면 주문을 거부한다.
 * (실거래 스위치 판정은 이 게이트가 하지 않는다. 서버 스위치가 꺼져 있으면 그대로 주문 불가.)
 */
export function resolveOrderAccount(
  settings: MarketAccountSettings,
  market: MarketId,
  requestedBroker?: BrokerId,
): OrderRoutingDecision {
  const representative = settings.representative[market];
  if (!representative) {
    return {
      allowed: false,
      market,
      reason: 'NO_REPRESENTATIVE_ACCOUNT',
      message: `${MARKET_LABELS[market]} 대표계좌가 없습니다. 대표계좌를 지정해야 주문이 나갑니다.`,
    };
  }
  if (requestedBroker && requestedBroker !== representative) {
    return {
      allowed: false,
      market,
      reason: 'NO_REPRESENTATIVE_ACCOUNT',
      message: `${MARKET_LABELS[market]} 주문은 대표계좌(${BROKER_LABELS[representative]})로만 나갑니다. 나머지 계좌는 조회 전용입니다.`,
    };
  }
  return { allowed: true, market, broker: representative };
}

/**
 * 모의매매 실행 환경(시장·투자금액·레버리지) 로컬 설정.
 *
 * - 실제 주문/거래소 호출과 무관하다. 화면에서 모의 주문 금액을 계산할 때만 쓴다.
 * - 레버리지는 서버가 알려준 상한(maximumBitgetLeverage)을 절대 넘지 않는다.
 *   요청값이 상한을 넘으면 요청값과 적용값을 모두 남겨 화면에 그대로 고지한다.
 */
export type PaperExecutionMarket = 'crypto_futures' | 'crypto_spot' | 'domestic_stock' | 'us_stock';

export type PaperExecutionPreference = {
  market: PaperExecutionMarket;
  investmentKrw: number;
  leverage: number;
};

export const PAPER_EXECUTION_STORAGE_KEY = 'stock-analyzer.paper-execution-preference.v1';
export const PAPER_INVESTMENT_PRESETS_KRW = [10_000, 12_000, 15_000, 20_000] as const;
export const PAPER_LEVERAGE_PRESETS = [3, 5, 10] as const;
export const PAPER_MIN_INVESTMENT_KRW = 5_000;
export const PAPER_MAX_INVESTMENT_KRW = 1_000_000;

export const PAPER_EXECUTION_MARKET_LABELS: Record<PaperExecutionMarket, string> = {
  crypto_futures: '코인선물',
  crypto_spot: '코인현물',
  domestic_stock: '국내주식',
  us_stock: '미국주식',
};

export const DEFAULT_PAPER_EXECUTION_PREFERENCE: PaperExecutionPreference = {
  market: 'crypto_futures',
  investmentKrw: 20_000,
  leverage: 3,
};

export function isPaperExecutionMarket(value: unknown): value is PaperExecutionMarket {
  return value === 'crypto_futures' || value === 'crypto_spot'
    || value === 'domestic_stock' || value === 'us_stock';
}

/** 정수 원화 금액만 허용하고, 범위를 벗어나면 저장 전에 잘라낸다(0·NaN 을 지어내지 않는다). */
export function normalizePaperInvestmentKrw(value: unknown): number {
  const numeric = typeof value === 'string' ? Number(value.replace(/[^0-9]/g, '')) : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return DEFAULT_PAPER_EXECUTION_PREFERENCE.investmentKrw;
  return Math.min(PAPER_MAX_INVESTMENT_KRW, Math.max(PAPER_MIN_INVESTMENT_KRW, Math.floor(numeric)));
}

/**
 * 서버 상한까지만 적용하고, 요청값은 그대로 보존해 캡핑 사실을 보여준다.
 *
 * maximumKnown=false 는 "서버 상한을 아직 못 읽었다"는 뜻이다. 이때 3배 같은 값을
 * 상한으로 단정해 화면에 '서버 상한 3배'라고 쓰면 없는 사실을 지어내는 것이다
 * (정책 상한은 10배인데 3배로 표시되던 결함). 값은 그대로 두고 표시만 미확인으로 낸다.
 */
export function capPaperLeverage(requested: unknown, serverMaximum: unknown) {
  const maximumKnown = Number.isFinite(Number(serverMaximum)) && Number(serverMaximum) >= 1;
  const max = maximumKnown
    ? Math.floor(Number(serverMaximum))
    : DEFAULT_PAPER_EXECUTION_PREFERENCE.leverage;
  const requestedNumber = Number(requested);
  const requestedSafe = Number.isFinite(requestedNumber) && requestedNumber >= 1
    ? Math.floor(requestedNumber)
    : DEFAULT_PAPER_EXECUTION_PREFERENCE.leverage;
  const applied = Math.min(requestedSafe, max);
  return {
    requested: requestedSafe,
    applied,
    maximum: max,
    maximumKnown,
    capped: requestedSafe > applied,
  };
}

/** 모의 주문 명목가치 = 투자금액 × 레버리지. 수수료·슬리피지는 서버 계산이 담당한다. */
export function paperOrderNotionalKrw(investmentKrw: number, leverage: number) {
  const amount = normalizePaperInvestmentKrw(investmentKrw);
  const { applied } = capPaperLeverage(leverage, leverage);
  return amount * applied;
}

export function readPaperExecutionPreference(storage: Pick<Storage, 'getItem'> | null | undefined): PaperExecutionPreference {
  if (!storage) return DEFAULT_PAPER_EXECUTION_PREFERENCE;
  try {
    const raw = storage.getItem(PAPER_EXECUTION_STORAGE_KEY);
    if (!raw) return DEFAULT_PAPER_EXECUTION_PREFERENCE;
    const parsed = JSON.parse(raw) as Partial<PaperExecutionPreference>;
    return {
      market: isPaperExecutionMarket(parsed.market) ? parsed.market : DEFAULT_PAPER_EXECUTION_PREFERENCE.market,
      investmentKrw: normalizePaperInvestmentKrw(parsed.investmentKrw),
      leverage: capPaperLeverage(parsed.leverage, Number.MAX_SAFE_INTEGER).applied,
    };
  } catch {
    return DEFAULT_PAPER_EXECUTION_PREFERENCE;
  }
}

export function writePaperExecutionPreference(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  preference: PaperExecutionPreference,
) {
  if (!storage) return;
  storage.setItem(PAPER_EXECUTION_STORAGE_KEY, JSON.stringify(preference));
}

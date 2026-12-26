/**
 * Bottom Hunter CRYPTO ULTIMATE — 전략 평가 공통 타입.
 * TYPE A / TYPE B 는 서로 다른 모듈에서 독립적으로 평가하며 이 타입만 공유한다.
 */
import type { CryptoMarket, CryptoStrategyType, Tri } from './crypto-config';
import type {
  CryptoCandle, CryptoDerivativesSnapshot, CryptoFlowBar, CryptoOrderbookSnapshot,
} from './crypto-data';

export interface ConditionResult {
  id: string;
  status: Tri;
  detail: string;
}

export interface RiskVerdict {
  blocked: boolean;
  reasons: string[];
  notes: string[];
}

export interface StrategyContext {
  market: CryptoMarket;
  symbol: string;
  asof: number;
  d1: readonly CryptoCandle[];
  h4: readonly CryptoCandle[];
  h1: readonly CryptoCandle[];
  m15: readonly CryptoCandle[];
  m5: readonly CryptoCandle[];
  /** 확정·완전 커버리지 15m flow 봉(오름차순) */
  flow15m: readonly CryptoFlowBar[];
  flow5m: readonly CryptoFlowBar[];
  orderbook: CryptoOrderbookSnapshot | null;
  derivatives: CryptoDerivativesSnapshot | null;
  risk: RiskVerdict;
}

export interface StrategyEvaluation {
  strategy: CryptoStrategyType;
  strategyVersion: string;
  signalBarTime: number | null;
  signalBarCloseTime: number | null;
  referencePrice: number | null;
  direction: 'LONG' | 'SHORT' | 'UNSPECIFIED';
  directionBasis: string;
  required: ConditionResult[];
  confirms: ConditionResult[];
  requiredAllPassed: boolean;
  requiredPassedCount: number;
  requiredTotal: number;
  confirmPassedCount: number;
  confirmTotal: number;
  failedRequired: string[];
  unknownRequired: string[];
  unknownConfirms: string[];
  score: number | null;
  scoreBasis: string;
  invalidationPrice: number | null;
  invalidationSummary: string;
  vetoReason: string | null;
  exitPolicyVersion: string;
}

export function passedCount(results: readonly ConditionResult[]): number {
  return results.filter((r) => r.status === 'T').length;
}
export function failedIds(results: readonly ConditionResult[]): string[] {
  return results.filter((r) => r.status === 'F').map((r) => r.id);
}
export function unknownIds(results: readonly ConditionResult[]): string[] {
  return results.filter((r) => r.status === 'U').map((r) => r.id);
}

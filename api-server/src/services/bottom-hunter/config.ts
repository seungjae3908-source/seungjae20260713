/**
 * Bottom Hunter — 시장 전체 상승 초기 후보 조건검색기 (S1.0)
 *
 * 관찰 전용(executionAuthority=NONE). 주문/자동매매 코드 경로 없음.
 * 모든 임계값·가중치는 P0-REG(사전 등록)이며 평가 후 사후 조정하지 않는다.
 * 목록 변경 시 PARAMS_VERSION을 올리고 새 버전으로 등록한다.
 */

export type LaneId = 'KR' | 'US' | 'SPOT' | 'FUTURES';
export type GroupId = 'E1' | 'E2' | 'E3' | 'E4' | 'E5' | 'E6';
export type Tri = 'T' | 'F' | 'U';

export const BOTTOM_HUNTER_SPEC = 'S1.0';
export const BOTTOM_HUNTER_PARAMS_VERSION = 'P0-REG-2026-12-27';

export interface LaneConfig {
  id: LaneId;
  label: string;
  currency: 'KRW' | 'USD' | 'USDT';
  primarySuffix: string;
  primaryTfLabel: '1D' | '4H';
  auxSuffix: string;
  minHistory: number;
  /** 유니버스 스냅샷의 20일 중위 거래대금 하한 */
  liqMin: number;
  /** 최근 20봉 수익률 상한(이미 급등한 종목 배제) */
  volCap20: number;
  structureWindow: number;
  breakoutWindow: number;
  swingWindow: number;
  ttlBars: number;
  cooldownBars: number;
  failPct: number;
  failAtrMult: number;
  /** 마지막 닫힌 봉이 이보다 오래되면 신선도 경고(초) */
  maxBarAgeSec: number;
  weights: Record<GroupId, number>;
  hasFlows: boolean;
  /** 미보유·미구현 그룹 사유 코드 */
  unavailableGroups: Partial<Record<GroupId, string>>;
}

/** 초기 등록값(P0-REG). 평가 결과를 보고 사후에 바꾸지 않는다. */
export const LANE_CONFIGS: Record<LaneId, LaneConfig> = {
  KR: {
    id: 'KR',
    label: '한국 주식',
    currency: 'KRW',
    primarySuffix: '_1D.json',
    primaryTfLabel: '1D',
    auxSuffix: '_60m.json',
    minHistory: 120,
    liqMin: 300_000_000,
    volCap20: 0.25,
    structureWindow: 20,
    breakoutWindow: 20,
    swingWindow: 10,
    ttlBars: 12,
    cooldownBars: 5,
    failPct: 0.08,
    failAtrMult: 1.5,
    maxBarAgeSec: 7 * 24 * 3600,
    weights: { E1: 0.25, E2: 0.08, E3: 0.25, E4: 0.17, E5: 0.10, E6: 0.15 },
    hasFlows: true,
    unavailableGroups: {},
  },
  US: {
    id: 'US',
    label: '미국 주식',
    currency: 'USD',
    primarySuffix: '_1D.json',
    primaryTfLabel: '1D',
    auxSuffix: '_60m.json',
    minHistory: 120,
    liqMin: 1_000_000,
    volCap20: 0.25,
    structureWindow: 20,
    breakoutWindow: 20,
    swingWindow: 10,
    ttlBars: 12,
    cooldownBars: 5,
    failPct: 0.08,
    failAtrMult: 1.5,
    maxBarAgeSec: 7 * 24 * 3600,
    weights: { E1: 0.28, E2: 0.10, E3: 0.28, E4: 0, E5: 0.12, E6: 0.22 },
    hasFlows: false,
    unavailableGroups: { E4: 'FLOW_DATA_NOT_AVAILABLE_US' },
  },
  SPOT: {
    id: 'SPOT',
    label: '가상자산 현물',
    currency: 'KRW',
    primarySuffix: '_4H.json',
    primaryTfLabel: '4H',
    auxSuffix: '_60m.json',
    minHistory: 180,
    liqMin: 100_000_000,
    volCap20: 0.30,
    structureWindow: 30,
    breakoutWindow: 20,
    swingWindow: 15,
    ttlBars: 18,
    cooldownBars: 12,
    failPct: 0.10,
    failAtrMult: 1.5,
    maxBarAgeSec: 36 * 3600,
    weights: { E1: 0.25, E2: 0.07, E3: 0.28, E4: 0, E5: 0.15, E6: 0.18 },
    hasFlows: false,
    unavailableGroups: { E4: 'FLOW_DATA_NOT_AVAILABLE_SPOT' },
  },
  FUTURES: {
    id: 'FUTURES',
    label: '가상자산 선물',
    currency: 'USDT',
    primarySuffix: '_4H.json',
    primaryTfLabel: '4H',
    auxSuffix: '_60m.json',
    minHistory: 180,
    liqMin: 1_000_000,
    volCap20: 0.30,
    structureWindow: 30,
    breakoutWindow: 20,
    swingWindow: 15,
    ttlBars: 18,
    cooldownBars: 12,
    failPct: 0.10,
    failAtrMult: 1.5,
    maxBarAgeSec: 36 * 3600,
    weights: { E1: 0.25, E2: 0.07, E3: 0.28, E4: 0.15, E5: 0.10, E6: 0.15 },
    hasFlows: false,
    // 펀딩·OI 연결은 P6(데이터 확장)에서 활성화한다. 그 전까지는 U(미구현)로 남긴다.
    unavailableGroups: { E4: 'FUNDING_OI_NOT_CONNECTED_YET' },
  },
};

export const LANE_IDS: LaneId[] = ['KR', 'US', 'SPOT', 'FUTURES'];

export const GROUP_LABELS: Record<GroupId, string> = {
  E1: '구조',
  E2: '압축·변동성',
  E3: '거래량·거래대금',
  E4: '수급·포지셔닝',
  E5: 'VWAP·가격대',
  E6: '추세전환',
};

/**
 * 코인선물 거미줄 엔진 런타임 — 모의투자와 실거래를 같은 신호로 동시에 돌린다.
 *
 * - 모의(paper): 엔진 표(paper_positions/paper_trades)에 가상 체결을 기록한다. API 주문 없음.
 * - 실거래(live): 같은 신호를 빗겟 선물 API로 보낸다. 자격증명·스위치가 없으면 '차단'으로 기록하고
 *   모의는 계속 진행한다(실거래 실패가 모의를 멈추지 않는다).
 * - 긴급정지: 자동 진입 포지션(이 엔진이 연 포지션)만 청산한다. 수동 포지션은 건드리지 않는다.
 * - 일시정지: 미체결 주문 취소만 수행한다(엔진은 시장가만 사용하므로 미체결이 없으면 아무 것도 취소하지 않는다).
 */
import { createHmac } from 'node:crypto';
import {
  DEFAULT_WEB_GRID_CONFIG,
  WEB_GRID_WARNINGS,
  emptyRiskState,
  estimateLiquidationPrice,
  evaluateEntryRisk,
  evaluateExit,
  evaluateGridAdd,
  exitPrices,
  applyGridAdd,
  kstDayKey,
  leverageForVolatility,
  marginRatioPercent,
  minutesUntilTimeStop,
  openGridPosition,
  positionMarginPnlPercent,
  positionMarginPnlUsdt,
  protectionOrderPrices,
  realizedPnlUsdt,
  registerTradeOutcome,
  requiredMarginForTrade,
  rollRiskDay,
  slotMargins,
  trailingStopLevel,
  type GridPosition,
  type WebGridConfig,
  type WebGridMode,
  type WebGridRiskState,
  type WebGridSide,
  type WebGridType,
  WEB_GRID_TYPE_LABEL,
} from './futures-web-grid-engine';
import {
  buildPastReview,
  createDefaultPipelineAiCaller,
  pipelineSignalFresh,
  readPipelineRuns,
  runsToday,
  runAgentPipeline,
  type AgentContext,
  type AgentPipelineRun,
  type PipelineResult,
} from './futures-web-grid-agent-pipeline';
import { getCryptoCommunityUpdates } from './crypto-news.service';
import { notifyWebGridTradesWithBacklog } from './futures-web-grid-telegram.service';
import type { WebGridAiDecision } from './futures-web-grid-ai.service';
import { syncWebGridChartPolicyLedger } from './futures-web-grid-chart-learning.service';
import { syncWebGridSignalSearchPolicyLedger } from './futures-web-grid-signal-search-learning.service';
import {
  deriveWebGridAiClosePolicy,
  deriveWebGridEntryPolicy,
  readWebGridLearningRecords,
  readWebGridPositionExtreme,
  recordWebGridLearningEntry,
  recordWebGridLearningExit,
  summarizeWebGridAiCloses,
  syncWebGridPolicyLedger,
  trackWebGridPositionExtreme,
  WEB_GRID_AI_CLOSE_BASE_CONFIDENCE,
  WEB_GRID_AI_CLOSE_BASE_MIN_HOLD_MINUTES,
  WEB_GRID_ENTRY_BASE_CONFIDENCE,
  WEB_GRID_LATE_NIGHT_KST_HOURS,
  type WebGridAiClosePolicy,
  type WebGridEntryPolicy,
} from './futures-web-grid-learning.service';
import {
  computeCryptoMarketRegime, marketRegimeAllowsSide, readCryptoMarketRegime, readFreshCryptoMarketRegime,
  writeCryptoMarketRegime, type CryptoMarketRegime,
} from './crypto-market-regime.service';
import {
  appendTrade,
  readEngineConfig,
  readEngineState,
  readPositions,
  readRiskTables,
  readSessionState,
  readSpiderGridState,
  readTrades,
  webGridDataDir,
  writeEngineState,
  writePositions,
  writeRiskTables,
  writeSessionState,
  writeSpiderGridState,
  type SpiderGridStateRow,
  type WebGridEngineState,
  type WebGridRiskTables,
  type WebGridTrade,
  readSessionHistory,
  startSessionRound,
  endSessionRound,
} from './futures-web-grid-store';

/** 청산 후 같은 종목 재진입 금지 쿨다운(유지: 30분). */
export const WEB_GRID_REENTRY_COOLDOWN_MINUTES = 30;
export const WEB_GRID_REENTRY_COOLDOWN_MS = WEB_GRID_REENTRY_COOLDOWN_MINUTES * 60_000;
/**
 * AI 확인 없이 규칙 폴백(pipeline:rule_fallback)으로 동시 보유할 수 있는 최대 종목 수.
 * 무료 AI 쿼터 소진 시 폴백 롱 신호가 한 방향으로 몰려(실측: 12분에 4종목 롱) 편중되는 것을 막는다.
 * AI 13인 확인 신호는 이 상한과 무관하게 기존 maxPositions 까지 허용한다.
 */
export const WEB_GRID_MAX_OPEN_RULE_FALLBACK = 5;
/** AI 13인 파이프라인 1회 최대 실행 시간 — 초과 시 중단하고 다음 주기에 새로 분석(고착 방지). */
// AI 호출 예산(에이전트 1콜 ~30초 × 5단계 + 유료 폴백)을 수용해야 정상 실행이 중간에 버려지지 않는다.
// 150초일 때 제공자 지연 상황에서 PIPELINE_TIMEOUT 이 반복되어 파이프라인 기록이 갱신되지 않았다(2026-12-21).
export const WEB_GRID_PIPELINE_TIMEOUT_MS = 240_000;
/** 보유 포지션 AI 관리 판단 주기 — 무료 한도 보호를 위해 5분(결정 TTL 10분 이내 유지). */
// 2026-12-20: AI 결정 TTL(10분)과 같은 주기로 맞춰 무료 제공자 호출량을 절반으로 줄인다.
// (기존 5분 주기는 유효한 10분 결정을 버리고 다시 묻는 낭비였다.)
/**
 * 모드별 신규 진입 최소 확신도.
 * live 는 학습 기준(80/85)을 그대로 유지한다.
 * paper 는 2026-12-20까지 70까지 허용해 표본을 모았으나, 확신도 70~81 구간이 -55.66USDT,
 * 82+ 구간이 +35.64USDT(청산 48건)로 확인돼(2026-12-21) 하한을 82로 상향했다.
 * 2026-12-22: live 학습 기준이 85로 고정되며 paper 도 85가 되어 표본이 멈추는 문제를 막기 위해
 * paper 는 탐색 하한 80으로 분리한다(가상 자금, live 기준은 학습값 유지).
 */
export const WEB_GRID_PAPER_MIN_CONFIDENCE = 82;
/**
 * paper 전용 탐색 하한(2026-12-22).
 * live 학습 기준이 85로 고정되면 paper 도 85가 되어 80~84 구간의 전진 증거가 더 이상 쌓이지 않는다
 * (live 표본 33건·중확신 표본 정체 → 학습 정책 갱신 불가). paper 는 가상 자금이므로 80 까지
 * 허용해 새 손익비(1.5R)·리스크(1%) 환경에서 80~84 구간의 전진 검증 표본을 계속 수집한다.
 * live 진입 기준은 학습값(현재 85)을 그대로 유지한다.
 */
export const WEB_GRID_PAPER_EXPLORATION_CONFIDENCE = 80;
export function effectiveEntryMinConfidence(
  mode: 'paper' | 'live',
  entryPolicy?: { minEntryConfidence?: number | null } | null,
): number {
  const learned = entryPolicy?.minEntryConfidence ?? WEB_GRID_ENTRY_BASE_CONFIDENCE;
  if (mode === 'paper') return WEB_GRID_PAPER_EXPLORATION_CONFIDENCE;
  return learned;
}

/**
 * 숏 신규 진입 허용 여부(모드별).
 * 청산 표본 분석(2026-12-21): live 숏 16건 -89.25USDT, paper 숏 9건 -29.29USDT(롱은 각각 +14.81, +9.27).
 * - live: 계속 기본 차단. 충분한 전진 근거가 쌓이면 FUTURES_WEB_GRID_ALLOW_SHORT=1 로만 해제한다.
 * - paper: 2026-12-22 대표 승인 — paper 전용 숏 검증 규칙(손절 2%·TP 10% ROE·리스크 0.5%·
 *   반등 거부 확인·확신도 80+·물타기 금지)을 통과한 신호만 진입시켜 표본을 쌓는다.
 *   롤백: FUTURES_WEB_GRID_PAPER_SHORT=0 (또는 false).
 */
export function shortEntryAllowed(mode: WebGridMode = 'live', env: NodeJS.ProcessEnv = process.env): boolean {
  if (mode === 'paper') {
    const raw = env.FUTURES_WEB_GRID_PAPER_SHORT;
    if (raw == null || raw.trim() === '') return true;
    return raw === '1' || raw === 'true';
  }
  const flag = env.FUTURES_WEB_GRID_ALLOW_SHORT ?? env.FUTURES_WEB_GRID_ALLOW_LIVE_SHORT;
  return flag === '1' || flag === 'true';
}

/** paper 전용 숏 검증 규칙 상수(2026-12-22 대표 승인). */
export const WEB_GRID_SHORT_PAPER_MIN_CONFIDENCE = 80;
/** AI 손절가 허용 최대 거리(현재가 대비 %) — 손절 2% 초과 신호는 제외. */
export const WEB_GRID_SHORT_MAX_STOP_PRICE_PCT = 2;
/** 숏 목표 익절(증거금 %, ROE +10% — 5배에서 가격 -2%). */
export const WEB_GRID_SHORT_TP_MARGIN_PCT = 10;
/** 숏 손절 가격 거리(%) — 5배에서 증거금 -10%. */
export const WEB_GRID_SHORT_SL_PRICE_PCT = 2;
/** 숏 1회 리스크(자본 %) — 롱 1%의 절반. */
export const WEB_GRID_SHORT_RISK_PCT = 0.5;

/**
 * paper 숏 진입 검증 게이트 — 통과하지 못하면 사유를 돌려준다.
 * 1) AI 13인 확인 신호만(규칙 폴백 숏 금지)
 * 2) 확신도 80 이상
 * 3) AI 손절가가 현재가 위 2% 이내
 * 4) 반등 거부 확인: 현재가 < EMA20(반등이 EMA20을 회복하지 못함) && MACD 히스토그램 < 0
 */
export function paperShortValidationBlock(
  signal: Pick<WebGridPipelineSignalLike, 'source' | 'confidence' | 'stopLoss' | 'ema20' | 'macdHistogram'> | null | undefined,
  price: number | null | undefined,
): string | null {
  if (!signal) return 'SHORT_SIGNAL_MISSING';
  // 실행 평면 규칙 전용(2026-12-23): AI 확인(pipeline:ai13) 의존을 제거한다.
  // 규칙 신호(pipeline:rule_fallback)도 동일한 가격 구조(손절 거리·반등 거부)를 통과하면 허용한다.
  if (signal.source !== 'pipeline:rule_fallback' && signal.source !== 'pipeline:ai13') {
    return 'SHORT_SIGNAL_SOURCE_INVALID';
  }
  const px = finite(price) && (price as number) > 0 ? price as number : null;
  if (px == null) return 'SHORT_PRICE_UNAVAILABLE';
  const stop = signal.stopLoss;
  if (!finite(stop) || (stop as number) <= px) return 'SHORT_STOP_INVALID';
  const stopPct = (((stop as number) - px) / px) * 100;
  if (stopPct > WEB_GRID_SHORT_MAX_STOP_PRICE_PCT + 1e-9) return `SHORT_STOP_ABOVE_${WEB_GRID_SHORT_MAX_STOP_PRICE_PCT}PCT`;
  const belowEma20 = finite(signal.ema20) && (signal.ema20 as number) > 0 && px < (signal.ema20 as number);
  const macdNegative = finite(signal.macdHistogram) && (signal.macdHistogram as number) < 0;
  if (!belowEma20 || !macdNegative) return 'SHORT_REBOUND_NOT_REJECTED';
  return null;
}

/** 숏 전용 진입 설정 — 물타기 금지(1칸) · 리스크 0.5% · TP 10% ROE · SL 가격 2%. */
export function shortEntryConfig(
  config: WebGridConfig,
  leverage: number,
  options: { allowAveraging?: boolean } = {},
): WebGridConfig {
  const lev = finite(leverage) && leverage > 0 ? leverage : config.leverageMin;
  return {
    ...config,
    // 기본은 물타기 금지(1칸). paper 실험에서만 allowAveraging 으로 4칸(1/4 분할)을 허용한다.
    maxSlots: options.allowAveraging === true ? config.maxSlots : 1,
    riskPerTradePct: WEB_GRID_SHORT_RISK_PCT,
    tpMarginPct: WEB_GRID_SHORT_TP_MARGIN_PCT,
    slMarginPct: WEB_GRID_SHORT_SL_PRICE_PCT * lev,
  };
}

/** paper 롱·숏 물타기 실험 상수(2026-12-22 대표 지시: 숏도 물타기, 롱숏 모두 paper 진행). */
export const WEB_GRID_PAPER_GRID_MAX_SLOTS = 4;
/** 1/4 분할 — 1차·추가 3칸 동일 비중(4칸 합계 = 필요증거금 100%, 리스크 유지). */
export const WEB_GRID_PAPER_GRID_SLOT_FRACTION = 0.25;
/**
 * 추가칸 최소 역방향 변동(직전 체결가 대비 %).
 * 롱 1.2% — SL 3%(15% 증거금) 구간에서도 손절 근접 가드(0.5%) 전에 4칸이 모두 채워지는 간격.
 */
export const WEB_GRID_PAPER_GRID_ADD_STEP_PCT = 1.2;
/** 숏 0.7% — SL 가격 2%(증거금 10%) 구간 안에서 4칸이 채워지도록 더 촘촘히 둔다. */
export const WEB_GRID_PAPER_SHORT_ADD_STEP_PCT = 0.7;
/** paper 거미줄 익절: 증거금 +10% ROE(5배 → 가격 ±2%). */
export const WEB_GRID_PAPER_GRID_TP_MARGIN_PCT = 10;
/** paper 롱 거미줄 손절: 증거금 -15%(5배 → 가격 -3%). 숏은 숏 전용 2% 가격 손절을 쓴다. */
export const WEB_GRID_PAPER_GRID_SL_MARGIN_PCT = 15;

/** paper 물타기 실험 스위치 — 기본 on. 롤백: FUTURES_WEB_GRID_PAPER_GRID=0. */
export function paperGridExperimentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.FUTURES_WEB_GRID_PAPER_GRID;
  if (raw == null || raw.trim() === '') return true;
  return raw === '1' || raw === 'true';
}

/**
 * paper 전용 거미줄 설정(롱·숏 공통): 4칸 1/4 분할 · 1.5% 역방향 간격 · TP 10% ROE · 롱 SL 15%.
 * 고정 절대 TP/SL + 트레일링 비활성으로 시뮬레이션 F3(고정 익절 10% ROE)를 그대로 검증한다.
 */
export function paperGridConfig(config: WebGridConfig): WebGridConfig {
  return {
    ...config,
    maxSlots: WEB_GRID_PAPER_GRID_MAX_SLOTS,
    firstSlotFraction: WEB_GRID_PAPER_GRID_SLOT_FRACTION,
    addSlotFraction: WEB_GRID_PAPER_GRID_SLOT_FRACTION,
    minAddStepPct: WEB_GRID_PAPER_GRID_ADD_STEP_PCT,
    tpMarginPct: WEB_GRID_PAPER_GRID_TP_MARGIN_PCT,
    slMarginPct: WEB_GRID_PAPER_GRID_SL_MARGIN_PCT,
  };
}

/** 숏 절대 익절/손절 가격 — TP 10% ROE(가격 -2% @5x) · SL 가격 +2%. */
export function shortExitPrices(
  price: number,
  leverage: number,
): { takeProfitPrice: number; stopLossPrice: number } {
  const lev = finite(leverage) && leverage > 0 ? leverage : 1;
  const tpMove = WEB_GRID_SHORT_TP_MARGIN_PCT / (lev * 100);
  return {
    takeProfitPrice: price * (1 - tpMove),
    stopLossPrice: price * (1 + WEB_GRID_SHORT_SL_PRICE_PCT / 100),
  };
}

export const WEB_GRID_AI_MANAGE_INTERVAL_MS = 10 * 60_000;
/**
 * AI CLOSE 2회 확인 창 — 한 번의 AI 판단(노이즈 포함)으로 바로 청산하지 않고,
 * 다음 관리 주기(10분 뒤)에 CLOSE가 다시 확인되면 청산한다. 창 안에 재확인이 없으면 폐기.
 */
export const WEB_GRID_AI_CLOSE_CONFIRM_WINDOW_MS = 25 * 60_000;

/** AI CLOSE 2회 확인 — 첫 CLOSE는 보류(HOLD 강등)하고 pendingCloseAt을 남긴다. 창 안의 두 번째 CLOSE만 통과. */
export function confirmWebGridAiClose(input: {
  decision: WebGridAiDecision;
  pendingCloseAt: number | null;
  nowMs: number;
}): { decision: WebGridAiDecision; pendingCloseAt: number | null } {
  const { decision, pendingCloseAt, nowMs } = input;
  if (decision.action !== 'CLOSE') return { decision, pendingCloseAt: null };
  if (pendingCloseAt != null && nowMs - pendingCloseAt <= WEB_GRID_AI_CLOSE_CONFIRM_WINDOW_MS) {
    return { decision, pendingCloseAt: null };
  }
  return {
    decision: { ...decision, action: 'HOLD', downgradedFrom: 'CLOSE', guard: 'CLOSE_NEEDS_CONFIRM' },
    pendingCloseAt: nowMs,
  };
}

export type WebGridCandle = { openTimeMs: number; open: number; high: number; low: number; close: number; volume: number };

export type WebGridSignal = {
  side: WebGridSide;
  /** AI가 확인한 그리드 유형(상승형/횡보형/하락형) */
  gridType?: WebGridType | null;
  atMs: number;
  source: string;
  id: string;
};

export type WebGridMarketSnapshot = {
  symbol: string;
  price: number;
  atrPct: number | null;
  change24hPct: number | null;
  candles: WebGridCandle[];
};

export type WebGridLiveOrder = {
  symbol: string;
  side: WebGridSide;
  action: 'open' | 'add' | 'close';
  quantity: number;
  leverage: number;
  reduceOnly: boolean;
  /** 주문 출처 태그 — 정지 시 자동 주문(webgrid-auto-)만 취소하기 위해 구분한다. */
  clientTag?: 'auto' | 'manual';
};

export type WebGridLiveExecutor = (order: WebGridLiveOrder) => Promise<{ ok: boolean; orderId?: string | null; error?: string | null }>;

export type WebGridTickEvent = {
  mode: WebGridMode;
  action: 'open' | 'add' | 'close';
  symbol: string;
  side: WebGridSide;
  price: number;
  quantity: number;
  marginUsdt: number;
  leverage: number;
  slot: number;
  reason: string | null;
  pnlUsdt: number | null;
  gridType?: WebGridType | null;
};

export type WebGridTickResult = {
  at: string;
  status: 'OK' | 'NO_PRICE';
  events: WebGridTickEvent[];
  signal: { side: WebGridSide; source: string; ageMinutes: number } | null;
  pipeline: { id: string; decision: string; confidence: number | null; status: string; source: string } | null;
  leverage: number | null;
  actions: string[];
  paper: WebGridModeSummary;
  live: WebGridModeSummary & { liveEnabled: boolean; liveBlockReason: string | null };
};

export type WebGridModeSummary = {
  equityUsdt: number;
  usedMarginUsdt: number;
  openPositions: number;
  realizedPnlTodayUsdt: number;
  consecutiveLosses: number;
  cooldownUntil: string | null;
  tradesToday: number;
};

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function webGridConfigFromEnv(env: NodeJS.ProcessEnv = process.env): WebGridConfig {
  const num = (key: string, fallback: number) => {
    const raw = env[key];
    if (raw == null || raw.trim() === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  const leverage = Math.min(125, Math.max(1, Math.round(num('FUTURES_WEB_GRID_LEVERAGE', DEFAULT_WEB_GRID_CONFIG.leverageMin))));
  // 종목 확대에 맞춘 1회 리스크(%) — 기본 2%. 운용자본의 이 비율이 손절 시 리스크가 된다.
  const riskRaw = num('FUTURES_WEB_GRID_RISK_PCT', DEFAULT_WEB_GRID_CONFIG.riskPerTradePct);
  const riskPerTradePct = Math.min(10, Math.max(0.1, riskRaw));
  // 트레일링 스톱(증거금 %): 0 이하로 두면 비활성(기존 고정 익절 사용).
  const trailArmRaw = Number(env.FUTURES_WEB_GRID_TRAIL_ARM_MARGIN_PCT);
  const trailGapRaw = Number(env.FUTURES_WEB_GRID_TRAIL_GAP_MARGIN_PCT);
  const trailArmMarginPct = Number.isFinite(trailArmRaw)
    ? Math.max(0, Math.min(50, trailArmRaw))
    : DEFAULT_WEB_GRID_CONFIG.trailArmMarginPct;
  const trailGapMarginPct = Number.isFinite(trailGapRaw)
    ? Math.max(0, Math.min(50, trailGapRaw))
    : DEFAULT_WEB_GRID_CONFIG.trailGapMarginPct;
  return {
    ...DEFAULT_WEB_GRID_CONFIG,
    symbol: env.FUTURES_WEB_GRID_SYMBOL?.trim() || DEFAULT_WEB_GRID_CONFIG.symbol,
    capitalUsdt: num('FUTURES_WEB_GRID_CAPITAL_USDT', DEFAULT_WEB_GRID_CONFIG.capitalUsdt),
    maxPositions: Math.max(1, Math.round(num('FUTURES_WEB_GRID_MAX_POSITIONS', DEFAULT_WEB_GRID_CONFIG.maxPositions))),
    // 물타기(추가칸) 끄기: FUTURES_WEB_GRID_MAX_SLOTS=1 이면 추가칸 없이 1칸만 운용한다.
    maxSlots: Math.max(1, Math.round(num('FUTURES_WEB_GRID_MAX_SLOTS', DEFAULT_WEB_GRID_CONFIG.maxSlots))),
    // 레버리지 고정 상한 정책 제거 — 환경설정에서 입력한 배율(저장값)을 따른다.
    leverageMin: leverage,
    leverageMax: leverage,
    riskPerTradePct,
    trailArmMarginPct,
    trailGapMarginPct,
  };
}

/**
 * 엔진 운용자본: 환경변수 기본값 대신 환경설정에서 입력한 코인선물 투입자본을
 * 환율로 환산해 저장한 engine_config.capitalUsdt 가 있으면 그 값을 쓴다.
 * 저장값이 없거나 환율을 못 읽어 비어 있으면 env 기본값으로 조용히 폴백한다(0 으로 지어내지 않음).
 */
export function webGridConfigWithStoredCapital(
  env: NodeJS.ProcessEnv = process.env,
  dir: string = webGridDataDir(),
): WebGridConfig {
  const base = webGridConfigFromEnv(env);
  const stored = readEngineConfig(dir);
  const leverage = stored.leverage != null && Number.isFinite(stored.leverage) && stored.leverage > 0
    ? Math.min(125, Math.max(1, Math.round(stored.leverage)))
    : null;
  const tpMarginPct = stored.tpMarginPct != null && Number.isFinite(stored.tpMarginPct) && stored.tpMarginPct > 0
    ? stored.tpMarginPct : null;
  const slMarginPct = stored.slMarginPct != null && Number.isFinite(stored.slMarginPct) && stored.slMarginPct > 0
    ? stored.slMarginPct : null;
  return {
    ...base,
    ...(stored.capitalUsdt != null && Number.isFinite(stored.capitalUsdt) && stored.capitalUsdt > 0
      ? { capitalUsdt: stored.capitalUsdt }
      : {}),
    ...(leverage != null ? { leverageMin: leverage, leverageMax: leverage } : {}),
    ...(tpMarginPct != null ? { tpMarginPct } : {}),
    ...(slMarginPct != null ? { slMarginPct } : {}),
  };
}

/**
 * 규칙 신호: 5분 완료봉 EMA20/EMA60 정렬 + RSI14 과열 제외. AI 판정이 없어도 규칙만으로 진행한다.
 * 상위 시간봉 추세(htf: 1H·4H EMA20/50)가 주어지면 그 방향과 정렬되고 현재가가 5m EMA20 위(롱)/아래(숏)일 때만
 * 신호를 낸다. 백테스트(비트겟 5m 12종목 18일, 왕복비용 0.16%): 기존 규칙 순 −0.096% → 1H·4H 정렬+EMA20 확인
 * +0.043%(기준 손절 2ATR·목표 4ATR) / +0.081%(목표 6ATR). 추세 역행 5m 신호를 걸러내는 것이 핵심이다.
 * htf 가 없으면(조회 실패) 기존 규칙 그대로 동작한다.
 */
export function webGridRuleSignal(candles: WebGridCandle[], htf?: WebGridHtfTrend | null): { side: WebGridSide; reason: string } | null {
  const closed = candles.slice(0, -1).slice(-120);
  if (closed.length < 60) return null;
  const closes = closed.map((candle) => candle.close);
  const ema = (period: number) => {
    const k = 2 / (period + 1);
    let value = closes[0];
    for (let i = 1; i < closes.length; i += 1) value = closes[i] * k + value * (1 - k);
    return value;
  };
  const ema20 = ema(20);
  const ema60 = ema(60);
  // RSI14 (Wilder 단순화)
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - 14; i < closes.length; i += 1) {
    const change = closes[i] - closes[i - 1];
    if (change >= 0) gains += change;
    else losses -= change;
  }
  const rs = losses === 0 ? Number.POSITIVE_INFINITY : gains / losses;
  const rsi = losses === 0 ? 100 : 100 - 100 / (1 + rs);
  const close = closes[closes.length - 1];
  const htfSides = htf ? [htf.h1, htf.h4].filter((side): side is WebGridSide => side === 'long' || side === 'short') : [];
  const htfAligned = (side: WebGridSide) => htfSides.length === 0 || htfSides.every((value) => value === side);
  const htfLabel = htfSides.length > 0
    ? ` · 1H ${htf?.h1 ?? '—'} · 4H ${htf?.h4 ?? '—'} 정렬확인`
    : '';
  if (ema20 > ema60 && rsi < 70) {
    if (htfSides.length > 0 && (!htfAligned('long') || !(close > ema20))) return null;
    return { side: 'long', reason: `EMA20>EMA60 · RSI ${rsi.toFixed(1)}${htfLabel}` };
  }
  if (ema20 < ema60 && rsi > 30) {
    if (htfSides.length > 0 && (!htfAligned('short') || !(close < ema20))) return null;
    return { side: 'short', reason: `EMA20<EMA60 · RSI ${rsi.toFixed(1)}${htfLabel}` };
  }
  return null;
}

export function atrPercentFromCandles(candles: WebGridCandle[], period = 14): number | null {
  const closed = candles.slice(0, -1);
  if (closed.length < period + 1) return null;
  const recent = closed.slice(-period - 1);
  let sum = 0;
  for (let i = 1; i < recent.length; i += 1) {
    const prevClose = recent[i - 1].close;
    const tr = Math.max(
      recent[i].high - recent[i].low,
      Math.abs(recent[i].high - prevClose),
      Math.abs(recent[i].low - prevClose),
    );
    sum += tr;
  }
  const atr = sum / period;
  const lastClose = recent[recent.length - 1].close;
  if (!(lastClose > 0) || !(atr > 0)) return null;
  return (atr / lastClose) * 100;
}

const BITGET_BASE = 'https://api.bitget.com';
/** 거래소 REST 호출 타임아웃 — 응답이 멈춰도 틱(30초 주기)이 영구 고착되지 않게 한다. */
const BITGET_FETCH_TIMEOUT_MS = 10_000;

export async function readBitgetWebGridMarket(symbol: string, fetchImpl: typeof fetch = fetch): Promise<WebGridMarketSnapshot | null> {
  // AbortSignal.timeout 만으로는 응답 본문 스트림이 멈출 때 fetch 프로미스가 끝나지 않는다 —
  // 하드 타임아웃으로 틱·파이프라인 고착을 막는다(2026-12-21 실측: htfTrends 단계 300초+ 고착).
  const response = await withHardTimeout(
    fetchImpl(
      `${BITGET_BASE}/api/v2/mix/market/candles?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&granularity=5m&limit=200`,
      { signal: AbortSignal.timeout(10_000) },
    ),
    11_000, null,
  );
  if (!response || !response.ok) return null;
  const body = await withHardTimeout(response.json() as Promise<{ data?: unknown }>, 11_000, null);
  if (!body || !Array.isArray(body.data)) return null;
  const candles: WebGridCandle[] = [];
  for (const row of body.data) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const openTimeMs = Number(row[0]);
    const open = Number(row[1]);
    const high = Number(row[2]);
    const low = Number(row[3]);
    const close = Number(row[4]);
    const volume = Number(row[5]);
    if (![openTimeMs, open, high, low, close].every((value) => Number.isFinite(value))) continue;
    candles.push({ openTimeMs, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  if (candles.length === 0) return null;
  candles.sort((a, b) => a.openTimeMs - b.openTimeMs);
  const price = candles[candles.length - 1].close;
  const dayAgoIndex = candles.findIndex((candle) => candle.openTimeMs >= candles[candles.length - 1].openTimeMs - 24 * 60 * 60_000);
  const base = dayAgoIndex >= 0 ? candles[dayAgoIndex].open : candles[0].open;
  const change24hPct = base > 0 ? ((price - base) / base) * 100 : null;
  return {
    symbol,
    price,
    atrPct: atrPercentFromCandles(candles),
    change24hPct,
    candles,
  };
}

export type WebGridHtfTrend = { h1: WebGridSide | null; h4: WebGridSide | null };

/** 완료봉 종가의 EMA20/EMA50 배열 방향 — 상위 시간봉 추세(1H·4H). 봉이 50개 미만이면 null. */
export function emaTrendFromClosedCandles(candles: readonly WebGridCandle[]): WebGridSide | null {
  const closed = candles.slice(0, -1);
  if (closed.length < 50) return null;
  const closes = closed.map((candle) => candle.close);
  if (closes.some((value) => !Number.isFinite(value) || value <= 0)) return null;
  const ema = (period: number) => {
    const k = 2 / (period + 1);
    let value = closes[0];
    for (let i = 1; i < closes.length; i += 1) value = closes[i] * k + value * (1 - k);
    return value;
  };
  const e20 = ema(20);
  const e50 = ema(50);
  if (!(e20 > 0 && e50 > 0) || e20 === e50) return null;
  return e20 > e50 ? 'long' : 'short';
}

const htfTrendCache = new Map<string, { at: number; value: WebGridHtfTrend | null }>();
const HTF_TREND_TTL_MS = 3 * 60_000;

async function fetchBitgetCandles(symbol: string, granularity: string, fetchImpl: typeof fetch): Promise<WebGridCandle[]> {
  try {
    // 응답 본문이 멈추면 AbortSignal.timeout 이 걸려도 fetch/response.json 이 영원히 대기할 수 있어
    // 하드 타임아웃으로 감싼다(htfTrends·스윙 신호 계산이 틱 전체를 고착시키지 않도록).
    const response = await withHardTimeout(
      fetchImpl(
        `${BITGET_BASE}/api/v2/mix/market/candles?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&granularity=${granularity}&limit=100`,
        { signal: AbortSignal.timeout(3_000) },
      ),
      4_000, null,
    );
    if (!response || !response.ok) return [];
    const body = await withHardTimeout(response.json() as Promise<{ data?: unknown }>, 4_000, null);
    if (!body || !Array.isArray(body.data)) return [];
    const candles: WebGridCandle[] = [];
    for (const row of body.data) {
      if (!Array.isArray(row) || row.length < 5) continue;
      const openTimeMs = Number(row[0]);
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5] ?? 0);
      if (![openTimeMs, open, high, low, close].every((value) => Number.isFinite(value))) continue;
      candles.push({ openTimeMs, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
    }
    candles.sort((a, b) => a.openTimeMs - b.openTimeMs);
    return candles;
  } catch {
    return [];
  }
}

/**
 * AI 진입 신호의 상위 시간봉(1H·4H) 정렬 확인 — 하나라도 역행하면 차단 사유를 돌려준다.
 * 사후검증(파이프라인 AI 진입 164건, 2026-12-18~20): 1H·4H 정렬 76건 4시간 평균 +0.44%·승률 77.6%,
 * 역행 87건 +0.06%·승률 49.4%. htf 데이터가 없으면 차단하지 않는다(데이터 장애로 거래 정지 방지).
 */
export function htfTrendBlockReason(side: WebGridSide, htf: WebGridHtfTrend | null | undefined): string | null {
  if (!htf) return null;
  const sides = [htf.h1, htf.h4].filter((value): value is WebGridSide => value === 'long' || value === 'short');
  if (sides.length === 0) return null;
  if (sides.every((value) => value === side)) return null;
  return `HTF_TREND_OPPOSED:1H=${htf.h1 ?? 'NA'},4H=${htf.h4 ?? 'NA'}`;
}

/**
 * 5m 규칙신호 보조용 상위 시간봉(1H·4H) 추세. 공개 캔들만 사용하며 3분 캐시한다.
 * 실패하면 null 을 캐시해 재시도 폭주를 막고, 호출측은 기존 규칙으로 폴백한다.
 */
export async function readBitgetWebGridHtfTrend(
  symbol: string,
  fetchImpl: typeof fetch = fetch,
  nowMs = Date.now(),
): Promise<WebGridHtfTrend | null> {
  const key = symbol.toUpperCase();
  const cached = htfTrendCache.get(key);
  if (cached && nowMs - cached.at < HTF_TREND_TTL_MS) return cached.value;
  const [h1Candles, h4Candles] = await Promise.all([
    fetchBitgetCandles(key, '1H', fetchImpl),
    fetchBitgetCandles(key, '4H', fetchImpl),
  ]);
  const h1 = emaTrendFromClosedCandles(h1Candles);
  const h4 = emaTrendFromClosedCandles(h4Candles);
  const value: WebGridHtfTrend | null = h1 == null && h4 == null ? null : { h1, h4 };
  htfTrendCache.set(key, { at: nowMs, value });
  if (htfTrendCache.size > 100) {
    for (const [cacheKey, entry] of htfTrendCache) {
      if (nowMs - entry.at > HTF_TREND_TTL_MS * 4) htfTrendCache.delete(cacheKey);
    }
  }
  return value;
}

/**
 * 1H 스윙 레인 — 5m 거미줄과 별도로 1H 완료봉 EMA20/60 + RSI14 + 4H EMA20/50 정렬 + 1H 종가 EMA20 확인.
 * 백테스트(비트겟 1H 12종목 약 100일, stop 2ATR·target 4ATR·48봉 보유, 왕복비용 0.16%):
 *  1H EMA+RSI 22,245회 37.0% -0.133% → 4H 정렬 16,232회 40.8% +0.087% → 4H 정렬+EMA20 9,344회 42.6% +0.232%
 *  비중복(동시 1포지션) 798건 41.1% +0.185%/거래(전반 +0.132 / 후반 +0.263).
 * 5m 단타는 비용 대비 기대값이 음수(−0.14~−0.16%)라 이 레인을 별도로 운영한다. paper 우선, live는 paper 표본 확인 후 확대 검토.
 */
export const WEB_GRID_SWING_MAX_HOLD_MINUTES = 48 * 60;
export const WEB_GRID_SWING_SIGNAL_TTL_MS = 10 * 60_000;
export const WEB_GRID_SWING_MAX_OPEN = 1;

export type WebGridSwingSignal = {
  side: WebGridSide;
  atrPct: number;
  reason: string;
  atMs: number;
};

/** 1H 캔들 + 4H 추세 → 스윙 신호. 4H 추세를 모르면 신호를 내지 않는다(4H 정렬이 백테스트 핵심). */
export function webGridSwingSignalFromCandles(
  candles1h: readonly WebGridCandle[],
  h4Trend: WebGridSide | null,
): { side: WebGridSide; atrPct: number; reason: string } | null {
  if (h4Trend !== 'long' && h4Trend !== 'short') return null;
  const rule = webGridRuleSignal([...candles1h], { h1: null, h4: h4Trend });
  if (!rule) return null;
  const atrPct = atrPercentFromCandles([...candles1h], 14);
  if (atrPct == null || !(atrPct > 0)) return null;
  return { side: rule.side, atrPct, reason: `${rule.reason} · 1H 스윙` };
}

/** 스윙 진입 장벽: 손절 2ATR · 목표 4ATR(손익비 2:1). 최소 손절 0.3%. */
export function swingEntryLevels(input: {
  side: WebGridSide;
  price: number;
  atrPct: number;
  leverage: number;
}): { stopLossPrice: number; takeProfitPrice: number; stopPct: number; targetPct: number; slMarginPct: number; tpMarginPct: number } | null {
  const { side, price, atrPct, leverage } = input;
  if (!finite(price) || price <= 0 || !finite(atrPct) || atrPct <= 0 || !finite(leverage) || leverage <= 0) return null;
  const stopPct = Math.max(0.3, Math.round(atrPct * 2 * 1000) / 1000);
  const targetPct = Math.round(stopPct * 2 * 1000) / 1000;
  const stopLossPrice = side === 'long' ? price * (1 - stopPct / 100) : price * (1 + stopPct / 100);
  const takeProfitPrice = side === 'long' ? price * (1 + targetPct / 100) : price * (1 - targetPct / 100);
  return {
    stopLossPrice, takeProfitPrice, stopPct, targetPct,
    slMarginPct: Math.round(stopPct * leverage * 100) / 100,
    tpMarginPct: Math.round(targetPct * leverage * 100) / 100,
  };
}

const swingSignalCache = new Map<string, { at: number; value: WebGridSwingSignal | null }>();
const SWING_SIGNAL_CACHE_TTL_MS = 3 * 60_000;

/** 비트겟 공개 1H·4H 캔들로 스윙 신호 계산 — 3분 캐시(실패는 null로 캐시해 재시도 폭주 방지). */
export async function readBitgetWebGridSwingSignal(
  symbol: string,
  fetchImpl: typeof fetch = fetch,
  nowMs = Date.now(),
): Promise<WebGridSwingSignal | null> {
  const key = symbol.toUpperCase();
  const cached = swingSignalCache.get(key);
  if (cached && nowMs - cached.at < SWING_SIGNAL_CACHE_TTL_MS) return cached.value;
  const [h1Candles, h4Candles] = await Promise.all([
    fetchBitgetCandles(key, '1H', fetchImpl),
    fetchBitgetCandles(key, '4H', fetchImpl),
  ]);
  const h4Trend = emaTrendFromClosedCandles(h4Candles);
  const computed = webGridSwingSignalFromCandles(h1Candles, h4Trend);
  const value: WebGridSwingSignal | null = computed ? { ...computed, atMs: nowMs } : null;
  swingSignalCache.set(key, { at: nowMs, value });
  if (swingSignalCache.size > 100) {
    for (const [cacheKey, entry] of swingSignalCache) {
      if (nowMs - entry.at > SWING_SIGNAL_CACHE_TTL_MS * 4) swingSignalCache.delete(cacheKey);
    }
  }
  return value;
}

/** 다중 종목 후보 — 환경변수 FUTURES_WEB_GRID_SYMBOLS(쉼표) 우선, 주 종목(config.symbol) 포함. */
export function parseWebGridSymbols(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.FUTURES_WEB_GRID_SYMBOLS?.trim();
  const defaults = ['ETHUSDT', 'BTCUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'BNBUSDT', 'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'LTCUSDT'];
  const primary = env.FUTURES_WEB_GRID_SYMBOL?.trim().toUpperCase() || 'ETHUSDT';
  const list = (raw ? raw.split(',') : defaults)
    .map((value) => value.trim().toUpperCase().replace(/[^A-Z0-9]/g, ''))
    .filter((value) => /^[A-Z0-9]{4,20}$/.test(value));
  if (/^[A-Z0-9]{4,20}$/.test(primary) && !list.includes(primary)) list.unshift(primary);
  return [...new Set(list)].slice(0, 12);
}

export type WebGridTicker = {
  price: number;
  change24hPct: number | null;
  /** 최우선 호가 잔량 불균형(-1..+1, 양수=매수 우세). Bitget 티커 공개값. */
  bidAskImbalance?: number | null;
  bidSize?: number | null;
  askSize?: number | null;
  fundingRate?: number | null;
  openInterest?: number | null;
};

/** 수급·포지셔닝 스냅샷 — AI 프롬프트와 청산 판단에 전달한다(지어내지 않고 없으면 null). */
export type WebGridOrderflow = {
  bidAskImbalance: number | null;
  bidSize: number | null;
  askSize: number | null;
  fundingRate: number | null;
  openInterest: number | null;
};

export function orderflowFromWebGridTicker(ticker: WebGridTicker | null | undefined): WebGridOrderflow | null {
  if (!ticker) return null;
  const imbalance = ticker.bidAskImbalance;
  const funding = ticker.fundingRate;
  const oi = ticker.openInterest;
  if ((imbalance == null || !Number.isFinite(imbalance))
    && (funding == null || !Number.isFinite(funding))
    && (oi == null || !Number.isFinite(oi))) return null;
  return {
    bidAskImbalance: imbalance != null && Number.isFinite(imbalance) ? imbalance : null,
    bidSize: ticker.bidSize != null && Number.isFinite(ticker.bidSize) ? ticker.bidSize : null,
    askSize: ticker.askSize != null && Number.isFinite(ticker.askSize) ? ticker.askSize : null,
    fundingRate: funding != null && Number.isFinite(funding) ? funding : null,
    openInterest: oi != null && Number.isFinite(oi) ? oi : null,
  };
}

/** 빗겟 선물 전체 티커 1회 조회 → 후보 종목 현재가·24시간 변동률. 실패 시 null(지어내지 않는다). */
/**
 * 하드 타임아웃 래퍼 — AbortSignal.timeout 이 걸려 있어도 응답 본문 스트림이 멈추면
 * fetch 프로미스가 끝나지 않아 틱 전체가 고착되는 사례(2026-12-20 실측: tickers 단계 271초)를 막는다.
 * 시간이 지나면 무조건 fallback 으로 진행한다(늦게 온 응답은 버린다).
 */
export function withHardTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve(fallback); } }, ms);
    promise.then(
      (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } },
      () => { if (!settled) { settled = true; clearTimeout(timer); resolve(fallback); } },
    );
  });
}

export async function readBitgetWebGridTickers(symbols: readonly string[], fetchImpl: typeof fetch = fetch): Promise<Map<string, WebGridTicker> | null> {
  try {
    const response = await withHardTimeout(
      fetchImpl(`${BITGET_BASE}/api/v2/mix/market/tickers?productType=USDT-FUTURES`, { signal: AbortSignal.timeout(10_000) }),
      12_000, null,
    );
    if (!response || !response.ok) return null;
    const body = await withHardTimeout(response.json() as Promise<{ data?: unknown }>, 12_000, null);
    if (!body || !Array.isArray(body.data)) return null;
    const wanted = new Set(symbols.map((symbol) => symbol.toUpperCase()));
    const out = new Map<string, WebGridTicker>();
    for (const raw of body.data) {
      if (!raw || typeof raw !== 'object') continue;
      const row = raw as Record<string, unknown>;
      const symbol = String(row.symbol ?? '').toUpperCase();
      if (!wanted.has(symbol)) continue;
      const price = Number(row.lastPr);
      if (!finite(price) || price <= 0) continue;
      const change = Number(row.change24h);
      const bidRaw = Number(row.bidSz);
      const askRaw = Number(row.askSz);
      const bidSize = Number.isFinite(bidRaw) && bidRaw >= 0 ? bidRaw : null;
      const askSize = Number.isFinite(askRaw) && askRaw >= 0 ? askRaw : null;
      const bidAskImbalance = bidSize != null && askSize != null && bidSize + askSize > 0
        ? Math.round(((bidSize - askSize) / (bidSize + askSize)) * 1000) / 1000
        : null;
      const fundingRaw = Number(row.fundingRate);
      const oiRaw = Number(row.holdingAmount);
      out.set(symbol, {
        price,
        change24hPct: finite(change) ? change * 100 : null,
        bidAskImbalance,
        bidSize,
        askSize,
        fundingRate: Number.isFinite(fundingRaw) ? fundingRaw : null,
        openInterest: Number.isFinite(oiRaw) && oiRaw > 0 ? oiRaw : null,
      });
    }
    return out;
  } catch {
    return null;
  }
}

export type WebGridContractRule = { quantityStep: number; minQuantity: number; priceDecimals?: number };
const contractRuleCache = new Map<string, { rule: WebGridContractRule | null; atMs: number }>();
const CONTRACT_RULE_TTL_MS = 10 * 60_000;
const CONTRACT_RULE_FAIL_TTL_MS = 60_000;

/** 거래소 선물 계약 주문 단위(수량 step·최소 수량). 실패하면 null — 지어내지 않는다. */
export async function readBitgetWebGridContractRule(symbol: string, fetchImpl: typeof fetch = fetch): Promise<WebGridContractRule | null> {
  const cached = contractRuleCache.get(symbol);
  if (cached) {
    // 성공 캐시 10분, 실패 캐시 60초(실패 종목을 매 틱마다 10초씩 재조회하지 않게).
    const ttl = cached.rule ? CONTRACT_RULE_TTL_MS : CONTRACT_RULE_FAIL_TTL_MS;
    if (Date.now() - cached.atMs < ttl) return cached.rule;
  }
  try {
    const response = await withHardTimeout(
      fetchImpl(`${BITGET_BASE}/api/v2/mix/market/contracts?productType=USDT-FUTURES&symbol=${encodeURIComponent(symbol)}`, { signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS) }),
      BITGET_FETCH_TIMEOUT_MS + 2_000, null,
    );
    if (!response || !response.ok) {
      contractRuleCache.set(symbol, { rule: null, atMs: Date.now() });
      return null;
    }
    const body = await withHardTimeout(response.json() as Promise<{ data?: Array<{ sizeMultiplier?: string; minTradeNum?: string; pricePlace?: string }> }>, BITGET_FETCH_TIMEOUT_MS + 2_000, null);
    const row = Array.isArray(body?.data) ? body.data[0] : null;
    const step = Number(row?.sizeMultiplier ?? NaN);
    const minQty = Number(row?.minTradeNum ?? NaN);
    const priceDecimals = Number(row?.pricePlace ?? NaN);
    const rule = Number.isFinite(step) && step > 0 && Number.isFinite(minQty) && minQty > 0
      ? { quantityStep: step, minQuantity: minQty, priceDecimals: Number.isFinite(priceDecimals) && priceDecimals >= 0 ? Math.min(8, Math.round(priceDecimals)) : 2 }
      : null;
    contractRuleCache.set(symbol, { rule, atMs: Date.now() });
    return rule;
  } catch {
    contractRuleCache.set(symbol, { rule: null, atMs: Date.now() });
    return null;
  }
}

/**
 * 틱 하나 안에서 실거래 보유수량 조회를 캐시·병렬화한다.
 * (같은 틱에서 청산·추가·신규진입이 같은 종목을 여러 번 조회해도 네트워크 호출은 1회만.)
 */
function createPerTickLivePositionCheck(check?: ((symbol: string, side: WebGridSide) => Promise<number | null>) | null) {
  const cache = new Map<string, Promise<number | null>>();
  const get = (symbol: string, side: WebGridSide): Promise<number | null> => {
    if (!check) return Promise.resolve(null);
    const key = `${symbol.toUpperCase()}:${side}`;
    const existing = cache.get(key);
    if (existing) return existing;
    const pending = check(symbol, side).catch(() => null);
    cache.set(key, pending);
    return pending;
  };
  const prefetch = (positions: readonly GridPosition[]) => {
    if (!check) return;
    for (const position of positions) {
      if (position.status === 'open') void get(position.symbol, position.side);
    }
  };
  return { get, prefetch, enabled: Boolean(check) };
}

function bitgetSignedHeaders(apiKey: string, apiSecret: string, passphrase: string, method: string, requestPath: string, body: string) {
  const timestamp = String(Date.now());
  const prehash = `${timestamp}${method}${requestPath}${body}`;
  const sign = createHmac('sha256', apiSecret).update(prehash).digest('base64');
  return {
    'ACCESS-KEY': apiKey,
    'ACCESS-SIGN': sign,
    'ACCESS-TIMESTAMP': timestamp,
    'ACCESS-PASSPHRASE': passphrase,
    'Content-Type': 'application/json',
    locale: 'en-US',
  };
}

/** 빗겟 선물 시장가 주문 실행기(자격증명이 있을 때만 생성). */
export function createBitgetWebGridExecutor(input: {
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  fetchImpl?: typeof fetch;
  /** 거래소 절대 상한(기본 125배). 정책 배율은 환경설정 저장값이 정한다. */
  maxLeverage?: number;
}): WebGridLiveExecutor {
  const fetchImpl = input.fetchImpl ?? fetch;
  const maxLeverage = input.maxLeverage && input.maxLeverage > 0 ? input.maxLeverage : 125;
  const posModeCache = new Map<string, 'hedge_mode' | 'one_way_mode' | null>();
  const resolvePosMode = async (symbol: string): Promise<'hedge_mode' | 'one_way_mode' | null> => {
    const cached = posModeCache.get(symbol);
    if (cached !== undefined) return cached;
    const queryPath = `/api/v2/mix/account/account?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&marginCoin=USDT`;
    try {
      const response = await fetchImpl(`${BITGET_BASE}${queryPath}`, {
        method: 'GET',
        headers: bitgetSignedHeaders(input.apiKey, input.apiSecret, input.passphrase, 'GET', queryPath, ''),
        signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS),
      });
      const payload = await response.json() as { data?: { posMode?: string } };
      const raw = String(payload.data?.posMode ?? '').toLowerCase();
      const mode = raw === 'hedge_mode' ? 'hedge_mode' : raw === 'one_way_mode' ? 'one_way_mode' : null;
      if (mode) posModeCache.set(symbol, mode);
      return mode;
    } catch {
      return null;
    }
  };
  return async (order) => {
    if (!Number.isFinite(order.leverage) || order.leverage > maxLeverage) {
      return { ok: false, error: `LEVERAGE_LIMIT:${maxLeverage}` };
    }
    // 계정 포지션 모드 확인: 이 계좌는 hedge_mode(양방향)다. 양방향에서는 tradeSide(open/close)가 필수다.
    const posMode = await resolvePosMode(order.symbol);
    const hedgeMode = posMode === 'hedge_mode';
    if (order.action !== 'close') {
      // 실주문 전에 거래소 계좌의 레버리지를 주문 배율(환경설정 값)로 맞춘다.
      // 양방향(hedge_mode)에서는 holdSide 를 함께 보내야 그 방향의 배율이 실제로 바뀐다
      // (holdSide 없이 보내면 00000 응답은 오지만 기존 10배가 남아 실제 진입이 10배로 나갔다).
      const levPath = '/api/v2/mix/account/set-leverage';
      const levBody = JSON.stringify({
        symbol: order.symbol,
        productType: 'USDT-FUTURES',
        marginCoin: 'USDT',
        leverage: String(order.leverage),
        ...(hedgeMode ? { holdSide: order.side === 'short' ? 'short' : 'long' } : {}),
      });
      try {
        const levResponse = await fetchImpl(`${BITGET_BASE}${levPath}`, {
          method: 'POST',
          headers: bitgetSignedHeaders(input.apiKey, input.apiSecret, input.passphrase, 'POST', levPath, levBody),
          body: levBody,
          signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS),
        });
        const levPayload = await levResponse.json() as { code?: string; msg?: string };
        if (levPayload.code !== '00000') {
          return { ok: false, error: `SET_LEVERAGE_FAILED:${levPayload.code ?? 'UNKNOWN'}:${levPayload.msg ?? ''}`.slice(0, 160) };
        }
      } catch (error) {
        return { ok: false, error: `SET_LEVERAGE_FAILED:${error instanceof Error ? error.message.slice(0, 120) : 'NETWORK_ERROR'}` };
      }
    }
    const requestPath = '/api/v2/mix/order/place-order';
    const isClose = order.action === 'close' || order.reduceOnly;
    // 단방향: 롱 청산=sell, 숏 청산=buy. 양방향(hedge_mode): Bitget 은 청산 주문의 side 를
    // '보유 방향'(롱=buy, 숏=sell)으로 보내야 22002(No position to close)가 나지 않는다(실계좌 확인).
    const openSide = order.side === 'long' ? 'buy' : 'sell';
    const oneWayCloseSide = order.side === 'long' ? 'sell' : 'buy';
    const orderSide = isClose ? (hedgeMode ? openSide : oneWayCloseSide) : openSide;
    const body = JSON.stringify({
      symbol: order.symbol,
      productType: 'USDT-FUTURES',
      marginMode: 'isolated',
      marginCoin: 'USDT',
      size: String(order.quantity),
      price: '',
      side: orderSide,
      orderType: 'market',
      reduceOnly: order.reduceOnly ? 'YES' : 'NO',
      // 양방향(hedge_mode) 계정에서만 tradeSide 를 붙인다(단방향에 보내면 40774 거부).
      ...(hedgeMode ? { tradeSide: isClose ? 'close' : 'open' } : {}),
      clientOid: `webgrid-${order.clientTag ?? 'auto'}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    });
    try {
      const response = await fetchImpl(`${BITGET_BASE}${requestPath}`, {
        method: 'POST',
        headers: bitgetSignedHeaders(input.apiKey, input.apiSecret, input.passphrase, 'POST', requestPath, body),
        body,
        signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS),
      });
      const payload = await response.json() as { code?: string; msg?: string; data?: { orderId?: string } };
      if (payload.code === '00000') return { ok: true, orderId: payload.data?.orderId ?? null };
      return { ok: false, error: `${payload.code ?? 'UNKNOWN'}:${payload.msg ?? ''}`.slice(0, 160) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message.slice(0, 160) : 'NETWORK_ERROR' };
    }
  };
}

/** 빗겟 거래소 보유 수량(해당 심볼·방향). 조회 실패 시 null — 지어내지 않는다. */
export async function readBitgetWebGridHeldSize(
  input: { apiKey: string; apiSecret: string; passphrase: string; fetchImpl?: typeof fetch },
  symbol: string,
  side: WebGridSide,
): Promise<number | null> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const requestPath = `/api/v2/mix/position/single-position?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&marginCoin=USDT`;
  try {
    const response = await fetchImpl(`${BITGET_BASE}${requestPath}`, {
      method: 'GET',
      headers: bitgetSignedHeaders(input.apiKey, input.apiSecret, input.passphrase, 'GET', requestPath, ''),
      signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS),
    });
    const payload = await response.json() as { code?: string; data?: unknown };
    if (payload.code !== '00000') return null;
    const rows = Array.isArray(payload.data) ? payload.data : payload.data ? [payload.data] : [];
    let total = 0;
    let matched = false;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const record = row as Record<string, unknown>;
      const hold = String(record.holdSide ?? '').toLowerCase();
      if (hold && hold !== side) continue;
      const size = Math.abs(Number(record.total ?? 0));
      if (!Number.isFinite(size)) continue;
      matched = true;
      total += size;
    }
    return matched ? Math.round(total * 1e8) / 1e8 : 0;
  } catch {
    return null;
  }
}

/** 실거래용 보유수량 점검기 — 수동 보유 종목과 섞이지 않도록 진입·추가·청산 전에 확인한다. */
export function createLivePositionCheckFromEnv(env: NodeJS.ProcessEnv = process.env): ((symbol: string, side: WebGridSide) => Promise<number | null>) | null {
  const apiKey = env.BITGET_API_KEY?.trim();
  const apiSecret = (env.BITGET_API_SECRET ?? env.BITGET_SECRET_KEY)?.trim();
  const passphrase = (env.BITGET_API_PASSPHRASE ?? env.BITGET_PASSPHRASE)?.trim();
  if (!apiKey || !apiSecret || !passphrase) return null;
  const credentials = { apiKey, apiSecret, passphrase };
  return (symbol, side) => readBitgetWebGridHeldSize(credentials, symbol, side);
}

export function liveExecutorFromEnv(env: NodeJS.ProcessEnv = process.env): { executor: WebGridLiveExecutor | null; reason: string | null } {
  // 실거래는 기본 차단(fail-closed). 세 스위치가 모두 명시적으로 켜져야만 주문기를 만든다.
  if (env.FUTURES_WEB_GRID_LIVE === 'false') return { executor: null, reason: 'LIVE_DISABLED_BY_SWITCH' };
  if (env.FUTURES_WEB_GRID_LIVE !== 'true') return { executor: null, reason: 'LIVE_NOT_APPROVED' };
  if (env.BITGET_FUTURES_LIVE_ORDER_ENABLED !== 'true') return { executor: null, reason: 'FUTURES_LIVE_ORDER_DISABLED' };
  const apiKey = env.BITGET_API_KEY?.trim();
  // 서버 env 는 BITGET_SECRET_KEY / BITGET_PASSPHRASE 를 쓴다(과거 이름도 함께 허용).
  const apiSecret = (env.BITGET_API_SECRET ?? env.BITGET_SECRET_KEY)?.trim();
  const passphrase = (env.BITGET_API_PASSPHRASE ?? env.BITGET_PASSPHRASE)?.trim();
  if (!apiKey || !apiSecret || !passphrase) return { executor: null, reason: 'BITGET_CREDENTIALS_NOT_CONFIGURED' };
  // 레버리지 상한 정책 제거 — 배율은 환경설정 저장값을 쓰고, 실행기는 거래소 절대 상한(125배)만 막는다.
  const parsedMax = Number(env.FUTURES_LIVE_MAX_LEVERAGE);
  const maxLeverage = 125;
  return { executor: createBitgetWebGridExecutor({ apiKey, apiSecret, passphrase, maxLeverage }), reason: null };
}

/** 빗겟 자격증명(환경변수) — 없으면 null. */
function bitgetCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): { apiKey: string; apiSecret: string; passphrase: string } | null {
  const apiKey = env.BITGET_API_KEY?.trim();
  const apiSecret = (env.BITGET_API_SECRET ?? env.BITGET_SECRET_KEY)?.trim();
  const passphrase = (env.BITGET_API_PASSPHRASE ?? env.BITGET_PASSPHRASE)?.trim();
  if (!apiKey || !apiSecret || !passphrase) return null;
  return { apiKey, apiSecret, passphrase };
}

export type WebGridExchangePosition = {
  symbol: string;
  side: 'long' | 'short';
  quantity: number;
  averageEntryPrice: number;
  leverage: number;
  marginUsdt: number;
  unrealizedPnlUsdt: number;
  liquidationPrice: number | null;
  openedAt: string | null;
};

export type WebGridExchangeSnapshot =
  | {
      ok: true; at: string; equityUsdt: number; availableUsdt: number; unrealizedPnlUsdt: number;
      positions: WebGridExchangePosition[];
    }
  | { ok: false; at: string; error: string };

/**
 * 빗겟 실계좌의 실제 값(계좌 자산·가용·미실현손익·보유 포지션)을 읽는다(읽기 전용).
 * 대시보드가 로컬 추정값이 아니라 거래소 실제값을 표시하도록 한다.
 */
export async function readBitgetExchangeSnapshot(env: NodeJS.ProcessEnv = process.env): Promise<WebGridExchangeSnapshot> {
  const at = new Date().toISOString();
  const credentials = bitgetCredentialsFromEnv(env);
  if (!credentials) return { ok: false, at, error: 'BITGET_CREDENTIALS_NOT_CONFIGURED' };
  const headersOf = (method: string, requestPath: string, body = '') => bitgetSignedHeaders(
    credentials.apiKey, credentials.apiSecret, credentials.passphrase, method, requestPath, body,
  );
  try {
    const accountPath = '/api/v2/mix/account/account?symbol=BTCUSDT&productType=USDT-FUTURES&marginCoin=USDT';
    const positionPath = '/api/v2/mix/position/all-position?productType=USDT-FUTURES&marginCoin=USDT';
    const [accountRes, positionRes] = await Promise.all([
      fetch(`${BITGET_BASE}${accountPath}`, { headers: headersOf('GET', accountPath), signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS) }),
      fetch(`${BITGET_BASE}${positionPath}`, { headers: headersOf('GET', positionPath), signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS) }),
    ]);
    const accountJson = await accountRes.json() as { code?: string; msg?: string; data?: Record<string, unknown> };
    if (accountJson.code !== '00000' || !accountJson.data) {
      return { ok: false, at, error: `ACCOUNT_FAILED:${accountJson.code ?? 'UNKNOWN'}:${String(accountJson.msg ?? '').slice(0, 80)}` };
    }
    const positionJson = await positionRes.json() as { code?: string; msg?: string; data?: unknown };
    if (positionJson.code !== '00000') {
      return { ok: false, at, error: `POSITIONS_FAILED:${positionJson.code ?? 'UNKNOWN'}:${String(positionJson.msg ?? '').slice(0, 80)}` };
    }
    const numOf = (value: unknown): number => {
      const parsed = typeof value === 'number' ? value : Number(value);
      return Number.isFinite(parsed) ? parsed : 0;
    };
    const account = accountJson.data;
    const rows = Array.isArray(positionJson.data) ? positionJson.data : positionJson.data ? [positionJson.data] : [];
    const positions: WebGridExchangePosition[] = [];
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const row = raw as Record<string, unknown>;
      const quantity = Math.abs(numOf(row.total));
      if (!(quantity > 1e-8)) continue;
      const holdSide = String(row.holdSide ?? '').toLowerCase();
      const side: 'long' | 'short' = holdSide === 'short' ? 'short' : 'long';
      const ctime = numOf(row.ctime);
      positions.push({
        symbol: String(row.symbol ?? '').toUpperCase(),
        side,
        quantity,
        averageEntryPrice: numOf(row.openPriceAvg),
        leverage: Math.round(numOf(row.leverage)),
        marginUsdt: numOf(row.marginSize),
        unrealizedPnlUsdt: numOf(row.unrealizedPL),
        liquidationPrice: numOf(row.liquidationPrice) > 0 ? numOf(row.liquidationPrice) : null,
        openedAt: ctime > 0 ? new Date(ctime).toISOString() : null,
      });
    }
    positions.sort((a, b) => (Date.parse(a.openedAt ?? '') || 0) - (Date.parse(b.openedAt ?? '') || 0));
    return {
      ok: true,
      at,
      equityUsdt: numOf(account.accountEquity ?? account.usdtEquity),
      availableUsdt: numOf(account.available),
      unrealizedPnlUsdt: numOf(account.unrealizedPL),
      positions,
    };
  } catch (error) {
    return { ok: false, at, error: error instanceof Error ? error.message.slice(0, 120) : 'EXCHANGE_READ_FAILED' };
  }
}

/**
 * 거래소 보유 포지션의 레버리지를 환경설정 값으로 맞춘다(읽기 전용 아님 — 배율만 변경).
 * 설정을 바꾼 뒤 기존 포지션이 옛 배율로 남는 문제를 없앤다.
 */
export function createLiveLeverageSyncFromEnv(env: NodeJS.ProcessEnv = process.env):
  ((desiredLeverage: number) => Promise<{ checked: number; updated: string[]; errors: string[] }>) | null {
  const credentials = bitgetCredentialsFromEnv(env);
  if (!credentials) return null;
  return async (desiredLeverage) => {
    const snapshot = await readBitgetExchangeSnapshot(env);
    if (!snapshot.ok) return { checked: 0, updated: [], errors: [snapshot.error] };
    const desired = Math.min(125, Math.max(1, Math.round(desiredLeverage)));
    const updated: string[] = [];
    const errors: string[] = [];
    for (const position of snapshot.positions) {
      if (position.leverage === desired) continue;
      const levPath = '/api/v2/mix/account/set-leverage';
      // 배율 변경 전에 포지션 모드를 확인해 hedge_mode 면 holdSide 를 함께 보낸다.
      const accountPath = `/api/v2/mix/account/account?symbol=${encodeURIComponent(position.symbol)}&productType=USDT-FUTURES&marginCoin=USDT`;
      let hedgeMode = true;
      try {
        const modeRes = await fetch(`${BITGET_BASE}${accountPath}`, {
          headers: bitgetSignedHeaders(credentials.apiKey, credentials.apiSecret, credentials.passphrase, 'GET', accountPath, ''),
          signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS),
        });
        const modeJson = await modeRes.json() as { data?: { posMode?: string } };
        hedgeMode = String(modeJson.data?.posMode ?? '').toLowerCase() === 'hedge_mode';
      } catch { /* 모드 확인 실패 시 양방향으로 간주(실계좌 확인됨) */ }
      const levBody = JSON.stringify({
        symbol: position.symbol, productType: 'USDT-FUTURES', marginCoin: 'USDT',
        leverage: String(desired), ...(hedgeMode ? { holdSide: position.side } : {}),
      });
      try {
        const res = await fetch(`${BITGET_BASE}${levPath}`, {
          method: 'POST',
          headers: bitgetSignedHeaders(credentials.apiKey, credentials.apiSecret, credentials.passphrase, 'POST', levPath, levBody),
          body: levBody,
          signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS),
        });
        const payload = await res.json() as { code?: string; msg?: string };
        if (payload.code === '00000') updated.push(`${position.symbol}:${position.leverage}->${desired}`);
        else errors.push(`${position.symbol}:${payload.code ?? 'UNKNOWN'}`);
      } catch (error) {
        errors.push(`${position.symbol}:${error instanceof Error ? error.message.slice(0, 60) : 'NETWORK_ERROR'}`);
      }
    }
    return { checked: snapshot.positions.length, updated, errors };
  };
}

function tradesToday(trades: WebGridTrade[], day: string): number {
  const startMs = Date.parse(`${day}T00:00:00+09:00`);
  return trades.filter((trade) => Date.parse(trade.at) >= startMs).length;
}

function riskFor(tables: WebGridRiskTables | null, mode: WebGridMode, nowMs: number, capitalUsdt: number): WebGridRiskState {
  const base = tables?.[mode];
  if (!base) return emptyRiskState(nowMs, capitalUsdt, kstDayKey(nowMs));
  const rolled = rollRiskDay(base, nowMs, capitalUsdt);
  // 환경설정 자본이 바뀌면(또는 예전 10배 시절 시작자본이 남아 있으면) 시작 자본을 현재 설정 자본으로 맞춘다.
  // → 대시보드 운용자산 = 설정 자본 + 오늘 실현손익 + 미실현손익 으로 일관되게 표시된다.
  if (Math.abs(rolled.dayStartEquityUsdt - capitalUsdt) > 0.005) {
    return { ...rolled, dayStartEquityUsdt: capitalUsdt };
  }
  return rolled;
}

function summarizePositions(
  positions: GridPosition[],
  priceOrMap: number | Record<string, number>,
  risk: WebGridRiskState,
  trades: WebGridTrade[],
  nowMs: number,
): { equityUsdt: number; usedMarginUsdt: number; openPositions: number; unrealizedPnlUsdt: number } {
  const open = positions.filter((row) => row.status === 'open');
  const usedMargin = open.reduce((sum, row) => sum + row.marginUsdt, 0);
  const priceOf = (symbol: string): number => {
    if (typeof priceOrMap === 'number') return priceOrMap;
    const value = priceOrMap[symbol];
    return finite(value) ? value : 0;
  };
  const unrealized = open.reduce((sum, row) => sum + (positionMarginPnlUsdt(row, priceOf(row.symbol)) ?? 0), 0);
  return {
    equityUsdt: risk.dayStartEquityUsdt + risk.realizedPnlTodayUsdt + unrealized,
    usedMarginUsdt: usedMargin,
    openPositions: open.length,
    unrealizedPnlUsdt: unrealized,
  };
}

export type WebGridMarketProvider = (symbol: string) => Promise<WebGridMarketSnapshot | null>;

/** 한 번의 틱: 청산 → 추가칸 → 신규진입 순서. 모의와 실거래에 같은 신호를 적용한다. */
export async function runFuturesWebGridTick(input: {
  nowMs?: number;
  config?: WebGridConfig;
  readMarket?: WebGridMarketProvider;
  liveExecutor?: WebGridLiveExecutor | null;
  liveBlockReason?: string | null;
  dataDir?: string;
  /** AI 파이프라인이 완료한 신호(완료 후 5분 이내에만 사용). 없으면 규칙 신호로 폴백. */
  pipelineSignal?: WebGridPipelineSignalLike | null;
  /** 보유 포지션 관리 AI 판단(TTL 10분): 추가칸은 action=ADD일 때만, 청산은 CLOSE(확신도·보유시간·학습기준 충족)일 때만. */
  aiManage?: WebGridAiDecision | null;
  /** 학습 기반 AI 청산 기준(생략 시 기본값: 확신도 75+, 보유 5분+). */
  aiPolicy?: WebGridAiClosePolicy | null;
  /** 학습 기반 진입 확신도 기준(생략 시 기본 70+). */
  entryPolicy?: WebGridEntryPolicy | null;
  /** 종목별 청산 시각 맵 — 청산 후 30분 재진입 쿨다운. */
  symbolCooldowns?: Map<string, number> | Record<string, number> | null;
  /** 실거래 보유수량 점검기 — 수동 보유 종목과 섞이지 않도록 진입·추가·청산 전에 확인한다. */
  livePositionCheck?: ((symbol: string, side: WebGridSide) => Promise<number | null>) | null;
  /** 상위 시간봉(1H·4H) 추세 — 규칙 신호 정렬 확인용. 없으면 기존 규칙 그대로. */
  htfTrend?: WebGridHtfTrend | null;
}): Promise<WebGridTickResult> {
  const nowMs = input.nowMs ?? Date.now();
  const dir = input.dataDir ?? webGridDataDir();
  const config = input.config ?? webGridConfigWithStoredCapital(process.env, dir);
  const readMarket = input.readMarket ?? ((symbol: string) => readBitgetWebGridMarket(symbol));
  const market = await readMarket(config.symbol).catch(() => null);
  const at = new Date(nowMs).toISOString();
  const actions: string[] = [];
  // 이미 열린 규칙 폴백 포지션(종목 unique) — 폴백 진입 편중 상한 계산용.
  const openFallbackSymbols = new Set(
    readWebGridLearningRecords(dir)
      .filter((row) => row.status === 'open' && (row.signal?.source ?? '') === 'pipeline:rule_fallback')
      .map((row) => row.symbol.toUpperCase()),
  );
  const events: WebGridTickEvent[] = [];
  // 일시정지·긴급정지 상태면 신규 진입·추가 칸을 막는다(기존 포지션 청산은 계속).
  const engineState = readEngineState(dir);
  const entriesHalted = engineState.paused;

  const tradesByMode: Record<WebGridMode, WebGridTrade[]> = {
    paper: readTrades('paper', dir),
    live: readTrades('live', dir),
  };
  const riskTables = readRiskTables(dir) ?? {
    paper: emptyRiskState(nowMs, config.capitalUsdt, kstDayKey(nowMs)),
    live: emptyRiskState(nowMs, config.capitalUsdt, kstDayKey(nowMs)),
  };
  const risk: Record<WebGridMode, WebGridRiskState> = {
    paper: riskFor(riskTables, 'paper', nowMs, config.capitalUsdt),
    live: riskFor(riskTables, 'live', nowMs, config.capitalUsdt),
  };
  const positionsByMode: Record<WebGridMode, GridPosition[]> = {
    paper: readPositions('paper', dir),
    live: readPositions('live', dir),
  };
  // 실거래 보유수량 점검은 틱당 1회·병렬로 미리 조회한다(순차 대기 누적 방지).
  const liveHeld = createPerTickLivePositionCheck(input.livePositionCheck);
  if (input.liveExecutor) liveHeld.prefetch(positionsByMode.live);

  if (!market || !finite(market.price) || market.price <= 0) {
    const summaries = (['paper', 'live'] as const).map((mode) => ({
      equityUsdt: risk[mode].dayStartEquityUsdt + risk[mode].realizedPnlTodayUsdt,
      usedMarginUsdt: positionsByMode[mode].filter((row) => row.status === 'open').reduce((sum, row) => sum + row.marginUsdt, 0),
      openPositions: positionsByMode[mode].filter((row) => row.status === 'open').length,
      realizedPnlTodayUsdt: risk[mode].realizedPnlTodayUsdt,
      consecutiveLosses: risk[mode].consecutiveLosses,
      cooldownUntil: risk[mode].cooldownUntil,
      tradesToday: tradesToday(tradesByMode[mode], risk[mode].day),
    }));
    return {
      at,
      status: 'NO_PRICE',
      events,
      signal: null,
      pipeline: null,
      leverage: null,
      actions,
      paper: summaries[0],
      live: { ...summaries[1], liveEnabled: Boolean(input.liveExecutor), liveBlockReason: input.liveBlockReason ?? null },
    };
  }

  const price = market.price;
  const executedModes = new Set<WebGridMode>();

  for (const mode of ['paper', 'live'] as const) {
    const positions = positionsByMode[mode];
    const executor = mode === 'live' ? input.liveExecutor ?? null : null;
    // 실거래 실행기가 없으면 실거래 표는 건드리지 않는다(가상 청산·가상 진입 금지).
    if (mode === 'live' && !executor) {
      if (input.liveBlockReason) actions.push(`live:blocked:${input.liveBlockReason}`);
      continue;
    }

    // 1) 청산 — 익절(+10% 증거금) / 손절(-13%) / 시간청산(6시간)
    for (const position of positions) {
      if (position.status !== 'open') continue;
      const singleExtreme = readWebGridPositionExtreme(position.id, dir);
      const singleFavorable = singleExtreme ? (position.side === 'long' ? singleExtreme.max : singleExtreme.min) : null;
      const verdict = evaluateExit({ position, price, nowMs, config, favorableExtreme: singleFavorable });
      // 실행 평면 규칙 전용(2026-12-23): 청산은 가격계획(손절·목표)·시간청산으로만 결정한다.
      const exitReason: string | null = verdict.exit ? verdict.reason : null;
      if (!exitReason) continue;
      if (mode === 'live' && executor) {
        // 거래소 보유수량 확인: 이 엔진 몫(포지션 수량)만 닫는다(수동 보유 불간섭).
        let closeQty = position.quantity;
        if (input.livePositionCheck) {
          const held = await liveHeld.get(position.symbol, position.side);
          if (held != null) closeQty = held <= 0 ? 0 : Math.min(position.quantity, held);
        }
        if (closeQty > 0) {
          const result = await executor({
            symbol: position.symbol, side: position.side, action: 'close',
            quantity: closeQty, leverage: position.leverage, reduceOnly: true,
          });
          if (!result.ok) {
            actions.push(`live:close_failed:${position.id}:${result.error ?? 'UNKNOWN'}`);
            continue;
          }
        } else {
          actions.push(`live:close_already_flat:${position.id}`);
        }
      }
      const pnl = realizedPnlUsdt({ position, exitPrice: price, config });
      position.status = 'closed';
      if (pnl != null) {
        risk[mode] = registerTradeOutcome({ risk: risk[mode], pnlUsdt: pnl, nowMs, config });
      }
      const trade: WebGridTrade = {
        id: `${position.id}-close-${nowMs}`, at, mode, symbol: position.symbol, side: position.side,
        action: 'close', price, quantity: position.quantity, marginUsdt: position.marginUsdt,
        leverage: position.leverage, slot: position.entries.length, reason: exitReason,
        pnlUsdt: pnl, gridType: position.gridType ?? null,
      };
      tradesByMode[mode].push(trade);
      appendTrade(trade, dir);
      events.push({
        mode, action: 'close', symbol: position.symbol, side: position.side, price,
        quantity: position.quantity, marginUsdt: position.marginUsdt, leverage: position.leverage,
        slot: position.entries.length, reason: exitReason, pnlUsdt: pnl, gridType: position.gridType ?? null,
      });
      actions.push(`${mode}:close:${exitReason}:${pnl == null ? '—' : `${pnl.toFixed(2)}USDT`}`);
    }

    // 2) 추가칸 — 실행 평면 규칙 전용(2026-12-23): AI 추가칸(AI_GRID_ADD) 제거. 신규 진입만 사용한다.

    // 3) 신규 진입 — AI 파이프라인 신호(TTL 5분) 우선, 없으면 규칙 신호 폴백 + ATR 배율
    const openCount = positions.filter((row) => row.status === 'open').length;
    // 24/7 자동매매: AI 13인 신호가 우선이고, AI 제공자 전원이 일시 불가일 때 만든 규칙 폴백 신호도
    // 같은 TTL·리스크 게이트를 통과하면 진입에 쓴다(대표 지시 2026-12-19).
    const pipelineFresh = input.pipelineSignal && input.pipelineSignal.pipelineStatus === 'signal'
      && nowMs - input.pipelineSignal.atMs <= 5 * 60_000
      ? input.pipelineSignal : null;
    const signal = pipelineFresh
      ? {
          side: pipelineFresh.side,
          gridType: pipelineFresh.gridType ?? null,
          reason: `${pipelineFresh.source}${pipelineFresh.gridType ? ` ${WEB_GRID_TYPE_LABEL[pipelineFresh.gridType]}` : ''} (${pipelineFresh.decision} ${pipelineFresh.confidence ?? '—'}%)`,
          signalAtMs: pipelineFresh.atMs, signalId: pipelineFresh.signalId,
        }
      : null;
    const leverage = leverageForVolatility(market.atrPct, config);
    // 백테스트 근거: 저변동성(ATR% < 0.5) 구간은 비용 대비 기대값이 음수 → 신규 진입 보류.
    const entryAtrOk = !(config.entryAtrMinPct > 0)
      || (market.atrPct != null && Number.isFinite(market.atrPct) && market.atrPct >= config.entryAtrMinPct);
    if (entriesHalted) {
      if (mode === 'paper') actions.push(`paper:entries_halted:${engineState.emergencyStoppedAt ? 'EMERGENCY_STOP' : 'PAUSED'}`);
    } else if (signal && leverage != null && !entryAtrOk) {
      if (mode === 'paper') {
        const atrLabel = market.atrPct == null ? 'NA' : market.atrPct.toFixed(2);
        actions.push(`paper:entry_blocked:ATR_BELOW_MIN:${atrLabel}<${config.entryAtrMinPct}`);
      }
    } else if (signal && leverage != null && openCount < config.maxPositions) {
      const symbolOpen = positions.some((row) => row.symbol === config.symbol && row.status === 'open');
      if (!symbolOpen) {
        const shortBlocked = signal.side === 'short' && !shortEntryAllowed(mode);
        const shortValidationBlock = mode === 'paper' && signal.side === 'short'
          ? paperShortValidationBlock(pipelineFresh, price) : null;
        const minEntryConfidence = effectiveEntryMinConfidence(mode, input.entryPolicy);
        const confidenceBlocked = Boolean(pipelineFresh && pipelineFresh.source !== 'pipeline:rule_fallback'
          && pipelineFresh.confidence != null && pipelineFresh.confidence < minEntryConfidence);
        const qualityBlock = pipelineFresh ? entryQualityBlock(pipelineFresh, price) : null;
        const fallbackConcentrated = Boolean(pipelineFresh && pipelineFresh.source === 'pipeline:rule_fallback'
          && openFallbackSymbols.size >= WEB_GRID_MAX_OPEN_RULE_FALLBACK);
        const featureBlock = pipelineFresh ? webGridEntryFeatureBlockReason(pipelineFresh, nowMs, input.entryPolicy) : null;
        const closedAt = mapLookup(input.symbolCooldowns, config.symbol.toUpperCase());
        if (shortBlocked) {
          actions.push(`${mode}:entry_blocked:${config.symbol}:SHORT_ENTRY_DISABLED`);
        } else if (shortValidationBlock) {
          actions.push(`${mode}:entry_blocked:${config.symbol}:${shortValidationBlock}`);
        } else if (confidenceBlocked) {
          actions.push(`${mode}:entry_blocked:${config.symbol}:CONFIDENCE_BELOW_${minEntryConfidence}`);
        } else if (qualityBlock) {
          actions.push(`${mode}:entry_blocked:${config.symbol}:${qualityBlock}`);
        } else if (fallbackConcentrated) {
          actions.push(`${mode}:entry_blocked:${config.symbol}:RULE_FALLBACK_MAX_OPEN_${WEB_GRID_MAX_OPEN_RULE_FALLBACK}`);
        } else if (featureBlock) {
          actions.push(`${mode}:entry_blocked:${config.symbol}:${featureBlock}`);
        } else if (closedAt != null && nowMs - closedAt < WEB_GRID_REENTRY_COOLDOWN_MS) {
          actions.push(`${mode}:entry_blocked:${config.symbol}:REENTRY_COOLDOWN_${WEB_GRID_REENTRY_COOLDOWN_MINUTES}M`);
        } else {
        const shortConfig = signal.side === 'short' ? shortEntryConfig(config, leverage) : config;
        const shortExits = signal.side === 'short' ? shortExitPrices(price, leverage) : null;
        const margins = slotMargins(shortConfig);
        const summary = summarizePositions(positions, price, risk[mode], tradesByMode[mode], nowMs);
        const gate = evaluateEntryRisk({
          config: shortConfig, risk: risk[mode], nowMs, side: signal.side,
          equityUsdt: summary.equityUsdt, usedMarginUsdt: summary.usedMarginUsdt,
          openPositions: openCount, newMarginUsdt: margins[0],
          signalAt: new Date(signal.signalAtMs).toISOString(), btcChange24hPct: market.change24hPct,
          ignoreLossGuards: mode === 'paper',
        });
        if (gate.allowed) {
          const opened = openGridPosition({
            mode, symbol: config.symbol, side: signal.side, price, leverage, config: shortConfig,
            nowMs, signalId: signal.signalId, signalAt: new Date(signal.signalAtMs).toISOString(),
            gridType: signal.gridType ?? null,
            takeProfitPrice: shortExits?.takeProfitPrice ?? null,
            stopLossPrice: shortExits?.stopLossPrice ?? null,
            trailingDisabled: signal.side === 'short' ? true : null,
          });
          if (opened.position) {
            let liveOk = true;
            if (mode === 'live') {
              if (!executor) {
                liveOk = false;
              } else {
                // 수동 보유 보존: 거래소에 같은 방향 기존 포지션이 있으면 그리드 진입 금지(합산 방지).
                let existingHeld: number | null = 0;
                if (input.livePositionCheck) {
                  existingHeld = await liveHeld.get(config.symbol, signal.side);
                }
                if (existingHeld == null) {
                  liveOk = false;
                  actions.push('live:open_blocked:EXCHANGE_POSITION_UNKNOWN');
                } else if (existingHeld > 1e-8) {
                  liveOk = false;
                  actions.push(`live:open_blocked:EXCHANGE_POSITION_EXISTS:${existingHeld}`);
                } else {
                  const result = await executor({
                    symbol: config.symbol, side: signal.side, action: 'open',
                    quantity: opened.position.quantity, leverage, reduceOnly: false,
                  });
                  if (!result.ok) {
                    liveOk = false;
                    actions.push(`live:open_failed:${result.error ?? 'UNKNOWN'}`);
                  }
                }
              }
            }
            if (liveOk) {
              positions.push(opened.position);
              const trade: WebGridTrade = {
                id: `${opened.position.id}-open`, at, mode, symbol: config.symbol, side: signal.side,
                action: 'open', price, quantity: opened.position.quantity, marginUsdt: opened.position.marginUsdt,
                leverage, slot: 1, reason: `SIGNAL:${signal.reason}`, pnlUsdt: null, gridType: signal.gridType ?? null,
              };
              tradesByMode[mode].push(trade);
              appendTrade(trade, dir);
              events.push({
                mode, action: 'open', symbol: config.symbol, side: signal.side, price,
                quantity: opened.position.quantity, marginUsdt: opened.position.marginUsdt,
                leverage, slot: 1, reason: signal.reason, pnlUsdt: null, gridType: signal.gridType ?? null,
              });
              actions.push(`${mode}:open:${signal.side}@${price} x${leverage}`);
            }
          } else if (opened.reason) {
            actions.push(`${mode}:open_blocked:${opened.reason}`);
          }
        } else if (mode === 'paper') {
          actions.push(`paper:entry_blocked:${gate.reasons.join(',')}`);
        }
        }
      }
    }
  }

  writePositions('paper', positionsByMode.paper, dir);
  writePositions('live', positionsByMode.live, dir);
  writeRiskTables({ paper: risk.paper, live: risk.live }, dir);

  // 거미줄 상태 표
  const gridRows: SpiderGridStateRow[] = [];
  for (const mode of ['paper', 'live'] as const) {
    const openPosition = positionsByMode[mode].find((row) => row.status === 'open' && row.symbol === config.symbol);
    gridRows.push({
      mode, symbol: config.symbol,
      slots: openPosition ? openPosition.entries.length : 0,
      maxSlots: config.maxSlots,
      averageEntryPrice: openPosition?.averageEntryPrice ?? null,
      lastEntryAt: openPosition?.lastEntryAt ?? null,
      updatedAt: at,
    });
  }
  writeSpiderGridState(gridRows, dir);

  const summaries = (['paper', 'live'] as const).map((mode) => {
    const summary = summarizePositions(positionsByMode[mode], price, risk[mode], tradesByMode[mode], nowMs);
    return {
      equityUsdt: summary.equityUsdt,
      usedMarginUsdt: summary.usedMarginUsdt,
      openPositions: summary.openPositions,
      realizedPnlTodayUsdt: risk[mode].realizedPnlTodayUsdt,
      consecutiveLosses: risk[mode].consecutiveLosses,
      cooldownUntil: risk[mode].cooldownUntil,
      tradesToday: tradesToday(tradesByMode[mode], risk[mode].day),
    };
  });
  const finalPipelineFresh = input.pipelineSignal && nowMs - input.pipelineSignal.atMs <= 5 * 60_000 ? input.pipelineSignal : null;
  const finalRule = webGridRuleSignal(market.candles, input.htfTrend ?? null);
  return {
    at,
    status: 'OK',
    events,
    signal: finalPipelineFresh
      ? { side: finalPipelineFresh.side, source: finalPipelineFresh.source, ageMinutes: Math.max(0, Math.round((nowMs - finalPipelineFresh.atMs) / 60_000)) }
      : finalRule ? { side: finalRule.side, source: 'rule:EMA20/60+RSI14', ageMinutes: 0 } : null,
    pipeline: input.pipelineSignal
      ? { id: input.pipelineSignal.signalId, decision: input.pipelineSignal.decision, confidence: input.pipelineSignal.confidence, status: input.pipelineSignal.pipelineStatus, source: input.pipelineSignal.source }
      : null,
    leverage: leverageForVolatility(market.atrPct, config),
    actions,
    paper: summaries[0],
    live: { ...summaries[1], liveEnabled: Boolean(input.liveExecutor), liveBlockReason: input.liveBlockReason ?? null },
  };
}

export type WebGridPipelineSignalLike = {
  side: WebGridSide;
  gridType?: WebGridType | null;
  atMs: number;
  signalId: string;
  source: string;
  decision: string;
  confidence: number | null;
  pipelineStatus: string;
  /** AI가 제시한 손절·목표·EMA20 — 진입 품질(추격·손익비) 필터에 쓴다. */
  stopLoss?: number | null;
  takeProfit?: number | null;
  ema20?: number | null;
  /** 신호 생성 시점 RSI 구간(≥70 과매수 · ≤30 과매도 · 그 외 neutral) — 피처 기반 진입 필터용. */
  rsiZone?: 'overbought' | 'oversold' | 'neutral' | null;
  /** 신호 생성 시점 MACD 히스토그램(EMA12-EMA26) — 숏 반등 거부 확인용. */
  macdHistogram?: number | null;
};

/** RSI14 값을 학습 기록과 같은 구간으로 분류한다(과매수 70+ · 과매도 30- · 그 외 neutral). */
export function webGridRsiZone(rsi14: number | null | undefined): 'overbought' | 'oversold' | 'neutral' | null {
  if (rsi14 == null || !Number.isFinite(rsi14)) return null;
  return rsi14 >= 70 ? 'overbought' : rsi14 <= 30 ? 'oversold' : 'neutral';
}

/**
 * 피처 기반 진입 차단 사유(학습 정책이 차단을 켠 경우에만).
 * - KST 20~23시 AI13 진입 차단(실측 23건 승률 0%·합계 -89.81).
 * - RSI neutral AI13 진입 차단(실측 46건 승률 19.6%·합계 -111.55).
 */
export function webGridEntryFeatureBlockReason(
  signal: Pick<WebGridPipelineSignalLike, 'source' | 'rsiZone'> | null | undefined,
  nowMs: number,
  policy?: WebGridEntryPolicy | null,
): string | null {
  if (!signal || !policy || signal.source !== 'pipeline:ai13') return null;
  const kstHour = new Date(nowMs + 9 * 3600_000).getUTCHours();
  if (policy.lateNightBlocked && (WEB_GRID_LATE_NIGHT_KST_HOURS as readonly number[]).includes(kstHour)) {
    return 'LATE_NIGHT_KST_20_23_BLOCKED';
  }
  if (policy.rsiNeutralBlocked && signal.rsiZone === 'neutral') return 'RSI_NEUTRAL_BLOCKED';
  return null;
}

/** 신규 진입 품질 필터(2026-12-20): 추격 진입과 손익비가 낮은 신호를 막는다. */
export const WEB_GRID_MAX_ENTRY_EXTENSION_PCT = 1.0;
export const WEB_GRID_MIN_RISK_REWARD = 1.5;

export function entryQualityBlock(
  signal: { source: string; side: WebGridSide; stopLoss?: number | null; takeProfit?: number | null; ema20?: number | null },
  price: number | null | undefined,
): string | null {
  if (signal.source === 'pipeline:rule_fallback') return null;
  if (!finite(price) || (price as number) <= 0) return null;
  const px = price as number;
  const ema20 = signal.ema20;
  if (finite(ema20) && (ema20 as number) > 0) {
    const extensionPct = signal.side === 'long'
      ? ((px - (ema20 as number)) / (ema20 as number)) * 100
      : (((ema20 as number) - px) / (ema20 as number)) * 100;
    if (extensionPct > WEB_GRID_MAX_ENTRY_EXTENSION_PCT) return `CHASE_EXTENDED_${WEB_GRID_MAX_ENTRY_EXTENSION_PCT}PCT`;
  }
  const sl = signal.stopLoss;
  const tp = signal.takeProfit;
  if (finite(sl) && finite(tp) && (sl as number) > 0 && (tp as number) > 0) {
    const risk = Math.abs(px - (sl as number));
    const reward = Math.abs((tp as number) - px);
    if (risk > 0 && reward / risk < WEB_GRID_MIN_RISK_REWARD - 1e-9) return `RISK_REWARD_BELOW_${WEB_GRID_MIN_RISK_REWARD}`;
  }
  return null;
}

function mapLookup<T>(source: Map<string, T> | Record<string, T> | null | undefined, key: string): T | null {
  if (!source) return null;
  if (source instanceof Map) return source.get(key) ?? null;
  const row = (source as Record<string, T>)[key];
  return row === undefined ? null : row;
}

/**
 * 다중 종목 틱 — 동시 보유 최대 maxPositions 종목(기본 5)을 각자 AI 신호로만 진입한다.
 * - 청산: 종목별 현재가로 TP/SL/시간/AI 판단 확인. 거래소에서 이미 청산(예약 TP/SL 체결)됐으면 기록만 닫는다.
 * - 진입: AI 13인 파이프라인 신호(확신도 검증 완료, TTL 5분)가 있는 종목만 롱/숏 진입(억지 진입·규칙 폴백 금지).
 * - 실거래 진입 후 거래소에 TP/SL 보호 예약주문을 함께 건다(서버가 멈춰도 거래소가 청산).
 */
export async function runFuturesWebGridMultiTick(input: {
  nowMs?: number;
  config?: WebGridConfig;
  symbols?: string[];
  tickers?: Map<string, WebGridTicker> | Record<string, WebGridTicker> | null;
  contractRule?: (symbol: string) => Promise<WebGridContractRule | null>;
  pipelineSignals?: Map<string, WebGridPipelineSignalLike> | Record<string, WebGridPipelineSignalLike> | null;
  aiManage?: Map<string, WebGridAiDecision> | Record<string, WebGridAiDecision> | null;
  /** 학습 기반 AI 청산 기준(생략 시 기본값: 확신도 75+, 보유 5분+). */
  aiPolicy?: WebGridAiClosePolicy | null;
  /** 학습 기반 진입 확신도 기준(생략 시 기본 70+). */
  entryPolicy?: WebGridEntryPolicy | null;
  /** 종목별 청산 시각 맵 — 청산 후 30분 재진입 쿨다운. */
  symbolCooldowns?: Map<string, number> | Record<string, number> | null;
  /** 시장 전체 레짐(risk_on/neutral/risk_off) — 레짐 반대 방향 신규 진입 차단. */
  marketRegime?: CryptoMarketRegime | null;
  liveExecutor?: WebGridLiveExecutor | null;
  liveBlockReason?: string | null;
  dataDir?: string;
  livePositionCheck?: ((symbol: string, side: WebGridSide) => Promise<number | null>) | null;
  /** 거래소 실제 가용 USDT. 있으면 live 진입 자본은 로컬 추정이 아니라 이 값 이하로 제한한다. */
  liveAvailableUsdt?: number | null;
  /** 승인된 1회 주문 명목 상한(USDT). 초과하는 live 신규 진입은 차단한다(대표 승인 2만원 이하). */
  liveMaxOrderNotionalUsdt?: number | null;
  /** 종목별 상위 시간봉(1H·4H) 추세 — 생략 시 틱에서 공개 캔들로 조회(3분 캐시)한다. */
  htfTrends?: Map<string, WebGridHtfTrend | null> | Record<string, WebGridHtfTrend | null> | null;
  /** 1H 스윙 신호(1H EMA/RSI + 4H 정렬 + EMA20) — 있으면 5m 그리드와 별도 레인으로 진입한다. */
  swingSignals?: Map<string, WebGridSwingSignal> | Record<string, WebGridSwingSignal> | null;
  /** 1H 스윙 live 진입 허용(기본 false: paper 표본 축적 전까지 live는 차단 — paper 먼저 원칙). */
  swingLiveEnabled?: boolean;
}): Promise<WebGridTickResult> {
  const nowMs = input.nowMs ?? Date.now();
  const dir = input.dataDir ?? webGridDataDir();
  const config = input.config ?? webGridConfigWithStoredCapital(process.env, dir);
  const symbols = input.symbols && input.symbols.length > 0 ? input.symbols : parseWebGridSymbols();
  const at = new Date(nowMs).toISOString();
  const actions: string[] = [];
  const events: WebGridTickEvent[] = [];
  // 이미 열린 규칙 폴백 포지션(종목 unique) — 폴백 진입 편중 상한 계산용.
  const openFallbackSymbols = new Set(
    readWebGridLearningRecords(dir)
      .filter((row) => row.status === 'open' && (row.signal?.source ?? '') === 'pipeline:rule_fallback')
      .map((row) => row.symbol.toUpperCase()),
  );
  const engineState = readEngineState(dir);
  const entriesHalted = engineState.paused;

  const tickerOf = (symbol: string): WebGridTicker | null => mapLookup(input.tickers, symbol.toUpperCase());
  const priceOf = (symbol: string): number | null => {
    const ticker = tickerOf(symbol.toUpperCase());
    return ticker && finite(ticker.price) && ticker.price > 0 ? ticker.price : null;
  };
  const btcChange24hPct = tickerOf('BTCUSDT')?.change24hPct ?? null;

  const tradesByMode: Record<WebGridMode, WebGridTrade[]> = {
    paper: readTrades('paper', dir),
    live: readTrades('live', dir),
  };
  const riskTables = readRiskTables(dir) ?? {
    paper: emptyRiskState(nowMs, config.capitalUsdt, kstDayKey(nowMs)),
    live: emptyRiskState(nowMs, config.capitalUsdt, kstDayKey(nowMs)),
  };
  const risk: Record<WebGridMode, WebGridRiskState> = {
    paper: riskFor(riskTables, 'paper', nowMs, config.capitalUsdt),
    live: riskFor(riskTables, 'live', nowMs, config.capitalUsdt),
  };
  const positionsByMode: Record<WebGridMode, GridPosition[]> = {
    paper: readPositions('paper', dir),
    live: readPositions('live', dir),
  };
  // 실거래 보유수량 점검은 틱당 1회·병렬로 미리 조회한다(순차 대기 누적 방지).
  const liveHeld = createPerTickLivePositionCheck(input.livePositionCheck);
  if (input.liveExecutor) liveHeld.prefetch(positionsByMode.live);
  // 트레일링 스톱 판정용 — 보유 중 추적해 둔 유리한 방향 가격 극단(롱=max, 숏=min).
  const favorableExtremeOf = (position: GridPosition): number | null => {
    const extreme = readWebGridPositionExtreme(position.id, dir);
    if (!extreme) return null;
    return position.side === 'long' ? extreme.max : extreme.min;
  };

  const priceMap = (): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const symbol of symbols) {
      const value = priceOf(symbol);
      if (value != null) out[symbol] = value;
    }
    for (const mode of ['paper', 'live'] as const) {
      for (const position of positionsByMode[mode]) {
        if (!(position.symbol in out)) {
          const value = priceOf(position.symbol);
          if (value != null) out[position.symbol] = value;
        }
      }
    }
    return out;
  };

  const recordClose = (
    mode: WebGridMode,
    position: GridPosition,
    exitPrice: number,
    exitReason: string,
    exitAi?: WebGridAiDecision | null,
  ) => {
    const pnl = realizedPnlUsdt({ position, exitPrice, config });
    position.status = 'closed';
    // 학습 데이터(1단계): 진입 스냅샷에 결과·청산사유·AI 관리 판단을 붙여 저장한다.
    recordWebGridLearningExit({
      position, exitPrice, exitReason, pnlUsdt: pnl,
      exitAi: exitAi ? {
        action: exitAi.action, side: exitAi.side, confidence: exitAi.confidence,
        source: exitAi.source, reason: exitAi.reason,
      } : null,
      config: { feeRatePct: config.feeRatePct, slippagePct: config.slippagePct },
      dir, nowMs,
    });
    if (pnl != null) risk[mode] = registerTradeOutcome({ risk: risk[mode], pnlUsdt: pnl, nowMs, config });
    const trade: WebGridTrade = {
      id: `${position.id}-close-${nowMs}`, at, mode, symbol: position.symbol, side: position.side,
      action: 'close', price: exitPrice, quantity: position.quantity, marginUsdt: position.marginUsdt,
      leverage: position.leverage, slot: position.entries.length, reason: exitReason,
      pnlUsdt: pnl, gridType: position.gridType ?? null,
    };
    tradesByMode[mode].push(trade);
    appendTrade(trade, dir);
    events.push({
      mode, action: 'close', symbol: position.symbol, side: position.side, price: exitPrice,
      quantity: position.quantity, marginUsdt: position.marginUsdt, leverage: position.leverage,
      slot: position.entries.length, reason: exitReason, pnlUsdt: pnl, gridType: position.gridType ?? null,
    });
    actions.push(`${mode}:close:${position.symbol}:${exitReason}:${pnl == null ? '—' : `${pnl.toFixed(2)}USDT`}`);
  };

  for (const mode of ['paper', 'live'] as const) {
    const positions = positionsByMode[mode];
    const executor = mode === 'live' ? input.liveExecutor ?? null : null;
    if (mode === 'live' && !executor) {
      if (input.liveBlockReason) actions.push(`live:blocked:${input.liveBlockReason}`);
      continue;
    }

    // 0-0) 보유 중 가격 최고·최저 추적 — 청산 시 MFE/MAE 계산에 쓴다(대표 지시 2026-12-19).
    for (const position of positions) {
      if (position.status !== 'open') continue;
      const pxTrack = priceOf(position.symbol);
      if (pxTrack != null && pxTrack > 0) trackWebGridPositionExtreme({ id: position.id, price: pxTrack, dir });
    }

    // 0) 실거래 대조 — 거래소 보유가 0이면 이미 청산(예약 TP/SL 체결 등)됐으므로 장부만 닫는다.
    if (mode === 'live' && executor && input.livePositionCheck) {
      for (const position of positions) {
        if (position.status !== 'open') continue;
        const held = await liveHeld.get(position.symbol, position.side);
        if (held == null || held > 1e-8) continue;
        const px = priceOf(position.symbol) ?? position.averageEntryPrice;
        const verdict = evaluateExit({ position, price: px, nowMs, config, favorableExtreme: favorableExtremeOf(position) });
        // 거래소 보유가 이미 0 — 예약 TP/SL 체결 또는 사용자의 수동(외부) 종료. 수동 종료도 구분해 기록한다.
        recordClose(mode, position, px, verdict.exit ? `${verdict.reason}:exchange_closed` : 'exchange_closed');
        await cancelBitgetWebGridProtectionOrders(position.symbol).catch(() => null);
      }
    }

    // 1) 청산 — 종목별 현재가 기준 TP/SL/시간/AI 반전.
    for (const position of positions) {
      if (position.status !== 'open') continue;
      const px = priceOf(position.symbol);
      if (px == null) continue;
      const verdict = evaluateExit({ position, price: px, nowMs, config, favorableExtreme: favorableExtremeOf(position) });
      let exitReason: string | null = verdict.exit ? verdict.reason : null;
      // 실행 평면 규칙 전용(2026-12-23): AI 조기청산(ai_close·ai_reversal) 경로를 제거했다.
      // 청산은 가격계획(손절·목표)·시간청산·보호주문 동기화로만 결정한다.
      if (!exitReason) continue;
      if (mode === 'live' && executor) {
        let closeQty = position.quantity;
        if (input.livePositionCheck) {
          const held = await liveHeld.get(position.symbol, position.side);
          if (held != null) closeQty = held <= 0 ? 0 : Math.min(position.quantity, held);
        }
        if (closeQty > 0) {
          const result = await executor({
            symbol: position.symbol, side: position.side, action: 'close',
            quantity: closeQty, leverage: position.leverage, reduceOnly: true,
          });
          if (!result.ok) {
            actions.push(`live:close_failed:${position.id}:${result.error ?? 'UNKNOWN'}`);
            continue;
          }
        } else {
          actions.push(`live:close_already_flat:${position.id}`);
        }
        await cancelBitgetWebGridProtectionOrders(position.symbol).catch(() => null);
      }
      recordClose(mode, position, px, exitReason, null);
    }

    // 2) 추가칸 — 물타기.
    //    실행 평면 규칙 전용(2026-12-23): AI_GRID_ADD 제거. live 자동 물타기는 없고,
    //    paper 실험(대표 지시)만 롱·숏 4칸 1/4 분할 역방향 간격으로 가격 조건 추가한다.
    const paperGridAdds = mode === 'paper' && paperGridExperimentEnabled();
    if (config.maxSlots > 1 || paperGridAdds) {
      for (const position of positions) {
        if (!paperGridAdds) continue;
        if (position.status !== 'open') continue;
        if (position.lane === 'swing1h') continue; // 스윙 레인은 1포지션 고정 — 물타기 없음
        if (entriesHalted) continue;
        const px = priceOf(position.symbol);
        if (px == null) continue;
        const paperBase = {
          ...paperGridConfig(config),
          symbol: position.symbol,
          minAddStepPct: position.side === 'short' ? WEB_GRID_PAPER_SHORT_ADD_STEP_PCT : WEB_GRID_PAPER_GRID_ADD_STEP_PCT,
        };
        const addConfig: WebGridConfig = position.side === 'short'
          ? shortEntryConfig(paperBase, position.leverage, { allowAveraging: true })
          : paperBase;
        const addReason = 'PAPER_GRID_ADD';
        const add = evaluateGridAdd({ position, price: px, nowMs, config: addConfig });
        if (!add.add || add.marginUsdt == null || add.quantity == null) continue;
        const updated = applyGridAdd({ position, price: px, marginUsdt: add.marginUsdt, quantity: add.quantity, nowMs });
        // paper 실험 포지션은 평단이 바뀌면 고정 절대 TP/SL 도 평단 기준으로 다시 계산한다.
        if (paperGridAdds) {
          const exits = exitPrices(
            { ...updated, takeProfitPrice: null, stopLossPrice: null },
            addConfig,
          );
          updated.takeProfitPrice = exits.takeProfitPrice;
          updated.stopLossPrice = exits.stopLossPrice;
          updated.trailingDisabled = true;
        }
        Object.assign(position, updated);
        const trade: WebGridTrade = {
          id: `${position.id}-add-${updated.entries.length}-${nowMs}`, at, mode, symbol: position.symbol,
          side: position.side, action: 'add', price: px, quantity: add.quantity, marginUsdt: add.marginUsdt,
          leverage: position.leverage, slot: updated.entries.length, reason: addReason, pnlUsdt: null,
          gridType: position.gridType ?? null,
        };
        tradesByMode[mode].push(trade);
        appendTrade(trade, dir);
        events.push({
          mode, action: 'add', symbol: position.symbol, side: position.side, price: px,
          quantity: add.quantity, marginUsdt: add.marginUsdt, leverage: position.leverage,
          slot: updated.entries.length, reason: addReason, pnlUsdt: null,
          gridType: position.gridType ?? null,
        });
        actions.push(`${mode}:add:${position.symbol}:${updated.entries.length}/${addConfig.maxSlots}@${px}`);
      }
    }

    // 3) 신규 진입 — AI 파이프라인 신호가 있는 종목만, 동시 보유 maxPositions 까지.
    if (entriesHalted) {
      if (mode === 'paper') actions.push(`paper:entries_halted:${engineState.emergencyStoppedAt ? 'EMERGENCY_STOP' : 'PAUSED'}`);
      continue;
    }
    const margins = slotMargins(config);
    for (const symbol of symbols) {
      const openRows = positions.filter((row) => row.status === 'open');
      if (openRows.length >= config.maxPositions) break;
      if (openRows.some((row) => row.symbol === symbol)) continue;
      const signal = mapLookup(input.pipelineSignals, symbol);
      if (!signal) continue;
      if (signal.pipelineStatus !== 'signal') continue; // AI 신호·규칙 폴백 모두 허용(24/7, 대표 지시 2026-12-19)
      if (nowMs - signal.atMs > 5 * 60_000) continue;
      // 학습 기반 진입 확신도 기준 — 저확신 AI 신호가 반복 손실이면 기준을 올린다(규칙 폴백은 확신도 게이트 예외).
      const minEntryConfidence = effectiveEntryMinConfidence(mode, input.entryPolicy);
      if (signal.source !== 'pipeline:rule_fallback' && signal.confidence != null && signal.confidence < minEntryConfidence) {
        actions.push(`${mode}:entry_blocked:${symbol}:CONFIDENCE_BELOW_${minEntryConfidence}`);
        continue;
      }
      // 실행 평면은 규칙 전용이다(AI 개입 제거, 2026-12-23). 옛 AI 시절 학습
      // 플래그(fallbackBlocked)는 규칙 신호 진입을 막지 않는다.
      // AI 미확인 폴백 진입이 한 방향으로 몰리지 않도록 동시 보유 종목 수를 제한한다.
      if (signal.source === 'pipeline:rule_fallback' && openFallbackSymbols.size >= WEB_GRID_MAX_OPEN_RULE_FALLBACK) {
        actions.push(`${mode}:entry_blocked:${symbol}:RULE_FALLBACK_MAX_OPEN_${WEB_GRID_MAX_OPEN_RULE_FALLBACK}`);
        continue;
      }
      // 피처 기반 진입 필터 — KST 20~23시·RSI neutral 구간은 학습 표본이 부진하면 차단한다.
      const featureBlock = webGridEntryFeatureBlockReason(signal, nowMs, input.entryPolicy);
      if (featureBlock) {
        actions.push(`${mode}:entry_blocked:${symbol}:${featureBlock}`);
        continue;
      }
      // 진입 품질 필터 — EMA20 과대 이격(추격)과 손익비 1.5 미만 신호는 건너뛴다.
      const qualityBlock = entryQualityBlock(signal, priceOf(symbol));
      if (qualityBlock) {
        actions.push(`${mode}:entry_blocked:${symbol}:${qualityBlock}`);
        continue;
      }
      // 청산 후 30분 재진입 쿨다운(유지) — 같은 종목을 AI 손절 직후 다시 잡는 회전(휩쏘) 방지.
      const closedAt = mapLookup(input.symbolCooldowns, symbol.toUpperCase());
      if (closedAt != null && nowMs - closedAt < WEB_GRID_REENTRY_COOLDOWN_MS) {
        actions.push(`${mode}:entry_blocked:${symbol}:REENTRY_COOLDOWN_${WEB_GRID_REENTRY_COOLDOWN_MINUTES}M`);
        continue;
      }
      // 상위 시간봉(1H·4H) 역행 진입 차단 — 사후검증에서 역행 신호의 4시간 승률이 절반 수준이었다.
      const htfTrend = mapLookup(input.htfTrends, symbol.toUpperCase());
      const htfBlock = htfTrendBlockReason(signal.side, htfTrend);
      if (htfBlock) {
        actions.push(`${mode}:entry_blocked:${symbol}:${htfBlock}`);
        continue;
      }
      // 숏 신규 진입 — live 는 기본 차단, paper 는 검증 규칙(손절 2%·반등 거부·확신도 80+ 등) 통과 시 허용.
      if (signal.side === 'short' && !shortEntryAllowed(mode)) {
        actions.push(`${mode}:entry_blocked:${symbol}:SHORT_ENTRY_DISABLED`);
        continue;
      }
      if (mode === 'paper' && signal.side === 'short') {
        const shortBlock = paperShortValidationBlock(signal, priceOf(symbol));
        if (shortBlock) {
          actions.push(`paper:entry_blocked:${symbol}:${shortBlock}`);
          continue;
        }
      }
      const regimeGate = marketRegimeAllowsSide(input.marketRegime?.regime ?? null, signal.side);
      // paper 는 레짐(risk_off)에서도 진입해 학습 표본을 쌓는다(대표 승인 2026-12-20). live 는 레짐 게이트를 유지한다.
      if (mode === 'live' && !regimeGate.allowed) {
        actions.push(`${mode}:entry_blocked:${symbol}:${regimeGate.reason}`);
        continue;
      }
      const px = priceOf(symbol);
      if (px == null) continue;
      const rule = input.contractRule ? await input.contractRule(symbol).catch(() => null) : null;
      const symConfig: WebGridConfig = {
        ...config,
        symbol,
        quantityStep: rule?.quantityStep ?? config.quantityStep,
        minQuantity: rule?.minQuantity ?? config.minQuantity,
      };
      const usedMargin = openRows.reduce((sum, row) => sum + row.marginUsdt, 0);
      const unrealized = openRows.reduce((sum, row) => sum + (positionMarginPnlUsdt(row, priceOf(row.symbol) ?? row.averageEntryPrice) ?? 0), 0);
      const localEquity = risk[mode].dayStartEquityUsdt + risk[mode].realizedPnlTodayUsdt + unrealized;
      const equity = mode === 'live' && finite(input.liveAvailableUsdt)
        ? Math.min(localEquity, input.liveAvailableUsdt as number)
        : localEquity;
      const leverage = config.leverageMin;
      // paper 실험: 롱·숏 모두 4칸 1/4 분할 물타기 + 고정 TP 10% ROE. live 는 기존 설정 유지.
      const paperEntryMode = mode === 'paper' && paperGridExperimentEnabled();
      const baseEntryConfig = paperEntryMode ? paperGridConfig(symConfig) : symConfig;
      // 숏 전용 진입 설정 — 리스크 0.5% · TP 10% ROE · SL 가격 2%. paper 실험에서만 물타기 허용.
      const entryConfig = signal.side === 'short'
        ? shortEntryConfig(baseEntryConfig, leverage, { allowAveraging: paperEntryMode })
        : baseEntryConfig;
      // paper(롱·숏)·숏은 평단 기준 고정 절대 TP/SL 을 저장하고 트레일링을 끈다.
      const fixedExits = (signal.side === 'short' || paperEntryMode)
        ? exitPrices({ side: signal.side, leverage, averageEntryPrice: px, takeProfitPrice: null, stopLossPrice: null }, entryConfig)
        : null;
      const entryMargin = (signal.side === 'short' || paperEntryMode) ? (slotMargins(entryConfig)[0] ?? 0) : margins[0];
      const gate = evaluateEntryRisk({
        config: entryConfig, risk: risk[mode], nowMs, side: signal.side,
        equityUsdt: equity, usedMarginUsdt: usedMargin, openPositions: openRows.length,
        newMarginUsdt: entryMargin, signalAt: new Date(signal.atMs).toISOString(), btcChange24hPct,
        // paper 는 손실차단 없이 24시간 가동(대표 지시 2026-12-20) — live 는 기존 안전장치 유지.
        ignoreLossGuards: mode === 'paper',
      });
      if (!gate.allowed) {
        // paper 와 동일하게 live 도 차단 사유를 남긴다(실계좌 가용 USDT 0·주문 상한 등 관측 가능).
        actions.push(`${mode}:entry_blocked:${symbol}:${gate.reasons.join(',')}`);
        continue;
      }
      const opened = openGridPosition({
        mode, symbol, side: signal.side, price: px, leverage, config: entryConfig,
        nowMs, signalId: signal.signalId, signalAt: new Date(signal.atMs).toISOString(),
        gridType: signal.gridType ?? null,
        takeProfitPrice: fixedExits?.takeProfitPrice ?? null,
        stopLossPrice: fixedExits?.stopLossPrice ?? null,
        trailingDisabled: (signal.side === 'short' || paperEntryMode) ? true : null,
      });
      if (!opened.position) {
        if (opened.reason) actions.push(`${mode}:open_blocked:${symbol}:${opened.reason}`);
        continue;
      }
      let liveOk = true;
      if (mode === 'live') {
        if (!executor) {
          liveOk = false;
        } else if (finite(input.liveMaxOrderNotionalUsdt)
          && opened.position.quantity * px > (input.liveMaxOrderNotionalUsdt as number)) {
          liveOk = false;
          actions.push(`live:open_blocked:${symbol}:ORDER_NOTIONAL_ABOVE_APPROVAL_CAP`);
        } else {
          let existingHeld: number | null = 0;
          if (input.livePositionCheck) existingHeld = await liveHeld.get(symbol, signal.side);
          if (existingHeld == null) {
            liveOk = false;
            actions.push(`live:open_blocked:${symbol}:EXCHANGE_POSITION_UNKNOWN`);
          } else if (existingHeld > 1e-8) {
            liveOk = false;
            actions.push(`live:open_blocked:${symbol}:EXCHANGE_POSITION_EXISTS:${existingHeld}`);
          } else {
            const result = await executor({
              symbol, side: signal.side, action: 'open',
              quantity: opened.position.quantity, leverage, reduceOnly: false,
            });
            if (!result.ok) {
              liveOk = false;
              actions.push(`live:open_failed:${symbol}:${result.error ?? 'UNKNOWN'}`);
            } else {
              // 거래소 TP/SL 보호 예약주문 — 서버가 멈춰도 거래소가 청산한다.
              // 트레일링 스톱이 켜져 있으면 고정 익절 주문은 걸지 않는다(고점 추적이 먼저 청산하지 않도록).
              const exits = protectionOrderPrices(opened.position, entryConfig);
              const protect = await placeBitgetWebGridProtectionOrders({
                symbol, side: signal.side, quantity: opened.position.quantity,
                takeProfitPrice: exits.takeProfitPrice, stopLossPrice: exits.stopLossPrice,
              }).catch(() => ({ ok: false, placed: [], errors: ['PROTECT_CALL_FAILED'] }));
              if (!protect.ok) actions.push(`live:protect_failed:${symbol}:${protect.errors.join('|').slice(0, 120)}`);
              else actions.push(`live:protect_placed:${symbol}:${protect.placed.join('+')}`);
            }
          }
        }
      }
      if (!liveOk) continue;
      positions.push(opened.position);
      // 학습 데이터(1단계): 진입 시점의 AI 13인 판단·시장 지표를 스냅샷으로 남긴다.
      recordWebGridLearningEntry({
        position: opened.position,
        signal: {
          signalId: signal.signalId, source: signal.source, decision: signal.decision,
          confidence: signal.confidence, gridType: signal.gridType ?? null, side: signal.side,
        },
        pipelineRun: readPipelineRuns(dir).find((row) => row.id === signal.signalId) ?? null,
        btcChange24hPct,
        marketRegime: input.marketRegime?.regime ?? null,
        dir, nowMs,
      });
      const trade: WebGridTrade = {
        id: `${opened.position.id}-open`, at, mode, symbol, side: signal.side,
        action: 'open', price: px, quantity: opened.position.quantity, marginUsdt: opened.position.marginUsdt,
        leverage, slot: 1, reason: `SIGNAL:${signal.source}${signal.gridType ? ` ${WEB_GRID_TYPE_LABEL[signal.gridType]}` : ''} (${signal.decision} ${signal.confidence ?? '—'}%)`,
        pnlUsdt: null, gridType: signal.gridType ?? null,
      };
      tradesByMode[mode].push(trade);
      appendTrade(trade, dir);
      events.push({
        mode, action: 'open', symbol, side: signal.side, price: px,
        quantity: opened.position.quantity, marginUsdt: opened.position.marginUsdt,
        leverage, slot: 1, reason: trade.reason, pnlUsdt: null, gridType: signal.gridType ?? null,
      });
      actions.push(`${mode}:open:${symbol}:${signal.side}@${px} x${leverage}`);
    }

    // 3b) 1H 스윙 레인 — 1H EMA20/60 + RSI14 + 4H EMA 정렬 + 1H 종가 EMA20 확인.
    //     stop 2ATR · target 4ATR · 48봉(48시간) 보유 · 레인당 동시 1포지션 · 물타기/AI 조기청산 없음.
    //     백테스트(비중복 1포지션): 798건 승률 41.1%·평균 +0.185%/거래(비용 0.16% 포함).
    if (input.swingSignals) {
      const openSwingRows = positions.filter((row) => row.status === 'open' && row.lane === 'swing1h');
      const openAllRows = positions.filter((row) => row.status === 'open');
      const heldSymbols = new Set(openAllRows.map((row) => row.symbol.toUpperCase()));
      for (const symbol of symbols) {
        if (openSwingRows.length >= WEB_GRID_SWING_MAX_OPEN) break;
        if (heldSymbols.has(symbol.toUpperCase())) continue; // 같은 모드에 이미 열린 종목은 중복 진입 금지
        const signal = mapLookup(input.swingSignals, symbol);
        if (!signal) continue;
        if (nowMs - signal.atMs > WEB_GRID_SWING_SIGNAL_TTL_MS) continue;
        // paper 먼저 원칙: live 스윙은 paper 표본(승률·기대값) 확인 후 FUTURES_WEB_GRID_SWING_LIVE=true 로 연다.
        if (mode === 'live' && input.swingLiveEnabled !== true) {
          actions.push(`live:swing_blocked:${symbol}:SWING_LIVE_PAPER_ONLY`);
          continue;
        }
        const closedAt = mapLookup(input.symbolCooldowns, symbol.toUpperCase());
        if (closedAt != null && nowMs - closedAt < WEB_GRID_REENTRY_COOLDOWN_MS) {
          actions.push(`${mode}:swing_blocked:${symbol}:REENTRY_COOLDOWN_${WEB_GRID_REENTRY_COOLDOWN_MINUTES}M`);
          continue;
        }
        // 1H 스윙은 시장 레짐 게이트를 적용하지 않는다 — 125일 백테스트(10종목, 비용 0.16%):
        // base +0.149%/거래(876건) → 레짐 live정책 +0.124% · risk_off 전면차단 +0.090% 로 모두 악화.
        // 급락 롱 차단(CRASH_LONG_BLOCK)·일일 손실한도 등 live 안전장치는 evaluateEntryRisk 에 그대로 남는다.
        const px = priceOf(symbol);
        if (px == null) continue;
        const leverage = config.leverageMin;
        const levels = swingEntryLevels({ side: signal.side, price: px, atrPct: signal.atrPct, leverage });
        if (!levels) continue;
        const rule = input.contractRule ? await input.contractRule(symbol).catch(() => null) : null;
        const swingConfig: WebGridConfig = {
          ...config,
          symbol,
          maxPositions: WEB_GRID_SWING_MAX_OPEN,
          maxSlots: 1,
          slMarginPct: levels.slMarginPct,
          tpMarginPct: levels.tpMarginPct,
          // 스윙은 고정 ATR 장벽 — 트레일링 비활성(고정 TP/SL 보호주문을 건다).
          trailArmMarginPct: 0,
          trailGapMarginPct: 0,
          maxHoldMinutes: WEB_GRID_SWING_MAX_HOLD_MINUTES,
          quantityStep: rule?.quantityStep ?? config.quantityStep,
          minQuantity: rule?.minQuantity ?? config.minQuantity,
        };
        const swingMargin = slotMargins(swingConfig)[0] ?? 0;
        const usedMargin = openAllRows.reduce((sum, row) => sum + row.marginUsdt, 0);
        const unrealized = openAllRows.reduce((sum, row) => sum + (positionMarginPnlUsdt(row, priceOf(row.symbol) ?? row.averageEntryPrice) ?? 0), 0);
        const localEquity = risk[mode].dayStartEquityUsdt + risk[mode].realizedPnlTodayUsdt + unrealized;
        const equity = mode === 'live' && finite(input.liveAvailableUsdt)
          ? Math.min(localEquity, input.liveAvailableUsdt as number)
          : localEquity;
        const gate = evaluateEntryRisk({
          config: swingConfig, risk: risk[mode], nowMs, side: signal.side,
          equityUsdt: equity, usedMarginUsdt: usedMargin, openPositions: openSwingRows.length,
          newMarginUsdt: swingMargin, signalAt: new Date(signal.atMs).toISOString(), btcChange24hPct,
          ignoreLossGuards: mode === 'paper',
        });
        if (!gate.allowed) {
          actions.push(`${mode}:swing_blocked:${symbol}:${gate.reasons.join(',')}`);
          continue;
        }
        const signalId = `swing1h-${mode}-${symbol}-${signal.atMs}`;
        const opened = openGridPosition({
          mode, symbol, side: signal.side, price: px, leverage, config: swingConfig,
          nowMs, signalId, signalAt: new Date(signal.atMs).toISOString(),
          gridType: signal.side === 'short' ? 'down' : 'up',
          lane: 'swing1h',
          takeProfitPrice: levels.takeProfitPrice,
          stopLossPrice: levels.stopLossPrice,
          id: `${mode}-swing1h-${symbol}-${nowMs}`,
        });
        if (!opened.position) {
          if (opened.reason) actions.push(`${mode}:swing_open_blocked:${symbol}:${opened.reason}`);
          continue;
        }
        let liveOk = true;
        if (mode === 'live') {
          if (!executor) {
            liveOk = false;
          } else if (finite(input.liveMaxOrderNotionalUsdt)
            && opened.position.quantity * px > (input.liveMaxOrderNotionalUsdt as number)) {
            liveOk = false;
            actions.push(`live:swing_open_blocked:${symbol}:ORDER_NOTIONAL_ABOVE_APPROVAL_CAP`);
          } else {
            let existingHeld: number | null = 0;
            if (input.livePositionCheck) existingHeld = await liveHeld.get(symbol, signal.side);
            if (existingHeld == null) {
              liveOk = false;
              actions.push(`live:swing_open_blocked:${symbol}:EXCHANGE_POSITION_UNKNOWN`);
            } else if (existingHeld > 1e-8) {
              liveOk = false;
              actions.push(`live:swing_open_blocked:${symbol}:EXCHANGE_POSITION_EXISTS:${existingHeld}`);
            } else {
              const result = await executor({
                symbol, side: signal.side, action: 'open',
                quantity: opened.position.quantity, leverage, reduceOnly: false,
              });
              if (!result.ok) {
                liveOk = false;
                actions.push(`live:swing_open_failed:${symbol}:${result.error ?? 'UNKNOWN'}`);
              } else {
                // 스윙은 고정 ATR 목표/손절 보호주문을 건다(swingConfig: 트레일링 비활성).
                const exits = protectionOrderPrices(opened.position, swingConfig);
                const protect = await placeBitgetWebGridProtectionOrders({
                  symbol, side: signal.side, quantity: opened.position.quantity,
                  takeProfitPrice: exits.takeProfitPrice, stopLossPrice: exits.stopLossPrice,
                }).catch(() => ({ ok: false, placed: [], errors: ['PROTECT_CALL_FAILED'] }));
                if (!protect.ok) actions.push(`live:swing_protect_failed:${symbol}:${protect.errors.join('|').slice(0, 120)}`);
                else actions.push(`live:swing_protect_placed:${symbol}:${protect.placed.join('+')}`);
              }
            }
          }
        }
        if (!liveOk) continue;
        positions.push(opened.position);
        openSwingRows.push(opened.position);
        openAllRows.push(opened.position);
        heldSymbols.add(symbol.toUpperCase());
        recordWebGridLearningEntry({
          position: opened.position,
          signal: {
            signalId, source: 'swing1h', decision: `SWING ${signal.side.toUpperCase()}`,
            confidence: null, gridType: opened.position.gridType ?? null, side: signal.side,
          },
          pipelineRun: null,
          btcChange24hPct,
          marketRegime: input.marketRegime?.regime ?? null,
          dir, nowMs,
        });
        const trade: WebGridTrade = {
          id: `${opened.position.id}-open`, at, mode, symbol, side: signal.side,
          action: 'open', price: px, quantity: opened.position.quantity, marginUsdt: opened.position.marginUsdt,
          leverage, slot: 1,
          reason: `SWING_1H:${signal.reason} · stop ${levels.stopPct}% / target ${levels.targetPct}%`,
          pnlUsdt: null, gridType: opened.position.gridType ?? null,
        };
        tradesByMode[mode].push(trade);
        appendTrade(trade, dir);
        events.push({
          mode, action: 'open', symbol, side: signal.side, price: px,
          quantity: opened.position.quantity, marginUsdt: opened.position.marginUsdt,
          leverage, slot: 1, reason: trade.reason, pnlUsdt: null, gridType: opened.position.gridType ?? null,
        });
        actions.push(`${mode}:swing_open:${symbol}:${signal.side}@${px} ATR${signal.atrPct.toFixed(2)}% stop${levels.stopLossPrice.toFixed(4)} tp${levels.takeProfitPrice.toFixed(4)}`);
      }
    }
  }

  writePositions('paper', positionsByMode.paper, dir);
  writePositions('live', positionsByMode.live, dir);
  writeRiskTables({ paper: risk.paper, live: risk.live }, dir);

  const prices = priceMap();
  // 거미줄 상태 표 — 종목별로 남긴다(UI·진단용).
  const gridRows: SpiderGridStateRow[] = [];
  for (const mode of ['paper', 'live'] as const) {
    for (const symbol of symbols) {
      const openPosition = positionsByMode[mode].find((row) => row.status === 'open' && row.symbol === symbol);
      if (!openPosition && symbol !== config.symbol) continue;
      gridRows.push({
        mode, symbol,
        slots: openPosition ? openPosition.entries.length : 0,
        maxSlots: config.maxSlots,
        averageEntryPrice: openPosition?.averageEntryPrice ?? null,
        lastEntryAt: openPosition?.lastEntryAt ?? null,
        updatedAt: at,
      });
    }
  }
  writeSpiderGridState(gridRows, dir);

  const summaries = (['paper', 'live'] as const).map((mode) => {
    const summary = summarizePositions(positionsByMode[mode], prices, risk[mode], tradesByMode[mode], nowMs);
    return {
      equityUsdt: summary.equityUsdt,
      usedMarginUsdt: summary.usedMarginUsdt,
      openPositions: summary.openPositions,
      realizedPnlTodayUsdt: risk[mode].realizedPnlTodayUsdt,
      consecutiveLosses: risk[mode].consecutiveLosses,
      cooldownUntil: risk[mode].cooldownUntil,
      tradesToday: tradesToday(tradesByMode[mode], risk[mode].day),
    };
  });
  let latestSignal: WebGridPipelineSignalLike | null = null;
  for (const symbol of symbols) {
    const signal = mapLookup(input.pipelineSignals, symbol);
    if (signal && nowMs - signal.atMs <= 5 * 60_000 && (!latestSignal || signal.atMs > latestSignal.atMs)) latestSignal = signal;
  }
  return {
    at,
    status: 'OK',
    events,
    signal: latestSignal ? { side: latestSignal.side, source: latestSignal.source, ageMinutes: Math.max(0, Math.round((nowMs - latestSignal.atMs) / 60_000)) } : null,
    pipeline: latestSignal
      ? { id: latestSignal.signalId, decision: latestSignal.decision, confidence: latestSignal.confidence, status: latestSignal.pipelineStatus, source: latestSignal.source }
      : null,
    leverage: config.leverageMin,
    actions,
    paper: summaries[0],
    live: { ...summaries[1], liveEnabled: Boolean(input.liveExecutor), liveBlockReason: input.liveBlockReason ?? null },
  };
}

export type WebGridStatus = {
  at: string;
  config: { symbol: string; symbols: string[]; capitalUsdt: number; capitalKrw: number | null; fxRate: number | null; maxPositions: number; maxSlots: number; leverageMin: number; leverageMax: number; addIntervalMinutes: number; gridTypes: WebGridType[]; tpMarginPct: number; slMarginPct: number; maxHoldMinutes: number; riskPerTradePct: number; dailyLossLimitPct: number; requiredMarginUsdt: number; slotMarginsUsdt: number[] };
  warnings: readonly string[];
  live: { enabled: boolean; blockReason: string | null };
  engine: WebGridEngineState;
  lastPrice: number | null;
  lastTick: WebGridTickResult | null;
  /** 최근 AI 파이프라인 판정(에이전트 브리핑 포함) — 카드 UI용 */
  pipeline: AgentPipelineRun | null;
  pipelineRunsToday: number;
  /** 자동매매 정지 시각 — 이 시각 이후 기록만 현재 세션으로 집계/표시한다. */
  sessionResetAt: string | null;
  /** 시장 전체 레짐 감시 결과(BTC 추세·24h 변동·상승 종목 비율). */
  marketRegime: CryptoMarketRegime | null;
  modes: Record<WebGridMode, {
    summary: WebGridModeSummary & { equityUsdt: number; usedMarginUsdt: number; marginRatioPercent: number | null; unrealizedPnlUsdt: number };
    /** 현재 세션(정지 이후 재시작 기준) 실적 — 정지 후 다시 시작하면 0부터 새로 쌓인다. */
    session: { resetAt: string | null; realizedPnlUsdt: number; tradesCount: number; wins: number; losses: number };
    positions: {
      id: string; symbol: string; side: WebGridSide; gridType: WebGridType | null; leverage: number; averageEntryPrice: number;
      quantity: number; marginUsdt: number; slots: number; maxSlots: number;
      /** 현재가(실시간 시세) — 매매일지 보유 행 '현재가' 표시용. */
      price: number | null;
      pnlPercent: number | null; pnlUsdt: number | null; liquidationPrice: number | null;
      takeProfitPrice: number | null; stopLossPrice: number | null;
      minutesToTimeStop: number | null; timeStopAt: string; openedAt: string; lastEntryAt: string;
      /** 거미줄 칸별 체결 내역 */
      entries: { slot: number; at: string; price: number; quantity: number; marginUsdt: number }[];
      /** 다음 추가칸 최소 시각(마지막 체결 + 간격) */
      nextAddAt: string | null;
    }[];
  }>;
};

export function readWebGridStatus(input: { price?: number | null; prices?: Record<string, number> | null; config?: WebGridConfig; lastTick?: WebGridTickResult | null; nowMs?: number; dataDir?: string; liveBlockReason?: string | null; liveEnabled?: boolean } = {}): WebGridStatus {
  const dir = input.dataDir ?? webGridDataDir();
  const config = input.config ?? webGridConfigWithStoredCapital(process.env, dir);
  const nowMs = input.nowMs ?? Date.now();
  const riskTables = readRiskTables(dir);
  const price = finite(input.price) ? input.price : null;
  const priceTable: Record<string, number> = {};
  if (input.prices) {
    for (const [symbol, value] of Object.entries(input.prices)) {
      if (finite(value) && value > 0) priceTable[symbol.toUpperCase()] = value;
    }
  }
  if (price != null && price > 0 && priceTable[config.symbol.toUpperCase()] == null) priceTable[config.symbol.toUpperCase()] = price;
  const priceFor = (symbol: string): number | null => {
    const value = priceTable[symbol.toUpperCase()];
    return finite(value) && value > 0 ? value : price;
  };
  const priceMap: Record<string, number> = { ...priceTable };
  const allRuns = readPipelineRuns(dir);
  const pipeline = allRuns.length > 0 ? allRuns[allRuns.length - 1] : null;
  const sessionResetAt = readSessionState(dir).resetAt;
  const resetMs = sessionResetAt ? Date.parse(sessionResetAt) : Number.NaN;
  const marketRegime = readCryptoMarketRegime(dir);
  const modes = {} as WebGridStatus['modes'];
  for (const mode of ['paper', 'live'] as const) {
    const positions = readPositions(mode, dir);
    const open = positions.filter((row) => row.status === 'open');
    const risk = riskFor(riskTables, mode, nowMs, config.capitalUsdt);
    const trades = readTrades(mode, dir);
    for (const position of positions) {
      if (position.status === 'open') {
        const value = priceFor(position.symbol);
        if (value != null) priceMap[position.symbol.toUpperCase()] = value;
      }
    }
    const summary = summarizePositions(positions, priceMap, risk, trades, nowMs);
    const sessionTrades = trades.filter((trade) => {
      if (trade.action !== 'close') return false;
      const atMs = Date.parse(trade.at);
      return Number.isFinite(atMs) && (!Number.isFinite(resetMs) || atMs >= resetMs);
    });
    const sessionRealized = sessionTrades.reduce((sum, trade) => sum + (trade.pnlUsdt ?? 0), 0);
    modes[mode] = {
      session: {
        resetAt: sessionResetAt,
        realizedPnlUsdt: Math.round(sessionRealized * 100) / 100,
        tradesCount: sessionTrades.length,
        wins: sessionTrades.filter((trade) => (trade.pnlUsdt ?? 0) > 0).length,
        losses: sessionTrades.filter((trade) => (trade.pnlUsdt ?? 0) < 0).length,
      },
      summary: {
        equityUsdt: summary.equityUsdt,
        usedMarginUsdt: summary.usedMarginUsdt,
        openPositions: summary.openPositions,
        realizedPnlTodayUsdt: risk.realizedPnlTodayUsdt,
        consecutiveLosses: risk.consecutiveLosses,
        cooldownUntil: risk.cooldownUntil,
        tradesToday: tradesToday(trades, risk.day),
        marginRatioPercent: marginRatioPercent(summary.usedMarginUsdt, summary.equityUsdt),
        unrealizedPnlUsdt: summary.unrealizedPnlUsdt,
      },
      positions: open.map((position) => {
        const prices = exitPrices(position, config);
        const positionPrice = priceFor(position.symbol);
        return {
          id: position.id,
          symbol: position.symbol,
          side: position.side,
          gridType: position.gridType ?? null,
          leverage: position.leverage,
          averageEntryPrice: position.averageEntryPrice,
          quantity: position.quantity,
          marginUsdt: position.marginUsdt,
          slots: position.entries.length,
          maxSlots: config.maxSlots,
          price: positionPrice,
          pnlPercent: positionPrice == null ? null : positionMarginPnlPercent(position, positionPrice),
          pnlUsdt: positionPrice == null ? null : positionMarginPnlUsdt(position, positionPrice),
          liquidationPrice: estimateLiquidationPrice(position, config),
          takeProfitPrice: prices.takeProfitPrice,
          stopLossPrice: prices.stopLossPrice,
          minutesToTimeStop: minutesUntilTimeStop(position, nowMs),
          timeStopAt: position.timeStopAt,
          openedAt: position.openedAt,
          lastEntryAt: position.lastEntryAt,
          entries: position.entries.map((entry) => ({
            slot: entry.slot, at: entry.at, price: entry.price, quantity: entry.quantity, marginUsdt: entry.marginUsdt,
          })),
          nextAddAt: Number.isFinite(Date.parse(position.lastEntryAt))
            ? new Date(Date.parse(position.lastEntryAt) + config.addIntervalMinutes * 60_000).toISOString()
            : null,
        };
      }),
    };
  }
  return {
    at: new Date(nowMs).toISOString(),
    marketRegime,
    config: (() => {
      const stored = readEngineConfig(dir);
      return {
      symbol: config.symbol,
      symbols: parseWebGridSymbols(),
      capitalUsdt: config.capitalUsdt,
      capitalKrw: stored.capitalKrw,
      fxRate: stored.fxRate,
      maxPositions: config.maxPositions,
      maxSlots: config.maxSlots,
      leverageMin: config.leverageMin,
      leverageMax: config.leverageMax,
      addIntervalMinutes: config.addIntervalMinutes,
      gridTypes: ['up', 'sideways', 'down'] as WebGridType[],
      tpMarginPct: config.tpMarginPct,
      slMarginPct: config.slMarginPct,
      maxHoldMinutes: config.maxHoldMinutes,
      riskPerTradePct: config.riskPerTradePct,
      dailyLossLimitPct: config.dailyLossLimitPct,
      requiredMarginUsdt: requiredMarginForTrade(config),
      slotMarginsUsdt: slotMargins(config),
      };
    })(),
    warnings: WEB_GRID_WARNINGS,
    live: { enabled: input.liveEnabled ?? Boolean(liveExecutorFromEnv().executor), blockReason: input.liveBlockReason ?? liveExecutorFromEnv().reason },
    engine: readEngineState(dir),
    lastPrice: price,
    lastTick: input.lastTick ?? null,
    pipeline: pipeline ?? null,
    pipelineRunsToday: runsToday(allRuns, nowMs),
    sessionResetAt,
    modes,
  };
}

export type WebGridBollinger = { upper: number; middle: number; lower: number; percentB: number; widthPct: number };

/**
 * 볼린저밴드(20, 2σ) — 완료봉 종가 기준. %B(0=하단, 1=상단)와 밴드폭(%)을 함께 준다.
 * 값이 20개 미만이면 null — 지어내지 않는다.
 */
export function bollingerFromCloses(closes: readonly number[]): WebGridBollinger | null {
  if (closes.length < 20) return null;
  const win = closes.slice(-20);
  if (win.some((value) => !Number.isFinite(value) || value <= 0)) return null;
  const middle = win.reduce((sum, value) => sum + value, 0) / win.length;
  const variance = win.reduce((sum, value) => sum + (value - middle) ** 2, 0) / win.length;
  const sd = Math.sqrt(variance);
  const upper = middle + 2 * sd;
  const lower = middle - 2 * sd;
  const last = win[win.length - 1];
  const percentB = upper > lower ? (last - lower) / (upper - lower) : 0.5;
  return {
    upper: Number(upper.toPrecision(8)),
    middle: Number(middle.toPrecision(8)),
    lower: Number(lower.toPrecision(8)),
    percentB: Math.round(percentB * 1000) / 1000,
    widthPct: middle > 0 ? Math.round(((upper - lower) / middle) * 100 * 1000) / 1000 : 0,
  };
}

/** 파이프라인 문맥용 지표 계산(완료봉만). 값이 없으면 null — 지어내지 않는다. */
export function indicatorsFromCandles(candles: WebGridCandle[]) {
  const closed = candles.slice(0, -1);
  if (closed.length < 60) {
    return { ema20: null, ema60: null, rsi14: null, macdHistogram: null, atrPct: atrPercentFromCandles(candles), trend: null, high52w: null, low52w: null, bollinger20: null };
  }
  const closes = closed.map((candle) => candle.close);
  const emaSeries = (period: number) => {
    const k = 2 / (period + 1);
    let value = closes[0];
    for (let i = 1; i < closes.length; i += 1) value = closes[i] * k + value * (1 - k);
    return value;
  };
  const ema20 = emaSeries(20);
  const ema60 = emaSeries(60);
  const ema12 = emaSeries(12);
  const ema26 = emaSeries(26);
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - 14; i < closes.length; i += 1) {
    const change = closes[i] - closes[i - 1];
    if (change >= 0) gains += change;
    else losses -= change;
  }
  const rsi14 = losses === 0 ? 100 : 100 - 100 / (1 + gains / losses);
  const window = closed.slice(-288); // 24시간(5분봉)
  const high24h = Math.max(...window.map((candle) => candle.high));
  const low24h = Math.min(...window.map((candle) => candle.low));
  return {
    ema20, ema60, rsi14,
    macdHistogram: (ema12 - ema26),
    atrPct: atrPercentFromCandles(candles),
    trend: ema20 > ema60 ? 'up' as const : ema20 < ema60 ? 'down' as const : 'flat' as const,
    high52w: high24h,
    low52w: low24h,
    bollinger20: bollingerFromCloses(closes.slice(-20)),
  };
}

/**
 * 정밀 분석(수동 1회) — 트레이딩 탭에서 고른 종목으로 13명 에이전트 파이프라인을 즉시 실행한다.
 * 실패해도 예외를 던지지 않고 { ok:false, error } 를 돌려준다(지어낸 판정 금지).
 */
export async function runWebGridAnalysisOnDemand(input: {
  symbol?: string | null;
  nowMs?: number;
  dir?: string;
} = {}): Promise<{ ok: true; run: PipelineResult['run']; result: PipelineResult } | { ok: false; error: string }> {
  const dir = input.dir ?? webGridDataDir();
  const rawSymbol = (input.symbol ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const config = webGridConfigWithStoredCapital(process.env, dir);
  const symbol = rawSymbol || config.symbol;
  if (!/^[A-Z0-9]{3,20}$/.test(symbol)) return { ok: false, error: 'SYMBOL_INVALID' };
  const market = await readBitgetWebGridMarket(symbol).catch(() => null);
  if (!market) return { ok: false, error: 'MARKET_UNAVAILABLE' };
  const nowMs = input.nowMs ?? Date.now();
  const indicators = indicatorsFromCandles(market.candles);
  let news: AgentContext['news'] = [];
  try {
    const community = await Promise.race([
      getCryptoCommunityUpdates(symbol),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
    ]);
    news = (community?.items ?? []).slice(0, 5).map((item) => ({ title: item.title, source: item.source ?? 'unknown', publishedAt: item.publishedAt ?? '' }));
  } catch { news = []; }
  const htfTrend = await readBitgetWebGridHtfTrend(symbol).catch(() => null);
  const rule = webGridRuleSignal(market.candles, htfTrend);
  const runs = readPipelineRuns(dir);
  const ctx: AgentContext = {
    symbol,
    price: market.price,
    atrPct: market.atrPct,
    change24hPct: market.change24hPct,
    indicators,
    fundamentals: null,
    news,
    sentiment: { fearGreedIndex: null, label: null },
    pastReview: buildPastReview(runs, symbol, market.price),
    ruleFallback: rule ? { side: rule.side, reason: rule.reason } : null,
    htfTrend,
    orderflow: await readBitgetWebGridTickers([symbol])
      .then((map) => orderflowFromWebGridTicker(map?.get(symbol)))
      .catch(() => null),
  };
  try {
    const result = await runAgentPipeline({ ctx, callAi: createDefaultPipelineAiCaller(), nowMs, existingRuns: runs });
    return { ok: true, run: result.run, result };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message.slice(0, 120) : 'PIPELINE_FAILED' };
  }
}

let runtimeState: { lastTick: WebGridTickResult | null; lastPrice: number | null; prices: Record<string, number>; marketRegime: CryptoMarketRegime | null } = { lastTick: null, lastPrice: null, prices: {}, marketRegime: null };
let workerTimer: NodeJS.Timeout | null = null;

/** 일시정지/재개 — 재개 시 긴급정지도 함께 해제한다. */
export function setFuturesWebGridPaused(paused: boolean, input: { dir?: string; nowMs?: number; reason?: string | null } = {}) {
  const dir = input.dir ?? webGridDataDir();
  const nowMs = input.nowMs ?? Date.now();
  const current = readEngineState(dir);
  // 정지 시점을 세션 리셋 기준으로 기록한다(대시보드의 세션 지표 기준).
  // 회차 이력(session_history)에도 시작/정지를 남겨 매매일지 '전체'에서 회차별 내역을 보존한다.
  if (paused) {
    const atIso = new Date(nowMs).toISOString();
    writeSessionState({ resetAt: atIso }, dir);
    endSessionRound(atIso, input.reason ?? 'MANUAL_PAUSE', dir);
  } else {
    startSessionRound(new Date(nowMs).toISOString(), dir);
  }
  const next: WebGridEngineState = paused
    ? {
        paused: true,
        pausedAt: current.pausedAt ?? new Date(nowMs).toISOString(),
        emergencyStoppedAt: current.emergencyStoppedAt,
        emergencyReason: input.reason ?? current.emergencyReason,
      }
    : { paused: false, pausedAt: null, emergencyStoppedAt: null, emergencyReason: null };
  writeEngineState(next, dir);
  // 재개하면 AI 파이프라인·포지션 관리 판단을 기다리지 않고 다음 틱에서 즉시 1회 실행한다.
  if (!paused) {
    lastPipelineAtMs = 0;
    lastAiManageAtMs = 0;
    activePipelineSignal = null;
    activeAiManage = null;
    pipelineImmediateRequested = true;
  }
  return next;
}

/** 이 엔진이 낸(clientOid webgrid-) 미체결 주문만 취소한다. 수동 주문은 건드리지 않는다. */
export async function cancelFuturesWebGridPendingOrders(input: { symbol?: string; fetchImpl?: typeof fetch } = {}): Promise<{ ok: boolean; canceled: number; failed: number; error: string | null }> {
  const symbol = (input.symbol ?? webGridConfigWithStoredCapital().symbol).toUpperCase();
  const env = process.env;
  const apiKey = env.BITGET_API_KEY?.trim();
  const apiSecret = (env.BITGET_API_SECRET ?? env.BITGET_SECRET_KEY)?.trim();
  const passphrase = (env.BITGET_API_PASSPHRASE ?? env.BITGET_PASSPHRASE)?.trim();
  if (!apiKey || !apiSecret || !passphrase) return { ok: false, canceled: 0, failed: 0, error: 'BITGET_CREDENTIALS_NOT_CONFIGURED' };
  const fetchImpl = input.fetchImpl ?? fetch;
  const listPath = `/api/v2/mix/order/orders-pending?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES`;
  try {
    const response = await fetchImpl(`${BITGET_BASE}${listPath}`, {
      method: 'GET',
      headers: bitgetSignedHeaders(apiKey, apiSecret, passphrase, 'GET', listPath, ''),
      signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS),
    });
    const payload = await response.json() as { data?: unknown };
    const raw = payload.data as { entrustList?: Array<{ orderId?: string; clientOid?: string }> } | Array<{ orderId?: string; clientOid?: string }> | undefined;
    const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.entrustList) ? raw!.entrustList! : [];
    const targets = rows.filter((row) => String(row?.clientOid ?? '').startsWith('webgrid-') && row?.orderId);
    let canceled = 0;
    let failed = 0;
    for (const row of targets) {
      const cancelPath = '/api/v2/mix/order/cancel-order';
      const body = JSON.stringify({ symbol, productType: 'USDT-FUTURES', orderId: String(row.orderId) });
      try {
        const res = await fetchImpl(`${BITGET_BASE}${cancelPath}`, {
          method: 'POST',
          headers: bitgetSignedHeaders(apiKey, apiSecret, passphrase, 'POST', cancelPath, body),
          body,
          signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS),
        });
        const out = await res.json().catch(() => ({})) as { code?: string };
        if (out.code === '00000') canceled += 1; else failed += 1;
      } catch { failed += 1; }
    }
    return { ok: true, canceled, failed, error: null };
  } catch (error) {
    return { ok: false, canceled: 0, failed: 0, error: error instanceof Error ? error.message.slice(0, 120) : 'NETWORK_ERROR' };
  }
}

/** 거래소 예약(조건)주문용 빗겟 자격증명. 없으면 null. */
function bitgetCreds(env: NodeJS.ProcessEnv = process.env): { apiKey: string; apiSecret: string; passphrase: string } | null {
  const apiKey = env.BITGET_API_KEY?.trim();
  const apiSecret = (env.BITGET_API_SECRET ?? env.BITGET_SECRET_KEY)?.trim();
  const passphrase = (env.BITGET_API_PASSPHRASE ?? env.BITGET_PASSPHRASE)?.trim();
  return apiKey && apiSecret && passphrase ? { apiKey, apiSecret, passphrase } : null;
}

/** 이 엔진이 건 거미줄 보호(TP/SL) 예약주문 목록. 실패 시 null. */
export async function listBitgetWebGridProtectionOrders(symbol: string, fetchImpl: typeof fetch = fetch): Promise<Array<{ orderId: string; clientOid: string; triggerPrice: number | null; side: string | null }> | null> {
  const creds = bitgetCreds();
  if (!creds) return null;
  const requestPath = `/api/v2/mix/order/orders-plan-pending?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&planType=normal_plan`;
  try {
    const response = await fetchImpl(`${BITGET_BASE}${requestPath}`, {
      method: 'GET',
      headers: bitgetSignedHeaders(creds.apiKey, creds.apiSecret, creds.passphrase, 'GET', requestPath, ''),
      signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const payload = await response.json() as { data?: { entrustedList?: Array<Record<string, unknown>> } };
    const rows = Array.isArray(payload.data?.entrustedList) ? payload.data!.entrustedList! : [];
    return rows
      .filter((row) => String(row.clientOid ?? '').startsWith('webgrid-protect-'))
      .map((row) => ({
        orderId: String(row.orderId ?? ''),
        clientOid: String(row.clientOid ?? ''),
        triggerPrice: finite(Number(row.triggerPrice)) ? Number(row.triggerPrice) : null,
        side: typeof row.side === 'string' ? row.side : null,
      }))
      .filter((row) => row.orderId);
  } catch {
    return null;
  }
}

/**
 * 거래소에 익절/손절 조건주문(reduce-only, 시장가)을 미리 걸어둔다.
 * 서버가 멈춰도 거래소가 청산한다. hedge_mode 청산 side 는 보유 방향(롱=buy, 숏=sell) + tradeSide=close.
 */
export async function placeBitgetWebGridProtectionOrders(input: {
  symbol: string;
  side: WebGridSide;
  quantity: number;
  takeProfitPrice: number | null;
  stopLossPrice: number | null;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; placed: string[]; errors: string[] }> {
  const creds = bitgetCreds();
  if (!creds) return { ok: false, placed: [], errors: ['BITGET_CREDENTIALS_NOT_CONFIGURED'] };
  const fetchImpl = input.fetchImpl ?? fetch;
  const orderSide = input.side === 'long' ? 'buy' : 'sell';
  const placed: string[] = [];
  const errors: string[] = [];
  // 거래소 가격 소수 자릿수(contracts.pricePlace)에 맞춰 반올림해야 40808(scale) 오류가 나지 않는다.
  const contract = await readBitgetWebGridContractRule(input.symbol).catch(() => null);
  const priceDecimals = contract?.priceDecimals ?? 2;
  const roundPrice = (value: number) => Number(value.toFixed(priceDecimals));
  const placeOne = async (kind: 'tp' | 'sl', triggerPrice: number | null) => {
    if (!finite(triggerPrice) || triggerPrice <= 0) return;
    const rounded = roundPrice(triggerPrice);
    if (!(rounded > 0)) return;
    const requestPath = '/api/v2/mix/order/place-plan-order';
    const body = JSON.stringify({
      planType: 'normal_plan',
      symbol: input.symbol,
      productType: 'USDT-FUTURES',
      marginMode: 'isolated',
      marginCoin: 'USDT',
      size: String(input.quantity),
      price: String(rounded),
      triggerPrice: String(rounded),
      executePrice: '',
      triggerType: 'mark_price',
      orderType: 'market',
      side: orderSide,
      tradeSide: 'close',
      reduceOnly: 'YES',
      clientOid: `webgrid-protect-${kind}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    });
    try {
      const response = await fetchImpl(`${BITGET_BASE}${requestPath}`, {
        method: 'POST',
        headers: bitgetSignedHeaders(creds.apiKey, creds.apiSecret, creds.passphrase, 'POST', requestPath, body),
        body,
        signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS),
      });
      const payload = await response.json() as { code?: string; msg?: string };
      if (payload.code === '00000') placed.push(kind);
      else errors.push(`${kind}:${payload.code ?? 'UNKNOWN'}:${payload.msg ?? ''}`.slice(0, 120));
    } catch (error) {
      errors.push(`${kind}:${error instanceof Error ? error.message.slice(0, 80) : 'NETWORK_ERROR'}`);
    }
  };
  await placeOne('tp', input.takeProfitPrice);
  await placeOne('sl', input.stopLossPrice);
  return { ok: errors.length === 0, placed, errors };
}

/** 이 엔진의 거미줄 보호(TP/SL) 예약주문 취소. */
export async function cancelBitgetWebGridProtectionOrders(symbol: string, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; canceled: number; failed: number }> {
  const creds = bitgetCreds();
  if (!creds) return { ok: false, canceled: 0, failed: 0 };
  const pending = await listBitgetWebGridProtectionOrders(symbol, fetchImpl);
  if (!pending) return { ok: false, canceled: 0, failed: 0 };
  let canceled = 0;
  let failed = 0;
  for (const row of pending) {
    const requestPath = '/api/v2/mix/order/cancel-plan-order';
    const body = JSON.stringify({ symbol, productType: 'USDT-FUTURES', orderId: row.orderId, planType: 'normal_plan' });
    try {
      const response = await fetchImpl(`${BITGET_BASE}${requestPath}`, {
        method: 'POST',
        headers: bitgetSignedHeaders(creds.apiKey, creds.apiSecret, creds.passphrase, 'POST', requestPath, body),
        body,
        signal: AbortSignal.timeout(BITGET_FETCH_TIMEOUT_MS),
      });
      const out = await response.json().catch(() => ({})) as { code?: string };
      if (out.code === '00000') canceled += 1; else failed += 1;
    } catch { failed += 1; }
  }
  return { ok: failed === 0, canceled, failed };
}

/**
 * 보유 중인 실거래 포지션에 거래소 TP/SL 예약주문을 맞춘다(서버 재시작·누락 보완).
 * - 트레일링 스톱이 활성된 포지션은 거래소 손절주문 가격도 트레일링 손절선으로 올린다(틱 사이 급락 보호).
 * - onlyOpenPositions: 보유 포지션만 가볍게 동기화(매 틱 호출용). false 면 미보유 종목의 잔여 주문까지 정리한다.
 */
export async function syncFuturesWebGridProtectionOrders(
  input: { onlyOpenPositions?: boolean } = {},
): Promise<{ placed: number; canceled: number; errors: string[]; armed: Array<{ symbol: string; stopPrice: number | null }> }> {
  const config = webGridConfigWithStoredCapital();
  const open = readPositions('live').filter((row) => row.status === 'open');
  const symbols = [...new Set([
    ...open.map((row) => row.symbol),
    ...(input.onlyOpenPositions ? [] : parseWebGridSymbols()),
  ])];
  let placed = 0;
  let canceled = 0;
  const errors: string[] = [];
  // 트레일링 활성(armed) 종목과 거래소에 반영된 손절선 — 실거래 트레일링 실측 근거.
  const armed: Array<{ symbol: string; stopPrice: number | null }> = [];
  for (const symbol of symbols) {
    const pending = await listBitgetWebGridProtectionOrders(symbol);
    if (!pending) continue;
    const position = open.find((row) => row.symbol === symbol);
    if (!position) {
      if (pending.length > 0) {
        const result = await cancelBitgetWebGridProtectionOrders(symbol);
        canceled += result.canceled;
      }
      continue;
    }
    const extreme = readWebGridPositionExtreme(position.id);
    const favorableExtreme = extreme ? (position.side === 'long' ? extreme.max : extreme.min) : null;
    // 1H 스윙·검증 숏은 고정 절대 TP/SL — 트레일링을 끄고 절대가격 보호주문을 유지한다.
    const trailDisabled = position.lane === 'swing1h' || position.trailingDisabled === true;
    const positionConfig = trailDisabled ? { ...config, trailArmMarginPct: 0, trailGapMarginPct: 0 } : config;
    const prices = protectionOrderPrices(position, positionConfig, favorableExtreme);
    const trailingArmed = trailDisabled ? false : trailingStopLevel({ position, favorableExtreme, config }).armed;
    if (trailingArmed) armed.push({ symbol, stopPrice: finite(prices.stopLossPrice) ? prices.stopLossPrice : null });
    const tpRows = pending.filter((row) => row.clientOid.startsWith('webgrid-protect-tp-'));
    const slRows = pending.filter((row) => row.clientOid.startsWith('webgrid-protect-sl-'));
    const desiredTp = finite(prices.takeProfitPrice) && prices.takeProfitPrice > 0 ? prices.takeProfitPrice : null;
    const desiredSl = finite(prices.stopLossPrice) && prices.stopLossPrice > 0 ? prices.stopLossPrice : null;
    // 저장된 익절·손절 값이 바뀌면 기존 예약주문 가격과 달라진다 →
    // 전부 취소하고 새 가격으로 다시 등록한다(기존 보유 포지션에도 즉시 반영).
    // 트레일링 손절선은 고점을 따라 자주 움직이므로 0.15% 이상 개선될 때만 교체해 주문 churn 을 줄인다.
    const priceMatches = (existing: number | null, desired: number | null, tolerance = 0.0005) => {
      if (existing == null || desired == null) return false;
      if (!finite(existing) || !finite(desired) || existing <= 0 || desired <= 0) return false;
      return Math.abs(existing - desired) / Math.max(existing, desired) <= tolerance;
    };
    const slTolerance = trailingArmed ? 0.0015 : 0.0005;
    const tpMismatch = desiredTp == null
      ? tpRows.length > 0
      : tpRows.length !== 1 || !priceMatches(tpRows[0]?.triggerPrice ?? null, desiredTp);
    const slMismatch = desiredSl == null
      ? slRows.length > 0
      : slRows.length !== 1 || !priceMatches(slRows[0]?.triggerPrice ?? null, desiredSl, slTolerance);
    if (desiredTp == null && desiredSl == null && pending.length === 0) continue;
    if (tpMismatch || slMismatch) {
      if (pending.length > 0) {
        const cancelResult = await cancelBitgetWebGridProtectionOrders(symbol);
        canceled += cancelResult.canceled;
      }
      const result = await placeBitgetWebGridProtectionOrders({
        symbol,
        side: position.side,
        quantity: position.quantity,
        takeProfitPrice: desiredTp,
        stopLossPrice: desiredSl,
      });
      placed += result.placed.length;
      errors.push(...result.errors);
    }
  }
  return { placed, canceled, errors, armed };
}

/** 긴급정지 — 이 엔진이 연 포지션만 현재가로 청산하고 신규 진입을 막는다(수동 포지션 불간섭). */
export async function emergencyStopFuturesWebGrid(input: {
  dir?: string;
  nowMs?: number;
  reason?: string;
  config?: WebGridConfig;
  readMarket?: WebGridMarketProvider;
  liveExecutor?: WebGridLiveExecutor | null;
} = {}): Promise<{ ok: boolean; reason: string | null; closed: { paper: number; live: number }; failedLive: string[]; state: WebGridEngineState; events: WebGridTickEvent[] }> {
  const dir = input.dir ?? webGridDataDir();
  const nowMs = input.nowMs ?? Date.now();
  const config = input.config ?? webGridConfigWithStoredCapital(process.env, dir);
  const at = new Date(nowMs).toISOString();
  // 긴급정지도 세션 종료로 기록한다(해제·재시작 후 대시보드·마커 리셋).
  writeSessionState({ resetAt: at }, dir);
  endSessionRound(at, 'EMERGENCY_STOP', dir);
  const readMarket = input.readMarket ?? ((symbol: string) => readBitgetWebGridMarket(symbol));
  const { executor } = input.liveExecutor !== undefined
    ? { executor: input.liveExecutor }
    : liveExecutorFromEnv();
  const market = await readMarket(config.symbol).catch(() => null);
  const price = market && finite(market.price) && market.price > 0 ? market.price : null;
  const closed = { paper: 0, live: 0 };
  const failedLive: string[] = [];
  const events: WebGridTickEvent[] = [];
  if (price != null) {
    const riskTables = readRiskTables(dir) ?? {
      paper: emptyRiskState(nowMs, config.capitalUsdt, kstDayKey(nowMs)),
      live: emptyRiskState(nowMs, config.capitalUsdt, kstDayKey(nowMs)),
    };
    const risk: Record<WebGridMode, WebGridRiskState> = {
      paper: riskFor(riskTables, 'paper', nowMs, config.capitalUsdt),
      live: riskFor(riskTables, 'live', nowMs, config.capitalUsdt),
    };
    for (const mode of ['paper', 'live'] as const) {
      const positions = readPositions(mode, dir);
      for (const position of positions) {
        if (position.status !== 'open') continue;
        if (mode === 'live') {
          if (!executor) { failedLive.push(`${position.id}:LIVE_EXECUTOR_UNAVAILABLE`); continue; }
          const result = await executor({
            symbol: position.symbol, side: position.side, action: 'close',
            quantity: position.quantity, leverage: position.leverage, reduceOnly: true,
          });
          if (!result.ok) { failedLive.push(`${position.id}:${result.error ?? 'UNKNOWN'}`); continue; }
        }
        const pnl = realizedPnlUsdt({ position, exitPrice: price, config });
        position.status = 'closed';
        if (pnl != null) risk[mode] = registerTradeOutcome({ risk: risk[mode], pnlUsdt: pnl, nowMs, config });
        appendTrade({
          id: `${position.id}-emergency-${nowMs}`, at, mode, symbol: position.symbol, side: position.side,
          action: 'close', price, quantity: position.quantity, marginUsdt: position.marginUsdt,
          leverage: position.leverage, slot: position.entries.length, reason: 'EMERGENCY_STOP', pnlUsdt: pnl,
        }, dir);
        events.push({
          mode, action: 'close', symbol: position.symbol, side: position.side, price,
          quantity: position.quantity, marginUsdt: position.marginUsdt, leverage: position.leverage,
          slot: position.entries.length, reason: 'EMERGENCY_STOP', pnlUsdt: pnl,
        });
        closed[mode] += 1;
      }
      writePositions(mode, positions, dir);
    }
    writeRiskTables({ paper: risk.paper, live: risk.live }, dir);
  }
  const state = setFuturesWebGridPaused(true, { dir, nowMs, reason: input.reason ?? 'EMERGENCY_STOP' });
  const nextState: WebGridEngineState = { ...state, emergencyStoppedAt: at, emergencyReason: input.reason ?? 'EMERGENCY_STOP' };
  writeEngineState(nextState, dir);
  return {
    ok: price != null && failedLive.length === 0,
    reason: price == null ? 'PRICE_UNAVAILABLE' : failedLive.length > 0 ? 'LIVE_CLOSE_FAILED' : null,
    closed,
    failedLive,
    state: nextState,
    events,
  };
}
let lastPipelineAtMs = 0;
let lastAiManageAtMs = 0;
let pipelineImmediateRequested = false;
let activeAiManage: WebGridAiDecision | null = null;
let activePipelineSignal: { side: WebGridSide; gridType: WebGridType | null; atMs: number; signalId: string; source: string; decision: string; confidence: number | null; pipelineStatus: string } | null = null;

export function readWebGridRuntimeState() {
  return runtimeState;
}

/** 모드별 성과 요약(청산된 학습 기록 기준) — 2시간 주기 리포트용. */
export function summarizeWebGridPerformance(records: readonly {
  status?: string; mode?: string; pnlUsdt?: number | null; exitReason?: string | null; holdMinutes?: number | null;
}[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const mode of ['paper', 'live'] as const) {
    const rows = records.filter((row) => row.status === 'closed' && row.mode === mode);
    const pnls = rows.map((row) => finite(row.pnlUsdt) ? row.pnlUsdt as number : 0);
    const wins = pnls.filter((value) => value > 0).length;
    const total = Math.round(pnls.reduce((sum, value) => sum + value, 0) * 100) / 100;
    const byExitReason: Record<string, { count: number; pnlUsdt: number }> = {};
    for (const row of rows) {
      const reason = row.exitReason ?? 'unknown';
      const bucket = byExitReason[reason] ?? { count: 0, pnlUsdt: 0 };
      bucket.count += 1;
      bucket.pnlUsdt = Math.round((bucket.pnlUsdt + (finite(row.pnlUsdt) ? row.pnlUsdt as number : 0)) * 100) / 100;
      byExitReason[reason] = bucket;
    }
    const holds = rows.map((row) => finite(row.holdMinutes) ? row.holdMinutes as number : null).filter((v): v is number => v != null);
    out[mode] = {
      closed: rows.length,
      wins,
      winRatePct: rows.length > 0 ? Math.round((wins / rows.length) * 1000) / 10 : null,
      totalPnlUsdt: total,
      avgPnlUsdt: rows.length > 0 ? Math.round((total / rows.length) * 100) / 100 : null,
      avgHoldMinutes: holds.length > 0 ? Math.round(holds.reduce((a, b) => a + b, 0) / holds.length) : null,
      byExitReason,
    };
  }
  return out;
}

export function startFuturesWebGridWorker(): { stop(): void } | null {
  if (process.env.FUTURES_WEB_GRID_ENABLED === 'false') return null;
  if (workerTimer) return { stop: () => { if (workerTimer) clearInterval(workerTimer); workerTimer = null; } };
  const startupConfig = webGridConfigWithStoredCapital();
  const symbols = parseWebGridSymbols();
  const { executor, reason } = liveExecutorFromEnv();
  let running = false;
  let pipelineRunning = false;
  let pipelineStartedAt = 0;
  let aiManageRunning = false;
  const pipelineSignals = new Map<string, WebGridPipelineSignalLike>();
  const aiManages = new Map<string, WebGridAiDecision>();
  // AI CLOSE 1차 보류 시각 — 같은 종목이 다음 주기에도 CLOSE면 청산한다(2회 확인).
  const pendingAiClose = new Map<string, number>();
  const lastPipelineAtBySymbol = new Map<string, number>();
  const lastManageAtBySymbol = new Map<string, number>();
  let rotation = 0;
  let lastProtectionSyncAt = 0;
  let protectionSyncRunning = false;
  let lastLeverageSyncAt = 0;
  let lastRegimeAt = 0;
  let currentRegime: CryptoMarketRegime | null = readCryptoMarketRegime();
  runtimeState.marketRegime = currentRegime;
  // 방금 청산된 종목을 다음 파이프라인 차례에서 우선 재분석하기 위한 우선순위(종목 → 청산 시각).
  const reentryPriority = new Map<string, number>();
  // 청산 후 30분 재진입 쿨다운(종목 → 청산 시각). 서버가 재시작돼도 최근 거래 기록에서 복원한다.
  const symbolReentryCooldown = new Map<string, number>();
  try {
    const seedNow = Date.now();
    for (const trade of [...readTrades('paper'), ...readTrades('live')]) {
      if (trade.action !== 'close') continue;
      const closedAtMs = Date.parse(trade.at);
      if (!Number.isFinite(closedAtMs) || seedNow - closedAtMs >= WEB_GRID_REENTRY_COOLDOWN_MS) continue;
      const key = trade.symbol.toUpperCase();
      symbolReentryCooldown.set(key, Math.max(symbolReentryCooldown.get(key) ?? 0, closedAtMs));
    }
  } catch { /* 복원 실패해도 매매 루프는 계속 */ }
  let lastAiLearningLogAt = 0;
  // 거래소 실제 가용 USDT 스냅샷(읽기 전용, 60초 캐시). live 진입 자금과 1회 주문 상한 판정에 쓴다.
  let liveExchangeSnapshot: { atMs: number; availableUsdt: number } | null = null;
  let lastPerformanceLogAt = 0;
  // 무료 AI 한도 보호: 파이프라인(13콜)은 최소 60초 간격으로만 시작한다.
  let lastPipelineStartedAt = 0;
  // 실행 평면 규칙 전용(2026-12-23): aiReady 인자는 호환용으로 남기되 AI 호출자는 항상 비활성(noAiCaller)이다.
  const runPipelineForSymbol = (symbol: string, config: WebGridConfig, startedMarket: WebGridMarketSnapshot, runs: AgentPipelineRun[], nowMs: number, _aiReady = false, orderflow: WebGridOrderflow | null = null) => {
    pipelineRunning = true;
    pipelineStartedAt = Date.now();
    void (async () => {
      try {
        const indicators = indicatorsFromCandles(startedMarket.candles);
        let news: AgentContext['news'] = [];
        try {
          const community = await Promise.race([
            getCryptoCommunityUpdates(symbol),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
          ]);
          news = (community?.items ?? []).slice(0, 5).map((item) => ({ title: item.title, source: item.source ?? 'unknown', publishedAt: item.publishedAt ?? '' }));
        } catch { news = []; }
        const htfTrend = await readBitgetWebGridHtfTrend(symbol).catch(() => null);
        const rule = webGridRuleSignal(startedMarket.candles, htfTrend);
        const ctx: AgentContext = {
          symbol,
          price: startedMarket.price,
          atrPct: startedMarket.atrPct,
          change24hPct: startedMarket.change24hPct,
          indicators,
          fundamentals: null,
          news,
          sentiment: { fearGreedIndex: null, label: null },
          pastReview: buildPastReview(runs, symbol, startedMarket.price),
          ruleFallback: rule ? { side: rule.side, reason: rule.reason } : null,
          htfTrend,
          orderflow,
        };
        // AI 제공자가 모두 쿨다운이면 네트워크 호출 없이 즉시 실패시키고 규칙 폴백으로 판정한다(24/7).
        const noAiCaller = async () => ({ ok: false as const, error: 'AI_UNAVAILABLE', timedOut: false, rateLimited: true });
        // 파이프라인 1회 전체에도 하드 타임아웃을 건다 — 제공자 전원 실패·지연 시 pipelineRunning 이 고착되어
        // 이후 분석이 영구 정지하는 것을 막는다.
        let pipelineTimer: NodeJS.Timeout | null = null;
        let pipeline: PipelineResult;
        try {
          pipeline = await Promise.race([
            runAgentPipeline({ ctx, callAi: noAiCaller, nowMs, existingRuns: runs }),
            new Promise<never>((_, reject) => {
              pipelineTimer = setTimeout(() => reject(new Error('PIPELINE_TIMEOUT')), WEB_GRID_PIPELINE_TIMEOUT_MS);
            }),
          ]);
        } finally {
          if (pipelineTimer) clearTimeout(pipelineTimer);
        }
        const run = pipeline.run;
        const doneMs = Date.now();
        console.log('[futures-web-grid] pipeline', JSON.stringify({ symbol, id: run.id, status: run.status, decision: run.final_decision, gridType: pipeline.gridType, confidence: run.confidence, orderSide: pipeline.orderSide, reject: pipeline.rejectReason, aiResponses: pipeline.aiResponses, aiFailures: pipeline.aiFailures }));
        const fellBack = pipeline.fellBackToRule || run.status === 'ai_failed_fallback';
        const usable = Boolean(pipeline.orderSide)
          && (run.status === 'signal' || run.status === 'ai_failed_fallback')
          && pipelineSignalFresh(run, doneMs);
        if (usable && pipeline.orderSide) {
          pipelineSignals.set(symbol, {
            side: pipeline.orderSide,
            gridType: pipeline.gridType ?? (pipeline.orderSide === 'short' ? 'down' : 'up'),
            atMs: doneMs, signalId: run.id,
            source: fellBack ? 'pipeline:rule_fallback' : 'pipeline:ai13',
            decision: run.final_decision, confidence: run.confidence ?? (fellBack ? 70 : null),
            stopLoss: run.stop_loss ?? null,
            takeProfit: run.take_profit ?? null,
            ema20: run.market_context?.indicators?.ema20 ?? null,
            rsiZone: webGridRsiZone(run.market_context?.indicators?.rsi14 ?? null),
            macdHistogram: run.market_context?.indicators?.macdHistogram ?? null,
            // 규칙 폴백도 'signal' 로 정규화해 진입 경로가 동일하게 처리한다.
            pipelineStatus: 'signal',
          });
        } else {
          pipelineSignals.delete(symbol);
        }
      } catch (error) {
        console.error('[futures-web-grid] pipeline failed', symbol, error instanceof Error ? error.message : 'UNKNOWN');
      } finally {
        pipelineRunning = false;
        pipelineStartedAt = 0;
      }
    })();
  };
  const tick = async () => {
    if (running) return;
    running = true;
    const tickStartMs = Date.now();
    const phaseMs: Record<string, number> = {};
    // 어느 단계에서 틱이 멈췄는지 45초 이상 지연 시 주기적으로 남긴다(완료 전에도 원인 특정).
    let tickPhase = 'init';
    const stallTimer = setInterval(() => {
      const elapsed = Date.now() - tickStartMs;
      if (elapsed >= 45_000) {
        console.warn('[futures-web-grid] tick-stuck', JSON.stringify({ phase: tickPhase, elapsedMs: elapsed, ...phaseMs }));
      }
    }, 30_000);
    stallTimer.unref?.();
    try {
      // 환경설정 금액 연동(engine_config)을 매 틱 다시 읽어 재시작 없이 반영한다.
      const baseConfig = webGridConfigWithStoredCapital();
      const nowMs = Date.now();
      // 계약규칙(수량 단위)은 티커 조회와 동시에 병렬로 미리 받아 둔다(순차 조회 누적 방지).
      phaseMs.phase0Ms = Date.now() - tickStartMs;
      tickPhase = 'contractRulesStart';
      const contractRulesPromise = Promise.all(
        symbols.map((symbol) => readBitgetWebGridContractRule(symbol).catch(() => null)),
      );
      tickPhase = 'tickers';
      const { executor: liveExecutor, reason: liveBlockReason } = liveExecutorFromEnv();
      let liveAvailableUsdt: number | null = null;
      let liveMaxOrderNotionalUsdt: number | null = null;
      if (liveExecutor) {
        if (liveExchangeSnapshot == null || nowMs - liveExchangeSnapshot.atMs >= 60_000) {
          const snap = await readBitgetExchangeSnapshot().catch(() => null);
          liveExchangeSnapshot = { atMs: nowMs, availableUsdt: snap && snap.ok ? snap.availableUsdt : 0 };
        }
        liveAvailableUsdt = liveExchangeSnapshot.availableUsdt;
        // 대표 승인 상한: 1회 주문 2만원 이하. KRW→USDT는 engine_config의 fxRate를 쓴다.
        const maxOrderKrwRaw = Number(process.env.FUTURES_LIVE_MAX_ORDER_KRW ?? 20_000);
        const maxOrderKrw = Number.isFinite(maxOrderKrwRaw) && maxOrderKrwRaw > 0 ? maxOrderKrwRaw : 20_000;
        const fxRaw = Number(readEngineConfig().fxRate ?? 1358);
        const fxRate = Number.isFinite(fxRaw) && fxRaw > 0 ? fxRaw : 1358;
        liveMaxOrderNotionalUsdt = maxOrderKrw / fxRate;
      }
      const halted = readEngineState().paused;
      // AI 학습 기록으로 조기청산 기준(확신도·최소보유)을 매 틱 갱신한다.
      const learningRecords = readWebGridLearningRecords();
      const aiPolicy = deriveWebGridAiClosePolicy(learningRecords);
      const entryPolicy = deriveWebGridEntryPolicy(learningRecords);
      if (nowMs - lastAiLearningLogAt >= 10 * 60_000) {
        lastAiLearningLogAt = nowMs;
        console.log('[futures-web-grid] ai-learning', JSON.stringify({ ...summarizeWebGridAiCloses(learningRecords), policy: aiPolicy, entryPolicy }));
        // 학습 기준(확신도·최소보유·폴백 차단·paper 검증 판정)이 바뀌면 append-only 이력으로 남긴다.
        const policyChange = syncWebGridPolicyLedger(learningRecords, { nowMs });
        if (policyChange) console.log('[futures-web-grid] policy-change', JSON.stringify(policyChange));
        // 차트 학습: 같은 원장으로 표시·판정 가중/필터 캘리브레이션을 갱신한다(live 기준, paper shadow).
        const chartPolicyChange = syncWebGridChartPolicyLedger(learningRecords, { nowMs });
        if (chartPolicyChange) console.log('[futures-web-grid] chart-policy-change', JSON.stringify(chartPolicyChange));
        // 신호검색기 학습: 같은 원장으로 후보 랭킹·점수 구간 보정을 갱신한다(live 기준, paper shadow).
        const signalSearchPolicyChange = syncWebGridSignalSearchPolicyLedger(learningRecords, { nowMs });
        if (signalSearchPolicyChange) console.log('[futures-web-grid] signal-search-policy-change', JSON.stringify(signalSearchPolicyChange));
      }
      // 2시간마다 모드별 성과 요약(승률·손익·청산사유별)을 로그로 남긴다 — 자동 개선 판단 근거.
      if (nowMs - lastPerformanceLogAt >= 2 * 60 * 60_000) {
        lastPerformanceLogAt = nowMs;
        console.log('[futures-web-grid] performance', JSON.stringify(summarizeWebGridPerformance(learningRecords)));
      }
      for (const [sym, closedAt] of symbolReentryCooldown) {
        if (nowMs - closedAt >= WEB_GRID_REENTRY_COOLDOWN_MS) symbolReentryCooldown.delete(sym);
      }
      // 안전장치: 파이프라인 플래그가 비정상적으로 오래 잡혀 있으면 강제 해제한다(영구 정지 방지).
      if (pipelineRunning && pipelineStartedAt > 0 && nowMs - pipelineStartedAt > WEB_GRID_PIPELINE_TIMEOUT_MS + 30_000) {
        console.error('[futures-web-grid] pipeline watchdog reset', JSON.stringify({ staleMs: nowMs - pipelineStartedAt }));
        pipelineRunning = false;
        pipelineStartedAt = 0;
      }
      // 작동(재개) 버튼 직후에는 60초 주기·종목별 5분 간격을 기다리지 않고
      // 다음 틱(최대 30초)에서 바로 신선한 AI 분석 1회를 실행한다.
      const immediatePipeline = pipelineImmediateRequested && !halted && !pipelineRunning;
      if (immediatePipeline) pipelineImmediateRequested = false;
      // 전체 티커 1회 조회 — 종목별 현재가·24h 변동률(실패 시 이번 틱 가격 없음 → 청산·진입 보류).
      const tickers = await readBitgetWebGridTickers(symbols);
      phaseMs.tickersMs = Date.now() - tickStartMs;
      tickPhase = 'htfTrends';
      const tickHtfTrends = new Map<string, WebGridHtfTrend | null>();
      // 1H 스윙 신호(1H·4H 캔들 3분 캐시)도 같은 병렬 조회에서 갱신한다.
      const tickSwingSignals = new Map<string, WebGridSwingSignal>();
      // 상위 시간봉 조회가 어떤 이유로도 틱 전체를 붙잡지 않도록 전체 하드 타임아웃을 둔다(초과 시 null 추세로 진행).
      await withHardTimeout(Promise.all(symbols.map(async (symbol) => {
        const [trend, swing] = await Promise.all([
          readBitgetWebGridHtfTrend(symbol).catch(() => null),
          readBitgetWebGridSwingSignal(symbol).catch(() => null),
        ]);
        tickHtfTrends.set(symbol.toUpperCase(), trend);
        if (swing) tickSwingSignals.set(symbol.toUpperCase(), swing);
      })), 20_000, null);
      phaseMs.htfTrendsMs = Date.now() - tickStartMs;
      tickPhase = 'regime';
      if (tickers) {
        const priceMap: Record<string, number> = {};
        for (const [symbol, ticker] of tickers) priceMap[symbol] = ticker.price;
        runtimeState.prices = priceMap;
        const primary = tickers.get(baseConfig.symbol.toUpperCase()) ?? tickers.get(symbols[0]!);
        if (primary) runtimeState.lastPrice = primary.price;
      }
      // 시장 전체 레짐 감시(5분 주기) — BTC 추세·24h 변동·추적 종목 상승 비율.
      if (tickers && nowMs - lastRegimeAt >= 5 * 60_000) {
        lastRegimeAt = nowMs;
        try {
          const btcMarket = await readBitgetWebGridMarket('BTCUSDT').catch(() => null);
          if (btcMarket) {
            const regime = computeCryptoMarketRegime({
              btcCandles: btcMarket.candles,
              btcChange24hPct: tickers.get('BTCUSDT')?.change24hPct ?? btcMarket.change24hPct,
              symbolChanges: symbols.map((symbol) => ({
                symbol, change24hPct: tickers.get(symbol)?.change24hPct ?? null,
              })),
              nowMs,
            });
            writeCryptoMarketRegime(regime);
            currentRegime = regime;
            runtimeState.marketRegime = regime;
            console.log('[futures-web-grid] market-regime', JSON.stringify({
              regime: regime.regime, score: regime.score, btcTrend: regime.btcTrend,
              btcChange24hPct: regime.btcChange24hPct, breadthUpPct: regime.breadthUpPct, reasons: regime.reasons,
            }));
          }
        } catch (error) {
          console.warn('[futures-web-grid] market-regime failed', error instanceof Error ? error.message : 'UNKNOWN');
        }
      }
      phaseMs.regimeWaitMs = Date.now() - tickStartMs;
      tickPhase = 'contractRulesWait';
      const contractRules = new Map<string, WebGridContractRule>();
      const resolvedRules = await contractRulesPromise;
      phaseMs.contractRulesReadyMs = Date.now() - tickStartMs;
      symbols.forEach((symbol, index) => {
        const rule = resolvedRules[index];
        if (rule) contractRules.set(symbol, rule);
      });
      // 모의(paper) 보유는 실거래(live) 보유와 분리한다 — 모의 포지션이 실거래 파이프라인 주기·종목 분석을 막지 않는다.
      const openSymbolsByMode = {
        paper: new Set(readPositions('paper').filter((row) => row.status === 'open').map((row) => row.symbol.toUpperCase())),
        live: new Set(readPositions('live').filter((row) => row.status === 'open').map((row) => row.symbol.toUpperCase())),
      };
      // 분석을 건너뛰는 종목은 실거래·모의가 '둘 다' 이미 보유한 종목뿐이다.
      // (한쪽만 보유하면 그 모드만 진입을 건너뛰고, 다른 모드는 새 신호로 진입할 수 있다.)
      const openSymbols = new Set(
        [...openSymbolsByMode.live].filter((symbol) => openSymbolsByMode.paper.has(symbol)),
      );
      // 1) AI 13인 파이프라인 — 보유 없는 후보 종목을 순환하며 3분 간격으로 1종목씩 실행.
      //    (무료 AI 한도 보호: 간격을 벌리고, 일일 상한의 70%만 쓰고 30%는 4시장 게이트에 남긴다)
      // 실행 평면 규칙 전용(2026-12-23): AI 13인 파이프라인 호출·유료 폴백을 제거한다.
      // 파이프라인은 AI 호출 없이 규칙 신호(webGridRuleSignal)만으로 매 60초 후보를 판정한다.
      const pipelineAiReady = false;
      const pipelineIntervalMs = 60_000;
      // 24/7: 규칙 판정은 쿼터가 없으므로 일일 실행 상한 없이 순환한다.
      if (!halted && !pipelineRunning && tickers && (immediatePipeline || nowMs - lastPipelineStartedAt >= pipelineIntervalMs)) {
        const runs = readPipelineRuns();
        if (true) {
          // 우선순위: 방금 청산된 종목(30분 이내) → 그 다음 순환 순서.
          const ordered: string[] = [];
          for (const [symbol, closedAt] of [...reentryPriority.entries()].sort((a, b) => b[1] - a[1])) {
            if (nowMs - closedAt > 30 * 60_000) { reentryPriority.delete(symbol); continue; }
            ordered.push(symbol);
          }
          for (let step = 0; step < symbols.length; step += 1) {
            const candidate = symbols[(rotation + step) % symbols.length]!;
            if (!ordered.includes(candidate)) ordered.push(candidate);
          }
          for (const symbol of ordered) {
            if (openSymbols.has(symbol)) continue;
            const cooldownAt = symbolReentryCooldown.get(symbol.toUpperCase());
            if (cooldownAt != null && nowMs - cooldownAt < WEB_GRID_REENTRY_COOLDOWN_MS) continue;
            if (!immediatePipeline && nowMs - (lastPipelineAtBySymbol.get(symbol) ?? 0) < 10 * 60_000) continue;
            const idx = symbols.indexOf(symbol);
            if (idx >= 0) rotation = (idx + 1) % symbols.length;
            reentryPriority.delete(symbol);
            lastPipelineStartedAt = nowMs;
            lastPipelineAtBySymbol.set(symbol, nowMs);
            const startedMarket = await readBitgetWebGridMarket(symbol).catch(() => null);
            if (!startedMarket) { lastPipelineAtBySymbol.set(symbol, 0); continue; }
            console.log('[futures-web-grid] pipeline-start', JSON.stringify({ symbol, aiReady: pipelineAiReady }));
            runPipelineForSymbol(symbol, baseConfig, startedMarket, runs, nowMs, false, orderflowFromWebGridTicker(tickers.get(symbol.toUpperCase())));
            break;
          }
        }
      }
      // 2) 보유 포지션 관리 AI 판단 제거(실행 평면 규칙 전용) — 청산은 가격계획·시간청산·보호주문만 사용한다.
      tickPhase = 'pipelineStartOrManage';
      const multiTickStartMs = Date.now();
      tickPhase = 'multiTick';
      // 매 틱 보유 포지션의 보호주문(트레일링 손절선)을 거래소에 동기화한다(가볍게 보유 종목만).
      const runProtectionSync = (onlyOpenPositions: boolean) => {
        if (protectionSyncRunning) return;
        protectionSyncRunning = true;
        void syncFuturesWebGridProtectionOrders({ onlyOpenPositions })
          .then((sync) => { if (sync.placed || sync.canceled || sync.errors.length) console.log('[futures-web-grid] protection sync', JSON.stringify(sync)); })
          .catch(() => null)
          .finally(() => { protectionSyncRunning = false; });
      };
      const result = await runFuturesWebGridMultiTick({
        config: baseConfig,
        symbols,
        tickers: tickers ?? undefined,
        contractRule: async (symbol) => contractRules.get(symbol.toUpperCase()) ?? null,
        pipelineSignals,
        aiManage: aiManages,
        aiPolicy,
        entryPolicy,
        symbolCooldowns: symbolReentryCooldown,
        marketRegime: currentRegime,
        htfTrends: tickHtfTrends,
        swingSignals: tickSwingSignals,
        swingLiveEnabled: process.env.FUTURES_WEB_GRID_SWING_LIVE === 'true',
        liveExecutor,
        liveBlockReason,
        livePositionCheck: createLivePositionCheckFromEnv(),
        liveAvailableUsdt,
        liveMaxOrderNotionalUsdt,
        nowMs,
      });
      phaseMs.multiTickMs = Date.now() - multiTickStartMs;
      tickPhase = 'postTick';
      runtimeState.lastTick = result;
      // 보유 포지션 보호주문을 매 틱 갱신한다(트레일링 활성 시 거래소 손절주문도 추적선으로 올림).
      if (liveExecutor) runProtectionSync(true);
      // 청산된 종목은 옛 신호·옛 AI 판단을 버리고 30분 재진입 쿨다운에 넣는다.
      // - 자동 청산(익절/손절/시간/AI): 같은 종목을 우선 재분석한다(쿨다운 중에는 분석·진입 모두 건너뛴다).
      // - 거래소에서 사용자가 수동 종료(exchange_closed): 빈 슬롯을 감시해 다른 후보 종목을 즉시 분석한다
      //   (같은 종목을 억지로 다시 쫓지 않고, AI 13인 신호가 '좋은 종목'일 때만 진입하는 기존 게이트는 그대로 둔다).
      for (const event of result.events) {
        if (event.action === 'open') {
          aiManages.delete(event.symbol.toUpperCase());
          pendingAiClose.delete(event.symbol.toUpperCase());
          continue;
        }
        if (event.action !== 'close') continue;
        const closedSymbol = event.symbol.toUpperCase();
        // 옛 CLOSE 판단이 재진입 포지션에 재사용되지 않도록 즉시 비운다(재진입 후 즉시 AI 청산 방지).
        aiManages.delete(closedSymbol);
        pendingAiClose.delete(closedSymbol);
        symbolReentryCooldown.set(closedSymbol, nowMs);
        if (event.mode === 'live') {
          const externallyClosed = String(event.reason ?? '').includes('exchange_closed');
          if (externallyClosed) {
            reentryPriority.delete(closedSymbol);
            pipelineImmediateRequested = true;
          } else {
            reentryPriority.set(closedSymbol, nowMs);
          }
          lastPipelineAtBySymbol.delete(closedSymbol);
          pipelineSignals.delete(closedSymbol);
        }
      }
      if (result.actions.length > 0) {
        console.log('[futures-web-grid]', JSON.stringify({ at: result.at, actions: result.actions, leverage: result.leverage }));
      }
      // 레버리지 동기화(5분마다, 시작 직후 포함): 거래소 포지션 배율이 환경설정 배율과 다르면 맞춘다.
      if (liveExecutor && nowMs - lastLeverageSyncAt >= 5 * 60_000) {
        lastLeverageSyncAt = nowMs;
        const desiredLeverage = baseConfig.leverageMin;
        const syncLeverage = createLiveLeverageSyncFromEnv();
        if (syncLeverage) {
          void syncLeverage(desiredLeverage)
            .then((out) => {
              if (out.updated.length || out.errors.length) {
                console.log('[futures-web-grid] leverage-sync', JSON.stringify({ desired: desiredLeverage, ...out }));
              }
              if (out.updated.length > 0) {
                // 로컬 포지션 기록의 배율도 설정값과 같게 맞춘다(손익률 계산 일관성).
                const liveRows = readPositions('live');
                let changed = false;
                for (const row of liveRows) {
                  if (row.status === 'open' && row.leverage !== desiredLeverage) { row.leverage = desiredLeverage; changed = true; }
                }
                if (changed) writePositions('live', liveRows);
              }
            })
            .catch(() => null);
        }
      }
      // 거래소 TP/SL 보호 예약주문 전체 점검(5분마다, 서버 재시작 직후 포함 — 미보유 종목 잔여 주문 정리 포함).
      if (liveExecutor && nowMs - lastProtectionSyncAt >= 5 * 60_000) {
        lastProtectionSyncAt = nowMs;
        runProtectionSync(false);
      }
      // 모의·실거래 진입/청산 결과를 자동매매 텔레그램 방으로 보낸다(실패해도 매매 루프는 계속).
      // 실패한 알림은 큐 파일에 남아 다음 틱에 원래 시각 그대로 재전송된다(틱마다 큐도 비운다).
      {
        const telegramStartMs = Date.now();
        try {
          const notified = await notifyWebGridTradesWithBacklog(result.events, { atIso: result.at });
          if (notified.sent > 0) {
            console.log('[futures-web-grid] telegram sent', JSON.stringify({ sent: notified.sent, failed: notified.failed, pending: notified.pending, flushedFromBacklog: notified.flushedFromBacklog }));
          }
          if (notified.failed > 0) {
            console.warn('[futures-web-grid] telegram notify failed', notified.error, JSON.stringify({ failed: notified.failed, pending: notified.pending }));
          }
        } catch (error) {
          console.warn('[futures-web-grid] telegram notify error', error instanceof Error ? error.message : 'UNKNOWN');
        }
        phaseMs.telegramMs = Date.now() - telegramStartMs;
      }
      tickPhase = 'done';
      const totalMs = Date.now() - tickStartMs;
      phaseMs.totalMs = totalMs;
      // 30초 주기를 넘겨 느려진 틱은 구간별 소요시간을 남겨 원인을 특정한다(정상 틱은 기록하지 않음).
      if (totalMs >= 45_000) {
        console.warn('[futures-web-grid] tick-slow', JSON.stringify({ ...phaseMs, contractRules: contractRules.size, actions: result.actions.length }));
      }
    } catch (error) {
      console.error('[futures-web-grid] tick failed', error instanceof Error ? error.message : 'UNKNOWN');
      if (Date.now() - tickStartMs >= 45_000) {
        console.warn('[futures-web-grid] tick-slow', JSON.stringify({ ...phaseMs, phase: tickPhase, totalMs: Date.now() - tickStartMs, failed: true }));
      }
    } finally {
      clearInterval(stallTimer);
      running = false;
    }
  };
  void tick();
  workerTimer = setInterval(() => { void tick(); }, 30_000);
  console.log('[futures-web-grid] worker started', JSON.stringify({ symbol: startupConfig.symbol, symbols, maxPositions: startupConfig.maxPositions, maxSlots: startupConfig.maxSlots, capitalUsdt: startupConfig.capitalUsdt, live: executor ? 'configured' : reason }));
  return { stop: () => { if (workerTimer) clearInterval(workerTimer); workerTimer = null; } };
}

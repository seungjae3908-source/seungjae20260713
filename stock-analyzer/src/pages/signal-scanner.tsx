import { useEffect, useMemo, useRef, useState } from 'react';
import { displayCount } from '@/lib/display-count';
import { SIGNAL_VERDICT_CLASS, SIGNAL_VERDICT_LABEL, signalVerdict } from '@/lib/signal-verdict';
import { useLocation } from 'wouter';
import { PixelTabs } from '@/components/pixel/ui';
import { useAssetMode } from '@/lib/asset-mode';
import { useAuth } from '@/lib/auth';
import { ScannerApprovalComposer } from '@/components/scanner-approval-composer';
import {
  selectionQuery,
  useAnalysisSelection,
  type AnalysisSelection,
  type AnalysisMarket,
} from '@/lib/analysis-selection';
import {
  fetchSignalScanner,
  fetchScannerAiEvidenceReview,
  type ScannerAiEvidenceReview,
  deriveScannerDisplayOutcome,
  signalScannerDetailPath,
  SignalScannerRequestError,
  type ScannerAlertCandidate,
  type ScannerResponse,
  type ScannerSignalCard,
  type ScannerOutcomeCode,
  type SignalScannerRequest,
} from '@/lib/signal-scanner';
import {
  getScannerUiProfile,
  SCANNER_STRATEGY_OPTIONS,
  toAiChartStrategyMode,
  type UnifiedScannerStrategyMode,
} from '@/lib/signal-scanner-profile';
import type { FrontendScannerMarket } from '@/lib/signal-scanner-url';

export type ScannerView = 'KR' | 'US' | 'SPOT' | 'FUTURES';
type RequestStatus = 'loading' | 'success' | 'empty' | 'partial' | 'cancelled' | 'error';
type MobileDetailTab = 'summary' | 'chart' | 'evidence' | 'performance' | 'risk';
type FuturesDirectionFilter = 'ALL' | 'LONG' | 'SHORT';

const VIEWS: Array<{ value: ScannerView; market: FrontendScannerMarket; label: string; description: string }> = [
  { value: 'KR', market: 'KR_STOCK', label: '국내주식', description: 'KRX 주식·ETF·ETN' },
  { value: 'US', market: 'US_STOCK', label: '미국주식', description: '미국 주식·ETF' },
  { value: 'SPOT', market: 'CRYPTO_SPOT', label: '코인현물', description: '현물 Scanner에는 숏·레버리지를 적용하지 않습니다' },
  { value: 'FUTURES', market: 'CRYPTO_FUTURES', label: '코인선물', description: 'Bitget USDT 선물' },
];

const MOBILE_DETAIL_TABS: ReadonlyArray<{ value: MobileDetailTab; label: string }> = [
  { value: 'summary', label: '요약' },
  { value: 'chart', label: '차트' },
  { value: 'evidence', label: '근거' },
  { value: 'performance', label: '성과' },
  { value: 'risk', label: '위험' },
];

const FUTURES_DIRECTION_FILTERS: ReadonlyArray<{ value: FuturesDirectionFilter; label: string }> = [
  { value: 'ALL', label: '전체' },
  { value: 'LONG', label: '롱' },
  { value: 'SHORT', label: '숏' },
];

function viewMarket(view: ScannerView): FrontendScannerMarket {
  return VIEWS.find((item) => item.value === view)?.market ?? 'KR_STOCK';
}

// 409(동일 조건 분석 진행 중)·429(동시성/분당 한도)·502(공급자 불안정)는 사용자 실패가 아니라
// 잠시 기다리면 풀리는 상태다. 캐시가 없는 첫 조회에서도 '검색 실패'로 보이지 않게 자동 재시도한다.
function scannerRetryable(error: SignalScannerRequestError): boolean {
  return error.status === 409 || error.status === 429 || error.status === 502;
}

function scannerRetryLimit(error: SignalScannerRequestError): number {
  if (error.status === 409) return 8;
  return 2;
}

function scannerRetryDelayMs(error: SignalScannerRequestError, attempt: number): number {
  if (error.status === 409) return 1200 + attempt * 400;
  const hint = error.retryAfterSeconds ?? (error.status === 429 ? 3 : 2);
  return Math.min(25_000, Math.max(1, hint) * 1_000);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function requestErrorMessage(error: unknown): string {
  if (error instanceof SignalScannerRequestError) {
    if (error.status === 401) return '로그인이 만료됐습니다. 다시 로그인한 뒤 재시도해 주세요.';
    if (error.status === 403) return '현재 회원 권한으로 이 시장의 AI 검색기를 사용할 수 없습니다.';
    if (error.status === 409) return '동일 조건 분석이 이미 진행 중입니다. 기존 결과를 유지하며 완료를 기다립니다.';
    if (error.status === 429) {
      const retry = error.retryAfterSeconds == null ? '' : ` ${error.retryAfterSeconds}초 후`;
      return `검색 요청 한도를 보호하고 있습니다.${retry} 다음 갱신을 기다립니다.`;
    }
    if (error.status === 502) return '시장데이터 공급자 응답이 불안정합니다. 마지막 정상 결과가 있으면 유지합니다.';
    if (error.code.includes('STRATEGY_TIMEFRAME_MISMATCH')) return '선택한 투자 스타일의 자동 시간봉 구성을 사용할 수 없습니다.';
    return `검색 요청 실패: ${error.code}`;
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || /timed out/i.test(error.message))) {
    return '분석 응답이 지연되고 있습니다. 잠시 후 다시 시도하거나 시간봉을 60m·4H로 선택해 주세요.';
  }
  if (error instanceof Error && error.name === 'AbortError') return '이전 검색 요청을 취소했습니다.';
  return error instanceof Error ? error.message : '검색 요청 중 알 수 없는 오류가 발생했습니다.';
}

function formatNumber(value: number | null | undefined, maximumFractionDigits = 2): string {
  if (value == null || !Number.isFinite(value)) return '미확인';
  return value.toLocaleString('ko-KR', { maximumFractionDigits });
}

function formatMetric(value: number | null | undefined, suffix = ''): string {
  if (value == null || !Number.isFinite(value)) return '미확인';
  return `${formatNumber(value)}${suffix}`;
}

function sameNameAndSymbol(card: ScannerSignalCard): boolean {
  return card.name.trim().toUpperCase() === card.symbol.trim().toUpperCase();
}

function displaySignalTitle(card: ScannerSignalCard): string {
  return sameNameAndSymbol(card) ? card.symbol : `${card.name} · ${card.symbol}`;
}

function marketDisplayLabel(card: ScannerSignalCard): string {
  const exchange = card.exchange ?? '거래소 미확인';
  if (card.assetClass === 'coin_futures') return `코인 선물 · ${exchange}`;
  if (card.assetClass === 'coin_spot') return `코인 현물 · ${exchange}`;
  return `${card.market === 'US' ? '미국주식' : '국내주식'} · ${exchange}`;
}

function cardMetaLabel(card: ScannerSignalCard): string {
  const marketLabel = marketDisplayLabel(card);
  return sameNameAndSymbol(card) ? marketLabel : `${card.symbol} · ${marketLabel}`;
}

function actionLabel(card: ScannerSignalCard): string {
  const futures = card.assetClass === 'coin_futures';
  if (futures) {
    if (card.action === 'LONG') return '롱';
    if (card.action === 'SHORT') return '숏';
    if (card.action === 'NONE' || card.action === 'NO_TRADE') return '거래 안 함';
    return '방향 미확인';
  }
  if (card.action === 'BUY') return '매수';
  if (card.action === 'SELL') return '매도 참고';
  if (card.action === 'NONE' || card.action === 'NO_TRADE') return '거래 안 함';
  return '방향 미확인';
}

function actionBadgeClass(card: ScannerSignalCard): string {
  if (card.action === 'SHORT' || card.action === 'SELL') return 'border-destructive/35 bg-destructive/10 text-destructive';
  if (card.action === 'LONG' || card.action === 'BUY') return 'border-positive/35 bg-positive/10 text-positive';
  return 'border-card-border bg-background text-muted-foreground';
}

const COMMITTEE_DECISION_TEXT: Record<NonNullable<ScannerSignalCard['agentCommittee']>['decision'], string> = {
  CONSENSUS_SUPPORT: '합의 지지',
  CONTESTED: '의견 대립',
  DISSENT: '반대 우세',
  BLOCK: '차단',
};

function committeeDecisionClass(decision: NonNullable<ScannerSignalCard['agentCommittee']>['decision']): string {
  if (decision === 'CONSENSUS_SUPPORT') return 'border-positive/40 bg-positive/10 text-positive';
  if (decision === 'BLOCK') return 'border-destructive/40 bg-destructive/10 text-destructive';
  return 'border-warning/40 bg-warning/10 text-warning';
}

function committeeScoreText(score: number): string {
  if (!Number.isFinite(score)) return '—';
  return `${score >= 0 ? '+' : ''}${(score * 100).toFixed(0)}%`;
}

function stanceText(stance: 'SUPPORT' | 'OPPOSE' | 'NEUTRAL'): string {
  return stance === 'SUPPORT' ? '찬성' : stance === 'OPPOSE' ? '반대' : '중립';
}

function stanceClass(stance: 'SUPPORT' | 'OPPOSE' | 'NEUTRAL'): string {
  return stance === 'SUPPORT' ? 'text-positive' : stance === 'OPPOSE' ? 'text-destructive' : 'text-muted-foreground';
}

function alertTitle(alert: ScannerAlertCandidate): string {
  const futures = alert.assetClass === 'coin_futures';
  let label: string;
  if (futures) {
    if (alert.action === 'LONG') label = '롱';
    else if (alert.action === 'SHORT') label = '숏';
    else if (alert.action === 'NONE' || alert.action === 'NO_TRADE') label = '거래 안 함';
    else label = '방향 미확인';
  } else {
    if (alert.action === 'BUY') label = '매수';
    else if (alert.action === 'SELL') label = '매도 참고';
    else if (alert.action === 'NONE' || alert.action === 'NO_TRADE') label = '거래 안 함';
    else label = '방향 미확인';
  }
  return `${label} 승인 대기 · ${alert.symbol}`;
}

function analysisMarket(card: ScannerSignalCard): AnalysisMarket {
  if (card.assetClass === 'coin_spot') return 'UPBIT';
  if (card.assetClass === 'coin_futures') return 'BITGET';
  return card.market === 'US' ? 'US' : 'KR';
}

function strategyLabel(strategy: UnifiedScannerStrategyMode): string {
  return SCANNER_STRATEGY_OPTIONS.find((item) => item.value === strategy)?.label ?? strategy;
}


function canonicalRank(card: ScannerSignalCard): number | null {
  const rank = card.candidateRanking?.rank;
  return rank != null && Number.isFinite(rank) && rank > 0 ? rank : null;
}

function compareScannerCards(left: ScannerSignalCard, right: ScannerSignalCard): number {
  const leftRank = canonicalRank(left);
  const rightRank = canonicalRank(right);
  if (leftRank != null && rightRank != null && leftRank !== rightRank) return leftRank - rightRank;
  if (leftRank != null && rightRank == null) return -1;
  if (leftRank == null && rightRank != null) return 1;
  const leftScore = left.candidateRanking?.score ?? left.score;
  const rightScore = right.candidateRanking?.score ?? right.score;
  if (Number.isFinite(leftScore) && Number.isFinite(rightScore) && leftScore !== rightScore) return rightScore - leftScore;
  return left.symbol.localeCompare(right.symbol);
}

const DATA_STATE_TEXT: Record<string, string> = {
  complete: '정상', partial: '일부 종목 미확인', stale: '갱신 필요', untrusted: '신뢰 불가',
};

const OUTCOME_COPY: Record<ScannerOutcomeCode, { title: string; description: string }> = {
  CANDIDATES_AVAILABLE: { title: '검증 후보 표시', description: '검증 후보를 표시했습니다.' },
  VALID_ZERO_SIGNAL: { title: '현재 조건에 맞는 신호 없음', description: '공급자 데이터와 분석은 정상이며 현재 조건에 맞는 신호만 없습니다.' },
  UNIVERSE_EMPTY: { title: '스캔 대상 없음', description: '선택 시장의 스캔 대상 종목이 비어 있습니다.' },
  PROVIDER_FAILURE: { title: '시장데이터 미확인', description: '시장데이터를 확인하지 못한 종목이 있습니다. 정상적인 신호 0건이 아닙니다.' },
  SYMBOL_MAPPING_FAILURE: { title: '종목 연결 실패', description: '공급자 심볼을 표준 자산 코드로 연결하지 못했습니다.' },
  REQUEST_TIMEOUT: { title: '일부 종목 분석 보류', description: '제한 시간 안에 검증을 마치지 못한 종목이 있어 확인된 후보만 표시합니다.' },
  DATA_QUALITY_REJECT: { title: '데이터 품질 기준 미통과', description: '응답은 받았지만 데이터 품질 기준을 통과하지 못했습니다.' },
  FILTER_TOO_STRICT: { title: '전략 필터로 후보 제외', description: '데이터는 정상이지만 현재 Risk·전략 필터가 모든 후보를 제외했습니다.' },
  FRONTEND_RENDER_FAILURE: { title: '화면 표시 보류', description: 'API 후보가 있으나 화면에서 안전하게 표시할 수 없습니다.' },
};

function formatObservedAt(value: string | null | undefined): string {
  if (!value || !Number.isFinite(Date.parse(value))) return '미확인';
  return new Date(value).toLocaleString('ko-KR');
}

function remainingValidityLabel(value: string | null | undefined): string {
  if (!value || !Number.isFinite(Date.parse(value))) return 'TTL 미확인';
  const remainingMs = Date.parse(value) - Date.now();
  if (remainingMs <= 0) return 'TTL 만료';
  const remainingMinutes = Math.ceil(remainingMs / 60_000);
  if (remainingMinutes < 60) return `TTL ${remainingMinutes}분`;
  const remainingHours = Math.ceil(remainingMinutes / 60);
  if (remainingHours < 24) return `TTL ${remainingHours}시간`;
  return `TTL ${Math.ceil(remainingHours / 24)}일`;
}

function SignalDetailPanel({
  card,
  selection,
  showOrderPreparation,
  onClose,
  onOpenAsset,
  onAiChart,
  onOrderPreparation,
}: {
  card: ScannerSignalCard;
  selection: AnalysisSelection;
  showOrderPreparation: boolean;
  onClose?: () => void;
  onOpenAsset: () => void;
  onAiChart: () => void;
  onOrderPreparation: () => void;
}) {
  const auth = useAuth();
  const reviewIdentity = JSON.stringify([auth.user?.id, card.signalId, card.aiReviewEvidenceKey]);
  const verdict = signalVerdict(card);
  const [aiReview, setAiReview] = useState<{ identity: string; value: ScannerAiEvidenceReview } | null>(null);
  const [aiReviewState, setAiReviewState] = useState<{ identity: string; state: 'loading' | 'error' } | null>(null);
  const reviewController = useRef<AbortController | null>(null);
  useEffect(() => {
    reviewController.current?.abort();
    setAiReview(null); setAiReviewState(null);
    return () => { reviewController.current?.abort(); };
  }, [reviewIdentity]);
  const runAiReview = async () => {
    if (!card.aiReviewEvidenceKey || !auth.user?.id || card.dataState !== 'complete') return;
    reviewController.current?.abort();
    const controller = new AbortController(); reviewController.current = controller;
    setAiReview(null); setAiReviewState({ identity: reviewIdentity, state: 'loading' });
    try {
      const value = await fetchScannerAiEvidenceReview(card.signalId, card.aiReviewEvidenceKey, controller.signal);
      if (!controller.signal.aborted && reviewController.current === controller) {
        setAiReview({ identity: reviewIdentity, value }); setAiReviewState(null);
      }
    } catch {
      if (!controller.signal.aborted && reviewController.current === controller) setAiReviewState({ identity: reviewIdentity, state: 'error' });
    }
  };
  const visibleReview = aiReview?.identity === reviewIdentity ? aiReview.value : null;
  const reviewState = aiReviewState?.identity === reviewIdentity ? aiReviewState.state : null;
  const matchedEvidence = card.evidence.filter((item) => item.status === 'matched');
  const why = [...new Set([...card.matched, ...matchedEvidence.flatMap((item) => item.reasons)])].filter(Boolean).slice(0, 8);
  const missing = [...new Set([...card.unverified, ...(card.aiValidation?.missingData ?? [])])];
  const risks = [...new Set([...card.warnings, ...(card.aiValidation?.risks ?? [])])];
  const mobile = Boolean(onClose);
  const [mobileTab, setMobileTab] = useState<MobileDetailTab>(() => showOrderPreparation ? 'risk' : 'summary');
  const quality = card.backtestQuality;
  const signalQuality = card.dataQuality;
  const quant = card.quantScore;
  const ranking = card.candidateRanking;
  const qualityIssues = signalQuality?.issues ?? [];
  const strongSignalLabel = signalQuality?.strongSignalAllowed === true
    ? 'YES'
    : signalQuality?.strongSignalAllowed === false ? 'NO' : '미확인';
  const hardFilterLabel = ranking?.hardFilterPassed === true
    ? 'PASS'
    : ranking?.hardFilterPassed === false ? 'REJECT' : '미확인';

  useEffect(() => {
    setMobileTab('summary');
  }, [card.signalId]);

  useEffect(() => {
    if (showOrderPreparation) setMobileTab('risk');
  }, [showOrderPreparation]);

  const planHorizon = card.signalQuality;
  const horizonModeText = planHorizon?.strategyMode === 'scalping' ? '단타'
    : planHorizon?.strategyMode === 'swing' ? '스윙'
      : planHorizon?.strategyMode === 'position' ? '포지션'
        : card.strategyMode ? strategyLabel(card.strategyMode) : '미확인';
  const horizonStats = planHorizon?.horizonStats ?? null;
  const qualityPanel = (
    <section data-testid="scanner-signal-quality-panel" aria-label="신호 품질" className="rounded-2xl border border-primary/25 bg-primary/5 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-black">신호 품질 · 서버 근거</h3>
          <p className="mt-1 text-[10px] leading-4 text-muted-foreground">서버가 계산한 값만 표시하며 누락값은 미확인으로 유지합니다.</p>
        </div>
        <span data-testid="scanner-quality-signal-state" className="rounded-full border border-primary/25 px-2 py-1 text-[10px] font-black">{card.signalState || '미확인'}</span>
      </div>

      {planHorizon?.horizonLabel && (
        <div className="mt-3 rounded-xl border border-card-border bg-background p-2" data-testid="scanner-strategy-horizon">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[10px] font-black">보유 기간 · 확률</p>
            <span data-testid="scanner-horizon-mode" className="rounded-full border border-primary/25 px-2 py-0.5 text-[10px] font-black">{horizonModeText}</span>
          </div>
          <p data-testid="scanner-horizon-label" className="mt-1 text-xs font-black">{planHorizon.horizonLabel} 보유</p>
          {horizonStats && horizonStats.winRatePct != null ? (
            <div className="mt-2 grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
              <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">승률</p><p data-testid="scanner-horizon-winrate" className="text-xs font-black">{horizonStats.winRatePct.toFixed(0)}%</p></div>
              <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">1차 목표 도달</p><p data-testid="scanner-horizon-target-hit" className="text-xs font-black">{horizonStats.target1HitPct == null ? '미확인' : `${horizonStats.target1HitPct.toFixed(0)}%`}</p></div>
              <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">손절</p><p className="text-xs font-black">{horizonStats.stopPct == null ? '미확인' : `${horizonStats.stopPct.toFixed(0)}%`}</p></div>
              <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">시간종료</p><p className="text-xs font-black">{horizonStats.timeoutPct == null ? '미확인' : `${horizonStats.timeoutPct.toFixed(0)}%`}</p></div>
            </div>
          ) : (
            <p className="mt-1 text-[10px] text-muted-foreground">확률 미확인 — 검증 표본이 없습니다.</p>
          )}
          <p className="mt-1 text-[10px] leading-4 text-muted-foreground">
            {horizonStats ? `표본 ${horizonStats.sampleN}건 · ${horizonStats.verified ? '검증 규칙' : '관찰(미검증)'} · ${horizonStats.source}` : (planHorizon.horizonNote ?? '')}
          </p>
          {horizonStats?.exitRule && <p data-testid="scanner-horizon-exit-rule" className="mt-1 text-[10px] leading-4 text-muted-foreground">청산 규칙: {horizonStats.exitRule}</p>}
          {horizonStats && planHorizon.horizonNote && <p className="mt-1 text-[10px] leading-4 text-muted-foreground">{planHorizon.horizonNote}</p>}
        </div>
      )}

      <div className="mt-3 grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">데이터 품질</p><p data-testid="scanner-quality-data-state" className="text-xs font-black">{signalQuality?.state ?? '미확인'}</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">품질 점수</p><p data-testid="scanner-quality-data-score" className="text-xs font-black">{formatMetric(signalQuality?.score)}</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">강신호 허용</p><p data-testid="scanner-quality-strong-allowed" className="text-xs font-black">{strongSignalLabel}</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">Hard Filter</p><p data-testid="scanner-quality-hard-filter" className="text-xs font-black">{hardFilterLabel}</p></div>
      </div>

      <div className="mt-3">
        <p className="text-[10px] font-black text-muted-foreground">Quant Score</p>
        <div className="mt-1 grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">기술</p><p className="text-xs font-black">{formatMetric(quant?.technical)}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">추세</p><p className="text-xs font-black">{formatMetric(quant?.trend)}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">모멘텀</p><p className="text-xs font-black">{formatMetric(quant?.momentum)}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">거래량</p><p className="text-xs font-black">{formatMetric(quant?.volume)}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">유동성</p><p className="text-xs font-black">{formatMetric(quant?.liquidity)}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">변동성</p><p className="text-xs font-black">{formatMetric(quant?.volatility)}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">시장국면</p><p className="text-xs font-black">{formatMetric(quant?.marketRegime)}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">Risk</p><p className="text-xs font-black">{formatMetric(quant?.risk)}</p></div>
        </div>
      </div>

      <div className="mt-3">
        <p className="text-[10px] font-black text-muted-foreground">후보 랭킹</p>
        <div className="mt-1 grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">순위</p><p data-testid="scanner-quality-rank" className="text-xs font-black">{ranking?.rank == null ? '미확인' : `${ranking.rank}위`}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">상대점수</p><p className="text-xs font-black">{formatMetric(ranking?.relativeScore)}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">Watch 완성도</p><p className="text-xs font-black">{formatMetric(ranking?.watchCompletionPercent, '%')}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">랭킹점수</p><p className="text-xs font-black">{formatMetric(ranking?.score)}</p></div>
        </div>
        <p className="mt-2 text-center text-[10px] leading-4 text-muted-foreground">순위는 신호점수 단독 정렬이 아닌 서버 랭킹 기준입니다.</p>
        <div className="mt-2 grid grid-cols-2 gap-2 text-center sm:grid-cols-5">
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">거래대금 %ile</p><p className="text-xs font-black">{formatMetric(ranking?.relative.tradingValuePercentile, '%')}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">모멘텀 %ile</p><p className="text-xs font-black">{formatMetric(ranking?.relative.momentumPercentile, '%')}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">추세 %ile</p><p className="text-xs font-black">{formatMetric(ranking?.relative.trendPercentile, '%')}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">거래량 %ile</p><p className="text-xs font-black">{formatMetric(ranking?.relative.volumePercentile, '%')}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">변동성 %ile</p><p className="text-xs font-black">{formatMetric(ranking?.relative.volatilityPercentile, '%')}</p></div>
        </div>
      </div>

      <div className="mt-3 grid gap-2 sm:grid-cols-3">
        <div className="rounded-xl border border-card-border bg-background p-2">
          <p className="text-[10px] font-black">Watch 이유</p>
          {ranking == null
            ? <p className="mt-1 text-[10px] text-muted-foreground">미확인</p>
            : ranking.watchReasons.length
              ? <ul className="mt-1 space-y-1 text-[10px] leading-4">{ranking.watchReasons.map((reason) => <li key={reason}>• {reason}</li>)}</ul>
              : <p className="mt-1 text-[10px] text-muted-foreground">없음</p>}
        </div>
        <div className="rounded-xl border border-card-border bg-background p-2">
          <p className="text-[10px] font-black">Hard Filter 근거</p>
          {ranking == null
            ? <p className="mt-1 text-[10px] text-muted-foreground">미확인</p>
            : ranking.hardFilterReasons.length
              ? <ul className="mt-1 space-y-1 text-[10px] leading-4">{ranking.hardFilterReasons.map((reason) => <li key={reason}>• {reason}</li>)}</ul>
              : <p className="mt-1 text-[10px] text-muted-foreground">없음</p>}
        </div>
        <div className="rounded-xl border border-card-border bg-background p-2">
          <p className="text-[10px] font-black">데이터 품질 이슈</p>
          {signalQuality == null
            ? <p className="mt-1 text-[10px] text-muted-foreground">미확인</p>
            : qualityIssues.length
              ? <ul className="mt-1 space-y-1 text-[10px] leading-4">{qualityIssues.map((issue) => <li key={`${issue.code}:${issue.message}`} className={issue.severity === 'blocking' ? 'text-destructive' : 'text-warning'}>• {issue.severity === 'blocking' ? '차단' : '경고'} · {issue.code} · {issue.message}</li>)}</ul>
              : <p className="mt-1 text-[10px] text-muted-foreground">차단·경고 이슈 없음</p>}
        </div>
      </div>
      <section aria-label="AI 공개 근거 검토" data-testid="scanner-ai-evidence-review" className="mt-3 rounded-xl border border-card-border bg-background p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-xs font-black">AI 공개 근거 검토</h4>
          <button type="button" onClick={runAiReview} disabled={!card.aiReviewEvidenceKey || !auth.user?.id || card.dataState !== 'complete' || reviewState === 'loading'}
            className="min-h-[44px] rounded-lg border border-primary/30 px-3 py-2 text-xs font-black disabled:opacity-50">{reviewState === 'loading' ? '검토 중…' : 'AI 근거 검토'}</button>
        </div>
        <p className="mt-2 text-[10px] text-muted-foreground">클릭할 때만 AI를 요청합니다. 설정된 AI 공급자에 공개 근거가 전달되며 호출 비용이 발생할 수 있습니다. 수익 확률·주문 승인 아님. 점수·순위는 변경하지 않습니다.</p>
        {!card.aiReviewEvidenceKey && <p className="mt-2 text-xs">서버 근거가 없거나 이전 결과입니다. 다시 검색 후 검토하세요.</p>}
        {reviewState === 'error' && <p role="alert" className="mt-2 text-xs text-warning">AI 검토를 받지 못했습니다. 신호 만료·요청 한도·공급자 상태를 확인하고 다시 검색하세요.</p>}
        {visibleReview && <div className="mt-2 space-y-2 text-xs" aria-live="polite">
          <p>{visibleReview.status === 'REVIEWED' ? visibleReview.analysis?.summaryShort : visibleReview.status === 'BLOCKED_DATA' ? '검증된 현재 데이터가 부족하여 AI 검토를 차단했습니다.' : 'AI 검토를 받지 못했습니다. 검증 결과를 만들어 표시하지 않습니다.'}</p>
          {visibleReview.analysis && <>
            <p className="font-bold">AI 추론 · 사실이 아님</p>
            <ul className="space-y-1">{visibleReview.analysis.inferences.map((s, i) => <li key={i}>{s}</li>)}</ul>
            <p className="font-bold">불확실성·위험</p>
            <ul className="space-y-1">{[...visibleReview.analysis.uncertainty, ...visibleReview.analysis.riskFlags].map((s, i) => <li key={i}>{s}</li>)}</ul>
            <p className="font-bold">참조한 서버 공개 근거</p>
            <ul className="space-y-1 text-muted-foreground">{visibleReview.analysis.factEvidenceRefs.map(i => <li key={i}>{visibleReview.facts[i]}</li>)}</ul>
          </>}
        </div>}
      </section>
    </section>
  );

  const committee = card.agentCommittee;
  const committeePanel = committee ? (
    <section data-testid="scanner-committee-panel" aria-label="13인 연구위원회" className="rounded-2xl border border-card-border bg-background p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-black">참고 · 13인 연구위원회</h3>
          <p className="mt-1 text-[10px] leading-4 text-muted-foreground">계산식 판정에는 반영하지 않는 참고 의견입니다. 13개 에이전트가 근거로 의견을 내고 서로 반박한 결과이며 주문 지시가 아닙니다.</p>
        </div>
        <span data-testid="scanner-committee-decision" className={`rounded-full border px-2 py-1 text-[10px] font-black ${committeeDecisionClass(committee.decision)}`}>
          {COMMITTEE_DECISION_TEXT[committee.decision]} · 합의 {committeeScoreText(committee.consensusScore)}
        </span>
      </div>
      <p data-testid="scanner-committee-chair" className="mt-2 break-keep rounded-xl border border-primary/20 bg-primary/5 px-3 py-2 text-[11px] leading-5">{committee.chairNote}</p>
      <div className="mt-2 grid grid-cols-4 gap-1 text-center">
        <div className="rounded-lg bg-card p-1.5"><p className="text-[9px] text-muted-foreground">찬성</p><p className="text-xs font-black text-positive">{committee.support}</p></div>
        <div className="rounded-lg bg-card p-1.5"><p className="text-[9px] text-muted-foreground">반대</p><p className="text-xs font-black text-destructive">{committee.oppose}</p></div>
        <div className="rounded-lg bg-card p-1.5"><p className="text-[9px] text-muted-foreground">중립</p><p className="text-xs font-black">{committee.neutral}</p></div>
        <div className="rounded-lg bg-card p-1.5"><p className="text-[9px] text-muted-foreground">합의</p><p className="text-xs font-black">{committeeScoreText(committee.consensusScore)}</p></div>
      </div>
      <div className="mt-2">
        <p className="text-[10px] font-black text-muted-foreground">에이전트 의견 {committee.opinions.length}건</p>
        <ul className="mt-1 space-y-1">
          {committee.opinions.map((item) => (
            <li key={item.agentId} data-testid={`scanner-committee-opinion-${item.agentId}`} className="rounded-lg border border-card-border bg-card px-2 py-1.5 text-[10px] leading-4">
              <span className={`font-black ${stanceClass(item.stance)}`}>{stanceText(item.stance)}</span>
              <span className="font-bold"> · {item.name}</span>
              <span className="text-muted-foreground"> (신뢰 {Math.round(item.confidence * 100)}%)</span>
              <p className="mt-0.5 break-keep text-muted-foreground">{item.claim}</p>
            </li>
          ))}
        </ul>
      </div>
      {committee.rebuttals.length > 0 && (
        <div className="mt-2">
          <p className="text-[10px] font-black text-muted-foreground">상호 반박 {committee.rebuttals.length}건</p>
          <ul className="mt-1 space-y-1">
            {committee.rebuttals.map((item, index) => (
              <li key={`${item.from}-${item.to}-${index}`} className="rounded-lg bg-card px-2 py-1.5 text-[10px] leading-4">
                <span className={item.accepted ? 'font-black text-warning' : 'font-black text-muted-foreground'}>{item.accepted ? '반박 수용' : '반박 기각'}</span>
                <span className="font-bold"> · {item.fromName} → {item.toName}</span>
                <p className="mt-0.5 break-keep text-muted-foreground">{item.text}</p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  ) : null;

  const summaryContent = (
    <div data-testid="scanner-mobile-summary" className="space-y-3">
      <section aria-label="이 신호인 이유" className="rounded-2xl border border-primary/25 bg-primary/5 p-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-black">왜 이 신호인가 · 핵심 판단</h3>
          <span className={`rounded-full border px-2 py-1 text-[10px] font-black ${actionBadgeClass(card)}`}>{actionLabel(card)}</span>
        </div>
        {why.length > 0
          ? <ul className="mt-2 space-y-1 text-xs leading-5">{why.slice(0, 3).map((reason, index) => <li key={`${reason}:${index}`}>• {reason}</li>)}</ul>
          : <p className="mt-2 text-xs text-muted-foreground">검증된 이유 설명이 없습니다. 근거가 없는 설명은 만들지 않습니다.</p>}
        <p className="mt-2 break-words text-[10px] leading-4 text-muted-foreground">근거 소스 {matchedEvidence.length ? [...new Set(matchedEvidence.map((item) => item.source).filter(Boolean))].join(' · ') : '미확인'}</p>
      </section>

      {qualityPanel}
      {committeePanel}

      <section className="rounded-2xl border border-card-border p-3" data-testid="scanner-price-plan">
        <div className="flex items-center justify-between gap-2"><h3 className="text-xs font-black">진입 · 손절 · 목표</h3><span className="rounded-full border border-card-border px-2 py-1 text-[9px] font-black">서버 계획</span></div>
        <div className="mt-2 grid grid-cols-2 gap-2 text-center">
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">진입</p><p className="text-xs font-black">{card.pricePlan.entryZone ? `${formatNumber(card.pricePlan.entryZone.from)}~${formatNumber(card.pricePlan.entryZone.to)}` : '미확인'}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">손절</p><p className="text-xs font-black">{formatNumber(card.pricePlan.stopLoss)}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">목표1</p><p className="text-xs font-black">{formatNumber(card.pricePlan.targets[0])}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">R:R</p><p className="text-xs font-black">{card.pricePlan.riskReward == null ? '미확인' : card.pricePlan.riskReward.toFixed(2)}</p></div>
        </div>
      </section>

      <div className="grid grid-cols-2 gap-2">
        <button type="button" aria-label="AI 차트 분석기에서 보기" onClick={onAiChart} className="min-h-11 rounded-xl bg-primary px-3 text-xs font-black text-primary-foreground">AI 차트</button>
        <button type="button" aria-label="주문 준비 열기" onClick={onOrderPreparation} className="min-h-11 rounded-xl border border-primary/40 px-3 text-xs font-black">주문 준비</button>
      </div>
    </div>
  );

  const evidenceContent = (
    <div data-testid={mobile ? 'scanner-mobile-evidence' : 'scanner-desktop-evidence'} className={`${mobile ? '' : 'mt-3 '}space-y-3`}>
      <section aria-label="이 신호인 이유" className="rounded-2xl border border-primary/25 bg-primary/5 p-3">
        <h3 className="text-xs font-black">왜 이 신호인가</h3>
        {why.length > 0
          ? <ul className="mt-2 space-y-1 text-xs leading-5">{why.map((reason, index) => <li key={`${reason}:${index}`}>• {reason}</li>)}</ul>
          : <p className="mt-2 text-xs text-muted-foreground">검증된 이유 설명이 없습니다. 근거가 없는 설명은 만들지 않습니다.</p>}
      </section>
      <div className="grid gap-2 sm:grid-cols-3">
        <section className="rounded-2xl border border-card-border p-3"><h3 className="text-xs font-black">일치 근거</h3><div className="mt-2 flex flex-wrap gap-1">{card.matched.length ? card.matched.map((item) => <span key={item} className="max-w-full break-words rounded-lg bg-positive/10 px-2 py-1 text-[10px] text-positive">{item}</span>) : <span className="text-[10px] text-muted-foreground">없음</span>}</div></section>
        <section className="rounded-2xl border border-card-border p-3"><h3 className="text-xs font-black">불일치 조건</h3><div className="mt-2 flex flex-wrap gap-1">{card.notMatched.length ? card.notMatched.map((item) => <span key={item} className="max-w-full break-words rounded-lg bg-destructive/10 px-2 py-1 text-[10px] text-destructive">{item}</span>) : <span className="text-[10px] text-muted-foreground">없음</span>}</div></section>
        <section className="rounded-2xl border border-card-border p-3"><h3 className="text-xs font-black">누락·미검증</h3><div className="mt-2 flex flex-wrap gap-1">{missing.length ? missing.map((item) => <span key={item} className="max-w-full break-words rounded-lg bg-warning/10 px-2 py-1 text-[10px] text-warning">{item}</span>) : <span className="text-[10px] text-muted-foreground">없음</span>}</div></section>
      </div>
    </div>
  );

  const performanceContent = (
    <section data-testid="scanner-mobile-performance" className="rounded-2xl border border-card-border p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-black">검증 성과</h3>
        <span className="rounded-full border border-card-border px-2 py-1 text-[9px] font-black">{quality?.status ?? 'missing'}</span>
      </div>
      <p className="mt-2 text-[10px] leading-4 text-muted-foreground">검증 이력이 없거나 표본이 부족하면 0%로 만들지 않고 미확인으로 표시합니다.</p>
      <div className="mt-3 grid grid-cols-2 gap-2 text-center">
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">OOS 승률</p><p className="text-xs font-black">{formatMetric(quality?.oosWinRate, '%')}</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">WF 승률</p><p className="text-xs font-black">{formatMetric(quality?.walkForwardWinRate, '%')}</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">Expectancy</p><p className="text-xs font-black">{formatMetric(quality?.expectancyPercent, '%')}</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">Profit Factor</p><p className="text-xs font-black">{formatMetric(quality?.profitFactor)}</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">MDD</p><p className="text-xs font-black">{formatMetric(quality?.maxDrawdownPercent, '%')}</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">표본 거래</p><p className="text-xs font-black">{formatMetric(quality?.tradeCount)}</p></div>
      </div>
      <p className="mt-3 text-[10px] leading-4 text-muted-foreground">비용 반영 {quality?.costsIncluded === true ? '확인' : '미확인'} · 슬리피지 {quality?.slippageIncluded === true ? '확인' : '미확인'} · Regime {quality?.regime ?? '미확인'}</p>
    </section>
  );

  const chartContent = (
    <section data-testid="scanner-mobile-chart" className="rounded-2xl border border-card-border p-3">
      <h3 className="text-xs font-black">AI 차트 · 핵심 가격대</h3>
      <p className="mt-1 text-[10px] text-muted-foreground">{displaySignalTitle(card)} · 현재가 {formatNumber(card.price, card.currency === 'KRW' ? 0 : 6)} {card.currency}</p>
      <div className="mt-2 grid grid-cols-2 gap-2 text-center">
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">진입 구간</p><p className="text-xs font-black">{card.pricePlan.entryZone ? `${formatNumber(card.pricePlan.entryZone.from)}~${formatNumber(card.pricePlan.entryZone.to)}` : '미확인'}</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">손절</p><p className="text-xs font-black">{formatNumber(card.pricePlan.stopLoss)}</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">목표1</p><p className="text-xs font-black">{formatNumber(card.pricePlan.targets[0])}</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">R:R</p><p className="text-xs font-black">{card.pricePlan.riskReward == null ? '미확인' : card.pricePlan.riskReward.toFixed(2)}</p></div>
      </div>
      <button type="button" aria-label="AI 차트 분석기에서 보기" onClick={onAiChart} className="mt-3 min-h-11 w-full rounded-xl bg-primary px-3 text-sm font-black text-primary-foreground">AI 차트 전체화면 열기</button>
    </section>
  );

  const riskContent = (
    <div data-testid="scanner-mobile-risk" className="space-y-3">
      {qualityPanel}
      <section className="rounded-2xl border border-card-border p-3">
        <h3 className="text-xs font-black">위험 · 데이터 상태</h3>
        <div className="mt-2 grid grid-cols-2 gap-2 text-center">
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">위험</p><p className="text-xs font-black">{formatNumber(card.riskScore, 1)} · {card.riskLevel}</p></div>
          <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">Data</p><p className="text-xs font-black">{card.dataState}</p></div>
        </div>
        <p className="mt-2 break-words text-[11px] leading-5 text-muted-foreground">출처 {card.dataSources.length ? card.dataSources.join(' · ') : '미확인'}</p>
        <p className="mt-1 text-[11px] text-muted-foreground">관측 {formatObservedAt(card.observedAt)} · 만료 {formatObservedAt(card.expiresAt)}</p>
        {risks.length ? <ul className="mt-2 space-y-1 text-[11px] leading-5 text-warning">{risks.map((risk) => <li key={risk}>• {risk}</li>)}</ul> : <p className="mt-2 text-[11px] text-muted-foreground">추가 Risk 경고 없음</p>}
      </section>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" aria-label="주문 준비 열기" onClick={onOrderPreparation} className="min-h-11 rounded-xl border border-primary/40 px-3 text-sm font-black">주문 준비</button>
        <button type="button" onClick={onOpenAsset} className="min-h-11 rounded-xl border border-card-border px-3 text-sm font-bold">자산 상세</button>
      </div>
      <p className="text-center text-[10px] font-bold text-muted-foreground">두 액션 모두 클릭만으로 주문을 제출하지 않습니다 · real order 0</p>
      {showOrderPreparation ? (
        <div data-testid="order-preparation" className="border-t border-card-border pt-3">
          <div className="mb-3 rounded-2xl border border-warning/30 bg-warning/10 p-3">
            <h3 className="text-xs font-black">주문 준비 · 실행 아님</h3>
            <p className="mt-1 break-keep text-[11px] leading-5 text-muted-foreground">기존 Risk Engine·승인형 Paper 계획만 재사용합니다. 이 화면은 실주문을 전송하지 않습니다.</p>
          </div>
          <ScannerApprovalComposer selection={selection} />
        </div>
      ) : null}
    </div>
  );

  const mobileContent = mobileTab === 'summary'
    ? summaryContent
    : mobileTab === 'chart'
      ? chartContent
      : mobileTab === 'evidence'
        ? evidenceContent
        : mobileTab === 'performance'
          ? performanceContent
          : riskContent;

  return (
    <section data-testid="signal-detail" aria-label="Signal Detail" className="min-w-0 rounded-3xl border border-card-border bg-card p-4 shadow-xl">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-black text-primary">신호 상세</p>
          <h2 className="mt-1 break-words text-lg font-black">{displaySignalTitle(card)}</h2>
          <p className="mt-1 text-xs font-bold text-muted-foreground">{marketDisplayLabel(card)}</p>
          <div className="mt-2 flex flex-wrap gap-1">
            <span data-testid="scanner-direction-badge" className={`rounded-full border px-2 py-1 text-[10px] font-black ${actionBadgeClass(card)}`}>{actionLabel(card)}</span>
            <span data-testid="scanner-signal-state" className="rounded-full border border-primary/30 px-2 py-1 text-[10px] font-black">상태 {card.signalState || '미확인'}</span>
            <span data-testid="scanner-verdict" title={verdict.reason} className={`rounded-full border px-2 py-1 text-[10px] font-black ${SIGNAL_VERDICT_CLASS[verdict.verdict]}`}>계산 판정 {SIGNAL_VERDICT_LABEL[verdict.verdict]}{verdict.score != null ? ` · ${verdict.score}점` : ''}</span>
            <span data-testid="scanner-ttl-badge" className="rounded-full border border-card-border px-2 py-1 text-[10px] font-black">{remainingValidityLabel(card.expiresAt)}</span>
          </div>
          <p data-testid="scanner-verdict-reason" className={`mt-2 break-keep text-[11px] leading-4 ${verdict.verdict === 'FAIL' ? 'text-destructive' : 'text-muted-foreground'}`}>
            {verdict.reason}
          </p>
        </div>
        {onClose ? <button type="button" onClick={onClose} aria-label="Signal Detail 닫기" className="min-h-11 shrink-0 rounded-xl border border-card-border bg-background px-3 text-xs font-black">닫기</button> : null}
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">현재가</p><p className="mt-1 break-words text-sm font-black">{formatNumber(card.price, card.currency === 'KRW' ? 0 : 6)} {card.currency}</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">신호점수</p><p className="mt-1 text-sm font-black">{formatNumber(card.score, 1)}점</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">신뢰도</p><p className="mt-1 text-sm font-black">{formatNumber(card.confidence, 1)}</p></div>
        <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">위험</p><p className="mt-1 text-sm font-black">{formatNumber(card.riskScore, 1)} · {card.riskLevel}</p></div>
      </div>

      {mobile ? (
        <>
          <div role="tablist" aria-label="Signal Detail 모바일 탭" data-testid="scanner-mobile-detail-tabs" className="mt-3 flex gap-1 overflow-x-auto overscroll-x-contain pb-1">
            {MOBILE_DETAIL_TABS.map((tab) => (
              <button
                key={tab.value}
                type="button"
                role="tab"
                aria-selected={mobileTab === tab.value}
                onClick={() => setMobileTab(tab.value)}
                className={`min-h-11 shrink-0 rounded-xl border px-3 text-xs font-black ${mobileTab === tab.value ? 'border-primary bg-primary/10 text-primary' : 'border-card-border bg-background'}`}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <div role="tabpanel" className="mt-2" data-testid={`scanner-mobile-detail-panel-${mobileTab}`}>
            {mobileContent}
          </div>
        </>
      ) : (
        <>
          {qualityPanel}
          {committeePanel}
          {evidenceContent}
          <section className="mt-3 rounded-2xl border border-card-border p-3" data-testid="scanner-price-plan">
            <div className="flex items-center justify-between gap-2"><h3 className="text-xs font-black">진입 · 손절 · 목표</h3><span className="rounded-full border border-card-border px-2 py-1 text-[9px] font-black">서버 계획</span></div>
            <div className="mt-2 grid grid-cols-2 gap-2 text-center sm:grid-cols-5">
              <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">진입</p><p className="text-xs font-black">{card.pricePlan.entryZone ? `${formatNumber(card.pricePlan.entryZone.from)}~${formatNumber(card.pricePlan.entryZone.to)}` : '미확인'}</p></div>
              <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">손절</p><p className="text-xs font-black">{formatNumber(card.pricePlan.stopLoss)}</p></div>
              <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">목표1</p><p className="text-xs font-black">{formatNumber(card.pricePlan.targets[0])}</p></div>
              <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">목표2</p><p className="text-xs font-black">{formatNumber(card.pricePlan.targets[1])}</p></div>
              <div className="rounded-xl bg-background p-2"><p className="text-[10px] text-muted-foreground">R:R</p><p className="text-xs font-black">{card.pricePlan.riskReward == null ? '미확인' : card.pricePlan.riskReward.toFixed(2)}</p></div>
            </div>
          </section>
          <section className="mt-3 rounded-2xl border border-card-border p-3">
            <h3 className="text-xs font-black">데이터 근거·Freshness</h3>
            <p className="mt-2 break-words text-[11px] leading-5 text-muted-foreground">출처 {card.dataSources.length ? card.dataSources.join(' · ') : '미확인'}</p>
            <p className="mt-1 break-words text-[11px] leading-5 text-muted-foreground">근거 소스 {matchedEvidence.length ? [...new Set(matchedEvidence.map((item) => item.source).filter(Boolean))].join(' · ') : '미확인'}</p>
            <p className="mt-1 text-[11px] text-muted-foreground">관측 {formatObservedAt(card.observedAt)} · 만료 {formatObservedAt(card.expiresAt)} · {card.dataState}</p>
            {risks.length ? <ul className="mt-2 space-y-1 text-[11px] leading-5 text-warning">{risks.map((risk) => <li key={risk}>• {risk}</li>)}</ul> : <p className="mt-2 text-[11px] text-muted-foreground">추가 Risk 경고 없음</p>}
          </section>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <button type="button" aria-label="AI 차트 분석기에서 보기" onClick={onAiChart} className="min-h-11 rounded-xl bg-primary px-3 text-sm font-black text-primary-foreground">AI 차트</button>
            <button type="button" aria-label="주문 준비 열기" onClick={onOrderPreparation} className="min-h-11 rounded-xl border border-primary/40 px-3 text-sm font-black">주문 준비</button>
            <button type="button" onClick={onOpenAsset} className="col-span-2 min-h-11 rounded-xl border border-card-border px-3 text-sm font-bold">기존 자산 상세 열기</button>
          </div>
          <p className="mt-2 text-center text-[10px] font-bold text-muted-foreground">두 액션 모두 클릭만으로 주문을 제출하지 않습니다 · real order 0</p>
          {showOrderPreparation ? (
            <div data-testid="order-preparation" className="mt-4 border-t border-card-border pt-4">
              <div className="mb-3 rounded-2xl border border-warning/30 bg-warning/10 p-3">
                <h3 className="text-xs font-black">주문 준비 · 실행 아님</h3>
                <p className="mt-1 break-keep text-[11px] leading-5 text-muted-foreground">기존 Risk Engine·승인형 Paper 계획만 재사용합니다. 이 화면은 실주문을 전송하지 않습니다.</p>
              </div>
              <ScannerApprovalComposer selection={selection} />
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

// 시장·전략 전환 시 마지막 결과를 즉시 보여주고 뒤에서 갱신한다(체감 로딩 개선).
const SCANNER_RESULT_CACHE_MAX = 16;
const scannerResultCache = new Map<string, ScannerResponse>();
function resultCacheRemember(key: string, result: ScannerResponse) {
  if (!scannerResultCache.has(key) && scannerResultCache.size >= SCANNER_RESULT_CACHE_MAX) {
    const oldest = scannerResultCache.keys().next().value;
    if (oldest != null) scannerResultCache.delete(oldest);
  }
  scannerResultCache.set(key, result);
}

export default function SignalScannerPage({ embedded = false }: { embedded?: boolean }) {
  const [, navigate] = useLocation();
  const assetMode = useAssetMode();
  const auth = useAuth();
  const analysisSelection = useAnalysisSelection();
  const initialView: ScannerView = assetMode.asset === 'coin'
    ? assetMode.coinMarket === 'futures' ? 'FUTURES' : 'SPOT'
    : assetMode.stockMarket;
  const initialStrategy: UnifiedScannerStrategyMode = initialView === 'KR' || initialView === 'US' ? 'swing' : 'scalping';
  const [view, setView] = useState<ScannerView>(initialView);
  const [strategy, setStrategy] = useState<UnifiedScannerStrategyMode>(initialStrategy);
  const [futuresDirectionFilter, setFuturesDirectionFilter] = useState<FuturesDirectionFilter>('ALL');
  const [cursor, setCursor] = useState(0);
  const [refreshToken, setRefreshToken] = useState(0);
  // 기본은 S등급만. S등급 후보가 없으면 사용자가 A·B등급까지 볼 수 있다.
  // 기본은 전체 등급 표시. 13인 연구위원회 합의·차단 의견을 카드에서 바로 볼 수 있게 한다.
  // (B등급 이하는 알림이 가지 않는다. 강신호만 보려면 'S등급만 보기' 버튼 사용.)
  const [status, setStatus] = useState<RequestStatus>('loading');
  const [data, setData] = useState<ScannerResponse | null>(null);
  const [selectedSignalId, setSelectedSignalId] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [showOrderPreparation, setShowOrderPreparation] = useState(false);
  const dataRef = useRef<ScannerResponse | null>(null);
  dataRef.current = data;
  const [errorMessage, setErrorMessage] = useState('');
  const latestSequence = useRef(0);
  const lastGeneratedAt = useRef<string | null>(null);
  const lastRefreshAt = useRef(0);
  const displayedRequestKey = useRef<string | null>(null);

  const market = viewMarket(view);
  const profile = useMemo(() => getScannerUiProfile(market, strategy), [market, strategy]);
  const effectiveTimeframe = profile.timeframe;
  const stockView = view === 'KR' || view === 'US';
  const batchSize = stockView ? 10 : 24;
  const profileRequest = useMemo<SignalScannerRequest>(() => ({
    cacheOwner: auth.user?.id ?? 'anonymous',
    assetClass: stockView ? 'stock' : view === 'SPOT' ? 'coin_spot' : 'coin_futures',
    market: view === 'KR' ? 'KR' : view === 'US' ? 'US' : view === 'SPOT' ? 'UPBIT' : 'BITGET',
    strategy,
    timeframe: profile.timeframe,
    // 프로필의 조건(지표)을 실제로 전송한다. 빈 배열을 보내면 서버가 지표 없이 평가해
    // KR/US 스캐너가 항상 0건(VALID_ZERO_SIGNAL)으로 보이는 결함이 있었다.
    conditions: [...profile.conditions],
    condition: !stockView && strategy === 'scalping' ? 'williams' : 'trend',
    cursor,
    batchSize,
    minimumScore: 55,
    maximumRiskScore: 70,
  }), [auth.user?.id, batchSize, cursor, profile.conditions, profile.timeframe, stockView, strategy, view]);
  const request = profileRequest;
  const requestKey = useMemo(() => JSON.stringify(request), [request]);

  const normalizedCards = useMemo(() => {
    if (!data?.cards) return [];
    const map = new Map<string, ScannerSignalCard>();
    for (const card of data.cards) {
      if (!card?.signalId || !card.symbol || !card.name) continue;
      if (!map.has(card.symbol)) map.set(card.symbol, card);
    }
    return Array.from(map.values()).sort(compareScannerCards);
  }, [data?.cards]);
  // 화면에 실제로 보이는 순서 그대로 1..N 연속 순번을 매긴다.
  // 방향 필터 등으로 일부 카드가 빠져도 "1위, 5위, 10위"처럼 비연속 순번이 보이지 않게 한다.
  const visibleCards = useMemo(() => {
    const filtered = view !== 'FUTURES' || futuresDirectionFilter === 'ALL'
      ? normalizedCards
      : normalizedCards.filter((card) => card.action === futuresDirectionFilter);
    return filtered.map((card, index) => (
      card.candidateRanking
        ? { ...card, candidateRanking: { ...card.candidateRanking, rank: index + 1 } }
        : card
    ));
  }, [futuresDirectionFilter, normalizedCards, view]);
  const selectedCard = useMemo(
    () => visibleCards.find((card) => card.signalId === selectedSignalId) ?? null,
    [visibleCards, selectedSignalId],
  );
  const outcome = data ? deriveScannerDisplayOutcome(data, normalizedCards.length) : null;

  useEffect(() => {
    setCursor(0);
    if (view === 'KR' || view === 'US') {
      assetMode.setAsset('stock');
      assetMode.setStockMarket(view);
    } else {
      assetMode.setAsset('coin');
      assetMode.setCoinMarket(view === 'FUTURES' ? 'futures' : 'spot');
    }
  }, [view]);

  useEffect(() => {
    const cached = scannerResultCache.get(requestKey) ?? null;
    lastGeneratedAt.current = cached?.generatedAt ?? null;
    if (cached) {
      dataRef.current = cached;
      displayedRequestKey.current = requestKey;
      setData(cached);
      setStatus(
        cached.execution.partial || cached.dataState === 'partial' || cached.dataState === 'stale' || cached.dataState === 'untrusted'
          ? 'partial'
          : cached.cards.length === 0 ? 'empty' : 'success',
      );
    } else {
      dataRef.current = null;
      displayedRequestKey.current = null;
      setData(null);
      setStatus('loading');
    }
    setSelectedSignalId(null);
    setDetailOpen(false);
    setShowOrderPreparation(false);
  }, [requestKey]);

  useEffect(() => {
    if (selectedSignalId && !visibleCards.some((card) => card.signalId === selectedSignalId)) {
      setSelectedSignalId(null);
      setDetailOpen(false);
      setShowOrderPreparation(false);
    }
  }, [selectedSignalId, visibleCards]);

  // PC 2단 레이아웃에서는 첫 후보를 자동 선택해 오른쪽 상세가 빈 화면으로 남지 않게 한다.
  // (선택만 할 뿐 상세 시트/주문 준비를 열지 않는다.)
  useEffect(() => {
    if (selectedSignalId) return;
    if (status !== 'success' && status !== 'partial') return;
    if (visibleCards.length === 0) return;
    if (typeof window === 'undefined' || !window.matchMedia('(min-width: 1024px)').matches) return;
    setSelectedSignalId(visibleCards[0].signalId);
  }, [selectedSignalId, status, visibleCards]);

  useEffect(() => {
    const controller = new AbortController();
    const sequence = latestSequence.current + 1;
    latestSequence.current = sequence;
    if (displayedRequestKey.current !== requestKey) setStatus('loading');
    setErrorMessage('');
    lastRefreshAt.current = Date.now();
    const applyResult = (result: Awaited<ReturnType<typeof fetchSignalScanner>>) => {
      if (controller.signal.aborted || latestSequence.current !== sequence) return;
      if (lastGeneratedAt.current && new Date(result.generatedAt) < new Date(lastGeneratedAt.current)) return;
      lastGeneratedAt.current = result.generatedAt;
      displayedRequestKey.current = requestKey;
      resultCacheRemember(requestKey, result);
      setData(result);
      setErrorMessage(result.refreshIssue?.message ?? '');
      setStatus(
        result.execution.partial || result.dataState === 'partial' || result.dataState === 'stale' || result.dataState === 'untrusted'
          ? 'partial'
          : result.cards.length === 0 ? 'empty' : 'success',
      );
    };
    const applyFailure = (error: unknown) => {
      if (latestSequence.current !== sequence) return;
      if (controller.signal.aborted) {
        if (displayedRequestKey.current !== requestKey) setStatus('cancelled');
        return;
      }
      const message = requestErrorMessage(error);
      setErrorMessage(message);
      if (dataRef.current && displayedRequestKey.current === requestKey) {
        setStatus('partial');
        return;
      }
      setStatus('error');
    };
    const run = async () => {
      let attempt = 0;
      for (;;) {
        try {
          const result = await fetchSignalScanner(request, controller.signal, { gradeOnly: false });
          applyResult(result);
          return;
        } catch (error: unknown) {
          if (latestSequence.current !== sequence) return;
          if (controller.signal.aborted) {
            applyFailure(error);
            return;
          }
          if (error instanceof SignalScannerRequestError && scannerRetryable(error) && attempt < scannerRetryLimit(error)) {
            const delay = scannerRetryDelayMs(error, attempt);
            attempt += 1;
            const waited = await sleepAbortable(delay, controller.signal);
            if (!waited || latestSequence.current !== sequence) return;
            continue;
          }
          applyFailure(error);
          return;
        }
      }
    };
    void run();
    return () => controller.abort();
  }, [request, requestKey, refreshToken]);

  useEffect(() => {
    const refreshWhenVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastRefreshAt.current < 15_000) return;
      setRefreshToken((value) => value + 1);
    };
    document.addEventListener('visibilitychange', refreshWhenVisible);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') setRefreshToken((value) => value + 1);
    }, 60_000);
    return () => {
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.clearInterval(timer);
    };
  }, []);

  const selectStrategy = (next: UnifiedScannerStrategyMode) => {
    setCursor(0);
    setStrategy(next);
    // 같은 전략을 다시 눌러도 최신 결과를 다시 검색한다.
    setRefreshToken((value) => value + 1);
  };

  const selectionFor = (card: ScannerSignalCard): AnalysisSelection => ({
      assetType: card.assetClass,
      market: analysisMarket(card),
      symbol: card.symbol,
      ticker: card.symbol,
      displayName: card.name,
      timeframe: data?.timeframe ?? effectiveTimeframe,
      searchRunId: data?.requestId,
      signalId: card.signalId,
      signalScore: card.score,
      signalRank: card.candidateRanking?.rank,
      confidence: card.confidence,
      riskLevel: card.riskLevel,
      action: card.action,
      pricePlan: card.pricePlan,
      matchedSignals: card.matched,
      reasons: card.evidence.filter((item) => item.status === 'matched').flatMap((item) => item.reasons).slice(0, 20),
      committee: card.agentCommittee ? {
        decision: card.agentCommittee.decision,
        consensusScore: card.agentCommittee.consensusScore,
        support: card.agentCommittee.support,
        oppose: card.agentCommittee.oppose,
        neutral: card.agentCommittee.neutral,
        chairNote: card.agentCommittee.chairNote,
      } : undefined,
      selectedAt: new Date().toISOString(),
  });

  const selectSignal = (card: ScannerSignalCard) => {
    setSelectedSignalId(card.signalId);
    setShowOrderPreparation(false);
    setDetailOpen(true);
    analysisSelection.select(selectionFor(card));
  };

  const openInAiChart = (card: ScannerSignalCard) => {
    const selection = selectionFor(card);
    analysisSelection.select(selection);
    const params = new URLSearchParams(selectionQuery(selection));
    params.set('signalId', card.signalId);
    const chartStrategyMode = card.strategyMode ?? strategy;
    params.set('strategyMode', toAiChartStrategyMode(chartStrategyMode));
    // 신호검색기(탭) → 분석실 이동. 예전 /ai-chart 경로는 /office 로 넘어가므로 분석실을 직접 연다.
    navigate(`/office?${params.toString()}`);
  };

  const openOrderPreparation = (card: ScannerSignalCard) => {
    const selection = selectionFor(card);
    analysisSelection.select(selection);
    setSelectedSignalId(card.signalId);
    setShowOrderPreparation(true);
    setDetailOpen(true);
  };

  return (
    <main className={`pixel-scanner-scope h-full min-h-0 overflow-y-auto overscroll-contain bg-background ${embedded ? '' : 'pb-24'}`}>
      <div className="mx-auto w-full space-y-3">
        <section aria-label="검색 시장" data-testid="scanner-market-selector">
          <PixelTabs<string>
            value={view}
            onChange={(next) => { setCursor(0); setFuturesDirectionFilter('ALL'); setView(next as ScannerView); }}
            tabs={VIEWS.map((item) => ({ id: item.value, label: item.label }))}
          />
          <p data-testid="scanner-market-signal-guide" className="mt-2 break-keep text-center text-[11px] font-bold text-muted-foreground">
            {view === 'KR'
              ? '국내주식 · ↗ 매수 신호'
              : view === 'US'
                ? '미국주식 · ↗ 매수 신호'
                : view === 'SPOT'
                  ? '코인현물 · 현물 Scanner에는 숏·레버리지를 적용하지 않습니다'
                  : '코인 선물 · ↑ 롱 신호 / ↓ 숏 신호'}
          </p>
        </section>

        <section aria-label="검색 전략" data-testid="scanner-strategy-selector" className="grid grid-cols-2 gap-2">
          {SCANNER_STRATEGY_OPTIONS.map((item) => (
            <button key={item.value} type="button" data-testid={`scanner-strategy-${item.value}`} aria-pressed={strategy === item.value} onClick={() => selectStrategy(item.value)}
              className={`min-h-12 w-full rounded-none border px-2 py-2 text-center ${strategy === item.value ? 'border-primary bg-primary/10' : 'border-card-border bg-card'}`}>
              <span className="block break-keep text-sm font-black">{item.label}</span>
            </button>
          ))}
        </section>

        {status === 'loading' && <section aria-live="polite" className="rounded-3xl border border-card-border bg-card p-8 text-center"><p className="font-bold">시장데이터를 분석하고 있습니다.</p></section>}
        {status === 'cancelled' && <section aria-live="polite" className="rounded-3xl border border-card-border bg-card p-5 text-sm">이전 요청을 취소하고 최신 선택으로 다시 분석합니다.</section>}
        {errorMessage && status === 'partial' && <section role="alert" className="rounded-3xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm"><p className="font-black">최신 결과 갱신 대기</p><p className="mt-1 text-xs text-muted-foreground">{errorMessage}</p></section>}
        {status === 'error' && <section role="alert" className="rounded-3xl border border-destructive/40 bg-destructive/10 p-5"><p className="font-black text-destructive">검색 실패</p><p className="mt-2 text-sm">{errorMessage}</p><button type="button" onClick={() => setRefreshToken((value) => value + 1)} className="mt-4 min-h-11 rounded-xl border border-destructive/30 px-4 text-sm font-bold">다시 시도</button></section>}

        {data && status !== 'loading' && status !== 'error' && (
          <>
            <section data-testid={status === 'partial' ? 'scanner-partial' : undefined} className="rounded-none border border-card-border bg-card px-4 py-3">
              <p className="text-sm font-black">{data.message}</p>
              <p className="mt-1 text-xs text-muted-foreground">{strategyLabel(strategy)} · {effectiveTimeframe} · {new Date(data.generatedAt).toLocaleString('ko-KR')}</p>
            </section>

            {data.alerts.length > 0 && (
              <section aria-label="승인 대기 알림" className="rounded-3xl border border-primary/40 bg-primary/10 p-4">
                <h2 className="font-black">승인 대기 알림</h2>
                <p className="mt-1 text-xs text-muted-foreground">상세 정보만 열며 주문을 실행하지 않습니다.</p>
                <div className="mt-3 space-y-2">{data.alerts.map((alert) => (
                  <button key={alert.idempotencyKey} type="button" onClick={() => { const card = normalizedCards.find((item) => item.signalId === alert.signalId); if (card) selectSignal(card); }} className="min-h-11 w-full rounded-xl border border-primary/30 bg-card px-3 py-2 text-left text-sm">
                    <span className="font-black">{alertTitle(alert)}</span>
                  </button>
                ))}</div>
              </section>
            )}

            {view === 'FUTURES' && normalizedCards.length > 0 && (
              <div
                role="tablist"
                aria-label="코인선물 방향 필터"
                data-testid="scanner-futures-direction-filter"
                className="mx-auto flex w-full max-w-md gap-1 rounded-none border border-card-border bg-card p-1"
              >
                {FUTURES_DIRECTION_FILTERS.map((item) => {
                  const count = item.value === 'ALL'
                    ? normalizedCards.length
                    : normalizedCards.filter((card) => card.action === item.value).length;
                  const active = futuresDirectionFilter === item.value;
                  return (
                    <button
                      key={item.value}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setFuturesDirectionFilter(item.value)}
                      className={`min-h-11 flex-1 rounded-none border px-3 text-xs font-black ${active ? 'border-primary bg-primary/10 text-primary' : 'border-transparent bg-background text-muted-foreground'}`}
                    >
                      {item.label} {count}
                    </button>
                  );
                })}
              </div>
            )}

            {normalizedCards.length === 0 ? (
              <section data-testid="scanner-zero-outcome" className="rounded-none border border-card-border bg-card p-6 text-center">
                <p className="text-sm font-black">{outcome ? OUTCOME_COPY[outcome].title : '현재 조건에 맞는 신호 없음'}</p>
                <p className="mt-2 break-keep text-xs leading-5 text-muted-foreground">{outcome ? OUTCOME_COPY[outcome].description : '현재 조건에서 표시할 검증 후보가 없습니다.'}</p>
              </section>
            ) : visibleCards.length === 0 ? (
              <section data-testid="scanner-direction-empty" className="rounded-3xl border border-card-border bg-card p-6 text-center">
                <p className="text-sm font-black">선택한 방향의 후보가 없습니다.</p>
              </section>
            ) : (
              <section data-testid="scanner-master-list" className={`grid gap-4 ${embedded ? '' : 'lg:grid-cols-[minmax(0,0.9fr)_minmax(420px,1.1fr)]'}`}>
                <div className="min-w-0 space-y-2">
                  {visibleCards.map((card) => {
                    const verdict = signalVerdict(card);
                    return (
                    <article key={card.signalId} data-testid="scanner-signal-card" data-rank={canonicalRank(card) ?? undefined} className={`min-w-0 rounded-2xl border bg-card p-3 ${selectedSignalId === card.signalId ? 'border-primary ring-1 ring-primary/20' : 'border-card-border'}`}>
                      <div className="flex items-start justify-between gap-3">
                        <button type="button" aria-label={card.assetClass === 'coin_futures' ? `${displaySignalTitle(card)} · ${marketDisplayLabel(card)}` : `${card.name} ${card.symbol} · ${card.market} · ${card.assetType}`} onClick={() => selectSignal(card)} className="min-h-11 min-w-0 flex-1 text-left">
                          <p className="truncate font-black">{card.candidateRanking?.rank ? `${card.candidateRanking.rank}위 · ` : ''}{sameNameAndSymbol(card) ? card.symbol : card.name}</p>
                          <p className="truncate text-xs text-muted-foreground">{cardMetaLabel(card)}</p>
                          <div className="mt-1 flex min-w-0 flex-wrap gap-1">
                            <span data-testid="scanner-card-direction" className={`rounded-full border px-2 py-0.5 text-[10px] font-black ${actionBadgeClass(card)}`}>{actionLabel(card)}</span>
                            <span data-testid="scanner-card-verdict" title={verdict.reason} className={`rounded-full border px-2 py-0.5 text-[10px] font-black ${SIGNAL_VERDICT_CLASS[verdict.verdict]}`}>{SIGNAL_VERDICT_LABEL[verdict.verdict]}</span>
                            <span className="rounded-full border border-card-border px-2 py-0.5 text-[10px] font-black">{remainingValidityLabel(card.expiresAt)}</span>
                          </div>
                          <p data-testid="scanner-card-verdict-reason" title={verdict.reason} className="mt-1 truncate text-[10px] text-muted-foreground">
                            {verdict.headline}
                          </p>
                        </button>
                        <div className="shrink-0 text-right">
                          <p className="text-sm font-black">{formatNumber(card.price, card.currency === 'KRW' ? 0 : 6)}</p>
                          {card.changePercent != null ? (
                            <p className={`text-xs font-bold ${card.changePercent >= 0 ? 'text-positive' : 'text-destructive'}`}>
                              {card.changePercent >= 0 ? '+' : ''}{formatNumber(card.changePercent, 2)}%
                            </p>
                          ) : null}
                          <p className="text-xs text-muted-foreground">신호점수 {formatNumber(card.score, 1)} · 위험 {formatNumber(card.riskScore, 1)}</p>
                        </div>
                      </div>
                      <div className="mt-2 flex min-w-0 flex-wrap gap-1">{card.matched.slice(0, 3).map((item) => <span key={item} className="max-w-full truncate rounded-lg bg-background px-2 py-1 text-[10px]">{item}</span>)}{card.unverified.length ? <span className="rounded-lg bg-warning/10 px-2 py-1 text-[10px] text-warning">미검증 {card.unverified.length}</span> : null}</div>
                      <div className="mt-2 grid grid-cols-2 gap-2">
                        <button type="button" aria-label="AI 차트 분석기에서 보기" onClick={() => openInAiChart(card)} className="min-h-11 rounded-xl bg-primary px-2 text-xs font-black text-primary-foreground">AI 차트</button>
                        <button type="button" aria-label={`${card.name} 주문 준비`} onClick={() => openOrderPreparation(card)} className="min-h-11 rounded-xl border border-primary/40 px-2 text-xs font-black">주문 준비</button>
                      </div>
                    </article>
                    );
                  })}
                </div>
                {(!embedded || selectedCard) && (
                  <aside data-testid="scanner-desktop-detail" className={`min-w-0 ${embedded ? '' : 'hidden lg:block'}`}>
                    <div className="sticky top-3">
                      {selectedCard ? <SignalDetailPanel card={selectedCard} selection={selectionFor(selectedCard)} showOrderPreparation={showOrderPreparation} onOpenAsset={() => navigate(signalScannerDetailPath(selectedCard))} onAiChart={() => openInAiChart(selectedCard)} onOrderPreparation={() => openOrderPreparation(selectedCard)} /> : <section className="rounded-3xl border border-dashed border-card-border bg-card p-8 text-center"><p className="font-black">신호 상세</p><p className="mt-2 text-xs text-muted-foreground">왼쪽 후보를 선택하면 근거·누락·진입·손절·목표와 안전 액션을 표시합니다.</p></section>}
                    </div>
                  </aside>
                )}
              </section>
            )}

            <section className="flex items-center justify-between gap-2">
              <button type="button" disabled={cursor === 0} onClick={() => setCursor((value) => Math.max(0, value - batchSize))} className="min-h-11 rounded-xl border border-card-border px-4 text-sm font-bold disabled:opacity-40">이전</button>
              <span className="text-xs text-muted-foreground">
                {cursor + 1}~{Math.min(data.universe.totalCount, cursor + batchSize)} / {data.universe.totalCount.toLocaleString()}번째
              </span>
              <button type="button" disabled={data.universe.nextCursor == null} onClick={() => setCursor(data.universe.nextCursor ?? cursor)} className="min-h-11 rounded-xl border border-card-border px-4 text-sm font-bold disabled:opacity-40">다음</button>
            </section>
          </>
        )}
      </div>
      {selectedCard && detailOpen ? (
        <div className="lg:hidden">
          <button type="button" aria-label="Signal Detail 닫기" onClick={() => { setDetailOpen(false); setShowOrderPreparation(false); }} className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-[1px]" />
          <div role="dialog" aria-modal="true" aria-label="Signal Detail" data-testid="scanner-mobile-sheet" className="fixed inset-x-0 bottom-0 z-[70] max-h-[calc(100dvh-0.75rem)] overflow-y-auto overscroll-contain rounded-t-3xl border border-card-border bg-card p-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] shadow-2xl ring-1 ring-black/10">
            <SignalDetailPanel card={selectedCard} selection={selectionFor(selectedCard)} showOrderPreparation={showOrderPreparation} onClose={() => { setDetailOpen(false); setShowOrderPreparation(false); }} onOpenAsset={() => navigate(signalScannerDetailPath(selectedCard))} onAiChart={() => openInAiChart(selectedCard)} onOrderPreparation={() => openOrderPreparation(selectedCard)} />
          </div>
        </div>
      ) : null}
    </main>
  );
}

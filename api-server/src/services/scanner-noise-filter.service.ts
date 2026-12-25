/**
 * 스캐너 노이즈 필터 서비스 — 카드에 규칙 필터(+학습 필터)를 적용하고 그림자 후보를 기록한다.
 *
 * 경계:
 *  - 주문 없음. 실거래 플래그를 건드리지 않는다.
 *  - 통과하지 못한 카드는 삭제하지 않고 '관찰(B)'로 내린다(근거는 남긴다).
 *  - 학습 필터 파일이 없거나 깨졌으면 규칙 필터만 적용한다(오류로 스캔을 멈추지 않는다).
 *  - 기록 실패가 스캔 결과를 막지 않는다(그림자 기록은 best-effort, 오류는 조용히 무시).
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { evaluateAgentCommittee, type AgentCommitteeResult } from '../research/agent-committee';
import { normalizeSocialSymbol } from '../research/crypto-social-features';
import { episodeKey, episodeWindowMs } from '../research/episode-dedupe';
import { describeStrategyHorizon } from '../research/strategy-horizon-policy';
import {
  candleTimestampMs,
  evaluateSignalNoise,
  type LearnedFilterBundle,
  type NoiseFilterResult,
  type QualityCandle,
  type SignalLane,
} from '../research/signal-quality';
import type {
  ScannerSignalCard,
  ScannerSignalDirection,
  ScannerSignalQualitySummary as SignalQualitySummary,
} from './scanner-signal.types';

function learningDir(): string {
  return process.env.SIGNAL_LEARNING_DIR?.trim() || '/opt/stock-app/data/ml/signal-shadow';
}

const filterCache = new Map<string, { at: number; bundle: LearnedFilterBundle | null }>();
const FILTER_TTL_MS = 60_000;

export async function loadLearnedSignalFilter(lane: SignalLane, nowMs = Date.now()): Promise<LearnedFilterBundle | null> {
  const dir = learningDir();
  const key = `${dir}:${lane}`;
  const cached = filterCache.get(key);
  if (cached && nowMs - cached.at < FILTER_TTL_MS) return cached.bundle;
  let bundle: LearnedFilterBundle | null = null;
  try {
    const raw = await readFile(path.join(dir, `active-filter-${lane}.json`), 'utf8');
    const parsed = JSON.parse(raw) as Partial<LearnedFilterBundle> & { status?: string };
    const valid = parsed
      && parsed.status !== 'INACTIVE'
      && parsed.market === lane
      && typeof parsed.version === 'number'
      && typeof parsed.threshold === 'number'
      && parsed.threshold > 0 && parsed.threshold < 1
      && parsed.model
      && Array.isArray(parsed.model.weights)
      && Array.isArray(parsed.model.mean)
      && Array.isArray(parsed.model.std)
      && (!parsed.expiresAt || Date.parse(parsed.expiresAt) > nowMs);
    if (valid) bundle = parsed as LearnedFilterBundle;
  } catch {
    bundle = null;
  }
  filterCache.set(key, { at: nowMs, bundle });
  return bundle;
}

export function clearLearnedSignalFilterCache(): void {
  filterCache.clear();
}

// 그림자 기록 — 같은 종목·시간봉·방향 신호는 결산 지평 안에 한 번만 쓴다.
// (과거에는 관측 시각이 달라 30분마다 같은 진행 중 신호가 새 행으로 쌓였고,
//  겹치는 거래가 학습·검증 분할을 오염시켰다.)
const recentShadowKeys = new Map<string, number>();
// 중복 제거 창의 최댓값(4H 지평 24시간에 맞춤). 메모리 정리·디스크 시드 필터가
// 이보다 짧으면 24시간 지평의 4H 에피소드를 놓쳐 같은 신호가 다시 기록된다.
const SHADOW_DEDUPE_MAX_MS = 24 * 3_600_000;
const SHADOW_DEDUPE_SEED_MAX_BYTES = 4 * 1024 * 1024;
let shadowDedupeSeeded = false;
let shadowWriteChain: Promise<void> = Promise.resolve();

export function __resetShadowRecorderForTest(): void {
  recentShadowKeys.clear();
  shadowDedupeSeeded = false;
}

// 재기동(배포)으로 메모리 중복맵이 비어도 이미 디스크에 기록된 최근 후보를 시드로 복구한다.
// 디스크의 기존 기록을 근거로만 복구하며, 값을 새로 만들지 않는다.
function seedRecentShadowKeysFromDisk(nowMs: number): void {
  if (shadowDedupeSeeded) return;
  shadowDedupeSeeded = true;
  try {
    const file = path.join(learningDir(), 'candidates.jsonl');
    if (!existsSync(file)) return;
    const size = statSync(file).size;
    if (size <= 0) return;
    const start = Math.max(0, size - SHADOW_DEDUPE_SEED_MAX_BYTES);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, buffer, 0, length, start);
    } finally {
      closeSync(fd);
    }
    const lines = buffer.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    for (const line of lines) {
      if (!line.trim()) continue;
      let record: { at?: unknown; lane?: unknown; symbol?: unknown; timeframe?: unknown; direction?: unknown; pass?: unknown };
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      const at = Date.parse(String(record?.at ?? ''));
      if (!Number.isFinite(at) || nowMs - at >= SHADOW_DEDUPE_MAX_MS) continue;
      if (typeof record.lane !== 'string' || typeof record.symbol !== 'string' || typeof record.timeframe !== 'string' || typeof record.direction !== 'string') continue;
      const key = episodeKey({
        lane: record.lane,
        symbol: record.symbol,
        timeframe: record.timeframe,
        direction: record.direction,
        pass: Boolean(record.pass),
      });
      const prev = recentShadowKeys.get(key);
      if (prev == null || at > prev) recentShadowKeys.set(key, at);
    }
  } catch {
    // 시드 실패는 그림자 기록을 막지 않는다.
  }
}

// 코인 소셜·뉴스 스냅샷(시간별 수집기)에서 학습용 맥락만 읽는다. 없거나 깨졌으면 null(0 채움 금지).
const socialCache: { at: number; symbols: Record<string, unknown> | null } = { at: 0, symbols: null };
const SOCIAL_TTL_MS = 5 * 60_000;

function cryptoSocialContextFor(lane: SignalLane, symbol: string): Record<string, unknown> | null {
  if (lane !== 'SPOT' && lane !== 'FUTURES') return null;
  const now = Date.now();
  if (now - socialCache.at > SOCIAL_TTL_MS) {
    socialCache.at = now;
    try {
      const raw = readFileSync(path.join(process.env.CRYPTO_SOCIAL_DIR?.trim() || '/opt/stock-app/data/ml/social', 'latest.json'), 'utf8');
      const parsed = JSON.parse(raw) as { symbols?: Record<string, unknown> };
      socialCache.symbols = parsed && typeof parsed === 'object' && parsed.symbols ? parsed.symbols : null;
    } catch {
      socialCache.symbols = null;
    }
  }
  const entry = socialCache.symbols?.[normalizeSocialSymbol(symbol)] as any;
  if (!entry || !entry.features) return null;
  return {
    at: entry.at ?? null,
    tier: entry.features.tier ?? 'TIER_5_UNVERIFIED',
    usage: 'context-only-learning',
    newsCount: entry.features.newsCount ?? null,
    socialCount: entry.features.socialCount ?? null,
    toneScore: entry.features.toneScore ?? null,
    socialToneScore: entry.features.socialToneScore ?? null,
  };
}

function shadowRecord(input: {
  lane: SignalLane;
  symbol: string;
  name: string;
  timeframe: string;
  direction: ScannerSignalDirection;
  barAt: string;
  price: number;
  signalId: string;
  result: NoiseFilterResult;
  mlFilterActive: boolean;
  committee: AgentCommitteeResult | null;
  orderflowImbalance?: number | null;
  stopPct?: number | null;
}): void {
  if (process.env.SIGNAL_SHADOW_RECORD === '0') return;
  // 테스트 러너/테스트 번들이 운영 학습 파일(/opt/stock-app/data/ml/signal-shadow)에
  // 합성 후보를 쓰지 않도록 막는다. 테스트가 일부러 기록을 검증할 때만 SIGNAL_SHADOW_RECORD=1 로 연다.
  const testProcess = Boolean(process.env.NODE_TEST_CONTEXT)
    || process.env.NODE_ENV === 'test'
    || /(?:^|\/)(?:\.tmp-[^/]*|.*\.test\.[cm]?[jt]s)$/u.test(process.argv[1] ?? '');
  if (testProcess && process.env.SIGNAL_SHADOW_RECORD !== '1') return;
  const id = `${input.lane}:${input.symbol}:${input.timeframe}:${input.direction}:${input.barAt}`;
  const key = episodeKey({ ...input, pass: input.result.pass });
  const windowMs = episodeWindowMs(input.timeframe);
  const now = Date.now();
  seedRecentShadowKeysFromDisk(now);
  const seen = recentShadowKeys.get(key);
  if (seen != null && now - seen < windowMs) return;
  recentShadowKeys.set(key, now);
  if (recentShadowKeys.size > 5000) {
    for (const [k, at] of recentShadowKeys) {
      if (now - at > SHADOW_DEDUPE_MAX_MS) recentShadowKeys.delete(k);
    }
  }
  const socialContext = cryptoSocialContextFor(input.lane, input.symbol);
  const record = {
    id,
    at: new Date(now).toISOString(),
    lane: input.lane,
    symbol: input.symbol,
    timeframe: input.timeframe,
    direction: input.direction,
    signalId: input.signalId,
    barAt: input.barAt,
    price: input.price,
    pass: input.result.pass,
    reasons: input.result.reasons,
    qualityScore: input.result.qualityScore,
    htfScore: input.result.htf.score,
    htfUsed: input.result.htf.used,
    targetPct: input.result.targetPct,
    stopPct: input.stopPct ?? null,
    minTargetPct: input.result.minTargetPct,
    atrPct: input.result.metrics.atrPct,
    costBps: input.result.cost.totalBps,
    costMultiple: input.result.costMultiple,
    features: input.result.features,
    featureNames: input.result.featureNames,
    mlProbability: input.result.mlProbability,
    mlFilterActive: input.mlFilterActive,
    orderflowImbalance: input.orderflowImbalance ?? null,
    committeeDecision: input.committee?.decision ?? null,
    committeeScore: input.committee?.consensusScore ?? null,
    committeeSupport: input.committee?.support ?? null,
    committeeOppose: input.committee?.oppose ?? null,
    committeeNeutral: input.committee?.neutral ?? null,
    ...(socialContext ? { social: socialContext } : {}),
    note: '관측 기록입니다. 주문 지시가 아닙니다.',
  };
  const file = path.join(learningDir(), 'candidates.jsonl');
  const committeeFile = path.join(learningDir(), 'committee.jsonl');
  const committeeLine = input.committee ? JSON.stringify({
    id,
    at: record.at,
    lane: input.lane,
    symbol: input.symbol,
    name: input.name,
    timeframe: input.timeframe,
    direction: input.direction,
    price: input.price,
    pass: input.result.pass,
    signalId: input.signalId,
    committee: input.committee,
  }) : null;
  shadowWriteChain = shadowWriteChain
    .then(async () => {
      await mkdir(learningDir(), { recursive: true });
      await appendFile(file, `${JSON.stringify(record)}\n`, 'utf8');
      if (committeeLine) await appendFile(committeeFile, `${committeeLine}\n`, 'utf8');
    })
    .catch(() => undefined);
}

function directionOf(card: ScannerSignalCard): ScannerSignalDirection {
  if (card.direction === 'LONG' || card.direction === 'SHORT') return card.direction;
  if (card.action === 'BUY' || card.action === 'LONG') return 'LONG';
  if (card.action === 'SELL' || card.action === 'SHORT') return 'SHORT';
  return 'NEUTRAL';
}

function targetPctFrom(card: ScannerSignalCard, price: number, direction: ScannerSignalDirection): number | null {
  const target = card.pricePlan?.targets?.find((value) => Number.isFinite(value) && value > 0) ?? null;
  if (target == null || !(price > 0) || direction === 'NEUTRAL') return null;
  const pct = direction === 'LONG' ? ((target - price) / price) * 100 : ((price - target) / price) * 100;
  return Number.isFinite(pct) && pct > 0 ? Math.round(pct * 1000) / 1000 : null;
}

function stopPctFrom(card: ScannerSignalCard, price: number, direction: ScannerSignalDirection): number | null {
  const stop = card.pricePlan?.stopLoss ?? null;
  if (stop == null || !(stop > 0) || !(price > 0) || direction === 'NEUTRAL') return null;
  const pct = direction === 'LONG' ? ((price - stop) / price) * 100 : ((stop - price) / price) * 100;
  return Number.isFinite(pct) && pct > 0 ? Math.round(pct * 1000) / 1000 : null;
}

export function applyNoiseFilterToCard(input: {
  card: ScannerSignalCard;
  lane: SignalLane;
  timeframe: string;
  candles: readonly QualityCandle[];
  contextCandles: readonly QualityCandle[];
  nowMs: number;
  learnedFilter?: LearnedFilterBundle | null;
}): ScannerSignalCard {
  const { card, lane, timeframe, candles, contextCandles, nowMs } = input;
  const direction = directionOf(card);
  const price = Number.isFinite(card.price) && card.price > 0 ? card.price : (candles.at(-1)?.close ?? 0);
  let result: NoiseFilterResult;
  try {
    result = evaluateSignalNoise({
      market: lane,
      timeframe,
      direction,
      nowMs,
      candles,
      contextCandles: contextCandles.length ? contextCandles : candles,
      price,
      targetPct: targetPctFrom(card, price, direction),
      stopPct: stopPctFrom(card, price, direction),
      tradingValue: card.tradingValue ?? card.liquidity ?? null,
      spreadPercent: card.spreadPercent ?? null,
      learnedFilter: input.learnedFilter ?? null,
    });
  } catch {
    return card;
  }
  // 신호 봉 시각: 관측 시각이 있으면 그 값, 없으면(주식 스캐너) 판정에 쓴 마지막 완료봉의
  // 시각을 쓴다. 스캔한 벽시계 시각(nowMs)을 쓰면 장 마감·휴장 중 같은 봉으로 후보가 반복
  // 기록되고(실측 휴장일 KR 1,160·US 1,046건 적체), 결산 진입 봉이 '신호 다음 봉'이 아니라
  // 한 봉 뒤로 밀려 라벨 통계가 왜곡된다.
  const lastCandle = candles.length ? candles[candles.length - 1] : null;
  const lastCandleMs = lastCandle ? candleTimestampMs(lastCandle.ts ?? lastCandle.time ?? null) : null;
  const barAt = typeof card.observedAt === 'string' && card.observedAt
    ? card.observedAt
    : lastCandleMs != null
      ? new Date(lastCandleMs).toISOString()
      : new Date(nowMs).toISOString();

  // 13인 연구위원회 — 실제 카드 값만으로 의견 제출·상호 반박·합의 판정을 수행한다.
  let committee: AgentCommitteeResult | null = null;
  try {
    committee = evaluateAgentCommittee({
      lane,
      timeframe,
      direction,
      pass: result.pass,
      reasons: result.reasons,
      htfScore: result.htf.score,
      htfUsed: result.htf.used,
      costBps: result.cost.totalBps,
      minTargetPct: result.minTargetPct,
      targetPct: result.targetPct,
      costMultiple: result.costMultiple,
      qualityScore: result.qualityScore,
      mlProbability: result.mlProbability,
      mlFilterActive: Boolean(input.learnedFilter),
      metrics: result.metrics,
      score: Number.isFinite(card.score) ? card.score : null,
      confidence: Number.isFinite(card.confidence) ? card.confidence : null,
      riskScore: card.riskScore ?? null,
      dataState: card.dataState,
      dataQualityState: card.dataQuality?.state ?? null,
      dataQualityScore: card.dataQuality?.score ?? null,
      dataQualityIssues: (card.dataQuality?.issues ?? []).map((issue) => issue.message || issue.code),
      quantScore: card.quantScore ? {
        technical: card.quantScore.technical ?? 0,
        trend: card.quantScore.trend ?? 0,
        momentum: card.quantScore.momentum ?? 0,
        volume: card.quantScore.volume ?? 0,
        liquidity: card.quantScore.liquidity ?? 0,
        volatility: card.quantScore.volatility ?? 0,
        marketRegime: card.quantScore.marketRegime ?? 0,
        risk: card.quantScore.risk ?? 0,
      } : null,
      pricePlan: card.pricePlan ? {
        riskReward: card.pricePlan.riskReward ?? null,
        targetCount: card.pricePlan.targets?.length ?? 0,
        hasStop: Boolean(card.pricePlan.stopLoss && card.pricePlan.stopLoss > 0),
      } : null,
      evidence: card.evidence.map((item) => ({
        key: item.key, label: item.label, status: item.status, reasons: item.reasons,
      })),
      warnings: card.warnings,
      backtestStatus: card.backtestQuality?.status ?? null,
      nowMs,
    });
  } catch {
    committee = null;
  }
  // 2026-12-22 대표 지시: 신호검색기 판정은 AI 위원회가 아니라 계산식으로 한다.
  // 위원회는 참고 의견으로만 남기고, 판정(pass)·등급·강신호 자격을 바꾸지 않는다.
  const committeeBlocked = false;
  const effectivePass = result.pass;
  const committeeReason = result.pass && committee && committee.decision !== 'CONSENSUS_SUPPORT'
    ? `COMMITTEE: ${committee.chairNote}`
    : null;

  shadowRecord({
    lane, symbol: card.symbol, name: card.name, timeframe,
    direction, barAt, price, signalId: card.signalId,
    result, mlFilterActive: Boolean(input.learnedFilter), committee,
    orderflowImbalance: card.orderflowImbalance ?? null,
    stopPct: stopPctFrom(card, price, direction),
  });

  const horizon = describeStrategyHorizon({
    lane,
    timeframe,
    mode: card.strategyMode ?? null,
    edgeRule: result.edge.rule,
  });
  const summary: SignalQualitySummary = {
    pass: effectivePass,
    action: effectivePass ? 'ACTIONABLE' : 'WATCH',
    reasons: committeeReason ? [...result.reasons, committeeReason] : result.reasons,
    htfScore: result.htf.score,
    htfUsed: result.htf.used,
    htfNote: result.htf.note,
    costBps: result.cost.totalBps,
    costComponents: result.cost.components,
    minTargetPct: result.minTargetPct,
    targetPct: result.targetPct,
    costMultiple: result.costMultiple,
    qualityScore: result.qualityScore,
    volumeRatio: result.metrics.volumeRatio,
    orderflowImbalance: card.orderflowImbalance ?? null,
    mlProbability: result.mlProbability,
    mlFilterActive: Boolean(input.learnedFilter),
    evaluatedAt: new Date(nowMs).toISOString(),
    strategyMode: horizon.mode,
    horizonLabel: horizon.horizonLabel,
    horizonHours: horizon.horizonHours,
    horizonNote: horizon.note,
    horizonStats: horizon.stats ? { ...horizon.stats } : null,
    edgeRule: result.edge.rule,
    edgeConfirmed: result.edge.confirmed,
  };
  if (effectivePass) {
    // 대표 권한 위임(2026-12-23): 노이즈 필터 통과는 방향·HTF/검증 우위 규칙
    // (EDGE_CONFIRMED)·거래량·ATR·유동성·스프레드·비용 대비 목표폭·ML 필터까지
    // 모든 관문을 통과했다는 뜻이다. 그런데 등급은 별도 Quant 점수 문턱(78/74점)을
    // 기준으로 B로 남아, 통과한 카드도 포워드 관찰·모의매매 자격(S/A+강신호)에서
    // 탈락했다. 통과한 카드는 A·강신호 자격으로 승격해 실행 평면이 같은 기준을 쓴다.
    const promoted = card.signalGrade === 'S' || card.signalGrade === 'A'
      ? card
      : { ...card, signalGrade: 'A' as const, strongSignalEligible: true };
    return { ...promoted, signalQuality: summary, ...(committee ? { agentCommittee: committee } : {}) };
  }
  const reasons = (committeeBlocked && committeeReason ? [committeeReason] : result.reasons).slice(0, 6);
  const evidence = [
    ...card.evidence,
    {
      key: 'signal-noise-filter',
      label: '신호 노이즈 필터',
      status: 'not_matched' as const,
      source: 'signal-noise-filter-v1',
      observedAt: card.observedAt,
      reasons,
    },
  ];
  const downgrade = card.signalGrade === 'S' || card.signalGrade === 'A';
  return {
    ...card,
    strongSignalEligible: false,
    signalState: downgrade ? 'CANDIDATE' : card.signalState,
    signalGrade: downgrade ? 'B' : card.signalGrade,
    warnings: [...new Set([
      ...card.warnings,
      ...reasons.map((reason) => `${committeeBlocked && reason.startsWith('COMMITTEE:') ? 'COMMITTEE' : 'NOISE_FILTER'}: ${reason.replace(/^COMMITTEE:\s*/u, '')}`),
    ])],
    evidence,
    notMatched: [...new Set([...card.notMatched, '신호 노이즈 필터'])],
    signalQuality: summary,
    ...(committee ? { agentCommittee: committee } : {}),
  };
}

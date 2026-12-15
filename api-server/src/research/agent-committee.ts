/**
 * 13인 연구위원회 — 후보 1개에 대해 13개 에이전트가 근거 기반 의견을 내고,
 * 서로 반박(반박 기각/수용)한 뒤 합의 점수와 판정을 낸다.
 *
 * 원칙(정직성):
 *  - 모든 의견은 카드·노이즈 필터에 이미 존재하는 실제 값에서만 만든다(지어낸 수치·문장 금지).
 *  - 값이 없으면 NEUTRAL(기권·근거 없음)로 남기고 억지로 찬성/반대를 만들지 않는다.
 *  - 위원회는 규칙·비용·품질 필터를 뒤집을 수 없다. 통과 카드를 더 낮추는 방향으로만 작동한다.
 *  - 주문 지시 아님. 수익 예측·보장 아님.
 */
import type { SignalDirection, SignalLane } from './signal-quality';

export const COMMITTEE_VERSION = 'committee-v1';
export const COMMITTEE_AGENT_COUNT = 13;

export type CommitteeStance = 'SUPPORT' | 'OPPOSE' | 'NEUTRAL';
export type CommitteeDecision = 'CONSENSUS_SUPPORT' | 'CONTESTED' | 'DISSENT' | 'BLOCK';

export type CommitteeAgentId =
  | 'market' | 'kr' | 'us' | 'spot' | 'futures'
  | 'chart' | 'news' | 'disclosure' | 'event'
  | 'ml' | 'strategy' | 'risk' | 'quality';

export interface CommitteeOpinion {
  agentId: CommitteeAgentId;
  name: string;
  stance: CommitteeStance;
  confidence: number;
  weight: number;
  claim: string;
  hardVeto?: boolean;
}

export interface CommitteeRebuttal {
  from: CommitteeAgentId;
  fromName: string;
  to: CommitteeAgentId;
  toName: string;
  accepted: boolean;
  text: string;
}

export interface AgentCommitteeResult {
  version: typeof COMMITTEE_VERSION;
  evaluatedAt: string;
  direction: SignalDirection;
  agentsTotal: number;
  support: number;
  oppose: number;
  neutral: number;
  consensusScore: number;
  decision: CommitteeDecision;
  chairNote: string;
  hardVetoReasons: string[];
  opinions: CommitteeOpinion[];
  rebuttals: CommitteeRebuttal[];
  note: string;
}

export interface CommitteeInput {
  lane: SignalLane;
  timeframe: string;
  direction: SignalDirection;
  pass: boolean;
  reasons: readonly string[];
  htfScore: number;
  htfUsed: readonly string[];
  costBps: number;
  minTargetPct: number;
  targetPct: number | null;
  costMultiple: number | null;
  qualityScore: number;
  mlProbability: number | null;
  mlFilterActive: boolean;
  metrics: {
    volumeRatio: number | null;
    atrPct: number | null;
    tradingValue: number | null;
    spreadPercent: number | null;
    closedBars: number;
  };
  score: number | null;
  confidence: number | null;
  riskScore: number | null;
  dataState: string;
  dataQualityState: string | null;
  dataQualityScore: number | null;
  dataQualityIssues: readonly string[];
  quantScore: {
    technical: number; trend: number; momentum: number; volume: number;
    liquidity: number; volatility: number; marketRegime: number; risk: number;
  } | null;
  pricePlan: { riskReward: number | null; targetCount: number; hasStop: boolean } | null;
  evidence: ReadonlyArray<{ key: string; label?: string; status?: string; reasons?: readonly string[] }>;
  warnings: readonly string[];
  backtestStatus: string | null;
  nowMs: number;
}

const AGENT_NAMES: Record<CommitteeAgentId, string> = {
  market: '시황·거시 에이전트',
  kr: '국내주식 에이전트',
  us: '해외주식 에이전트',
  spot: '코인현물 에이전트',
  futures: '코인선물 에이전트',
  chart: '차트분석 에이전트',
  news: '뉴스 에이전트',
  disclosure: '공시 에이전트',
  event: '이벤트 감시 에이전트',
  ml: '머신러닝 에이전트',
  strategy: '전략 에이전트',
  risk: '리스크·자금관리 에이전트',
  quality: '데이터 품질 에이전트',
};

const WEIGHTS: Record<CommitteeAgentId, number> = {
  market: 1.2, kr: 0.8, us: 0.8, spot: 0.8, futures: 0.8,
  chart: 1.1, news: 0.7, disclosure: 0.8, event: 0.75,
  ml: 1.2, strategy: 1.0, risk: 1.3, quality: 1.1,
};

function clamp(value: number, max = 0.95): number {
  if (!Number.isFinite(value)) return 0.3;
  return Math.round(Math.min(max, Math.max(0.05, value)) * 100) / 100;
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function opinion(agentId: CommitteeAgentId, stance: CommitteeStance, confidence: number, claim: string, hardVeto = false): CommitteeOpinion {
  return {
    agentId,
    name: AGENT_NAMES[agentId],
    stance,
    confidence: clamp(confidence),
    weight: WEIGHTS[agentId],
    claim: claim.slice(0, 120),
    ...(hardVeto ? { hardVeto: true } : {}),
  };
}

function laneDesk(agentId: CommitteeAgentId, targetLane: SignalLane, input: CommitteeInput): CommitteeOpinion {
  if (input.lane !== targetLane) return opinion(agentId, 'NEUTRAL', 0.1, `${targetLane} 후보가 아니어서 해당 없음.`);
  if (input.direction === 'NEUTRAL') return opinion(agentId, 'NEUTRAL', 0.3, '방향 신호가 없어 시장 관점 판단을 보류합니다.');
  if (input.targetPct == null) return opinion(agentId, 'NEUTRAL', 0.3, '목표가가 없어 비용 대비 기대폭을 확인할 수 없습니다.');
  if (input.costMultiple != null && input.costMultiple >= 3) {
    const tradeValueText = input.metrics.tradingValue != null
      ? ` · 거래대금 ${Math.round(input.metrics.tradingValue).toLocaleString('en-US')}`
      : '';
    return opinion(agentId, 'SUPPORT', 0.55 + Math.min(0.3, (input.costMultiple - 3) * 0.05),
      `목표폭 ${round(input.targetPct, 2)}% ≥ 왕복비용×3(${round(input.minTargetPct, 2)}%, ${input.costBps}bp)${tradeValueText}`);
  }
  return opinion(agentId, 'OPPOSE', 0.8,
    `목표폭 ${round(input.targetPct, 2)}%가 왕복비용×3(${round(input.minTargetPct, 2)}%, ${input.costBps}bp)에 못 미칩니다.`);
}

function findEvidence(input: CommitteeInput, matchers: readonly string[]) {
  return input.evidence.filter((item) => {
    const key = `${item.key ?? ''} ${item.label ?? ''}`.toLowerCase();
    return matchers.some((matcher) => key.includes(matcher));
  });
}

const CRITICAL_KEYWORDS = ['상장폐지', '거래정지', '유상증자', '전환사채', '희석', '감사의견', '계속기업', '횡령', '배임', 'delist', 'halt', 'manipulation'];
const DISCLOSURE_RISK = ['유상증자', '전환사채', 'cb', 'bw', '희석', '감사의견', '계속기업', '거래정지', '상장폐지', '소송', '횡령', '배임'];

function fundingPct(input: CommitteeInput): number | null {
  const rows = findEvidence(input, ['funding-open-interest']);
  for (const row of rows) {
    for (const reason of row.reasons ?? []) {
      const match = String(reason).match(/펀딩비\s*(-?\d+(?:\.\d+)?)\s*%/u);
      if (match) {
        const value = Number(match[1]);
        if (Number.isFinite(value)) return value;
      }
    }
  }
  return null;
}

export function evaluateAgentCommittee(input: CommitteeInput): AgentCommitteeResult {
  const signedHtf = input.direction === 'SHORT' ? -input.htfScore : input.direction === 'LONG' ? input.htfScore : 0;
  const opinions: CommitteeOpinion[] = [];

  // 1. 시황·거시
  if (input.direction === 'NEUTRAL') {
    opinions.push(opinion('market', 'NEUTRAL', 0.3, '방향 신호가 없습니다.'));
  } else if (input.htfUsed.length < 2 || !Number.isFinite(input.htfScore)) {
    opinions.push(opinion('market', 'NEUTRAL', 0.2, '상위 시간봉 근거가 2개 미만이라 거시 정렬을 판정하지 않습니다.'));
  } else if (signedHtf >= 0.25) {
    opinions.push(opinion('market', 'SUPPORT', 0.5 + Math.min(0.4, signedHtf * 0.4),
      `상위 ${input.htfUsed.join('·')} 정렬 통과(방향 기준 ${signedHtf >= 0 ? '+' : ''}${round(signedHtf, 2)}).`));
  } else if (signedHtf <= -0.25) {
    opinions.push(opinion('market', 'OPPOSE', 0.5 + Math.min(0.4, Math.abs(signedHtf) * 0.4),
      `상위 ${input.htfUsed.join('·')} 추세가 진입 방향과 역행합니다(${round(signedHtf, 2)}).`));
  } else {
    opinions.push(opinion('market', 'NEUTRAL', 0.4, `상위 시간봉 추세 혼조(${round(signedHtf, 2)}).`));
  }

  // 2~5. 시장별 데스크
  opinions.push(laneDesk('kr', 'KR', input));
  opinions.push(laneDesk('us', 'US', input));
  opinions.push(laneDesk('spot', 'SPOT', input));
  const futuresDesk = laneDesk('futures', 'FUTURES', input);
  if (futuresDesk.stance === 'SUPPORT' && input.metrics.atrPct != null && input.metrics.atrPct > 5) {
    opinions.push(opinion('futures', 'OPPOSE', 0.6,
      `선물 레버리지 구간에서 ATR ${round(input.metrics.atrPct, 2)}%는 변동성 과다입니다.`));
  } else {
    opinions.push(futuresDesk);
  }

  // 6. 차트분석
  const quant = input.quantScore;
  if (quant) {
    const avg = (quant.technical + quant.trend + quant.momentum) / 3;
    if (quant.trend >= 50 || (quant.technical >= 60 && quant.momentum >= 50)) {
      opinions.push(opinion('chart', 'SUPPORT', 0.5 + Math.min(0.35, avg / 200),
        `Quant 추세 ${round(quant.trend, 0)} · 기술 ${round(quant.technical, 0)} · 모멘텀 ${round(quant.momentum, 0)}.`));
    } else if (quant.trend < 25 && quant.technical < 45) {
      opinions.push(opinion('chart', 'OPPOSE', 0.7,
        `Quant 추세 ${round(quant.trend, 0)} · 기술 ${round(quant.technical, 0)}로 차트 근거가 약합니다.`));
    } else {
      opinions.push(opinion('chart', 'NEUTRAL', 0.45,
        `Quant 지표 혼조(추세 ${round(quant.trend, 0)} · 기술 ${round(quant.technical, 0)} · 모멘텀 ${round(quant.momentum, 0)}).`));
    }
  } else {
    opinions.push(opinion('chart', 'NEUTRAL', 0.25, '차트 Quant 점수가 없어 판단을 보류합니다.'));
  }

  // 7. 뉴스
  const newsRows = findEvidence(input, ['news', '뉴스']);
  if (!newsRows.length) {
    opinions.push(opinion('news', 'NEUTRAL', 0.15, '뉴스 근거가 수집되지 않아 판단하지 않습니다.'));
  } else {
    const matchedNews = newsRows.filter((row) => row.status === 'matched');
    const riskNews = newsRows.filter((row) => row.status === 'not_matched');
    if (riskNews.length && !matchedNews.length) {
      opinions.push(opinion('news', 'OPPOSE', 0.6, `뉴스 주의 신호: ${String(riskNews[0].reasons?.[0] ?? riskNews[0].key).slice(0, 80)}`));
    } else if (matchedNews.length) {
      opinions.push(opinion('news', 'SUPPORT', 0.55, `뉴스 근거 확인: ${String(matchedNews[0].reasons?.[0] ?? matchedNews[0].key).slice(0, 80)}`));
    } else {
      opinions.push(opinion('news', 'NEUTRAL', 0.35, '뉴스 근거 상태를 판정하지 못했습니다.'));
    }
  }

  // 8. 공시
  const disclosureRows = findEvidence(input, ['disclos', '공시', 'dart', 'filing', 'sec-']);
  if (!disclosureRows.length) {
    opinions.push(opinion('disclosure', 'NEUTRAL', 0.15, '공시 근거가 수집되지 않아 판단하지 않습니다.'));
  } else {
    const texts = disclosureRows.flatMap((row) => [String(row.key ?? ''), ...(row.reasons ?? []).map(String)]).join(' ').toLowerCase();
    const risky = DISCLOSURE_RISK.find((keyword) => texts.includes(keyword));
    if (risky) {
      opinions.push(opinion('disclosure', 'OPPOSE', 0.85, `공시 위험 키워드 감지(${risky}).`));
    } else if (disclosureRows.some((row) => row.status === 'matched')) {
      opinions.push(opinion('disclosure', 'SUPPORT', 0.55, `공시 근거 확인: ${String(disclosureRows[0].reasons?.[0] ?? disclosureRows[0].label ?? '공시').slice(0, 80)}`));
    } else {
      opinions.push(opinion('disclosure', 'NEUTRAL', 0.35, '공시 근거 상태를 판정하지 못했습니다.'));
    }
  }

  // 9. 이벤트 감시
  const funding = fundingPct(input);
  const warningText = input.warnings.join(' ').toLowerCase();
  const critical = CRITICAL_KEYWORDS.find((keyword) => warningText.includes(keyword.toLowerCase()));
  if (critical) {
    opinions.push(opinion('event', 'OPPOSE', 0.9, `긴급 이벤트 키워드 감지(${critical}).`));
  } else if (input.lane === 'FUTURES' && funding != null && Math.abs(funding) >= 0.05) {
    opinions.push(opinion('event', 'OPPOSE', 0.7, `펀딩비 ${funding}% 극단 구간 — 추격 진입 위험.`));
  } else if (input.pass) {
    opinions.push(opinion('event', 'SUPPORT', 0.5, '긴급 이벤트·펀딩 극단 신호가 없습니다.'));
  } else {
    opinions.push(opinion('event', 'NEUTRAL', 0.35, '긴급 이벤트 신호는 없습니다(규칙 미통과 사유는 다른 위원 소관).'));
  }

  // 10. 머신러닝
  if (input.mlFilterActive && input.mlProbability != null) {
    const pct = Math.round(input.mlProbability * 100);
    if (input.mlProbability >= 0.55) {
      opinions.push(opinion('ml', 'SUPPORT', 0.5 + Math.min(0.4, (input.mlProbability - 0.55) * 1.5),
        `게이트 통과 학습 필터 확률 ${pct}% (기준 55%).`));
    } else {
      opinions.push(opinion('ml', 'OPPOSE', 0.55 + Math.min(0.35, (0.55 - input.mlProbability) * 1.2),
        `게이트 통과 학습 필터 확률 ${pct}% < 기준 55%.`));
    }
  } else {
    const backtest = input.backtestStatus && input.backtestStatus !== 'missing' ? ` · 백테스트 상태 ${input.backtestStatus}` : '';
    opinions.push(opinion('ml', 'NEUTRAL', 0.2, `활성 학습 필터가 없습니다(표본 축적 중)${backtest}.`));
  }

  // 11. 전략
  if (!input.pass) {
    opinions.push(opinion('strategy', 'OPPOSE', 0.85,
      `규칙 필터 미통과: ${String(input.reasons[0] ?? '사유 미확인').slice(0, 90)}`));
  } else if (input.qualityScore >= 60 && (input.score ?? 0) >= 55) {
    opinions.push(opinion('strategy', 'SUPPORT', 0.55 + Math.min(0.3, (input.qualityScore - 60) / 100),
      `규칙 필터 통과(품질 ${input.qualityScore}, 신호점수 ${round(input.score ?? 0, 1)}).`));
  } else {
    opinions.push(opinion('strategy', 'NEUTRAL', 0.45, `규칙은 통과했지만 품질/점수가 중간(${input.qualityScore}).`));
  }

  // 12. 리스크·자금관리
  if (input.dataState !== 'complete') {
    opinions.push(opinion('risk', 'OPPOSE', 0.9, `데이터 상태가 ${input.dataState}라 신규 진입 위험을 통제합니다.`, true));
  } else if (input.riskScore != null && input.riskScore >= 80) {
    opinions.push(opinion('risk', 'OPPOSE', 0.95, `위험 점수 ${input.riskScore} ≥ 80.`, true));
  } else if (input.riskScore != null && input.riskScore >= 60) {
    opinions.push(opinion('risk', 'OPPOSE', 0.75, `위험 점수 ${input.riskScore} ≥ 60.`));
  } else if (input.metrics.spreadPercent != null && input.metrics.spreadPercent > 0.4) {
    opinions.push(opinion('risk', 'OPPOSE', 0.7, `스프레드 ${input.metrics.spreadPercent}% 과다.`));
  } else if (input.metrics.atrPct != null && input.metrics.atrPct > 6) {
    opinions.push(opinion('risk', 'OPPOSE', 0.65, `ATR ${input.metrics.atrPct}% 변동성 과다.`));
  } else if (input.pass && (input.riskScore == null || input.riskScore <= 45) && (input.costMultiple ?? 0) >= 3) {
    opinions.push(opinion('risk', 'SUPPORT', 0.7,
      `위험 점수 ${input.riskScore ?? '미확인'} · 비용 배수 ${input.costMultiple}배로 허용 범위입니다.`));
  } else {
    opinions.push(opinion('risk', 'NEUTRAL', 0.4, `위험 점수 ${input.riskScore ?? '미확인'} 중간 구간.`));
  }

  // 13. 데이터 품질
  if (input.dataState !== 'complete' || (input.dataQualityState != null && input.dataQualityState !== 'TRUSTED')) {
    const detail = input.dataQualityIssues[0] ?? `상태 ${input.dataQualityState ?? '미확인'}/${input.dataState}`;
    opinions.push(opinion('quality', 'OPPOSE', 0.95, `데이터 품질 신뢰 불가: ${String(detail).slice(0, 90)}`, true));
  } else if (input.dataQualityState == null) {
    opinions.push(opinion('quality', 'NEUTRAL', 0.35, '데이터 품질 상태가 제공되지 않아 확인을 보류합니다.'));
  } else if (input.dataQualityScore != null && input.dataQualityScore < 80) {
    opinions.push(opinion('quality', 'OPPOSE', 0.7, `품질 점수 ${input.dataQualityScore} < 80.`));
  } else if (input.metrics.spreadPercent != null && input.metrics.spreadPercent > 0.5) {
    opinions.push(opinion('quality', 'OPPOSE', 0.85, `스프레드 ${input.metrics.spreadPercent}% > 0.5%.`, true));
  } else {
    const spread = input.metrics.spreadPercent != null ? ` · 스프레드 ${input.metrics.spreadPercent}%` : '';
    opinions.push(opinion('quality', 'SUPPORT', 0.65, `데이터 품질 ${input.dataQualityState}(${input.dataQualityScore ?? '—'})${spread}.`));
  }

  // --- 반박 라운드: 찬성 상위 2 vs 반대 상위 2 -------------------------
  const adjustments = new Map<CommitteeAgentId, number>();
  const rebuttals: CommitteeRebuttal[] = [];
  const byStrength = (list: CommitteeOpinion[]) => list
    .slice()
    .sort((a, b) => b.weight * b.confidence - a.weight * a.confidence);
  const supporters = byStrength(opinions.filter((item) => item.stance === 'SUPPORT'));
  const opposers = byStrength(opinions.filter((item) => item.stance === 'OPPOSE'));

  const supportRebuttal = (from: CommitteeOpinion, to: CommitteeOpinion): { accepted: boolean; text: string } => {
    if (to.agentId === 'strategy' && input.pass) {
      return { accepted: true, text: '규칙 필터를 통과했는데 미통과로 본 것은 모순입니다.' };
    }
    if (to.agentId === 'risk' && !to.hardVeto && (input.riskScore ?? 99) < 50 && (input.costMultiple ?? 0) >= 3) {
      return { accepted: true, text: `위험 점수 ${input.riskScore} · 비용 배수 ${input.costMultiple}배로 위험 반대 논거가 약합니다.` };
    }
    if (to.agentId === 'chart' && signedHtf >= 0.5 && (input.quantScore?.technical ?? 0) >= 40) {
      return { accepted: true, text: `상위 추세 정렬(${round(signedHtf, 2)})과 기술 점수가 단기 혼조를 상쇄합니다.` };
    }
    if (to.agentId === 'event' && !to.hardVeto && input.pass) {
      return { accepted: true, text: '긴급 이벤트 키워드 없이 규칙을 통과했습니다.' };
    }
    if (to.hardVeto) return { accepted: false, text: '하드 게이트(품질·데이터·위험) 반대는 반박 대상이 아닙니다.' };
    if (to.agentId === 'market' && signedHtf <= -0.25) {
      return { accepted: false, text: '상위 시간봉 역행은 단기 근거로 뒤집을 수 없습니다.' };
    }
    if (to.agentId === 'ml' && input.mlFilterActive) {
      return { accepted: false, text: '게이트를 통과한 학습 필터 판단은 검증 없이 뒤집지 않습니다.' };
    }
    return { accepted: false, text: '반박을 뒷받침하는 정량 근거가 부족합니다.' };
  };

  const opposeRebuttal = (from: CommitteeOpinion, to: CommitteeOpinion): { accepted: boolean; text: string } => {
    if (from.hardVeto) return { accepted: true, text: `하드 게이트(${from.claim})가 우선합니다.` };
    if (from.agentId === 'market' && signedHtf <= -0.5) {
      return { accepted: true, text: `상위 추세 역행(${round(signedHtf, 2)})이 우선합니다.` };
    }
    if (from.agentId === 'ml' && input.mlFilterActive && (input.mlProbability ?? 1) < 0.45) {
      return { accepted: true, text: `학습 필터 확률 ${Math.round((input.mlProbability ?? 0) * 100)}%가 낮습니다.` };
    }
    if (from.agentId === 'strategy' && !input.pass) {
      return { accepted: true, text: '규칙·비용 필터 미통과는 위원회가 뒤집을 수 없습니다.' };
    }
    if (from.agentId === 'risk' && ((input.riskScore ?? 0) >= 60 || (input.metrics.spreadPercent ?? 0) > 0.4)) {
      return { accepted: true, text: '위험·스프레드 수치가 반대 의견을 뒷받침합니다.' };
    }
    if (from.agentId === 'event' && critical) {
      return { accepted: true, text: `긴급 이벤트 키워드(${critical})가 확인됩니다.` };
    }
    return { accepted: false, text: '반박을 뒷받침하는 정량 근거가 부족합니다.' };
  };

  for (const supporter of supporters.slice(0, 2)) {
    for (const opposer of opposers.slice(0, 2)) {
      const verdict = supportRebuttal(supporter, opposer);
      rebuttals.push({
        from: supporter.agentId, fromName: supporter.name,
        to: opposer.agentId, toName: opposer.name,
        accepted: verdict.accepted,
        text: `${verdict.accepted ? '수용' : '기각'} — ${verdict.text}`,
      });
      if (verdict.accepted) adjustments.set(opposer.agentId, (adjustments.get(opposer.agentId) ?? 0) - 0.2);
    }
  }
  for (const opposer of opposers.slice(0, 2)) {
    for (const supporter of supporters.slice(0, 2)) {
      const verdict = opposeRebuttal(opposer, supporter);
      rebuttals.push({
        from: opposer.agentId, fromName: opposer.name,
        to: supporter.agentId, toName: supporter.name,
        accepted: verdict.accepted,
        text: `${verdict.accepted ? '수용' : '기각'} — ${verdict.text}`,
      });
      if (verdict.accepted) adjustments.set(supporter.agentId, (adjustments.get(supporter.agentId) ?? 0) - 0.2);
    }
  }
  if (supporters.length && opposers.length && rebuttals.length === 0) {
    rebuttals.push({
      from: supporters[0].agentId, fromName: supporters[0].name,
      to: opposers[0].agentId, toName: opposers[0].name,
      accepted: false, text: '기각 — 정량 반박 근거 없음.',
    });
  }

  const adjusted = opinions.map((item) => {
    const delta = adjustments.get(item.agentId) ?? 0;
    if (!delta) return item;
    return { ...item, confidence: clamp(item.confidence + delta) };
  });

  let support = 0;
  let oppose = 0;
  let neutral = 0;
  let supportWeight = 0;
  let opposeWeight = 0;
  const hardVetoReasons: string[] = [];
  for (const item of adjusted) {
    if (item.stance === 'SUPPORT') {
      support += 1;
      supportWeight += item.weight * item.confidence;
    } else if (item.stance === 'OPPOSE') {
      oppose += 1;
      opposeWeight += item.weight * item.confidence;
      if (item.hardVeto && item.confidence >= 0.5) hardVetoReasons.push(item.claim);
    } else {
      neutral += 1;
    }
  }
  const active = supportWeight + opposeWeight;
  const consensusScore = active > 0 ? round((supportWeight - opposeWeight) / active, 3) : 0;

  let decision: CommitteeDecision;
  let chairNote: string;
  if (input.direction === 'NEUTRAL') {
    decision = 'BLOCK';
    chairNote = '방향 신호가 없어 신규 진입 판단을 보류합니다.';
  } else if (!input.pass) {
    decision = 'BLOCK';
    chairNote = `규칙·비용 필터 미통과: ${String(input.reasons[0] ?? '사유 미확인').slice(0, 90)}. 위원회는 이 게이트를 뒤집지 않습니다.`;
  } else if (hardVetoReasons.length) {
    decision = 'BLOCK';
    chairNote = `하드 게이트 반대: ${hardVetoReasons[0]}`;
  } else if (consensusScore >= 0.25 && support >= 3) {
    decision = 'CONSENSUS_SUPPORT';
    chairNote = `찬성 ${support} · 반대 ${oppose} · 중립 ${neutral}, 합의 ${(consensusScore * 100).toFixed(0)}% — 규칙·비용·상위추세·위험 모두 통과.`;
  } else if (consensusScore <= -0.25) {
    decision = 'DISSENT';
    chairNote = `반대 우세(${support} 대 ${oppose}), 합의 ${(consensusScore * 100).toFixed(0)}%. 신규 진입을 보류합니다.`;
  } else {
    decision = 'CONTESTED';
    chairNote = `의견이 갈립니다(찬성 ${support} · 반대 ${oppose} · 중립 ${neutral}, 합의 ${(consensusScore * 100).toFixed(0)}%). 합의 기준(25%) 미달로 보류합니다.`;
  }

  return {
    version: COMMITTEE_VERSION,
    evaluatedAt: new Date(input.nowMs).toISOString(),
    direction: input.direction,
    agentsTotal: opinions.length,
    support,
    oppose,
    neutral,
    consensusScore,
    decision,
    chairNote,
    hardVetoReasons,
    opinions: adjusted,
    rebuttals,
    note: '13인 규칙 기반 연구위원회 의견입니다. 주문 지시·수익 보장 아님.',
  };
}

/**
 * 코인선물 AI 에이전트 13명 판정 파이프라인.
 *
 * 1단계 애널리스트 4명(묶음 1콜): TARO(기술) · DIANA(기본) · NOVA(뉴스) · VIBE(센티먼트)
 * 2단계 리서치 토론(순차): BULL → BEAR → BULL 재반박
 * 3단계 ACE 1차 판정: BUY/SELL/HOLD + 확신도 + 진입가/손절가/목표가/무효화 레벨
 * 4단계 리스크 위원회 3명(묶음 1콜): RISKY · SAFE · NEUTRAL
 * 5단계 PM 최종 승인: 승인/수정승인/기각
 *
 * 호출 수: 묶음 호출로 12콜 → 5콜(분석가 1 + 토론 묶음 1 + ACE 1 + 리스크 1 + PM 1).
 * 묶음 응답에서 빠진 자리가 있어도 개별 재호출하지 않는다(무료 AI 호출 절약).
 *
 * 원칙:
 *  - 모든 판정은 JSON으로 저장(agent_pipeline_runs)되고 근거를 추적할 수 있어야 한다.
 *  - 타임아웃(10초)·전송 실패는 규칙 지표 폴백으로 진행한다(시스템 정지 금지).
 *  - 응답 스키마 위반은 신호 거부(안전 측).
 *  - 확신도 70% 미만·PM 기각·TTL(완료 후 5분) 경과 신호는 주문 금지.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { loadWebGridAiCooldown, saveWebGridAiCooldown, webGridAiCooldown } from './futures-web-grid-ai-cooldown';
import { recordWebGridAiAttempt } from './futures-web-grid-ai-usage';
import { callPaidAiFallback } from './futures-web-grid-paid-ai-fallback';
import { webGridDataDir } from './futures-web-grid-store';
import { normalizeGridType, type WebGridSide, type WebGridType } from './futures-web-grid-engine';

export const PIPELINE_MODEL_TIMEOUT_MS = 10_000;
export const PIPELINE_MIN_CONFIDENCE = 70;
export const PIPELINE_SIGNAL_TTL_MS = 5 * 60_000;
// 무료 AI 한도 보호: 하루 전체 파이프라인 실행 상한(7콜 × 300 = 2,100콜/일 이하).
// 거미줄 엔진이 70%를 쓰고 나머지 30%는 4시장 진입 게이트용으로 남긴다.
// 대표 지시(2026-12-19): 무료 한도 보호 상한이 낮아 오후에 파이프라인이 멈추면 새 포지션 진입이
// 하루 종일 막힌다. 상한을 올리되 제공자 쿨다운(일일 429도 15분)으로 실제 호출량은 스스로 조절된다.
// 대표 지시(2026-12-19): 24/7 자동매매 — 보유 0일 때 60초 간격으로 돌아도 하루(1440회)를 덮도록 상한을 올린다.
// 실제 호출량은 무료 AI 제공자 429 쿨다운(15분)이 스스로 조절한다. 런타임은 70%(1470)만 쓰고 30%는 4시장 게이트용으로 남긴다.
// 2026-12-20 대표 지시: 무료 AI 응답이 하루 중간에 끊기지 않도록 상한을 낮춘다.
// 무료 제공자(Groq 일일 토큰 TPD·Gemini 일일 요청 RPD)를 24시간 버티게 쓰도록
// 런타임은 하루 252회(약 10회/시간)만 실행한다. 자세한 간격은 런타임에서 조절.
export const PIPELINE_MAX_RUNS_PER_DAY = 360;

export type PipelineAgentName =
  | 'taro' | 'diana' | 'nova' | 'vibe'
  | 'analysts'
  | 'bull' | 'bear' | 'bull2'
  | 'ace'
  | 'risky' | 'safe' | 'neutral'
  | 'risk_group'
  | 'pm';

/** 묶음 응답(분석가 4명·토론 3턴·리스크 3명)은 출력 토큰 한도를 더 준다. */
const BUNDLE_AGENTS: PipelineAgentName[] = ['analysts', 'bull', 'risk_group'];
/** 토론·묶음 분석은 Groq 우선으로 돌려 Gemini 쿼터를 ACE·PM 에 아껴 둔다. */
const GROQ_FIRST_AGENTS: PipelineAgentName[] = ['bull', 'analysts', 'risk_group'];

/** 저장 레코드(agent_pipeline_runs) — 명세의 컬럼을 그대로 쓴다. */
export type AgentPipelineRun = {
  id: string;
  symbol: string;
  created_at: string;
  taro_json: unknown;
  diana_json: unknown;
  nova_json: unknown;
  vibe_json: unknown;
  bull_json: unknown;
  bear_json: unknown;
  bull2_json?: unknown;
  ace_json: unknown;
  risky_json: unknown;
  safe_json: unknown;
  neutral_json: unknown;
  pm_json: unknown;
  final_decision: 'BUY' | 'SELL' | 'HOLD';
  confidence: number | null;
  entry_price: number | null;
  stop_loss: number | null;
  take_profit: number | null;
  rationale: string;
  status: 'signal' | 'rejected_schema' | 'fallback_rule' | 'hold' | 'expired' | 'ai_failed_fallback';
  completed_at: string;
  /** 신호 유효시간(완료 + 5분) */
  expires_at: string;
  source: 'ai_pipeline' | 'rule_fallback';
  invalidation_level?: number | null;
  /** AI가 확인한 그리드 유형(상승형 up / 횡보형 sideways / 하락형 down) */
  grid_type?: WebGridType | null;
  /** 판단 시점의 구조화된 시장 스냅샷(학습 데이터용, 추가 필드) */
  market_context?: {
    price: number;
    atrPct: number | null;
    change24hPct: number | null;
    indicators: AgentContext['indicators'];
    sentiment: AgentContext['sentiment'];
    newsCount: number;
  } | null;
};

export type AgentContext = {
  symbol: string;
  price: number;
  atrPct: number | null;
  change24hPct: number | null;
  /** 계산된 기술 지표 요약(없으면 null 필드) */
  indicators: {
    ema20: number | null;
    ema60: number | null;
    rsi14: number | null;
    macdHistogram: number | null;
    atrPct: number | null;
    trend: 'up' | 'down' | 'flat' | null;
    high52w: number | null;
    low52w: number | null;
    /** 볼린저밴드(20, 2σ) — %B(0=하단·1=상단)와 밴드폭(%). 20봉 미만이면 null. */
    bollinger20?: { upper: number; middle: number; lower: number; percentB: number; widthPct: number } | null;
  };
  /** 기본적 데이터(시총·거래대금·공급량). 제공처가 없으면 null — 지어내지 않는다. */
  fundamentals: { marketCapUsd: number | null; volume24hUsd: number | null; circulatingSupply: number | null } | null;
  news: { title: string; source: string; publishedAt: string }[];
  sentiment: { fearGreedIndex: number | null; label: string | null };
  /** 같은 종목 과거 판정 회고 — 자기 보정용 */
  pastReview: { decisions: string; priceSinceDecisionPct: number | null } | null;
  ruleFallback: { side: WebGridSide; reason: string } | null;
  /** 상위 시간봉(1H·4H) 추세 방향(EMA20/50). 없으면 null. */
  htfTrend?: { h1: WebGridSide | null; h4: WebGridSide | null } | null;
  /** 수급·포지셔닝(Bitget 공개 티커: 최우선 호가 잔량 불균형·펀딩·미결제약정). 없으면 null. */
  orderflow?: {
    bidAskImbalance: number | null;
    bidSize: number | null;
    askSize: number | null;
    fundingRate: number | null;
    openInterest: number | null;
  } | null;
};

type AiCallResult = { ok: true; text: string; provider: string } | { ok: false; error: string; timedOut: boolean; rateLimited: boolean };
export type PipelineAiCaller = (input: { agent: PipelineAgentName; system: string; user: string; timeoutMs: number }) => Promise<AiCallResult>;

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** 품질 필터(진입 손익비 최소 1.5)와 같은 기준. AI 모델이 대칭 목표가(1:1)를 내도 신호가 영구 차단되지 않게 목표가를 정규화한다. */
export const PIPELINE_MIN_RISK_REWARD_RATIO = 1.5;
export function projectMinimumRiskRewardLevel(input: {
  side: WebGridSide;
  entry: number | null | undefined;
  stopLoss: number | null | undefined;
  takeProfit: number | null | undefined;
  minRiskReward?: number;
}): number | null {
  const entry = Number(input.entry);
  const stopLoss = Number(input.stopLoss);
  const takeProfit = Number(input.takeProfit);
  if (!finite(entry) || !finite(stopLoss) || !finite(takeProfit) || entry <= 0 || stopLoss <= 0 || takeProfit <= 0) return null;
  const risk = Math.abs(entry - stopLoss);
  if (!(risk > 0)) return takeProfit;
  const min = input.minRiskReward ?? PIPELINE_MIN_RISK_REWARD_RATIO;
  const reward = Math.abs(takeProfit - entry);
  const directionOk = input.side === 'long' ? takeProfit > entry && stopLoss < entry : takeProfit < entry && stopLoss > entry;
  if (directionOk && reward / risk >= min - 1e-9) return takeProfit;
  // AI 가 제시한 진입가·손절가(리스크)는 그대로 두고, 목표가만 최소 손익비 기준으로 투영한다.
  // 엔진의 실제 청산은 설정된 트레일링 스톱이 담당하므로 목표가는 진입 품질 게이트 판정에만 쓰인다.
  return input.side === 'long' ? entry + risk * min : entry - risk * min;
}

function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  try { return JSON.parse(trimmed); } catch { /* 다음 시도 */ }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(trimmed.slice(start, end + 1)); } catch { return null; }
  }
  return null;
}

// 파이프라인은 매 실행마다 호출기를 새로 만든다. 쿨다운을 공유 모듈(보유 포지션 관리 AI와 동일 맵)에 둬야
// 429를 확인한 제공자/모델을 다음 실행에서도 건너뛰고, 한쪽의 성공/실패가 다른 쪽에도 즉시 반영된다.
const pipelineProviderCooldown = webGridAiCooldown;
loadWebGridAiCooldown();

/** 무료 한도가 모델별로 따로 있어, 사용 가능한 무료 모델을 순서대로 넓게 둔다(2026-12-19 /models 실측). */
export const PIPELINE_GEMINI_MODELS: readonly string[] = [
  // 2026-12-20 실측: gemini-2.5-flash-lite·2.5-flash 는 신규 키에 404(제공 종료) → 목록에서 제외
  'gemini-3.1-flash-lite', 'gemini-3-flash-preview',
  'gemini-3.5-flash-lite', 'gemini-3.5-flash',
  'gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash',
  // 2026-12-20 /models 실측 추가(무료 flash-lite·flash 계열만 — pro 계열은 제외해 과금 위험 차단)
  'gemini-3.1-flash-lite-preview', 'gemini-flash-lite-latest', 'gemini-flash-latest',
];
export const PIPELINE_GROQ_MODELS: readonly string[] = [
  'openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'openai/gpt-oss-safeguard-20b',
  'qwen/qwen3.8-27b', 'allam-2-7b',
];
// 2026-12-20 OpenRouter /models 실측(가격 0/0 · text 출력) 기준 무료 모델 목록.
// 내려간 옛 무료 모델(llama-3.3/qwen3-next/gemma-3)은 제거하고 현재 살아있는 무료 모델로 회전한다.
// 2026-12-20 실측 Cloudflare Workers AI(무료 1만 neurons/일) — @cf 모델 3종 정상 응답 확인.
// (URL 경로에 '@'와 '/'가 들어가므로 인코딩하지 않는다.)
export const PIPELINE_CLOUDFLARE_MODELS: readonly string[] = [
  '@cf/meta/llama-3.1-8b-instruct',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/mistralai/mistral-small-3.1-24b-instruct',
];
// 2026-12-21 무료 제공자 확장(대표 지시: API 한도/타임아웃 문제 해소).
// 키가 설정된 제공자만 사용된다. 모델명은 env(CEREBRAS_MODEL·MISTRAL_MODEL·GITHUB_MODELS_MODEL)로
// 우선 지정할 수 있고, 없으면 아래 목록을 순서대로 시도한다(404/400 모델은 건너뜀).
export const PIPELINE_CEREBRAS_MODELS: readonly string[] = [
  'gpt-oss-120b',
  'qwen-3-32b',
  'llama-3.3-70b',
];
export const PIPELINE_MISTRAL_MODELS: readonly string[] = [
  'mistral-small-latest',
  'open-mistral-nemo',
];
export const PIPELINE_GITHUB_MODELS: readonly string[] = [
  'openai/gpt-4o-mini',
  'meta/Llama-3.3-70B-Instruct',
];
export const PIPELINE_OPENROUTER_MODELS: readonly string[] = [
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'z-ai/glm-5.3:free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'recursive/flint-v1.1:free',
  'prime-intellect/intellect-4:free',
  'openrouter/free',
];

/** 지금 호출 가능한(키가 있고 쿨다운이 아닌) AI 제공자/모델이 하나라도 있는가. */
export function pipelineAiProviderAvailable(env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): boolean {
  const cooling = (key: string) => (pipelineProviderCooldown.get(key) ?? 0) > nowMs;
  const geminiKey = env.GEMINI_API_KEY?.trim() ?? '';
  if (geminiKey && !cooling('gemini')) {
    const models = [env.GEMINI_MODEL?.trim(), ...PIPELINE_GEMINI_MODELS].filter((v): v is string => Boolean(v));
    if (models.some((model) => !cooling(`gemini:${model}`))) return true;
  }
  const groqKey = env.GROQ_API_KEY?.trim() ?? '';
  if (groqKey && !cooling('groq')) {
    const models = [env.GROQ_MODEL?.trim(), ...PIPELINE_GROQ_MODELS].filter((v): v is string => Boolean(v));
    if (models.some((model) => !cooling(`groq:${model}`))) return true;
  }
  const openRouterKey = env.OPENROUTER_API_KEY?.trim() ?? '';
  if (openRouterKey && !cooling('openrouter')) {
    const models = [env.OPENROUTER_MODEL?.trim(), ...PIPELINE_OPENROUTER_MODELS].filter((v): v is string => Boolean(v));
    if (models.some((model) => !cooling(`openrouter:${model}`))) return true;
  }
  const cloudflareToken = env.CLOUDFLARE_API_TOKEN?.trim() ?? '';
  const cloudflareAccount = env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? '';
  if (cloudflareToken && cloudflareAccount && !cooling('cloudflare')) {
    const models = [env.CLOUDFLARE_MODEL?.trim(), ...PIPELINE_CLOUDFLARE_MODELS].filter((v): v is string => Boolean(v));
    if (models.some((model) => !cooling(`cloudflare:${model}`))) return true;
  }
  const cerebrasKey = env.CEREBRAS_API_KEY?.trim() ?? '';
  if (cerebrasKey && !cooling('cerebras')) {
    const models = [env.CEREBRAS_MODEL?.trim(), ...PIPELINE_CEREBRAS_MODELS].filter((v): v is string => Boolean(v));
    if (models.some((model) => !cooling(`cerebras:${model}`))) return true;
  }
  const mistralKey = env.MISTRAL_API_KEY?.trim() ?? '';
  if (mistralKey && !cooling('mistral')) {
    const models = [env.MISTRAL_MODEL?.trim(), ...PIPELINE_MISTRAL_MODELS].filter((v): v is string => Boolean(v));
    if (models.some((model) => !cooling(`mistral:${model}`))) return true;
  }
  const githubToken = env.GITHUB_MODELS_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || '';
  if (githubToken && !cooling('github')) {
    const models = [env.GITHUB_MODELS_MODEL?.trim(), ...PIPELINE_GITHUB_MODELS].filter((v): v is string => Boolean(v));
    if (models.some((model) => !cooling(`github:${model}`))) return true;
  }
  return false;
}

// 무료 호출 제한(RPM)을 넘지 않도록 호출 간격을 벌리고 순차로 보낸다.
const AI_PIPELINE_MIN_INTERVAL_MS = (() => {
  const parsed = Number(process.env.AI_PIPELINE_MIN_INTERVAL_MS);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 1_500;
})();
let aiPaceChain: Promise<void> = Promise.resolve();
let aiLastCallAt = 0;
function pacePipelineAiCall(): Promise<void> {
  const next = aiPaceChain.then(async () => {
    const waitMs = Math.max(0, aiLastCallAt + AI_PIPELINE_MIN_INTERVAL_MS - Date.now());
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    aiLastCallAt = Date.now();
  });
  aiPaceChain = next.catch(() => undefined);
  return next;
}

/** 응답 스트림이 멈춰 AbortController 가 무시돼도 호출이 영구 대기하지 않도록 하드 타임아웃을 건다. */
function withCallHardTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve(fallback); } }, ms);
    promise.then(
      (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } },
      () => { if (!settled) { settled = true; clearTimeout(timer); resolve(fallback); } },
    );
  });
}

/** 기본 Gemini(구글) 호출 — 실패 시 Groq 폴백. 두 경로 모두 10초 타임아웃. */
export function createDefaultPipelineAiCaller(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): PipelineAiCaller {
  const geminiKey = env.GEMINI_API_KEY?.trim() ?? '';
  // 2026-12-19 실측: 기본으로 쓰던 gemini-3.5-flash-lite 는 쿼터 소진(429),
  // gemini-3.1-flash-lite / gemini-3-flash-preview 는 정상 응답. 모델을 순서대로 시도한다.
  const geminiModels: string[] = [];
  const configuredGemini = env.GEMINI_MODEL?.trim();
  if (configuredGemini) geminiModels.push(configuredGemini);
  for (const candidate of PIPELINE_GEMINI_MODELS) {
    if (!geminiModels.includes(candidate)) geminiModels.push(candidate);
  }
  // 한도 초과(429)·모델 없음(404)을 확인한 프로바이더/모델은 잠시 건너뛴다(매 호출 재시도 낭비 방지).
  const cooldownUntil = pipelineProviderCooldown;
  const cooling = (key: string) => (cooldownUntil.get(key) ?? 0) > Date.now();
  const coolDown = (key: string, ms: number) => { cooldownUntil.set(key, Date.now() + ms); saveWebGridAiCooldown(); };
  // 대표 지시(2026-12-19): 일일 한도(429 daily)라고 해서 다음 UTC 자정까지 전 모델을 잠그면
  // 실제로는 다른 모델이 살아 있어도(운영 실측: gemini-3.1-flash-lite·groq 정상 응답) 파이프라인이
  // 하루 종일 AI 없이 돌아 진입이 멈춘다. 일일 한도도 15분만 쉬고 다시 확인한다.
  const rateLimitMs = (error: string) => error === 'RATE_LIMITED_DAILY'
    ? 15 * 60_000
    : 2 * 60_000;
  const groqKey = env.GROQ_API_KEY?.trim() ?? '';
  // 같은 키로도 모델별 무료 한도가 달라, 막힌 모델은 다음 무료 모델로 넘어간다.
  const groqModels: string[] = [];
  const configuredGroq = env.GROQ_MODEL?.trim();
  if (configuredGroq) groqModels.push(configuredGroq);
  // 2026-12-19 실측 Groq /models 기준 실제 제공 모델만 넣는다(없는 모델은 HTTP_404).
  for (const candidate of PIPELINE_GROQ_MODELS) {
    if (!groqModels.includes(candidate)) groqModels.push(candidate);
  }
  const openRouterKey = env.OPENROUTER_API_KEY?.trim() ?? '';
  const openRouterModels: string[] = [];
  const configuredOpenRouter = env.OPENROUTER_MODEL?.trim();
  if (configuredOpenRouter) openRouterModels.push(configuredOpenRouter);
  for (const candidate of PIPELINE_OPENROUTER_MODELS) {
    if (!openRouterModels.includes(candidate)) openRouterModels.push(candidate);
  }
  const cloudflareToken = env.CLOUDFLARE_API_TOKEN?.trim() ?? '';
  const cloudflareAccount = env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? '';
  const cloudflareModels: string[] = [];
  const configuredCloudflare = env.CLOUDFLARE_MODEL?.trim();
  if (configuredCloudflare) cloudflareModels.push(configuredCloudflare);
  for (const candidate of PIPELINE_CLOUDFLARE_MODELS) {
    if (!cloudflareModels.includes(candidate)) cloudflareModels.push(candidate);
  }
  const cerebrasKey = env.CEREBRAS_API_KEY?.trim() ?? '';
  const cerebrasModels: string[] = [];
  const configuredCerebras = env.CEREBRAS_MODEL?.trim();
  if (configuredCerebras) cerebrasModels.push(configuredCerebras);
  for (const candidate of PIPELINE_CEREBRAS_MODELS) {
    if (!cerebrasModels.includes(candidate)) cerebrasModels.push(candidate);
  }
  const mistralKey = env.MISTRAL_API_KEY?.trim() ?? '';
  const mistralModels: string[] = [];
  const configuredMistral = env.MISTRAL_MODEL?.trim();
  if (configuredMistral) mistralModels.push(configuredMistral);
  for (const candidate of PIPELINE_MISTRAL_MODELS) {
    if (!mistralModels.includes(candidate)) mistralModels.push(candidate);
  }
  const githubToken = env.GITHUB_MODELS_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || '';
  const githubBaseUrl = (env.GITHUB_MODELS_BASE_URL?.trim() || 'https://models.github.ai/inference').replace(/\/+$/, '');
  const githubModels: string[] = [];
  const configuredGithub = env.GITHUB_MODELS_MODEL?.trim();
  if (configuredGithub) githubModels.push(configuredGithub);
  for (const candidate of PIPELINE_GITHUB_MODELS) {
    if (!githubModels.includes(candidate)) githubModels.push(candidate);
  }
  return async ({ agent, system, user, timeoutMs }) => {
    const bundle = BUNDLE_AGENTS.includes(agent);
    // 출력 토큰 상한을 줄여 무료 일일 토큰 한도(TPD)를 아낀다(JSON 한 행 작성에 충분).
    const maxTokens = bundle ? 900 : 400;
    // 한 에이전트 질의 전체 예산: 제공자·모델을 모두 실패해도 30초 안에 포기한다.
    // (예산이 없으면 무료 모델 20개 × 타임아웃·재시도로 한 질의가 수십 분 걸려 파이프라인이 멈춘다.)
    const callDeadlineMs = Date.now() + 30_000;
    const outOfBudget = () => Date.now() >= callDeadlineMs;
    const attemptOnce = async (url: string, headers: Record<string, string>, body: unknown): Promise<{ ok: true; text: string } | { ok: false; error: string; timedOut: boolean; rateLimited: boolean }> => {
      await pacePipelineAiCall();
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
      // AbortController 타임아웃만으로는 응답 스트림이 멈출 때 프로미스가 끝나지 않아
      // 파이프라인 전체가 PIPELINE_TIMEOUT 으로 죽는다 — 하드 타임아웃을 함께 건다.
      const hardMs = Math.max(1_000, timeoutMs) + 500;
      try {
        const response = await withCallHardTimeout(
          fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: controller.signal }),
          hardMs, null,
        );
        if (!response) return { ok: false, error: 'TIMEOUT', timedOut: true, rateLimited: false };
        if (response.status === 429) {
          const detail = await withCallHardTimeout(response.text().catch(() => ''), hardMs, '');
          const daily = /per day|RPD|free-models-per-day|per-day/i.test(detail);
          return { ok: false, error: daily ? 'RATE_LIMITED_DAILY' : 'RATE_LIMITED', timedOut: false, rateLimited: true };
        }
        if (!response.ok) return { ok: false, error: `HTTP_${response.status}`, timedOut: false, rateLimited: false };
        const rawPayload = await withCallHardTimeout(response.json() as Promise<Record<string, unknown>>, hardMs, null);
        if (!rawPayload) return { ok: false, error: 'TIMEOUT', timedOut: true, rateLimited: false };
        // Cloudflare Workers AI 는 OpenAI 형식을 { result: { choices: [...] } } 로 감싸 반환한다.
        const payload = (Array.isArray(rawPayload.choices) || Array.isArray(rawPayload.candidates))
          ? rawPayload
          : (asRecord(rawPayload.result) ?? rawPayload);
        let text = '';
        if (Array.isArray((payload as { candidates?: unknown }).candidates)) {
          const candidate = asRecord((payload.candidates as unknown[])[0]);
          const content = asRecord(candidate?.content);
          const parts = Array.isArray(content?.parts) ? content.parts as unknown[] : [];
          text = parts.map((part) => String(asRecord(part)?.text ?? '')).join('');
        } else if (Array.isArray((payload as { choices?: unknown }).choices)) {
          const choice = asRecord((payload.choices as unknown[])[0]);
          const message = asRecord(choice?.message);
          text = typeof message?.content === 'string' ? message.content : '';
        }
        return text ? { ok: true, text } : { ok: false, error: 'EMPTY_RESPONSE', timedOut: false, rateLimited: false };
      } catch (error) {
        return { ok: false, error: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR', timedOut, rateLimited: false };
      } finally {
        clearTimeout(timer);
      }
    };
    // 일시적 장애(HTTP 5xx·네트워크 오류)는 짧은 간격으로 최대 2회 재시도한다(429 는 재시도하지 않음).
    const attempt = async (url: string, headers: Record<string, string>, body: unknown) => {
      let last = await attemptOnce(url, headers, body);
      for (let retry = 0; retry < 2; retry += 1) {
        if (last.ok || last.rateLimited || outOfBudget()) return last;
        const transient = last.error === 'HTTP_503' || last.error === 'HTTP_500' || last.error === 'HTTP_502'
          || last.error === 'HTTP_504' || last.error === 'HTTP_529' || last.error === 'NETWORK_ERROR' || last.error === 'TIMEOUT';
        if (!transient) return last;
        await new Promise((resolve) => setTimeout(resolve, 800 * (retry + 1)));
        last = await attemptOnce(url, headers, body);
      }
      return last;
    };
    let last: { ok: false; error: string; timedOut: boolean; rateLimited: boolean } = {
      ok: false, error: 'AI_KEYS_NOT_CONFIGURED', timedOut: false, rateLimited: false,
    };
    // 기본 순서: Gemini(가장 안정적) → Groq(429 잦음) → OpenRouter(무료 일일 한도 소진 잦음).
    // 토론·묶음 분석은 Groq 우선으로 돌려 Gemini 한도를 ACE·PM 에 남긴다.
    // 유료(deepseek)는 항상 마지막 — 무료가 하나라도 살아 있으면 무료가 먼저 성공하고,
    // 무료가 전부 소진·쿨다운일 때만 유료로 넘어간다. 무료 쿨다운이 풀리면 자동으로 무료가 다시 1순위가 된다.
    const order = GROQ_FIRST_AGENTS.includes(agent)
      ? ['groq', 'gemini', 'openrouter', 'cloudflare', 'cerebras', 'mistral', 'github', 'deepseek'] as const
      : ['gemini', 'groq', 'openrouter', 'cloudflare', 'cerebras', 'mistral', 'github', 'deepseek'] as const;
    for (const provider of order) {
      // 유료 최후 폴백은 무료 호출에 예산(30초)을 쓴 뒤에도 시도한다(별도 타임아웃만 적용).
      if (provider !== 'deepseek' && outOfBudget()) { last = { ok: false, error: 'AI_BUDGET_EXCEEDED', timedOut: false, rateLimited: false }; break; }
      if (provider === 'gemini' && geminiKey && !cooling('gemini')) {
        for (const model of geminiModels) {
          if (cooling(`gemini:${model}`)) continue;
          if (outOfBudget()) { last = { ok: false, error: 'AI_BUDGET_EXCEEDED', timedOut: false, rateLimited: false }; break; }
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
          const first = await attempt(url, { 'x-goog-api-key': geminiKey }, {
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: 'user', parts: [{ text: user }] }],
            generationConfig: { maxOutputTokens: maxTokens, temperature: 0.2, responseMimeType: 'application/json' },
          });
          if (first.ok) { cooldownUntil.delete(`gemini:${model}`); recordWebGridAiAttempt('gemini', true); return { ok: true, text: first.text, provider: `gemini:${model}` }; }
          last = first;
          // 쿼터 소진은 rateLimitMs, 일시적 과부하(5xx·타임아웃)는 60초만 쉬고, 없는 모델(404)은 10분 건너뛴다.
          const transientError = first.error === 'HTTP_503' || first.error === 'HTTP_500' || first.error === 'HTTP_502'
            || first.error === 'HTTP_504' || first.error === 'HTTP_529' || first.error === 'TIMEOUT' || first.error === 'NETWORK_ERROR';
          coolDown(`gemini:${model}`, first.error.startsWith('RATE_LIMITED')
            ? rateLimitMs(first.error)
            : transientError ? 60_000
              : first.error === 'HTTP_404' ? 24 * 60 * 60_000 : 10 * 60_000);
          if (first.error.startsWith('RATE_LIMITED')) continue;
        }
        if (geminiModels.every((model) => cooling(`gemini:${model}`))) coolDown('gemini', 30_000);
      }
      if (provider === 'groq' && groqKey && !cooling('groq')) {
        for (const model of groqModels) {
          if (cooling(`groq:${model}`)) continue;
          if (outOfBudget()) { last = { ok: false, error: 'AI_BUDGET_EXCEEDED', timedOut: false, rateLimited: false }; break; }
          const res = await attempt('https://api.groq.com/openai/v1/chat/completions', { authorization: `Bearer ${groqKey}` }, {
            model, temperature: 0.2, max_tokens: maxTokens,
            // gpt-oss 계열은 response_format=json_object 를 주면 JSON 검증 오류를 낸다.
            ...(model.includes('gpt-oss') ? {} : { response_format: { type: 'json_object' } }),
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          });
          if (res.ok) { cooldownUntil.delete(`groq:${model}`); recordWebGridAiAttempt('groq', true); return { ok: true, text: res.text, provider: `groq:${model}` }; }
          last = res;
          if (res.rateLimited) { coolDown(`groq:${model}`, rateLimitMs(res.error)); continue; }
          // 400/404 는 그 모델만의 문제(JSON 모드·모델명)이므로 다음 모델을 시도한다.
          if (res.error === 'HTTP_400' || res.error === 'HTTP_404') continue;
          break;
        }
        if (groqModels.every((model) => cooling(`groq:${model}`))) coolDown('groq', 30_000);
      }
      if (provider === 'openrouter' && openRouterKey && !cooling('openrouter')) {
        for (const model of openRouterModels) {
          if (cooling(`openrouter:${model}`)) continue;
          if (outOfBudget()) { last = { ok: false, error: 'AI_BUDGET_EXCEEDED', timedOut: false, rateLimited: false }; break; }
          const res = await attempt('https://openrouter.ai/api/v1/chat/completions', { authorization: `Bearer ${openRouterKey}` }, {
            model, temperature: 0.2, max_tokens: bundle ? 1600 : 800,
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          });
          if (res.ok) { cooldownUntil.delete(`openrouter:${model}`); recordWebGridAiAttempt('openrouter', true); return { ok: true, text: res.text, provider: `openrouter:${model}` }; }
          if (res.rateLimited) coolDown(`openrouter:${model}`, rateLimitMs(res.error));
          last = res;
        }
        if (openRouterModels.every((model) => cooling(`openrouter:${model}`))) coolDown('openrouter', 30_000);
      }
      if (provider === 'cloudflare' && cloudflareToken && cloudflareAccount && !cooling('cloudflare')) {
        for (const model of cloudflareModels) {
          if (cooling(`cloudflare:${model}`)) continue;
          if (outOfBudget()) { last = { ok: false, error: 'AI_BUDGET_EXCEEDED', timedOut: false, rateLimited: false }; break; }
          const res = await attempt(
            `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cloudflareAccount)}/ai/run/${model}`,
            { authorization: `Bearer ${cloudflareToken}` },
            {
              model, temperature: 0.2, max_tokens: bundle ? 1200 : 500,
              messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
            },
          );
          if (res.ok) { cooldownUntil.delete(`cloudflare:${model}`); recordWebGridAiAttempt('cloudflare', true); return { ok: true, text: res.text, provider: `cloudflare:${model}` }; }
          last = res;
          if (res.rateLimited) { coolDown(`cloudflare:${model}`, rateLimitMs(res.error)); continue; }
          if (res.error === 'HTTP_400' || res.error === 'HTTP_404') continue;
          break;
        }
        if (cloudflareModels.every((model) => cooling(`cloudflare:${model}`))) coolDown('cloudflare', 30_000);
      }
      // OpenAI 호환 무료 제공자(Cerebras·Mistral·GitHub Models).
      // JSON 강제(response_format)는 제공자별 지원 차이가 있어 쓰지 않고, 시스템 프롬프트의 JSON 지시에 맡긴다.
      const openAiCompatExtra: Record<string, { key: string; url: string; models: string[]; tokenLimit: number }> = {
        cerebras: { key: cerebrasKey, url: 'https://api.cerebras.ai/v1/chat/completions', models: cerebrasModels, tokenLimit: maxTokens },
        mistral: { key: mistralKey, url: 'https://api.mistral.ai/v1/chat/completions', models: mistralModels, tokenLimit: bundle ? 1200 : 500 },
        github: { key: githubToken, url: `${githubBaseUrl}/chat/completions`, models: githubModels, tokenLimit: bundle ? 1200 : 500 },
      };
      const extra = openAiCompatExtra[provider];
      if (extra && extra.key && extra.models.length > 0 && !cooling(provider)) {
        for (const model of extra.models) {
          if (cooling(`${provider}:${model}`)) continue;
          if (outOfBudget()) { last = { ok: false, error: 'AI_BUDGET_EXCEEDED', timedOut: false, rateLimited: false }; break; }
          const res = await attempt(extra.url, { authorization: `Bearer ${extra.key}` }, {
            model, temperature: 0.2, max_tokens: extra.tokenLimit,
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          });
          if (res.ok) { cooldownUntil.delete(`${provider}:${model}`); recordWebGridAiAttempt(provider, true); return { ok: true, text: res.text, provider: `${provider}:${model}` }; }
          last = res;
          if (res.rateLimited) { coolDown(`${provider}:${model}`, rateLimitMs(res.error)); continue; }
          if (res.error === 'HTTP_400' || res.error === 'HTTP_404') continue;
          break;
        }
        if (extra.models.every((model) => cooling(`${provider}:${model}`))) coolDown(provider, 30_000);
      }
      if (provider === 'deepseek') {
        // 유료 최후 폴백 — 키·스위치·일일 상한·쿨다운은 callPaidAiFallback 이 판단한다.
        const paid = await callPaidAiFallback({
          agent, system, user, maxTokens: Math.max(maxTokens, 800), timeoutMs, fetchImpl, env,
        });
        if (paid.ok) return { ok: true, text: paid.text, provider: paid.provider };
        last = { ok: false, error: paid.error, timedOut: Boolean(paid.timedOut), rateLimited: Boolean(paid.rateLimited) };
      }
    }
    recordWebGridAiAttempt('failed', false);
    return last;
  };
}

export function pipelineRunsPath(dir = webGridDataDir()): string {
  return path.join(dir, 'agent_pipeline_runs.json');
}

export function readPipelineRuns(dir = webGridDataDir()): AgentPipelineRun[] {
  try {
    const parsed = JSON.parse(readFileSync(pipelineRunsPath(dir), 'utf8')) as unknown;
    return Array.isArray(parsed) ? parsed as AgentPipelineRun[] : [];
  } catch {
    return [];
  }
}

export function writePipelineRuns(runs: AgentPipelineRun[], dir = webGridDataDir()): void {
  mkdirSync(dir, { recursive: true });
  const target = pipelineRunsPath(dir);
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(runs.slice(-1000), null, 2), 'utf8');
  renameSync(tmp, target);
}

export function runsToday(runs: AgentPipelineRun[], nowMs: number): number {
  const startMs = Date.parse(`${new Date(nowMs + 9 * 60 * 60_000).toISOString().slice(0, 10)}T00:00:00+09:00`);
  return runs.filter((run) => Date.parse(run.created_at) >= startMs).length;
}

/** 과거 판정 회고 — 같은 종목의 최근 판정과 그 뒤 가격 변화를 요약한다. */
export function buildPastReview(runs: AgentPipelineRun[], symbol: string, currentPrice: number): AgentContext['pastReview'] {
  const recent = runs.filter((run) => run.symbol === symbol && run.final_decision !== 'HOLD').slice(-3).reverse();
  if (recent.length === 0) return null;
  const last = recent[0];
  const entry = finite(last.entry_price) ? last.entry_price : null;
  const movePct = entry != null && entry > 0 ? ((currentPrice - entry) / entry) * 100 : null;
  const decisions = recent.map((run) => `${run.created_at.slice(0, 16).replace('T', ' ')} ${run.final_decision}(${run.confidence ?? '—'}%)`).join(' / ');
  return { decisions, priceSinceDecisionPct: movePct };
}

const SCHEMA = {
  analyst: { keys: ['observation', 'interpretation', 'counterScenario', 'triggers', 'bias'], bias: ['bullish', 'bearish', 'neutral'] },
  debate: { keys: ['argument', 'rebuttalOf', 'strength'] },
  ace: { keys: ['decision', 'confidence', 'rationale'], decisions: ['BUY', 'SELL', 'HOLD'] },
  risk: { keys: ['position', 'argument', 'conditions'] },
  pm: { keys: ['decision', 'rationale'], decisions: ['APPROVE', 'MODIFY', 'REJECT', '승인', '수정승인', '기각'] },
};

/** 모델마다 흔히 쓰는 snake_case·별칭 키를 표준 키로 옮긴다(스키마 위반으로 유효 신호를 버리지 않는다). */
const KEY_ALIASES: Record<keyof typeof SCHEMA, Record<string, string>> = {
  analyst: { counter_scenario: 'counterScenario', 'counter-scenario': 'counterScenario', trigger: 'triggers' },
  debate: { rebuttal_of: 'rebuttalOf', 'rebuttal-of': 'rebuttalOf' },
  ace: { stop_loss: 'stopLoss', take_profit: 'takeProfit', invalidation_level: 'invalidation', grid_type: 'gridType', confidence_pct: 'confidence' },
  risk: {},
  pm: { stop_loss: 'stopLoss', take_profit: 'takeProfit' },
};

function normalizeCandidate(kind: keyof typeof SCHEMA, candidate: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = { ...candidate };
  for (const [from, to] of Object.entries(KEY_ALIASES[kind])) {
    const empty = row[to] === undefined || row[to] === null || row[to] === '';
    const present = row[from] !== undefined && row[from] !== null && row[from] !== '';
    if (empty && present) row[to] = row[from];
  }
  if (typeof row.bias === 'string') row.bias = row.bias.trim().toLowerCase();
  if (typeof row.position === 'string') row.position = row.position.trim().toLowerCase();
  if (typeof row.decision === 'string') {
    const trimmed = row.decision.trim();
    const spec = SCHEMA[kind] as { decisions?: string[] };
    if (spec.decisions?.includes(trimmed.toUpperCase())) row.decision = trimmed.toUpperCase();
    else row.decision = trimmed;
  }
  return row;
}

function validSchema(kind: keyof typeof SCHEMA, value: unknown): boolean {
  const row = asRecord(value);
  if (!row) return false;
  const spec = SCHEMA[kind] as { keys: string[]; decisions?: string[]; bias?: string[] };
  if (!spec.keys.every((key) => row[key] !== undefined && row[key] !== null && row[key] !== '')) return false;
  if ('decisions' in spec && spec.decisions && !spec.decisions.includes(String(row.decision))) return false;
  if ('bias' in spec && spec.bias && !spec.bias.includes(String(row.bias))) return false;
  if (kind === 'ace') {
    if (!finite(Number(row.confidence)) || Number(row.confidence) < 0 || Number(row.confidence) > 100) return false;
    // BUY/SELL 은 진입가·손절가·목표가가 필수, HOLD 는 레벨이 비어 있어도 허용한다.
    if (String(row.decision) !== 'HOLD') {
      if (!finite(Number(row.entry)) || !finite(Number(row.stopLoss)) || !finite(Number(row.takeProfit))) return false;
    }
  }
  return true;
}

/**
 * 응답 객체에서 유효한 스키마 행을 찾아 정규화해 돌려준다.
 * 래퍼({analyst:{...}}, {taro:{...}}, {result:{...}})와 snake_case 별칭을 허용한다.
 */
function coerceRow(kind: keyof typeof SCHEMA, value: unknown): Record<string, unknown> | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const candidates: Record<string, unknown>[] = [raw];
  for (const nested of Object.values(raw)) {
    const rec = asRecord(nested);
    if (rec) candidates.push(rec);
  }
  for (const candidate of candidates) {
    const row = normalizeCandidate(kind, candidate);
    if (validSchema(kind, row)) return row;
  }
  return null;
}

/** 묶음 응답에서 개별 에이전트 행을 꺼낸다(전역 래퍼 허용). */
function pickBundleRow(bundle: Record<string, unknown> | null, key: string): unknown {
  if (!bundle) return null;
  if (bundle[key] !== undefined) return bundle[key];
  for (const wrapper of ['analysts', 'agents', 'risk', 'result', 'data']) {
    const nested = asRecord(bundle[wrapper]);
    if (nested && nested[key] !== undefined) return nested[key];
  }
  return null;
}

const ANALYST_BRIEF_SYSTEM = '너는 코인선물 BTCUSDT 분석 에이전트다. 반드시 JSON 객체 하나만 출력한다. 지어낸 수치 금지, 제공된 수치만 인용한다.';

function contextText(ctx: AgentContext): string {
  return JSON.stringify({
    symbol: ctx.symbol, price: ctx.price, atrPct: ctx.atrPct, change24hPct: ctx.change24hPct,
    indicators: ctx.indicators, fundamentals: ctx.fundamentals, news: ctx.news.slice(0, 5),
    sentiment: ctx.sentiment, pastReview: ctx.pastReview, ruleFallback: ctx.ruleFallback,
    htfTrend: ctx.htfTrend ?? null,
    orderflow: ctx.orderflow ?? null,
  });
}

export type PipelineResult = {
  run: AgentPipelineRun;
  /** 주문 가능한 신호면 side, 아니면 null */
  orderSide: WebGridSide | null;
  rejectReason: string | null;
  fellBackToRule: boolean;
  aiResponses: number;
  aiFailures: number;
  /** AI가 확인한 그리드 유형. 신호가 없으면 null */
  gridType: WebGridType | null;
};

/** 13명 파이프라인 1회 실행 */
export async function runAgentPipeline(input: {
  ctx: AgentContext;
  callAi: PipelineAiCaller;
  nowMs: number;
  /** 실행 전까지 호출 수(일일 상한용). 호출자가 넘기면 그 값을 검사한다. */
  existingRuns?: AgentPipelineRun[];
  timeoutMs?: number;
}): Promise<PipelineResult> {
  const { ctx, callAi, nowMs } = input;
  const timeoutMs = input.timeoutMs ?? PIPELINE_MODEL_TIMEOUT_MS;
  const existing = input.existingRuns ?? readPipelineRuns();
  const createdAt = new Date(nowMs).toISOString();
  const id = `pipeline-${ctx.symbol}-${nowMs}`;
  let aiResponses = 0;
  let aiFailures = 0;
  let schemaViolation = false;

  const ask = async (agent: PipelineAgentName, system: string, user: string): Promise<Record<string, unknown> | null> => {
    let result = await callAi({ agent, system, user, timeoutMs });
    if (!result.ok) {
      aiFailures += 1;
      return null;
    }
    aiResponses += 1;
    const parsed = parseJsonLoose(result.text) as Record<string, unknown> | null;
    if (parsed) return parsed;
    // JSON 이 깨진 응답은 한 번 더 요청한다('의견 없음' 방지).
    result = await callAi({ agent, system, user, timeoutMs });
    if (!result.ok) return null;
    aiResponses += 1;
    return parseJsonLoose(result.text) as Record<string, unknown> | null;
  };

  const ctxText = contextText(ctx);

  // ---- 1단계: 애널리스트 4명(묶음 1콜 → 빠진 자리만 개별 호출) ----
  const analystSpecs: { agent: PipelineAgentName; role: string; focus: string }[] = [
    { agent: 'taro', role: 'TARO(기술적)', focus: '이동평균 배열, RSI, MACD, ATR, 변동성, 캔들 흐름' },
    { agent: 'diana', role: 'DIANA(기본적)', focus: '시가총액, 거래대금, 공급량, 52주 고저' },
    { agent: 'nova', role: 'NOVA(뉴스)', focus: '최신 헤드라인 (코인은 한국어·영어 뉴스)' },
    { agent: 'vibe', role: 'VIBE(센티먼트)', focus: '공포·탐욕 지수, 헤드라인 심리' },
  ];
  const analystField = '{"observation":"관찰 수치 인용","interpretation":"해석","counterScenario":"반대 시나리오","triggers":"판단 트리거","bias":"bullish|bearish|neutral"}';
  type AnalystKey = 'taro' | 'diana' | 'nova' | 'vibe';
  const analystValues: Record<AnalystKey, Record<string, unknown> | null> = { taro: null, diana: null, nova: null, vibe: null };
  const analystBundlePrompt = `4명의 애널리스트 의견을 한 번에 작성하라. 각자 담당 영역만 본다.\n` +
    analystSpecs.map((spec) => `- ${spec.agent}: ${spec.role} · 담당 ${spec.focus}`).join('\n') +
    `\n시장 데이터: ${ctxText}\n출력 JSON: {"taro":${analystField},"diana":${analystField},"nova":${analystField},"vibe":${analystField}}`;
  const analystBundle = await ask('analysts', ANALYST_BRIEF_SYSTEM, analystBundlePrompt);
  for (const spec of analystSpecs) {
    const key = spec.agent as AnalystKey;
    const row = coerceRow('analyst', pickBundleRow(analystBundle, key));
    if (row) analystValues[key] = row;
  }
  const missingAnalysts = analystSpecs.filter((spec) => analystValues[spec.agent as AnalystKey] == null);
  // 번들 호출 자체가 실패(제공자 한도 소진)했으면 개별 재시도 4콜을 낭비하지 않고 바로 규칙 폴백으로 간다.
  // (일부만 비었을 때 = 번들이 응답했을 때만 개별 보완 호출)
  if (analystBundle != null && missingAnalysts.length > 0) {
    // 묶음 응답이 일부/전체 비었으면 빠진 에이전트만 개별 호출로 보완한다.
    await Promise.all(missingAnalysts.map(async (spec) => {
      const user = `역할: ${spec.role}. 담당: ${spec.focus}.\n시장 데이터: ${ctxText}\n출력 JSON: ${analystField}`;
      const parsed = await ask(spec.agent, ANALYST_BRIEF_SYSTEM, user);
      const row = coerceRow('analyst', parsed) ?? coerceRow('analyst', asRecord(parsed)?.[spec.agent]);
      if (row) analystValues[spec.agent as AnalystKey] = row;
    }));
  }
  const analystResults = analystSpecs.map((spec) => ({ agent: spec.agent, value: analystValues[spec.agent as AnalystKey] }));

  // AI 전체 실패·판정 불가는 규칙 지표 폴백으로 이어간다(정지 금지, 24/7).
  const fallbackToRule = (cause: string, analysts: Record<string, unknown>): PipelineResult => {
    const ruleSide = ctx.ruleFallback?.side ?? null;
    const decision = ruleSide === 'long' ? 'BUY' : ruleSide === 'short' ? 'SELL' : 'HOLD';
    return finish({
      status: decision === 'HOLD' ? 'hold' : 'ai_failed_fallback',
      rejectReason: decision === 'HOLD' ? 'NO_RULE_SIGNAL' : null,
      orderSide: ruleSide,
      fellBackToRule: true,
      finalDecision: decision,
      confidence: ruleSide ? 70 : null,
      gridType: null,
      rationale: `${cause} → 규칙 지표 폴백: ${ctx.ruleFallback?.reason ?? '규칙 신호 없음'}`,
      analysts,
    });
  };

  const validAnalystCount = analystResults.filter((row) => row.value != null).length;
  // 4명 중 1명이 실패/스키마 위반이어도 나머지 3명으로 진행한다(과거: 1명만 실패해도 전체를 버림).
  const analystFailed = validAnalystCount < 3;
  if (aiResponses === 0 || analystFailed) {
    return fallbackToRule(
      `AI 실패(${aiFailures}건)`,
      Object.fromEntries(analystResults.map((row) => [`${row.agent}_json`, row.value])),
    );
  }

  const taro = analystResults.find((r) => r.agent === 'taro')?.value ?? null;
  const diana = analystResults.find((r) => r.agent === 'diana')?.value ?? null;
  const nova = analystResults.find((r) => r.agent === 'nova')?.value ?? null;
  const vibe = analystResults.find((r) => r.agent === 'vibe')?.value ?? null;
  const analystSummary = JSON.stringify({ taro, diana, nova, vibe });

  // ---- 2단계: 리서치 토론 3턴(묶음 1콜 — 무료 AI 호출 2콜 절약) ----
  const debateField = '"argument":"...","rebuttalOf":"%R%","strength":0~100';
  const debateBundle = await ask('bull', ANALYST_BRIEF_SYSTEM,
    `토론 3턴을 한 번에 작성하라. ① bull: 매수(BUY) 논거 ② bear: BULL 주장에 대한 반박 ③ bull2: BEAR 반박에 대한 재반박. 애널리스트 브리핑: ${analystSummary}\n` +
    `출력 JSON: {"bull":{${debateField.replace('%R%', 'none')}},"bear":{${debateField.replace('%R%', 'BULL')}},"bull2":{${debateField.replace('%R%', 'BEAR')}}}`);
  const bullRaw = pickBundleRow(debateBundle, 'bull');
  const bearRaw = pickBundleRow(debateBundle, 'bear');
  const bull2Raw = pickBundleRow(debateBundle, 'bull2');
  const bull = coerceRow('debate', bullRaw) ?? bullRaw;
  if (bullRaw != null && !validSchema('debate', bull)) schemaViolation = true;
  const bear = coerceRow('debate', bearRaw) ?? bearRaw;
  if (bearRaw != null && !validSchema('debate', bear)) schemaViolation = true;
  const bull2 = coerceRow('debate', bull2Raw) ?? bull2Raw;
  if (bull2Raw != null && !validSchema('debate', bull2)) schemaViolation = true;
  if (schemaViolation) {
    return finish({
      status: 'rejected_schema', rejectReason: 'AI_SCHEMA_VIOLATION', orderSide: null, fellBackToRule: false,
      analysts: { taro_json: taro, diana_json: diana, nova_json: nova, vibe_json: vibe, bull_json: bull, bear_json: bear, bull2_json: bull2 },
    });
  }

  // ---- 3단계: ACE 1차 판정 ----
  const aceRaw = await ask('ace', ANALYST_BRIEF_SYSTEM,
    `수석 트레이더로서 BUY/SELL/HOLD 1차 판정. 토론: BULL=${JSON.stringify(bull)} BEAR=${JSON.stringify(bear)} BULL재반박=${JSON.stringify(bull2)} · 현재가 ${ctx.price} · 과거회고 ${JSON.stringify(ctx.pastReview)} · 과거 BUY 후 하락이면 확신도를 낮춰라.\n` +
    '추세도 함께 판정하라: gridType 은 up(상승추세 확인·롱 그리드) / down(하락추세 확인·숏 그리드) / sideways(횡보 박스권 확인). ' +
    '추세가 뚜렷하면 BUY/SELL, 박스권이면 decision 은 HOLD 라도 gridType sideways 와 confidence 를 제시하라(70 이상일 때만 횡보 그리드 진입).\n' +
    'stopLoss 와 takeProfit 은 손익비가 최소 1.5:1 이 되게 설정하라(롱: takeProfit-entry >= 1.5*(entry-stopLoss), 숏: entry-takeProfit >= 1.5*(stopLoss-entry)).\n' +
    '출력 JSON: {"decision":"BUY|SELL|HOLD","gridType":"up|sideways|down","confidence":0~100,"entry":숫자,"stopLoss":숫자,"takeProfit":숫자,"invalidation":숫자,"rationale":"..."}');
  if (aceRaw == null) {
    // AI 제공자 전원 실패·쿨다운으로 ACE 판정을 받지 못했을 때 스키마 위반으로 버리지 않고 규칙 폴백(24/7).
    return fallbackToRule(
      `AI ACE 응답 없음(${aiFailures}건 실패)`,
      { taro_json: taro, diana_json: diana, nova_json: nova, vibe_json: vibe, bull_json: bull, bear_json: bear, bull2_json: bull2 },
    );
  }
  const ace = coerceRow('ace', aceRaw);
  if (!ace) {
    return finish({
      status: 'rejected_schema', rejectReason: 'ACE_SCHEMA_VIOLATION', orderSide: null, fellBackToRule: false,
      analysts: { taro_json: taro, diana_json: diana, nova_json: nova, vibe_json: vibe, bull_json: bull, bear_json: bear, bull2_json: bull2, ace_json: aceRaw },
    });
  }
  const aceRow = ace as Record<string, unknown>;
  const aceDecision = String(aceRow.decision);
  const confidence = Number(aceRow.confidence);
  const aceGridTypeRaw = normalizeGridType(aceRow.gridType ?? aceRow.grid_type);
  // AI가 확인한 추세 → 그리드 유형. gridType 이 없으면 방향 결정에서 유추한다.
  const trendGridType: WebGridType | null = aceGridTypeRaw
    ?? (aceDecision === 'BUY' ? 'up' : aceDecision === 'SELL' ? 'down' : null);
  // 횡보형: AI가 HOLD 라도 gridType=sideways·확신도 70+ 이면 박스권 그리드 신호로 인정한다.
  const sidewaysSignal = aceDecision === 'HOLD' && trendGridType === 'sideways' && confidence >= PIPELINE_MIN_CONFIDENCE;
  if ((aceDecision === 'HOLD' && !sidewaysSignal) || confidence < PIPELINE_MIN_CONFIDENCE) {
    // 확신도 70% 미만이면 HOLD 처리(자동매매 진입 금지)
    return finish({
      status: 'hold', rejectReason: confidence < PIPELINE_MIN_CONFIDENCE ? 'CONFIDENCE_BELOW_70' : 'ACE_HOLD',
      orderSide: null, fellBackToRule: false, gridType: null,
      finalDecision: 'HOLD', confidence, rationale: `ACE ${aceDecision}${trendGridType ? ` · ${trendGridType}` : ''} 확신도 ${confidence}% → 진입 금지`,
      analysts: { taro_json: taro, diana_json: diana, nova_json: nova, vibe_json: vibe, bull_json: bull, bear_json: bear, bull2_json: bull2, ace_json: ace },
      aceRow,
    });
  }

  // ---- 4단계: 리스크 위원회 3명(묶음 1콜 → 빠진 자리만 순차 개별 호출) ----
  const aceText = JSON.stringify(ace);
  const riskField = '"position":"%P%","argument":"...","conditions":"..."';
  const riskBundle = await ask('risk_group', ANALYST_BRIEF_SYSTEM,
    `리스크 위원회 3명의 의견을 한 번에 작성하라. 순서는 공격적(risky) → 보수적(safe, risky 주장을 반영) → 중립(neutral, 양측을 가르고 조건부 승인안)이다.\nACE: ${aceText}\n` +
    `출력 JSON: {"risky":{${riskField.replace('%P%', 'risky')}},"safe":{${riskField.replace('%P%', 'safe')}},"neutral":{${riskField.replace('%P%', 'neutral')}}}`);
  const riskRows: Record<'risky' | 'safe' | 'neutral', Record<string, unknown> | null> = { risky: null, safe: null, neutral: null };
  for (const key of ['risky', 'safe', 'neutral'] as const) {
    const row = coerceRow('risk', pickBundleRow(riskBundle, key));
    if (row) riskRows[key] = row;
  }
  // 리스크 번들이 응답했는데 일부만 빠진 경우에만 개별 보완 호출(제공자 한도 소진 시 3콜 낭비 방지).
  if (riskBundle != null) {
    if (riskRows.risky == null) {
      riskRows.risky = coerceRow('risk', await ask('risky', ANALYST_BRIEF_SYSTEM, `공격적 리스크 위원: 기회비용 관점에서 계획이 과도하게 방어적인지 검토하라. ACE: ${aceText}\n출력 JSON: {"position":"risky","argument":"...","conditions":"..."}`));
    }
    if (riskRows.safe == null) {
      riskRows.safe = coerceRow('risk', await ask('safe', ANALYST_BRIEF_SYSTEM, `보수적 리스크 위원: 최악 시나리오·꼬리위험·비중 축소/손절 상향 요구를 제시하라. ACE: ${aceText} RISKY: ${JSON.stringify(riskRows.risky)}\n출력 JSON: {"position":"safe","argument":"...","conditions":"..."}`));
    }
    if (riskRows.neutral == null) {
      riskRows.neutral = coerceRow('risk', await ask('neutral', ANALYST_BRIEF_SYSTEM, `중립 리스크 위원: 양측 주장을 가르고 조건부 승인안을 제시하라. ACE: ${aceText} RISKY: ${JSON.stringify(riskRows.risky)} SAFE: ${JSON.stringify(riskRows.safe)}\n출력 JSON: {"position":"neutral","argument":"...","conditions":"..."}`));
    }
  }
  const risky = riskRows.risky;
  const safe = riskRows.safe;
  const neutral = riskRows.neutral;
  for (const row of [risky, safe, neutral]) {
    if (row != null && !validSchema('risk', row)) schemaViolation = true;
  }
  if (schemaViolation) {
    return finish({
      status: 'rejected_schema', rejectReason: 'RISK_SCHEMA_VIOLATION', orderSide: null, fellBackToRule: false,
      finalDecision: aceDecision as 'BUY' | 'SELL', confidence,
      analysts: { taro_json: taro, diana_json: diana, nova_json: nova, vibe_json: vibe, bull_json: bull, bear_json: bear, bull2_json: bull2, ace_json: ace, risky_json: risky, safe_json: safe, neutral_json: neutral },
      aceRow,
    });
  }

  // ---- 5단계: PM 최종 승인 ----
  // 리스크 번들 자체가 실패(전원 한도 소진)했으면 PM 호출도 생략하고 PM 미응답 처리(ACE 결과 유지).
  const skipPmCall = riskBundle == null && risky == null && safe == null && neutral == null;
  const pm = skipPmCall ? null : await ask('pm', ANALYST_BRIEF_SYSTEM,
    `포트폴리오 매니저: 최종 승인(APPROVE)/수정승인(MODIFY)/기각(REJECT). ACE: ${aceText} · RISKY=${JSON.stringify(risky)} SAFE=${JSON.stringify(safe)} NEUTRAL=${JSON.stringify(neutral)}\n` +
    '레벨을 수정할 때도 손익비가 최소 1.5:1 이 되게 하라(롱: takeProfit-entry >= 1.5*(entry-stopLoss), 숏: entry-takeProfit >= 1.5*(stopLoss-entry)).\n' +
    '출력 JSON: {"decision":"APPROVE|MODIFY|REJECT","rationale":"...","entry":숫자(선택),"stopLoss":숫자(선택),"takeProfit":숫자(선택)}');
  // PM 호출이 아예 실패(응답 없음)한 경우에는 ACE+리스크 검토 결과를 유지한다(일시적 AI 장애로 유효 신호 전체를 버리지 않음).
  // 응답이 왔는데 스키마가 깨진 경우는 기존처럼 기각한다.
  const pmUnavailable = pm == null;
  const pmCoerced = pmUnavailable ? null : coerceRow('pm', pm);
  if (!pmUnavailable && !pmCoerced) {
    return finish({
      status: 'rejected_schema', rejectReason: 'PM_SCHEMA_VIOLATION', orderSide: null, fellBackToRule: false,
      finalDecision: aceDecision as 'BUY' | 'SELL', confidence,
      analysts: { taro_json: taro, diana_json: diana, nova_json: nova, vibe_json: vibe, bull_json: bull, bear_json: bear, bull2_json: bull2, ace_json: ace, risky_json: risky, safe_json: safe, neutral_json: neutral, pm_json: pm },
      aceRow,
    });
  }
  const pmRow = pmUnavailable ? null : pmCoerced;
  const pmDecisionRaw = pmUnavailable ? 'APPROVE' : String(pmRow?.decision);
  const rejected = !pmUnavailable && (pmDecisionRaw === 'REJECT' || pmDecisionRaw === '기각');
  // 방향: BUY→롱, SELL→숏. 횡보형(HOLD+sideways)은 24시간 박스 중간값 기준으로 현재가가 아래면 롱·위면 숏.
  const rangeHigh = ctx.indicators.high52w;
  const rangeLow = ctx.indicators.low52w;
  let side: WebGridSide = aceDecision === 'BUY' ? 'long' : aceDecision === 'SELL' ? 'short' : 'long';
  if (sidewaysSignal) {
    if (finite(rangeHigh) && finite(rangeLow) && rangeHigh > rangeLow) {
      const mid = (rangeHigh + rangeLow) / 2;
      side = ctx.price <= mid ? 'long' : 'short';
    } else {
      side = ctx.ruleFallback?.side ?? 'long';
    }
  }
  // 횡보형이라도 상위 추세와 반대 방향 진입은 금지한다.
  // 실측(2026-12-19 SOL): 상승추세(EMA20>EMA60)인데 박스 상단이라 숏으로 진입해
  // 바로 역방향으로 흘렀다. 추세가 뚜렷하면 그 방향만 허용하고 반대면 신호를 버린다.
  const trendDirection: WebGridSide | null = ctx.indicators.trend === 'up'
    || (finite(ctx.indicators.ema20) && finite(ctx.indicators.ema60) && ctx.indicators.ema20 > ctx.indicators.ema60)
    ? 'long'
    : ctx.indicators.trend === 'down'
      || (finite(ctx.indicators.ema20) && finite(ctx.indicators.ema60) && ctx.indicators.ema20 < ctx.indicators.ema60)
      ? 'short' : null;
  const sidewaysCounterTrend = Boolean(sidewaysSignal && trendDirection && side !== trendDirection);
  // 유형과 방향은 항상 일치시킨다(상승형=롱, 하락형=숏, 횡보형=어느 방향이든).
  let gridType: WebGridType = trendGridType ?? (side === 'long' ? 'up' : 'down');
  if (gridType === 'up' && side === 'short') gridType = 'down';
  if (gridType === 'down' && side === 'long') gridType = 'up';
  const blocked = rejected || sidewaysCounterTrend;
  const entryPrice = Number(pmRow?.entry ?? aceRow.entry);
  const stopLoss = Number(pmRow?.stopLoss ?? aceRow.stopLoss);
  const rawTakeProfit = Number(pmRow?.takeProfit ?? aceRow.takeProfit);
  const projectedTakeProfit = blocked
    ? null
    : projectMinimumRiskRewardLevel({ side, entry: entryPrice, stopLoss, takeProfit: rawTakeProfit });
  return finish({
    status: blocked ? 'hold' : 'signal',
    rejectReason: rejected ? 'PM_REJECTED' : sidewaysCounterTrend ? 'SIDEWAYS_COUNTER_TREND' : null,
    orderSide: blocked ? null : side,
    fellBackToRule: false,
    gridType: rejected ? null : gridType,
    finalDecision: sidewaysSignal ? 'HOLD' : aceDecision as 'BUY' | 'SELL',
    confidence,
    rationale: pmUnavailable
      ? `PM 응답 실패 — ACE 판정 유지: ${String(aceRow.rationale ?? '')}`
      : String(pmRow?.rationale ?? aceRow.rationale ?? ''),
    entryPrice,
    stopLoss,
    takeProfit: projectedTakeProfit ?? rawTakeProfit,
    invalidationLevel: finite(Number(aceRow.invalidation)) ? Number(aceRow.invalidation) : null,
    analysts: { taro_json: taro, diana_json: diana, nova_json: nova, vibe_json: vibe, bull_json: bull, bear_json: bear, bull2_json: bull2, ace_json: ace, risky_json: risky, safe_json: safe, neutral_json: neutral, pm_json: pm },
  });

  function finish(input: {
    status: AgentPipelineRun['status'];
    rejectReason: string | null;
    orderSide: WebGridSide | null;
    fellBackToRule: boolean;
    gridType?: WebGridType | null;
    finalDecision?: 'BUY' | 'SELL' | 'HOLD';
    confidence?: number | null;
    rationale?: string;
    entryPrice?: number | null;
    stopLoss?: number | null;
    takeProfit?: number | null;
    invalidationLevel?: number | null;
    analysts?: Record<string, unknown>;
    /** 참고용 ACE 원본 행(저장 레코드는 analysts.ace_json을 쓴다) */
    aceRow?: Record<string, unknown>;
  }): PipelineResult {
    const completedMs = nowMs + 1;
    const completedAt = new Date(completedMs).toISOString();
    const analysts = input.analysts ?? {};
    const run: AgentPipelineRun = {
      id,
      symbol: ctx.symbol,
      created_at: createdAt,
      taro_json: analysts.taro_json ?? null,
      diana_json: analysts.diana_json ?? null,
      nova_json: analysts.nova_json ?? null,
      vibe_json: analysts.vibe_json ?? null,
      bull_json: analysts.bull_json ?? null,
      bear_json: analysts.bear_json ?? null,
      bull2_json: analysts.bull2_json ?? null,
      ace_json: analysts.ace_json ?? null,
      risky_json: analysts.risky_json ?? null,
      safe_json: analysts.safe_json ?? null,
      neutral_json: analysts.neutral_json ?? null,
      pm_json: analysts.pm_json ?? null,
      final_decision: input.finalDecision ?? 'HOLD',
      confidence: input.confidence ?? null,
      entry_price: input.entryPrice ?? null,
      stop_loss: input.stopLoss ?? null,
      take_profit: input.takeProfit ?? null,
      rationale: input.rationale ?? input.rejectReason ?? '',
      status: input.status,
      completed_at: completedAt,
      expires_at: new Date(completedMs + PIPELINE_SIGNAL_TTL_MS).toISOString(),
      source: input.fellBackToRule ? 'rule_fallback' : 'ai_pipeline',
      invalidation_level: input.invalidationLevel ?? null,
      grid_type: input.gridType ?? null,
      market_context: {
        price: ctx.price,
        atrPct: ctx.atrPct,
        change24hPct: ctx.change24hPct,
        indicators: ctx.indicators,
        sentiment: ctx.sentiment,
        newsCount: ctx.news.length,
      },
    };
    const runs = readPipelineRuns();
    runs.push(run);
    writePipelineRuns(runs);
    return {
      run,
      orderSide: input.orderSide,
      rejectReason: input.rejectReason,
      fellBackToRule: input.fellBackToRule,
      aiResponses,
      aiFailures,
      gridType: input.gridType ?? null,
    };
  }
}

/** 저장된 최신 신호가 TTL(완료 후 5분) 안인지 */
export function pipelineSignalFresh(run: AgentPipelineRun, nowMs: number): boolean {
  const expires = Date.parse(run.expires_at);
  return Number.isFinite(expires) && nowMs <= expires;
}

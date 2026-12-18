/**
 * 코인선물 AI 에이전트 13명 판정 파이프라인.
 *
 * 1단계 애널리스트 4명(병렬): TARO(기술) · DIANA(기본) · NOVA(뉴스) · VIBE(센티먼트)
 * 2단계 리서치 토론(순차): BULL → BEAR → BULL 재반박
 * 3단계 ACE 1차 판정: BUY/SELL/HOLD + 확신도 + 진입가/손절가/목표가/무효화 레벨
 * 4단계 리스크 위원회 3명(순차): RISKY → SAFE → NEUTRAL
 * 5단계 PM 최종 승인: 승인/수정승인/기각
 *
 * 원칙:
 *  - 모든 판정은 JSON으로 저장(agent_pipeline_runs)되고 근거를 추적할 수 있어야 한다.
 *  - 타임아웃(10초)·전송 실패는 규칙 지표 폴백으로 진행한다(시스템 정지 금지).
 *  - 응답 스키마 위반은 신호 거부(안전 측).
 *  - 확신도 70% 미만·PM 기각·TTL(완료 후 5분) 경과 신호는 주문 금지.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { webGridDataDir } from './futures-web-grid-store';
import type { WebGridSide } from './futures-web-grid-engine';

export const PIPELINE_MODEL_TIMEOUT_MS = 10_000;
export const PIPELINE_MIN_CONFIDENCE = 70;
export const PIPELINE_SIGNAL_TTL_MS = 5 * 60_000;
export const PIPELINE_MAX_RUNS_PER_DAY = 20;

export type PipelineAgentName =
  | 'taro' | 'diana' | 'nova' | 'vibe'
  | 'bull' | 'bear' | 'bull2'
  | 'ace'
  | 'risky' | 'safe' | 'neutral'
  | 'pm';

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
  };
  /** 기본적 데이터(시총·거래대금·공급량). 제공처가 없으면 null — 지어내지 않는다. */
  fundamentals: { marketCapUsd: number | null; volume24hUsd: number | null; circulatingSupply: number | null } | null;
  news: { title: string; source: string; publishedAt: string }[];
  sentiment: { fearGreedIndex: number | null; label: string | null };
  /** 같은 종목 과거 판정 회고 — 자기 보정용 */
  pastReview: { decisions: string; priceSinceDecisionPct: number | null } | null;
  ruleFallback: { side: WebGridSide; reason: string } | null;
};

type AiCallResult = { ok: true; text: string; provider: string } | { ok: false; error: string; timedOut: boolean; rateLimited: boolean };
export type PipelineAiCaller = (input: { agent: PipelineAgentName; system: string; user: string; timeoutMs: number }) => Promise<AiCallResult>;

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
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

/** 기본 Gemini(구글) 호출 — 실패 시 Groq 폴백. 두 경로 모두 10초 타임아웃. */
export function createDefaultPipelineAiCaller(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): PipelineAiCaller {
  const geminiKey = env.GEMINI_API_KEY?.trim() ?? '';
  const geminiModel = env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite';
  const groqKey = env.GROQ_API_KEY?.trim() ?? '';
  const groqModel = env.GROQ_MODEL?.trim() || 'qwen/qwen3.8-27b';
  const openRouterKey = env.OPENROUTER_API_KEY?.trim() ?? '';
  const openRouterModel = env.OPENROUTER_MODEL?.trim() || 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free';
  return async ({ system, user, timeoutMs }) => {
    const attempt = async (url: string, headers: Record<string, string>, body: unknown): Promise<{ ok: true; text: string } | { ok: false; error: string; timedOut: boolean; rateLimited: boolean }> => {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
      try {
        const response = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: controller.signal });
        if (response.status === 429) return { ok: false, error: 'RATE_LIMITED', timedOut: false, rateLimited: true };
        if (!response.ok) return { ok: false, error: `HTTP_${response.status}`, timedOut: false, rateLimited: false };
        const payload = await response.json() as Record<string, unknown>;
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
    let last: { ok: false; error: string; timedOut: boolean; rateLimited: boolean } = {
      ok: false, error: 'AI_KEYS_NOT_CONFIGURED', timedOut: false, rateLimited: false,
    };
    if (groqKey) {
      const res = await attempt('https://api.groq.com/openai/v1/chat/completions', { authorization: `Bearer ${groqKey}` }, {
        model: groqModel, temperature: 0.2, max_tokens: 600,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      });
      if (res.ok) return { ok: true, text: res.text, provider: `groq:${groqModel}` };
      last = res;
    }
    if (openRouterKey) {
      const res = await attempt('https://openrouter.ai/api/v1/chat/completions', { authorization: `Bearer ${openRouterKey}` }, {
        model: openRouterModel, temperature: 0.2, max_tokens: 800,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      });
      if (res.ok) return { ok: true, text: res.text, provider: `openrouter:${openRouterModel}` };
      last = res;
    }
    if (geminiKey) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent`;
      const first = await attempt(url, { 'x-goog-api-key': geminiKey }, {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { maxOutputTokens: 600, temperature: 0.2, responseMimeType: 'application/json' },
      });
      if (first.ok) return { ok: true, text: first.text, provider: `gemini:${geminiModel}` };
      last = first;
    }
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
  analyst: { keys: ['observation', 'interpretation', 'counterScenario', 'triggers', 'bias'], bias: ['bullish', 'bearish', 'neutral', 'BULLISH', 'BEARISH', 'NEUTRAL'] },
  debate: { keys: ['argument', 'rebuttalOf', 'strength'] },
  ace: { keys: ['decision', 'confidence', 'entry', 'stopLoss', 'takeProfit', 'invalidation', 'rationale'], decisions: ['BUY', 'SELL', 'HOLD'] },
  risk: { keys: ['position', 'argument', 'conditions'] },
  pm: { keys: ['decision', 'rationale'], decisions: ['APPROVE', 'MODIFY', 'REJECT', '승인', '수정승인', '기각'] },
};

function validSchema(kind: keyof typeof SCHEMA, value: unknown): boolean {
  const row = asRecord(value);
  if (!row) return false;
  const spec = SCHEMA[kind] as { keys: string[]; decisions?: string[]; bias?: string[] };
  if (!spec.keys.every((key) => row[key] !== undefined && row[key] !== null && row[key] !== '')) return false;
  if ('decisions' in spec && spec.decisions && !spec.decisions.includes(String(row.decision))) return false;
  if ('bias' in spec && spec.bias && !spec.bias.includes(String(row.bias))) return false;
  if (kind === 'ace') {
    if (!finite(Number(row.confidence)) || Number(row.confidence) < 0 || Number(row.confidence) > 100) return false;
    if (!finite(Number(row.entry)) || !finite(Number(row.stopLoss)) || !finite(Number(row.takeProfit))) return false;
  }
  return true;
}

const ANALYST_BRIEF_SYSTEM = '너는 코인선물 BTCUSDT 분석 에이전트다. 반드시 JSON 객체 하나만 출력한다. 지어낸 수치 금지, 제공된 수치만 인용한다.';

function contextText(ctx: AgentContext): string {
  return JSON.stringify({
    symbol: ctx.symbol, price: ctx.price, atrPct: ctx.atrPct, change24hPct: ctx.change24hPct,
    indicators: ctx.indicators, fundamentals: ctx.fundamentals, news: ctx.news.slice(0, 5),
    sentiment: ctx.sentiment, pastReview: ctx.pastReview, ruleFallback: ctx.ruleFallback,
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
    const result = await callAi({ agent, system, user, timeoutMs });
    if (!result.ok) {
      aiFailures += 1;
      return null;
    }
    aiResponses += 1;
    return parseJsonLoose(result.text) as Record<string, unknown> | null;
  };

  const ctxText = contextText(ctx);

  // ---- 1단계: 애널리스트 4명(병렬) ----
  const analystSpecs: { agent: PipelineAgentName; role: string; focus: string }[] = [
    { agent: 'taro', role: 'TARO(기술적)', focus: '이동평균 배열, RSI, MACD, ATR, 변동성, 캔들 흐름' },
    { agent: 'diana', role: 'DIANA(기본적)', focus: '시가총액, 거래대금, 공급량, 52주 고저' },
    { agent: 'nova', role: 'NOVA(뉴스)', focus: '최신 헤드라인 (코인은 한국어·영어 뉴스)' },
    { agent: 'vibe', role: 'VIBE(센티먼트)', focus: '공포·탐욕 지수, 헤드라인 심리' },
  ];
  const analystResults = await Promise.all(analystSpecs.map(async (spec) => {
    const user = `역할: ${spec.role}. 담당: ${spec.focus}.\n시장 데이터: ${ctxText}\n` +
      '출력 JSON: {"observation":"관찰 수치 인용","interpretation":"해석","counterScenario":"반대 시나리오","triggers":"판단 트리거","bias":"bullish|bearish|neutral"}';
    const parsed = await ask(spec.agent, ANALYST_BRIEF_SYSTEM, user);
    const valid = validSchema('analyst', parsed);
    return { agent: spec.agent, value: valid ? parsed : null };
  }));

  const validAnalystCount = analystResults.filter((row) => row.value != null).length;
  // 4명 중 1명이 실패/스키마 위반이어도 나머지 3명으로 진행한다(과거: 1명만 실패해도 전체를 버림).
  const analystFailed = validAnalystCount < 3;
  if (aiResponses === 0 || analystFailed) {
    // AI 전체 실패 → 규칙 지표 폴백(정지 금지).
    const ruleSide = ctx.ruleFallback?.side ?? null;
    const decision = ruleSide === 'long' ? 'BUY' : ruleSide === 'short' ? 'SELL' : 'HOLD';
    return finish({
      status: decision === 'HOLD' ? 'hold' : 'ai_failed_fallback',
      rejectReason: decision === 'HOLD' ? 'NO_RULE_SIGNAL' : null,
      orderSide: ruleSide,
      fellBackToRule: true,
      finalDecision: decision,
      confidence: ruleSide ? 70 : null,
      rationale: `AI 실패(${aiFailures}건) → 규칙 지표 폴백: ${ctx.ruleFallback?.reason ?? '규칙 신호 없음'}`,
      analysts: Object.fromEntries(analystResults.map((row) => [`${row.agent}_json`, row.value])),
    });
  }

  const taro = analystResults.find((r) => r.agent === 'taro')?.value ?? null;
  const diana = analystResults.find((r) => r.agent === 'diana')?.value ?? null;
  const nova = analystResults.find((r) => r.agent === 'nova')?.value ?? null;
  const vibe = analystResults.find((r) => r.agent === 'vibe')?.value ?? null;
  const analystSummary = JSON.stringify({ taro, diana, nova, vibe });

  // ---- 2단계: 리서치 토론(순차) ----
  const bull = await ask('bull', ANALYST_BRIEF_SYSTEM, `매수(BUY) 논거를 제시하라. 애널리스트 브리핑: ${analystSummary}\n출력 JSON: {"argument":"...","rebuttalOf":"none","strength":0~100}`);
  if (bull != null && !validSchema('debate', bull)) schemaViolation = true;
  const bear = await ask('bear', ANALYST_BRIEF_SYSTEM, `BULL 주장을 직접 반박하라. BULL: ${JSON.stringify(bull)} · 브리핑: ${analystSummary}\n출력 JSON: {"argument":"...","rebuttalOf":"BULL","strength":0~100}`);
  if (bear != null && !validSchema('debate', bear)) schemaViolation = true;
  const bull2 = await ask('bull', ANALYST_BRIEF_SYSTEM, `BEAR 반박에 재반박하라. BEAR: ${JSON.stringify(bear)} · BULL: ${JSON.stringify(bull)}\n출력 JSON: {"argument":"...","rebuttalOf":"BEAR","strength":0~100}`);
  if (bull2 != null && !validSchema('debate', bull2)) schemaViolation = true;
  if (schemaViolation) {
    return finish({
      status: 'rejected_schema', rejectReason: 'AI_SCHEMA_VIOLATION', orderSide: null, fellBackToRule: false,
      analysts: { taro_json: taro, diana_json: diana, nova_json: nova, vibe_json: vibe, bull_json: bull, bear_json: bear, bull2_json: bull2 },
    });
  }

  // ---- 3단계: ACE 1차 판정 ----
  const ace = await ask('ace', ANALYST_BRIEF_SYSTEM,
    `수석 트레이더로서 BUY/SELL/HOLD 1차 판정. 토론: BULL=${JSON.stringify(bull)} BEAR=${JSON.stringify(bear)} BULL재반박=${JSON.stringify(bull2)} · 현재가 ${ctx.price} · 과거회고 ${JSON.stringify(ctx.pastReview)} · 과거 BUY 후 하락이면 확신도를 낮춰라.\n` +
    '출력 JSON: {"decision":"BUY|SELL|HOLD","confidence":0~100,"entry":숫자,"stopLoss":숫자,"takeProfit":숫자,"invalidation":숫자,"rationale":"..."}');
  if (!validSchema('ace', ace)) {
    return finish({
      status: 'rejected_schema', rejectReason: 'ACE_SCHEMA_VIOLATION', orderSide: null, fellBackToRule: false,
      analysts: { taro_json: taro, diana_json: diana, nova_json: nova, vibe_json: vibe, bull_json: bull, bear_json: bear, bull2_json: bull2, ace_json: ace },
    });
  }
  const aceRow = ace as Record<string, unknown>;
  const aceDecision = String(aceRow.decision);
  const confidence = Number(aceRow.confidence);
  if (aceDecision === 'HOLD' || confidence < PIPELINE_MIN_CONFIDENCE) {
    // 확신도 70% 미만이면 HOLD 처리(자동매매 진입 금지)
    return finish({
      status: 'hold', rejectReason: confidence < PIPELINE_MIN_CONFIDENCE ? 'CONFIDENCE_BELOW_70' : 'ACE_HOLD',
      orderSide: null, fellBackToRule: false,
      finalDecision: 'HOLD', confidence, rationale: `ACE ${aceDecision} 확신도 ${confidence}% → 진입 금지`,
      analysts: { taro_json: taro, diana_json: diana, nova_json: nova, vibe_json: vibe, bull_json: bull, bear_json: bear, bull2_json: bull2, ace_json: ace },
      aceRow,
    });
  }

  // ---- 4단계: 리스크 위원회 3명(순차) ----
  const aceText = JSON.stringify(ace);
  const risky = await ask('risky', ANALYST_BRIEF_SYSTEM, `공격적 리스크 위원: 기회비용 관점에서 계획이 과도하게 방어적인지 검토하라. ACE: ${aceText}\n출력 JSON: {"position":"risky","argument":"...","conditions":"..."}`);
  const safe = await ask('safe', ANALYST_BRIEF_SYSTEM, `보수적 리스크 위원: 최악 시나리오·꼬리위험·비중 축소/손절 상향 요구를 제시하라. ACE: ${aceText} RISKY: ${JSON.stringify(risky)}\n출력 JSON: {"position":"safe","argument":"...","conditions":"..."}`);
  const neutral = await ask('neutral', ANALYST_BRIEF_SYSTEM, `중립 리스크 위원: 양측 주장을 가르고 조건부 승인안을 제시하라. ACE: ${aceText} RISKY: ${JSON.stringify(risky)} SAFE: ${JSON.stringify(safe)}\n출력 JSON: {"position":"neutral","argument":"...","conditions":"..."}`);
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
  const pm = await ask('pm', ANALYST_BRIEF_SYSTEM,
    `포트폴리오 매니저: 최종 승인(APPROVE)/수정승인(MODIFY)/기각(REJECT). ACE: ${aceText} · RISKY=${JSON.stringify(risky)} SAFE=${JSON.stringify(safe)} NEUTRAL=${JSON.stringify(neutral)}\n` +
    '출력 JSON: {"decision":"APPROVE|MODIFY|REJECT","rationale":"...","entry":숫자(선택),"stopLoss":숫자(선택),"takeProfit":숫자(선택)}');
  if (!validSchema('pm', pm)) {
    return finish({
      status: 'rejected_schema', rejectReason: 'PM_SCHEMA_VIOLATION', orderSide: null, fellBackToRule: false,
      finalDecision: aceDecision as 'BUY' | 'SELL', confidence,
      analysts: { taro_json: taro, diana_json: diana, nova_json: nova, vibe_json: vibe, bull_json: bull, bear_json: bear, bull2_json: bull2, ace_json: ace, risky_json: risky, safe_json: safe, neutral_json: neutral, pm_json: pm },
      aceRow,
    });
  }
  const pmRow = pm as Record<string, unknown>;
  const pmDecisionRaw = String(pmRow.decision);
  const rejected = pmDecisionRaw === 'REJECT' || pmDecisionRaw === '기각';
  const side: WebGridSide = aceDecision === 'BUY' ? 'long' : 'short';
  return finish({
    status: rejected ? 'hold' : 'signal',
    rejectReason: rejected ? 'PM_REJECTED' : null,
    orderSide: rejected ? null : side,
    fellBackToRule: false,
    finalDecision: aceDecision as 'BUY' | 'SELL',
    confidence,
    rationale: String(pmRow.rationale ?? aceRow.rationale ?? ''),
    entryPrice: Number(pmRow.entry ?? aceRow.entry),
    stopLoss: Number(pmRow.stopLoss ?? aceRow.stopLoss),
    takeProfit: Number(pmRow.takeProfit ?? aceRow.takeProfit),
    invalidationLevel: finite(Number(aceRow.invalidation)) ? Number(aceRow.invalidation) : null,
    analysts: { taro_json: taro, diana_json: diana, nova_json: nova, vibe_json: vibe, bull_json: bull, bear_json: bear, bull2_json: bull2, ace_json: ace, risky_json: risky, safe_json: safe, neutral_json: neutral, pm_json: pm },
  });

  function finish(input: {
    status: AgentPipelineRun['status'];
    rejectReason: string | null;
    orderSide: WebGridSide | null;
    fellBackToRule: boolean;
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
    };
  }
}

/** 저장된 최신 신호가 TTL(완료 후 5분) 안인지 */
export function pipelineSignalFresh(run: AgentPipelineRun, nowMs: number): boolean {
  const expires = Date.parse(run.expires_at);
  return Number.isFinite(expires) && nowMs <= expires;
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runAgentPipeline, type AgentContext, type PipelineAiCaller } from './futures-web-grid-agent-pipeline';

const NOW = Date.parse('2026-12-19T03:00:00.000Z');

function ctx(overrides: Partial<AgentContext> = {}): AgentContext {
  return {
    symbol: 'ETHUSDT', price: 100, atrPct: 0.8, change24hPct: 1.2,
    indicators: { ema20: 99, ema60: 98, rsi14: 55, macdHistogram: 0.4, atrPct: 0.8, trend: 'up', high52w: 110, low52w: 90 },
    fundamentals: null, news: [], sentiment: { fearGreedIndex: null, label: null }, pastReview: null, ruleFallback: null,
    ...overrides,
  };
}

function fakeAi(ace: Record<string, unknown>): PipelineAiCaller {
  return async ({ agent, user }) => {
    let body: Record<string, unknown>;
    if (agent === 'taro' || agent === 'diana' || agent === 'nova' || agent === 'vibe') {
      body = { observation: 'o', interpretation: 'i', counterScenario: 'c', triggers: 't', bias: 'neutral' };
    } else if (agent === 'bull') {
      // 토론 3턴은 묶음 1콜로 응답한다.
      body = {
        bull: { argument: '매수', rebuttalOf: 'none', strength: 50 },
        bear: { argument: '반박', rebuttalOf: 'BULL', strength: 50 },
        bull2: { argument: '재반박', rebuttalOf: 'BEAR', strength: 50 },
      };
    } else if (agent === 'ace') {
      body = ace;
    } else if (agent === 'risky' || agent === 'safe' || agent === 'neutral') {
      body = { position: agent, argument: '의견', conditions: '조건' };
    } else {
      body = { decision: 'APPROVE', rationale: '승인' };
    }
    return { ok: true, text: JSON.stringify(body), provider: 'test' };
  };
}

async function withDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'web-grid-pipe-'));
  const prev = process.env.FUTURES_WEB_GRID_DIR;
  process.env.FUTURES_WEB_GRID_DIR = dir;
  try { await run(dir); } finally {
    if (prev == null) delete process.env.FUTURES_WEB_GRID_DIR; else process.env.FUTURES_WEB_GRID_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  }
}

test('AI 추세 확인: HOLD+sideways 확신도 70+ 이면 횡보형 그리드 신호(현재가 박스 하단이면 롱)', async () => {
  await withDir(async () => {
    const result = await runAgentPipeline({
      ctx: ctx({ price: 95 }), nowMs: NOW, existingRuns: [],
      callAi: fakeAi({ decision: 'HOLD', gridType: 'sideways', confidence: 78, entry: 95, stopLoss: 90, takeProfit: 105, invalidation: 89, rationale: '박스권' }),
    });
    assert.equal(result.run.status, 'signal');
    assert.equal(result.gridType, 'sideways');
    assert.equal(result.run.grid_type, 'sideways');
    assert.equal(result.orderSide, 'long');
    assert.equal(result.run.final_decision, 'HOLD');
  });
});

test('AI 추세 확인: SELL+down 이면 하락형 숏 그리드 신호, PM 응답 실패는 ACE 판정 유지', async () => {
  await withDir(async () => {
    const base = fakeAi({ decision: 'SELL', gridType: 'down', confidence: 81, entry: 100, stopLoss: 104, takeProfit: 92, invalidation: 105, rationale: '하락추세' });
    const callAi: PipelineAiCaller = async (input) => {
      if (input.agent === 'pm') return { ok: false, error: 'HTTP_503', timedOut: false, rateLimited: false };
      return base(input);
    };
    const result = await runAgentPipeline({ ctx: ctx(), nowMs: NOW, existingRuns: [], callAi });
    assert.equal(result.run.status, 'signal');
    assert.equal(result.gridType, 'down');
    assert.equal(result.orderSide, 'short');
    assert.equal(result.run.final_decision, 'SELL');
    assert.ok(result.run.rationale.includes('PM 응답 실패'));
  });
});

test('횡보형이라도 상승추세에서 숏 신호는 버린다(SOL 역추세 숏 방지)', async () => {
  await withDir(async () => {
    const result = await runAgentPipeline({
      ctx: ctx({ price: 105 }), nowMs: NOW, existingRuns: [],
      callAi: fakeAi({ decision: 'HOLD', gridType: 'sideways', confidence: 78, entry: 105, stopLoss: 100, takeProfit: 110, invalidation: 99, rationale: '박스권' }),
    });
    assert.equal(result.orderSide, null);
    assert.equal(result.run.status, 'hold');
    assert.equal(result.rejectReason, 'SIDEWAYS_COUNTER_TREND');
  });
});

test('묶음 호출: 분석가 4명·토론 3턴·리스크 3명은 각 1콜로 묶여 전체 5콜만 사용한다', async () => {
  await withDir(async () => {
    const agents: string[] = [];
    const base = fakeAi({ decision: 'BUY', gridType: 'up', confidence: 82, entry: 100, stopLoss: 98, takeProfit: 104, invalidation: 97.5, rationale: '상승추세' });
    const callAi: PipelineAiCaller = async (input) => {
      agents.push(input.agent);
      if (input.agent === 'analysts') {
        const one = { observation: 'o', interpretation: 'i', counterScenario: 'c', triggers: 't', bias: 'bullish' };
        return { ok: true, text: JSON.stringify({ taro: one, diana: one, nova: one, vibe: one }), provider: 'test' };
      }
      if (input.agent === 'risk_group') {
        return { ok: true, text: JSON.stringify({
          risky: { position: 'risky', argument: 'a', conditions: 'c' },
          safe: { position: 'safe', argument: 'a', conditions: 'c' },
          neutral: { position: 'neutral', argument: 'a', conditions: 'c' },
        }), provider: 'test' };
      }
      return base(input);
    };
    const result = await runAgentPipeline({ ctx: ctx(), nowMs: NOW, existingRuns: [], callAi });
    assert.equal(result.run.status, 'signal');
    assert.equal(result.orderSide, 'long');
    assert.deepEqual(agents, ['analysts', 'bull', 'ace', 'risk_group', 'pm']);
  });
});

test('품질 필터 호환: AI가 대칭(1:1) 목표가를 내도 목표가를 최소 손익비 1.5로 투영한다', async () => {
  await withDir(async () => {
    const result = await runAgentPipeline({
      ctx: ctx(), nowMs: NOW, existingRuns: [],
      callAi: fakeAi({ decision: 'BUY', gridType: 'up', confidence: 82, entry: 100, stopLoss: 98, takeProfit: 102, invalidation: 97.5, rationale: '대칭' }),
    });
    assert.equal(result.run.status, 'signal');
    assert.equal(result.run.entry_price, 100);
    assert.equal(result.run.stop_loss, 98);
    assert.ok(Math.abs(Number(result.run.take_profit) - 103) < 1e-9, `tp=${result.run.take_profit}`);
  });
});

test('ACE 응답 없음(제공자 전원 실패)은 스키마 위반이 아니라 규칙 폴백으로 이어간다', async () => {
  await withDir(async () => {
    const base = fakeAi({ decision: 'BUY', gridType: 'up', confidence: 82, entry: 100, stopLoss: 98, takeProfit: 104, invalidation: 97.5, rationale: '상승' });
    const callAi: PipelineAiCaller = async (input) => {
      if (input.agent === 'ace') return { ok: false, error: 'RATE_LIMITED_DAILY', timedOut: false, rateLimited: true };
      return base(input);
    };
    const result = await runAgentPipeline({
      ctx: ctx({ ruleFallback: { side: 'long', reason: 'EMA20>EMA60 · RSI 33.5' } }),
      nowMs: NOW, existingRuns: [], callAi,
    });
    assert.equal(result.run.status, 'ai_failed_fallback');
    assert.equal(result.orderSide, 'long');
    assert.equal(result.fellBackToRule, true);
    assert.ok(result.run.rationale.includes('ACE 응답 없음'));
  });
});

test('ACE HOLD 응답은 진입가·손절가·목표가가 비어 있어도 유효(스키마 위반 아님)', async () => {
  await withDir(async () => {
    const result = await runAgentPipeline({
      ctx: ctx(), nowMs: NOW, existingRuns: [],
      callAi: fakeAi({ decision: 'HOLD', gridType: 'sideways', confidence: 62, rationale: '관망' }),
    });
    assert.notEqual(result.run.status, 'rejected_schema');
    assert.equal(result.run.final_decision, 'HOLD');
  });
});

test('ACE snake_case 키·소문자 decision 도 정규화해 처리한다', async () => {
  await withDir(async () => {
    const base = fakeAi({ decision: 'buy', gridType: 'up', confidence: 84, entry: 100, stopLoss: 98, takeProfit: 104, invalidation: 97, rationale: '상승' });
    const callAi: PipelineAiCaller = async (input) => {
      if (input.agent === 'ace') {
        return { ok: true, text: JSON.stringify({ decision: 'buy', gridType: 'up', confidence: 84, entry: 100, stop_loss: 98, take_profit: 104, invalidation: 97, rationale: '상승' }), provider: 'test' };
      }
      return base(input);
    };
    const result = await runAgentPipeline({ ctx: ctx(), nowMs: NOW, existingRuns: [], callAi });
    assert.equal(result.run.status, 'signal');
    assert.equal(result.orderSide, 'long');
  });
});

test('분석가 묶음이 래퍼·snake_case 로 와도 스키마 정규화로 통과한다', async () => {
  await withDir(async () => {
    const base = fakeAi({ decision: 'BUY', gridType: 'up', confidence: 82, entry: 100, stopLoss: 98, takeProfit: 104, invalidation: 97.5, rationale: '상승' });
    const one = { observation: 'o', interpretation: 'i', counter_scenario: 'c', triggers: 't', bias: 'Bullish' };
    const callAi: PipelineAiCaller = async (input) => {
      if (input.agent === 'analysts') {
        return { ok: true, text: JSON.stringify({ analysts: { taro: one, diana: one, nova: one, vibe: one } }), provider: 'test' };
      }
      if (input.agent === 'risk_group') {
        return { ok: true, text: JSON.stringify({ risk: {
          risky: { position: 'risky', argument: 'a', conditions: 'c' },
          safe: { position: 'safe', argument: 'a', conditions: 'c' },
          neutral: { position: 'neutral', argument: 'a', conditions: 'c' },
        } }), provider: 'test' };
      }
      return base(input);
    };
    const result = await runAgentPipeline({ ctx: ctx(), nowMs: NOW, existingRuns: [], callAi });
    assert.equal(result.run.status, 'signal');
    assert.equal(result.orderSide, 'long');
  });
});

test('제공자 한도 소진 시 분석가 개별 재시도 4콜을 낭비하지 않고 바로 규칙 폴백한다', async () => {
  await withDir(async () => {
    const agents: string[] = [];
    const callAi: PipelineAiCaller = async (input) => {
      agents.push(input.agent);
      return { ok: false, error: 'RATE_LIMITED_DAILY', timedOut: false, rateLimited: true };
    };
    const result = await runAgentPipeline({ ctx: ctx(), nowMs: NOW, existingRuns: [], callAi });
    assert.deepEqual(agents, ['analysts']);
    assert.equal(result.fellBackToRule, true);
    assert.equal(result.aiFailures, 1);
  });
});

test('리스크 번들 실패 시 개별 위원 3콜·PM 콜을 생략하고 ACE 판정을 유지한다', async () => {
  await withDir(async () => {
    const agents: string[] = [];
    const base = fakeAi({ decision: 'BUY', gridType: 'up', confidence: 82, entry: 100, stopLoss: 98, takeProfit: 104, invalidation: 97.5, rationale: '상승' });
    const one = { observation: 'o', interpretation: 'i', counterScenario: 'c', triggers: 't', bias: 'bullish' };
    const callAi: PipelineAiCaller = async (input) => {
      agents.push(input.agent);
      if (input.agent === 'risk_group') return { ok: false, error: 'RATE_LIMITED_DAILY', timedOut: false, rateLimited: true };
      if (input.agent === 'analysts') {
        return { ok: true, text: JSON.stringify({ taro: one, diana: one, nova: one, vibe: one }), provider: 'test' };
      }
      return base(input);
    };
    const result = await runAgentPipeline({ ctx: ctx(), nowMs: NOW, existingRuns: [], callAi });
    assert.deepEqual(agents, ['analysts', 'bull', 'ace', 'risk_group']);
    assert.equal(result.run.status, 'signal');
    assert.equal(result.orderSide, 'long');
  });
});

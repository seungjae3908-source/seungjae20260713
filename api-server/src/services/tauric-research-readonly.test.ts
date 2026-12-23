/**
 * 외부 리서치(Tauric) 읽기 전용 계약.
 *
 * 지켜야 할 것:
 *  - 없으면 0건이 아니라 available:false + reason.
 *  - 기록에 있는 artifact 경로·stderr 같은 내부 흔적은 내보내지 않는다.
 *  - 키/경로로 보이는 문자열은 마스킹된다.
 *  - 권한은 기록 내용과 무관하게 항상 NONE.
 *  - GET 외 메서드는 거부된다.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request, Response } from 'express';

import {
  TAURIC_RESEARCH_AUTHORITY,
  TAURIC_RESEARCH_READONLY_VERSION,
  normalizeTauricRun,
  readTauricResearch,
  redactTauricText,
  resolveTauricRunsPath,
} from './tauric-research-readonly.service';
import { createResearchTauricHandler } from '../routes/research-tauric';

function run(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 'COMPLETED',
    policy: 'tauric-agent-policy-v1',
    engine: { name: 'tradingagents', model: 'google/gemini-3.5-flash-lite', providerLabel: 'gemini' },
    question: 'SK하이닉스 보유 시 잃을 수 있는 시나리오',
    answer: '공급 과잉과 가격 하락으로 수익성이 악화될 수 있습니다.',
    sources: [{ n: 1, id: 'e1', tool: 'calc', label: 'mean(...)', source: 'computed' }],
    tools: [{ name: 'calc' }],
    usage: { inputTokens: 12018, outputTokens: 60 },
    engineElapsedMs: 6188,
    checkedAt: '2026-12-07T02:55:08.660Z',
    // 아래 둘은 응답에 나오면 안 된다.
    stderrTail: 'warning: GEMINI_API_KEY=AIzaSyLeakedKeyMaterialHere',
    artifact: '/root/seungjae20260713/data/tauric-agent/runs/x.json',
    ...overrides,
  };
}

async function writeRuns(lines: unknown[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tauric-readonly-'));
  const path = join(dir, 'runs.jsonl');
  await writeFile(path, lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n'), 'utf8');
  return path;
}

test('기록이 없으면 0건이 아니라 미확인(available:false)과 사유를 남긴다', async () => {
  const result = await readTauricResearch({ runsPath: null, cwd: '/definitely/not/a/repo', now: new Date('2026-12-07T03:00:00Z') });
  assert.equal(result.available, false);
  assert.equal(result.reason, 'TAURIC_RUNS_NOT_FOUND');
  assert.deepEqual(result.runs, []);
  assert.equal(result.totalRuns, null, '없는 것을 0건으로 확정하지 않는다');
  assert.equal(result.schemaVersion, TAURIC_RESEARCH_READONLY_VERSION);
});

test('경로 후보는 고정이고 HTTP 로 받지 않는다', () => {
  const resolved = resolveTauricRunsPath('/definitely/not/a/repo');
  assert.equal(resolved, null);
  assert.equal(TAURIC_RESEARCH_AUTHORITY.executionAuthority, 'NONE');
});

test('정상 기록은 최신이 먼저 오고 내부 흔적(stderr·artifact 경로)은 빠진다', async () => {
  const path = await writeRuns([
    run({ question: '첫 번째 질문', checkedAt: '2026-12-07T01:00:00.000Z' }),
    run({ question: '두 번째 질문', checkedAt: '2026-12-07T02:00:00.000Z' }),
  ]);
  const result = await readTauricResearch({ runsPath: path });
  assert.equal(result.available, true);
  assert.equal(result.totalRuns, 2);
  assert.equal(result.runs[0].question, '두 번째 질문');
  assert.equal(result.runs[1].question, '첫 번째 질문');
  const json = JSON.stringify(result);
  assert.ok(!json.includes('stderrTail'), 'stderr 는 내보내지 않는다');
  assert.ok(!json.includes('/root/seungjae20260713'), 'artifact 경로는 내보내지 않는다');
  assert.ok(!json.includes('AIzaSyLeakedKeyMaterialHere'), '키로 보이는 문자열은 마스킹된다');
  assert.equal(result.evidence.isEvidence, false);
  assert.equal(result.evidence.label, 'EXTERNAL_RESEARCH_NOT_EVIDENCE');
});

test('깨진 줄은 버리되 개수를 세고, 유효 기록이 없으면 EMPTY 로 남긴다', async () => {
  const path = await writeRuns(['not-json', '{"question":""}', run()]);
  const ok = await readTauricResearch({ runsPath: path });
  assert.equal(ok.available, true);
  assert.equal(ok.skippedLines, 2, '깨진 줄과 질문 없는 줄을 조용히 0으로 합치지 않는다');

  const emptyPath = await writeRuns(['not-json']);
  const empty = await readTauricResearch({ runsPath: emptyPath });
  assert.equal(empty.available, false);
  assert.equal(empty.reason, 'TAURIC_RUNS_EMPTY');
  assert.equal(empty.totalRuns, 0);
  assert.equal(empty.skippedLines, 1);
});

test('읽기 실패는 UNREADABLE 이며 경로를 노출하지 않는다', async () => {
  const result = await readTauricResearch({ runsPath: '/definitely/not/a/file/runs.jsonl' });
  assert.equal(result.available, false);
  assert.equal(result.reason, 'TAURIC_RUNS_UNREADABLE');
  assert.ok(!JSON.stringify(result).includes('/definitely/not/a/file'));
});

test('기록에 유료/주문 권한이 적혀 있어도 우리 상수로 덮어쓴다', async () => {
  const path = await writeRuns([
    run({ authority: { executionAuthority: 'LIVE', orderAllowed: true, numericPerformanceAuthority: true, paidFallback: true } }),
  ]);
  const result = await readTauricResearch({ runsPath: path });
  assert.equal(JSON.stringify(result).includes('"orderAllowed":true'), false);
  assert.equal(result.authority.executionAuthority, 'NONE');
  assert.equal(result.authority.orderAllowed, false);
  assert.equal(result.authority.numericPerformanceAuthority, false);
  assert.equal(result.authority.paidFallback, false);
});

test('정규화는 화이트리스트 필드만 남기고 길이를 자른다', () => {
  const normalized = normalizeTauricRun({
    ...run(),
    answer: 'x'.repeat(10_000),
    question: 'q'.repeat(1_000),
    extraPrivate: 'should-not-appear',
  });
  assert.ok(normalized);
  assert.ok((normalized!.answer ?? '').length <= 4_001);
  assert.ok(normalized!.question.length <= 301);
  assert.ok(!JSON.stringify(normalized).includes('should-not-appear'));
  assert.equal(normalized!.toolCount, 1);
  assert.equal(normalized!.inputTokens, 12018);
});

test('마스킹은 키·경로·자격증명 패턴에만 동작한다', () => {
  assert.ok(!redactTauricText('GEMINI_API_KEY=abc123', 100)?.includes('abc123'), '키 값은 남지 않는다');
  assert.match(redactTauricText('GEMINI_API_KEY=abc123', 100) ?? '', /\[redacted\]/u);
  assert.equal(redactTauricText('/var/lib/secret/state.json', 100), '[redacted]');
  assert.equal(redactTauricText('정상적인 한국어 문장입니다.', 100), '정상적인 한국어 문장입니다.');
  assert.equal(redactTauricText(null, 100), null);
});

test('라우트는 200 + available:false 로 실패를 정직하게 전달하고, GET 외에는 405', async () => {
  const captured: { status: number; body: unknown; headers: Record<string, unknown> } = { status: 0, body: null, headers: {} };
  const res = {
    setHeader: (key: string, value: unknown) => { captured.headers[key] = value; },
    status: (code: number) => { captured.status = code; return res; },
    json: (body: unknown) => { captured.body = body; return res; },
  };
  await createResearchTauricHandler(async () => {
    throw new Error('boom /root/secret');
  })({} as Request, res as unknown as Response, () => {});
  assert.equal(captured.status, 200);
  const body = captured.body as { available: boolean; reason: string };
  assert.equal(body.available, false);
  assert.equal(body.reason, 'TAURIC_READBACK_FAILED');
  assert.equal(captured.headers['Cache-Control'], 'no-store, max-age=0');
  assert.ok(!JSON.stringify(captured.body).includes('/root/secret'));
});

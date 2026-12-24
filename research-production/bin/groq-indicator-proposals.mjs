#!/usr/bin/env node
// 그록(무료) 지표 아이디어 제안 실행기. 24/7 타이머가 주기적으로 호출한다.
// 사용법: node research-production/bin/groq-indicator-proposals.mjs [--state-root dir] [--out path] [--research-sha sha]
// 한도(429)에 걸리면 그록 전용 게이트 파일에 기록하고 멈춘다. 유료 대체는 없다.
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runGroqIndicatorProposalsV1 } from '../src/groq-indicator-proposals-v1.mjs';

const args = process.argv.slice(2);
const argValue = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const stateRoot = argValue('--state-root', process.env.RESEARCH_PRODUCTION_STATE_ROOT?.trim() || '/var/lib/investment-research-production');
const outPath = argValue('--out', join(stateRoot, 'groq-research', 'latest.json'));
const researchCodeSha = argValue('--research-sha', process.env.RESEARCH_CODE_SHA ?? process.env.GITHUB_SHA ?? '');

let payload;
try {
  payload = await runGroqIndicatorProposalsV1({ stateRoot, outPath, researchCodeSha });
} catch (error) {
  const failure = {
    contract: 'groq-indicator-proposals/v1',
    status: 'FAILED',
    generatedAt: new Date().toISOString(),
    provider: 'groq',
    reason: String(error?.message ?? error).slice(0, 300),
    executionAuthority: 'NONE',
  };
  try {
    await mkdir(dirname(outPath), { recursive: true, mode: 0o750 });
    await appendFile(join(dirname(outPath), 'runs.jsonl'), `${JSON.stringify(failure)}\n`, { mode: 0o640 });
  } catch { /* 기록 실패는 원래 오류를 가리지 않는다 */ }
  console.error(`[groq-indicator-proposals] FAILED: ${failure.reason}`);
  process.exit(1);
}

const summary = {
  status: payload.status,
  generatedAt: payload.generatedAt,
  model: payload.model,
  proposals: payload.proposals?.length ?? 0,
  reason: payload.reason ?? null,
  nextRunAt: payload.nextRunAt ?? null,
};
console.log(JSON.stringify(summary));
// 키 없음·모델 미승인은 설정 문제이고, 한도 정지는 정상 동작이다. 둘 다 실패 코드로 남기지 않되
// 상태는 latest.json에 그대로 보이게 한다.
if (payload.status === 'FAILED') process.exit(1);

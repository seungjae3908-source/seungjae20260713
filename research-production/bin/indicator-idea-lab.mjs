#!/usr/bin/env node
// 지표 아이디어 연구소 실행기. 24/7 타이머가 주기적으로 호출한다.
// 사용법: node research-production/bin/indicator-idea-lab.mjs [--out path] [--candle-dir dir] [--stocks-dir dir] [--cost-table path]
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runIndicatorIdeaLabV1, DEFAULT_COST_TABLE_PATH_V1 } from '../src/indicator-idea-lab-v1.mjs';

const args = process.argv.slice(2);
const argValue = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const stateRoot = argValue('--state-root', process.env.RESEARCH_PRODUCTION_STATE_ROOT?.trim() || '/var/lib/investment-research-production');
const outPath = argValue('--out', join(stateRoot, 'indicator-lab', 'latest.json'));
const historyPath = join(dirname(outPath), 'runs.jsonl');
const costTablePath = argValue('--cost-table', process.env.MARKET_PREDICTION_LAB_ROOT
  ? join(process.env.MARKET_PREDICTION_LAB_ROOT, 'docs', 'research-loop', 'costs.json')
  : DEFAULT_COST_TABLE_PATH_V1);

const startedAt = Date.now();
let payload;
try {
  payload = await runIndicatorIdeaLabV1({
    outPath,
    costTablePath,
    candleDir: argValue('--candle-dir') ?? undefined,
    stocksDir: argValue('--stocks-dir') ?? undefined,
  });
} catch (error) {
  // 실패를 조용히 0건 성공처럼 남기지 않는다. 실패 기록을 남기고 0이 아닌 코드로 끝낸다.
  const failure = {
    contract: 'indicator-idea-lab/v1',
    status: 'FAILED',
    generatedAt: new Date().toISOString(),
    reason: String(error?.message ?? error).slice(0, 300),
    executionAuthority: 'NONE',
  };
  try {
    await mkdir(dirname(outPath), { recursive: true, mode: 0o750 });
    await appendFile(historyPath, `${JSON.stringify({ ...failure, durationMs: Date.now() - startedAt })}\n`, { mode: 0o640 });
  } catch { /* 기록 실패는 원래 오류를 가리지 않는다 */ }
  console.error(`[indicator-idea-lab] FAILED: ${failure.reason}`);
  process.exit(1);
}

const summary = {
  status: 'COMPLETED',
  generatedAt: payload.generatedAt,
  durationMs: payload.durationMs,
  dataAsOf: payload.dataAsOf,
  rules: payload.effort.rulesInCatalog,
  attempts: payload.effort.attempts,
  survivors: payload.survivors.length,
  lanes: payload.universe.length,
  models: payload.models.filter((m) => m.trained).length,
};
try {
  await mkdir(dirname(historyPath), { recursive: true, mode: 0o750 });
  await appendFile(historyPath, `${JSON.stringify(summary)}\n`, { mode: 0o640 });
} catch (error) {
  console.error(`[indicator-idea-lab] history append failed: ${String(error?.message ?? error).slice(0, 120)}`);
}
console.log(JSON.stringify(summary));

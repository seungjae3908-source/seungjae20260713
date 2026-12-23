import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readWebGridAiUsage, recordWebGridAiAttempt, webGridAiDailyBudget } from './futures-web-grid-ai-usage';

test('AI 호출 장부: 성공·실패·제공자별로 누적하고 날짜가 바뀌면 새로 시작한다', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'web-grid-usage-'));
  const prev = process.env.FUTURES_WEB_GRID_DIR;
  process.env.FUTURES_WEB_GRID_DIR = dir;
  try {
    const day1 = Date.parse('2026-12-20T03:00:00.000Z');
    recordWebGridAiAttempt('gemini', true, day1);
    recordWebGridAiAttempt('gemini', true, day1);
    recordWebGridAiAttempt('failed', false, day1);
    let usage = readWebGridAiUsage(day1);
    assert.equal(usage.date, '2026-12-20');
    assert.equal(usage.ok, 2);
    assert.equal(usage.fail, 1);
    assert.equal(usage.byProvider.gemini?.ok, 2);
    assert.equal(usage.byProvider.failed?.fail, 1);
    // 다음 날(UTC)은 0부터 새로 센다
    const day2 = Date.parse('2026-12-21T00:00:10.000Z');
    usage = readWebGridAiUsage(day2);
    assert.equal(usage.date, '2026-12-21');
    assert.equal(usage.ok + usage.fail, 0);
    // 예산 기본값은 양수
    assert.ok(webGridAiDailyBudget({}) > 0);
  } finally {
    if (prev == null) delete process.env.FUTURES_WEB_GRID_DIR; else process.env.FUTURES_WEB_GRID_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  }
});

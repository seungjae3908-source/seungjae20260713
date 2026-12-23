import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readEngineConfig, writeEngineConfig } from './futures-web-grid-store';
import { syncFuturesWebGridCapitalFromPolicy } from './futures-web-grid-capital-sync.service';

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'wgcapital-'));
}

test('정책 저장 동기화: 코인선물 총금액과 배율·익절/손절을 엔진 설정으로 환산한다', async () => {
  const dir = tempDir();
  try {
    writeEngineConfig({
      capitalKrw: 1_000_000, capitalUsdt: 740.74, fxRate: 1350, fxSource: 'UPBIT:KRW-USDT',
      updatedAt: '2026-12-19T00:00:00.000Z', leverage: 5, tpMarginPct: 3, slMarginPct: 10,
    }, dir);
    const result = await syncFuturesWebGridCapitalFromPolicy({
      maxAssetClassKrw: { crypto_futures: 2_000_000 },
      bitgetLeverage: 5,
      takeProfitPercent: 0.6,
      stopLossPercent: 2,
    }, { dir, readFx: async () => 1355 });
    assert.equal(result.synced, true);
    assert.equal(result.config.capitalKrw, 2_000_000);
    assert.equal(result.config.capitalUsdt, Math.round((2_000_000 / 1355) * 100) / 100);
    assert.equal(result.config.tpMarginPct, 3);
    assert.equal(result.config.slMarginPct, 10);
    const stored = readEngineConfig(dir);
    assert.equal(stored.capitalKrw, 2_000_000);
    assert.equal(stored.capitalUsdt, result.config.capitalUsdt);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('정책 저장 동기화: 값이 그대로면 환율 조회 없이 건너뛰고, 환율 실패 시 기존 설정을 유지한다', async () => {
  const dir = tempDir();
  try {
    writeEngineConfig({
      capitalKrw: 1_300_000, capitalUsdt: 959.41, fxRate: 1355, fxSource: 'UPBIT:KRW-USDT',
      updatedAt: '2026-12-19T00:00:00.000Z', leverage: 5, tpMarginPct: 3, slMarginPct: 10,
    }, dir);
    let fxCalls = 0;
    const same = await syncFuturesWebGridCapitalFromPolicy({
      maxAssetClassKrw: { crypto_futures: 1_300_000 }, bitgetLeverage: 5, takeProfitPercent: 0.6, stopLossPercent: 2,
    }, { dir, readFx: async () => { fxCalls += 1; return 1355; } });
    assert.equal(same.synced, false);
    assert.equal(same.reason, 'UNCHANGED');
    assert.equal(fxCalls, 0);

    const noFx = await syncFuturesWebGridCapitalFromPolicy({
      maxAssetClassKrw: { crypto_futures: 2_600_000 }, bitgetLeverage: 5, takeProfitPercent: 0.6, stopLossPercent: 2,
    }, { dir, readFx: async () => null });
    assert.equal(noFx.synced, false);
    assert.equal(noFx.reason, 'FX_UNAVAILABLE');
    assert.equal(readEngineConfig(dir).capitalKrw, 1_300_000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

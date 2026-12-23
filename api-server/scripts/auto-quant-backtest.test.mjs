import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAndGate, COST_BPS } from './auto-quant-backtest.mjs';

test('자동 백테스터 게이트: 표본 부족·비용 후 음수·H1/H2 불안정은 탈락한다', () => {
  const few = Array.from({ length: 50 }, (_, i) => ({ sym: 'A', t: Date.UTC(2026, 0, 1 + (i % 10)), net: 1 }));
  assert.equal(evaluateAndGate(few).pass, false);
  assert.ok(evaluateAndGate(few).rejectReasons.includes('SAMPLES_LT_300'));
  // 표본 충분 + 비용 후 양수 + H1/H2 모두 양수 + 양수일 50% 이상 + 종목 분산
  const good = [];
  for (let i = 0; i < 600; i++) good.push({ sym: `S${i % 10}`, t: Date.UTC(2026, 0, 1 + Math.floor(i / 6)), net: i % 5 === 0 ? -0.5 : 1.2 });
  const g = evaluateAndGate(good);
  assert.equal(g.pass, true, g.rejectReasons.join(','));
  const badH2 = good.slice(0, 300).concat(good.slice(300).map((x, i) => ({ ...x, net: i % 2 ? 0.2 : -1.2 })));
  assert.equal(evaluateAndGate(badH2).pass, false);
  assert.ok(COST_BPS.FUTURES === 12 && COST_BPS.SPOT === 20 && COST_BPS.KR === 30 && COST_BPS.US === 7);
});

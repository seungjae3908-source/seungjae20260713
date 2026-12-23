import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTrainTimeframe, parseTrainTimeframes, trainTimeframeEligible } from './train-timeframe';

test('학습 시간봉 기본값은 화면과 같은 5m·4H만 허용한다', () => {
  const allowed = parseTrainTimeframes(undefined);
  assert.deepEqual([...allowed].sort(), ['4H', '5m']);
  assert.equal(trainTimeframeEligible('5m', allowed), true);
  assert.equal(trainTimeframeEligible('4H', allowed), true);
  assert.equal(trainTimeframeEligible('15m', allowed), false);
  assert.equal(trainTimeframeEligible('60m', allowed), false);
  assert.equal(trainTimeframeEligible('1H', allowed), false);
});

test('60m 별칭은 1H 로 정규화된다', () => {
  assert.equal(normalizeTrainTimeframe('60m'), '1H');
  const allowed = parseTrainTimeframes('5m,60m');
  assert.equal(trainTimeframeEligible('1H', allowed), true);
  assert.equal(trainTimeframeEligible('4H', allowed), false);
});

test('env 값이 비어 있으면 시간봉 제한을 두지 않는다', () => {
  const allowed = parseTrainTimeframes('');
  assert.equal(allowed.size, 0);
  assert.equal(trainTimeframeEligible('15m', allowed), true);
  assert.equal(trainTimeframeEligible('1D', allowed), true);
});

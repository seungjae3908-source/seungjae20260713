import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { freshnessLabel, freshnessState } from './freshness-label.ts';

const NOW = 1_800_000_000_000;

describe('실시간 표기 정직성', () => {
  it('조회 실패는 실시간이 아니라 연결 오류다', () => {
    const state = freshnessState({ isError: true, hasData: true, dataUpdatedAt: NOW - 1_000, now: NOW, intervalMs: 8_000 });
    assert.equal(state, 'ERROR');
    assert.match(freshnessLabel(state, 'chart'), /연결 오류/);
  });

  it('데이터가 없으면 확인 필요로 표시한다', () => {
    const state = freshnessState({ isError: false, hasData: false, dataUpdatedAt: 0, now: NOW, intervalMs: 8_000 });
    assert.equal(state, 'UNKNOWN');
    assert.match(freshnessLabel(state, 'account'), /확인 필요/);
  });

  it('최근 갱신이면 실시간으로 표시한다', () => {
    const state = freshnessState({ isError: false, hasData: true, dataUpdatedAt: NOW - 3_000, now: NOW, intervalMs: 8_000 });
    assert.equal(state, 'LIVE');
    assert.equal(freshnessLabel(state, 'chart'), '실시간 차트 생중계');
    assert.equal(freshnessLabel(state, 'account'), '비트겟 계좌 실시간 반영');
  });

  it('3주기를 넘긴 값은 지연으로 표시한다', () => {
    const state = freshnessState({ isError: false, hasData: true, dataUpdatedAt: NOW - 40_000, now: NOW, intervalMs: 8_000 });
    assert.equal(state, 'DELAYED');
    assert.match(freshnessLabel(state, 'chart'), /지연/);
  });

  it('미래 시각/비정상 값은 UNKNOWN 으로 후퇴한다', () => {
    assert.equal(freshnessState({ isError: false, hasData: true, dataUpdatedAt: NOW + 60_000, now: NOW, intervalMs: 8_000 }), 'UNKNOWN');
    assert.equal(freshnessState({ isError: false, hasData: true, dataUpdatedAt: Number.NaN, now: NOW, intervalMs: 8_000 }), 'UNKNOWN');
  });
});

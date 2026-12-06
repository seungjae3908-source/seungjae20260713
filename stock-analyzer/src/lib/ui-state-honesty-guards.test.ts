import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { displayCount, displayCountUnit } from './display-count.ts';

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('UI 상태 정직성 — 미수신을 0/정상으로 표시하지 않는다', () => {
  it('공통 규칙: null/undefined 는 — 또는 미확인, 실제 0 은 0', () => {
    assert.equal(displayCount(null), '—');
    assert.equal(displayCountUnit(null), '미확인');
    assert.equal(displayCount(0), '0');
    assert.equal(displayCountUnit(0), '0건');
  });

  it('자동매매·연구센터·검색기·신호검색기 화면에 0 폴백이 없다', () => {
    const files = {
      '../pages/auto-trading.tsx': ['marketActivity?.pendingOrders ?? 0', 'marketActivity?.todayFilledOrders ?? 0'],
      '../pages/research-center.tsx': ['missedCycles ?? 0', 'failedCount ?? 0'],
      '../pages/signal-scanner.tsx': ['insufficientDataCount ?? 0', 'filteredByStrategyCount ?? 0'],
      '../components/research-center-general.tsx': ['temporal.failedCount ?? 0'],
      '../components/admin-four-market-paper-panel.tsx': ['actual.reserveKrw ?? 0', 'actual.dailyLosingTrades ?? 0'],
    };
    for (const [file, needles] of Object.entries(files)) {
      const source = read(file);
      for (const needle of needles) {
        assert.equal(source.includes(needle), false, `${file} 에 ${needle} 가 남아 있다`);
      }
    }
  });

  it('스캐너는 값이 없을 때 0%·상승으로 단정하지 않는다', () => {
    const page = read('../pages/scanner.tsx');
    assert.equal(page.includes('toNumber(card.breakoutProbability) ?? 0'), false);
    assert.ok(page.includes("toNumber(card.breakoutProbability) == null ? '데이터 없음'"));
    assert.equal(page.includes('const changePercent = toNumber(card.changePercent) ?? 0;'), false);
  });

  it('자동매매 비상정지는 상태 조회 실패 시 정상으로 단정하지 않는다', () => {
    const page = read('../pages/auto-trading.tsx');
    assert.ok(page.includes("runtimeReadError ? '미확인(조회 실패)'"));
    assert.ok(page.includes("runtimeStatus == null ? '미확인'"));
  });

  it('가격 미확인 주문을 0 원가로 계산하지 않고, 등락률 미수신을 0%로 쓰지 않는다', () => {
    const paper = read('../components/paper-trading-panel.tsx');
    assert.ok(paper.includes("if (!(reference > 0)) throw new Error('현재가 미확인 — 주문을 만들 수 없습니다.')"));
    const broadcast = read('../components/chart-broadcast.tsx');
    assert.ok(broadcast.includes("row.changePercent == null ? '—' : formatPercent(row.changePercent)"));
  });

  it('코인 작업공간은 펀딩비 미수신을 0.0000% 로 표시하지 않는다', () => {
    const page = read('../components/crypto-trading-workspace.tsx');
    assert.equal(page.includes('(selectedTicker?.fundingRate ?? 0) * 100'), false);
    assert.ok(page.includes("selectedTicker?.fundingRate == null ? '데이터 없음'"));
    assert.ok(page.includes('text-muted-foreground') && page.includes('selectedTicker?.changePercent24h == null'));
  });
});

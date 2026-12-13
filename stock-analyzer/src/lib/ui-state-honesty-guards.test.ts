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

  // 2026-12-13: 자동매매·연구센터·검색기·신호검색기 화면은 삭제됐다(3화면 전용).
  it('남은 화면에도 0 폴백이 없다', () => {
    const files = {
      '../components/pixel/trading-console.tsx': ['수익금 합계 ?? 0', '승률 ?? 0'],
      '../components/pixel/lab-connection-board.tsx': ['configured.length ?? 0'],
    };
    for (const [file, needles] of Object.entries(files)) {
      const source = read(file);
      for (const needle of needles) {
        assert.equal(source.includes(needle), false, `${file} 에 ${needle} 가 남아 있다`);
      }
    }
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

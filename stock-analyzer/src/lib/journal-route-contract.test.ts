import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
const nav = readFileSync(new URL('./app-navigation.ts', import.meta.url), 'utf8');
const sidebar = readFileSync(new URL('../components/app-sidebar.tsx', import.meta.url), 'utf8');

/**
 * 2026-12-13 대표 결정 계약: 화면은 사무실(/office) · 트레이딩(/trading) · 연구실(/lab) 세 개만 남긴다.
 * 삭제한 화면으로 가는 링크는 404 가 아니라 /office 로 보낸다. 매매일지는 트레이딩 화면 안에서만 본다.
 */
describe('3화면 전용 계약', () => {
  it('세 화면 라우트만 남아 있다', () => {
    for (const path of ['/', '/office', '/trading', '/lab']) {
      assert.ok(app.includes(`<Route path="${path}"`), `App.tsx 에 ${path} 라우트가 있어야 한다`);
    }
    assert.ok(/<Redirect to="\/office" replace \/>/u.test(app), '나머지 경로는 /office 로 보내야 한다');
  });

  it('삭제한 화면 페이지를 import 하지 않는다', () => {
    const removed = [
      'pages/watchlist', 'pages/alerts', 'pages/signal-scanner', 'pages/telegram-signal-order',
      'pages/stock-info', 'pages/detail', 'pages/market-overview', 'pages/unified-asset-search',
      'pages/portfolio', 'pages/portfolio-v2', 'pages/strategy-promotion', 'pages/research-center',
      'pages/research-center-workspace', 'pages/admin', 'pages/agent-hub-control', 'pages/backtests',
      'pages/paper-trading', 'pages/auto-trading', 'pages/auto-rehearsal-preview',
      'pages/ui-builder-layout-control', 'pages/ai-chart', 'pages/ai-chat', 'pages/ai-research-team',
      'pages/technical-workspace', 'pages/recommendations', 'pages/not-found',
    ];
    for (const page of removed) {
      assert.equal(app.includes(page), false, `App.tsx 가 ${page} 를 import 하면 안 된다`);
    }
  });

  it('경로 상수는 세 화면으로 접혀 있다', () => {
    assert.ok(/journal:\s*'\/trading'/u.test(nav), '매매일지는 트레이딩 화면으로 접혀야 한다');
    assert.ok(/scanner:\s*'\/scanner'/u.test(nav), '검색기는 신호검색기 화면(/scanner)으로 열려야 한다');
    assert.ok(/backtests:\s*'\/lab'/u.test(nav), '과거검증은 연구실 화면으로 접혀야 한다');
    assert.ok(/aiChat:\s*'\/lab'/u.test(nav), 'AI 정보는 연구실 화면으로 접혀야 한다');
  });

  it('메뉴는 사무실·트레이딩·연구실 세 개다', () => {
    const groups = nav.match(/label: '(사무실|트레이딩|연구실)'/gu) ?? [];
    assert.ok(groups.length >= 3, '세 화면 메뉴가 정의되어야 한다');
    assert.ok(/SIDEBAR_NAVIGATION/u.test(sidebar), 'app-sidebar.tsx 가 SIDEBAR_NAVIGATION 을 사용해야 한다');
  });
});

import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { describe, it } from 'node:test';

const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
const nav = readFileSync(new URL('./app-navigation.ts', import.meta.url), 'utf8');
const sidebar = readFileSync(new URL('../components/app-sidebar.tsx', import.meta.url), 'utf8');
const panelUrl = new URL('../components/unified-trade-journal-panel.tsx', import.meta.url);
const panel = existsSync(panelUrl) ? readFileSync(panelUrl, 'utf8') : '';

/**
 * 라운드51 계약: 매매일지는 전용 라우트(/journal)와 메뉴를 갖고, 기존 저널 패널을 재사용한다.
 * 새 API 를 만들지 않는다. 메뉴의 실제 원천은 app-navigation.ts 의 APP_NAVIGATION 이다
 * (app-sidebar.tsx 는 SIDEBAR_NAVIGATION 을 그대로 렌더링하므로 여기서 문자열을 찾지 않는다).
 */
describe('매매일지 전용 화면 계약', () => {
  it('전용 라우트가 있다', () => {
    assert.ok(/path="\/journal"/u.test(app), 'App.tsx 에 path="/journal" 라우트가 있어야 한다');
  });

  it('라우트 경로 상수가 정의되어 있다', () => {
    assert.ok(/journal:\s*'\/journal'/u.test(nav), 'app-navigation.ts 의 APP_ROUTES 에 journal 경로가 있어야 한다');
  });

  it('메뉴 항목이 APP_NAVIGATION 에 등록되고 사이드바가 그 원천을 쓴다', () => {
    assert.ok(/\{[^}]*id:\s*'journal'[^}]*href:\s*APP_ROUTES\.journal[^}]*label:\s*'매매일지'/u.test(nav),
      'APP_NAVIGATION 에 id/href/label 이 갖춰진 매매일지 메뉴 항목이 있어야 한다');
    assert.ok(/SIDEBAR_NAVIGATION/u.test(sidebar), 'app-sidebar.tsx 가 SIDEBAR_NAVIGATION 을 사용해야 한다');
  });

  it('기존 저널 패널을 재사용한다', () => {
    assert.equal(existsSync(panelUrl), true);
    assert.ok(/UnifiedTradeJournalPanel|unified-trade-journal-panel/u.test(app), 'App.tsx 가 기존 저널 패널을 사용해야 한다');
  });

  it('목록·상세 표시가 연결되어 있다', () => {
    assert.ok(/data-testid="unified-journal-list"/u.test(panel), '거래 목록 영역이 있어야 한다');
    assert.ok(/data-testid="unified-journal-detail"/u.test(panel), '선택 거래 상세 영역이 있어야 한다');
  });

  it('빈 데이터 상태와 오류 상태를 구분한다', () => {
    assert.ok(/role="alert"/u.test(panel), '오류는 role=alert 로 표시되어야 한다');
    assert.ok(/error\s*\?/u.test(panel), '오류 영역은 error 상태에만 렌더링되어야 한다');
    assert.ok(/data-testid="unified-journal-empty-filter-result"/u.test(panel), '빈 목록 상태는 별도 영역으로 표시되어야 한다');
    assert.ok(!/빈\s*목록[^\n]*role="alert"|role="alert"[^\n]*빈\s*목록/u.test(panel), '빈 상태를 오류로 표시하면 안 된다');
  });
});

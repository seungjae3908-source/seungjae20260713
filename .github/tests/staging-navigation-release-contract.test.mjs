import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

/*
 * 2026-12-13 대표 결정: 화면은 사무실(/office) · 트레이딩(/trading) · 연구실(/lab) 세 개만 남긴다.
 * (검색기 /scanner, 바닥헌터 /hunter 는 상단 탭에서 연다.)
 * 이 계약은 그 결정이 내비게이션·라우터·모바일 탭·구 링크 접기에서 동시에 지켜지는지 검사한다.
 * 지운 화면을 되살리거나, 구 링크를 404 로 두거나, 숨은 메뉴를 다시 끼워 넣으면 실패한다.
 */
const navigation = fs.readFileSync('stock-analyzer/src/lib/app-navigation.ts', 'utf8');
const floor = fs.readFileSync('stock-analyzer/src/pages/floor.tsx', 'utf8');
const app = fs.readFileSync('stock-analyzer/src/App.tsx', 'utf8');

const segment = (text, begin, end) => {
  const a = text.indexOf(begin);
  assert.ok(a >= 0, 'missing release navigation boundary: ' + begin);
  if (end === undefined) return text.slice(a);
  const b = text.indexOf(end, a + begin.length);
  assert.ok(b > a, 'missing release navigation boundary: ' + end);
  return text.slice(a, b);
};

const nav = segment(navigation, 'export const APP_NAVIGATION: readonly NavigationGroup[] = [', 'export const APP_ROUTE_PRESENTATIONS');

test('Three-screen navigation exposes exactly office, trading and lab groups', () => {
  const groups = [...nav.matchAll(/\n  \{\n    id: '([^']+)',\n    href: APP_ROUTES\.([a-zA-Z0-9_]+),\n    label: '([^']+)',/g)]
    .map((match) => ({ id: match[1], route: match[2], label: match[3] }));
  assert.deepEqual(groups, [
    { id: 'home', route: 'office', label: '사무실' },
    { id: 'technical', route: 'trading', label: '트레이딩' },
    { id: 'information', route: 'lab', label: '연구실' },
  ]);
  for (const removedLabel of ['검색기', 'AI차트', '과거검증', '기술매매', '모의매매', '연구센터', '포트폴리오', 'AI 정보', '앱 설정', '회원 관리']) {
    assert.ok(!nav.includes("label: '" + removedLabel + "'"), 'removed navigation menu must stay removed: ' + removedLabel);
  }
  // 그룹마다 메뉴 항목은 자기 자신 하나뿐이다(숨은 하위 메뉴·중복 모의매매 링크 금지).
  const menuLines = nav.split('\n').filter((line) => line.trimStart().startsWith('menu:'));
  assert.equal(menuLines.length, 3);
  for (const line of menuLines) {
    assert.equal((line.match(/\{ id:/g) ?? []).length, 1, 'each group keeps exactly one menu item: ' + line.trim());
  }
  assert.ok(!nav.includes('href: APP_ROUTES.paperTrading'));
  assert.ok(!nav.includes('paperTrading'));
});

test('Removed screens and legacy links fold into the living three screens', () => {
  const routes = segment(navigation, 'export const APP_ROUTES = {', 'export const UNIFIED_SEARCH_ROUTE_CONTRACT');
  const expected = {
    office: '/office', trading: '/trading', lab: '/lab',
    scanner: '/scanner', aiChart: '/trading', autoTrading: '/trading',
    backtests: '/lab', paperTrading: '/trading', marketOverview: '/lab',
    researchCenter: '/lab', portfolio: '/trading', settings: '/office',
    account: '/office', login: '/login', testRoutePrefix: '/__',
  };
  for (const [key, value] of Object.entries(expected)) {
    assert.ok(routes.includes(key + ": '" + value + "'"), 'legacy route must fold into living screen: ' + key + ' -> ' + value);
  }
  for (const removedPath of ["'/research-center'", "'/auto-trading'", "'/paper-trading'", "'/portfolio'", "'/account'"]) {
    assert.ok(!routes.includes(removedPath), 'removed screen path must not stay routable: ' + removedPath);
  }
  const presentations = segment(navigation, 'export const APP_ROUTE_PRESENTATIONS', 'export function cleanAppPath');
  const ids = [...presentations.matchAll(/\{ id: '([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(ids, ['office', 'trading', 'lab', 'login', 'test-only']);
  assert.ok(presentations.includes("testOnly: true"));
  assert.ok(presentations.includes("transient: true"));
});

test('Mobile tabs and floor top tabs match the three-screen contract', () => {
  const mobile = segment(navigation, 'export const MOBILE_NAVIGATION', 'export function mobileTabMatches');
  const tabs = [...mobile.matchAll(/label: '([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(tabs, ['사무실', '트레이딩', '연구실']);
  const floorTabs = segment(floor, 'tabs={[', ']}');
  for (const label of ['연구실', '분석실', '신호검색기', '바닥헌터', '트레이딩']) {
    assert.ok(floorTabs.includes("label: '" + label + "'"), 'missing floor tab: ' + label);
  }
  assert.ok(floorTabs.includes("label: '환경설정'"));
  assert.ok(floor.includes("location.startsWith('/trading') ? 'trading'"));
  assert.ok(floor.includes("location.startsWith('/office') ? 'office'"));
  assert.ok(floor.includes("location.startsWith('/scanner') ? 'scanner'"));
  assert.ok(floor.includes("location.startsWith('/hunter') ? 'hunter'"));
  assert.ok(floor.includes(": 'lab'"), 'lab is the default living screen');
});

test('Router only mounts the living screens and redirects old links to office', () => {
  const router = segment(app, '<Switch>', '</Switch>');
  const mounted = [...router.matchAll(/<Route path="([^"]+)" component=\{FloorAccess\} \/>/g)].map((match) => match[1]);
  assert.deepEqual(mounted, ['/', '/office', '/trading', '/lab', '/scanner', '/hunter']);
  assert.ok(router.includes('<Redirect to="/office" replace />'), 'unknown/removed links must not 404');
  for (const removed of ["path=\"/research-center\"", "path=\"/portfolio\"", "path=\"/account\"", "path=\"/auto-trading\"", "path=\"/paper-trading\"", "path=\"/market-overview\"", "path=\"/alerts\"", "path=\"/stocks\""]) {
    assert.ok(!app.includes(removed), 'removed screen route must not be re-mounted: ' + removed);
  }
  assert.ok(app.includes('<Route path="/login" component={AccountPage} />'), 'login page stays reachable');
  // 레거시 경로는 프로덕션 라우터가 아니라 E2E 전용 하네스(DEV + VITE_PHASE*_E2E)에만 둔다.
  const harness = fs.readFileSync('stock-analyzer/src/e2e-legacy-routes.tsx', 'utf8');
  assert.ok(app.includes('{E2E_LEGACY_ROUTES}') && app.includes('{E2E_PHASE_ROUTES}'), 'e2e harness must be wired as a gated slot');
  for (const flag of ['VITE_PHASE6_E2E', 'VITE_PHASE7_E2E', 'VITE_PHASE11_E2E', 'VITE_PHASE12_E2E']) {
    assert.ok(harness.includes(flag), 'e2e harness must gate on ' + flag);
  }
  const gated = harness.split('export const E2E_LEGACY_ROUTES')[0];
  assert.ok(gated.includes('env.DEV'), 'e2e legacy routes must require DEV');
  assert.ok(gated.includes("env.VITE_PHASE6_E2E === 'true'") || gated.includes('VITE_PHASE6_E2E'), 'e2e legacy routes must require phase flag');
  // E2E_PHASE_ROUTES 도 DEV 게이트를 통과한 phase 플래그에서만 채워진다.
  assert.ok(harness.includes('env.DEV && env.VITE_PHASE12_E2E'), 'phase routes must be DEV-gated');
});

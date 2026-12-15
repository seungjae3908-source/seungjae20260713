import type { MemberCapability } from '../../../packages/member-access/src/index.js';

/*
 * 2026-12-13 대표 결정: 화면은 사무실(/office) · 트레이딩(/trading) · 연구실(/lab) 세 개만 남긴다.
 * 나머지 화면과 그 화면 전용 기능은 삭제했고, 지운 화면을 가리키던 경로 상수는
 * 예전 링크가 404 가 되지 않도록 살아있는 세 화면으로 접어 둔다.
 */
export const APP_ROUTES = {
  home: '/office',
  homeAlias: '/office',
  office: '/office',
  trading: '/trading',
  lab: '/lab',
  assets: '/trading',
  unifiedSearchAlias: '/trading',
  watchlist: '/trading',
  alerts: '/trading',
  stockDetailPrefix: '/trading?symbol=',
  stockInfo: '/trading',
  stockAnalysis: '/trading',
  scanner: '/scanner',
  telegramOrder: '/trading',
  aiChart: '/trading',
  autoTrading: '/trading',
  autoRehearsalPreview: '/trading',
  backtests: '/lab',
  paperTrading: '/trading',
  strategyPromotion: '/lab',
  marketOverview: '/lab',
  recommendations: '/lab',
  aiChat: '/lab',
  researchCenter: '/lab',
  aiResearchTeam: '/lab',
  portfolio: '/trading',
  position: '/trading',
  journal: '/trading',
  assetsPortfolio: '/trading',
  settings: '/office',
  settingsAlias: '/office',
  account: '/office',
  login: '/login',
  admin: '/office',
  adminUiLayouts: '/office',
  adminAgentHub: '/office',
  install: '/office',
  cryptoHomeRedirect: '/trading',
  cryptoSearchRedirect: '/trading',
  cryptoDetailPrefix: '/trading?symbol=',
  testRoutePrefix: '/__',
} as const;

export const UNIFIED_SEARCH_ROUTE_CONTRACT = {
  primaryEntry: APP_ROUTES.assets,
  searchAlias: APP_ROUTES.unifiedSearchAlias,
} as const;

export type NavigationGroupId = 'home' | 'assets' | 'technical' | 'information' | 'settings';
export type NavigationIconId =
  | 'home'
  | 'assets'
  | 'technical'
  | 'information'
  | 'settings'
  | 'search'
  | 'ranking'
  | 'themes'
  | 'watchlist'
  | 'alerts'
  | 'chart'
  | 'power'
  | 'learn'
  | 'market'
  | 'chat'
  | 'portfolio';

export interface NavigationMenuItem {
  id: string;
  href: string;
  label: string;
  icon: NavigationIconId;
  capability?: MemberCapability;
}

export interface NavigationGroup {
  id: NavigationGroupId;
  href: string;
  label: string;
  icon: NavigationIconId;
  capability?: MemberCapability;
  exactPaths?: readonly string[];
  pathPrefixes?: readonly string[];
  menu?: readonly NavigationMenuItem[];
}

export type NavigationFeatureDecision = 'KEEP_VISIBLE' | 'MERGE' | 'DEPRECATE' | 'INTERNAL_ONLY';

export const NAVIGATION_FEATURE_DECISIONS = {
  office: 'KEEP_VISIBLE',
  trading: 'KEEP_VISIBLE',
  lab: 'KEEP_VISIBLE',
} as const satisfies Record<string, NavigationFeatureDecision>;

export function navigationMenuItemIsUserVisible(item: Pick<NavigationMenuItem, 'id'>): boolean {
  const decision: NavigationFeatureDecision | undefined = (
    NAVIGATION_FEATURE_DECISIONS as Partial<Record<string, NavigationFeatureDecision>>
  )[item.id];
  return decision !== 'INTERNAL_ONLY' && decision !== 'DEPRECATE' && decision !== 'MERGE';
}

export interface AppRoutePresentation {
  id: string;
  title: string;
  breadcrumb: readonly string[];
  groupId?: NavigationGroupId;
  exactPaths?: readonly string[];
  pathPrefixes?: readonly string[];
  transient?: boolean;
  testOnly?: boolean;
}

export const JOURNAL_ROUTE_PRESENTATION: AppRoutePresentation = {
  id: 'trading',
  title: '트레이딩',
  breadcrumb: ['트레이딩'],
  groupId: 'technical',
  exactPaths: [APP_ROUTES.trading],
};

/** 남은 세 화면만 메뉴에 올린다. 그룹마다 메뉴 항목은 자기 자신 하나다. */
export const APP_NAVIGATION: readonly NavigationGroup[] = [
  {
    id: 'home',
    href: APP_ROUTES.office,
    label: '사무실',
    icon: 'home',
    exactPaths: ['/', APP_ROUTES.office],
    menu: [{ id: 'office', href: APP_ROUTES.office, label: '사무실', icon: 'home' }],
  },
  {
    id: 'technical',
    href: APP_ROUTES.trading,
    label: '트레이딩',
    icon: 'technical',
    exactPaths: [APP_ROUTES.trading],
    menu: [{ id: 'trading', href: APP_ROUTES.trading, label: '트레이딩', icon: 'technical' }],
  },
  {
    id: 'information',
    href: APP_ROUTES.lab,
    label: '연구실',
    icon: 'information',
    exactPaths: [APP_ROUTES.lab],
    menu: [{ id: 'lab', href: APP_ROUTES.lab, label: '연구실', icon: 'information' }],
  },
] as const;

export const APP_ROUTE_PRESENTATIONS: readonly AppRoutePresentation[] = [
  { id: 'office', title: '사무실', breadcrumb: ['사무실'], groupId: 'home', exactPaths: ['/', APP_ROUTES.office] },
  { id: 'trading', title: '트레이딩', breadcrumb: ['트레이딩'], groupId: 'technical', exactPaths: [APP_ROUTES.trading] },
  { id: 'lab', title: '연구실', breadcrumb: ['연구실'], groupId: 'information', exactPaths: [APP_ROUTES.lab] },
  { id: 'login', title: '로그인', breadcrumb: ['로그인'], exactPaths: [APP_ROUTES.login], transient: true },
  { id: 'test-only', title: '테스트 전용', breadcrumb: ['테스트 전용'], pathPrefixes: [APP_ROUTES.testRoutePrefix], testOnly: true },
] as const;

export function cleanAppPath(location: string): string {
  return location.split('?')[0] || APP_ROUTES.office;
}

export function navigationGroupMatches(group: NavigationGroup, location: string): boolean {
  const path = cleanAppPath(location);
  return Boolean(
    group.exactPaths?.includes(path) ||
    group.pathPrefixes?.some((prefix) => path.startsWith(prefix)),
  );
}

export function navigationMenuItemMatches(item: NavigationMenuItem, location: string): boolean {
  return cleanAppPath(location) === item.href;
}

export function resolveAppRoutePresentation(location: string): AppRoutePresentation | null {
  const path = cleanAppPath(location);
  return APP_ROUTE_PRESENTATIONS.find((item) => Boolean(
    item.exactPaths?.includes(path) ||
    item.pathPrefixes?.some((prefix) => path.startsWith(prefix)),
  )) ?? null;
}

/*
 * Mobile tab bar (<1200px). 세 화면만 남겼으므로 탭도 세 개다.
 */
export type MobileTabId = 'home' | 'assets' | 'scanner' | 'auto-trading' | 'wealth';
export type MobileTabIconId = 'home' | 'assets' | 'search' | 'power' | 'portfolio';

export interface MobileNavigationTab {
  id: MobileTabId;
  href: string;
  label: string;
  icon: MobileTabIconId;
  capability?: MemberCapability;
  exactPaths?: readonly string[];
  pathPrefixes?: readonly string[];
  menu?: readonly NavigationMenuItem[];
}

function navigationGroupById(id: NavigationGroupId): NavigationGroup {
  const group = APP_NAVIGATION.find((item) => item.id === id);
  if (!group) throw new Error(`navigation group missing: ${id}`);
  return group;
}

export const MOBILE_NAVIGATION: readonly MobileNavigationTab[] = [
  {
    id: 'home',
    href: APP_ROUTES.office,
    label: '사무실',
    icon: 'home',
    exactPaths: navigationGroupById('home').exactPaths,
  },
  {
    id: 'scanner',
    href: APP_ROUTES.trading,
    label: '트레이딩',
    icon: 'search',
    exactPaths: navigationGroupById('technical').exactPaths,
  },
  {
    id: 'wealth',
    href: APP_ROUTES.lab,
    label: '연구실',
    icon: 'portfolio',
    exactPaths: navigationGroupById('information').exactPaths,
  },
] as const;

export function mobileTabMatches(tab: MobileNavigationTab, location: string): boolean {
  const path = cleanAppPath(location);
  return Boolean(
    tab.exactPaths?.includes(path) ||
    tab.pathPrefixes?.some((prefix) => path.startsWith(prefix)),
  );
}

/*
 * Desktop sidebar (>=1200px). Sections are the APP_NAVIGATION groups, so the
 * desktop and mobile contracts stay identical.
 */
export interface SidebarSection {
  id: NavigationGroupId;
  label: string;
  items: readonly NavigationMenuItem[];
}

export const SIDEBAR_NAVIGATION: readonly SidebarSection[] = APP_NAVIGATION.map((group) => ({
  id: group.id,
  label: group.label,
  items: group.menu ?? [{ id: group.id, href: group.href, label: group.label, icon: group.icon }],
}));

export function sidebarItemMatches(item: NavigationMenuItem, location: string): boolean {
  const path = cleanAppPath(location);
  if (item.id === 'office' && (path === '/' || path === APP_ROUTES.office)) return true;
  return path === item.href;
}

import { useSyncExternalStore } from 'react';

/**
 * 설정 팝업(모달) 열기/닫기 상태 버스.
 *
 * 페이지 이동(navigate('/settings')) 대신 이 버스를 호출하면 어디서든 팝업이 뜬다.
 * - 사이드바 「설정」, 모바일 하단 「설정」, 상단 톱니, /settings 직접 접근이 모두 이 팝업을 연다.
 * - 팝업은 저장·주문을 새로 만들지 않는다. 실거래 스위치도 건드리지 않는다.
 *
 * 화면 구성(2026-12-08 개편): 첫 화면에 메뉴 3개만 보여준다.
 *   ① 자동매매 ② 계좌연동 ③ 텔레그램 ④ 계정(비밀번호 변경)
 */

export type SettingsModalTab = 'menu' | 'auto-trading' | 'accounts' | 'telegram' | 'account';

export type SettingsModalState = {
  open: boolean;
  tab: SettingsModalTab;
};

/** 설정으로 가려는 링크를 팝업으로 돌릴 때 쓰는 경로 목록. */
const SETTINGS_HREFS = new Set(['/more', '/settings']);

let state: SettingsModalState = { open: false, tab: 'menu' };
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function setState(next: SettingsModalState) {
  state = next;
  emit();
}

export function openSettingsModal(tab: SettingsModalTab = 'menu') {
  setState({ open: true, tab });
}

export function closeSettingsModal() {
  if (!state.open) return;
  setState({ ...state, open: false });
}

export function setSettingsModalTab(tab: SettingsModalTab) {
  setState({ open: true, tab });
}

/** 설정 경로로 가려는 링크를 팝업으로 돌린다. true 를 돌려주면 기본 이동을 막으면 된다. */
export function interceptSettingsHref(href: string): boolean {
  if (!SETTINGS_HREFS.has(href)) return false;
  openSettingsModal('menu');
  return true;
}

/** 링크 엘리먼트의 href 가 설정 경로인지 판별한다(전역 클릭 가로채기용). */
export function isSettingsHref(href: string | null | undefined): boolean {
  if (!href) return false;
  const clean = href.split('?')[0].replace(/\/+$/, '') || '/';
  return SETTINGS_HREFS.has(clean);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): SettingsModalState {
  return state;
}

export function useSettingsModal(): SettingsModalState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

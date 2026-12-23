import { useSyncExternalStore } from 'react';

/**
 * 계좌연동 팝업 열기/닫기 상태 버스.
 *
 * 흐름: 계좌연동 → 중앙 팝업에서 4개 시장(국내주식·해외주식·코인현물·코인선물) 중 하나 선택
 *      → 해당 계좌의 조회 키 입력창만 표시 → 저장/조회(보유종목·현재잔액·원금)
 *
 * 주문·출금 기능은 없다. 읽기 전용 조회만 한다.
 */
export type AccountLinkKind = 'KR' | 'US' | 'SPOT' | 'FUTURES';

type State = { open: boolean; kind: AccountLinkKind | null };

let state: State = { open: false, kind: null };
const listeners = new Set<() => void>();

function setState(next: State) {
  state = next;
  for (const listener of listeners) listener();
}

export function openAccountLinkModal(kind: AccountLinkKind | null = null) {
  setState({ open: true, kind });
}

export function closeAccountLinkModal() {
  setState({ open: false, kind: null });
}

export function selectAccountLinkKind(kind: AccountLinkKind | null) {
  setState({ open: true, kind });
}

export function useAccountLinkModal() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
    () => state,
  );
}

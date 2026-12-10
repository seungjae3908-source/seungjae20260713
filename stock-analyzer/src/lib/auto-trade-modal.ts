import { useSyncExternalStore } from 'react';

/**
 * 자동매매 설정 팝업 상태 버스.
 *
 * 흐름: 자동매매 → 중앙 팝업에서 4개 시장(국내주식·해외주식·코인현물·코인선물) 중 하나 선택
 *      → 그 시장의 설정값(투입자본·위험·규모) 표시 → 코인선물에서만 레버리지 입력 가능
 *
 * 이 팝업은 한도 값만 저장한다. 자동매매 ON/OFF·실거래 스위치는 건드리지 않는다.
 */
export type AutoTradeMarket = 'KR_STOCK' | 'US_STOCK' | 'CRYPTO_SPOT' | 'CRYPTO_FUTURES';

type State = { open: boolean; market: AutoTradeMarket | null };

let state: State = { open: false, market: null };
const listeners = new Set<() => void>();

function setState(next: State) {
  state = next;
  for (const listener of listeners) listener();
}

export function openAutoTradeModal(market: AutoTradeMarket | null = null) {
  setState({ open: true, market });
}

export function closeAutoTradeModal() {
  setState({ open: false, market: null });
}

export function selectAutoTradeMarket(market: AutoTradeMarket | null) {
  setState({ open: true, market });
}

export function useAutoTradeModal() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
    () => state,
  );
}

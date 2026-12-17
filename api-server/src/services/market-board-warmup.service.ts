/**
 * 시장 현황판 캐시 예열 — /lab 부서 현황판(/api/market/movers, /api/market/themes)은
 * 250종목 시세 계산 때문에 캐시가 빈 상태에서 첫 요청이 3~17초 걸린다.
 *
 * 여기서는 서버가 백그라운드로 KR/US 를 번갈아 미리 계산해 두기만 한다.
 * - 주문·계좌·자격증명과 무관한 공개 시세 읽기만 수행한다.
 * - 실패하면 조용히 넘어간다(값을 지어내지 않는다).
 * - NODE_ENV=test 에서는 시작하지 않는다(단위 테스트 결정성 유지).
 */
import { warmMarketBoardCache } from '../routes/market';

const FIRST_WARMUP_DELAY_MS = 20_000;
const WARMUP_INTERVAL_MS = 150_000;
const SCOPES = ['KR', 'US'] as const;

let started = false;

export function startMarketBoardWarmup(): void {
  if (started) return;
  if (process.env.NODE_ENV === 'test') return;
  started = true;

  let index = 0;
  const run = () => {
    const scope = SCOPES[index % SCOPES.length];
    index += 1;
    void warmMarketBoardCache(scope).catch(() => undefined);
  };

  const first = setTimeout(run, FIRST_WARMUP_DELAY_MS);
  first.unref?.();
  const timer = setInterval(run, WARMUP_INTERVAL_MS);
  timer.unref?.();
  console.log('[market-board-warmup] started', { firstDelayMs: FIRST_WARMUP_DELAY_MS, intervalMs: WARMUP_INTERVAL_MS });
}

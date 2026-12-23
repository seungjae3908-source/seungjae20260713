/**
 * 신호 에피소드 중복 제거 — 같은 종목·시간봉·방향의 신호가 결산 지평 안에
 * 반복 기록되면 하나의 표본으로 취급한다.
 *
 * 왜 필요한가:
 *  - 스캐너는 30분마다 같은 진행 중 신호를 다시 보여준다. 그림자 기록 id 는
 *    관측 시각(barAt)을 포함하므로 매 스캔이 새 행으로 쌓였다.
 *  - 결산이 끝나면 서로 겹치는 거래가 수천 개 생겨 라벨 수가 부풀고,
 *    시간순 60/20/20 분할에서 같은 거래가 학습·검증·테스트에 동시에 들어간다.
 *  - 지평(window)만큼 떨어진 표본만 독립으로 남긴다. 표본을 지어내지 않는다.
 */
import { shadowHorizonHours } from './signal-quality';

export const MIN_EPISODE_WINDOW_MS = 10 * 60_000;

export function episodeWindowMs(timeframe: string): number {
  return Math.max(MIN_EPISODE_WINDOW_MS, shadowHorizonHours(timeframe) * 3_600_000);
}

export function episodeKey(input: {
  lane: string;
  symbol: string;
  timeframe: string;
  direction: string;
  pass?: boolean;
}): string {
  const passPart = input.pass == null ? '' : `:${input.pass ? 'P' : 'W'}`;
  return `${input.lane}:${input.symbol}:${input.timeframe}:${input.direction}${passPart}`;
}

/**
 * 시간 오름차순으로 정렬된 항목에서 같은 키의 중복을 제거한다.
 * 첫 항목을 대표로 남기고, 직전 대표로부터 windowMs 미만인 항목은 버린다.
 */
export function selectIndependentEpisodes<T>(items: readonly T[], opts: {
  keyOf: (item: T) => string;
  atMsOf: (item: T) => number;
  windowMsOf: (item: T) => number;
  initialLast?: ReadonlyMap<string, number>;
}): { selected: T[]; skipped: number } {
  const last = new Map<string, number>(opts.initialLast ?? []);
  const selected: T[] = [];
  let skipped = 0;
  for (const item of items) {
    const at = opts.atMsOf(item);
    if (!Number.isFinite(at)) { skipped += 1; continue; }
    const key = opts.keyOf(item);
    const prev = last.get(key);
    const windowMs = opts.windowMsOf(item);
    if (prev != null && at - prev < windowMs) { skipped += 1; continue; }
    last.set(key, at);
    selected.push(item);
  }
  return { selected, skipped };
}

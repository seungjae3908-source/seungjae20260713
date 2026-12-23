import { monitorEventLoopDelay } from 'node:perf_hooks';

/**
 * 이벤트루프 지연 감시 — 스캔 응답이 예산(10.5초)을 넘기는데 로그상 어느 단계도
 * 오래 걸리지 않는 경우(동기 작업이 이벤트루프를 막은 경우)를 잡기 위한 진단 로그.
 * 800ms 이상 지연이 관측된 구간만 [event-loop] lag 로 남긴다.
 */
export function startEventLoopLagMonitor(options: {
  thresholdMs?: number;
  intervalMs?: number;
  log?: (line: string) => void;
} = {}): () => void {
  const thresholdMs = options.thresholdMs ?? 800;
  const intervalMs = options.intervalMs ?? 5_000;
  const log = options.log ?? ((line: string) => console.log(line));
  const histogram = monitorEventLoopDelay({ resolution: 50 });
  histogram.enable();
  const timer = setInterval(() => {
    const maxMs = Math.round(histogram.max / 1e6);
    const p99Ms = Math.round(histogram.percentile(99) / 1e6);
    histogram.reset();
    if (Number.isFinite(maxMs) && maxMs >= thresholdMs) {
      log(`[event-loop] lag ${JSON.stringify({
        maxMs, p99Ms, windowMs: intervalMs, at: new Date().toISOString(),
      })}`);
    }
  }, intervalMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    histogram.disable();
  };
}

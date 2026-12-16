// 신호검색기 스캔이 진행 중인지 공유하는 표시. 백그라운드 차트 예열이 같은 공급자
// (키움 인터랙티브·Yahoo)를 동시에 붙잡아 종목 타임아웃을 만들지 않도록, 예열은
// 최근 스캔이 있으면 이번 주기를 건너뛴다(다음 주기 75초 뒤에 다시 시도).
let lastScanRequestAt = 0;

export function markScanActivity(nowMs = Date.now()): void {
  lastScanRequestAt = nowMs;
}

export function isScanActivityHot(windowMs = 12_000, nowMs = Date.now()): boolean {
  return lastScanRequestAt > 0 && nowMs - lastScanRequestAt < windowMs;
}

/**
 * paper-forward canonical wiring 러너 (cron 전용 shim).
 *
 * 고정된 paper-forward 스케줄 CLI(PAPER_FORWARD_RUNTIME_ENTRY)를 canonical
 * wiring 모드로 1회 실행한다. 실행 권한은 CLI env 계약이 결정하며
 * (PAPER_FORWARD_CANONICAL_WIRING_EXECUTE=1, LIVE/REAL_ORDER=false),
 * 이 파일은 주문·실거래 권한을 만들지 않는다.
 */
async function main() {
  const entry = process.env.PAPER_FORWARD_RUNTIME_ENTRY ?? '';
  if (!entry) {
    console.error('[paper-forward-wiring] PAPER_FORWARD_RUNTIME_ENTRY missing');
    process.exit(66);
  }
  const mod = await import(entry);
  if (typeof mod.runPaperForwardScheduleCli !== 'function') {
    console.error('[paper-forward-wiring] runPaperForwardScheduleCli export missing');
    process.exit(66);
  }
  process.env.PAPER_FORWARD_SCHEDULE_ACTIVE = process.env.PAPER_FORWARD_SCHEDULE_ACTIVE ?? 'true';
  const result = await mod.runPaperForwardScheduleCli(process.env, {});
  if (result && typeof result.then === 'function') {
    const settled = await result;
    if (settled?.status) console.log('[paper-forward-wiring] status=' + settled.status);
  }
}

void main();

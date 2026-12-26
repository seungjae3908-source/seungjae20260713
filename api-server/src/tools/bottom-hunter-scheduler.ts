/**
 * Bottom Hunter ULTIMATE 2.0 — 자동 운영 스케줄러 실행기.
 *
 * 사용 예:
 *   node scripts/bottom-hunter-scheduler.mjs --once            # 1회 틱(진단·cron용)
 *   node scripts/bottom-hunter-scheduler.mjs                   # 상주 루프(pm2)
 *   node scripts/bottom-hunter-scheduler.mjs --once --live     # 실제 발송 시도(ENV 플래그도 true 여야 함)
 *   node scripts/bottom-hunter-scheduler.mjs --once --force-scan --lane=KR --now=2026-12-27T16:20:00+09:00
 *
 * 기본은 dry-run 이며, 실제 텔레그램 발송은 --live + BOTTOM_HUNTER_TELEGRAM_ENABLED='true' 둘 다일 때만 일어난다.
 * 주문·취소·출금 권한 없음(executionAuthority=NONE).
 */
import { LANE_IDS, type LaneId } from '../services/bottom-hunter/config';
import { runSchedulerLoop, schedulerTick } from '../services/bottom-hunter/scheduler';
import { telegramSendingEnabled } from '../services/bottom-hunter/telegram-market';

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const inline = process.argv.find((a) => a.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) return process.argv[idx + 1];
  return undefined;
}
function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}
function parseLanes(raw: string | undefined): LaneId[] {
  if (!raw || raw.toUpperCase() === 'ALL') return [...LANE_IDS];
  const list = raw.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  for (const lane of list) {
    if (!(LANE_IDS as string[]).includes(lane)) {
      throw new Error(`알 수 없는 lane: ${lane} (KR, US, SPOT, FUTURES, ALL 중 하나)`);
    }
  }
  return list as LaneId[];
}
function num(raw: string | undefined, fallback: number | undefined): number | undefined {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

const nowRaw = arg('now');
const now = nowRaw ? Date.parse(nowRaw) : Date.now();
if (!Number.isFinite(now)) throw new Error(`--now 해석 실패: ${nowRaw}`);
const live = flag('live');
const dryRun = !live;
const envEnabled = telegramSendingEnabled(process.env);
const symbolLimit = num(arg('symbol-limit'), undefined);

const baseOptions = {
  lanes: parseLanes(arg('lane')),
  now: flag('once') ? now : undefined,
  stateDir: arg('state-dir') || undefined,
  dataRoot: arg('data-root') || undefined,
  universePath: arg('universe') || process.env.BOTTOM_HUNTER_UNIVERSE_PATH || undefined,
  dryRun,
  forceScan: flag('force-scan'),
  forceReport: flag('force-report'),
  reportDate: arg('report-date'),
  inSessionScanMs: num(arg('in-session-min'), undefined) ? Number(arg('in-session-min')) * 60_000 : undefined,
  outOfSessionScanMs: num(arg('out-session-min'), undefined) ? Number(arg('out-session-min')) * 60_000 : undefined,
  alwaysOpenScanMs: num(arg('crypto-min'), undefined) ? Number(arg('crypto-min')) * 60_000 : undefined,
  cycleOptions: {
    maxSymbolsPerLane: symbolLimit && symbolLimit > 0 ? Math.floor(symbolLimit) : undefined,
    concurrency: 16,
    forceUnlock: flag('force-unlock'),
  },
};

function summarizeCycle(cycle: any) {
  if (!cycle) return null;
  return {
    runId: cycle.runId,
    mode: cycle.record.mode,
    status: cycle.status,
    scannedLanes: cycle.scannedLanes,
    newSignals: cycle.newSignals.length,
    deliveries: cycle.deliveries.length,
    deliveryStatuses: cycle.deliveries.reduce((acc: Record<string, number>, d: any) => {
      acc[d.status] = (acc[d.status] ?? 0) + 1;
      return acc;
    }, {}),
    exitEvents: cycle.exitEvents.length,
    evaluations: cycle.evaluations ? { signals: cycle.evaluations.signals, statusCounts: cycle.evaluations.statusCounts } : null,
    reports: cycle.reports.map((r: any) => ({ lane: r.lane, status: r.status, reportId: r.reportId, errorCode: r.errorCode })),
    errors: cycle.errors.slice(0, 10),
  };
}

async function main(): Promise<void> {
  if (flag('once')) {
    const result = await schedulerTick({ ...baseOptions, pid: process.pid });
    process.stdout.write(`${JSON.stringify({
      tickAtKst: result.tickAtKst,
      dryRun,
      telegramEnvEnabled: envEnabled,
      dueScanLanes: result.dueScanLanes,
      dueReportLanes: result.dueReportLanes,
      sessions: Object.fromEntries(Object.entries(result.sessions).map(([lane, s]) => [lane, {
        state: s.state, calendar: s.exchangeCalendar, dayStatus: s.dayStatus, timezone: s.timezone, inSession: s.inSession,
      }])),
      cycle: summarizeCycle(result.cycle),
      reportCycles: result.reportCycles.map(summarizeCycle),
      errors: result.errors,
      executionAuthority: 'NONE',
    }, null, 2)}\n`);
    return;
  }

  if (live && !envEnabled) {
    process.stdout.write('WARN: --live 를 줬지만 BOTTOM_HUNTER_TELEGRAM_ENABLED 가 true 가 아니라 실제 발송은 SKIPPED_DISABLED 로 기록됩니다.\n');
  }
  await runSchedulerLoop({
    ...baseOptions,
    tickMs: num(arg('tick-ms'), 60_000),
    onLog: (line) => process.stdout.write(`${line}\n`),
  });
}

await main();

/**
 * 자동매매 화면의 "작동 중" 표시와 실제 서버 워커 상태를 분리해 판정한다.
 * 정책(autoRun.state=RUNNING)만으로 실행 중이라 표시하면 워커가 중단·오류·지연·
 * 핸드오프 차단일 때 화면이 거짓 정상이 된다. 이 모듈은 순수 함수만 제공한다.
 */

export type WorkerActivity = {
  evaluated: number;
  filledOrders: number;
  createdPlans: number;
  paperExitOrders: number;
  liveExitOrders: number;
};

export type WorkerRuntimeHealth = {
  enabled?: boolean | null;
  liveModeRequested?: boolean | null;
  lastTickAt?: string | null;
  lastSuccessfulTickAt?: string | null;
  lastActivityAt?: string | null;
  lastActivity?: Partial<WorkerActivity> | null;
  tickOk?: boolean | null;
  handoffReady?: boolean | null;
  newEntriesFailClosed?: boolean | null;
  errorCode?: string | null;
} | null | undefined;

export type WorkerRuntimeState = 'UNKNOWN' | 'STOPPED' | 'STALE' | 'ERROR' | 'BLOCKED' | 'RUNNING';
export type WorkerTone = 'ok' | 'warn' | 'neutral';

export type WorkerRuntimeSummary = {
  state: WorkerRuntimeState;
  label: string;
  tone: WorkerTone;
  detail: string;
  heartbeatAt: string | null;
  lastSuccessfulAt: string | null;
  lastActivityAt: string | null;
  lastActivitySummary: string | null;
  errorCode: string | null;
  fresh: boolean;
};

export const WORKER_HEARTBEAT_MAX_AGE_MS = 360_000;
export const WORKER_FUTURE_SKEW_MS = 5_000;

export function workerHeartbeatFresh(
  value: string | null | undefined,
  nowMs = Date.now(),
  maximumAgeMs = WORKER_HEARTBEAT_MAX_AGE_MS,
): boolean {
  if (!value) return false;
  const at = Date.parse(value);
  if (!Number.isFinite(at) || !Number.isFinite(nowMs)) return false;
  if (at > nowMs + WORKER_FUTURE_SKEW_MS) return false;
  return nowMs - at <= Math.max(maximumAgeMs, 1_000);
}

function activitySummary(activity: Partial<WorkerActivity> | null | undefined) {
  if (!activity) return null;
  const parts = [
    ['평가', activity.evaluated],
    ['체결', activity.filledOrders],
    ['계획', activity.createdPlans],
    ['모의청산', activity.paperExitOrders],
    ['실청산', activity.liveExitOrders],
  ] as const;
  if (parts.every(([, value]) => !(typeof value === 'number' && value > 0))) return null;
  return parts.map(([label, value]) => `${label} ${Number.isFinite(value) ? value : 0}`).join(' · ');
}

function timeLabel(value: string | null | undefined) {
  if (!value) return '없음';
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return '확인 필요';
  return new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(at));
}

export function describeWorkerRuntime(
  health: WorkerRuntimeHealth,
  nowMs = Date.now(),
): WorkerRuntimeSummary {
  const lastActivitySummary = activitySummary(health?.lastActivity ?? null);
  const base = {
    heartbeatAt: health?.lastTickAt ?? null,
    lastSuccessfulAt: health?.lastSuccessfulTickAt ?? null,
    lastActivityAt: health?.lastActivityAt ?? null,
    lastActivitySummary,
    errorCode: health?.errorCode ?? null,
  };
  if (!health) {
    return { ...base, state: 'UNKNOWN', label: '확인 불가', tone: 'warn', fresh: false,
      detail: '서버 워커 상태를 받지 못했습니다(권한 없음 또는 미수집). 정상으로 간주하지 않습니다.' };
  }
  if (health.enabled !== true) {
    return { ...base, state: 'STOPPED', label: '중단', tone: 'warn', fresh: false,
      detail: `워커가 실행 중이 아닙니다${health.errorCode ? ` (${health.errorCode})` : ''}.` };
  }
  const fresh = workerHeartbeatFresh(health.lastTickAt, nowMs);
  if (!health.lastTickAt || !Number.isFinite(Date.parse(health.lastTickAt))) {
    return { ...base, state: 'STALE', label: '하트비트 없음', tone: 'warn', fresh: false,
      detail: '워커가 켜져 있지만 하트비트 기록이 없어 실행을 확인할 수 없습니다.' };
  }
  if (!fresh) {
    return { ...base, state: 'STALE', label: '지연', tone: 'warn', fresh: false,
      detail: `마지막 하트비트 ${timeLabel(health.lastTickAt)} · 정상 실행이 확인되지 않았습니다.` };
  }
  if (health.errorCode) {
    return { ...base, state: 'ERROR', label: '오류', tone: 'warn', fresh: true,
      detail: `최근 작업 오류: ${health.errorCode}` };
  }
  if (health.tickOk !== true) {
    return { ...base, state: 'BLOCKED', label: '차단', tone: 'warn', fresh: true,
      detail: '최근 작업이 실패해 정상 실행으로 볼 수 없습니다.' };
  }
  if (health.handoffReady !== true) {
    return { ...base, state: 'BLOCKED', label: '차단', tone: 'warn', fresh: true,
      detail: '신규 작업 핸드오프가 준비되지 않아 작업이 진행되지 않습니다.' };
  }
  return { ...base, state: 'RUNNING', label: '실행 중', tone: 'ok', fresh: true,
    detail: `마지막 성공 ${timeLabel(health.lastSuccessfulTickAt)} · 마지막 작업 ${timeLabel(health.lastActivityAt)}${lastActivitySummary ? ` (${lastActivitySummary})` : ''}` };
}

export type EffectiveRunLabel = {
  label: string;
  tone: WorkerTone;
  mismatch: boolean;
  detail: string | null;
};

/**
 * 정책상 RUNNING이어도 워커가 실제 실행 중이 아니면 "작동 중"으로 표시하지 않는다.
 */
export function resolveEffectiveRunLabel(
  policyState: string,
  policyLabel: string,
  worker: WorkerRuntimeSummary | null,
): EffectiveRunLabel {
  if (policyState !== 'RUNNING') {
    return { label: policyLabel, tone: policyState === 'STOPPED' ? 'neutral' : 'warn', mismatch: false, detail: null };
  }
  if (worker?.state === 'RUNNING') {
    return { label: policyLabel, tone: 'ok', mismatch: false, detail: null };
  }
  const reason = worker ? worker.label : '확인 불가';
  return {
    label: `정책 ON · 워커 ${reason}`,
    tone: 'warn',
    mismatch: true,
    detail: `정책은 작동 중이지만 서버 워커가 실제 실행 중이 아닙니다. ${worker?.detail ?? '워커 상태를 확인할 수 없습니다.'}`,
  };
}

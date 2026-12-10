/**
 * peak-control.mjs — 피크타임 자동 일시정지/자동 재개(텔레그램 보고 포함).
 *
 * 사용자 요구(2026-12-06):
 *   "피크타임 전에 하던 일 잠깐 멈췄다가, 피크타임 끝나면 자동으로 알림 주고 다시 작업"
 *
 * 정책은 기존 AI 개발 루프와 동일한 것을 재사용한다(`lib/ai-dev-loop/peak-window.mjs`):
 *   평일 10:00–13:00, 15:00–19:00 KST + 경계 버퍼 10분(09:50 정지 / 19:10 재개).
 *
 * 안전 규칙(중요):
 *   - 자동 재개는 **피크 때문에 멈춘 경우(PEAK_*)** 에만 한다. 사용자가 /stop 한 상태는
 *     절대 자동 재개하지 않는다("멈춰"가 다음 피크 종료에 되살아나면 안 된다).
 *   - 이 모듈은 순수 판정(planPeakAction)과 실행(executePeakAction)을 분리한다.
 */
import { DEFAULT_BOUNDARY_BUFFER_MINUTES_V1, DEFAULT_PEAK_WINDOWS_KST_V1, evaluatePeakWindowV1, kstIsoV1 } from '../lib/ai-dev-loop/peak-window.mjs';

export const PEAK_CONTROL_CONTRACT = 'goose-gateway-peak-control/v1';
export const PEAK_PAUSE_REASON = 'PEAK_PREP';
export const PEAK_RESUME_REASON = 'PEAK_RESUME';

/** 피크로 인한 정지인가(자동 재개 허용 대상). */
export function isPeakHold(reason) {
  return /^PEAK_/u.test(String(reason ?? ''));
}

/**
 * 피크 창 인스턴스 키(예: `MORNING_PEAK@2026-12-07`, 피크가 아니면 null).
 * 같은 창이라도 날짜가 다르면 다른 인스턴스다 — 어제의 "이어서 해" 표시가 오늘까지 살아남지 않게 한다.
 */
export function peakWindowKey(peak) {
  if (peak?.peak !== true || !peak.windowId) return null;
  const parts = peak.kstParts ?? {};
  if (!parts.year) return peak.windowId;
  const day = [parts.year, String(parts.month).padStart(2, '0'), String(parts.day).padStart(2, '0')].join('-');
  return `${peak.windowId}@${day}`;
}

/** 지금 피크 창 인스턴스 키(아니면 null). 사용자가 그 창에서 직접 재개했는지 표시할 때 쓴다. */
export function currentPeakWindowId({
  nowMs = Date.now(),
  windows = DEFAULT_PEAK_WINDOWS_KST_V1,
  bufferMinutes = DEFAULT_BOUNDARY_BUFFER_MINUTES_V1,
} = {}) {
  return peakWindowKey(evaluatePeakWindowV1({ nowMs, windows, bufferMinutes }));
}

/**
 * 지금 무엇을 해야 하는가.
 *
 * @param {object} input
 * @param {number} [input.nowMs]
 * @param {Array} [input.windows]          피크 창(기본: 평일 10–13, 15–19 KST)
 * @param {number} [input.bufferMinutes]   경계 버퍼(기본 10분)
 * @param {string} [input.state]           현재 제어 상태(RUNNING/SUSPENDED/STOPPED/…)
 * @param {string|null} [input.reason]     그 상태의 사유
 * @param {boolean} [input.liveWork]       실제로 돌고 있는 작업이 있는가
 * @param {boolean} [input.autoPause]      자동 일시정지 사용
 * @param {boolean} [input.autoResume]     자동 재개 사용
 * @param {boolean} [input.requireLiveWork] 실제 작업이 있을 때만 멈춘다(기본 true)
 * @returns {{contract,action:'PAUSE'|'RESUME'|'NONE',reason:string,peak:object,notifyText:string|null}}
 */
export function planPeakAction({
  nowMs = Date.now(),
  windows = DEFAULT_PEAK_WINDOWS_KST_V1,
  bufferMinutes = DEFAULT_BOUNDARY_BUFFER_MINUTES_V1,
  state = 'UNKNOWN',
  reason = null,
  liveWork = false,
  autoPause = true,
  autoResume = true,
  requireLiveWork = true,
  overrideWindowId = null,
} = {}) {
  const peak = evaluatePeakWindowV1({ nowMs, windows, bufferMinutes });
  const base = { contract: PEAK_CONTROL_CONTRACT, peak, state };

  if (peak.peak) {
    if (!autoPause) return { ...base, action: 'NONE', reason: 'AUTO_PAUSE_DISABLED', notifyText: null };
    if (state === 'STOPPED') return { ...base, action: 'NONE', reason: 'USER_STOPPED', notifyText: null };
    if (state === 'SUSPENDED' || state === 'SUSPENDING') {
      return { ...base, action: 'NONE', reason: 'ALREADY_SUSPENDED', notifyText: null };
    }
    // 사용자가 이 피크 창에서 직접 "이어서 해" 로 재개했다면 다시 멈추지 않는다.
    //   (자동 정지가 사용자의 명시적 재개를 되돌리면 "이어서 해"가 고장 난 것처럼 보인다)
    if (overrideWindowId && overrideWindowId === peakWindowKey(peak)) {
      return { ...base, action: 'NONE', reason: 'PEAK_OVERRIDE_BY_USER', notifyText: null };
    }
    // 실제 작업이 없으면 멈추지 않는다(중요).
    //   이유: 빈 상태에서 PAUSE 하면 SUSPENDED 가 되고, 피크가 끝날 때 자동 재개가
    //   "체크포인트에서 워커를 새로 스폰"해 사용자가 시키지 않은 작업을 시작한다.
    if (requireLiveWork ? !liveWork : (state !== 'RUNNING' && !liveWork)) {
      return { ...base, action: 'NONE', reason: 'NO_LIVE_WORK', notifyText: null };
    }
    const resumeKst = peak.resumeAtMs ? kstIsoV1(peak.resumeAtMs).slice(0, 16).replace('T', ' ') : '알 수 없음';
    return {
      ...base,
      action: 'PAUSE',
      reason: 'PEAK_WINDOW_ACTIVE',
      notifyText: [
        `🌙 피크 구간 진입 (${peak.label ?? peak.windowId ?? 'PEAK'}) — 하던 작업을 안전하게 멈춥니다.`,
        '• 체크포인트·완료 단계·수정 파일은 그대로 보존합니다.',
        `• 자동 재개 예정: ${resumeKst} KST (피크 종료 + 버퍼)`,
        '• 지금 바로 재개하려면 "이어서 해" 라고 보내세요.',
      ].join('\n'),
    };
  }

  // 피크 아님: 피크 때문에 멈춰 있던 작업만 자동 재개한다.
  if (!autoResume) return { ...base, action: 'NONE', reason: 'AUTO_RESUME_DISABLED', notifyText: null };
  if (state !== 'SUSPENDED') return { ...base, action: 'NONE', reason: 'NOT_PEAK_SUSPENDED', notifyText: null };
  if (!isPeakHold(reason)) return { ...base, action: 'NONE', reason: 'HOLD_NOT_BY_PEAK', notifyText: null };
  return {
    ...base,
    action: 'RESUME',
    reason: 'PEAK_WINDOW_ENDED',
    notifyText: [
      '☀️ 피크 구간이 끝났습니다 — 이어서 작업을 재개합니다.',
      `• 현재 시각: ${kstIsoV1(nowMs).slice(0, 16).replace('T', ' ')} KST`,
      '• 완료된 단계는 다시 실행하지 않고 보존된 지점부터 이어갑니다.',
      '• 중단하려면 "멈춰" 라고 보내세요.',
    ].join('\n'),
  };
}

/**
 * 판정 결과를 실제로 실행한다(부작용은 주입된 함수로만).
 *
 * @returns {{action,ok,reason,notifySent,result}}
 */
export async function executePeakAction({
  plan,
  suspend = null,
  resume = null,
  notify = null,
  log = null,
  by = 'scheduler:peak',
} = {}) {
  if (!plan || plan.action === 'NONE') return { action: 'NONE', ok: true, reason: plan?.reason ?? 'NONE', notifySent: false, result: null };
  let result = null;
  let ok = true;
  let reason = plan.reason;
  try {
    if (plan.action === 'PAUSE') {
      if (typeof suspend !== 'function') throw new Error('SUSPEND_UNAVAILABLE');
      result = await suspend({ reason: PEAK_PAUSE_REASON, by, transport: 'scheduler' });
      ok = result?.ok !== false;
      reason = ok ? 'PAUSED' : (result?.reason ?? 'PAUSE_FAILED');
    } else if (plan.action === 'RESUME') {
      if (typeof resume !== 'function') throw new Error('RESUME_UNAVAILABLE');
      result = await resume({ by, transport: 'scheduler', reason: PEAK_RESUME_REASON });
      ok = result?.ok !== false;
      reason = ok ? 'RESUMED' : (result?.reason ?? 'RESUME_FAILED');
    }
  } catch (error) {
    ok = false;
    reason = String(error?.code ?? error?.message ?? 'PEAK_ACTION_FAILED').slice(0, 120);
  }
  let notifySent = false;
  if (typeof notify === 'function' && plan.notifyText) {
    // 실패한 경우에도 사용자는 사실을 알아야 한다(거짓 성공 금지).
    const text = ok ? plan.notifyText : `${plan.notifyText}\n⚠️ 실행 실패: ${reason}`;
    try { await notify(text); notifySent = true; } catch { notifySent = false; }
  }
  try {
    await log?.({
      event: `PEAK_${plan.action}`, action: plan.action, ok, reason,
      windowId: plan.peak?.windowId ?? null, peak: plan.peak?.peak === true,
      resumeAtMs: plan.peak?.resumeAtMs ?? null, notifySent, by,
    });
  } catch { /* 로그 실패가 제어를 막지 않는다 */ }
  return { action: plan.action, ok, reason, notifySent, result };
}

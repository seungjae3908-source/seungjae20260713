/**
 * 자동매매 안전 게이트 5대 항목 — 화면 파생/표시 헬퍼.
 * API(`GET /api/trade-automation/safety-gate`)가 준 뷰를 가공만 한다.
 * 이 모듈은 주문·승인·게이트 해제를 호출하지 않는다.
 */
export type GateSeverity = 'OK' | 'CAUTION' | 'DANGER';

export type SafetyGateView = {
  overall: GateSeverity;
  blocked: boolean;
  blockedReasons: Array<{ code: string; label: string; scope: string; severity: GateSeverity }>;
  preconditions: Array<{ code: string; label: string; met: boolean; scope: string }>;
  areas: Array<{ area: string; severity: GateSeverity; detail: string }>;
  requirements: Array<{ kind: 'APPROVAL' | 'CREDENTIAL' | 'SETTING'; code: string; label: string; met: boolean }>;
  protections: Array<{ code: string; label: string; active: boolean }>;
  guardrails: { executionAuthority: string; liveTrading: boolean; promoted: boolean; gateOverrideAvailable: boolean };
};

export const SEVERITY_RANK: Record<GateSeverity, number> = { OK: 0, CAUTION: 1, DANGER: 2 };

export function severityLabel(severity: GateSeverity): string {
  return severity === 'DANGER' ? '위험' : severity === 'CAUTION' ? '주의' : '정상';
}

export function severityClass(severity: GateSeverity): string {
  if (severity === 'DANGER') return 'border-rose-500/40 bg-rose-500/10 text-rose-200';
  if (severity === 'CAUTION') return 'border-amber-500/40 bg-amber-500/10 text-amber-200';
  return 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200';
}

export type SafetyGateSummary = {
  headline: string;
  counts: { danger: number; caution: number; ok: number };
  unmetPreconditions: number;
  openRequirements: number;
  activeProtections: number;
  totalProtections: number;
};

export function summarizeSafetyGate(view: SafetyGateView | null | undefined): SafetyGateSummary {
  if (!view) {
    return { headline: '안전 게이트 상태를 불러오지 못했습니다', counts: { danger: 0, caution: 0, ok: 0 }, unmetPreconditions: 0, openRequirements: 0, activeProtections: 0, totalProtections: 0 };
  }
  const counts = { danger: 0, caution: 0, ok: 0 };
  for (const area of view.areas) {
    if (area.severity === 'DANGER') counts.danger += 1;
    else if (area.severity === 'CAUTION') counts.caution += 1;
    else counts.ok += 1;
  }
  const headline = view.blocked
    ? `자동매매 잠김 — 차단 사유 ${view.blockedReasons.length}건`
    : '자동매매 게이트 열림 — 주문 평가 가능';
  return {
    headline,
    counts,
    unmetPreconditions: view.preconditions.filter((p) => !p.met).length,
    openRequirements: view.requirements.filter((r) => !r.met).length,
    activeProtections: view.protections.filter((p) => p.active).length,
    totalProtections: view.protections.length,
  };
}

/** 실행권한/승격은 화면에서도 항상 NONE/false 로 표기한다(서버 응답을 신뢰하지 않고 강제). */
export function guardrailLine(view: SafetyGateView | null | undefined): string {
  const authority = view?.guardrails?.executionAuthority === 'NONE' ? 'NONE' : 'NONE';
  return `executionAuthority=${authority} · liveTrading=false · promoted=false · 게이트 강제 해제 불가`;
}

/**
 * 인증/권한 실패는 폴링을 멈춰야 한다. 401/403 을 60초마다 반복 호출하면
 * 서버 로그만 오염시키고 사용자에게도 아무 정보가 늘지 않는다.
 * 일시적 장애(5xx/네트워크)는 재시도를 계속한다.
 */
export function shouldHaltPolling(status: number | null): boolean {
  return status === 401 || status === 403;
}

/** 인증 실패 시 보여줄 안내 문구. */
export function authFailureMessage(status: number | null): string | null {
  if (status === 401) return '로그인이 필요합니다. 로그인 후 다시 확인해 주세요.';
  if (status === 403) return '자동매매 조회 권한이 없습니다. 관리자에게 권한을 요청하세요.';
  return null;
}

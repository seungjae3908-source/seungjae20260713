import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { authFailureMessage, guardrailLine, severityClass, severityLabel, shouldHaltPolling, summarizeSafetyGate, type SafetyGateView } from './auto-trading-safety-gate.ts';

const view: SafetyGateView = {
  overall: 'DANGER',
  blocked: true,
  blockedReasons: [
    { code: 'GLOBAL_EMERGENCY_STOP_ACTIVE', label: '전역 긴급정지', scope: 'crypto_futures', severity: 'DANGER' },
    { code: 'PROVIDER_NOT_VERIFIED', label: '검증 미완료', scope: 'crypto_spot', severity: 'CAUTION' },
  ],
  preconditions: [
    { code: 'A', label: 'a', met: true, scope: 'x' },
    { code: 'B', label: 'b', met: false, scope: 'x' },
  ],
  areas: [
    { area: '비상정지', severity: 'DANGER', detail: '정지' },
    { area: '자격증명', severity: 'OK', detail: 'ok' },
    { area: '정책', severity: 'CAUTION', detail: '주의' },
  ],
  requirements: [
    { kind: 'APPROVAL', code: 'X', label: 'x', met: false },
    { kind: 'SETTING', code: 'Y', label: 'y', met: true },
  ],
  protections: [
    { code: 'P1', label: 'p1', active: true },
    { code: 'P2', label: 'p2', active: false },
  ],
  guardrails: { executionAuthority: 'NONE', liveTrading: false, promoted: false, gateOverrideAvailable: false },
};

describe('자동매매 안전 게이트 표시 헬퍼', () => {
  it('요약은 차단 사유·미충족·필요조치·보호장치 수를 센다', () => {
    const s = summarizeSafetyGate(view);
    assert.match(s.headline, /잠김/);
    assert.deepEqual(s.counts, { danger: 1, caution: 1, ok: 1 });
    assert.equal(s.unmetPreconditions, 1);
    assert.equal(s.openRequirements, 1);
    assert.equal(s.activeProtections, 1);
    assert.equal(s.totalProtections, 2);
  });

  it('뷰가 없으면 크래시 없이 안내 문구를 돌려준다', () => {
    const s = summarizeSafetyGate(null);
    assert.match(s.headline, /불러오지 못했습니다/);
    assert.equal(s.counts.danger, 0);
  });

  it('심각도 라벨/클래스가 위험·주의·정상으로 매핑된다', () => {
    assert.equal(severityLabel('DANGER'), '위험');
    assert.equal(severityLabel('CAUTION'), '주의');
    assert.equal(severityLabel('OK'), '정상');
    assert.match(severityClass('DANGER'), /rose/);
    assert.match(severityClass('CAUTION'), /amber/);
    assert.match(severityClass('OK'), /emerald/);
  });

  it('가드레일 문구는 항상 NONE/false 를 강제한다', () => {
    const line = guardrailLine({ ...view, guardrails: { executionAuthority: 'LIVE', liveTrading: true, promoted: true, gateOverrideAvailable: true } });
    assert.match(line, /executionAuthority=NONE/);
    assert.match(line, /liveTrading=false/);
    assert.match(line, /promoted=false/);
  });

  it('401/403 이면 폴링을 멈추고, 5xx·네트워크 오류는 재시도한다', () => {
    assert.equal(shouldHaltPolling(401), true);
    assert.equal(shouldHaltPolling(403), true);
    assert.equal(shouldHaltPolling(500), false);
    assert.equal(shouldHaltPolling(null), false);
    assert.equal(shouldHaltPolling(200), false);
    assert.match(authFailureMessage(401) ?? '', /로그인/);
    assert.match(authFailureMessage(403) ?? '', /권한/);
    assert.equal(authFailureMessage(500), null);
  });
});

describe('화면 표시 수치와 API 응답 일치(드리프트 방지)', () => {
  it('요약 카운트는 API 배열에서 직접 계산한 값과 일치한다', () => {
    const s = summarizeSafetyGate(view);
    assert.equal(s.unmetPreconditions, view.preconditions.filter((p) => !p.met).length);
    assert.equal(s.openRequirements, view.requirements.filter((r) => !r.met).length);
    assert.equal(s.activeProtections, view.protections.filter((p) => p.active).length);
    assert.equal(s.totalProtections, view.protections.length);
    assert.equal(s.counts.danger + s.counts.caution + s.counts.ok, view.areas.length);
    assert.equal(s.headline.includes(String(view.blockedReasons.length)), view.blocked);
  });

  it('overall 이 DANGER 면 DANGER 영역이 최소 1개 존재한다(서버 롤업과 화면 롤업 일치)', () => {
    for (const overall of ['OK', 'CAUTION', 'DANGER'] as const) {
      const candidate: SafetyGateView = {
        ...view,
        overall,
        areas: overall === 'OK'
          ? [{ area: 'a', severity: 'OK', detail: '' }]
          : [...view.areas.filter((a) => severityRankOk(a.severity, overall)), { area: 'x', severity: overall, detail: '' }],
      };
      const s = summarizeSafetyGate(candidate);
      assert.equal(s.counts[overall === 'DANGER' ? 'danger' : overall === 'CAUTION' ? 'caution' : 'ok'] >= 1, true);
    }
  });
});

function severityRankOk(severity: string, overall: string) {
  const rank: Record<string, number> = { OK: 0, CAUTION: 1, DANGER: 2 };
  return rank[severity] <= rank[overall];
}

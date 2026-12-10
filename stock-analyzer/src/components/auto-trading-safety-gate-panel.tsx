import { useCallback, useEffect, useRef, useState } from 'react';
import { describeErrorForDisplay } from '@/lib/error-reason';
import { AlertTriangle, CheckCircle2, KeyRound, Lock, ShieldCheck } from 'lucide-react';
import { authorizedFetch } from '@/lib/auth-fetch';
import {
  authFailureMessage,
  guardrailLine,
  severityClass,
  severityLabel,
  shouldHaltPolling,
  summarizeSafetyGate,
  type SafetyGateView,
} from '@/lib/auto-trading-safety-gate';

/**
 * 자동매매 안전 게이트 5대 항목 패널 — 읽기 전용.
 * 이 컴포넌트는 주문/승인/게이트 해제 요청을 절대 보내지 않는다(GET 1회만).
 */
export function AutoTradingSafetyGatePanel({ refreshMs = 60_000 }: { refreshMs?: number }) {
  const [view, setView] = useState<SafetyGateView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const haltedRef = useRef(false);
  const [halted, setHalted] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await authorizedFetch('/api/trade-automation/safety-gate', { signal });
      if (!response.ok) {
        if (shouldHaltPolling(response.status)) {
          haltedRef.current = true;
          setHalted(true);
        }
        setView(null);
        setError(authFailureMessage(response.status) ?? `게이트 조회 실패(${response.status})`);
        setLoading(false);
        return;
      }
      const payload = (await response.json()) as SafetyGateView & { ok?: boolean };
      setView(payload);
      setError(null);
      setLoading(false);
    } catch (cause) {
      if ((cause as { name?: string } | null)?.name === 'AbortError') return;
      setError(cause instanceof Error ? cause.message : '게이트 조회 실패');
      setLoading(false);
    }
  }, []);

  const retry = useCallback(() => {
    haltedRef.current = false;
    setHalted(false);
    setLoading(true);
    setError(null);
    void load();
  }, [load]);

  useEffect(() => {
    const controller = new AbortController();
    const tick = () => { if (!haltedRef.current) void load(controller.signal); };
    tick();
    // 인증/권한 실패(401/403)는 폴링을 멈춘다 — 60초마다 같은 401 을 반복하지 않는다.
    const timer = window.setInterval(tick, refreshMs);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [load, refreshMs]);

  const summary = summarizeSafetyGate(view);

  return (
    <section className="rounded-2xl border border-card-border bg-card p-4" data-testid="auto-trading-safety-gate">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-1.5 text-sm font-bold">
            <ShieldCheck className="h-4 w-4" /> 자동매매 안전 게이트
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">읽기 전용 · 이 화면은 주문/승인/게이트 해제를 실행하지 않습니다</p>
        </div>
        <span className={`rounded-full border px-2.5 py-1 text-xs font-bold ${view ? severityClass(view.overall) : 'border-border bg-muted text-muted-foreground'}`}>
          {loading ? '확인 중' : view ? severityLabel(view.overall) : '확인 불가'}
        </span>
      </div>

      {error ? (
        <div className="mt-3 flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-700">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="flex-1">
            <p>{describeErrorForDisplay(error, { fallbackTitle: '안전 게이트 상태를 확인하지 못했습니다' })}</p>
            {halted ? (
              <button type="button" onClick={retry} className="mt-2 rounded-lg border border-amber-500/50 bg-background px-2 py-1 font-semibold">
                다시 확인
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <p className="mt-3 text-sm font-semibold">{summary.headline}</p>
      <div className="mt-2 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
        <div className="rounded-xl border border-border p-2"><p className="text-muted-foreground">위험/주의/정상</p><p className="font-bold">{summary.counts.danger}/{summary.counts.caution}/{summary.counts.ok}</p></div>
        <div className="rounded-xl border border-border p-2"><p className="text-muted-foreground">미충족 전제조건</p><p className="font-bold">{summary.unmetPreconditions}</p></div>
        <div className="rounded-xl border border-border p-2"><p className="text-muted-foreground">필요 승인/설정</p><p className="font-bold">{summary.openRequirements}</p></div>
        <div className="rounded-xl border border-border p-2"><p className="text-muted-foreground">활성 보호장치</p><p className="font-bold">{summary.activeProtections}/{summary.totalProtections}</p></div>
      </div>

      {view ? (
        <div className="mt-3 space-y-3 text-xs">
          <div>
            <h3 className="flex items-center gap-1 font-bold"><Lock className="h-3.5 w-3.5" /> 1. 차단 사유</h3>
            {view.blockedReasons.length === 0 ? (
              <p className="mt-1 flex items-center gap-1 text-emerald-700"><CheckCircle2 className="h-3.5 w-3.5" /> 차단 사유 없음</p>
            ) : (
              <ul className="mt-1 space-y-1">
                {view.blockedReasons.slice(0, 12).map((reason) => (
                  <li key={`${reason.scope}:${reason.code}`} className="flex flex-wrap items-center gap-1.5">
                    <span className={`rounded border px-1.5 py-0.5 ${severityClass(reason.severity)}`}>{severityLabel(reason.severity)}</span>
                    <span>{reason.label}</span>
                    <code className="text-[10px] text-muted-foreground">{reason.code} · {reason.scope}</code>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <h3 className="font-bold">2. 미충족 전제조건</h3>
            {view.preconditions.filter((p) => !p.met).length === 0 ? (
              <p className="mt-1 text-emerald-700">모든 전제조건 충족</p>
            ) : (
              <ul className="mt-1 grid gap-1 sm:grid-cols-2">
                {view.preconditions.filter((p) => !p.met).slice(0, 12).map((p) => (
                  <li key={`${p.scope}:${p.code}`} className="flex items-center justify-between gap-2 rounded-lg border border-border px-2 py-1">
                    <span>{p.label}</span><code className="text-[10px] text-muted-foreground">{p.scope}</code>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <h3 className="font-bold">3. 정상 · 주의 · 위험</h3>
            <ul className="mt-1 space-y-1">
              {view.areas.map((area) => (
                <li key={area.area} className="flex flex-wrap items-center gap-2">
                  <span className={`rounded border px-1.5 py-0.5 ${severityClass(area.severity)}`}>{severityLabel(area.severity)}</span>
                  <span className="font-semibold">{area.area}</span>
                  <span className="text-muted-foreground">{area.detail}</span>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h3 className="flex items-center gap-1 font-bold"><KeyRound className="h-3.5 w-3.5" /> 4. 필요한 승인 · 자격증명 · 설정</h3>
            <ul className="mt-1 space-y-1">
              {view.requirements.map((req) => (
                <li key={req.code} className="flex flex-wrap items-center gap-2">
                  <span className={`rounded border px-1.5 py-0.5 ${req.met ? severityClass('OK') : severityClass('CAUTION')}`}>{req.met ? '충족' : '필요'}</span>
                  <span>{req.label}</span>
                  <code className="text-[10px] text-muted-foreground">{req.kind}:{req.code}</code>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h3 className="font-bold">5. 활성 보호장치</h3>
            <ul className="mt-1 grid gap-1 sm:grid-cols-2">
              {view.protections.map((p) => (
                <li key={p.code} className="flex items-center gap-2">
                  <span className={`rounded border px-1.5 py-0.5 ${p.active ? severityClass('OK') : severityClass('DANGER')}`}>{p.active ? '작동' : '해제'}</span>
                  <span>{p.label}</span>
                </li>
              ))}
            </ul>
          </div>

          <p className="rounded-lg border border-border bg-muted/40 p-2 text-[11px] text-muted-foreground">{guardrailLine(view)}</p>
        </div>
      ) : null}
    </section>
  );
}

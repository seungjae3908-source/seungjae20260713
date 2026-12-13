/**
 * 연구실 — 시장 연결 점검판.
 *
 * 왜 필요한가: 기존 현황판은 "부서별 요약"만 있어서, 투자자가 알고 싶은
 * **지금 이 시장이 실제로 연결돼 있는가 / AI 분석이 붙어 있는가 / 자동매매가
 * 주문할 수 있는 상태인가 / 마지막 오류가 무엇인가**를 한눈에 볼 수 없었다.
 *
 * 규칙(앱 전체와 동일):
 * - 서버 응답에서 확인한 값만 쓴다. 못 읽으면 0 이나 '정상'이 아니라 '확인 불가'.
 * - 이 판은 주문을 내지 않는다(읽기 전용). 각 칸은 해당 화면으로 이동하는 링크다.
 * - 개발자 용어(엔드포인트·null·JSON)를 화면에 쓰지 않는다.
 */
import { useCallback, useEffect, useState } from 'react';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PIXEL, PIXEL_MONO, PIXEL_SANS, toneColour, type FloorLine } from '@/lib/pixel-floor';

type Tone = FloorLine['tone'];
import { APP_ROUTES } from '@/lib/app-navigation';
import { useLocation } from 'wouter';

const UNKNOWN = '확인 불가';
const REFRESH_MS = 60_000;

type LaneId = 'kr' | 'us' | 'spot' | 'futures';

type LaneSpec = {
  id: LaneId;
  label: string;
  /** 시장/거래소 키 — 정책 응답의 marketEnabled/exchangeEnabled 키와 맞춘다. */
  marketKeys: readonly string[];
  exchangeKeys: readonly string[];
  href: string;
};

const LANES: readonly LaneSpec[] = Object.freeze([
  { id: 'kr', label: '국내주식', marketKeys: ['kr_stock', 'KR_STOCK', 'domestic_stock'], exchangeKeys: ['kiwoom'], href: `${APP_ROUTES.scanner}?market=KR` },
  { id: 'us', label: '미국주식', marketKeys: ['us_stock', 'US_STOCK'], exchangeKeys: ['toss', 'alpaca'], href: `${APP_ROUTES.scanner}?market=US` },
  { id: 'spot', label: '코인현물', marketKeys: ['crypto_spot', 'CRYPTO_SPOT'], exchangeKeys: ['upbit'], href: APP_ROUTES.autoTrading },
  { id: 'futures', label: '코인선물', marketKeys: ['crypto_futures', 'CRYPTO_FUTURES'], exchangeKeys: ['bitget'], href: APP_ROUTES.autoTrading },
]);

type Cell = { text: string; tone: Tone };

type Probe = {
  /** 서버가 응답했는지 */
  reachable: boolean;
  /** 응답에서 확인한 원문(오류 사유 그대로) */
  reason: string | null;
};

type Snapshot = {
  health: Probe & { identityMatched: boolean | null; deployedSha: string | null };
  auto: Probe & { enabledMarkets: string[]; enabledExchanges: string[]; automatic: boolean | null; armExpiresAt: string | null };
  safety: Probe & { blocked: boolean | null; overall: string | null; blockers: string[] };
  accounts: Probe & { configured: string[] };
  ai: Probe & { available: boolean | null; status: string | null; at: string | null };
};

const EMPTY: Snapshot = {
  health: { reachable: false, reason: null, identityMatched: null, deployedSha: null },
  auto: { reachable: false, reason: null, enabledMarkets: [], enabledExchanges: [], automatic: null, armExpiresAt: null },
  safety: { reachable: false, reason: null, blocked: null, overall: null, blockers: [] },
  accounts: { reachable: false, reason: null, configured: [] },
  ai: { reachable: false, reason: null, available: null, status: null, at: null },
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function textOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** 오류 사유는 원문을 그대로 보여준다(번역·축약하면 원인 추적이 끊긴다). */
function reasonOf(body: unknown, fallback: string): string {
  const record = asRecord(body);
  const candidates = [record?.error, record?.message, record?.reason, record?.errorCode, record?.blocker];
  for (const candidate of candidates) {
    const text = textOf(candidate);
    if (text) return text.slice(0, 90);
  }
  return fallback;
}

/** 점검 1건의 시간 상한. 한 호출이 멈추면 Promise.all 이 영원히 대기해
 *  네 시장이 모두 '확인 불가'로 굳었다(2026-12-13 실측: /status 응답 지연). */
const PROBE_TIMEOUT_MS = 12_000;
/** 자동매매 상태는 서버가 읽는 양이 많아 늦을 때가 있다(실측 12초 초과).
 *  이 한 칸이 늦는다고 '확인 불가'로 굳지 않게 더 넉넉히 기다린다. */
const AUTO_PROBE_TIMEOUT_MS = 25_000;

async function readJson(
  path: string,
  signal: AbortSignal,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort);
  try {
    const response = await authorizedFetch(path, { signal: controller.signal, cache: 'no-store' } as RequestInit,
      // 자체 상한(12s)에 먼저 잘리지 않게 호출별 상한을 넘긴다.
      { timeoutMs });
    let body: unknown = null;
    try { body = await response.json(); } catch { body = null; }
    return { ok: response.ok, status: response.status, body };
  } catch {
    // 시간 초과/중단은 '확인 불가'(0·정상으로 지어내지 않는다).
    return { ok: false, status: 0, body: null };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

function readHealth(body: unknown, ok: boolean, status: number): Snapshot['health'] {
  const record = asRecord(body);
  if (!ok || !record) {
    return { reachable: false, reason: status === 401 ? '로그인이 필요합니다' : reasonOf(body, '서버 상태를 읽지 못했습니다'), identityMatched: null, deployedSha: null };
  }
  const matched = typeof record.identityMatch === 'boolean' ? record.identityMatch : null;
  const sha = textOf(record.deploySha);
  return { reachable: true, reason: null, identityMatched: matched, deployedSha: sha };
}

function readAuto(body: unknown, ok: boolean, status: number): Snapshot['auto'] {
  const record = asRecord(body);
  const policy = asRecord(record?.policy) ?? record;
  if (!ok || !policy) {
    return { reachable: false, reason: status === 401 ? '로그인이 필요합니다' : reasonOf(body, '자동매매 상태를 읽지 못했습니다'), enabledMarkets: [], enabledExchanges: [], automatic: null, armExpiresAt: null };
  }
  const pickKeys = (value: unknown): string[] => {
    const map = asRecord(value);
    if (!map) return [];
    return Object.entries(map).filter(([, enabled]) => enabled === true).map(([key]) => key);
  };
  const arm = asRecord(policy.cryptoLiveArm);
  return {
    reachable: true,
    reason: null,
    enabledMarkets: pickKeys(policy.marketEnabled),
    enabledExchanges: pickKeys(policy.exchangeEnabled),
    automatic: typeof policy.automaticEnabled === 'boolean' ? policy.automaticEnabled : null,
    armExpiresAt: textOf(arm?.expiresAt),
  };
}

function readSafety(body: unknown, ok: boolean, status: number): Snapshot['safety'] {
  const record = asRecord(body);
  if (!ok || !record) {
    return { reachable: false, reason: status === 401 ? '로그인이 필요합니다' : reasonOf(body, '안전 게이트를 읽지 못했습니다'), blocked: null, overall: null, blockers: [] };
  }
  const list = Array.isArray(record.blockers) ? record.blockers : Array.isArray(record.blockCodes) ? record.blockCodes : [];
  return {
    reachable: true,
    reason: null,
    blocked: typeof record.blocked === 'boolean' ? record.blocked : null,
    overall: textOf(record.overall),
    blockers: list.map((item) => String(item)).slice(0, 6),
  };
}

function readAccounts(body: unknown, ok: boolean, status: number): Snapshot['accounts'] {
  const record = asRecord(body);
  const providers = asRecord(record?.providers);
  if (!ok || !providers) {
    return { reachable: false, reason: status === 401 ? '로그인이 필요합니다' : reasonOf(body, '계좌 연결 상태를 읽지 못했습니다'), configured: [] };
  }
  return {
    reachable: true,
    reason: null,
    configured: Object.entries(providers)
      .filter(([, value]) => asRecord(value)?.configured === true)
      .map(([key]) => key),
  };
}

function readAi(body: unknown, ok: boolean, status: number): Snapshot['ai'] {
  const record = asRecord(body);
  if (!ok || !record) {
    return { reachable: false, reason: status === 401 ? '로그인이 필요합니다' : reasonOf(body, 'AI 분석 기록을 읽지 못했습니다'), available: null, status: null, at: null };
  }
  const runs = Array.isArray(record.runs) ? record.runs : [];
  const run = asRecord(runs[0]);
  return {
    reachable: true,
    reason: textOf(record.reason),
    available: typeof record.available === 'boolean' ? record.available : null,
    status: textOf(run?.status),
    at: textOf(run?.runAt),
  };
}

function laneCell(spec: LaneSpec, snapshot: Snapshot): { data: Cell; ai: Cell; auto: Cell; gate: Cell } {
  const accountConnected = spec.exchangeKeys.some((key) => snapshot.accounts.configured.includes(key));
  const marketOn = snapshot.auto.enabledMarkets.length
    ? spec.marketKeys.some((key) => snapshot.auto.enabledMarkets.includes(key))
    : null;
  const exchangeOn = snapshot.auto.enabledExchanges.length
    ? spec.exchangeKeys.some((key) => snapshot.auto.enabledExchanges.includes(key))
    : null;

  const data: Cell = !snapshot.accounts.reachable
    ? { text: UNKNOWN, tone: 'idle' }
    : accountConnected
      ? { text: '계좌 연결됨', tone: 'ok' }
      : { text: '계좌 미연결', tone: 'warn' };

  const ai: Cell = !snapshot.ai.reachable
    ? { text: UNKNOWN, tone: 'idle' }
    : snapshot.ai.available === true
      ? { text: snapshot.ai.status ? `분석 있음 · ${snapshot.ai.status}` : '분석 있음', tone: 'ok' }
      : { text: snapshot.ai.reason ? `기록 없음 · ${snapshot.ai.reason}` : '기록 없음', tone: 'warn' };

  const autoReady = marketOn === true && exchangeOn === true;
  const auto: Cell = !snapshot.auto.reachable
    ? { text: UNKNOWN, tone: 'idle' }
    : autoReady
      ? { text: snapshot.auto.automatic === true ? '자동 실행 켜짐' : '자동 실행 꺼짐', tone: snapshot.auto.automatic === true ? 'ok' : 'warn' }
      : { text: '이 시장 자동매매 꺼짐', tone: 'idle' };

  const gate: Cell = !snapshot.safety.reachable
    ? { text: UNKNOWN, tone: 'idle' }
    : snapshot.safety.blocked === true
      ? { text: snapshot.safety.blockers[0] ?? '주문 차단 중', tone: 'error' }
      : { text: snapshot.safety.overall ?? '차단 없음', tone: 'ok' };

  return { data, ai, auto, gate };
}

function CellBox({ label, cell }: { label: string; cell: Cell }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
      <span style={{ fontFamily: PIXEL_MONO, fontSize: 9, color: PIXEL.textMuted }}>{label}</span>
      <span style={{ fontFamily: PIXEL_SANS, fontSize: 10.5, color: toneColour(cell.tone), overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {cell.text}
      </span>
    </div>
  );
}

export function LabConnectionBoard() {
  const [, navigate] = useLocation();
  const [snapshot, setSnapshot] = useState<Snapshot>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);

  const load = useCallback(async (signal: AbortSignal) => {
    // 서로 독립인 5개 점검을 병렬로 읽고, **도착한 칸부터 바로 표시**한다.
    // (한 칸이 느리다고 나머지 네 칸까지 '점검 중'으로 가리지 않는다. 실측 12/13:
    //  /status 가 25초 늦으면 점검판 전체가 그동안 비어 보였다.)
    const apply = (patch: Partial<Snapshot>) => {
      if (signal.aborted) return;
      setSnapshot((prev) => ({ ...prev, ...patch }));
    };
    await Promise.all([
      readJson('/api/health', signal).then((r) => apply({ health: readHealth(r.body, r.ok, r.status) })).catch(() => undefined),
      readJson('/api/trade-automation/status', signal, AUTO_PROBE_TIMEOUT_MS).then((r) => apply({ auto: readAuto(r.body, r.ok, r.status) })).catch(() => undefined),
      readJson('/api/trade-automation/safety-gate', signal).then((r) => apply({ safety: readSafety(r.body, r.ok, r.status) })).catch(() => undefined),
      readJson('/api/account-connections/status', signal).then((r) => apply({ accounts: readAccounts(r.body, r.ok, r.status) })).catch(() => undefined),
      readJson('/api/research/tauric/latest', signal).then((r) => apply({ ai: readAi(r.body, r.ok, r.status) })).catch(() => undefined),
    ]);
    if (signal.aborted) return;
    setLoading(false);
    setCheckedAt(new Date().toISOString());
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const timer = window.setInterval(() => { void load(controller.signal); }, REFRESH_MS);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [load]);

  const problems = [
    snapshot.health.reachable && snapshot.health.identityMatched === false
      ? '서버가 도는 코드와 배포 표식이 다릅니다(재배포 필요)' : null,
    snapshot.health.reachable ? null : snapshot.health.reason,
    snapshot.auto.reachable ? null : snapshot.auto.reason,
    snapshot.accounts.reachable ? null : snapshot.accounts.reason,
    snapshot.ai.reachable ? null : snapshot.ai.reason,
  ].filter((item): item is string => Boolean(item));

  const connected = snapshot.accounts.configured.length;

  return (
    <section
      data-testid="lab-connection-board"
      style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, padding: 10, display: 'flex', flexDirection: 'column', gap: 8 }}
    >
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: PIXEL_SANS, fontSize: 12, color: PIXEL.text }}>
          4시장 연결 점검 — 계좌 {connected ? `${connected}곳 연결` : '연결 없음'} · AI 분석 {snapshot.ai.available === true ? '있음' : snapshot.ai.reachable ? '기록 없음' : UNKNOWN}
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontFamily: PIXEL_MONO, fontSize: 9, color: PIXEL.textMuted }}>
          {loading ? '점검 중…' : checkedAt ? `점검 ${checkedAt.slice(11, 19)}` : UNKNOWN}
          <button
            type="button"
            onClick={() => { setLoading(true); void load(new AbortController().signal); }}
            style={{ fontFamily: PIXEL_SANS, fontSize: 9.5, color: PIXEL.text, background: 'transparent', border: `1px solid ${PIXEL.line}`, padding: '1px 6px', cursor: 'pointer' }}
          >
            다시 점검
          </button>
        </span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(64px, 0.9fr) repeat(4, minmax(0, 1.6fr))', gap: 6, fontFamily: PIXEL_MONO, fontSize: 9, color: PIXEL.textMuted, borderBottom: `1px solid ${PIXEL.line}`, paddingBottom: 4 }}>
        <span>시장</span><span>계좌·시세</span><span>AI 분석</span><span>자동매매</span><span>주문 게이트</span>
      </div>

      {LANES.map((lane) => {
        const cells = laneCell(lane, snapshot);
        return (
          <button
            key={lane.id}
            type="button"
            data-testid={`lab-lane-${lane.id}`}
            onClick={() => navigate(lane.href)}
            style={{
              display: 'grid', gridTemplateColumns: 'minmax(64px, 0.9fr) repeat(4, minmax(0, 1.6fr))',
              gap: 6, alignItems: 'center', textAlign: 'left', cursor: 'pointer',
              background: 'transparent', border: 'none', borderBottom: `1px dashed ${PIXEL.line}`, padding: '4px 0',
            }}
          >
            <span style={{ fontFamily: PIXEL_SANS, fontSize: 11, color: PIXEL.text }}>{lane.label}</span>
            <CellBox label="연결" cell={cells.data} />
            <CellBox label="분석" cell={cells.ai} />
            <CellBox label="자동" cell={cells.auto} />
            <CellBox label="게이트" cell={cells.gate} />
          </button>
        );
      })}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, fontFamily: PIXEL_SANS, fontSize: 10, color: PIXEL.textMuted }}>
        {problems.length === 0 ? (
          <span style={{ color: toneColour('idle') }}>각 줄을 누르면 그 시장 화면으로 이동합니다.</span>
        ) : problems.map((problem) => (
          <span key={problem} style={{ color: toneColour('error') }}>· {problem}</span>
        ))}
      </div>
    </section>
  );
}

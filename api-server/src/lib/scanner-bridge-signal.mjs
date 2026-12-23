/**
 * scanner-bridge-signal — 스캐너 후보 → 브리지 신호 변환 (순수 함수, 부작용 없음).
 *
 * 배경(P3-SIGNAL-EVAL-SAMPLE-PRODUCER):
 *   실제 스캐너 산출물(/root/futures_scan_latest.json)은 후보마다 entryRef·stopRef·
 *   **targetRef·barTs**를 이미 계산해 두지만, 브리지(sync_bridge_candidates.mjs)가
 *   그중 stop/entry/score만 넘겨서 하류의 자연 표본에는 목표가와 확정 봉 시각이
 *   사라졌다. 그 결과 signal-eval은 표본이 아니라 "데이터 결측(MISSING)" 때문에
 *   평가 불가가 되었다.
 *
 * 원칙:
 *   - 스캐너가 계산하지 않은 값은 절대 만들지 않는다(추정·보간·기본값 금지).
 *   - 없으면 null로 남기고, 결측 사유를 그대로 알려 준다.
 *   - 진입/손절/점수/방향 등 기존 계약의 의미와 값은 바꾸지 않고 필드만 보강한다.
 */

const MAX_AGE_MS = 20 * 60 * 1000; // 15m 봉 2개 이내

function positiveNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function isoFromMs(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? new Date(numeric).toISOString() : null;
}

/** scanner 후보 1건 → 브리지 신호. 방향을 알 수 없으면 null(신호를 만들지 않는다). */
export function toBridgeSignal(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  const raw = String(candidate.signal || '');
  const side = /SHORT/.test(raw) ? 'SHORT' : /LONG/.test(raw) ? 'LONG' : null;
  if (!side) return null;
  return {
    symbol: candidate.symbol,
    side,
    entry: positiveNumber(candidate.entryRef ?? candidate.price),
    stop: positiveNumber(candidate.stopRef),
    // 새로 전달하는 증거 필드 — 스캐너가 계산한 값만 그대로 넘긴다.
    target: positiveNumber(candidate.targetRef),
    targetPct: positiveNumber(candidate.targetPct),
    stopDistPct: positiveNumber(candidate.stopDistPct),
    barTime: isoFromMs(candidate.barTs),
    dataTimestamp: isoFromMs(candidate.lastBarTs ?? candidate.barTs),
    grade: typeof candidate.grade === 'string' ? candidate.grade : null,
    score: Number(candidate.score ?? 0) || null,
    reason: Array.isArray(candidate.tags) ? candidate.tags.join(' ') : raw,
  };
}

/** signal-eval이 요구하는 증거(진입가·손절가·목표가·신호/데이터 시각)와 결측 사유. */
export function naturalSampleEvidence(candidate, scannedAtIso) {
  const signal = toBridgeSignal(candidate);
  // 결측 사유 코드는 signal-eval 규칙(signalEvaluability)과 동일한 어휘를 쓴다.
  const missing = [];
  const entryPrice = signal ? signal.entry : positiveNumber(candidate?.entryRef ?? candidate?.price);
  const stopLoss = signal ? signal.stop : positiveNumber(candidate?.stopRef);
  const target1 = signal ? signal.target : positiveNumber(candidate?.targetRef);
  if (entryPrice == null) missing.push('ENTRY_PRICE_INVALID');
  if (candidate?.stopRef == null) missing.push('STOP_LOSS_MISSING');
  else if (stopLoss == null) missing.push('STOP_LOSS_INVALID');
  if (candidate?.targetRef == null) missing.push('TARGET1_MISSING');
  else if (target1 == null) missing.push('TARGET1_INVALID');
  const dataTimestamp = isoFromMs(candidate?.lastBarTs ?? candidate?.barTs);
  const signalTimestamp = typeof scannedAtIso === 'string' ? scannedAtIso : null;
  if (!signalTimestamp) missing.push('SIGNAL_TIMESTAMP_INVALID');
  if (!dataTimestamp) missing.push('DATA_TIMESTAMP_INVALID');
  return Object.freeze({
    side: signal ? signal.side : null,
    entryPrice,
    stopLoss,
    target1,
    signalTimestamp,
    dataTimestamp,
    missing: Object.freeze(missing),
    evaluable: missing.length === 0,
  });
}

/** 스캔 산출물 전체 → 브리지 페이로드. 상태/사유 계약(NO_SCAN/STALE_SCAN/NO_SIGNAL/SIGNALS) 유지. */
export function toBridgePayload(scan, nowMs = Date.now()) {
  const timestamp = new Date(nowMs).toISOString();
  const base = { timestamp, regime: null, leverage: 1, source: 'futures_scan_latest.json' };
  if (!scan || !scan.scannedAt) {
    return { ...base, status: 'NO_SCAN', reason: 'SCANNER_OUTPUT_MISSING', signals: [] };
  }
  const ageMs = nowMs - Date.parse(scan.scannedAt);
  if (!Number.isFinite(ageMs) || ageMs > MAX_AGE_MS) {
    return {
      ...base,
      status: 'STALE_SCAN',
      reason: `SCANNER_OUTPUT_STALE:${Math.round(ageMs / 60000)}min`,
      scanAt: scan.scannedAt,
      signals: [],
    };
  }
  const signals = (Array.isArray(scan.candidates) ? scan.candidates : [])
    .map(toBridgeSignal)
    .filter(Boolean);
  if (!signals.length) {
    return {
      ...base,
      status: 'NO_SIGNAL',
      reason: 'NO_CANDIDATE_THIS_SCAN',
      scanAt: scan.scannedAt,
      scannedCount: scan.scannedCount ?? null,
      signals: [],
    };
  }
  return {
    ...base,
    status: 'SIGNALS',
    scanAt: scan.scannedAt,
    scannedCount: scan.scannedCount ?? null,
    signals,
  };
}

/**
 * bridge-sync — 브리지 후보 파일 정리 (2단계 신호검색기 진단 수정본)
 *
 * 이전 동작(문제): 30초마다 **하드코딩된 가짜 신호**를 candidates.json 에 덮어썼다.
 *   - BTCUSDT/ETHUSDT SHORT, entry 91500/3120, score 88/82, "3배 레버리지"
 *   - 실제 스캔 결과와 무관하므로 "선물·현물 신호가 항상 같다"는 착시의 원인이었다.
 *   - 소비자(ws_bitget 등)가 이 파일로 주문까지 할 수 있는 구조여서 위험했다.
 *
 * 수정 후: 실측 스캐너 산출물(/root/futures_scan_latest.json)만 브리지 규격으로 변환한다.
 *   - 신호가 없으면 signals: [] + reason: NO_SIGNAL
 *   - 스캔 결과가 오래되었으면 reason: STALE_SCAN (오래된 데이터로 신호를 만들지 않는다)
 *   - 레버리지는 스캐너가 결정하지 않는다 → leverage 미기재(소비자가 임의 3배를 쓰지 않도록 1로 두고 note 기록)
 *
 * 14차(P3-SIGNAL-EVAL-SAMPLE-PRODUCER): 스캐너가 이미 계산한 targetRef·barTs·lastBarTs를
 * 버리지 않고 함께 전달한다. 그래야 하류 signal-eval 표본이 "표본 부족"이 아니라
 * "목표가·확정 봉 시각 결측"으로 평가 불가가 되는 문제가 해소된다. 값은 스캐너 산출값만
 * 그대로 쓰고, 없는 값은 null로 남긴다(추정 금지). 변환 로직은 순수 모듈로 분리했다.
 */
import fs from 'fs';
import { toBridgePayload } from './src/lib/scanner-bridge-signal.mjs';

const CANDIDATE_PATH = '/root/seungjae20260713/api-server/candidates.json';
const SCAN_LATEST = '/root/futures_scan_latest.json';

function readJson(path) {
  try { return JSON.parse(fs.readFileSync(path, 'utf8')); } catch { return null; }
}

function write(payload) {
  const body = {
    timestamp: payload.timestamp,
    regime: payload.regime ?? null,               // 스캐너가 국면을 산출하지 않으면 null (추정 금지)
    leverage: 1,                                   // 스캐너/브리지가 레버리지를 결정하지 않는다
    leverageNote: 'not_decided_by_scanner (leverage must be set by explicit operator policy)',
    source: 'futures_scan_latest.json',
    scanAt: payload.scanAt ?? null,
    status: payload.status,
    reason: payload.reason ?? null,
    scannedCount: payload.scannedCount ?? null,
    signals: payload.signals ?? [],
  };
  fs.writeFileSync(CANDIDATE_PATH, JSON.stringify(body, null, 2));
  console.log(`[bridge-sync] ${body.status}${body.reason ? ' (' + body.reason + ')' : ''} signals=${body.signals.length}`);
}

export function checkAndSync() {
  return write(toBridgePayload(readJson(SCAN_LATEST), Date.now()));
}

if (process.argv[1] && process.argv[1].endsWith('sync_bridge_candidates.mjs')) {
  checkAndSync();
  setInterval(checkAndSync, 30000);
}

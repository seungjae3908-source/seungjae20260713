/**
 * stage1_scanner — 스캐너 상태 리포터 (2단계 신호검색기 진단 수정본)
 *
 * 이전 동작(문제): 실제 스캔을 하지 않고 매 60초 **하드코딩된 숫자**를 로그로 찍었다.
 *   - "✅ Stage1: 199개 심볼 3단계 필터링 통과 완료", "Bitget: 1432 | Yahoo: 100 | Upbit: 121"
 *   - 이 값들은 어떤 데이터에서도 계산되지 않은 상수였다(가짜 통과 수치).
 *
 * 수정 후: 실제 스캐너 산출물(/root/futures_scan_latest.json)과 이력만 읽어 사실만 기록한다.
 *   - 스캔 산출물이 없거나 오래되면 STALE/MISSING 으로 표시하고 통과 수치를 만들어내지 않는다.
 *   - 이 프로세스는 스캔을 대신 수행하지 않는다(실제 스캔은 sig-futures 가 담당).
 */
import fs from 'fs';

const SCAN_LATEST = '/root/futures_scan_latest.json';
const HISTORY = '/root/signals_history.jsonl';
const MAX_AGE_MS = 20 * 60 * 1000;

function readJson(path) {
  try { return JSON.parse(fs.readFileSync(path, 'utf8')); } catch { return null; }
}

function historyLines() {
  try {
    return fs.readFileSync(HISTORY, 'utf8').split('\n').filter(Boolean).length;
  } catch { return 0; }
}

function runScanCycle() {
  const scan = readJson(SCAN_LATEST);
  const now = new Date().toISOString();
  if (!scan || !scan.scannedAt) {
    console.log(`[stage1-reporter] ${now} MISSING — 스캐너 산출물 없음(${SCAN_LATEST})`);
    return;
  }
  const ageMin = (Date.now() - Date.parse(scan.scannedAt)) / 60000;
  const status = Number.isFinite(ageMin) && ageMin <= MAX_AGE_MS / 60000 ? 'FRESH' : 'STALE';
  console.log(
    `[stage1-reporter] ${now} ${status} scanAt=${scan.scannedAt} age=${ageMin.toFixed(1)}min `
    + `scanned=${scan.scannedCount ?? 'null'} candidates=${scan.candidateCount ?? (scan.candidates?.length ?? 'null')} `
    + `historyCycles=${historyLines()}`,
  );
  if (status === 'STALE') {
    console.log('[stage1-reporter] 경고: 최신 스캔이 20분 이상 경과 — 신호를 최신으로 간주하지 말 것');
  }
}

setInterval(() => {
  try {
    runScanCycle();
  } catch (err) {
    console.error('[stage1-reporter] error:', err.message);
  }
}, 60000);

runScanCycle();

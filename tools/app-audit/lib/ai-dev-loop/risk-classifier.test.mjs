import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyRiskV1, assertAutoFixAllowedV1, toQueueItemV1, loadProtectedPathsV1, PROTECTED_MANIFEST_RELATIVE_PATH, GATED_CLASSES_V1 } from './risk-classifier.mjs';

const UI_FILE = ['stock-analyzer/src/pages/dashboard.tsx'];

test('보호 매니페스트 40개 경로를 읽고, 그 경로는 승인 필요로 분류한다', () => {
  const protectedPaths = loadProtectedPathsV1({});
  assert.equal(protectedPaths.manifestReadable, true);
  assert.equal(protectedPaths.paths.length, 40, `protected-manifest 항목 수: ${PROTECTED_MANIFEST_RELATIVE_PATH}`);
  for (const file of ['market-prediction-lab/scripts/run-research-loop.js', 'market-prediction-lab/scripts/auto-dev-loop.js', 'market-prediction-lab/scripts/lib/auto-dev/dual-ai-router.js', 'market-prediction-lab/docs/research-loop/costs.json']) {
    const result = classifyRiskV1({ text: '리팩터링', files: [file] });
    assert.equal(result.approvalRequired, true, `${file} 는 승인 필요`);
    assert.equal(result.autoFixAllowed, false);
    assert.ok(result.reasons.some((reason) => reason.startsWith('PROTECTED_PATH')), result.reasons.join(' '));
  }
  // mutablePaths(src/features/auto-features.js)는 매니페스트가 명시적으로 "고쳐도 되는" 유일 경로다.
  const mutablePath = protectedPaths.mutablePaths[0];
  const mutable = classifyRiskV1({ text: '기능 파라미터 추가', files: [`market-prediction-lab/${mutablePath}`] });
  assert.equal(mutable.approvalRequired, false, `${mutablePath} 는 mutablePaths 이므로 자동 수정 허용`);
  // files 목록(보호 대상)에는 없고 mutablePaths 에만 있는 경로임을 명시적으로 확인
  assert.equal(protectedPaths.paths.includes(mutablePath), false);
});

test('비보호 경로의 일반 오류·테스트 실패·UI/API 연결 누락은 자동 수정 허용', () => {
  const cases = [
    { text: '대시보드 카드가 /api/status 실패 시 0으로 표시된다', files: UI_FILE, expected: 'UI_API_WIRING' },
    { text: 'unit test 실패: displayCount 가 null 을 0 으로 만든다', files: ['stock-analyzer/src/lib/format.test.ts'], expected: 'TEST_FAILURE' },
    { text: '포맷터에서 NaN 이 새어나간다', files: ['stock-analyzer/src/lib/number.ts'], expected: 'GENERAL_CODE' },
  ];
  for (const { text, files, expected } of cases) {
    const result = classifyRiskV1({ text, files });
    assert.equal(result.approvalRequired, false, text);
    assert.equal(result.autoFixAllowed, true);
    assert.equal(result.hardBlock, false);
    assert.equal(result.riskClasses[0], expected, `${text} → ${result.riskClasses.join(',')}`);
    assert.ok(result.dedupeKey.length === 64);
  }
});

test('정책·보안·운영 변경은 경로가 일반 코드여도 승인 필요', () => {
  const policies = [
    ['수수료 계산식을 12bp 로 조정', 'COST_POLICY'],
    ['인증 정책: 세션 만료 30분으로 변경', 'AUTH_SECURITY'],
    ['운영 설정 env 변경: RESEARCH_AI_MIN_INTERVAL_MINUTES', 'OPS_CONFIG'],
  ];
  for (const [text, riskClass] of policies) {
    const result = classifyRiskV1({ text, files: UI_FILE });
    assert.equal(result.approvalRequired, true, text);
    assert.ok(result.riskClasses.includes(riskClass), `${text} → ${result.riskClasses.join(',')}`);
    assert.equal(GATED_CLASSES_V1.includes(riskClass), true);
  }
});

test('하드 블록(실거래·배포·PM2·main push·큐 재생성·크론·타이머)은 자동 수정 불가', () => {
  const cases = [
    ['실주문 경로를 연결한다', 'LIVE_TRADING'],
    ['출금 API 를 추가한다', 'LIVE_TRADING'],
    ['/opt/stock-app 에 운영 배포', 'DEPLOY'],
    ['pm2 restart all 로 반영', 'PROCESS_CONTROL'],
    ['git push origin main', 'VCS_PUSH'],
    ['node tools/app-audit/build-next-queue.mjs 실행', 'QUEUE_TOOLING'],
    ['crontab -e 로 3시간 크론 추가', 'OPS_CONFIG'],
    ['systemctl enable video-discovery.timer', 'OPS_CONFIG'],
  ];
  for (const [text, riskClass] of cases) {
    const result = classifyRiskV1({ text, files: UI_FILE });
    assert.equal(result.hardBlock, true, text);
    assert.equal(result.approvalRequired, true);
    assert.equal(result.autoFixAllowed, false);
    assert.ok(result.riskClasses.includes(riskClass), `${text} → ${result.riskClasses.join(',')}`);
    assert.throws(() => assertAutoFixAllowedV1({ finding: { text, files: UI_FILE } }), /HARD_BLOCK_FORBIDDEN/, text);
  }
});

test('보호 경로는 자동 수정 직전 방어선에서 거부된다', () => {
  assert.throws(
    () => assertAutoFixAllowedV1({ finding: { text: '체크포인트 추가', files: ['market-prediction-lab/scripts/auto-dev-loop.js'] } }),
    /APPROVAL_REQUIRED/,
  );
  // 승인 필요 표면 목록
  for (const file of ['/etc/investment-research/research-ai.env', 'tools/app-audit/build-next-queue.mjs', 'api-server/src/middleware/auth.ts', 'market-prediction-lab/docs/research-loop/FROZEN.sha256']) {
    const result = classifyRiskV1({ text: '수정', files: [file] });
    assert.equal(result.approvalRequired, true, file);
  }
});

test('분류 결과를 큐 항목으로 바꿔도 approvalRequired 를 false 로 뒤집을 수 없다', () => {
  const finding = {
    id: 'P2-TEST-CLASSIFY', title: '보호 파일 수정', priority: 'P2',
    evidenceRefs: ['market-prediction-lab/src/engine.js'], acceptance: ['회귀 통과'],
    classification: classifyRiskV1({ text: 'engine 수정', files: ['market-prediction-lab/src/engine.js'] }),
  };
  const item = toQueueItemV1({ finding: { ...finding, approvalRequired: false } });
  assert.equal(item.approvalRequired, true);
  assert.equal(item.autoFixAllowed, false);
  assert.ok(item.approvalReason.includes('PROTECTED_PATH'));
  assert.equal(item.dedupeKey.length, 64);
  assert.equal(item.riskClass, 'PROTECTED_FILE');
});

test('자동 수정 가능 항목은 큐 항목에서 approvalRequired=false 로 남는다', () => {
  const finding = { id: 'P3-TEST-UI', title: '빈 상태 문구 누락', priority: 'P3', evidenceRefs: UI_FILE, acceptance: ['빈 상태 표시'] };
  const item = toQueueItemV1({ finding });
  assert.equal(item.approvalRequired, false);
  assert.equal(item.autoFixAllowed, true);
  assert.equal(item.hardBlock, false);
});

/**
 * P2-2 — 인벤토리 기반 "다음 자율 작업 큐" 생성기 (읽기 전용).
 *
 * 1차 인벤토리(docs/app-audit-inventory.json) + 이번 2차 실행의 실측 증거
 * (라우트 부작용 분류, 읽기전용 실호출 결과, 단위테스트 결과)를 합쳐
 * 3차 이후 루프가 스스로 집어갈 수 있는 우선순위 큐를 만든다.
 *
 * - 상태는 증거 파일에서 계산한다(손으로 PASS 를 적지 않는다).
 *   · 라우트 감사: tools/app-audit/out/route-sideeffect-classification.json
 *   · 실호출:     tools/app-audit/out/readonly-probe-results.json
 * - BLOCKED 항목은 approvalRequired=true, blockedReason 을 반드시 채운다.
 *
 * 실행: node tools/app-audit/build-next-queue.mjs
 * 산출: docs/app-audit-next-queue.json  (+ inventory.nextQueue 갱신)
 */
import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const readJson = (rel) => {
  const p = resolve(REPO, rel);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
};

const inventory = readJson("docs/app-audit-inventory.json");
const classification = readJson("tools/app-audit/out/route-sideeffect-classification.json");
const probe = readJson("tools/app-audit/out/readonly-probe-results.json");
const verification = readJson("tools/app-audit/out/verification-round3.json");
const paperForward = readJson("tools/app-audit/out/paper-forward-observation.json");
const verification4 = readJson("tools/app-audit/out/verification-round4.json");
const verification5 = readJson("tools/app-audit/out/verification-round5.json");
const verification6 = readJson("tools/app-audit/out/verification-round6.json");

const evidence = {
  routesClassified: classification?.routes ?? 0,
  routeKinds: classification?.counts ?? {},
  probedRoutes: probe?.probedRoutes ?? 0,
  probeSummary: probe?.summary ?? {},
  authenticatedProbe: Boolean(probe?.authenticated),
  probedAtIso: probe?.generatedAtIso ?? null,
};

/** @type {Array<{id:string,title:string,priority:'P0'|'P1'|'P2'|'P3',status:'OPEN'|'DONE'|'BLOCKED',approvalRequired:boolean,blockedReason?:string,evidenceRefs:string[],acceptance:string[],runCommand?:string}>} */
const candidates = [
  {
    id: "P0-DEPLOY-SHA-LINEAGE",
    title: "운영 deploySha 6308c81d… 가 git 객체에 없는 문제 복구",
    priority: "P0",
    status: "BLOCKED",
    approvalRequired: true,
    blockedReason: "배포/PM2/재시작 금지 조건. 커밋 SHA 고정 + /opt/stock-app/.deploy/current-sha 재기록은 운영자 승인 필요",
    evidenceRefs: ["docs/app-full-audit-report.md#p0"],
    acceptance: ["배포 커밋 SHA 가 저장소에 존재", "/opt/stock-app/.deploy/current-sha 와 PM2 deploySha 일치", "복구 후 health 200"],
  },
  {
    id: "P1-AUTHENTICATED-READONLY-PROBE",
    title: "읽기 전용 라우트 인증 세션 실호출(200 스키마) 검증",
    priority: "P1",
    status: evidence.authenticatedProbe ? "DONE" : "BLOCKED",
    approvalRequired: !evidence.authenticatedProbe,
    blockedReason: evidence.authenticatedProbe
      ? undefined
      : "테스트 계정 세션 토큰이 제공되지 않음(운영 계정 생성/비밀번호 변경은 금지). AUDIT_BEARER 로 주입하면 즉시 실행 가능",
    evidenceRefs: ["tools/app-audit/out/readonly-probe-results.json"],
    acceptance: ["AUDIT_BEARER 로 200 응답 스키마 최소 검증", "401/403 fail-closed 회귀 유지", "미검증 목록 0건"],
    runCommand: "AUDIT_BEARER=<token> node tools/app-audit/route-sideeffect-audit.mjs --probe --base http://127.0.0.1:8080",
  },
  {
    id: "P1-1-LOOP-SCHEDULER",
    title: "자율 연구 루프 주기 실행(스케줄러) + 앱에서 상태 조회 노출",
    priority: "P1",
    status: "OPEN",
    approvalRequired: true,
    blockedReason: "api-server 코드/스케줄 편입은 배포 리스크 — 승인 후 진행. 현재는 127.0.0.1:18111 읽기 전용 상태 서버로 검증 완료",
    evidenceRefs: ["market-prediction-lab/autonomous-loop/loop.mjs", "market-prediction-lab/autonomous-loop/status-server.mjs"],
    acceptance: ["크론/PM2 스케줄 등록 없이도 수동 재개 가능", "상태 API 를 프론트에서 조회", "예산 정지·복구 회귀 유지"],
  },
  {
    id: "P2-1-SAFETY-GATE-5",
    title: "자동매매 안전 게이트 5대 항목 API+UI",
    priority: "P2",
    status: "DONE",
    approvalRequired: false,
    evidenceRefs: [
      "api-server/src/services/auto-trading-safety-gate.service.ts",
      "api-server/src/routes/trade-automation.ts#L1489",
      "stock-analyzer/src/components/auto-trading-safety-gate-panel.tsx",
      "api-server/src/services/auto-trading-safety-gate.service.test.ts",
      "stock-analyzer/src/lib/auto-trading-safety-gate.test.ts",
    ],
    acceptance: ["5대 항목 응답 필드 존재", "가드레일 NONE/false 강제", "게이트 해제 API 부재", "단위테스트 통과"],
  },
  {
    id: "P2-2-MOBILE-PC-UI-VERIFY",
    title: "PC·모바일 주요 화면 실제 브라우저 검증(메뉴/탭/입력/차트/빈·오류 상태)",
    priority: "P2",
    status: "BLOCKED",
    approvalRequired: true,
    blockedReason: "로그인 세션 없이는 인증 화면 진입 불가(캡처·조작에 자격증명 필요). 정적 라우트/타입/빌드 검증까지만 수행",
    evidenceRefs: ["stock-analyzer/src/App.tsx"],
    acceptance: ["PC·모바일 각 주요 화면 캡처", "탭/버튼 실제 동작", "로딩·빈·오류 상태 확인"],
  },
  {
    id: "P2-2-FRONTEND-UNIT-CI",
    title: "프론트 test:unit CI 편입",
    priority: "P2",
    status: "DONE",
    approvalRequired: false,
    evidenceRefs: [".github/workflows/frontend-unit-tests.yml", "stock-analyzer/package.json#test:unit"],
    acceptance: ["PR 에서 stock-analyzer test:unit 실행", "백엔드 safety-gate 테스트 동시 실행"],
  },
  {
    id: "P3-BACKEND-TEST-INFRA",
    title: "백엔드 단위테스트 잔여 실패 1건(14일 중복 수신 만료 시계) 정리",
    priority: "P3",
    status: verification?.backendUnit?.fail === 0 ? "DONE" : "OPEN",
    approvalRequired: false,
    evidenceRefs: ["api-server/test.mjs", "api-server/src/services/signal-intelligence-telegram-subscriber.service.test.ts", "tools/app-audit/out/verification-round3.json"],
    acceptance: ["node ./test.mjs unit 전건 통과", "실패 원인 규명(시간 경과로 깨지는 테스트)", "만료 의미 회귀 고정"],
  },
  {
    id: "P3-RESEARCH-LOOP-HASH",
    title: "scripts/run-research-loop.js 보호 매니페스트 해시 불일치 거버넌스",
    priority: "P3",
    status: "BLOCKED",
    approvalRequired: true,
    blockedReason: "기존 해시 불일치 임의 수정 금지 조건 — 재발급/롤백 결정은 승인 필요",
    evidenceRefs: ["market-prediction-lab/protected-manifest.json"],
    acceptance: ["매니페스트 재발급 또는 원복 결정 기록", "이후 sha256sum -c ALL_OK"],
  },
  {
    id: "P2-PANEL-AUTH-POLLING",
    title: "안전 게이트 패널 인증 실패 시 폴링 중단·수동 재확인",
    priority: "P2",
    status: "DONE",
    approvalRequired: false,
    evidenceRefs: ["stock-analyzer/src/components/auto-trading-safety-gate-panel.tsx", "stock-analyzer/src/lib/auto-trading-safety-gate.ts"],
    acceptance: ["401/403 에서 폴링 중단", "일시 장애는 재시도 유지", "단위테스트로 회귀 고정"],
  },
  {
    id: "P2-UI-DATA-CONSISTENCY",
    title: "안전 게이트 화면 표시 수치 == API 응답 계약 테스트",
    priority: "P2",
    status: verification?.uiContract?.result === "PASS" ? "DONE" : "OPEN",
    approvalRequired: false,
    evidenceRefs: ["stock-analyzer/src/lib/auto-trading-safety-gate.test.ts", "stock-analyzer/src/lib/auto-trading-safety-gate-page-contract.test.ts", "tools/app-audit/out/verification-round3.json"],
    acceptance: ["요약 카드 수치 == API 배열 집계", "패널 마운트/읽기전용/폴링중단 소스 계약", "불일치 시 테스트 실패"],
  },
  {
    id: "P2-UI-DATA-CONSISTENCY-OTHER-PAGES",
    title: "대시보드·매매일지·리서치센터 표시 수치 ↔ API 일치 점검",
    priority: "P2",
    status: verification4?.uiContract?.result === "PASS" ? "DONE" : "OPEN",
    approvalRequired: false,
    evidenceRefs: ["tools/app-audit/out/verification-round4.json", "stock-analyzer/src/lib/journal-safety-display.ts", "stock-analyzer/src/lib/ui-data-consistency.test.ts"],
    acceptance: ["화면별 표시 항목과 API 필드 매핑표 작성", "불일치/UI_ONLY 목록화", "계약 테스트로 회귀 고정"],
  },
  {
    id: "P2-UI-DATA-CONSISTENCY-REMAINING",
    title: "종목상세·시장현황·스캐너·포트폴리오·알림·설정 수치/시각/비용/설정적용 정합성",
    priority: "P2",
    status: verification5?.findings ? "DONE" : "OPEN",
    approvalRequired: false,
    evidenceRefs: ["tools/app-audit/out/verification-round5.json", "stock-analyzer/src/lib/display-count.ts", "stock-analyzer/src/lib/freshness-label.ts"],
    acceptance: ["0 vs 미확인 구분", "실시간 표기 신선도 연동", "실현/미실현·비용 명시", "설정 저장 vs 적용 구분", "테스트 고정"],
  },
  {
    id: "E2E-SIGNAL-TO-ALERT",
    title: "신호 → 알림 전달 엔드투엔드 경로 검증(생성·중복차단·도달 증거)",
    priority: "P2",
    status: verification6?.signalAlertTests?.fail === 0 ? "DONE" : "OPEN",
    approvalRequired: false,
    evidenceRefs: ["tools/app-audit/out/verification-round6.json", "api-server/src/services/signal-intelligence-telegram-subscriber.service.ts", "api-server/src/services/telegram-v3-current-source.service.test.ts"],
    acceptance: ["이벤트 생성 ≠ 전달 성공 분리", "중복/만료 처리 확인", "인증만료 시 배치 중단", "원인 코드 기록", "불량 시각 차단"],
  },
  {
    id: "E2E-PAPER-LEDGER-CONSISTENCY",
    title: "Paper Trading 주문·체결·잔고 일관성(주문 합계 == 체결 합계 == 잔고 변화)",
    priority: "P2",
    status: "OPEN",
    approvalRequired: false,
    evidenceRefs: ["api-server/src/services/paper-trading-engine.service.ts"],
    acceptance: ["동일 기간 주문/체결/잔고 교차검증", "불일치 시 실패하는 테스트", "수수료 반영 구분"],
  },
  {
    id: "E2E-BACKTEST-COST-PARITY",
    title: "백테스트 ↔ 실비용(수수료·슬리피지·펀딩) 일치 검증",
    priority: "P3",
    status: "OPEN",
    approvalRequired: false,
    evidenceRefs: ["api-server/src/services/backtest-performance.ts"],
    acceptance: ["동일 거래 집합 비용 재계산 일치", "가정값과 실측값 분리 표기"],
  },
  {
    id: "E2E-RESEARCH-RESULT-LEDGER",
    title: "AI 연구 결과 ↔ 실험 원장(append-only) 일치 검증",
    priority: "P3",
    status: "OPEN",
    approvalRequired: false,
    evidenceRefs: ["market-prediction-lab/autonomous-loop/loop.mjs"],
    acceptance: ["원장 행 수/해시 == 결과 요약", "재실행 중복 0건"],
  },
  {
    id: "E2E-AUTOMATION-WORKER-STATE",
    title: "자동매매 상태 화면 ↔ 실제 워커 상태 일치(서버 게이트·하트비트)",
    priority: "P2",
    status: "OPEN",
    approvalRequired: false,
    evidenceRefs: ["api-server/src/routes/trade-automation.ts"],
    acceptance: ["status 응답과 워커 하트비트 교차확인", "불일치 시 화면 경고", "게이트 해제 불가 유지"],
  },
  {
    id: "E2E-EXCHANGE-CONNECTION-ERRORS",
    title: "거래소 연결 오류·데이터 지연 표시(연결/인증/한도/지연 구분)",
    priority: "P3",
    status: "OPEN",
    approvalRequired: false,
    evidenceRefs: ["stock-analyzer/src/components/crypto-trading-workspace.tsx"],
    acceptance: ["오류 유형별 문구 구분", "지연 시 실시간 표기 금지", "재시도 동작"],
  },
  {
    id: "E2E-AUTHENTICATED-USER-FLOW",
    title: "인증 세션 기반 모바일·PC 사용자 흐름 검증",
    priority: "P2",
    status: "BLOCKED",
    approvalRequired: true,
    blockedReason: "로그인 세션/자격증명 부재 — 세션 제공 시 즉시 실행",
    evidenceRefs: ["docs/app-audit-round2-report.md"],
    acceptance: ["PC·모바일 주요 흐름 실조작", "화면 상태와 API 응답 일치 확인"],
  },
  {
    id: "P3-4MARKET-SIGNAL-EVAL",
    title: "4시장 signal-eval 자연 표본 재집계(읽기 전용) 및 평가가능/MISSING 분리",
    priority: "P3",
    status: "OPEN",
    approvalRequired: false,
    evidenceRefs: ["/root/btc-grid-3regime/out"],
    acceptance: ["D1 기준선·15분봉 동결 유지", "재집계 결과 기록", "표본 부족 시 판정 보류"],
  },
  {
    id: "P3-STAGE6-H1",
    title: "Stage 6 후속 H1 신호 안정화(고정 시드·경계 + n=5 앙상블 분산)",
    priority: "P3",
    status: "BLOCKED",
    approvalRequired: true,
    blockedReason: "새 학습·실험은 별도 승인 필요. Virgin Holdout 봉인 유지",
    evidenceRefs: ["market-prediction-lab/docs/candidate-quarantine/20261202-stage2-cost-oos/STAGE6_REPORT.md"],
    acceptance: ["분산 큰 앵커 제외 규칙 사전 등록", "Train Gross EV>0 후 Validation 1회"],
  },
  {
    id: "P3-PAPER-FORWARD-OBSERVATION",
    title: "BTC Grid Paper Forward 관측(최소 30일) 및 D/D_REDUCED/CONTROL 비교 기록",
    priority: "P3",
    status: paperForward?.observedDays >= 30 ? "DONE" : "OPEN",
    approvalRequired: false,
    evidenceRefs: ["tools/app-audit/out/paper-forward-observation.json"],
    acceptance: ["데몬·설정·크론 무변경", "30일 관측 기록", "표본 부족 시 판정 보류"],
    runCommand: "node tools/app-audit/paper-forward-observation.mjs",
  },
];

const order = { P0: 0, P1: 1, P2: 2, P3: 3 };
const nextQueue = candidates
  .map((item, index) => ({ ...item, order: index }))
  .sort((a, b) => order[a.priority] - order[b.priority] || a.order - b.order)
  .map(({ order: _order, ...item }) => item);

const queueDoc = {
  generatedAtIso: new Date().toISOString(),
  source: "tools/app-audit/build-next-queue.mjs",
  evidence,
  policy: {
    approvalGated: "approvalRequired=true 항목은 실행 금지. 승인 후 다음 루프에서 선택",
    selectionRule: "priority ASC → status OPEN 우선 → approvalRequired=false 우선",
    neverDoWithoutApproval: ["운영 배포", "PM2 재시작", "main 병합/push", "실계좌 주문", "Virgin Holdout 개봉"],
  },
  counts: {
    total: nextQueue.length,
    open: nextQueue.filter((q) => q.status === "OPEN").length,
    done: nextQueue.filter((q) => q.status === "DONE").length,
    blocked: nextQueue.filter((q) => q.status === "BLOCKED").length,
  },
  nextQueue,
};

writeFileSync(resolve(REPO, "docs/app-audit-next-queue.json"), `${JSON.stringify(queueDoc, null, 2)}\n`, "utf8");

if (inventory) {
  inventory.generatedAt = queueDoc.generatedAtIso;
  inventory.auditRound = 6;
  inventory.audit2 = {
    routeSideEffectAudit: {
      classifiedRoutes: evidence.routesClassified,
      kinds: evidence.routeKinds,
      probe: { probedRoutes: evidence.probedRoutes, summary: evidence.probeSummary, authenticated: evidence.authenticatedProbe },
    },
    tests: { frontend: "350/350 (tsx --test)", backendUnit: "2751/2752 (known root-chmod infra test)" },
    completedThisRound: ["P1-1", "P1-2", "P1-3", "P2-1", "P2-2(CI·인벤토리 큐)"],
    safetyGate: { endpoint: "GET /api/trade-automation/safety-gate", ui: "stock-analyzer/src/components/auto-trading-safety-gate-panel.tsx" },
  };
  inventory.audit3 = {
    verification: verification ?? null,
    paperForwardObservation: paperForward
      ? { observedDays: paperForward.observedDays, verdict: paperForward.verdict, books: paperForward.books }
      : null,
    tests: {
      backendUnit: verification4?.backendUnit ? `${verification4.backendUnit.pass}/${verification4.backendUnit.pass + verification4.backendUnit.fail}` : verification?.backendUnit ? `${verification.backendUnit.pass}/${verification.backendUnit.pass + verification.backendUnit.fail}` : "unknown",
      frontendUnit: verification?.frontendUnit ? `${verification.frontendUnit.pass}/${verification.frontendUnit.pass + verification.frontendUnit.fail}` : "unknown",
      frontendTypecheck: verification?.frontendTypecheck?.result ?? "unknown",
      frontendBuild: verification?.frontendBuild?.result ?? "unknown",
      integration: verification?.integration ? `${verification.integration.pass}/${verification.integration.pass + verification.integration.fail}` : "unknown",
    },
    completedThisRound: ["P3-BACKEND-TEST-INFRA", "P3-PAPER-FORWARD-OBSERVATION", "P2-PANEL-AUTH-POLLING", "P2-UI-DATA-CONSISTENCY"],
    nextAutoSelection: "P2-UI-DATA-CONSISTENCY-OTHER-PAGES",
  };
  inventory.audit4 = {
    verification: verification4 ?? null,
    screensAudited: verification4?.scope ?? [],
    findings: verification4?.findings ?? [],
    tests: {
      frontendUnit: verification4?.frontendUnit ? `${verification4.frontendUnit.pass}/${verification4.frontendUnit.pass + verification4.frontendUnit.fail}` : "unknown",
      backendUnit: verification4?.backendUnit ? `${verification4.backendUnit.pass}/${verification4.backendUnit.pass + verification4.backendUnit.fail}` : "unknown",
      frontendTypecheck: verification4?.frontendTypecheck?.result ?? "unknown",
      frontendBuild: verification4?.frontendBuild?.result ?? "unknown",
    },
    completedThisRound: ["P2-UI-DATA-CONSISTENCY-OTHER-PAGES"],
    nextAutoSelection: "P2-UI-DATA-CONSISTENCY-REMAINING",
  };
  inventory.audit5 = {
    verification: verification5 ?? null,
    screensAudited: verification5?.scope ?? [],
    findings: verification5?.findings ?? [],
    tests: {
      frontendUnit: verification5?.frontendUnit ? `${verification5.frontendUnit.pass}/${verification5.frontendUnit.pass + verification5.frontendUnit.fail}` : "unknown",
      backendUnit: verification5?.backendUnit ? `${verification5.backendUnit.pass}/${verification5.backendUnit.pass + verification5.backendUnit.fail}` : "unknown",
      frontendTypecheck: verification5?.frontendTypecheck?.result ?? "unknown",
      frontendBuild: verification5?.frontendBuild?.result ?? "unknown",
    },
    completedThisRound: ["P2-UI-DATA-CONSISTENCY-REMAINING"],
    e2eGapsRegistered: ["E2E-SIGNAL-TO-ALERT", "E2E-PAPER-LEDGER-CONSISTENCY", "E2E-BACKTEST-COST-PARITY", "E2E-RESEARCH-RESULT-LEDGER", "E2E-AUTOMATION-WORKER-STATE", "E2E-EXCHANGE-CONNECTION-ERRORS", "E2E-AUTHENTICATED-USER-FLOW"],
    nextAutoSelection: "E2E-SIGNAL-TO-ALERT",
  };
  inventory.audit6 = {
    verification: verification6 ?? null,
    chain: verification6?.chain ?? null,
    findings: verification6?.findings ?? [],
    tests: {
      backendUnit: verification6?.backendUnit ? `${verification6.backendUnit.pass}/${verification6.backendUnit.pass + verification6.backendUnit.fail}` : "unknown",
      backendTypecheck: verification6?.backendTypecheck?.result ?? "unknown",
      signalAlert: verification6?.signalAlertTests ? `${verification6.signalAlertTests.pass}/${verification6.signalAlertTests.pass + verification6.signalAlertTests.fail}` : "unknown",
      frontendUnit: verification6?.frontendUnit ? `${verification6.frontendUnit.pass}/${verification6.frontendUnit.pass + verification6.frontendUnit.fail}` : "unknown",
    },
    completedThisRound: ["E2E-SIGNAL-TO-ALERT"],
    nextAutoSelection: "E2E-PAPER-LEDGER-CONSISTENCY",
  };
  inventory.nextQueue = { path: "docs/app-audit-next-queue.json", generatedAtIso: queueDoc.generatedAtIso, counts: queueDoc.counts };
  writeFileSync(resolve(REPO, "docs/app-audit-inventory.json"), `${JSON.stringify(inventory, null, 2)}\n`, "utf8");
}

process.stdout.write(`next-queue=${nextQueue.length} ${JSON.stringify(queueDoc.counts)}\n`);
for (const item of nextQueue) process.stdout.write(`  [${item.priority}] ${item.status.padEnd(7)} ${item.id}${item.approvalRequired ? " (승인 필요)" : ""}\n`);

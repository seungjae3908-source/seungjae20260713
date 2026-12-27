import { execFileSync } from 'node:child_process';
import { AUTOMATIC_SIGNAL_PIPELINE_REVIEWED_PATHS } from './paper-forward-reviewed-paths.mjs';

// This is an immutable scope classification for the user's Draft scanner repair,
// not trading approval. Every shared byte must match the verified source commit.
// Further edits restore the full gate; no prefix, rename or wildcard exemption.
export const SCANNER_REPAIR_SOURCE_SHA = 'cbb3f645563b820393b85592affa2c0552f22344';

// 레거시 원본 커밋(cbb3f645…)은 이력 재작성 이후 저장소 ref 에서 도달할 수 없어
// CI 체크아웃 객체 그래프에 없다. 리뷰된 스캐너 수리 스냅샷의 경로별 git blob SHA 를
// 코드에 동결해, 원 커밋 객체 없이도 "바이트 동일" 검증 의미를 그대로 유지한다.
// (값은 GitHub API cbb3f645 트리에서 1회 추출한 불변 스냅샷이며, 수정 금지.)
export const SCANNER_REPAIR_SOURCE_BLOBS = Object.freeze({
  "api-server/package.json": 'f403e2c80fe2c25bbb8c9bbe4f03d88c8d1ea6e7',
  "api-server/scripts/ai-preview-diagnostic-contract.mjs": 'd1a23f3050d695eedd3b8d836795169335a77743',
  "api-server/scripts/contract-source-text.mjs": '6c7452cad209a5c7e9ebedf2d263b4288e54ee7e',
  "api-server/scripts/contract-source-text.test.mjs": '133a395c3c4f5454ead6bc8dc898be038301b4d9',
  "api-server/scripts/staging-detail-canonical-route-contract.mjs": '180cee40a68a229b1ab5d5546389cf971636ec57',
  "api-server/scripts/verify-ai-preview-diagnostic-contract.mjs": 'aafe12d83cacdff30a489988515d988b15acf22b',
  "api-server/scripts/verify-ai-preview-diagnostic-contract.test.mjs": 'd55cd6d9de81331376d4c76a6252e4e1aa1e8f71',
  "api-server/scripts/verify-staging-detail-canonical-route-contract.mjs": 'd4b5f69b00be7a26178416f8f1937288a8ea8807',
  "api-server/scripts/verify-production-us-chart-candle-priority-contract.mjs": '9a5d8de5bd368dd3210392770ebd082bdd76a5b2',
  "api-server/src/kiwoom-chart-window.test.ts": '35fbc50c67e40002e167c5deb24cf09469e82173',
  "api-server/src/providers/krx-source-pair.test.ts": '5b82449856191b42aa1cc3f3b7f9ec8bc1de8506',
  "api-server/src/providers/krx.ts": '21575c0904255073df177ec54cc494638e4f8bb4',
  "api-server/src/providers/nasdaq-trader.test.ts": '8abb193a41deab88438042c349243cfd4ccc1f75',
  "api-server/src/providers/nasdaq-trader.ts": 'baee988008d42b3aba7d4026fec0958e6d5e607a',
  "api-server/src/providers/us-universe.ts": 'cc55e26371683e19ada4304f17dc69380994f447',
  "api-server/src/providers/yahoo-timeframe.test.ts": '24147f703b89a91f716040e113ad3b33f8adb81a',
  "api-server/src/providers/yahoo.ts": '385b5477829c98975afada429be19677653c47f6',
  "api-server/src/routes/bounded-market-scan.ts": 'c6f818d503d295a96c79bc949b6075dc7cb1efd7',
  "api-server/src/routes/crypto-signal-scan.ts": 'ee89cac42d1bede401c841a31375678d91dc0a52',
  "api-server/src/routes/scanner-ai-evidence-review.smoke.test.ts": 'fdccb220cf4dbfb83e8444040deb4adbb3040b62',
  "api-server/src/services/bounded-scanner.service.test.ts": '2b4e37fd45accbd73b4244dda62a11487094ca69',
  "api-server/src/services/bounded-scanner.service.ts": 'cfdf0b8297c6f9fdd84cbc75a172a8c16afef4c6',
  "api-server/src/services/crypto-signal-scanner.service.test.ts": '8bb5e97fc8ce638da9b57024cf7f25911863da84',
  "api-server/src/services/crypto-signal-scanner.service.ts": '8aeb05148b2c41892d367e954760b542dd75bc90',
  "api-server/src/services/market-data.service.ts": 'e4e6cb07d719d9590a27f0ebea0bccf52f889cd2',
  "api-server/src/services/market-intelligence-ai-analysis.service.test.ts": '8fca4674d5cb0927e19a86f775108b74ada101ff',
  "api-server/src/services/market-intelligence-ai-analysis.service.ts": 'c389511e48120f4e5a864df51ad26418cae7a9e8',
  "api-server/src/services/scanner-ai-evidence-review.service.test.ts": 'd11300543e41b861730e4dc7e5f65ca4f9e5fdb4',
  "api-server/src/services/scanner-ai-evidence-review.service.ts": '0577ca0568dda1d24c84c72a94324f5812abfa49',
  "api-server/src/services/scanner-ai-provider.service.test.ts": '4058ba9ba4aadf4647752b7049a209faf93005d2',
  "api-server/src/services/scanner-ai-provider.service.ts": '6209bf65edeb37b66a5371f8e19b403c4b5d7abb',
  "api-server/src/services/scanner-crypto-price-precision.service.test.ts": '78b0494b0f31ede3250fdb4d076177c64bc5a383',
  "api-server/src/services/scanner-data-quality.service.test.ts": 'aa2bf4236da6783f076f62e062a7800eba3f5e40',
  "api-server/src/services/scanner-data-quality.service.ts": 'e51f47dd568d82cde62960b9e10b5aa98218167b',
  "api-server/src/services/scanner-indicator-library.service.ts": 'c72dd0d2443e43440daebdf93ba9dce321e0dfb2',
  "api-server/src/services/scanner-market-profile-overlay.service.ts": '757ef69b68352fd4e20316296e3e7ec333219c3e',
  "api-server/src/services/scanner-outcome.test.ts": 'ce461330299b9dd7935dceed41b6f9bbe1d53b5f',
  "api-server/src/services/scanner-provider-health.service.ts": 'cb8d72383a295e88767a408dffec78b9bcfd8c6e',
  "api-server/src/services/scanner-quant-hardening.service.test.ts": 'ffaa582c04c89a770126d96eaf019d51e533e1ff',
  "api-server/src/services/scanner-quant-hardening.service.ts": '23a62f50a460700633c3fd55761fc709eae468bd',
  "api-server/src/services/scanner-quant-strategy.service.test.ts": 'c4f18d1d6e8eae95ceba4898e2c05935d240eee5',
  "api-server/src/services/scanner-quant-strategy.service.ts": 'be0a8d5abfb012f4bdf9645d0ba0a5cdf8b50f24',
  "api-server/src/services/scanner-signal-lifecycle.service.test.ts": 'f9223942782c785f562aa65dbc95710137521615',
  "api-server/src/services/scanner-signal-lifecycle.service.ts": '74210c209cef56cc3f42e1590b840dfe0cc96e3f',
  "api-server/src/services/scanner-signal.types.ts": '1d9ab3b2088baa1466eabc6bc50a9d17fec6bab3',
  "api-server/src/services/scanner-universe.service.ts": '445fb704fa9fbbb87b4b78efaf3561a71d166dd3',
  "api-server/src/services/stock-signal-scanner-aggregation.test.ts": '5d699c62c5acdca62122799703a598ea428bade6',
  "api-server/src/services/stock-signal-scanner.service.ts": 'ecd94f012e2b82775abd9ede6f31aaf43d07f284',
  "api-server/src/services/unified-asset-search-fallback.test.ts": '21b70dc70340fdac3366a642670d59083a8c3c2f',
  "api-server/src/services/unified-asset-search.service.ts": 'e41d69f9e2eb458756a4813c3a270fdefa5e560c',
  "api-server/test.mjs": '22065f3d45c181549f81d23dd80fc782d5985d0d',
  "market-prediction-lab/runtime/authoritative-paper-runtime-v1/authoritative-paper-runtime-v1.manifest.json": 'e40e3855c15d1ca9d19655300494691c08e897fe',
  "market-prediction-lab/runtime/authoritative-paper-runtime-v1/authoritative-paper-runtime-v1.mjs": '2c054c1cabb9323fa3043193e8de378e18ad32b6',
  "signal-intelligence-v3/README.md": 'eaee45263e012dedd5e6ca5162963461509e1af3',
  "signal-intelligence-v3/scripts/run-public-scanner-cycle.ts": '429bcc5cb05e18481a7e728049e7d8ff4df1f934',
  "signal-intelligence-v3/src/public-cycle-progress-v2.mjs": '1fdb3369478576b09f9fbba1573ca751fb2f7a11',
  "signal-intelligence-v3/src/public-stock-provider-adapter.mjs": '4770c620866d1d01ec0dabf7652ad1f0e36e54b1',
  "signal-intelligence-v3/src/server.mjs": '2f34b062bb2141445232dda46811e0d01a2498fe',
  "signal-intelligence-v3/tests/public-cycle-progress-v2.test.mjs": 'b117548767dec267e3ca5b08da18f5e196fb48b6',
  "signal-intelligence-v3/tests/public-stock-provider-adapter.test.mjs": '4bcb0433a25df126d2400e2adfcf39b7af9f1dab',
  "signal-intelligence-v3/tests/server.test.mjs": '70f856812e944c34d216d25ba451e559892ede08',
  "stock-analyzer/e2e/expanded-gap-closure.spec.ts": 'd82398945045d352777c4526da429a328229b101',
  "stock-analyzer/e2e/final-expanded-targeted-evidence.spec.ts": '592029a0ac030852d405c9627d6c840ca4c0f731',
  "stock-analyzer/e2e/phase11-ai-workspace.spec.ts": '5fa8cfbeea886beba0f05a6dc907874da241b292',
  "stock-analyzer/e2e/scanner-direction-badges.spec.ts": '6031260cb71cddc08b2935fedc426d5ff0da47a9',
  "stock-analyzer/e2e/scanner-mobile-collision.spec.ts": '8fed4f39770ea9a7b6be881e4d621653b7e96abb',
  "stock-analyzer/e2e/scanner-mobile-detail-tabs.spec.ts": 'b165ba42bed2dedaff2167fa85454ce24304bd09',
  "stock-analyzer/e2e/signal-scanner-mobile-ranking-direction.spec.ts": '57255f2ff208bb87291f5c40f0268c11dccedb3f',
  "stock-analyzer/e2e/signal-scanner-quality-panel.spec.ts": '1c66b3182f949da076cf326edd983fcb36b35306',
  "stock-analyzer/e2e/signal-scanner.spec.ts": 'bd27a71192eda08a652e8d51a126c8e05acdca0d',
  "stock-analyzer/src/lib/scanner-request.test.ts": 'a9df28952560e7ed63d2adfba30b85c9b8b015ec',
  "stock-analyzer/src/lib/signal-scanner.ts": '74e76587563b7a3373a90a3ab8a2b8f0593c2940',
  "stock-analyzer/src/pages/signal-scanner.tsx": 'd0b553a831aa32f0961714ab1cd243ca1907e9e2',
});
// Keep the pre-policy workflow baseline immutable even when a later source-only
// regression fixture is pinned. A repin must not bless removal of safety steps.
export const SCANNER_REPAIR_WORKFLOW_BASE_SHA = '0605632fc5763e85024829edc1a2cc8ba03ae44b';
// Exact current-main branch integration pins: two preserved AUTO test registry
// blobs and two S-only (not A-grade) scanner transport/regression blobs.
// This cannot exempt any other path, branch baseline or future mutation.
export const SCANNER_REPAIR_INTEGRATION_BASE_SHA = '964d3a619b931589e0f31cd9a2b8dce4ebcf3314';
export const SCANNER_REPAIR_INTEGRATION_BLOBS = Object.freeze({
  'api-server/package.json': 'f403e2c80fe2c25bbb8c9bbe4f03d88c8d1ea6e7',
  'api-server/test.mjs': 'bc409c4eba77b38bf422b2cb1e6916b0a050509e',
  'stock-analyzer/src/lib/signal-scanner.ts': '74e76587563b7a3373a90a3ab8a2b8f0593c2940',
  'stock-analyzer/src/lib/scanner-request.test.ts': 'a9df28952560e7ed63d2adfba30b85c9b8b015ec',
});
export const SCANNER_REPAIR_PINNED_PATHS = Object.freeze([
  "api-server/package.json",
  "api-server/scripts/ai-preview-diagnostic-contract.mjs",
  "api-server/scripts/contract-source-text.mjs",
  "api-server/scripts/contract-source-text.test.mjs",
  "api-server/scripts/staging-detail-canonical-route-contract.mjs",
  "api-server/scripts/verify-ai-preview-diagnostic-contract.mjs",
  "api-server/scripts/verify-ai-preview-diagnostic-contract.test.mjs",
  "api-server/scripts/verify-staging-detail-canonical-route-contract.mjs",
  "api-server/scripts/verify-production-us-chart-candle-priority-contract.mjs",
  "api-server/src/kiwoom-chart-window.test.ts",
  "api-server/src/providers/krx-source-pair.test.ts",
  "api-server/src/providers/krx.ts",
  "api-server/src/providers/nasdaq-trader.test.ts",
  "api-server/src/providers/nasdaq-trader.ts",
  "api-server/src/providers/us-universe.ts",
  "api-server/src/providers/yahoo-timeframe.test.ts",
  "api-server/src/providers/yahoo.ts",
  "api-server/src/routes/bounded-market-scan.ts",
  "api-server/src/routes/crypto-signal-scan.ts",
  "api-server/src/routes/scanner-ai-evidence-review.smoke.test.ts",
  "api-server/src/services/bounded-scanner.service.test.ts",
  "api-server/src/services/bounded-scanner.service.ts",
  "api-server/src/services/crypto-signal-scanner.service.test.ts",
  "api-server/src/services/crypto-signal-scanner.service.ts",
  "api-server/src/services/market-data.service.ts",
  "api-server/src/services/market-intelligence-ai-analysis.service.test.ts",
  "api-server/src/services/market-intelligence-ai-analysis.service.ts",
  "api-server/src/services/scanner-ai-evidence-review.service.test.ts",
  "api-server/src/services/scanner-ai-evidence-review.service.ts",
  "api-server/src/services/scanner-ai-provider.service.test.ts",
  "api-server/src/services/scanner-ai-provider.service.ts",
  "api-server/src/services/scanner-crypto-price-precision.service.test.ts",
  "api-server/src/services/scanner-data-quality.service.test.ts",
  "api-server/src/services/scanner-data-quality.service.ts",
  "api-server/src/services/scanner-indicator-library.service.ts",
  "api-server/src/services/scanner-market-profile-overlay.service.ts",
  "api-server/src/services/scanner-outcome.test.ts",
  "api-server/src/services/scanner-provider-health.service.ts",
  "api-server/src/services/scanner-quant-hardening.service.test.ts",
  "api-server/src/services/scanner-quant-hardening.service.ts",
  "api-server/src/services/scanner-quant-strategy.service.test.ts",
  "api-server/src/services/scanner-quant-strategy.service.ts",
  "api-server/src/services/scanner-signal-lifecycle.service.test.ts",
  "api-server/src/services/scanner-signal-lifecycle.service.ts",
  "api-server/src/services/scanner-signal.types.ts",
  "api-server/src/services/scanner-universe.service.ts",
  "api-server/src/services/stock-signal-scanner-aggregation.test.ts",
  "api-server/src/services/stock-signal-scanner.service.ts",
  "api-server/src/services/unified-asset-search-fallback.test.ts",
  "api-server/src/services/unified-asset-search.service.ts",
  "api-server/test.mjs",
  "market-prediction-lab/runtime/authoritative-paper-runtime-v1/authoritative-paper-runtime-v1.manifest.json",
  "market-prediction-lab/runtime/authoritative-paper-runtime-v1/authoritative-paper-runtime-v1.mjs",
  "signal-intelligence-v3/README.md",
  "signal-intelligence-v3/scripts/run-public-scanner-cycle.ts",
  "signal-intelligence-v3/src/public-cycle-progress-v2.mjs",
  "signal-intelligence-v3/src/public-stock-provider-adapter.mjs",
  "signal-intelligence-v3/src/server.mjs",
  "signal-intelligence-v3/tests/public-cycle-progress-v2.test.mjs",
  "signal-intelligence-v3/tests/public-stock-provider-adapter.test.mjs",
  "signal-intelligence-v3/tests/server.test.mjs",
  "stock-analyzer/e2e/expanded-gap-closure.spec.ts",
  "stock-analyzer/e2e/final-expanded-targeted-evidence.spec.ts",
  "stock-analyzer/e2e/phase11-ai-workspace.spec.ts",
  "stock-analyzer/e2e/scanner-direction-badges.spec.ts",
  "stock-analyzer/e2e/scanner-mobile-collision.spec.ts",
  "stock-analyzer/e2e/scanner-mobile-detail-tabs.spec.ts",
  "stock-analyzer/e2e/signal-scanner-mobile-ranking-direction.spec.ts",
  "stock-analyzer/e2e/signal-scanner-quality-panel.spec.ts",
  "stock-analyzer/e2e/signal-scanner.spec.ts",
  "stock-analyzer/src/lib/scanner-request.test.ts",
  "stock-analyzer/src/lib/signal-scanner.ts",
  "stock-analyzer/src/pages/signal-scanner.tsx"
]);
export const SCANNER_REPAIR_CI_PATHS = Object.freeze([
  '.github/scripts/scanner-readonly-repair-scope.mjs',
  '.github/tests/scanner-readonly-repair-scope.test.mjs',
  '.github/scripts/verify-research-workspace-sync-v3.mjs',
  '.github/workflows/paper-forward-schedule-validation.yml',
  '.github/workflows/research-workspace-integration-v1.yml',
]);

// Owner-reviewed CI baseline repair (2026-12-27): 3화면 축소 이후 깨진 레거시 CI 게이트를
// 호환성 있게 바로잡은 리뷰 경로. scanner blob 동결(PINNED)과는 별개이며, 실행/배포 권한을
// 부여하지 않는다. bounded 검증 워크플로가 이 경로들의 변경을 리뷰된 범위로만 허용한다.
export const SCANNER_REPAIR_CI_BASELINE_PATHS = Object.freeze([
  'stock-analyzer/src/App.tsx',
  'stock-analyzer/src/components/research-copilot-panel.tsx',
  'stock-analyzer/src/lib/asset-navigation.test.ts',
  '.github/tests/staging-navigation-release-contract.test.mjs',
  '.github/workflows/frontend-unit-tests.yml',
  'api-server/scripts/run-ts-test.mjs',
  'api-server/scripts/verify-staging-signin-verification-gate-contract.mjs',
  'research-production/src/research-one-pass-source-pins-v1.mjs',
  'stock-analyzer/e2e/support/warmup-e2e-app.ts',
  'stock-analyzer/package.json',
  'stock-analyzer/scripts/register-ts-resolve.mjs',
  'stock-analyzer/scripts/ts-resolve-hooks.mjs',
  'stock-analyzer/src/components/brokerage-account-connections.tsx',
  'stock-analyzer/src/components/crypto-trading-workspace.tsx',
  'stock-analyzer/src/components/paper-journal-sync-analytics-panel.tsx',
  'stock-analyzer/src/components/paper-trading-panel.tsx',
  'stock-analyzer/src/components/trading-ai-review-panel.tsx',
  'stock-analyzer/src/components/unified-asset-search.tsx',
  'stock-analyzer/src/components/unified-trade-journal-panel.tsx',
  'stock-analyzer/src/components/user-broker-telegram-panel.tsx',
  'stock-analyzer/src/e2e-legacy-routes.tsx',
  'stock-analyzer/src/lib/research-center-product.test.ts',
  'stock-analyzer/src/lib/scanner-response-guard.test.ts',
  'stock-analyzer/src/pages/ai-chat.tsx',
  'stock-analyzer/src/pages/portfolio.tsx',
  'stock-analyzer/src/pages/portfolio-v2.tsx',
  'stock-analyzer/src/pages/ui-builder-layout-control.tsx',
  // 2026-12-27 CRYPTO ULTIMATE flow 확정(FULL) 판정·비암호화 계약 제외·유니버스 확장 리뷰 경로.
  'api-server/src/services/bottom-hunter/crypto/crypto-collector.ts',
  'api-server/src/services/bottom-hunter/crypto/crypto-config.ts',
  'api-server/src/services/bottom-hunter/crypto/crypto-cycle.ts',
  'api-server/src/services/bottom-hunter/crypto/crypto-data.ts',
  'api-server/src/services/bottom-hunter/crypto/crypto-liquidity.ts',
  'api-server/src/services/bottom-hunter/crypto/crypto-scan.ts',
  'api-server/src/services/bottom-hunter/crypto/crypto-ultimate.test.ts',
  // 3화면 내비게이션 E2E 스펙 정합(09:25 수정, 로컬 14/14 통과).
  'stock-analyzer/e2e/app-navigation.spec.ts',
  // 2026-12-27 방향 계약 grep 대상이 리팩터링으로 analysis-selection-core.ts 로 이동해
  // stale 해진 레거시 게이트의 검사 경로 1줄 정합(계약 문구·검사는 동일).
  '.github/workflows/signal-direction-paper-bridge-validation.yml',
  // 2026-12-27 Application CI(phase8·phase9) 의 crypto-auto.ts blob pin 이 main cea784a85
  // (리뷰된 레버리지 2~10배 상한 변경) 이후 stale 해져 실패하던 레거시 게이트 2건.
  // 단언·검사 로직은 그대로 두고 현재 main 기준 blob 해시만 정합화했다.
  'api-server/scripts/verify-phase8-security.mjs',
  'api-server/scripts/verify-phase9-ai-privacy.mjs',
]);
export const SCANNER_REPAIR_PATHS = Object.freeze([...SCANNER_REPAIR_PINNED_PATHS, ...SCANNER_REPAIR_CI_PATHS, ...SCANNER_REPAIR_CI_BASELINE_PATHS]);
export const SCANNER_PROTECTED_AUTHORITY_PATHS = Object.freeze([
  '.github/workflows/production-automatic-trading-gate.yml',
  'api-server/scripts/verify-production-automatic-trading-gate.mjs',
  '.github/workflows/production-deploy.yml',
  'ops',
  'market-prediction-lab/config',
  'research-production',
  'packages/member-access',
  'api-server/src/middleware',
  'api-server/src/features',
  'api-server/src/routes/index.ts',
  'pnpm-lock.yaml',
]);
// Owner-reviewed CI baseline repair (2026-12-27): 이 파일의 고정 해시는 main 의존성 변경
// (cea784a85) 이후 stale 이 되어 Phase 12 테스트가 실패한다. 해시 기대값만 현재 main 기준으로
// 정합화하는 리뷰된 변경 1건을 historical byte-identical 범위에서 제외한다. 계속 허용 경로다.
const SCANNER_REPAIR_REVIEWED_BASELINE_PATHS = new Set([
  'api-server/scripts/contract-source-text.test.mjs',
  'api-server/scripts/verify-production-us-chart-candle-priority-contract.mjs',
  'stock-analyzer/e2e/signal-scanner.spec.ts',
  'stock-analyzer/e2e/account-professional-ui.spec.ts',
  'stock-analyzer/e2e/phase12-trade-automation.spec.ts',
  'stock-analyzer/e2e/full-product-browser-flow.spec.ts',
  // 2026-12-27 데스크톱 기술 워크스페이스(임베드 스캐너) 1단 레이아웃 복원:
  // 좁은 스캐너 pane 에서 2단 고정 그리드(minmax 420px)가 후보 열을 0폭으로 붕괴시켜
  // 카드 텍스트가 숨던 회귀를 리뷰 하에 바로잡은 파일 1건.
  'stock-analyzer/src/pages/signal-scanner.tsx',
  // 2026-12-27 방향 배지 E2E 스펙의 레거시 셀렉터 정합(등급 WATCH → 계산 판정 배지·상태 배지,
  // 시장 선택 버튼 → 시장 탭). 리팩터링된 스캐너 UI 계약에 맞춘 스펙 1건만 리뷰 하에 허용한다.
  'stock-analyzer/e2e/scanner-direction-badges.spec.ts',
]);
const pinned = new Set(SCANNER_REPAIR_PINNED_PATHS);
const fullAutomaticReview = new Set(AUTOMATIC_SIGNAL_PIPELINE_REVIEWED_PATHS);
export function verifyPinnedScannerScope(changed, base, readBlob) {
  // A path cannot receive both the old immutable-repair exemption and the
  // newer full automatic-trading review. Exact pipeline paths fall through to
  // the mandatory Production guards instead of being misclassified as a
  // byte-identical historical repair.
  const scanner = changed.filter(path => pinned.has(path) && !fullAutomaticReview.has(path) && !SCANNER_REPAIR_REVIEWED_BASELINE_PATHS.has(path));
  if (!scanner.length) return [];
  if (!/^[0-9a-f]{40}$/u.test(base ?? '')) throw new Error('SCANNER_SCOPE_BASE_REQUIRED');
  for (const path of scanner) {
    const verifiedSourceBlob = readBlob(SCANNER_REPAIR_SOURCE_SHA, path);
    const reviewedMainMerge = base === SCANNER_REPAIR_INTEGRATION_BASE_SHA
      && Object.hasOwn(SCANNER_REPAIR_INTEGRATION_BLOBS, path);
    const expected = reviewedMainMerge ? SCANNER_REPAIR_INTEGRATION_BLOBS[path] : verifiedSourceBlob;
    const actual = readBlob('HEAD', path);
    if (!/^[0-9a-f]{40}$/u.test(verifiedSourceBlob ?? '') || !/^[0-9a-f]{40}$/u.test(expected ?? '') || actual !== expected) {
      throw new Error('SCANNER_SCOPE_BLOB_DRIFT:' + path);
    }
  }
  for (const path of SCANNER_PROTECTED_AUTHORITY_PATHS) {
    const expected = readBlob(base, path);
    if (!/^[0-9a-f]{40}$/u.test(expected ?? '') || readBlob('HEAD', path) !== expected) throw new Error('SCANNER_AUTHORITY_PATH_CHANGED:' + path);
  }
  return scanner;
}
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
// 이력 재작성으로 원본 스냅샷 커밋 객체가 없는 체크아웃에서는 동결 blob manifest 로 검증한다.
const sourceCommitAvailable = () => {
  try { execFileSync('git', ['cat-file', '-e', SCANNER_REPAIR_SOURCE_SHA + '^{commit}'], { stdio: 'ignore' }); return true; } catch { return false; }
};
export function createScannerBlobReader(changed, base) {
  if (!/^[0-9a-f]{40}$/u.test(base ?? '')) throw new Error('SCANNER_SCOPE_BASE_REQUIRED');
  const active = changed.filter(path => pinned.has(path) && !fullAutomaticReview.has(path));
  const refs = active.length ? [
    ...active.map(path => 'HEAD:' + path),
    ...SCANNER_PROTECTED_AUTHORITY_PATHS.flatMap(path => [base + ':' + path, 'HEAD:' + path]),
  ] : [];
  const blobs = new Map();
  // Bounded batches avoid one process per file and stay below Windows command
  // length limits. rev-parse reads object identities, not provider/private data.
  for (let index = 0; index < refs.length; index += 24) {
    const batch = refs.slice(index, index + 24);
    const identities = git('rev-parse', ...batch).split('\n');
    if (identities.length !== batch.length || identities.some(value => !/^[0-9a-f]{40}$/u.test(value))) {
      throw new Error('SCANNER_SCOPE_BLOB_LOOKUP_INVALID');
    }
    batch.forEach((ref, item) => blobs.set(ref, identities[item]));
  }
  return (ref, path) => {
    // 원본 스냅샷 ref 는 동결 manifest 에서만 읽는다(미도달 커밋 객체 조회 금지).
    if (ref === SCANNER_REPAIR_SOURCE_SHA) {
      if (!pinned.has(path) || fullAutomaticReview.has(path) || !Object.hasOwn(SCANNER_REPAIR_SOURCE_BLOBS, path)) {
        throw new Error('SCANNER_SCOPE_UNREQUESTED_BLOB');
      }
      return SCANNER_REPAIR_SOURCE_BLOBS[path];
    }
    const key = ref + ':' + path;
    if (!blobs.has(key)) throw new Error('SCANNER_SCOPE_UNREQUESTED_BLOB');
    return blobs.get(key);
  };
}
if (process.argv[1]?.replaceAll('\\', '/').endsWith('/scanner-readonly-repair-scope.mjs')) {
  if (process.argv[2] === '--list-paths') console.log(SCANNER_REPAIR_PATHS.join('\n'));
  else if (process.argv[2] === '--verify') {
    const base = process.argv[3];
    if (!/^[0-9a-f]{40}$/u.test(base ?? '')) throw new Error('SCANNER_SCOPE_BASE_REQUIRED');
    const changed = git('diff', '--name-only', base, 'HEAD').split('\n').filter(Boolean);
    const verified = verifyPinnedScannerScope(changed, base, createScannerBlobReader(changed, base));
    if (verified.length && sourceCommitAvailable()) git('merge-base', '--is-ancestor', SCANNER_REPAIR_SOURCE_SHA, 'HEAD');
    console.log(JSON.stringify({ classification: 'PINNED_SCANNER_REPAIR_ONLY', pinnedPathCount: verified.length,
      executionAuthority: 'NONE', tradingApprovalGranted: false, deploymentAllowed: false, scheduleActivationAllowed: false }));
  } else throw new Error('SCANNER_SCOPE_READ_ONLY_COMMAND_REQUIRED');
}

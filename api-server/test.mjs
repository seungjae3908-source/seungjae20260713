import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const repositoryRoot = path.resolve(root, '..');
const mode = process.argv[2] ?? 'all';
const groups = {
  phase2: [
    path.join(root, 'src/services/futures-market-data.service.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/futures-market-format.test.ts'),
  ],
  risk: [
    path.join(root, 'src/services/trading-risk-engine.service.test.ts'),
    path.join(root, 'src/services/formula-ai-live-exception.service.test.ts'),
    path.join(root, 'src/services/formula-ai-auto-rehearsal.service.test.ts'),
  ],
  phase4: [
    path.join(root, 'src/services/futures-contract-rules.service.test.ts'),
    path.join(root, 'src/services/trading-risk-contract-rules.test.ts'),
  ],
  phase5: [
    path.join(root, 'src/services/backtest-paper-handoff.service.test.ts'),
    path.join(root, 'src/services/backtest-engine.service.test.ts'),
    path.join(root, 'src/services/backtest-cost-parity.test.ts'),
    path.join(root, 'src/services/backtest-indicators-edge.test.ts'),
    path.join(root, 'src/services/backtest-data.service.test.ts'),
    path.join(root, 'src/services/backtest-performance.test.ts'),
  ],
  phase6: [
    path.join(root, 'src/services/paper-trading-engine.service.test.ts'),
    path.join(root, 'src/services/paper-trading-ledger-consistency.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/paper-trading-storage.test.ts'),
  ],
  phase7: [
    path.join(root, 'src/services/paper-journal-sync.service.test.ts'),
    path.join(root, 'src/services/paper-journal-service-role.repository.test.ts'),
    path.join(root, 'src/services/paper-journal-analytics.service.test.ts'),
    path.join(root, 'src/services/unified-trade-journal.service.test.ts'),
    path.join(root, 'src/services/paper-journal-migration.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/paper-journal-sync-storage.test.ts'),
  ],
  phase8: [
    path.join(root, 'src/services/member-access-phase8.test.ts'),
    path.join(root, 'src/services/member-administration.service.test.ts'),
    path.join(root, 'src/services/release-candidate-phase8.test.ts'),
    path.join(root, 'src/routes/member-access-phase8.smoke.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/paper-journal-archive-phase8.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/paper-journal-batching-phase8.test.ts'),
  ],
  phase9: [
    path.join(root, 'src/services/research-copilot.service.test.ts'),
    path.join(root, 'src/services/research-dual-free-ai.service.test.ts'),
    path.join(root, 'src/services/research-groq-one-shot-transport.service.test.ts'),
    path.join(root, 'src/tools/research-workspace-one-shot-v12.test.ts'),
    path.join(root, 'src/services/research-canonical-bundle-offline-publisher.service.test.mjs'),
    path.join(root, 'src/services/research-canonical-bundle-assembler.service.test.mjs'),
    path.join(root, 'src/services/research-canonical-component-registry.service.test.mjs'),
    path.join(root, 'src/services/strategy-health-research-adapter.service.test.ts'),
    path.join(root, 'src/services/trading-ai-review-phase9.test.ts'),
    path.join(root, 'src/routes/paper-journal-ai-preview-privileges.test.ts'),
    path.join(root, 'src/services/ai-chat.service.test.ts'),
    path.join(root, 'src/services/ai-chat-public-crypto-context.service.test.ts'),
    path.join(root, 'src/services/ai-chat-hardening.service.test.ts'),
    path.join(root, 'src/services/signal-score.test.ts'),
    path.join(root, 'src/services/bounded-scanner.service.test.ts'),
    path.join(root, 'src/services/scanner-request-guard.service.test.ts'),
    path.join(root, 'src/services/scanner-signal-policy.service.test.ts'),
    path.join(root, 'src/services/scanner-price-precision.service.test.ts'),
    path.join(root, 'src/services/scanner-signal-lifecycle.service.test.ts'),
    path.join(root, 'src/services/scanner-market-action.service.test.ts'),
    path.join(root, 'src/services/scanner-access-control.service.test.ts'),
    path.join(root, 'src/services/scanner-data-quality.service.test.ts'),
    path.join(root, 'src/services/scanner-quant-strategy.service.test.ts'),
    path.join(root, 'src/services/scanner-strategy-profile.service.test.ts'),
    path.join(root, 'src/services/signal-performance-learning.service.test.ts'),
    // 4시장 signal-eval 표본 회계(자연/평가가능/MISSING 분리)는 지속 성능 원장 계약이다.
    path.join(root, 'src/services/signal-performance-persistence.service.test.ts'),
    // 스캐너 브리지가 손절가·목표가·확정 봉 시각을 보존하는지(자연 표본 생산 공백) 계약.
    path.join(root, 'src/services/scanner-bridge-natural-sample.test.ts'),
    // 스캐너 자연 후보 → 지속 signal-eval 이벤트/아웃컴 기록 계약(멱등·사후확정·결측 보존).
    path.join(root, 'src/services/scanner-natural-signal.service.test.ts'),
    // 사후 Outcome 배치: 재실행 멱등·부분 실패 복구·기존 확정 보존·집계 항등식 계약.
    path.join(root, 'src/services/scanner-signal-outcome-batch.service.test.ts'),
    // 공개 캔들 원천 → 사후 확정 배치: 정규화·look-ahead 차단·조회 제한·원천 추적 계약.
    path.join(root, 'src/services/scanner-post-bars.service.test.ts'),
    // 거래 달력(휴장일·조기폐장·DST·미확인 연도) 판정과 세션 경계 계약.
    path.join(root, 'src/services/market-trading-calendar.test.ts'),
    // 달력이 지목한 MISSING 봉의 재조회·부분 복구·조회실패 분리·멱등성 계약.
    path.join(root, 'src/services/scanner-missing-bar-recovery.service.test.ts'),
    // 복구 원장: 원자 append·동시 중복 0·손상 fail-closed·재시작 재사용·데이터 해시 정합성 계약.
    path.join(root, 'src/services/scanner-recovery-ledger.service.test.ts'),
    // 24시간 시장 연속성 후보(GAP_DETECTED)·3단계 판정·granularity/상장/장애/중복 계약.
    path.join(root, 'src/services/scanner-continuity-gap.test.ts'),
    // 거래량 증거: 0/null/미제공 분리·NO_TRADE/MISSING 구분·volumeHash 별도 계약.
    path.join(root, 'src/services/scanner-volume-evidence.test.ts'),
    // 0 거래 봉 처리: ZERO/NULL 봉만으로 WIN/LOSS 확정 금지·후속 봉 시간순서·targetBeforeStop=null.
    path.join(root, 'src/services/scanner-zero-volume-bar-handling.test.ts'),
    // 거래 가능 봉 비율: 분모=고유 원천 슬롯(MISSING 포함)·분자=POSITIVE+유효 OHLC·상호 배타 집계.
    path.join(root, 'src/services/scanner-tradable-bar-ratio.test.ts'),
    // 비율 인지 표본 상태: 데이터 근거/독립 Outcome/통계적 충분성 분리, 임의 임계값 금지.
    path.join(root, 'src/services/signal-ratio-aware-sample.service.test.ts'),
    // 광폭 구간 슬롯 산술 계수: 1999/2000/2001/0 경계·메모리 보호·24h vs 세션 달력 격자.
    path.join(root, 'src/services/scanner-wide-window-slot-counting.test.ts'),
    // 29차 — granularity별 표본/근거 분리(5m·15m·1h 혼합 집계 금지, 동일 signalId 중복 계수 금지)
    path.join(root, 'src/services/scanner-granularity-isolation.test.ts'),
    // 32차 — 라우트 인벤토리 가드(라우트 조용한 소실 방지, prefix 추정 금지)
    path.join(root, 'src/routes/route-inventory.test.ts'),
    // 34차 — 코인 특이정보 피드 미연결 계약(200 ok:false) 고정
    path.join(root, 'src/routes/special-feed-contract.test.ts'),
    // 35차 — 무세션 인증 경계(401/fail-closed, 쓰기 차단) 통합 가드
    path.join(root, 'src/routes/api-auth-boundary.test.ts'),
    // 36차 — 승인된 무료 모델 기본값·유료 전환 금지 가드
    path.join(root, 'src/services/ai-chat-free-model-guard.test.ts'),
    // 4시장 사후 캔들 원천: 세션/공백 구분·시장별 소스 라우팅·방향 정책·18차 확정 보존 계약.
    path.join(root, 'src/services/scanner-post-bars-4market.test.ts'),
    path.join(root, 'src/services/scanner-quant-hardening.service.test.ts'),
    path.join(root, 'src/services/scanner-market-profile-overlay.service.test.ts'),
    path.join(root, 'src/services/scanner-ai-provider.service.test.ts'),
    path.join(root, 'src/services/scanner-ai-evidence-review.service.test.ts'),
    path.join(root, 'src/services/market-intelligence-ai-analysis.service.test.ts'),
    path.join(root, 'src/services/scanner-backtest-metrics.service.test.ts'),
    path.join(root, 'src/services/scanner-candidate-ranking.service.test.ts'),
    path.join(root, 'src/services/stock-signal-scanner-aggregation.test.ts'),
    path.join(root, 'src/services/crypto-signal-scanner.service.test.ts'),
    path.join(root, 'src/services/crypto-futures-directional-formula.service.test.ts'),
    path.join(root, 'src/services/crypto-futures-directional-scanner.service.test.ts'),
    path.join(root, 'src/services/scanner-crypto-price-precision.service.test.ts'),
    path.join(root, 'src/services/market-intelligence-client.service.test.ts'),
    path.join(root, 'src/services/scanner-market-intelligence.service.test.ts'),
    path.join(root, 'src/lib/bounded-work-pool.test.ts'),
    path.join(root, 'src/lib/cache.test.ts'),
    path.join(root, 'src/providers/yahoo-timeframe.test.ts'),
    path.join(root, 'src/providers/krx-source-pair.test.ts'),
    path.join(root, 'src/providers/nasdaq-trader.test.ts'),
    path.join(root, 'src/services/scanner-outcome.test.ts'),
    path.join(root, 'src/providers/toss.test.ts'),
    path.join(root, 'src/services/telegram-notification.service.test.ts'),
    path.join(root, 'src/services/telegram-test-message.service.test.ts'),
    path.join(root, 'src/modules/portfolio/portfolio-core.test.ts'),
    path.join(root, 'src/modules/portfolio/canonical-journal-adapter.test.ts'),
    path.join(root, 'src/modules/portfolio/evidence-weighted-capital-allocation.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/trading-ai-review-storage.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/analysis-selection.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/asset-navigation.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/chart-analysis.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/scanner-request.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/signal-scanner-profile.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/chart-live-timeline.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/chart-candle-normalizer.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/chart-indicator-engine.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/chart-structure-engine.test.ts'),
  ],
  phase12: [
    path.join(root, 'src/services/canonical-provider-action-contract.service.test.ts'),
    path.join(root, 'src/services/three-provider-predeploy-readiness.service.contract.test.ts'),
    path.join(root, 'src/services/three-provider-predeploy-readiness.service.test.ts'),
    path.join(root, 'src/services/trade-approval-paper-guard.service.test.ts'),
    path.join(root, 'src/services/trade-automation-integration.test.ts'),
    path.join(root, 'src/services/formula-ai-auto-rehearsal.service.test.ts'),
    path.join(root, 'src/services/trade-kiwoom-readonly-contract.test.ts'),
    path.join(root, 'src/services/kiwoom-readonly-order-recovery.service.test.ts'),
    path.join(root, 'src/services/member-auto-trading-fx.service.test.ts'),
    path.join(root, 'src/services/member-auto-trading-background-worker.service.test.ts'),
    path.join(root, 'src/services/member-auto-trading-ai-review-evidence.service.test.ts'),
    path.join(root, 'src/services/member-auto-trading-readiness.service.test.ts'),
    path.join(root, 'src/services/admin-four-market-paper-capital.service.test.ts'),
    path.join(root, 'src/services/admin-four-market-paper-readback.service.test.ts'),
    path.join(root, 'src/services/member-four-market-paper-wallet-migration.test.ts'),
    // 500k high-water compound/reserve, settled KRW, page-completeness and
    // daily-loss gates are live-order safety contracts, not optional tests.
    path.join(root, 'src/services/trade-rule-pack-pilot-capital.service.test.ts'),
    path.join(root, 'src/services/automatic-live-budget.service.test.ts'),
    path.join(root, 'src/services/automatic-live-position-isolation.service.test.ts'),
    path.join(root, 'src/services/public-live-plan-origin.service.test.ts'),
    path.join(root, 'src/services/automatic-live-preactivation-audit.service.test.ts'),
    path.join(root, 'src/services/member-auto-trading-paper-position-bridge.service.test.ts'),
    path.join(root, 'src/services/trade-market-intelligence-integration.test.ts'),
    path.join(root, 'src/services/trade-automation-repository-compatibility.test.ts'),
    path.join(root, 'src/services/trade-kill-switch.test.ts'),
    path.join(root, 'src/services/trade-order-recovery.test.ts'),
    path.join(root, 'src/services/trade-cancel-reconciliation.test.ts'),
    path.join(root, 'src/services/trade-recovery-worker.test.ts'),
    path.join(root, 'src/services/trade-pre-submission-risk.test.ts'),
    path.join(root, 'src/services/trade-execution-pre-submission.test.ts'),
    // 주문 실행 안전 게이트(order-execution-safety v1): 신원·중복 재전송·최종 허용금액·호가단위.
    path.join(root, 'src/services/trade-order-execution-safety.test.ts'),
    // 리스크 기반 수량(risk-position-sizing v1): 손절폭·연패·시장 배분·원장 드리프트.
    path.join(root, 'src/services/trade-position-sizing-safety.test.ts'),
    // 비용표 승인 체인(cost-model-approval v1): sha256·intent·엔진/표 일치·세전/세후 분리.
    path.join(root, 'src/services/cost-model-approval.test.ts'),
    // API 응답 계약 가드(api-contract-guard v1): 추가만 허용·타입 고정·null≠0·에러 형태·ISO 시각.
    path.join(root, 'src/contracts/api-response-contract.test.ts'),
    // 시장 데이터 판정(market-data-pipeline v1): 프로바이더 실패 vs 0건 vs 스테일 분리.
    path.join(root, 'src/services/market-data-outcome.test.ts'),
    // 알림 규칙(alerting-rules v1): 3종 상태·편집만 하고 끝내기 금지·실패 원인·신호 오인 문구.
    path.join(root, 'src/services/alert-delivery-rules.test.ts'),
    // 시장 원장 대조(market-ledger-reconciliation v1): 실현손익·비용·증거금·예약·드리프트 확정.
    path.join(root, 'src/services/market-ledger-reconciliation.test.ts'),
    // 외부 리서치 읽기 전용(tauric-research-readonly-v1): 없으면 0건이 아니라 미확인,
    // 키/경로 마스킹, 권한 상수 덮어쓰기.
    path.join(root, 'src/services/tauric-research-readonly.test.ts'),
    // 외부 리서치 질문 잡(tauric-agent-job-v1): 단계 스트리밍·실패 사유·동시 실행 상한.
    path.join(root, 'src/services/tauric-agent-job.test.ts'),
    // 캔들 경로 기존 계약(정렬·중복·빈 배열 정직 반환) 회귀 감시.
    path.join(root, 'src/routes/crypto-candles-order.route.test.ts'),
    path.join(root, 'src/services/trade-execution-toss-verification.test.ts'),
    path.join(root, 'src/services/trade-order-amendment.service.test.ts'),
    path.join(root, 'src/services/trade-provider-http-error.service.test.ts'),
    path.join(root, 'src/services/trading-provider-response.service.test.ts'),
    path.join(root, 'src/services/bitget-native-protection-readonly.service.test.ts'),
    path.join(root, 'src/services/trade-risk-envelope.test.ts'),
    path.join(root, 'src/services/trade-split-order-planner.test.ts'),
    path.join(root, 'src/services/trade-split-order-materializer.test.ts'),
    path.join(root, 'src/services/trade-split-order-execution.test.ts'),
    path.join(root, 'src/routes/trade-automation.smoke.test.ts'),
    path.join(root, 'src/routes/paper-journal.smoke.test.ts'),
    path.join(root, 'src/routes/stocks-legacy-auto-trade-guard.test.ts'),
    path.join(root, 'src/routes/trade-automation-split.smoke.test.ts'),
    path.join(root, 'src/routes/trade-automation-recovery.smoke.test.ts'),
    path.join(root, 'src/routes/trade-automation-cancel-race.smoke.test.ts'),
    path.join(root, 'src/routes/account-connections.contract.test.ts'),
    path.join(root, 'src/features/account-readonly/tests/account-readonly.runtime.test.ts'),
    path.join(root, 'src/features/account-readonly/staging-account-readonly-evidence-diagnostics.test.ts'),
    path.join(root, 'src/features/account-readonly/tests/account-readonly.credentials.test.ts'),
    path.join(root, 'src/routes/stock-orderbook.test.ts'),
    path.join(root, 'src/services/market-information.service.test.ts'),
    path.join(root, 'src/services/public-market-http.test.ts'),
    path.join(root, 'src/lib/deployment-identity.test.ts'),
    path.join(root, 'src/lib/frontend-static-cache.test.ts'),
    path.join(root, 'src/lib/upbit-candle-time.test.ts'),
    path.join(root, 'src/lib/intraday-candle-aggregation.test.ts'),
    path.join(root, 'src/kiwoom-chart-window.test.ts'),
    path.join(root, 'src/features/user-broker-telegram/user-broker-telegram.service.test.ts'),
    path.join(root, 'src/features/user-broker-telegram/trade-execution-event-bridge.service.test.ts'),
    path.join(root, 'src/features/user-broker-telegram/user-broker-telegram.runtime.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/market-information.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/profile-request-coordinator.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/auth-bootstrap.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/backup-sync-lifecycle.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/e2e/support/safe-api-diagnostic.test.ts'),
  ],
  // Scope-only Telegram QA. Keep full app, market, chart and provider tests
  // in their existing required CI; never use this lane as a CI bypass.
  telegram: [
    path.join(root, 'src/lib/telegram-worker-ownership.test.ts'),
    path.join(root, 'src/services/telegram-ai-watch-delivery.service.test.ts'),
    path.join(root, 'src/services/telegram-notification.service.test.ts'),
    path.join(root, 'src/services/telegram-test-message.service.test.ts'),
    path.join(root, 'src/services/telegram-market-brief.service.test.ts'),
    path.join(root, 'src/services/telegram-readable-format.service.test.ts'),
    path.join(root, 'src/services/telegram-investment-intelligence.service.test.ts'),
    path.join(root, 'src/services/scanner-telegram-plan-format.service.test.ts'),
    path.join(root, 'src/services/member-holdings-telegram-alert.contract.test.ts'),
    path.join(root, 'src/services/member-holdings-telegram-producer.service.test.ts'),
    path.join(root, 'src/features/user-broker-telegram/user-broker-telegram.service.test.ts'),
    path.join(root, 'src/features/user-broker-telegram/user-broker-telegram.runtime.test.ts'),
    path.join(root, 'src/features/user-broker-telegram/trade-execution-event-bridge.service.test.ts'),
  ],
  search: [
    path.join(root, 'src/services/unified-asset-search.service.test.ts'),
    path.join(root, 'src/services/unified-asset-search-fallback.test.ts'),
    path.join(repositoryRoot, 'stock-analyzer/src/lib/unified-asset-search.test.ts'),
    path.join(root, 'src/routes/unified-search.smoke.test.ts'),
  ],
  smoke: [
    path.join(root, 'src/routes/research-copilot.smoke.test.ts'),
    path.join(root, 'src/routes/futures-market-data.smoke.test.ts'),
    path.join(root, 'src/routes/trading-risk.smoke.test.ts'),
    path.join(root, 'src/routes/futures-contract-rules.smoke.test.ts'),
    path.join(root, 'src/routes/backtests.smoke.test.ts'),
    path.join(root, 'src/routes/paper-trading.smoke.test.ts'),
    path.join(root, 'src/routes/paper-journal.smoke.test.ts'),
    path.join(root, 'src/routes/paper-journal-query-identity.smoke.test.ts'),
    path.join(root, 'src/routes/unified-trade-journal.route.test.ts'),
    path.join(root, 'src/routes/portfolio-advisor-canonical.route.test.ts'),
    path.join(root, 'src/routes/bounded-market-scan.smoke.test.ts'),
    path.join(root, 'src/routes/signal-scanner-auth.smoke.test.ts'),
    path.join(root, 'src/routes/scanner-ai-evidence-review.smoke.test.ts'),
    path.join(root, 'src/routes/kiwoom-rankings-safe.smoke.test.ts'),
    path.join(root, 'src/routes/market-information.smoke.test.ts'),
    path.join(root, 'src/routes/unified-search.smoke.test.ts'),
    path.join(root, 'src/routes/stock-orderbook.smoke.test.ts'),
    path.join(root, 'src/routes/market-summary-availability.smoke.test.ts'),
    path.join(root, 'src/routes/sector-popular-availability.smoke.test.ts'),
  ],
};

// Round 70: 미등록 114개 읽기 전용 dry-run 에서 RUNNABLE 로 분류된 테스트만 편입.
// WRITE_RISK/ENV_DEPENDENT_NETWORK/ENVIRONMENT_DEPENDENT 는 실행하지 않았다.
groups.ungroupedSafe = [
  path.join(root, 'src/modules/portfolio/intelligence-v2.test.ts'),
  // ML 코어(피처·워크포워드·게이트·레지스트리) — 실제 학습 경로의 회귀 방지
  path.join(root, 'src/research/ml-core.test.ts'),
  path.join(root, 'src/lib/provider-failure-log.test.ts'),
  path.join(root, 'src/lib/rss-date.test.ts'),
  path.join(root, 'src/routes/agent-hub-control-contract.test.ts'),
  path.join(root, 'src/services/futures-live-limited-capability.service.test.ts'),
  path.join(root, 'src/services/paper-forward-authoritative-input-preparation.service.test.ts'),
  path.join(root, 'src/services/trade-profitability-attestation.service.test.ts'),
  path.join(root, 'src/services/paper-futures-funding-certificate.service.test.ts'),
  path.join(root, 'src/services/manual-paper-canonical-evidence-source.service.test.ts'),
  path.join(root, 'src/services/forward-calibration-gross-edge.service.test.ts'),
  path.join(root, 'src/services/recommendation-change-percent-truth.service.test.ts'),
  path.join(root, 'src/services/trade-split-order.repository.test.ts'),
  path.join(root, 'src/services/decision-gate-attribution.service.test.ts'),
  path.join(root, 'src/services/trade-history-completeness.service.test.ts'),
  path.join(root, 'src/services/research-workspace-transcript-v6.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-calibration-oos-validation.service.test.ts'),
  path.join(root, 'src/services/research-bundle.test.mjs'),
  path.join(root, 'src/services/authoritative-paper-liquidity-impact-cost-evidence.service.test.ts'),
  path.join(root, 'src/services/trade-execution-ledger-projection.service.test.ts'),
  path.join(root, 'src/services/pump-reversal-prospective-runtime-dependencies.service.test.ts'),
  path.join(root, 'src/services/member-auto-trading-market-mark.service.test.ts'),
  path.join(root, 'src/services/strategy-health-observatory.service.test.ts'),
  path.join(root, 'src/services/recommendation-deadline.service.test.ts'),
  path.join(root, 'src/services/pump-reversal-prospective-risk-source-wiring.service.test.ts'),
  path.join(root, 'src/services/paper-canonical-validation-freshness-policy.service.test.ts'),
  path.join(root, 'src/services/four-market-auto-readiness.test.ts'),
  path.join(root, 'src/services/forward-recommendation-observer-runtime.service.test.ts'),
  // 기록 기반 입장 정책(대표 승인 2026-12-24): 등급 제거·파라미터 풀링·비용 후 승격/강등.
  path.join(root, 'src/services/forward-observation-admission-policy.service.test.ts'),
  path.join(root, 'src/services/paper-forward-authoritative-side-identity.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-v3-prospective-methodology.service.test.ts'),
  path.join(root, 'src/services/scanner-crypto-futures-paper-admission-composer.service.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-production-policy-manifest.service.test.ts'),
  path.join(root, 'src/services/trade-open-orders-adapters.test.ts'),
  path.join(root, 'src/services/pump-reversal-paper-risk-sizing.service.test.ts'),
  path.join(root, 'src/services/investment-copilot-query.service.test.ts'),
  path.join(root, 'src/services/scanner-profit-cost-evidence-adapter.service.test.ts'),
  path.join(root, 'src/services/strategy-promotion-research-bridge.service.test.ts'),
  path.join(root, 'src/services/research-adoption-review-gate.service.test.ts'),
  path.join(root, 'src/services/scanner-adaptive-threshold-arena.smoke.test.ts'),
  path.join(root, 'src/services/forward-observer-canonical-metadata.service.test.ts'),
  path.join(root, 'src/services/trade-automation-unified-journal-adapter.test.ts'),
  path.join(root, 'src/services/unified-trade-journal-average-cost.test.ts'),
  // Round 72: fixture(syncedJournalPayload)에 필수 orderId 를 반영해 계약 드리프트가 해소됨.
  // Round 71 판정: 4건 모두 DATA_FIXTURE_INVALID → 이제 8/8 이 실제로 통과하므로 정상 그룹으로 복귀.
  path.join(root, 'src/services/unified-trade-journal-canonical-binding.service.test.ts'),
  path.join(root, 'src/services/bitget-futures-public-evidence.service.test.ts'),
  path.join(root, 'src/services/manual-paper-canonical-runtime-readiness.service.test.ts'),
  path.join(root, 'src/services/scanner-ev-gate.service.test.ts'),
  path.join(root, 'src/services/crypto-futures-derivatives-evidence.service.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-v3-cohort-freeze.service.test.ts'),
  path.join(root, 'src/services/trade-automatic-reduce-only-risk.test.ts'),
  path.join(root, 'src/services/scanner-crypto-public-event-intelligence.service.test.ts'),
  path.join(root, 'src/services/forward-recommendation-observer.service.test.ts'),
  path.join(root, 'src/services/investment-copilot-tools.service.test.ts'),
  path.join(root, 'src/services/scanner-crypto-futures-paper-admission-evidence-producer.service.test.ts'),
  path.join(root, 'src/services/research-center-markets-contract.test.ts'),
  path.join(root, 'src/services/market-data.quote-time.test.ts'),
  path.join(root, 'src/services/authoritative-paper-partial-fill-cost-evidence.service.test.ts'),
  path.join(root, 'src/services/trade-orphan-order-guard.test.ts'),
  path.join(root, 'src/services/fast-profitability-activation.service.test.ts'),
  path.join(root, 'src/services/scanner-ai-failover.service.test.ts'),
  path.join(root, 'src/services/trade-automation-policy-guard.service.test.ts'),
  path.join(root, 'src/services/paper-forward-authoritative-input-preparation.liquidity-scope.test.ts'),
  path.join(root, 'src/services/member-auto-trading-exit-plan.service.test.ts'),
  path.join(root, 'src/services/manual-paper-canonical-runtime-evidence-source.service.test.ts'),
  path.join(root, 'src/services/pump-reversal-prospective-full-cost-source-wiring.service.test.ts'),
  path.join(root, 'src/services/pump-reversal-prospective-risk-owner.service.test.ts'),
  path.join(root, 'src/services/automatic-live-owner-policy.service.test.ts'),
  path.join(root, 'src/services/automatic-live-unrealized-risk.service.test.ts'),
  path.join(root, 'src/services/profit-first-current-main-core.test.ts'),
  path.join(root, 'src/features/account-readonly/account-readonly.portfolio-source.test.ts'),
  path.join(root, 'src/features/account-readonly/account-readonly.journal-history.toss.test.ts'),
  path.join(root, 'src/features/account-readonly/account-readonly.portfolio-adapter.test.ts'),
  path.join(root, 'src/features/toss-orderbook/toss-orderbook.provider.test.ts'),
  path.join(root, 'src/features/device-trust/device-trust.service.test.ts'),
  // Round 74: Round 73 읽기 전용 감사에서 ISOLATED_TEMP_CONFIRMED(A)로 판정된 16건.
  // 쓰기 대상이 mkdtemp() 로 만든 테스트 전용 디렉터리뿐이고 finally/after 로 정리되며
  // 저장소·운영 경로·DB·큐·외부 서비스 쓰기가 0 임을 파일별로 확인했다.
  // #3(forward-observer-scanner-quality-consumer)·#6(telegram-v3-signal-followup)은 이번
  // 라운드에서 cleanup 만 보강했고, 별도 승인 전까지 여기에 등록하지 않는다.
  path.join(root, 'src/routes/research-workspace-pit-minute-coverage.smoke.test.ts'),
  path.join(root, 'src/services/signal-intelligence-telegram-subscriber.service.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-calibration-runtime-locator-activation.service.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-calibration-split-audit.service.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-calibration-runtime-binding-resolver.service.test.ts'),
  path.join(root, 'src/services/research-bundle-file-store.test.mjs'),
  path.join(root, 'src/services/public-forward-partial-fill-calibration-production-reader.service.test.ts'),
  path.join(root, 'src/services/research-paper-dataset-identity-prewire.test.ts'),
  path.join(root, 'src/services/strategy-promotion.service.test.ts'),
  path.join(root, 'src/services/forward-observer-validation-receipt-owner.service.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-calibration-runtime-binding-contract.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-calibration-pointer-recovery.service.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-calibration-production-caller.service.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-calibration-dataset-store.service.test.ts'),
  path.join(root, 'src/services/fast-profitability-evidence-runtime.service.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-calibration-capture-ingest.service.test.ts'),
  // Round 76: Round 75 읽기 전용 감사에서 A(ISOLATED_MOCK_CONFIRMED)로 판정된 NETWORK 22건 +
  // ENVIRONMENT/DB 2건, 그리고 Round 74 에서 cleanup 을 보강한 #3·#6 까지 총 26건.
  // 전부 외부 egress 0(전역 fetch 교체 / 경계 주입 / loopback self-server / 순수 함수)이며
  // DB·큐·공유 상태 접근과 금융 부작용이 코드상 차단됨을 확인했다.
  // 주의: 아래 statistical-calibration-admission 은 test() 하위 테스트 없이 모듈 로드 시점
  // top-level assertion 으로 동작하므로 subtest 수가 0 이다(파일 등록과 테스트 수는 별개 집계).
  path.join(root, 'src/providers/naver.test.ts'),
  path.join(root, 'src/providers/finnhub.test.ts'),
  path.join(root, 'src/providers/yahoo.test.ts'),
  path.join(root, 'src/routes/strategy-promotion.smoke.test.ts'),
  path.join(root, 'src/routes/trade-execution-ledger.route.test.ts'),
  path.join(root, 'src/routes/research-overview.test.ts'),
  path.join(root, 'src/services/forward-observer-desk.service.test.ts'),
  path.join(root, 'src/services/ai-research-desk.service.test.ts'),
  path.join(root, 'src/routes/market-intelligence-news-disclosure.test.ts'),
  path.join(root, 'src/services/research-center-readonly-contract.service.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-statistical-calibration-admission.service.test.ts'),
  path.join(root, 'src/services/research-workspace-authorization-v5.test.ts'),
  path.join(root, 'src/services/authoritative-paper-latency-cost-evidence.service.test.ts'),
  path.join(root, 'src/services/trade-execution-bitget-verification.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-calibration-collector.service.test.ts'),
  path.join(root, 'src/services/telegram-signal-message-v2.service.test.ts'),
  path.join(root, 'src/services/trade-automation-run-control.service.test.ts'),
  path.join(root, 'src/services/news-disclosure-market-intelligence.service.test.ts'),
  path.join(root, 'src/services/automatic-paper-journal-mirror.service.test.ts'),
  path.join(root, 'src/services/public-forward-partial-fill-business-tolerance-decision-evidence.service.test.ts'),
  path.join(root, 'src/services/trade-execution-kiwoom-verification.test.ts'),
  path.join(root, 'src/services/scanner-news-disclosure-intelligence.service.test.ts'),
  path.join(root, 'src/features/account-readonly/account-readonly.journal-history.test.ts'),
  path.join(root, 'src/features/account-readonly/tests/account-readonly.test.ts'),
  path.join(root, 'src/features/member-investment/member-investment.route.test.ts'),
  path.join(root, 'src/features/member-investment/member-investment.test.ts'),
  // Round 74 cleanup 보강분(등록은 이번 라운드에서 승인됨). 테스트 본문은 변경하지 않는다.
  path.join(root, 'src/services/forward-observer-scanner-quality-consumer.service.test.ts'),
  path.join(root, 'src/services/telegram-v3-signal-followup.service.test.ts'),
  // Round 85(D6): 푸시 설정 저장이 텔레그램 설정을 파괴하지 않는지 검증하는 병합 계약 테스트.
  path.join(root, 'src/services/notification-types-merge.test.ts'),
];

groups.candlesContract = [
  path.join(root, 'src/routes/crypto-candles-order.route.test.ts'),
];

// Round 72: Round 70 의 ungroupedDrift 는 유일한 구성원(fixture 드리프트 1파일)이
// ungroupedSafe 로 복귀하면서 빈 그룹이 되었다. 빈 그룹을 남기면 `node --test` 가
// 인자 없이 실행되어 cwd 전체를 스캔할 위험이 있으므로 그룹과 모드를 함께 제거한다.
// (드리프트를 숨긴 것이 아니라, 해당 8개 테스트가 ungroupedSafe 에서 실제로 통과한다.)

groups.unit = [
  ...groups.candlesContract,
  ...groups.ungroupedSafe,
  ...groups.phase2,
  ...groups.risk,
  ...groups.phase4,
  ...groups.phase5,
  ...groups.phase6,
  ...groups.phase7,
  ...groups.phase8,
  ...groups.phase9,
  ...groups.phase12,
  groups.search[0],
  groups.search[1],
  groups.search[2],
  // 자동매매 안전 게이트 5대 항목 파생 로직(P2-1)
  path.join(root, 'src/services/auto-trading-safety-gate.service.test.ts'),
  path.join(root, 'src/routes/trade-automation-safety-gate.route.test.ts'),
  // 회원 긴급정지: 수동 포지션 미청산 계약 (P0)
  path.join(root, 'src/services/member-trading-stop.service.test.ts'),
  // E2E 신호→알림: 배치 중단(401/403·미설정)·일시장애·불량 시각 (6차)
  path.join(root, 'src/services/telegram-v3-current-source.service.test.ts'),
  // 체결→잔고→손익 원장 일관성 + 엔진 상태기계 (라운드96: 삭제된 파사드/테스트 복원)
  path.join(root, 'src/services/paper-trading-ledger-consistency.test.ts'),
  path.join(root, 'src/services/paper-trading-engine.service.test.ts'),
  // 스캐너 가격계획: 손절 1.25ATR + 비용 후 순 RR 1.0 역산 목표(2026-12-24)
  path.join(root, 'src/services/scanner-price-plan-levels.test.ts'),
  // 코인 소셜·뉴스 특징(공시 없는 코인 대체 자료, 관측 전용)
  path.join(root, 'src/research/crypto-social-features.test.ts'),
  // 코인선물 거미줄 엔진: 순수 계산·위험 게이트·런타임(모의/실거래 차단/일시정지/긴급정지)
  path.join(root, 'src/services/futures-web-grid-engine.test.ts'),
  path.join(root, 'src/services/futures-web-grid-runtime.test.ts'),
  path.join(root, 'src/services/futures-web-grid-ai.service.test.ts'),
  // Bottom Hunter S1.0 조건검색기: 3값 논리·PIT 확정봉·상태 전이·모집단 기록·API 가드
  path.join(root, 'src/services/bottom-hunter/bottom-hunter.test.ts'),
  // Bottom Hunter ULTIMATE 2.0: 신호 원장·시장별 Telegram 발송·가격 추적·일일 보고서·스케줄러·복구
  path.join(root, 'src/services/bottom-hunter/bottom-hunter-ultimate.test.ts'),
  // Bottom Hunter CRYPTO ULTIMATE: 유동성·TYPE A/B 독립 엔진·품질 게이트·모의매매·성과·텔레그램·사이클·API
  path.join(root, 'src/services/bottom-hunter/crypto/crypto-ultimate.test.ts'),
  // Bottom Hunter CRYPTO 모의매매 레인(A/B/C): 미래참조·중복진입·재시작 복구·표본 기준
  path.join(root, 'src/services/bottom-hunter/crypto/crypto-paper-lanes.test.ts'),
];
const allowedModes = ['all', 'unit', 'phase2', 'risk', 'phase4', 'phase5', 'phase6', 'phase7', 'phase8', 'phase9', 'phase12', 'search', 'smoke', 'telegram', 'ungroupedSafe', 'candlesContract'];
if (!allowedModes.includes(mode)) throw new Error(`Unknown test mode: ${mode}`);

const entries = mode === 'all' ? [...groups.unit, ...groups.smoke] : groups[mode];
const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'application-tests-'));
const outputFiles = [];

try {
  for (const [index, entryPoint] of entries.entries()) {
    const outputFile = path.join(temporaryDirectory, `application-${index}.test.cjs`);
    const buildStartedAt = performance.now();
    console.log(`TEST_BUILD_START ${index + 1}/${entries.length} ${path.relative(repositoryRoot, entryPoint)}`);
    await build({
      entryPoints: [entryPoint], outfile: outputFile, bundle: true, platform: 'node',
      format: 'cjs', target: 'node20', sourcemap: 'inline', logLevel: 'warning',
      define: { 'import.meta.env': '{}' },
    });
    console.log(`TEST_BUILD_PASS ${index + 1}/${entries.length} ${Math.round(performance.now() - buildStartedAt)}ms`);
    outputFiles.push(outputFile);
  }

  // Phase 9 includes real deadline/concurrency contracts. Run its bundled test files
  // serially so host-level event-loop contention cannot consume a scanner deadline
  // before the test body starts. Test coverage and every assertion remain unchanged.
  const testArguments = mode === 'phase9'
    ? ['--test', '--test-concurrency=1', ...outputFiles]
    : ['--test', ...outputFiles];
  const result = spawnSync(process.execPath, testArguments, {
    cwd: repositoryRoot, stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}

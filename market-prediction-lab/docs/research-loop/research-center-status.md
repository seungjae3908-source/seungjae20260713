# AI 연구센터 통합 현황 — 2026-11-30T11:56:32.920Z

> 자동 생성: `node scripts/research-center-status.js` (값이 없으면 `-`/MISSING, 임의 보정 없음)

## 1) 4개 시장 상태

| 시장 | 최종 판정 | ML | 거래 verdict | 순 EV(bps) | 거래수 | fold(+) | 방향 | Paper | cron |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| crypto-futures-1h | ROLLBACK | fail | fail | -7.39 | 2917 | 0/5 | available | MISSING | 12 */3 * * * (PAUSED) |
| spot-upbit-4h | ROLLBACK | fail | fail | -2.37 | 237 | 3/4 | long_only | MISSING | 27 */6 * * * (PAUSED) |
| kr-stock-1d | ABORT | abort | fail | -24.42 | 808 | 2/5 | long_only | MISSING | 10 16 * * 1-5 (PAUSED) |
| us-stock-1d | ROLLBACK | fail | pass | 38.8 | 947 | 4/5 | long_only | PRESENT_UNVERIFIED | 50 7 * * 2-6 (PAUSED) |

## 2) 영역별 연동 상태

| # | 영역 | 상태 | 근거 |
| --- | --- | --- | --- |
| 1 | AI 전략 자동 발굴 | linked | docs/research-loop/history.jsonl |
| 2 | 새로운 전략 생성 및 실험 | linked | docs/research-loop/history.jsonl<br>docs/research-loop/paper-candidates.jsonl<br>src/features/auto-features.js |
| 3 | 머신러닝 학습 및 개선 | linked | docs/derivatives-suite-result.json<br>docs/upbit-spot-suite-result.json<br>docs/stock-market-suite-result.kr-stock-1d.json<br>docs/stock-market-suite-result.us-stock-1d.json |
| 4 | 실패 원인 분석 및 재학습 | linked | scripts/lib/auto-dev/failure-memory.js<br>docs/research-loop/history.jsonl |
| 5 | 자동 백테스트 | linked | /opt/stock-app/ops/shadow-crypto-1h/state<br>/opt/stock-app/ops/shadow-multi/state/us-stock-1d |
| 6 | 독립 OOS 검증 | linked | scripts/lib/auto-dev/trading-gate.js<br>tests/auto-dev-trading-gate.test.js<br>tests/temporal-*.test.js |
| 7 | Paper Trading 및 Forward 검증 | linked | docs/research-loop/paper-forward<br>scripts/build-paper-forward-evidence.js |
| 8 | 전략 승격 및 폐기 관리 | linked | scripts/lib/auto-dev/trading-gate.js<br>docs/research-loop/gate-policy.json<br>docs/research-loop/auto-features |
| 9 | 4개 시장별 연구 관리 | linked | /opt/stock-app/ops/shadow-crypto-1h/state<br>/opt/stock-app/ops/shadow-multi/state/spot-upbit-4h<br>/opt/stock-app/ops/shadow-multi/state/kr-stock-1d<br>/opt/stock-app/ops/shadow-multi/state/us-stock-1d |
| 10 | 크론 자동 실행 및 결과 보고 | linked | crontab<br>scripts/research-center-status.js<br>scripts/notify-auto-dev-telegram.js |

## 3) 상태 정의별 사유

- **crypto-futures-1h** → ROLLBACK: net_ev_not_provable:observed_hit_rate_not_above_breakeven, net_ev_not_positive:-7.39bps, direction_LONG_net_ev_not_positive:-6.88, direction_SHORT_net_ev_not_positive:-7.61, logLoss_and_ece_not_improved
- **spot-upbit-4h** → ROLLBACK: net_ev_not_provable:observed_hit_rate_not_above_breakeven, net_ev_not_positive:-2.37bps, logLoss_and_ece_not_improved
- **kr-stock-1d** → ABORT: net_ev_not_provable:observed_hit_rate_not_above_breakeven, net_ev_not_positive:-24.42bps, no_history_entry
- **us-stock-1d** → ROLLBACK: logLoss_and_ece_not_improved, macroF1_beyond_tolerance, accuracy_beyond_tolerance, overlay_attribution_inconclusive

## 4) 알려진 공백

- crypto 방향 기록: available
- Paper Forward 검증 완료 시장: 없음
- 강제 중인 위험 임계값: MDD=null, 연속손실=null, fold집중=null (null=미강제)

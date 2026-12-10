# Final Holdout 백테스트 감사 (trading-strategy-review 적용)

- 작성: 2026-12-06
- 스킬: `trading-strategy-review` (16 failure-mode checklist)
- 대상: `market-prediction-lab/scripts/run-final-holdout.js`, `src/final-holdout-evaluator.js`, `src/multi-market-backtest-engine.js` (비용 경로), `docs/final-holdout-2026-result.json`
- 결론: **REJECT (승격 근거 없음)** — 성과가 음수이고 표본이 2~4건이다. 아래 High 3건은 수정 전까지 "net PnL" 주장에 사용할 수 없다.

## Findings

| ID | 이슈 | 심각도 | 위치 | 영향 |
|---|---|---|---|---|
| F1 | 원샷 홀드아웃 **채점기가 protected-lock 밖** | High | `src/final-holdout-evaluator.js`, `scripts/run-final-holdout.js`, `src/historical-backtest-data.js` | 다른 채점기(`run-*-suite.js`, `run-shadow-cycle.js`)는 해시 보호되는데, 최종 홀드아웃 평가기는 조용히 바꿀 수 있다 → "동결 후 1회" 보장이 코드 수준에서 깨질 수 있음 |
| F2 | 비용 모델 **fail-open 0** | High | `src/multi-market-backtest-engine.js:137` (`model?.slippageRate ?? 0` 등) | 비용 모델 키 오타/누락 시 **0비용 백테스트**로 조용히 진행. `ZERO_COST_MODEL`도 export 되어 의도적 0 주입 가능 |
| F3 | **비용 정본 이원화** | High | `src/historical-backtest-data.js:15` vs `docs/research-loop/costs.json` | 홀드아웃 엔진은 하드코딩 비용(수수료 6+6bps, 슬리피지 2+2bps, 스프레드 2+2bps ≈ **20bps**), 승인 테이블은 **12bps**. 게이트 parity는 12를 기준으로 비교 → 엔진 간 수치를 같은 표로 설명할 수 없음 |
| F4 | 비용 구성 합계 불일치 | Medium | `costs.json` crypto-futures-1h | 구성 합 13bps vs 선언 12bps (history.jsonl `component_sum_mismatch:sum=13,declared=12`). 비용을 1bps 과소 계상 |
| F5 | 표본 부족 | Medium | `docs/final-holdout-2026-result.json` | trades 2~4건 → `sample: low`, `promotionEvidence: false`. Sharpe/PnL은 통계적으로 무의미 |
| F6 | 손실 없는 구간의 `profitFactor=∞` 처리 | Low | `classifyFinalHoldout` | 무손실 소표본에서 PF=∞가 positive 조건을 만족할 수 있음(return/expectancy 조건이 일부 방어) |
| F7 | 비용 미반영 EV를 게이트에 사용 | Medium | `trading-gate.js` + `costs.json intent` | `intent`가 OBSERVATION ONLY라 EV는 관측용. 승격 근거로 쓰면 안 됨 (`cost-model-approval`) |

## 확인된 양호 사항 (Info)

- 홀드아웃 구간 밖 거래 차단: `FINAL_HOLDOUT_TRADE_LEAKAGE` 가드 존재 (F-evaluator:178)
- 원샷 종료 상한: `buildFinalHoldoutPeriod`가 `FINAL_HOLDOUT_END` 초과 거부
- 후보 동결: `FROZEN_CANDIDATE_MANIFEST_SHA256` + `UNFROZEN_FINAL_HOLDOUT_CANDIDATE`
- 재튜닝/그리드/옵티마이저 미사용 플래그: `candidateGridUsed:false`, `optimizerUsed:false`, `finalHoldoutUsedForSelection:false`
- 데이터 연속성: `assertDailyContinuity` (일봉 24h 간격 강제), 다중 소스 병합 시 timestamp 충돌 throw
- 권한: `orderSubmitted:false`, `privateAccountRequestAllowed:false`

## Metrics sanity check

| 항목 | 값 | 판정 |
|---|---|---|
| return | -2.11% ~ -3.08% | 음수 |
| successRate | 0% ~ 25% | 낮음 |
| profitFactor | 0 ~ 0.06 | < 1 |
| maxDD | 2.1% ~ 3.1% | 소표본 |
| trades | 2 ~ 4 | **INSUFFICIENT** (<10) |
| promotionEvidence | false (전 후보) | 승격 불가 |

## 조치 우선순위

1. **F2**: `normalizeCostRates`를 `?? 0` 대신 **명시 모델 필수**로 바꾸고, 누락 시 `ResearchContractError` (fail-closed)
2. **F1**: `src/final-holdout-evaluator.js`, `scripts/run-final-holdout.js`, `src/historical-backtest-data.js`를 `PROTECTED_PATHS`에 추가하고 manifest 재생성
3. **F3/F4**: 홀드아웃 비용을 `costs.json` 정본에서 읽도록 통일하거나, 두 비용 체계를 문서로 명시하고 게이트 비교 기준을 분리
4. **F7**: `costs.json` intent는 사람 승인으로만 전환 (제안서: `docs/cost-table-intent-promotion-proposal.md`)

## 조치 결과 (2026-12-06 실행)

| Finding | 조치 | 증거 |
| --- | --- | --- |
| F2 | `normalizeCostRates`에서 `?? 0` 제거. `costModel` 미제공 → `COST_MODEL_REQUIRED`, 7개 비용 필드 중 하나라도 누락/null → `COST_RATE_REQUIRED`. 0비용은 `ZERO_COST_MODEL`을 **명시적으로 넘길 때만** 허용 | `src/multi-market-backtest-engine.js:133-190`, 회귀 테스트 `tests/multi-market-backtest-engine.test.js` ("costs are fail-closed ...") |
| F1 | `src/final-holdout-evaluator.js`, `scripts/run-final-holdout.js`, `src/historical-backtest-data.js`를 `PROTECTED_PATHS`(40 → 43)에 추가하고 manifest 재생성 | `scripts/lib/auto-dev/protected-lock.js`, `docs/research-loop/protected-manifest.json`(43/43, `verifyProtectedIntegrity.ok=true`), `tests/final-holdout-protection.test.js` |
| F3/F4/F7 | 미해결. `costs.json`은 여전히 `OBSERVATION ONLY` + `component_sum_mismatch:sum=13,declared=12` | 사람 승인 필요 — `docs/cost-table-intent-promotion-proposal.md` |

검증(실제 exit code):

- `market-prediction-lab` `npm run check` → **0** (668 files syntax OK)
- `market-prediction-lab` `npm test` → **0** (2434 pass / 0 fail)
- `research-production` `node --test test/free-ai-quota-gate-v1.test.mjs` → **0** (9 pass)

남은 보호 공백: `src/multi-market-backtest-engine.js`(PnL 계산 본체)는 아직 `PROTECTED_PATHS`에 없다. 자동개발 루프가 이 파일을 고칠 수 있으므로, 다음 운영자 결정 때 추가 여부를 정해야 한다.

> 이 문서는 방법론 감사이며 투자 조언이 아니다. 과거 백테스트 성과는 미래 수익을 보장하지 않는다.

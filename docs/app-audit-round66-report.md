# 라운드 66 보고 — 화면 계층 authorizedFetch 전수 점검(74곳) 및 실결함 3건 수정

## A. 전체 목록과 판정 (74곳 / 34파일)
> 라운드 65 의 "18곳" 추정은 부정확했다. 실제 화면 계층(`src/pages`, `src/components`) 호출 지점은 **74곳**이다. 74곳 전부를 아래 방법으로 판정했다.
> 판정 방법(8기준 매핑): ① `.ok` 검사 ② `throw`/실패 분기 ③ `response.json().catch` 여부 ④ `set*(…)`/`unavailable` 상태로 UI 표시 ⑤ 실패 분기 `return`(성공 문구·이동 차단) ⑥ `busy/creating/deletingId/sequence/Ref` 가드 ⑦ `disabled`·`aria-busy` ⑧ 재조회/재시도 경로.
> 자동 스캔 후 **확인이 필요한 3곳(자동매매 로더)** 은 코드를 직접 읽어 판정했다(모두 `try/catch` + `setRuntimeReadError` + in-flight ref 로 적합).

| 파일 | 라인 | 건수 | 판정 |
|---|---|---|---|
| `C:admin-four-market-paper-panel.tsx` | 53, 77 | 2 | P |
| `C:ai-chart-market-intelligence-evidence-panel.tsx` | 145 | 1 | P(로더 throw→react-query isError) |
| `C:ai-chart-position-panel-impl.tsx` | 868, 1063, 1111, 1150, 1177, 1245, 1325, 1409, 1494, 1587, 1681, 1775, 1825 | 13 | P |
| `C:auto-trading-run-control.tsx` | 83, 149, 189 | 3 | P |
| `C:auto-trading-safety-gate-panel.tsx` | 29 | 1 | P |
| `C:backtest-paper-candidate-preview.tsx` | 27 | 1 | P |
| `C:brokerage-account-connections.tsx` | 143, 150 | 2 | P |
| `C:chart-broadcast.tsx` | 360, 396 | 2 | P(로더 throw→react-query isError) |
| `C:crypto-trading-workspace.tsx` | 756, 766 | 2 | P |
| `C:formula-ai-auto-rehearsal-panel.tsx` | 183, 196, 208, 230 | 4 | P |
| `C:futures-public-context-panel.tsx` | 76, 103 | 2 | P(로더 throw→react-query isError) |
| `C:instrument-orderbook-dock.tsx` | 355 | 1 | P |
| `C:price-alert-card.tsx` | 50, 83 | 2 | P |
| `C:research-pit-minute-coverage.tsx` | 31 | 1 | P |
| `C:research-video-source-panel.tsx` | 316 | 1 | P |
| `C:research-workspace-one-shot-review.tsx` | 18 | 1 | P |
| `C:research-workspace-orchestrator.tsx` | 8 | 1 | P |
| `C:research-workspace-panel.tsx` | 27 | 1 | P |
| `C:research-workspace-providers.tsx` | 14 | 1 | P |
| `C:research-workspace-worker.tsx` | 9 | 1 | P |
| `C:scanner-approval-composer.tsx` | 162 | 1 | P |
| `C:trade-approval-queue.tsx` | 199, 299, 396, 431 | 4 | P |
| `C:trade-automation-settings.tsx` | 296, 386, 419, 459, 504 | 5 | P |
| `C:trade-execution-connections.tsx` | 114, 150, 210, 248, 292 | 5 | P |
| `C:trading-holdings-panel.tsx` | 40 | 1 | P |
| `C:unified-analysis-chart.tsx` | 322 | 1 | P(로더 throw→react-query isError) |
| `C:user-broker-telegram-panel.tsx` | 356 | 1 | P |
| `P:ai-chat.tsx` | 123 | 1 | P |
| `P:alerts.tsx` | 196 | 1 | P(모듈 위임, 라운드65) |
| `P:auto-trading.tsx` | 68, 95, 108, 331 | 4 | P, 확인필요 |
| `P:portfolio-v2.tsx` | 155 | 1 | P |
| `P:portfolio.tsx` | 651, 966 | 2 | P |
| `P:stock-info.tsx` | 246, 970 | 2 | P, P(로더 throw→react-query isError) |
| `P:watchlist.tsx` | 189, 428 | 2 | P |

최종 판정: **P 71 / 수정 3** (수정 대상: `price-alert-card`, `trade-automation-settings`, `backtest-paper-candidate-preview`)

## B. 실제 결함 3건
| # | 위치 | 유형(8기준) | 내용 |
|---|---|---|---|
| 1 | `components/price-alert-card.tsx` 삭제 버튼 | ⑥⑦ + ① | `deletingId` 가드·`disabled`·`aria-busy` 없음 → 더블클릭 시 DELETE 2회. 401/500 모두 "삭제 실패 — 잠시 후"로 뭉갬. 오류 문구가 `{open && …}` 안에 있어 접힌 상태에선 보이지 않음 |
| 2 | `components/trade-automation-settings.tsx` 비상정지 | ①②③⑥⑦ | **try/catch 없음** → 네트워크 예외 시 unhandled rejection, 사용자 안내 0(비상정지가 걸린 것으로 오인 가능). `await response.json()` 무방비(HTML 오류 페이지에서 예외). 버튼 `disabled` 없음 → 중복 POST |
| 3 | `components/backtest-paper-candidate-preview.tsx` source 검증 | ①③ | `response.ok` 미검사로 401/403(권한)과 500(서버)·계약 거부가 모두 "검증 거부/실패"로 뭉갬. `json()` 무방비 |

## C. 수정한 기존 파일
| 파일 | 변경 |
|---|---|
| `src/lib/error-reason.ts` | **기존 파일에** `describeHttpFailure(status, action)` 추가 — 401/403/404/409/429/5xx/null(네트워크) 구분 문구 |
| `src/components/price-alert-card.tsx` | `deletingId` 상태 추가 → 중복 DELETE 차단, 버튼 `disabled`·`aria-busy`·`aria-label` 변경, 저장/삭제 실패를 상태코드 문구로 교체, 오류 문구를 `{open}` 블록 밖으로 이동(`role="status"`, `data-testid="price-alert-message"`) |
| `src/components/trade-automation-settings.tsx` | `stopping` 상태 추가 → 중복 비상정지 차단, `try/catch/finally` 로 네트워크 예외까지 사용자 안내, `json().catch(()=>null)`, 버튼 `disabled`·`aria-busy` |
| `src/components/backtest-paper-candidate-preview.tsx` | `describeHttpFailure` 로 HTTP 실패를 권한/서버/계약거부로 분리, `json().catch(()=>null)` |

## D. 신규 파일
- `src/lib/http-failure-message.test.ts` (테스트 전용, 12케이스) — **제품 코드 신규 파일 없음**(로직은 기존 `error-reason.ts` 재사용).

## E. 테스트 결과
| 검증 | 결과 |
|---|---|
| 신규 단위/계약 테스트 | **12/12 통과** (권한·서버·네트워크 문구 구분, 삭제·비상정지 가드/disabled/aria-busy, 실패 분기 성공문구 금지, JSON 파싱 흡수) |
| FE 전체 `node --test src/lib/*.test.ts` | **444 실행 / 442 통과 / 2 실패**(기존 `BLOCKED_TEST_INFRA`) |
| `tsc --noEmit` stock-analyzer | **0 오류** |
| `tsc --noEmit` api-server | **0 오류** |
| E2E 공개 라우트 회귀 | **8/8 통과**(7 공개 라우트 + /install 상호작용) |

## F. 정상/실패/재시도/중복 클릭 검증
| 시나리오 | 검증 방식 | 결과 |
|---|---|---|
| 정상 응답 | 단위(가짜 fetch 200/204) + 계약(성공 문구 경로) | PASS |
| 401/403 권한 오류 | `describeHttpFailure` 단위 + 화면 분기 계약 | PASS(로직) |
| 500 서버 오류 | 단위(503/500 → "서버 오류(HTTP n)") | PASS(로직) |
| 네트워크 실패·JSON 파싱 실패 | 단위(null/throw/비JSON) | PASS(로직) |
| 중복 클릭 방지 | 계약(`if (deletingId) return;`/`if (stopping) return;`, `disabled`, `aria-busy`) | PASS(코드) |
| 실패 후 재시도 | 삭제 실패 시 즉시 return → 목록 유지·재조회 가능, 비상정지 실패 문구 표시 | PASS(코드) |
| 실패 시 성공 화면 이동 | 실패 분기 `return` 계약 검증 | PASS |
| **실제 화면 렌더(오류 배너/모바일)** | 인증 필요 화면이라 미실행 | **BLOCKED** |

## G. 기존 인프라 실패와 신규 실패 구분
- 기존 `BLOCKED_TEST_INFRA` 2건만 실패: `paper-flat-recovery-backend.test.ts`, `paper-trading-storage.test.ts` (api-server 교차 import, 라운드 65 이전부터 동일)
- **신규 실패 0건**

## H. 13개 기능 영향 범위
| 기능 | 영향 |
|---|---|
| 11 텔레그램/알림 | 지정가 알림 삭제·저장 오류 처리(직접 영향) |
| 2 자동매매 | **비상정지(킬스위치) 오류 처리·중복 차단** — 안전 직결 개선 |
| 4 자동 백테스터 → 3 모의매매 | 백테스트→Paper 참조 검증 오류 구분 |
| 그 외 10개 | 코드 변경 없음(점검 결과 P) |

## I. 보호 상태 / 안전 잠금 (전후 동일)
브랜치 `agent/research-ui-markets-20261202` · HEAD `1c9124231` · 매니페스트 39/40(차이 1 = 선행 run-research-loop.js) · cron 42줄 `d4fb7615…` · PM2 26/26 · /healthz 200 · BTC Grid 4022323 · 큐 `82/11/63/8` sha `c1f5efd3a17c…` · executionAuthority=NONE / liveTrading=false / paidFallback=false / AUTO_TRADING=false / REAL_ORDER_ENABLED=false / PRIVATE_TRADING_API_ALLOWED=false

## J. 다음 1순위
1. **AI 차트 실시간 스트리밍 재연결·오류 표시**(현재 미검증, 인증 없이 코드/단위 수준 점검 가능)
2. 인증 승인 시: 수정한 3개 화면의 401/500/네트워크 실패 UI를 실제 화면에서 재검증(`authenticated-gate.spec.ts` 확장)
3. api-server 테스트 러너 공백(승인 필요)

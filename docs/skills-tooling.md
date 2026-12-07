# 스킬 · MCP 도구 운영 정리

작성: 2026-12-07 · 대상: `~/.agents/skills`(전역 스킬), `tools/ai-skill-*.mjs`, goose MCP 확장

## 1. 스킬이 어디서 오나

| 위치 | 개수(2026-12-07) | 적용 범위 | 비고 |
|---|---|---|---|
| `~/.agents/skills/*/SKILL.md` | 25 | 모든 goose 세션(PC·텔레그램) | 전역 |
| `<repo>/.agents/skills/*/SKILL.md` | 11 (2026-12-07 추가 10개 포함) | 이 저장소에서 여는 세션 | 레포 전용 |
| goose 번들 | - | - | `goose-doc-guide`, `web-search` 등 내장 |

- 스킬은 **프롬프트 수준 지침**이다. 도구(MCP)와 다르다. 스킬이 떠도 실행 권한이 생기지 않는다.
- 새 스킬은 `~/.agents/skills/<name>/SKILL.md`(전역) 또는 `<repo>/.agents/skills/<name>/SKILL.md`(레포)에 둔다.
- 스킬 목록 확인: `node tools/ai-skill-cli.mjs list` (버킷 `~/.agents/skill-buckets.json` 에 등록된 것만 출력)
- 새 스킬을 추가하면 **버킷에도 등록**해야 `doctor`/`ask`/`route` 가 인식한다(레포 내부 경로를 인용하는 스킬은 `goose_only`).

## 2. MCP 확장 (goose `config.yaml`)

| 이름 | 상태 | 실행 경로 | 용도 |
|---|---|---|---|
| `developer` | on | 번들 | 파일 수정·셸 |
| `analyze` | on | 번들 | 코드 구조(tree-sitter) |
| `github-readonly` | on | docker(읽기 전용) | GitHub 읽기 |
| `chrome-devtools` | on | `/opt/mcp/chrome-devtools` | 헤드리스 브라우저 디버깅 |
| `memory` | on | `/opt/mcp/memory` | 세션 간 지식그래프 |
| `context7` | on | `/opt/mcp/context7` | 최신 라이브러리 문서 조회 |

### context7 주의(2026-12-07 실측)

- 증상: `npx -y @upstash/context7-mcp@4.9.6` 경로에서 goose 초기화 실패 → 비활성.
- 원인: MCP 서버 자체 문제가 아니라 **npx 콜드스타트**가 goose 초기화 시간을 넘김.
  로컬 설치본으로 stdio 핸드셰이크(`initialize` → `tools/list`)를 직접 확인하면 4.7.3·4.9.6 모두 정상.
- 조치: `cmd: /usr/bin/node`, `args: /opt/mcp/context7/node_modules/@upstash/context7-mcp/dist/index.js` 로 교체.
- 검증: `goose run --with-extension "context7:/usr/bin/node /opt/mcp/context7/..." -t "context7=있음/없음"` → `context7=있음`.
- **텔레그램 세션은 세션에 저장된 확장 목록을 쓴다.** `sessions.db` 의 `extension_data` 에도 추가해야 한다
  (백업: `<stateRoot>/ai-dev-loop/control/session-<id>-extensions-*.json`).

## 3. `tools/ai-skill-cli.mjs` — 스킬을 무료 AI에 단발 주입

```bash
node tools/ai-skill-cli.mjs doctor          # 경로·키 존재 여부(값 미출력)·모델 allowlist
node tools/ai-skill-cli.mjs list [--json]   # 스킬 발견 결과
node tools/ai-skill-cli.mjs show <skill>    # SKILL.md 본문
node tools/ai-skill-cli.mjs ask --skill four-market-research \
     --provider groq|gemini --question "..." [--live]
```

안전 경계:
- **기본 dry-run.** `--live` 없이는 네트워크 호출 없음.
- 무료 승인 모델 allowlist 밖이면 fail-closed(유료 폴백 없음).
- 무료 쿼터 게이트(`research-production/src/free-ai-quota-gate-v1.mjs`) 사용: 인터벌당 1회, 429 백오프.
- API 키는 출력·기록하지 않는다.

## 3-1. `route` — 스킬 트리거(라우팅) 평가

스킬이 **엉뚱한 요청에 불리지 않는지**를 설명(description) 기준으로 측정한다.
질문 묶음을 한 번의 무료 모델 호출로 보내고, 응답 JSON을 채점한다(쿼터 1회).

```bash
node tools/ai-skill-cli.mjs route \
  --skills chart-analysis,signal-search,cost-model-approval,repo-preflight \
  --evals data/skill-cli/eval/skill-routing-4.v1.json \
  --provider gemini|groq --live
```

- 평가셋: `{id, query, expect}` 배열. `expect` 는 스킬명 또는 `none`(목록에 없는 스킬/일반 답변이 맞는 요청).
- 채점: 정확도, 부정 케이스 오탐(FP), 스킬별 hit/missed/falsePositive, 오답 목록.
- 증거: `data/skill-cli/routing/<시각>-<provider>.json`(예측+채점) + `routing.jsonl`(요약).
- 결과(2026-12-07, 4개 스킬 × 16문항 = 긍정 8 / 근접 오답 8):

| provider | model | 정확도 | 부정 오탐 | 비고 |
|---|---|---|---|---|
| gemini | gemini-3.5-flash-lite | 16/16 (1.000) | 0/8 | 4개 스킬 모두 hit 2/2 |
| groq | openai/gpt-oss-20b | - | - | 추론 토큰 소진으로 빈 응답(1차) → max_tokens 2000 상향 후 재시도 필요 |

- 한계: 설명 기반 라우팅 1회 측정이다. 실제 goose는 문맥·도구까지 보므로 완전한 대체는 아니다.

## 4. `tools/ai-skill-agent.mjs` — 읽기 전용 도구 루프

```bash
node tools/ai-skill-agent.mjs doctor
node tools/ai-skill-agent.mjs run --skill signal-search --provider groq \
     --task "tests/... 를 읽고 실행해 요약" [--live] [--max-steps 4]
```

허용 도구(그 외 없음): 파일 읽기, 디렉터리 목록, `rg` 검색, `node --test <repo 내 테스트>`, `node --check <repo 내 js/mjs>`.
- 쓰기·삭제 없음. 경로는 repo 밖으로 못 나가고 `.env`/`.git`/`node_modules` 접근 금지.
- 명령은 셸 문자열이 아니라 인자 배열로만 실행한다(주입 불가).

## 5. 상태·증거 파일

| 경로 | 내용 |
|---|---|
| `data/skill-cli/ledger.jsonl` | 요청/응답 해시·상태·응답 본문(append-only) |
| `data/skill-cli/agent-ledger.jsonl` | 에이전트 스텝 도구 호출·결과 요약 |
| `data/skill-cli/*/latest/free-ai-quota-gate-v1.json` | 무료 쿼터 게이트 현재 상태 |

- 원문 질문/스킬 본문은 **sha256** 으로 남긴다(비밀·대화 원문을 그대로 쌓지 않기 위해).
- `SKILL_CLI_STATE` 로 상태 경로를 바꿀 수 있다(테스트/격리 실행).

## 6. 점검 절차(문제 생겼을 때)

1. `node tools/ai-skill-cli.mjs doctor` — 키·모델·스킬 발견 상태.
2. `node tools/ai-skill-cli.mjs list` — 25개 전역 + 레포 스킬이 보이는지.
3. 특정 MCP가 안 붙으면: 로컬 설치본으로 stdio 핸드셰이크를 직접 확인
   (`initialize` → `tools/list`) 후, `config.yaml` 경로가 로컬인지 확인.
4. 텔레그램 세션만 안 붙으면: `sessions.db` 의 `extension_data` 를 확인(세션 저장 확장이 우선).

## 7. 남은 일

- 대표 스킬 3~5개 트리거 평가(`skill-creator`): 엉뚱한 요청에 불리는지/안 불리는지.
- 스킬별 "근거 파일" 링크 점검: 스킬이 인용하는 스크립트·문서가 실제로 존재하는지.

## 8. 2026-12-07 추가한 레포 스킬 (권장순)

사용자 요청: "내 투자앱에 쓸 스킬 중 추가하면 좋은 것들을 권장순으로 적용."
모두 `<repo>/.agents/skills/` 에 있고, 버킷은 `goose_only`(레포 내부 경로·규칙 인용) 로 등록했다.

| 순위 | 스킬 | 역할 | 연결 코드 |
|---|---|---|---|
| P0-1 | `order-execution-safety` | 주문 전 검증·중복 방지·부분체결·id 없으면 실패 | `trade-automation-risk.service.ts`, `trade-execution.service.ts` |
| P0-2 | `risk-position-sizing` | 리스크%·손절폭 기반 수량, 시장 배분, 원장 드리프트 | `buildMarketCapitalAllocation`, `finalAllowedEntryKrw` |
| P0-3 | `tax-and-fees-kr` | 수수료·거래세·스프레드·슬리피지·펀딩·FX 분리, 세전/세후 | `costs.json`, `backtest-engine.service.ts` |
| P1-4 | `api-contract-guard` | 추가만 허용, null≠0, 에러 형태, 시간대 표기 | `app.ts`, `evidence-ui-contract/` |
| P1-5 | `market-data-pipeline` | 수집→정규화→캐시→갭/중복→신선도, 실패 vs 0건 | `api-server/src/providers/`, `candles:v2:` |
| P1-6 | `incident-runbook` | 증상 분류→상태 확인→안전 정지→격리→복구→기록 | `controller.mjs`, systemd, `commands.jsonl` |
| P1-7 | `alerting-rules` | 접수/완료/실패 3종, 중복 억제 키, 무음, 긴 턴은 새 메시지 | `own-gateway.mjs`, `telegram-notification.service.ts` |
| P2-8 | `securities-app-ux` | 숫자·등락색·주문 확인·부분체결 문구·지연 표시 | `research-dashboard/public/app.js` |
| P2-9 | `market-event-calendar` | 거래일·휴장·반장·이벤트·피크 버퍼 | `market-trading-calendar.ts`, `peak-window.mjs` |
| P2-10 | `kr-market-compliance` | 수익 보장·투자권유 문구 금지, 과거성과 고지, 마스킹 | 텔레그램 신호/브리프 문구 |

### 트리거 평가 (10개 × 40문항: 긍정/근접오답 혼합)

```bash
node tools/ai-skill-cli.mjs route \
  --skills order-execution-safety,risk-position-sizing,tax-and-fees-kr,api-contract-guard,market-data-pipeline,incident-runbook,alerting-rules,securities-app-ux,market-event-calendar,kr-market-compliance \
  --evals data/skill-cli/eval/skill-routing-10.v1.json --provider gemini --live
```

| provider | 결과 | 비고 |
|---|---|---|
| gemini(flash-lite) | 36/40 (0.90), 부정 오탐 1/2 | 증거: `data/skill-cli/routing/2026-12-07T00-42-23-755Z-gemini.json` |
| groq(gpt-oss-20b) | 측정 불가 | `content:""` + reasoning 만 반환(추론 토큰이 예산 소진, 2000 tokens 로도 동일) |

오답 4건 분석:
- `작업 멈춰` → incident-runbook (정답: none). 설명에 "trading stops" 가 있어 제어 명령과 겹쳤다 → 설명에서 제외하고 "제어 명령은 장애가 아니다"를 명시.
- `주문 실패했을 때 사용자한테 뭐라고 보여줘?` → securities-app-ux (라벨을 잘못 붙였음 → 정답을 securities-app-ux 로 정정).
- `장 마감 후에도 시세가 갱신되는 것처럼 보여`, `캔들 갭이 휴장 때문인지 누락인지` → market-event-calendar 로 감.
  원인: 캘린더/파이프라인 경계가 흐림 → 파이프라인 설명에 "stale 표시, 휴장 vs 누락 판정", 캘린더 설명에 "캔들 누락·지연 탐지는 아님"을 명시.

위 3개 설명을 수정했고, **재측정은 무료 쿼터(제공자당 1회/60분) 이후**에 1회 더 돌린다.

## 9. P0-1 적용 기록 — 주문 실행 안전 게이트 (2026-12-07)

스킬 `order-execution-safety` 를 문서로만 두지 않고 api-server 주문 경로에 **코드로 강제**했다.
기존 `TradePreSubmissionRiskService`(시세 신선도·신호·유동성·리스크 봉투)와 역할을 나눠,
이 게이트는 **거래소 호출 직전의 동일성·중복·최종 허용금액·호가단위**만 다시 계산한다.

| 항목 | 내용 |
|---|---|
| 신규 모듈 | `api-server/src/services/trade-order-execution-safety.service.ts` |
| 판정 함수 | `evaluateOrderExecutionSafety()` — 순수 함수, I/O 없음 |
| 삽입 지점 | `TradeExecutionService.execute()` 의 claim 직전(연결·정책·킬스위치 검사 이후) |
| 차단 상태 | `REJECTED` / reason `ORDER_EXECUTION_SAFETY_BLOCKED` / `orderSubmissionAttempted: false` |

차단 코드(항목):

| 코드 | 의미 |
|---|---|
| `ORDER_PLAN_MISMATCH` / `ORDER_EXCHANGE_MISMATCH` / `ORDER_USER_MISMATCH` | 주문이 계획·계좌와 다른 대상 |
| `SUBMISSION_INTENT_REQUIRES_RECONCILIATION` | 이미 제출 의도가 있음 → 재전송 금지, 복구 경로로 |
| `CLIENT_ORDER_ID_MISSING` | 중복 방지·복구의 기준 id 없음 |
| `ORDER_NOTIONAL_UNKNOWN` / `ORDER_EXCEEDS_POLICY_MAX_ORDER` / `ENTRY_EXCEEDS_ALLOWED_KRW` | 최종 허용금액 초과(`finalAllowedEntryKrw` 의 가장 엄격한 한계) |
| `MARKET_NOT_ENABLED` | 자동 모드에서 시장 스위치 꺼짐(수동·모의는 계획 단계 판정 유지) |
| `UPBIT_PRICE_TICK` | 업비트 KRW 호가단위 미정렬 |
| `DUPLICATE_OPEN_ORDER_REPLAY` / `DUPLICATE_CLIENT_ORDER_ID` | 중복 윈도우(60초) 내 동일 미체결 진입, clientOrderId 재사용 |

- 위험축소 청산(`reduceOnly` + 반대방향)은 자본·중복 검사에서 제외하고 경고만 남긴다(청산을 막지 않는다).
- "주문 id 가 없으면 실패" 규칙은 응답 경계(`BITGET_ORDER_ID_MISSING`, `KIWOOM_EXCHANGE_ORDER_ID_UNKNOWN`, `TOSS_EXCHANGE_ORDER_ID_UNKNOWN`)에 그대로 두고, 이 게이트는 제출 전 절반을 담당한다.

검증(실행한 명령과 결과):

```bash
cd api-server
npx tsc -p tsconfig.json --noEmit                      # exit 0
node ./run-subset (esbuild 번들 후 node --test)         # 338 tests, 338 pass, exit 0
```

포함된 회귀 묶음: `trade-order-execution-safety`(신규 8건) · `trade-execution-pre-submission` · bitget/kiwoom/toss 검증 ·
split-order 실행 · 주문 정정 · reduce-only · 승인/모의 가드 · repository 호환 · 주문 복구/취소 · kill-switch ·
risk-envelope · orphan-order · 자동매매 백그라운드 워커 · `trade-automation.smoke`.

다음 단계(2·3번): `risk-position-sizing`(수량=리스크금액÷손절폭)과 `tax-and-fees-kr`(승인된 `costs.json` sha256)을
같은 방식으로 실행 경로·리포트 경로에 각각 고정한다.

## 10. P0-2 적용 기록 — 리스크 기반 수량 산정 (2026-12-07)

`risk-position-sizing` 스킬의 계산식을 코드로 고정했다. 기존 `evaluateTradingOptimization` 이
`maximumOrderKrw` 만 계산하고 버리던 부분을, **수량·허용금액·시장 배분·원장 차이까지 하나의 판정**으로 묶었다.

| 항목 | 내용 |
|---|---|
| 신규 모듈 | `api-server/src/services/trade-position-sizing-safety.service.ts` |
| 판정 함수 | `evaluatePositionSizing()` — 순수 함수, I/O 없음 |
| 연결 지점 | `TradeExecutionService.orderExecutionSafety()` — 주문 실행 직전 게이트(1번 모듈과 같은 판정으로 합쳐짐) |
| 계산식 | `riskBudget = 자본 × riskPct/100`, `수량 = riskBudget ÷ |진입가 − 손절가|` |

강제 규칙:

| 규칙 | 차단 코드 |
|---|---|
| 손절가 없음/0 거리 → 진입 금지 | `STOP_DISTANCE_UNAVAILABLE` / `STOP_DISTANCE_ZERO` |
| 진입가를 알 수 없음 | `ENTRY_PRICE_UNAVAILABLE` |
| 요청 금액이 1회 리스크 한도 초과 | `RISK_BUDGET_EXCEEDED` |
| 요청 금액이 최종 허용금액(역할·정책·배분·원장·거래소) 초과 | `ENTRY_EXCEEDS_ALLOWED_KRW` |
| 산출 수량이 최소 단위 미만 | `POSITION_SIZE_BELOW_MINIMUM` |
| 시장별 배분 합계 > 총자본 | `MARKET_CAPITAL_OVER_ALLOCATED` |
| 거래소 잔고 − 원장 < −1,000원 | `MARKET_LEDGER_EXCHANGE_DRIFT_UNRESOLVED` |
| N연패(=max(3, policy.maxConsecutiveLosses)) 도달 | 리스크 % 절반 + 경고 `CONSECUTIVE_LOSS_RISK_HALVED` |

적용 범위(의도적):
- **자동 실계좌 진입**: 리스크 예산을 하드 한도로 강제.
- **수동 실계좌 진입**: 손절·배분·원장·허용금액은 검사하되, 주문 크기는 승인 금액을 따를 수 있다(`enforceRiskBudget: false`). 거래소 최소주문·호가 오류를 이 게이트가 가로채지 않게 하기 위함.
- **모의(Paper)**: 이 자본 게이트로 막지 않는다. 모의 증거 규칙(비용·체결·부분체결)은 별도 계약이 담당.
- **위험축소 청산**: 전부 제외(경고만).
- 수량은 정수 로트 시장(키움·토스 KR)은 내림, 크립토는 8자리 내림. **알 수 없는 값은 0으로 만들지 않는다**(실현손익·비용·거래소 잔고 `null`).

검증:

```bash
cd api-server
npx tsc -p tsconfig.json --noEmit                    # exit 0
# 신규 10건 + 주문/체결/자동매매 회귀 22개 파일
# 396 tests, 396 pass, exit 0
```

남은 연결(다음 증분): 주문 경로에서 `exchangeAvailableKrw` 를 실제 계좌 스냅샷으로 공급하면 드리프트 검사가
`UNVERIFIED` → `WITHIN_TOLERANCE/DRIFT_UNRESOLVED` 로 확정된다. 현재는 미확인을 0으로 간주하지 않고 통과시킨다.

## 11. P0-3 적용 기록 — 비용표 승인·세전/세후 PnL (2026-12-07)

`tax-and-fees-kr` + `cost-model-approval` 두 스킬을 api-server 리포트 경로에 연결했다.
리서치 랩(`trading-gate.js`)에는 이미 승인 검증이 있었지만, **api-server 백테스트 응답에는 비용 출처 증거가 없었다.**
클라이언트가 `entryFeeRate: 0` 을 보내면 "순손익"이 실제로는 총손익이었다.

| 항목 | 내용 |
|---|---|
| 신규 모듈 | `api-server/src/services/cost-model-approval.service.ts` |
| 핵심 함수 | `evaluateCostModelApproval()` · `splitCostComponents()` · `buildAfterTaxPnlReport()` |
| 연결 지점 | `POST /backtests/run` 응답에 `costProvenance`, `afterTaxPnl` 추가(기존 필드 변경 없음) |
| 정본 | `market-prediction-lab/docs/research-loop/costs.json` + `cost-table-approvals.jsonl` |

판정 체인(순서 고정):

| 상태 | 조건 | 순손익 보고 |
|---|---|---|
| `APPROVED` | 해시 ∈ 승인 로그 **그리고** intent=gate **그리고** 엔진 bps = 표 bps(±0.5) | FULL |
| `OBSERVATION_ONLY` | 승인됨, 그러나 intent=observation-only(현재 정본) | 보고하되 승격 근거로 사용 불가 |
| `UNAPPROVED` | 해시가 로그에 없음 | `null` (보고 차단) |
| `MISMATCH` | 엔진 `costBps` ≠ 표 `roundTripBps` | `null` (보고 차단) |
| `MISSING` | 표/시장/값/파일 없음 | `null` (0으로 대체 금지) |

비용 항목 분리(`splitCostComponents`):

| 항목 | 계산 |
|---|---|
| commission | `feeBpsPerSide` 또는 `commissionBpsPerSide` × 2 |
| tax | `sellTaxBpsSell` × 1 (매도만) |
| spread / slippage | per-side × 2 |
| funding / FX / withdrawal | 표에 있을 때만 1회, 없으면 `null` |
| unallocated | 선언 `roundTripBps` − 구성 합계(차이는 `COST_COMPONENT_SUM_DRIFT` 로 노출) |

세전/세후: 엔진의 `exitFee` 에 포함된 매도세를 다시 분리해 `commission` 과 `tax` 를 나누고,
`preTaxNetPnl` → `postTaxNetPnl` 을 함께 보고한다. 스프레드·FX·출금은 엔진이 측정하지 않으므로 `null`(0 아님).

검증:

```bash
cd api-server
npx tsc -p tsconfig.json --noEmit                 # exit 0
# 신규 11건 + 백테스트 라우트/엔진/패리티/1·2번 회귀
# 202 tests, 202 pass, exit 0
```

현재 정본에서 실제로 드러난 사실(숨기지 않고 보고):
- `costs.json` 해시 `5705ce51…1444` 는 승인 로그에 있다 → `approved: true`
- 그러나 intent 가 **OBSERVATION ONLY** → `promotionAllowed: false`, `netPnlReporting: OBSERVATION_ONLY`
- `kr-stock-1d` 선언 33bp vs 구성 항목 37bp → `COST_COMPONENT_SUM_DRIFT` (수치 조정은 사람 승인 사항, 코드는 값을 바꾸지 않음)

## 12. P1-4 적용 기록 — API 응답 계약 가드 (2026-12-07)

`api-contract-guard` 스킬을 테스트로 강제했다. 1~3번에서 응답에 필드를 **추가**했기 때문에,
이후 리팩터가 필드를 지우거나 `null`↔`0` 을 뒤집으면 대시보드가 조용히 비는 사고가 난다.

| 항목 | 내용 |
|---|---|
| 신규 모듈 | `api-server/src/services/api-response-contract.service.ts` (순수 함수) |
| 기준선 | `api-server/src/contracts/api-response-baselines.json` (보호 대상 필드만) |
| 테스트 | `api-server/src/contracts/api-response-contract.test.ts` |

강제 규칙과 위반 코드:

| 규칙 | 위반 코드 |
|---|---|
| 추가만 허용(기존 필드 삭제 금지) | `FIELD_REMOVED` |
| 타입 고정(string/number/boolean/array/object) | `TYPE_CHANGED` |
| `null`(미확인) → `0`/`""`/`false` 금지 | `NULL_TO_ZERO` |
| `0`(실제 0건) → `null` 금지 | `ZERO_TO_NULL` |
| 에러는 `{ ok:false, code: UPPER_SNAKE, message }` | `ERROR_SHAPE_INVALID` |
| 시각은 타임존 있는 ISO 8601 | `TIMESTAMP_NOT_ISO` |
| 빈 배열(0건)은 실패와 구분해 경고 | `EMPTY`(warning) |

테스트는 목이 아니라 **실제 `/backtests/run` 라우터**를 띄워 응답을 기준선과 비교한다.
`costProvenance` 를 지운 사본을 같은 비교기에 넣어 `FIELD_REMOVED` 가 실제로 잡히는 것까지 확인했다.

검증:

```bash
cd api-server
npx tsc -p tsconfig.json --noEmit    # exit 0
# 신규 6건 + 1~3번·백테스트 라우트/엔진/패리티 회귀
# 168 tests, 168 pass, exit 0
```

## 12.1 원장 드리프트 연결을 보류한 이유 (정직 기록)

`exchangeAvailableKrw` 를 주문 경로에 공급하는 것은 **아직 하지 않았다**. 이유:
`projectMarketLedger` 의 가용액은 `배분 + 실현손익 − 비용 − 예약 − 보유증거금` 인데,
현재 주문 경로에는 **실현손익·비용 원장과 보유 포지션 증거금의 서버 정본이 없다.**
이 상태에서 거래소 잔고만 넣으면 미실현 손실·보유 증거금이 "설명되지 않은 부족"으로 계산되어
정상 진입을 오차단한다. 따라서 지금은 `UNVERIFIED`(차단 안 함)를 유지하고,
실현손익/증거금 원장을 만든 뒤 `WITHIN_TOLERANCE / DRIFT_UNRESOLVED` 로 확정하는 것이 순서다.

## 13 P1-5 적용 기록 — 시장 데이터 파이프라인(실패 vs 0건 분리)

**문제(실제 구멍):** 캔들 경로가 "프로바이더 조회 실패"와 "프로바이더가 정상 응답했지만 0건"을
같은 코드로 처리하고 있었다. 업비트 스팟은 재시도 후에도 0건이면
`UPBIT_CANDLES_UNAVAILABLE` + "결과 0건이 아니라 조회 오류입니다" 로 응답했는데,
이는 관측한 사실(0건 응답)과 다른 주장이다. 반대로 선물 라우트는 빈 배열을 `ok:true, count:0` 으로
돌려주면서 그 0건이 "시장에 캔들이 없다"는 뜻인지 "응답이 비었다"는 뜻인지 구분하지 않았다.

**해결:** 순수 판정 모듈 하나로 상태를 계산하고, 기존 응답 필드는 그대로 둔 채 `dataState` 만 추가했다.

| 파일 | 역할 |
|---|---|
| `api-server/src/services/market-data-outcome.service.ts` | 상태 판정 순수 함수(`market-data-pipeline-v1`) |
| `api-server/src/services/market-data-outcome.test.ts` | 판정 7건 + 라우트 계약 1건(총 8건) |

판정 순서(먼저 맞는 것이 이김):

| 순서 | 상태 | 조건 | count |
|---|---|---|---|
| 1 | `PROVIDER_FAILED` | 호출 실패(`failure` 전달) | `null` (0건이라고 주장하지 않음) |
| 2 | `INVALID` | 페이로드가 배열이 아님 / 전 행의 시각 불량 | `null` |
| 3 | `EMPTY` | 정상 응답 + 유효 0건 | `0` |
| 4 | `STALE` | 마지막 봉이 미래(5분 초과) 또는 기대 간격 초과 | 실제 수 |
| 5 | `PARTIAL` | 요청 수보다 적게 수신 | 실제 수 + `missingCandles` |
| 6 | `OK` | 그 외 | 실제 수 |

- `fresh`: OK/PARTIAL 만 true. `renderable`: OK/PARTIAL/STALE 만 true(스테일은 그리되 지연 표시).
- 스테일 허용: 분/시간봉은 간격 ×3, 일봉 이상은 ×4(주말 감안). 휴장일 정본은 market-event-calendar 책임이며
  여기서는 "표시가 이상하다"는 보수적 신호만 남긴다.
- 잘라낸 행 수(`droppedRows`)와 부족분(`missingCandles`)을 함께 남겨, 0건/부분/형식오류를 사후 추적할 수 있게 했다.

적용 지점(모두 **추가만**):

| 라우트 | 정상 | 실패 |
|---|---|---|
| `GET /api/crypto/spot/candles` | `dataState` | 502 + `UPBIT_CANDLES_UNAVAILABLE`(호출 실패) 또는 `UPBIT_CANDLES_EMPTY`(재시도 후 0건) |
| `GET /api/crypto/futures/candles` | `dataState` | 502 + `BITGET_CANDLES_UNAVAILABLE` + `dataState.count: null` |
| `GET /api/crypto/futures/:symbol/candles` | `dataState`, `status` 유지 | 서비스 `error/disconnected` 는 `PROVIDER_FAILED`, `code/message` 유지 |
| `GET /api/stocks/:ticker/candles`, `/chart` | `dataState` | 500 + 기존 `error` + `dataState` |

**검증:**

```bash
cd api-server
npx tsc -p tsconfig.json --noEmit          # exit 0
node test.mjs phase12                      # 951 tests, 951 pass, exit 0
# 신규 캔들 계약 회귀
node test.mjs candlesContract              # 5 tests, 5 pass, exit 0
```

`node test.mjs smoke` 는 155건 중 153 pass / 2 fail 이었고, 실패 2건은
`paper-trading.smoke.test.ts` 의 Paper 정산/스냅샷 퍼블리셔 테스트다(다른 작업 스트림의
`market-prediction-lab` 미커밋 변경과 관련). 이번 변경이 건드린 라우트를 import 하지 않으므로
P1-5 회귀가 아니다.

## 14 P1-6 적용 기록 — 장애 대응 런북(확인 없는 재시작 금지)

**문제:** 런북이 문서로만 있어, 장애 때 "먼저 상태 확인 → 안전 정지 → 원인 격리 → 1회 재시작 → 기록"
순서를 지켰는지 검증할 방법이 없었다. 특히 자동화가 `systemctl restart` 를 반복하거나
진행 중 턴을 SIGKILL 로 끊는 사고를 코드가 막지 못했다.

**해결:** 판정(순수 함수)과 진단 CLI 를 분리하고, 파괴 단계는 실행 허가 함수를 통과해야만 하게 했다.
CLI 는 **실행하지 않는다**.

| 파일 | 역할 |
|---|---|
| `tools/app-audit/gateway-control/incident-runbook.mjs` | 분류·계획·실행허가·append-only 기록 |
| `tools/app-audit/gateway-control/incident-runbook-cli.mjs` | 읽기 전용 `diagnose` / `plan` / `record` |
| `tools/app-audit/gateway-control/incident-runbook.test.mjs` | 10건 |

고정 순서(항상 이 순서로 단계가 생성된다):

1. `read-controller-state`, `read-service-units` (읽기 전용, 예외 없음)
2. 증상별 조치 — 로그/주문 id/수신자 확인이 정지보다 먼저
3. 파괴 단계(`controller stop`, `systemctl restart`, `ask "멈춰"`) — `confirmed` 없으면 `blocked`
4. 격리 메모(프로바이더 vs 게이트웨이 vs 앱 vs 주문)
5. `record-incident` — append-only JSONL

분류 우선순위는 **되돌릴 수 없는 것부터**:

| 순위 | 증상 | 계층 | 재시작 |
|---|---|---|---|
| 1 | `RESTART_LOOP` (10분 내 2회 이상) | GATEWAY/APP | **항상 불가** — 로그가 먼저 |
| 2 | `ORDER_FAILURE` (id 없는 주문·중복 재전송·실패) | ORDERS | 불가 — 재전송 금지 |
| 3 | `TURN_NOT_STOPPING` | APP | 불가 — 협조적 중지 먼저 |
| 4 | `SERVICE_DOWN` | GATEWAY | 확인 후 1회 |
| 5 | `MARKET_DATA_MISSING` (`PROVIDER_FAILED`/`INVALID`/`EMPTY`/`STALE`) | PROVIDER/MARKET_DATA | 불가 |
| 6 | `TELEGRAM_SILENT` | GATEWAY | 단일 소비자 확인 후 1회(마지막 수단) |
| 7 | `UNKNOWN` | UNKNOWN | 불가 — 증거 수집만 |

정직성 규칙:

- 확인하지 못한 입력은 `0/false` 가 아니라 `null` 로 두고 `unknowns` 에 남긴다 → `UNKNOWN` 으로 분류된다.
- 로그에 `OWN_RECEIVED` 문자열이 있다고 "방금 수신"이라 주장하지 않는다. 줄에서 ISO 시각을 파싱한 경우에만 사용한다.
- `EMPTY`(정상 응답 0건)를 프로바이더 장애로 보고하지 않는다(P1-5 판정과 동일 규칙).
- 기록 시 `token|secret|password|api_key|chat_id|cookie` 키는 `[REDACTED]`.

강제 지점:

```js
assertSafeToExecute(step, { confirmed: true, allowedActions: [...] })
// destructive && !confirmed  → INCIDENT_CONFIRMATION_REQUIRED
// allowedActions 밖 동작      → INCIDENT_ACTION_NOT_ALLOWED
```

**검증:**

```bash
cd /root/seungjae20260713
node --test tools/app-audit/gateway-control/incident-runbook.test.mjs
# 10 tests, 10 pass, exit 0
node --test tools/app-audit/gateway-control/*.test.mjs
# 318 tests, 317 pass, 1 skip, exit 0 (기존 308 → 신규 10)
node tools/app-audit/gateway-control/incident-runbook-cli.mjs diagnose --json   # exit 0
```

## 15 P1-7 적용 기록 — 알림 규칙(3종 상태 · 편집만 하고 끝내기 금지)

**문제:** 접수/완료/실패가 코드상 같은 "메시지"로 취급되어,
(a) 사용자가 "작업이 끝난지 모르겠다"고 반복해서 말했고,
(b) 긴 작업을 접수 메시지 **편집**으로만 끝내면 텔레그램이 푸시를 주지 않아 완료를 알 수 없었으며(실측 9분 36초 무알림),
(c) "실패"만 보내면 code/reason 이 없어 재현이 불가능했고,
(d) 자동 리포트가 매수·매도 지시처럼 읽힐 위험이 코드로 막혀 있지 않았다.

**해결:** 상태/문구/승격만 판정하는 순수 모듈을 추가하고, 자동 리포트 전송 경로에 문구 가드를 연결했다.
중복 억제 창·무음 시간은 이미 `telegram-alert-policy.service.ts` 가 담당하므로 **다시 구현하지 않았고**,
그 동작을 테스트로 함께 고정했다(같은 규칙이 두 곳에서 다르게 동작하는 것을 방지).

| 파일 | 역할 |
|---|---|
| `api-server/src/services/alert-delivery-rules.service.ts` | 3종 상태·억제 키·승격·문구 감사·실패 문구(`alerting-rules-v1`) |
| `api-server/src/services/alert-delivery-rules.test.ts` | 9건(기존 정책 서비스 무음/중복 고정 포함) |
| `api-server/src/services/telegram-intelligence-worker.service.ts` | `intelligenceAlertWordingViolations` 로 전송 **전** 문구 차단 |

규칙과 코드:

| 규칙 | 코드 |
|---|---|
| 접수/완료/실패 3종, 중단은 실패로 접음 | `alertKindForTurn` |
| 긴 턴(≥ `notifyAfterMs`, 기본 60초) 완료를 편집으로만 끝내지 않음 | `shouldEscalateToNewMessage` → `PUSH` + `requiresNewMessage` |
| 억제 키 = 시장+심볼+신호종류+가격대+**상태** | `alertSuppressionKey` (접수와 완료를 분리해야 끝을 알 수 있다) |
| 실패는 원인 필수(`code`/`reason` 없으면 `BLOCKED`) | `decideAlertDelivery` → `FAILURE_REASON_MISSING` |
| 행동 지시·수익 보장·미검증 수익 수치 금지 | `auditAlertWording` → `ALERT_WORDING_UNSAFE` |
| 수익 보장은 신호 메시지에도 금지 | `isTradeSignal` 은 `TRADE_INSTRUCTION` 만 면제 |

가격대 버킷은 유효숫자 2자리다(예: 71,000/71,400 → 같은 버킷, 73,000 → 다른 버킷).
너무 촘촘하면 중복이 안 잡히고, 너무 넓으면 다른 신호가 묶이므로 2자리로 고정했다.

**검증:**

```bash
cd api-server
npx tsc -p tsconfig.json --noEmit    # exit 0
node test.mjs phase12                # 960 tests, 960 pass, exit 0 (951 → 신규 9)
# 알림 전송 경로 회귀
# telegram-notification.service.test.ts 63 tests, 63 pass, exit 0
```

## 16 P1-8 적용 기록 — 시장 원장 대조(드리프트 확정)

12.1절에서 보류했던 원장 드리프트를 **구성요소 원장 + 확정 게이트**로 구현했다.

| 파일 | 역할 |
|---|---|
| `api-server/src/services/market-ledger-reconciliation.service.ts` | 실현손익·비용·증거금·예약 계산과 드리프트 판정(`market-ledger-reconciliation-v1`) |
| `api-server/src/services/market-ledger-reconciliation.test.ts` | 11건 |
| `api-server/src/services/trade-execution.service.ts` | 자동 실계좌 진입 경계에서 대조 실행, `DRIFT_UNRESOLVED`만 차단 |

계산식(모두 KRW):

```
자동 보유 증거금 = Σ(체결 진입단가 × 잔여수량 × 검증환율)
실현손익         = Σ(청산대금 − 청산수수료 − 매도세) − Σ(진입원가 + 진입수수료 비례분)
비용             = Σ(체결 수수료 + 세금)  (펀딩은 라이브 원장이 없으면 미확인)
예약             = Σ(미체결 자동 진입 주문의 estimatedKrw, 청산 제외)
비교 잔고        = 거래소 사용가능 − 입출금 순액
```

상태 판정:

| 상태 | 조건 | 신규 진입 |
|---|---|---|
| `NOT_APPLICABLE` | Paper 계좌 또는 수동 계획 | 영향 없음 |
| `UNVERIFIED` | 아래 증거 중 하나라도 미확인 | **차단 안 함** |
| `WITHIN_TOLERANCE` | 모든 증거 완비 + 부족분 ≤ 허용치(기본 1,000원) | 허용 |
| `DRIFT_UNRESOLVED` | 모든 증거 완비 + 부족분 > 허용치 | **차단** |

`UNVERIFIED` 로 남기는 조건(0으로 채우지 않는다):

- `CAPITAL_MOVEMENT_LEDGER_UNAVAILABLE` — 계좌 시작 이후 순 입출금 원장 없음
- `MANUAL_POSITION_SCOPE_UNVERIFIED` — 같은 계좌에 수동 보유 포지션 존재
- `UNAUTHENTICATED_FILLED_ORDER_IN_ACCOUNT` / `UNTRACKED_ORDER_IN_ACCOUNT`
- `SELL_TAX_UNVERIFIED` — 국내주식 매도 `taxAmount` 없음
- `ORDER_FEE_CURRENCY_UNSUPPORTED:*` — 수수료가 결제 통화와 다름(예: BTC 수수료)
- `LIVE_FUNDING_UNVERIFIED` — 라이브 선물 펀딩 정산 원장 없음
- `EXCHANGE_SNAPSHOT_STALE` / `EXCHANGE_SNAPSHOT_NOT_CONNECTED`
- `FX_UNVERIFIED:*` — KRW 외 잔고의 환율 근거 없음
- `AUTO_POSITION_HISTORY_INCOMPLETE`

설계 원칙:

- **미확인은 차단이 아니다.** 증거가 없는데 막으면 정상 진입이 잠긴다(12.1절의 실패 모드).
- **드리프트가 확인되면 다른 미확인 항목이 있어도 차단한다.** 차단 사유를 UNVERIFIED 로 희석하지 않는다.
- 청산(reduceOnly)은 자본 부기 때문에 막지 않는다.
- 입출금은 손익이 아니므로 비교 잔고에서 차감한다(`거래소 사용가능 − 순입출금`).
- `null`(모름)과 `0`(확인된 0)을 구분한다. 거래가 없을 때의 실현손익 0은 확인된 0이다.

현재 운영 연결: 원장 대조는 자동 실계좌 진입 경계에서 실행되지만,
입출금 원장 공급자가 아직 없어 `capitalMovementsKrw: null` → `UNVERIFIED`(차단 안 함)다.
공급자를 연결하면(`TradeExecutionService` 생성자 8번째 인자) 같은 코드가 자동으로 확정 단계로 넘어간다.

검증:

```bash
cd api-server
npx tsc -p tsconfig.json --noEmit   # exit 0
node test.mjs phase12               # 971 tests, 971 pass, exit 0
node test.mjs unit                  # 4086 pass, 0 fail, exit 0
```

## 17 비용표 드리프트 현황 (사람 승인 대기)

`docs/research-loop/costs.json` 의 **선언 round-trip** 과 **구성 항목 합계**를 실측한 결과:

| 시장 키 | 선언(bp) | 구성 합계(bp) | 차이 | 의미 |
|---|---|---|---|---|
| `crypto-futures-1h` | 12 | 13 | **−1** | 선언이 원가를 1bp 과소평가 |
| `spot-upbit-4h` | 20 | 20 | 0 | 일치 |
| `kr-stock-1d` | 33 | 37 | **−4** | 선언이 원가를 4bp 과소평가 |
| `us-stock-1d` | 6 | 6 | 0 | 일치 |

두 시장 모두 **선언 < 구성** 이므로, 선언값으로 계산한 순손익은 비용을 과소평가해 **낙관적**이다.
코드는 이 차이를 `COST_COMPONENT_SUM_DRIFT` 로 노출만 하고 값을 고치지 않는다(protected-lock).

해소 절차(운영자):

1. `market-prediction-lab/docs/research-loop/costs.json` 의 선언값을 구성 합계에 맞추거나(권장: 12→13, 33→37),
   구성 항목이 틀렸다면 구성 항목을 고친다. **둘 중 하나만** 바꾼다(동시에 바꾸면 원인 추적 불가).
2. `cd market-prediction-lab && node scripts/record-cost-table-approval.js --by "<승인자>" --note "선언/구성 정합 수정"`
3. 새 sha256 이 `cost-table-approvals.jsonl` 에 추가됐는지 확인한다.
4. `cd ../api-server && node test.mjs unit` 으로 `cost-model-approval` 테스트가 새 해시를 승인 상태로 읽는지 확인한다.

승인 전까지 승격 게이트는 `promotionAllowed: false`(intent=OBSERVATION ONLY)를 유지한다.

## 18 남은 운영 항목 결정 기록 (2026-12-07)

### 18.1 스킬 라우팅(트리거) 재측정 — gemini

스킬 설명을 고친 뒤 무료 쿼터(60분) 회복 시점에 같은 평가셋(40문항)으로 재측정했다.

| 시각(UTC) | provider | 정확도 | 정답/문항 | rate limited |
|---|---|---|---|---|
| 00:42 | gemini | 0.900 | 36/40 | false |
| 02:22 | gemini | **1.000** | **40/40** | false |

- 산출물: `data/skill-cli/routing/2026-12-07T02-22-56-350Z-gemini.json`
- 원장: `data/skill-cli/routing/routing.jsonl`
- 해석: 이전 오답 4건은 설명 문구 모호성에서 발생했다. 설명 수정 후 같은 평가셋에서 오답이 0이 됐다.
  단, 이는 40문항 평가셋 기준이며 실제 트리거 정확도를 보장하지 않는다(문항을 늘리면 달라질 수 있다).

### 18.2 context7 MCP 초기화 타임아웃 — 결정: 유지 + 상한 단축

- 텔레그램 세션은 `GOOSE_OWN_EXTRA_EXTENSIONS` 가 비어 있어 context7 을 주입하지 않는다(영향 없음).
- 대화형 goose 세션에서만 쓰이는데 `timeout: 300`(5분)이라, 서버가 멈추면 세션이 5분간 대기할 수 있었다.
- 실측: context7 v4.9.6 은 `initialize` 에 1초 이내 응답한다(stdio probe).
- 조치: `/root/.config/goose/config.yaml` 의 context7 `timeout` 을 **300 → 30** 으로 낮췄다(백업:
  `config.yaml.bak-context7-timeout-*`). 기능은 유지하고, 멈췄을 때의 최대 대기를 30초로 제한한다.

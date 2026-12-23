# 타우릭 엔진 적용 기록 (Tauric Research `TradingAgents`)

`/research-center` 계열 리서치 계층에 **외부 오픈소스 엔진을 라이브러리로 붙인** 기록입니다.
우리가 만든 것이 아니라 **가져와서 격리해 감싼 것**이고, 그 경계를 여기 적습니다.

## 1. 무엇을 붙였나

| 항목 | 값 |
|---|---|
| 저장소 | `TauricResearch/TradingAgents` |
| 버전 | 1.0.2 (`release: TradingAgents 1.0.2`) |
| 커밋 | `647ae8b7dde9571767a466cae08fe4290ef58f22` |
| 라이선스 | Apache-2.0 |
| 런타임 | Node >= 22 (이 서버: v22.23.1) |
| 진입점 | `packages/tradingagents/dist/cli/main.js`, 라이브러리는 `dist/engine/index.js` |

**벤더링(커밋)하지 않습니다.** 이유:

1. `node_modules` 포함 562MB — 저장소에 넣을 수 없습니다.
2. 재현성은 아래 절차 + 고정 커밋으로 확보합니다.
3. 공급망: 외부 코드는 `packages/tradingagents/` 안에만 두고 `tools/tauric-agent/` 밖의 우리 코드가
   그것을 직접 import 하지 않습니다(경계 유지).

`.gitignore` 에 `packages/tradingagents/` 를 추가했습니다.

### 재현 절차

```bash
git clone https://github.com/TauricResearch/TradingAgents.git packages/tradingagents
cd packages/tradingagents
git checkout 647ae8b7dde9571767a466cae08fe4290ef58f22
npm ci --ignore-scripts --no-audit --no-fund
npx tsc -p tsconfig.build.json     # dist 생성 (bun 불필요)
```

## 2. 우리가 쓴 것 / 우리가 쓴 게 아닌 것

```
[그들]  엔진: 에이전트 루프, 도구 호출, 컨텍스트 압축, 번호 출처, 세션
[우리]  tools/tauric-agent/policy.mjs  정책: 무료 모델만 · 유료 키 격리 · 쿼터 · 권한 불변식
[우리]  tools/tauric-agent/run.mjs     실행기: 환경 격리 · JSONL 정규화 · 산출물 기록
[우리]  UI                            (아직 없음. 터미널 UI(ink)는 재사용 불가)
```

터미널 UI(`ink`/`react`)는 **가져오지 않습니다.** 모바일 웹에서 쓸 수 없고, 쓸 필요도 없습니다.
엔진만 쓰고 화면은 우리 것입니다.

## 3. 사용법

```bash
# 실행 (기본: gemini)
node tools/tauric-agent/run.mjs --question "질문"

# JSON 산출물
node tools/tauric-agent/run.mjs --question "질문" --json

# 세션 이어가기(엔진 홈을 고정)
node tools/tauric-agent/run.mjs --question "질문" --session my-session

# 정책 테스트 (네트워크 불필요)
node --test tools/tauric-agent/policy.test.mjs
```

산출물: `data/tauric-agent/runs/<ts>-<provider>.json`, 누적은 `data/tauric-agent/runs.jsonl`.

## 4. 정책 (코드로 강제)

| 규칙 | 구현 | 근거 |
|---|---|---|
| 무료 승인 모델만 | `resolveModel()` | `research-production/src/research-dual-ai-model-policy-v1.mjs` 의 단일 정본을 그대로 import (정책을 두 곳에 적지 않음) |
| 유료 제공자 키 격리 | `buildChildEnv()` | 문서: "A key in the environment is used over a stored one" → 키가 있으면 조용히 그걸 쓴다. 따라서 **환경에서 물리적으로 제거** |
| `HOME` 격리 | `buildChildEnv()` | ① 엔진이 `/root` 전체(`~/.config`, 자격증명)를 못 읽게 ② `~/.agents/skills` 전체를 읽어 프롬프트가 커지는 것을 막음 |
| 하루 호출 상한 | `evaluateQuota()` / `data/tauric-agent/quota.json` | 무료 쿼터를 우리가 먼저 태우지 않음. 실패한 호출도 소모로 센다 |
| 권한 없음 | `AUTHORITY` 상수 | `executionAuthority:'NONE'`, `orderAllowed:false`, `numericPerformanceAuthority:false`, `paidFallback:false`, `researchProposalOnly:true` |

## 5. 실측 결과 (2026-12-07)

```
$ node tools/tauric-agent/run.mjs --provider gemini \
    --question "SK하이닉스(000660)를 보유했을 때 잃을 수 있는 시나리오 3가지를 각각 한 줄로..."
1. 메모리 반도체 공급 과잉 및 가격 하락으로 인한 수익성 악화
2. AI 가속기 및 고대역폭메모리(HBM) 수요 둔화 또는 경쟁 심화
3. 글로벌 거시경제 침체 및 IT 전방 수요 부진에 따른 실적 타격

model=google/gemini-3.5-flash-lite elapsed=7761ms remainingToday=19
```

계산 도구 경로도 확인했습니다(출처 번호 포함):

```
질문: 수익률 배열 [1.2,-0.8,0.5,2.1,-1.1] 평균과 표준편차
답변: 0.38, 1.344 [e1]
출처: [1] calc mean([1.2,-0.8,0.5,2.1,-1.1]) (computed)
```

## 6. 실측으로 발견한 한계 2개 (둘 다 코드로 막음)

### 6.1 컨텍스트 창을 모르면 32K 로 추정 → 질문이 즉시 실패

`gemini-3.5-flash-lite` 는 엔진의 모델 카탈로그에 없어서 `contextWindow` 를 모릅니다.
그 상태로는 `agent.failed context: This question needs more context than the model has` 로 끝납니다.

→ 실행기가 매 실행마다 `config.json` 에 `providers.google.contextWindow = 1000000` 을 써서 해결.

### 6.2 Groq 무료 등급은 엔진 두뇌가 될 수 없다

측정: 엔진 요청 토큰 ≈ **11,760** (HOME 격리 후. 외부 스킬 포함 시 13,790).
Groq 무료 등급 한도는 **분당 8,000 토큰** → 단일 요청조차 거부:

```
Request too large for model `openai/gpt-oss-20b` ... tokens per minute (TPM): Limit 8000, Requested 11760
```

→ `providerCanHostEngine()` 이 실행 **전에** `TAURIC_PROVIDER_PROMPT_TOO_LARGE` 로 차단.
Groq 은 이 경로의 두뇌가 아니라, 기존 `research-production` 의 가벼운 교차검증에 계속 씁니다.

| 제공자 | 엔진 두뇌 | 이유 |
|---|---|---|
| gemini (`gemini-3.5-flash-lite`) | ✅ | 1M 컨텍스트, 무료 등급 |
| groq (`openai/gpt-oss-20b`) | ❌ | 8k TPM < 엔진 프롬프트 11.8k |
| deepseek / openai / anthropic | ❌ (정책) | 유료. 키를 넘기지 않음 |

## 7. 이 경로가 하지 않는 일

- 주문·계좌·시세 쓰기 **없음**. `executionAuthority='NONE'`.
- 손익·EV 계산 **없음**. 숫자는 `cost-model-approval` / `market-ledger-reconciliation` 이 계산합니다.
- 전략 승격 **없음**. `researchProposalOnly:true`.
- `sync` **항상 off** (`TRADINGAGENTS_SYNC=off`, `config.sync='off'`).

## 8. 다음 단계

1. 산출물을 `/research-center` 에 **추가 필드로만** 노출 (`api-contract-guard` 기준선 갱신).
2. `ai-chat` 응답에 pre-mortem 블록 추가 — 가장 값어치 있고 안전한 지점.
3. 리서치 루프의 `nextHypothesisFrom()` 빈 칸에 이 실행기 연결.

## 9. 화면 노출 (2026-12-07 추가)

| 층 | 대상 | 계약 |
|---|---|---|
| api-server | `GET /api/research/tauric/latest` (`canAccessBasicInfo`) | `tauric-research-readonly-v1` · GET 전용(그 외 405) |
| 서비스 | `api-server/src/services/tauric-research-readonly.service.ts` | 화이트리스트 정규화 + 키/경로 마스킹 |
| UI | `stock-analyzer/src/components/research-tauric-panel.tsx` | 연구센터 · AI 분석실 탭에 **추가만** |

**기존 overview 계약은 건드리지 않았습니다.** 그래서 `api-contract-guard` 기준선에 구멍이 생기지 않습니다.

정직성 규칙(테스트로 고정):

- 기록이 없으면 `available:false` + `reason`. `totalRuns:null` 이며 0 으로 확정하지 않습니다.
- `stderrTail`·`artifact` 경로는 응답에 나가지 않습니다.
- `GEMINI_API_KEY=...`, `/var/...`, `/root/...` 같은 문자열은 `[redacted]`.
- 기록에 `orderAllowed:true` 가 적혀 있어도 서버가 `NONE` 으로 덮어씁니다.
- 화면에는 항상 **"증거 아님"** 배지와 "주문 권한 없음 · 승격 권한 제안만" 문구가 붙습니다.

## 10. 앱 안에서 질문하기 (영상과 같은 흐름)

| 층 | 대상 | 계약 |
|---|---|---|
| API | `POST /api/research/tauric/ask` | 202 + `jobId`. 사용자 분당 6회, 동시 1건, 질문 500자 |
| API | `GET /api/research/tauric/job/:id` | 소유자만. 아니면 404(존재 여부도 숨김) |
| 서비스 | `services/tauric-agent-job.service.ts` | `run.mjs --stream` 스폰, 이벤트→단계 번역 |
| UI | `components/research-tauric-agent.tsx` | AI 분석실 탭 최상단. 0.8초 폴링으로 단계 누적 |

실측 (2026-12-07, gemini-3.5-flash-lite):

```
단계: 질문 접수 · 에이전트 팀 구성 중 → main 시작 → 에이전트 보고 완료 → 답변 작성 완료
답변: (3배 레버리지 청산 위험 설명)
model=google/gemini-3.5-flash-lite durationMs=10813
authority.executionAuthority=NONE
```

### 스트리밍 계약

`run.mjs --stream` 은 엔진 이벤트를 stdout 에 **JSONL 그대로** 흘리고, 최종 요약만
stderr 에 `__RUNNER_RESULT__{...}` 한 줄로 남긴다. 잡 서비스는 이 둘을 분리해 읽는다
(요약이 이벤트 스트림에 섞이면 파싱이 깨진다).

번역되는 이벤트: `agent.started` / `agent.completed` / `tool.called` / `tool.failed` / `notice`.
`model.text.delta` 는 잡음이라 버린다.

### 실패는 정직하게

| 상황 | 결과 |
|---|---|
| 실행기가 결과를 안 남김 | `FAILED` + `TAURIC_RUNNER_NO_RESULT:<code>` |
| 시간 초과(4분) | `FAILED` + `TAURIC_RESEARCH_TIMEOUT` |
| 답변이 비었음 | `FAILED` + `TAURIC_EMPTY_ANSWER` |
| 무료 한도 초과 | `FAILED` + `TAURIC_DAILY_QUOTA_EXHAUSTED` |
| 동시 실행 초과 | 409 + `TAURIC_RESEARCH_BUSY` |

빈 답변을 "성공" 으로 보여주지 않는다.

## 11. 전용 워크스페이스 화면 (`/ai-research-team`)

영상의 터미널 워크스페이스를 웹으로 옮긴 화면. 반응형 3단 → 1단.

| 구간 | 데스크톱 (lg/xl) | 모바일 |
|---|---|---|
| 상단 바 | 모델·상태·`AUTO`·`증거 아님` | 동일 (AUTO 배지 숨김) |
| 좌측 | 에이전트 4명 상태 패널 | 가로 칩 줄 |
| 중앙 | 대화 스트림 + 단계 목록 | 동일 |
| 우측 | 이번 답변의 출처 + 권한 카드 | 답변 카드 안에 인라인 |
| 하단 | 입력 고정 | 입력 고정 + BottomNav |

에이전트 상태는 실측을 그대로 반영한다 — `quant`/`risk` 는 활성, `equity`/`macro` 는
Tauric 데이터 키가 없어 **비활성**으로 표시한다(켜진 척하지 않는다).

입력 규칙: `Enter` 전송, `Shift+Enter` 줄바꿈, 500자 제한, 조사 중에는 비활성.

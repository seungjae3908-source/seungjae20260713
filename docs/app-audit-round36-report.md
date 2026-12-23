# 36차 승인 실행 보고 — P2-AI-MODEL-DRIFT-GEMINI

- 승인 범위: **1건**(Gemini 기본 모델 최신화). 그 외 승인 제외 항목은 손대지 않음.
- 브랜치 `agent/research-ui-markets-20261202` / HEAD `1c9124231` (커밋·병합·push 없음)

## 1. 수정 파일 및 변경 내역

| 파일 | 변경 |
|---|---|
| `api-server/src/services/ai-chat.service.ts` | `defaultGeminiModel`: `gemini-3.1-flash-lite` → **`gemini-3.5-flash-lite`** |
| `api-server/src/services/ai-chat.service.test.ts` | 기대 모델·URL 3.5 로 갱신(4곳) + malformed 응답 fail-closed 테스트 2건 추가 |
| `api-server/src/routes/video-research-source-evidence.ts` | 허용 모델에 3.5 추가(3.1 하위호환 유지, 무료 모델만) |
| `research-production/bin/research-provider-bootstrap.mjs` | `GEMINI_MODEL` 기본값 3.5-flash-lite |
| `research-production/bin/research-ai-diagnostic.mjs` | 허용 모델에 3.5 추가(3.1 유지) |
| `api-server/src/services/ai-chat-free-model-guard.test.ts` | **신규 가드 4건** |
| `market-prediction-lab/tests/ai-usage-audit.test.js` | 실저장소 drift 0 회귀 고정 |

**유료 전환 차단 확인**: `ai-chat.service.ts` 전체에 `paid|premium|billing|upgrade|invoice|subscription` 문자열 **0건**, 429 처리 시 승격 경로 없이 `AI_CHAT_RATE_LIMITED` 반환, `MODEL_PRIORITIES` 전 모델의 registry `freeStatus=PAID` **0건**. 폴백은 무료 Groq 1회뿐이다.

## 2. 5대 필수 검증

| 검증 | 결과 |
|---|---|
| ① 모델 존재 + drift 0 | `gemini-3.5-flash-lite` registry 존재·`accessible=true`·`FREE_CONFIRMED`; `ai-usage-audit` **`modelDrift: []`** (gemini·groq 모두 `matches:true`) — 가드 4/4 |
| ② API 호출 | mock provider로 요청 URL `…/models/gemini-3.5-flash-lite:generateContent`, `x-goog-api-key`, 본문 비밀 비노출 확인 — `ai-chat.service.test` **18/18** |
| ③ 응답 파싱 | 200이지만 비JSON / 빈 `candidates` / 빈 `parts` → `AI_CHAT_INVALID_RESPONSE` **fail-closed**, 가짜 답변 생성 없음 |
| ④ 오류 처리 | 429 → `AI_CHAT_RATE_LIMITED`(429), 5xx → Groq 정확히 1회 failover, 네트워크/타임아웃 → retryable, 양쪽 실패 → `AI_TEMPORARILY_UNAVAILABLE`(비밀 비노출) |
| ⑤ 무료 범위 폴백 | 무료 모델만 사용, 유료 승격 경로 부재(정적 가드 + 코드 스캔) |

`ai-usage-audit` 최신 산출물(`ai-usage-audit-round36.json`): 두 공급자 모두 `AVAILABLE`, `freeStatus FREE_CONFIRMED`, `remainingQuota UNKNOWN`(사유 명시), `calls null / costUsd null`(`NO_USAGE_LEDGER`), `modelDrift []`.

## 3. 회귀 · 타입체크 · 빌드

| 대상 | 결과 |
|---|---|
| api-server unit / tsc | **3016/3016 PASS** / 0 errors |
| market-prediction-lab | **2431/2431 PASS** |
| 프론트 unit / tsc / build | **430/430 PASS** / 0 / vite build PASS |
| research-production 관련 | review-worker 31/31, isolated-transition 7/7 |

## 4. 큐 · 인벤토리 · 무결성

- 큐 **53 / OPEN 1 / DONE 43 / BLOCKED 8** — `P2-AI-MODEL-DRIFT-GEMINI` DONE. 남은 OPEN은 승인 대기 `P3-AI-RETRY-AFTER-ADHERENCE`뿐이며 **실행하지 않았다**.
- `next-task.mjs` → **exit 2** (승인 대기/외부 차단만), 추가 실행 없음.
- 인벤토리 `auditRound=round36` + `audit36` 기록, `verification-round36.json`, 보고서 저장.
- 보호 대상 전후 동일: HEAD `1c9124231` / crontab 42줄 `d4fb7615…` / BTC Grid PID 4022323 / 스캐너 `e2194b3f…` / Stage2 42/42 / healthz 200 / PM2 26 online. PM2 재시작·배포·병합·push·실주문·자금이동 없음. executionAuthority=NONE, liveTrading=false, Virgin Holdout·1H research_hold 유지.

## 5. 정직 고지

- 실 Gemini 호출 성공은 **mock 기반 검증**이다. 실 키 호출·잔여 한도는 확인할 수 없어 **UNKNOWN**으로 남긴다.
- 모델 변경은 승인된 1건에 한정했고, Retry-After 대기·비용 기준·인증 BLOCKED 항목은 건드리지 않았다.

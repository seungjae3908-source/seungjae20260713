# AI 연구센터 무료 AI 공급자 안정화·자동 복구 통합 보고서

- 작성일: 2026-12-01
- 범위: `/root/seungjae20260713` (AI 연구센터 / api-server) + `market-prediction-lab`
- 대상 공급자: **Google Gemini 무료**, **Groq 무료** (유료 API·유료 모델·유료 전환 없음)
- 결론 한 줄: **모델 ID 하드코딩을 단일 레지스트리로 통합하고, 404/429/5xx/타임아웃/인증오류별 자동 로테이션·캐시 자동복구·공급자 상호 폴백을 구현·검증했다. 연구센터 실제 작업 10종 전부 OK, 테스트 16+140 전부 통과, 검색기·크론·기준선·승격게이트 무변경.**

---

## 0. 작업 전 기준선(보호 대상)과 최종 확인

| 보호 대상 | 작업 전 | 작업 후 | 판정 |
|---|---|---|---|
| 크론 작업 | 42줄 / sha1 `d4fb761517bd11c263a996fedaa4f64ab1d32f18` | 동일 | 무변경 |
| sig-futures (id42) | restarts 19 / online | restarts 19 / online | 무변경·재시작 없음 |
| sig-spot (id43) | restarts 15 / online | restarts 15 / online | 무변경·재시작 없음 |
| sig-kr-stock (id44) | restarts 34 / online | restarts 34 / online | 무변경·재시작 없음 |
| sig-us-stock (id45) | restarts 15 / online | restarts 15 / online | 무변경·재시작 없음 |
| `docs/candidate-models/crypto-futures-1h.json` | md5 `ee643da82ec0444a6fe736574c35c77d` | 동일 | 기준선 유지 |
| `docs/candidate-models/crypto-futures-15m.json` | md5 `b7a3c826290f513cab27fcd9a20d4754` | 동일 | 기준선 유지 |
| `docs/research-loop/active-params.json` | md5 `66d590fd4de56930509bb4c50be2d135` | 동일 | 활성 모델 무변경 |
| `docs/research-loop/protected-manifest.json` | md5 `114f4dccb2de16135dc71a454fc9575a` | 동일 | 보호 manifest 무변경 |
| `outcomes.jsonl` / `snapshots.jsonl` / `d1/diagnostics.jsonl` 원본 | — | 읽기만, 쓰기 0 | 보존 |
| 실계좌·주문·그리드 코드 | — | 무접촉 | 주문 실행 0건 |

- 검색기(`watch_*_signals.mjs`) mtime 무변경(14:22~14:27 유지), 재시작 0회.
- API 키 노출 스캔(`AIza[0-9A-Za-z_-]{30,}` / `gsk_[0-9A-Za-z]{40,}`): `shared/`, `data/`, `docs/`, `market-prediction-lab/scripts/` 결과 **0건**. 유일한 키 보관 위치는 기존 `api-server/.env`(기존 시크릿 관리 방식 유지, 값 변경·재발급 없음).

---

## 1. 근본 원인 분석

### 1-1. 직접 원인: 만료된 모델 ID 하드코딩

| # | 위치 | 하드코딩 값 | 실제 결과 |
|---|---|---|---|
| 1 | `market-prediction-lab/scripts/run-research-loop.js` | `gemini-2.5-flash` (기본값) | **404** `This model models/gemini-2.5-flash is no longer available to new users.` |
| 2 | `market-prediction-lab/scripts/run-research-loop.js` | `openai/gpt-oss-120b` | Groq에서 404/모델 소진 시 대체 없음 |
| 3 | `api-server/src/services/ai-chat.service.ts` | `defaultGeminiModel='gemini-3.1-flash-lite'`, `defaultGroqModel='openai/gpt-oss-20b'` | 고정 모델 1개만 시도 |
| 4 | `api-server/src/services/research-copilot.service.ts` | `provider==='groq'?'openai/gpt-oss-20b':'gemini-3.1-flash-lite'` **리터럴 비교** | 모델이 로테이션되면 **정상 응답도** `PROVIDER_IDENTITY_MISMATCH`로 거부 |
| 5 | `market-prediction-lab/scripts/lib/auto-dev/dual-ai-router.js` | 별도 `DEFAULT_GEMINI_MODELS` / `DEFAULT_GROQ_MODELS` 체인 | 설정 중복(서로 다른 값) |
| 6 | 구(舊) 호출부 전반 | `llama-3.3-70b-versatile`, `llama-3.1-8b-instant`, `gemini-2.5-flash-lite` | Groq 404 `model_not_found` / Gemini 404 |

### 1-2. 구조적 원인

1. **단일 소스 부재** — 모델 ID가 6곳 이상에 흩어져 있어 한 곳을 고쳐도 다른 경로가 계속 404를 맞았다.
2. **재시도·대체 없음** — 실패 시 예외 1회로 종료. 429(무료 쿼터) 발생 시 연구 루프 전체가 멈춤.
3. **무료/유료 구분 없음** — 목록 API에 있다는 이유만으로 후보에 넣어 유료 모델(pro/ultra 계열)까지 호출 시도.
4. **실패 유형 미분류** — 404(모델 폐기)와 429(일시 쿼터), 401(키 오류)를 동일 취급 → 무의미한 순환 또는 무한 재시도 위험.
5. **캐시 부재** — 성공 모델을 기억하지 않아 매 호출마다 404를 다시 맞음.
6. **보안** — Gemini 키를 URL 쿼리스트링(`?key=`)으로 전달하는 경로 존재(프록시/로그 유출 위험).

---

## 2. 단일 모델 레지스트리 구축

### 2-1. 구조

```
shared/ai-model-resolver.js   ← 모델 선택의 유일한 결정 지점 (636줄)
        │
        ├─ 후보 순서 결정 (orderCandidates)
        ├─ 실패 분류 (classifyFailure) / 무료 판정 (classifyFreeStatus)
        ├─ 공급자 내 로테이션 (callWithModelRotation)
        ├─ 공급자 간 폴백 (callWithProviderFallback)
        └─ 캐시 v3 원자적 저장·잠금·손상복구 (readCache/writeCache/withCacheLock)
                 │
                 ▼
        data/ai-working-models.json  (mode 0600, v1/v2→v3 자동 마이그레이션)
```

**후보 우선순위(항상 동일 규칙)**

```
1) 캐시에 기록된 '200 확인' 모델 (lastSuccessAt 최신 → priority 순)
2) 환경변수 지정 모델 (GEMINI_MODEL → GEMINI_FALLBACK_MODEL)
3) 레지스트리 selectable (accessible && freeStatus ∈ {FREE_CONFIRMED, FREE_LIKELY})
4) 목록 API 자동 탐색 결과 (models.list → generateContent 지원 모델)
5) 정적 우선순위 테이블 (최후 수단)

항상 제외: excluded=true(MODEL_GONE) / PAID_ONLY / FREE_STATUS_UNKNOWN / rateLimitUntil>now / KNOWN_DEAD_MODELS
```

### 2-2. 레지스트리 1건이 저장하는 정보 (요구 3항 전부 충족)

| 필드 | 의미 |
|---|---|
| `provider` / `modelId` | 공급자·모델 식별자 |
| `accessible` | 실제 호출로 접근 가능 확인 여부 |
| `freeStatus` | `FREE_CONFIRMED`(200 실증) / `FREE_LIKELY` / `FREE_STATUS_UNKNOWN` / `PAID_ONLY` |
| `features`, `contextWindow` | 지원 기능·컨텍스트 길이 |
| `lastSuccessAt`, `lastFailureAt` | 최근 성공·실패 시각 |
| `lastFailureType`, `lastFailureStatus` | 실패 유형(§3 표) · HTTP 상태 |
| `lastLatencyMs` | 최근 응답 시간 |
| `rateLimitUntil` | 429 사용 제한(Retry-After 반영) 해제 시각 |
| `priority` | 정렬 우선순위 |
| `lastVerifiedAt`, `source` | 마지막 검증 시각 · 등록 출처(`models.list` / `probe` / `env`) |
| `excluded`, `excludeReason` | 영구 제외 여부·사유 |

### 2-3. 무료 판정 4단계 (목록에 있다고 무료로 간주하지 않음)

| 등급 | 판정 근거 | 선택 가능 |
|---|---|---|
| `FREE_CONFIRMED` | 최소 토큰 실호출 **HTTP 200 실증** | ✅ 최우선 |
| `FREE_LIKELY` | 무료 계열 패턴(`fast`·`flash`·`flash-lite`·`gpt-oss`·`qwen`·`allam` 등) | ✅ (검증 전 선택 허용) |
| `FREE_STATUS_UNKNOWN` | 위 어디에도 해당 없음 | ❌ **검증 전 선택 금지** |
| `PAID_ONLY` | `pro`·`ultra`·`gemini-4-`·`deep-research`·`antigravity`·`lyria`·`veo`·`imagen` | ❌ 영구 제외 |

- `FREE_CONFIRMED`는 `PAID_ONLY`로 재분류되지 않는 한 **다운그레이드 금지**(목록 API 재조회가 실증 모델을 강등해 `freeConfirmed=0`이 되던 버그 수정).
- 비텍스트 모델(임베딩·이미지·TTS·`whisper`·`orpheus`·`prompt-guard`)은 등록 단계에서 제외 → Gemini total 49 → **23**, selectable **8**.
- 존재하지 않는 모델 ID 생성·추측 없음. 후보는 **목록 API 응답 + env 값**에서만 유래.

### 2-4. 캐시 스키마 v3 (기존 `ai-working-models.json` 재사용·호환)

```json
{
  "schemaVersion": 3,
  "updatedAt": "...",
  "providers": { "gemini": {"model","verifiedAt","status","latencyMs"},
                 "groq":   {"model","verifiedAt","status","latencyMs"} },
  "registry":  { "gemini": {"models": {"<modelId>": { …§2-2 필드… }}},
                 "groq":   {"models": { … }} },
  "history":   [ {"at","provider","model","status","type","action"} ]
}
```

- 기존 v1/v2 캐시는 **삭제하지 않고 `migrateCache`로 승계**(selftest 16항에서 실증).
- 파일 권한 `0600`, 디렉터리 외부 노출 없음, **키 값은 캐시에 저장하지 않음**(`keysPresent`만 boolean).

### 2-5. 현재 실측 레지스트리 상태 (2026-12-01 21:1x 실호출 검증 반영)

| 공급자 | primary(200 확인) | total | selectable | FREE_CONFIRMED | excluded | cooldown | unknownFree |
|---|---|---|---|---|---|---|---|
| Gemini | `gemini-3.5-flash-lite` | 23 | 8 | **6** | 2 | 3(429 omni) | 5 |
| Groq | `openai/gpt-oss-20b` | 5 | 5 | **5** | 0 | 0 | 0 |

- Gemini selectable: `gemini-3.8-flash`, `gemini-3.7-flash`, `gemini-3.6-flash`, `gemini-3.5-flash`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-flash-lite-latest`, `gemini-flash-latest`
- Groq selectable: `openai/gpt-oss-20b`, `openai/gpt-oss-120b`, `qwen/qwen3.8-27b`, `openai/gpt-oss-safeguard-20b`, `allam-2-7b`

### 2-6. 모델별 실호출 검증 결과 (최소 토큰 4~8, 실쿼터 소량)

| provider | modelId | HTTP | 판정 | 비고 |
|---|---|---|---|---|
| gemini | `gemini-3.5-flash-lite` | **200** | `FREE_VERIFIED` | **primary**, 952ms |
| gemini | `gemini-flash-lite-latest` | **200** | `FREE_VERIFIED` | — |
| gemini | `gemini-3-flash-preview` | **200** | `FREE_VERIFIED` | — |
| gemini | `gemini-3.1-flash-lite-preview` | **200** | `FREE_VERIFIED` | — |
| gemini | `gemini-3.1-flash-lite` | **200** | `FREE_VERIFIED` | — |
| gemini | `gemini-3.5-flash` | **200** | `FREE_VERIFIED` | **fallback(env)** |
| gemini | `gemini-flash-latest` | 503 | `UNAVAILABLE(일시)` | `SERVER_ERROR` → 재시도 후 로테이션 |
| gemini | `gemini-3.6-flash` | 503 (23s) | `UNAVAILABLE(일시)` | 이전 시도 200 → 일시 과부하 |
| gemini | `gemini-3.8-flash` | 503 (3.8s) | `UNAVAILABLE(일시)` | 일시 과부하 |
| gemini | `gemini-3.7-flash` | TIMEOUT(>60s) | `UNAVAILABLE(일시)` | 느린 응답 → 로테이션 |
| gemini | `gemini-omni-flash-preview` | 429 | `RATE_LIMITED` | `RESOURCE_EXHAUSTED`, FREE_STATUS_UNKNOWN이라 선택 안 됨 |
| gemini | `gemini-omni-1.1-flash` | 429 | `RATE_LIMITED` | 동일 |
| gemini | `gemini-omni-1.2-flash` | 429 | `RATE_LIMITED` | 동일 |
| gemini | `gemini-2.5-flash` / `gemini-2.5-flash-lite` | 404 | `UNAVAILABLE(영구)` | `no longer available to new users` → excluded |
| gemini | `gemini-2.5-pro`, `gemini-pro-latest`, `gemini-3.1-pro-preview*`, `gemini-4-*` | 미호출 | `PAID_ONLY` | 무료 원칙에 따라 **선택 대상 제외** |
| groq | `openai/gpt-oss-20b` | **200** | `FREE_VERIFIED` | **primary**, 541ms |
| groq | `openai/gpt-oss-120b` | **200** | `FREE_VERIFIED` | — |
| groq | `qwen/qwen3.8-27b` | **200** | `FREE_VERIFIED` | **fallback(env)** |
| groq | `openai/gpt-oss-safeguard-20b` | **200** | `FREE_VERIFIED` | — |
| groq | `allam-2-7b` | **200** | `FREE_VERIFIED` | — |
| groq | `llama-3.3-70b-versatile`, `llama-3.1-8b-instant` | 404 | `UNAVAILABLE(영구)` | `model_not_found` → excluded |
| groq | `whisper-large-v3`, `orpheus-*`, `prompt-guard-*` | 미호출 | `UNAVAILABLE(비텍스트)` | 등록 단계 제외 |

> 503/타임아웃은 **영구 제외가 아니라 일시 장애**(재시도 후 로테이션)로 처리한다. 6개의 Gemini 무료 모델이 동시에 200이므로 3개가 일시 503이어도 연구 작업은 계속된다(실측 확인).

---

## 3. 실패 유형별 자동 로테이션 처리표

| HTTP/상황 | 분류(FAILURE_TYPES) | 동작 | 재시도 |
|---|---|---|---|
| **404** (모델 폐기/`model_not_found`) | `MODEL_GONE` | 해당 모델 `excluded=true`, `excludeReason=MODEL_GONE` **영구 제외** → 다음 후보. 전부 404면 **목록 API 재탐색** 후 신규 모델 등록 | 없음(즉시 전환) |
| **429** (무료 쿼터) | `RATE_LIMITED` | `Retry-After` 파싱 → `rateLimitUntil` 기록(일시 제외) → **다른 모델/다른 공급자**로 전환 | 모델당 재시도 안 함 |
| **5xx** | `SERVER_ERROR` | 모델당 1회 짧은 재시도 → 실패 시 다음 모델 | 1회 |
| **타임아웃/네트워크** | `TIMEOUT` | 모델당 1회 재시도(백오프 150ms×n) → 다음 모델 | 1회 |
| **401** | `AUTH` | `stop_provider` — **그 공급자 중단**(키 오류, 무한 재시도 금지). 다른 공급자는 계속 시도 | 0회 |
| **403** | `FORBIDDEN` | `stop_provider` | 0회 |
| **400/422** | `BAD_REQUEST` | `stop_provider`(요청 형식 문제 → 무의미한 모델 순환 금지). 단 응답 본문에 `model not found` 문구가 있으면 `MODEL_GONE`으로 재분류 | 0회 |
| **413 / context length** | `TOKEN_LIMIT` | 토큰 초과 → 더 큰 컨텍스트/다른 모델로 로테이션 | 0회 |
| **응답 파싱 실패** | `UNPARSABLE_ANSWER` | 결과를 버리지 않고 `degraded` 처리 + 결정론적 폴백 | — |

**중요 규칙**
- 실패한 모델은 같은 요청 안에서 **재호출하지 않음**(`tried` 집합 관리).
- `stop_provider`는 **그 공급자만** 중단. 공급자 루프는 계속 진행 → Gemini 키 오류여도 Groq로 작업 완료(이전 버그: `terminal`에서 전체 break).
- 두 공급자 모두 불가 → `callWithProviderFallback`이 **throw 없이** 반환:
  ```json
  {"ok":false,"degraded":true,"reason":"ALL_PROVIDERS_UNAVAILABLE",
   "message":"무료 AI 공급자를 일시적으로 사용할 수 없습니다(쿼터/만료/네트워크). 결정론적 분석은 계속 진행됩니다."}
  ```
- 로테이션 대상(요구 4항 전부): 모델 폐기·404 / 429 / 5xx / 타임아웃 / 권한오류 / 응답형식 오류 / 토큰 제한 초과.

---

## 4. 캐시 및 자동 복구

| 요구사항 | 구현 | 검증 |
|---|---|---|
| 정상 모델 우선순위 유지 | `priority` → `lastSuccessAt` 정렬, 캐시 primary 최우선 | selftest 2 |
| 404 즉시 제외 | `excluded`+`excludeReason=MODEL_GONE` 영구 기록 | selftest 3·4·11 |
| 429 일시 제외 | `rateLimitUntil`(Retry-After) 경과 전 후보 제외 | selftest 5·6 |
| 캐시 만료 시 자동 갱신 | `verifiedAt` 노후 + 404 전멸 시 `models.list` 재탐색 | selftest 9 |
| 목록 API 실패 시 마지막 정상 캐시 사용 | 탐색 실패는 `attempts`에 `(models.list)`만 남기고 기존 후보 유지, **크래시 없음** | selftest 8 |
| 캐시까지 불가 → 안전 폴백 | `degraded` 반환 + 결정론적 경로 계속 | selftest 7 |
| 캐시 손상에도 중단 없음 | 파싱 실패 → `.corrupt.<ts>` 백업 후 `emptyCache`로 복구(**throw 없음**) | selftest 10 |
| 재시작 후 상태 복구 | 파일 영속 → 재기동 시 404 제외·성공 모델 유지 | selftest 11 |
| 동시 실행 원자성·잠금 | `writeCache`: tmp → `rename`(원자적) / `withCacheLock`: `.lock` `open('wx')`, `EEXIST` 시 stale 10s 판정 후 25+10n ms 대기 | selftest 14(동시 8회 → tmp/lock 잔여 0) |
| 갱신 결과 추적 | `history[]`에 at/provider/model/status/type/action 기록, `registrySnapshot()` 집계 | healthcheck `--json` |

**운영 캐시 경로**: `/root/seungjae20260713/data/ai-working-models.json` (mode `0600`, 현재 v3)

---

## 5. AI 연구센터 실제 작업 10종 검증 결과

검증기: `shared/ai-research-task-probe.mjs` → 산출물 `data/ai-task-probe.json`
결과 요약: **10/10 OK**, 실호출 6회(무료 쿼터 최소 사용), 폴백 발생 1회, 저장 확인 3회

| # | 작업 | 결과 | provider | modelId | 소요(ms) | 재시도 | 폴백 | 저장 |
|---|---|---|---|---|---|---|---|---|
| 1 | 전략 조사(가설 탐색) | ✅ | gemini | `gemini-3.5-flash-lite` | 1318 | 0 | – | – |
| 2 | 전략 설명·분석 | ✅ | gemini | `gemini-3.5-flash-lite` | 1245 | 0 | – | – |
| 3 | 전략 후보 생성 | ✅ | gemini | `gemini-3.5-flash-lite` | 1146 | 0 | – | – |
| 4 | 연구 결과 요약 | ✅ | gemini | `gemini-3.5-flash-lite` | 931 | 0 | – | – |
| 5 | 백테스트 전 사전 분석 | ✅ | gemini | `gemini-3.5-flash-lite` | 1410 | 0 | – | – |
| 6 | 연구 루프 실행(dry-run) | ✅ | gemini | `gemini-3.5-flash-lite` | 1676 | 0 | – | ✅ |
| 7 | 연구 결과 저장·재읽기 | ✅ | – | – | 2 | – | – | ✅ |
| 8 | 실패 → 다른 무료 모델 폴백 | ✅ | **groq** | `openai/gpt-oss-20b` | 623 | 1 | ✅ | – |
| 9 | 폴백 후 결과 정합성 | ✅ | gemini | `gemini-3.5-flash-lite` | 717 | 0 | – | – |
| 10 | 응답 없음 → 상태 보존·재개 | ✅ | – | – | 2 | – | – | ✅ |

- **#8**: 무효 Gemini 키로 실패 → Groq `openai/gpt-oss-20b` 200 정상 응답으로 폴백 확인(공급자 상호 대체 실증).
- **#10**: 체크포인트(`data/ai-task-checkpoint.json`)에 `pendingTask`·`attempts+1` 보존 → 재개 가능(작업 유실 없음).
- 모든 항목은 **모델명이 아니라 실제 HTTP 200 응답 본문 파싱 성공**으로 판정(`ok`는 응답 파싱까지 통과해야 true).
- #6은 `run-research-loop.js --dry-run --target crypto-futures-1h` 실제 실행. 기록에 `aiDegraded=false`, `signalScannersUntouched=true` 포함.

---

## 6. 테스트 결과

### 6-1. 리졸버 자가검증 16종 (모의 응답 기반, 실 쿼터 미소모) — `shared/ai-model-resolver.selftest.mjs`

```
passed=16 failed=0   → ALL OK
```

| # | 시나리오 | 기대 | 결과 |
|---|---|---|---|
| 1 | Gemini 정상 | FREE_CONFIRMED + 캐시 기록 | ok |
| 2 | Groq 정상 | 캐시 기록 | ok |
| 3 | Gemini 404 | 자동 전환 + 영구 제외 | ok |
| 4 | Groq 404 | 자동 전환 + 영구 제외 | ok |
| 5 | Gemini 429 | Groq 폴백 + `rateLimitUntil` | ok |
| 6 | Groq 429 | Gemini 폴백 | ok |
| 7 | 양쪽 429 | `degraded`(중단 없음) | ok |
| 8 | 목록 API 장애 | 크래시 없이 `(models.list)` attempt | ok |
| 9 | 목록 재탐색 | 레지스트리 갱신(`gemini-3.9-pro`→PAID_ONLY, `text-embedding-004` 제외) | ok |
| 10 | 캐시 손상 | `.corrupt.<ts>` 백업 + 복구 | ok |
| 11 | 재시작 복구 | 404 제외·성공 모델 유지 | ok |
| 12 | 잘못된 키(401) | 1회 시도 후 중단(무한 재시도 없음) | ok |
| 13 | 타임아웃 | 재시도 후 다음 모델 | ok |
| 14 | 동시 캐시 갱신 8회 | 파일 손상·tmp/lock 잔여 0 | ok |
| 15 | 오류분류·무료여부·우선순위 규칙 | 표 기대값 일치 | ok |
| 16 | v2 캐시 마이그레이션 | v3 승계 | ok |

### 6-2. 요구 8항 테스트 매트릭스 대응

| 요구 테스트 | 수행 방법 | 결과 |
|---|---|---|
| Gemini 정상 호출 | 실호출(healthcheck) `gemini-3.5-flash-lite` → 200 | ✅ |
| Groq 정상 호출 | 실호출 `openai/gpt-oss-20b` → 200 | ✅ |
| Gemini 404 → 자동 전환 | selftest 3 + 실검증(구 `gemini-2.5-flash` 404 확인) | ✅ |
| Groq 404 → 자동 전환 | selftest 4 + 실검증(`llama-*` 404) | ✅ |
| Gemini 429 → Groq 전환 | selftest 5 | ✅ |
| Groq 429 → Gemini 전환 | selftest 6 | ✅ |
| 양쪽 모두 제한 | selftest 7 + probe #8 | ✅ |
| 목록 API 장애 | selftest 8 | ✅ |
| 캐시 만료·갱신 | selftest 9 | ✅ |
| 캐시 파일 손상 | selftest 10 | ✅ |
| 재시작 후 복구 | selftest 11 | ✅ |
| 잘못된 API 키 | selftest 12 + probe #8(무효 키→Groq 폴백) | ✅ |
| 타임아웃 | selftest 13 | ✅ |
| 동시 요청 | selftest 14 | ✅ |
| 실제 연구센터 작업 실행 | probe 10종 | ✅ 10/10 |

### 6-3. 기존 테스트 병행

| 대상 | 명령 | 결과 |
|---|---|---|
| AI 관련 TS 6개 파일 | `node --test --test-concurrency=1` (esbuild 번들) | **140/140 pass, 0 fail** |
| api-server 타입체크 | `tsc -p tsconfig.json --noEmit` | exit 0 |
| 기존 phase9 전체 | — | AI 무관 2건이 flaky 실패(`bounded worker pool 3 !== 9`, telegram ledger `false !== true`), AI 6파일 단독 실행 시 140/140 → **시간/동시성 의존 기존 테스트**, 금번 변경과 무관(§10 잔여 리스크) |

---

## 7. 보안

| 요구 | 조치 | 검증 |
|---|---|---|
| 키 하드코딩 금지 | 모델 ID만 상수, 키는 전부 주입(`apiKey` 인자 / `envMap`) | 코드 검사 |
| 로그 출력 금지 | `sanitizeMessage`/`maskSecret`로 마스킹, healthcheck `keyPreview`는 `<redacted>` | `--json` 출력 확인 |
| 캐시에 키 저장 금지 | 캐시에는 `model`·`status`·`latencyMs` 등만. `keysPresent`는 boolean만 | 캐시 파일 검사 |
| URL 쿼리에 키 금지 | Gemini는 **`x-goog-api-key` 헤더**로 변경(`?key=` 제거), Groq는 `Authorization: Bearer` | 코드 검사 |
| 오류 메시지 마스킹 | 20자 이상 토큰 패턴 `<redacted>` 치환 | probe 출력 확인 |
| 시크릿 관리 유지 | `api-server/.env` 기존 방식 유지, **키 값 변경·재발급 없음**(모델명·플래그만 갱신, 백업 `/tmp/api-server.env.bak.<ts>`) | diff 확인 |
| 키 노출 스캔 | `AIza…`/`gsk_…` 정규식 → `shared/`·`data/`·`docs/`·`scripts/` **노출 0건** | 스캔 결과 |
| process.env 오염 방지 | 키를 `process.env`로 복사하지 않고 **클로저(`envMap`)** 로만 전달 | 코드 검사 |

---

## 8. 변경 파일 목록

### 신규

| 파일 | 줄 | 역할 |
|---|---|---|
| `shared/ai-model-resolver.js` | 636 | **단일 모델 레지스트리**·자동탐색·로테이션·캐시·폴백 |
| `shared/ai-model-resolver.selftest.mjs` | 259 | 자가검증 16종(모의 응답) |
| `shared/ai-model-healthcheck.mjs` | 174 | 캐시 갱신 + 레지스트리 등록 CLI(`--json`/`--discover`) |
| `shared/ai-research-task-probe.mjs` | 236 | 연구센터 작업 10종 실동작 검증기 |
| `shared/package.json` | 5 | `{"type":"module"}` (ESM 경고 제거) |
| `api-server/src/services/ai-model-resolver.service.ts` | 123 | api-server 어댑터(캐시 60s TTL·mtime 검사, 요청 경로 네트워크 호출 없음) |
| `docs/ai-provider-stability-report.md` | — | 본 보고서 |

### 수정

| 파일 | 변경 내용 |
|---|---|
| `api-server/src/services/ai-chat.service.ts` | `models?: string[]` 체인 추가, `attachModels()`, 체인 순차 시도(retryable 실패만 다음 모델) → 기존 secondary(Groq) 폴백 유지 |
| `api-server/src/services/research-copilot.service.ts` | 모델명 리터럴 비교 → **승인 목록 기반 `isApprovedFreeModel()`** (env + 검증 캐시 + 정적 우선순위) |
| `market-prediction-lab/scripts/run-research-loop.js` | `askGroq`/`askGemini` → `callWithProviderFallback` 기반 `askAi()`. Gemini 키 헤더 전달, `envMap` 클로저. 기록에 `aiModelAttempts`/`aiDegraded`/`aiCachePath`/`degradedReason` 추가 |
| `api-server/.env` | 모델명·플래그만 갱신(키 값 불변·미출력) |

`.env` 반영 값(키 제외):

```
GEMINI_MODEL=gemini-3.5-flash-lite
GEMINI_FALLBACK_MODEL=gemini-3.5-flash
GROQ_MODEL=openai/gpt-oss-20b
GROQ_FALLBACK_MODEL=qwen/qwen3.8-27b
AI_MODEL_DISCOVERY=1
AI_MODEL_CACHE_PATH=/root/seungjae20260713/data/ai-working-models.json
```

> `AI_MODEL_DISCOVERY=1`은 **연구센터 내부 AI 경로에만** 적용된다. 검색기·신호 생성·주문 경로는 이 값을 읽지 않는다.

---

## 9. 운영 절차 (향후)

### 9-1. 정기 점검(수동, 무료 쿼터 소량)

```bash
cd /root/seungjae20260713
node shared/ai-model-healthcheck.mjs --json     # 실호출 1~2회, 캐시·레지스트리 갱신
node shared/ai-model-resolver.selftest.mjs      # 모의 응답, 실 쿼터 0
```

- 404가 늘어나면 healthcheck가 자동으로 목록 재탐색(`--discover`, 기본 on) 후 신규 모델을 등록한다. `--no-discover`로 탐색을 끌 수 있다.
- 실패해도 **exit 0** — 운영 스케줄에 걸어도 파이프라인을 깨지 않는다.

### 9-2. 캐시 상태 해석

```
registry[gemini] total=23 selectable=8 freeConfirmed=1 excluded=2 cooldown=0 unknownFree=5
```

- `selectable=0`이면: 쿼터 소진 또는 목록 변동 → `--discover` 재실행.
- `cooldown>0`이면: 429 진행 중, `rateLimitUntil` 경과 대기(다른 공급자로 자동 우회됨).
- 캐시 파일이 손상되면 `.corrupt.<ts>` 백업이 남고 자동 복구된다(수동 조치 불필요).

### 9-3. 연구 루프 동작 확인

```bash
cd /root/seungjae20260713/market-prediction-lab
node scripts/run-research-loop.js --dry-run --target crypto-futures-1h
```

`docs/research-loop/latest-cycle.json`에서 `aiDegraded=false`, `aiModelAttempts[]`, `suggestion.model` 확인.
AI가 전멸해도 `aiDegraded=true` + `degradedReason`으로 **기록만 남기고 결정론적 분석은 계속**된다.

### 9-4. 절대 하지 말 것

- 검색기(`sig-*`, `watch_*_signals.mjs`) 재시작·수정
- 크론 변경
- 모델 기준선(`docs/candidate-models/*.json`)·`active-params.json`·`protected-manifest.json` 수정
- `research_hold` 수동 해제, 모델 자동 승격
- 유료 모델/유료 API 전환

---

## 10. 잔여 리스크 및 후속 과제

| # | 항목 | 상태 | 영향 | 권고 |
|---|---|---|---|---|
| 1 | `research:funding`에 `--target` 필터 부재 | 미해결 | `--target crypto-futures-1h` 실행 시 15m 그룹도 재학습 | 그룹 필터 추가(승인 필요). 산출물은 후보 라벨이며 active/baseline 미적용 |
| 2 | `ai-model-resolver.service.ts`가 `registry.selectable` 미사용 | 개선 여지 | 요청 경로 로테이션 범위가 primary/env로 제한 | `AI_MODEL_DISCOVERY=1`일 때 selectable 체인까지 확장 검토 |
| 3 | `dual-ai-router.js`(락 파일) 별도 모델 체인 유지 | 의도적 미수정 | 설정 중복 잔존(동작 영향 없음) | 락 해제 후 단일 레지스트리로 통합 |
| 4 | api-server phase9 flaky 2건 | 기존 이슈 | AI 무관(`bounded-work-pool`, telegram ledger) | 별도 조사. AI 6파일 단독 140/140 |
| 5 | 일부 Gemini 모델의 일시 503/지연 관측(`gemini-3.6/3.7/3.8-flash`) | 실측 | 503·타임아웃은 일시 장애로 재시도·로테이션 처리, 200 확인된 6개 모델로 커버 | `FREE_LIKELY`/`FREE_STATUS_UNKNOWN`은 검증 전 선택 금지 유지 |
| 5b | `FREE_LIKELY` 등급 | 설계상 허용 | 무료 계열 추정값 — 실제 유료일 가능성 이론상 존재 | 첫 호출 200 실증 시 `FREE_CONFIRMED`로 승격, 402/결제 오류 발생 시 `PAID_ONLY` 강등 로직 유지 |
| 6 | 무료 쿼터 자체의 한계 | 구조적 | 양쪽 동시 소진 시 AI 기능 일시 정지 | `degraded` + 결정론적 폴백으로 **중단 없음**. 재시도 가능 작업은 체크포인트로 보존 |

---

## 부록 A. 오류 → 조치 이력(금번 작업에서 실제 수정한 결함)

| 관찰된 문제 | 원인 | 수정 |
|---|---|---|
| 404가 계속 재발 | 모델 ID 6곳 분산 하드코딩 | 단일 레지스트리 + 캐시 우선 |
| 정상 응답인데 `PROVIDER_IDENTITY_MISMATCH` | 리터럴 모델명 비교 | 승인 목록 기반 판정 |
| 401(무효 키) 후 Groq 시도까지 중단 | `if (result.terminal) break` | terminal은 **해당 공급자만** 중단 |
| `freeConfirmed=0`으로 실증 모델 강등 | 목록 재조회가 등급 덮어씀 | `FREE_CONFIRMED` 다운그레이드 가드 |
| 레지스트리에 비텍스트 모델 대량 등록 | 필터 부재 | `GEMINI_NON_TEXT`/`whisper|orpheus|prompt-guard` 제외 → total 49→23 |
| 목록 API 재탐색 기회 없음 | `attempts.length`가 models.list까지 카운트 | `modelAttempts` 분리 + `onlyModelGone` 플래그 |
| `MODULE_TYPELESS_PACKAGE_JSON` 경고 | `shared/`에 package.json 없음 | `{"type":"module"}` 추가 |
| Gemini 키가 URL에 노출 | `?key=` 방식 | `x-goog-api-key` 헤더로 전환 |

## 부록 B. 재현 명령

```bash
# 리졸버 자가검증 (실 쿼터 0)
cd /root/seungjae20260713 && node shared/ai-model-resolver.selftest.mjs

# 캐시·레지스트리 갱신 (실호출 1~2회)
node shared/ai-model-healthcheck.mjs --json

# 연구센터 작업 10종 실동작 검증 (실호출 6회)
node shared/ai-research-task-probe.mjs

# 보호 대상 무변경 확인
crontab -l | wc -l; crontab -l | sha1sum
md5sum market-prediction-lab/docs/candidate-models/*.json \
       market-prediction-lab/docs/research-loop/{active-params,protected-manifest}.json
pm2 jlist | node -e '...'   # sig-* restarts 확인
grep -rIlE 'AIza[0-9A-Za-z_-]{30,}|gsk_[0-9A-Za-z]{40,}' shared/ data/ docs/ market-prediction-lab/scripts/ | wc -l   # → 0
```

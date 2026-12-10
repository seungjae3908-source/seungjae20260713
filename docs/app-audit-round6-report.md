# 전체 앱 완성 프로젝트 — 6차 자율 실행 사이클 보고서 (E2E-SIGNAL-TO-ALERT)

- 작성 시각: 2026-12-02 20:30 (KST)
- 저장소: `/root/seungjae20260713` · HEAD `1c9124231`
- 금지 조건 준수: 배포 0 / PM2 재시작 0 / main 병합·push 0 / 실계좌 주문 0 / `executionAuthority=NONE`
- 보호 대상 무변경: `sig-*`, `watch_*.mjs`, 크론 42줄, BTC Grid 데몬, Holdout 봉인

---

## 1. 신호 → 알림 경로 점검 (단계별)

| 단계 | 구현 | 검증 결과 |
| --- | --- | --- |
| 1. 수집·신호 생성 | `SIGNAL_INTELLIGENCE_URL`(**loopback only**, 그 외 `UNSAFE_ENDPOINT`) | 정상 |
| 2. 검증·중복 제거 | 12-lane coverage, `serviceSha` 일치, `executionAuthority=NONE`, `sourceAsOf` 미래/역전/NaN 차단, `episodeKey`(불변) + 14일 윈도 + legacy dedupe | 정상 |
| 3. 이벤트 생성 ≠ 전달 성공 | 전송 **전** `markUnconfirmed` 예약 → `classifyTelegramSubscriberSend` 로 `ACCEPTED / KNOWN_NO_SEND / UNCONFIRMED` 분리 | 정상(기존 설계 확인) |
| 4. 이력·UI | 원장(tombstone) → 알림 이력 API → `/alerts` (5차에서 0 vs 미확인 구분 보완) | 정상 |

### 이미 올바르게 방어되어 있던 것(재작성하지 않음)
- **이벤트 생성만으로 성공 처리 금지**: 전송 전 UNKNOWN 예약, Bot API 수신 확인(`receipt`)이 있어야만 `mark(delivered)`.
- **재시작 중복 방지**: 모호한 결과(DUPLICATE/UNCONFIRMED)는 tombstone 유지 → 재시작 후 자동 재전송하지 않음(기존 테스트 `MUST_NOT_RESEND_AMBIGUOUS_POST`).
- **불량 시각/데이터 차단**: `at > now+5s`, `at >= sourceExpiresAt`, 비정규 ISO, `NaN` 시각 거부.
- **ledger 손상·심볼릭 링크**: `LEDGER_UNREADABLE` 로 전송 억제, 원본 파일 보존.
- **테스트 알림 격리**: `telegram-test-message.service.ts` 는 delivery ledger(state path)에 접근하지 않음(소스 확인).
- **실패를 성공으로 위장 금지**: 400/401/403/404/409/410/422/429 → `KNOWN_NO_SEND`(delivered 증가 없음).

---

## 2. 실제 수정 (2건)

### 2.1 [결함] 인증/권한 만료 시 배치가 멈추지 않음

- 문제: Bot API가 `TELEGRAM_HTTP_401/403` 을 돌려줘도 이벤트마다 계속 전송을 시도했다. 이벤트가 최대 10,000건이면 **같은 401 을 1만 번 반복**하며 배치를 소진하고, 로그·레이트리밋만 소모한다.
- 수정: `telegramBatchAbortReason(result)` 추가
  - `NOT_CONFIGURED` → `NOT_CONFIGURED`
  - `TELEGRAM_HTTP_401|403` → `AUTH_REJECTED`
  - 그 외(500, API_REJECTED 등) → `null`(계속 시도)
  - `runOnce` 는 중단 사유가 있으면 `break` 하고 `result.stoppedReason` 에 기록. 현재 이벤트의 tombstone 은 정상 절차대로 release.
- 효과: 인증 만료 시 **1회 시도 후 안전 중단**, 복구(토큰 교체) 후 다음 tick 에서 재개.

### 2.2 [누락] 실패 원인 구분 불가

- 문제: `episodeKey` 없음 / `dedupeKey` 없음이 각각 `failed` / `skipped` 카운트에만 뭉개져, "왜 전달되지 않았는지" 를 상태로 알 수 없었다.
- 수정: `invalidEpisodes`, `missingDedupeKey` 카운터 추가 + 런타임 health(`lastStoppedReason`, `lastInvalidEpisodes`, `lastMissingDedupeKey`)와 tick 로그에 노출.

---

## 3. 필수 시나리오 점검표

| 시나리오 | 기대 | 결과 |
| --- | --- | --- |
| 신호 생성 실패 시 원인 기록 | 상태 코드 구분 | `HTTP_503/HTTP_ERROR/INVALID_RESPONSE/TIMEOUT/UNSAFE_ENDPOINT/LEDGER_UNREADABLE/SOURCE_DATA_BLOCKED` + 신규 카운터 |
| 중복 신호 | 알림 0건 | `episodeKey` + 14일 윈도 dedupe, 재시작 후에도 유지 |
| 전달 실패 | 재시도 + 실패 기록, 성공 위장 금지 | 500 → 다음 이벤트 계속/`failed++`; 401/403 → 중단/`failed++`/`delivered` 불변 |
| 전달 지연 | 지연 상태 표시 | `UNCONFIRMED` tombstone 유지(자동 재전송 금지) |
| 인증/권한 만료 | 안전 중단 | **이번에 수정** — `AUTH_REJECTED` 1회 후 break |
| 재시작 복구 | 중복 전달 0 | 기존 테스트로 확인 |
| 미래/역전/NaN 시각 | 알림 생성 차단 | `sourceAsOf`·`generatedAt`·현재시각 NaN 모두 차단 |
| 테스트 vs 실제 알림 격리 | 이력 오염 0 | 별도 모듈, ledger 접근 0 |

---

## 4. 실행 검증

| 검증 | 명령 | 결과 |
| --- | --- | --- |
| 백엔드 타입체크 | `cd api-server && npx tsc -p tsconfig.json --noEmit` | **PASS** |
| 신호→알림 테스트 | `npx tsx --test src/services/telegram-v3-current-source.service.test.ts` | **25 / 25 PASS** (기존 20 + 신규 5) |
| 백엔드 단위 전체 | `node ./test.mjs unit` | **2787 / 2787 PASS** (6차 신규 25 포함) |
| 프론트 단위(회귀) | `npx tsx --test src/lib/*.test.ts` | **373 / 373 PASS** (6차 프론트 무변경) |

신규 테스트 5건: 401/403 배치 중단, NOT_CONFIGURED 중단, 500 비중단, 분류 6케이스, 현재시각 NaN 차단.
증거: `tools/app-audit/out/verification-round6.json`

---

## 5. 인벤토리·큐

- `auditRound: 6`, `audit6`(경로 단계·발견 7건·테스트·완료·다음 선택) 반영
- 큐 **22건** (DONE 9 / OPEN 7 / BLOCKED 6), `E2E-SIGNAL-TO-ALERT` → **DONE**
- **7차 자동 선택**: `node tools/app-audit/next-task.mjs` → **`E2E-PAPER-LEDGER-CONSISTENCY`**

---

## 6. BLOCKED 유지

인증 세션 200 스키마(111건)·모바일/PC 실화면·`E2E-AUTHENTICATED-USER-FLOW`·P0 deploySha `6308c81d…`·루프 스케줄러 배포·Stage 6/Holdout·`run-research-loop.js` 해시 — 사유와 함께 유지.

---

## 7. 보호 대상 무결성 (6차 전후)

| 대상 | 실측 | 판정 |
| --- | --- | --- |
| `crypto-futures-15m-funding-v2.json` | `923103039780…` | 동일 |
| `derivatives-suite-result.json` | `c63bc2256862…` | 동일 |
| `protected-manifest.json` | `de7a7335cbdc…` | 동일 |
| `FROZEN.sha256` | `e9417a2f5a33…` | 동일 |
| crontab | 42줄 / `d4fb761517bd…` | 동일 |
| BTC Grid 데몬 | PID 4022323 생존 | 동일 |
| Stage 2~5 `SHA256SUMS` | 42/42 OK | 동일 |
| 15m Virgin Holdout / 1H research_hold | 열람·변경 0건 | 유지 |
| PM2 / health | 26 online / 200 | 동일 |

---

## 8. 변경 파일 (6차)

- `api-server/src/services/signal-intelligence-telegram-subscriber.service.ts` — 배치 중단 규칙·원인 카운터·health 노출
- `api-server/src/services/telegram-v3-current-source.service.test.ts` — 신규 5건
- `api-server/test.mjs` — 해당 테스트를 unit 그룹에 등록
- `tools/app-audit/out/verification-round6.json`
- `tools/app-audit/build-next-queue.mjs`, `docs/app-audit-inventory.json`, `docs/app-audit-next-queue.json`
- `docs/app-audit-round6-report.md` (본 문서)

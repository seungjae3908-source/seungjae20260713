# 28차 자율 실행 사이클 보고 — P3-SIGNAL-EVAL-WIDE-WINDOW-SLOT-COUNTING

- 완료 시각: 2026-12-03
- 선행: 26차 슬롯 분모 → 27차 표본 상태 → 28차 광폭 구간 산술 슬롯 계수
- 별도 Stage 신설 없음 · 15~27차 계약 유지 · 최소 수정

---

## 1. 구조: 슬롯을 '배열'이 아니라 '개수+소속 판정'으로

| 요소 | 내용 |
|---|---|
| `SlotSchedule` | `{ slotCount, counting, isExpectedSlot(ms), unavailableReason }` |
| `continuousSlotSchedule` | 24시간 시장. `kMin/kMax` **산술 계산**으로 슬롯 수 산출 → 구간이 아무리 넓어도 배열을 만들지 않는다(메모리 O(1)) |
| `calendarSlotSchedule` | 주식 시장. 기존 `expectedSlotStarts`(세션·휴장·조기폐장)를 그대로 사용. **400일 초과는 `CALENDAR_WINDOW_TOO_WIDE`**(기존 구현은 조용히 절단될 수 있었다) |
| `tradableBarRatioFromSchedule` | 분모가 확정되지 않으면 `denominatorSlots = null`, `missingSlots = null` — **0으로 대체하지 않는다** |
| `tradableBarRatioOf` | 기존 배열 API는 `ENUMERATED` schedule로 위임(하위 호환) |

## 2. 경계 동작 (실측)

| 슬롯 | 결과 |
|---|---|
| 1,999 | `ratio` 계산(0.0005), `slotCounting=ARITHMETIC`, missing 1998 |
| 2,000 | **상한 포함 정상 계산**(0.0005) |
| 2,001 | `ratio=null` + `EVALUATION_WINDOW_TOO_WIDE`, **denominator 2001·분자 보존**, `slotCounting=ARITHMETIC` |
| 0 | `ratio=null` + `NO_EXPECTED_SLOTS`, denominator 0 |
| 35,040 (1년) | 산술 계수, **elapsedMs 0**, ratio null(정책상 상한 초과), 수치 보존 |

## 3. 시장별 시간 격자

- 24시간(CRYPTO): 연속 격자. 관측 위상(offset)을 산술로 맞춰 위상 차이를 전면 결측으로 오판하지 않음(7분 위상 테스트).
- 주식(NASDAQ/NYSE): 세션 슬롯만 계수 — 2일 창에서 **25 슬롯**(24시간 격자면 96). 야간·휴장은 결측이 아니다.
- 합성 봉·보간 없음. `evaluatedAt` 이후 봉은 `droppedUnclosed`/`futureOrUnclosedBars`로 분모·분자에서 제외(look-ahead 0).
- 달력 정보가 닿지 않는 구간은 여전히 `UNVERIFIED_MISSING`/`CALENDAR_WINDOW_TOO_WIDE`로 남긴다.

## 4. 수정 내역

| 파일 | 변경 |
|---|---|
| `api-server/src/services/scanner-post-bars.service.ts` | `SlotSchedule`·`continuousSlotSchedule`·`calendarSlotSchedule`·`tradableBarRatioFromSchedule` 추가, `tradableBarRatioOf` 위임화, `TradableBarRatio`에 `slotCounting`·`CALENDAR_WINDOW_TOO_WIDE`·nullable 분모/결측, normalize가 schedule 사용(배열 생성 제거), `ratioDiagnosticsOf` null 처리 |
| `api-server/test.mjs` | 신규 테스트 groups.unit 등록 |

`PersistentSignalOutcome` 20키·26/27차 계약·원장·3단계 판정은 무변경.

## 5. 실측 probe (실 Bitget 80봉 + 18차 replay)

- 30일 광폭 창에 실제 80봉을 넣음 → denominator **2,960**, `positive 78 / zero 2`, ratio `null`(상한 초과) — **분류 수치는 보존**.
- 경계 4종 전부 계약대로, 1년 창 elapsedMs 0.
- 18차 보존: **matched 11 / mismatched 0 / notReplayed 0**, 재실행 저장 Outcome 바이트 동일(12/12).
- checks **10/10 true**.

## 6. 테스트·타입체크·빌드

| 항목 | 결과 |
|---|---|
| 신규 `scanner-wide-window-slot-counting.test.ts` | **12/12 PASS** |
| 백엔드 `tsc --noEmit` / unit | **0 errors** / **2985/2985 PASS (fail 0)** |
| 프론트 `tsc --noEmit` / unit / build | **0 errors** / **397/397 PASS** / **vite build PASS** |

## 7. 보호 대상 전후 무결성 (동일)

HEAD `1c9124231` · branch `agent/research-ui-markets-20261202` · crontab 42줄 `d4fb7615…` · PID 4022323 생존 · 스캐너 `e2194b3f8239…` 무변경 · Stage2 **42/42 OK** · PM2 **26 online** · healthz **200** · bridge-sync 구 코드 유지 · 재시작/배포/병합/push **미수행** · FROZEN.sha256 **확인 불가** · BLOCKED 7건·승인 대기 유지.

## 8. 인벤토리·큐·29차

- `auditRound='round28'` + `audit28`, `verification-round28.json`
- 큐: WIDE-WINDOW-SLOT-COUNTING **DONE(completedRound 28)**, 신규 OPEN **P3-SIGNAL-EVAL-GRANULARITY-ISOLATION**
- counts: **total 40 / open 2 / done 31 / blocked 7**
- `next-task.mjs` → **P3-SIGNAL-EVAL-GRANULARITY-ISOLATION** (OPEN, approvalRequired=false) — 사후 평가 모듈에 국한되지 않는 큐 기준

## 9. 정직 고지

- 2,001 슬롯 이상은 정책상 `ratio=null`이며, 슬롯 수를 안다고 해서 비율을 표시하지는 않는다(임계값 정책 미확정).
- 달력 400일 초과 구간은 분모 불명(null) — 장기 백필 설계는 별도 과제.
- 실 표본은 MEMEUSDT 15m 80봉과 18차 replay 12건뿐이다.
- 슬롯 계수 모듈은 스케줄러·라우트·DB에 미연결이며, 슬롯 수·비율로 승률·수익성·통계적 유의성을 주장하지 않는다.
- KRX 달력 CURATED, 실 관측 2026-12-01~03, Virgin Holdout 미개봉·1H research_hold 유지, 전체 앱은 여전히 미완성이다.

# 25차 자율 실행 사이클 보고 — P3-SIGNAL-EVAL-ZERO-VOLUME-BAR-HANDLING

- 완료 시각: 2026-12-03
- 선행: 24차 P3-SIGNAL-EVAL-NO-TRADE-EVIDENCE (거래량 0/null/미제공 분리, NO_TRADE/MISSING 분리)
- 이번 과제: 0 거래(ZERO) 봉의 OHLC를 손절/목표 도달 판정에 그대로 쓰지 않고, 거래량 근거를 평가 경로에 연결
- 별도 Stage 신설 없음 · 15~24차 계약 유지 · 최소 수정

---

## 1. ZERO 봉 Outcome 판정 규칙

| 봉 상태 | 판정 규칙 | 근거 |
|---|---|---|
| `POSITIVE` + 유효 OHLC | 15차 사후 Outcome 규칙 그대로 | 실제 거래가 있었던 가격 |
| `ZERO` (명시적 0 거래) | 목표/손절 **접촉을 기록만** 하고 WIN/LOSS·MFE/MAE·평가 종가에서 제외 → 결정적 히트가 없으면 **EXPIRED(미결)** | 가격은 있으나 체결 증거가 없다 |
| `NULL` (명시적 null) | 확정 근거로 쓰지 않고 `unverifiedVolumeBarsSkipped`로 분리. 무거래로 간주하지 않는다 | 데이터 불확실 |
| `MISSING` (필드 미제공) | 15차 OHLC 계약 유지(기존 호출자·픽스처와 동일). `volumeEvidence.missingField`로만 계수 | 필드 부재는 '거래 없음'의 증거가 아니다 |
| `volumeState` 없음(구 호출자) | `volumeStatePolicy='NO_VOLUME_EVIDENCE'`, 기존 동작과 동일 | 하위 호환 |

핵심 처리:

- `ZERO` 봉이 목표/손절을 동시에 건드려도 `conservativeIntrabarConflict`를 만들지 않는다(체결 불가 가격으로 '동시 도달' 단정 금지).
- 비확정(ZERO/NULL) 봉이 **반대편 배리어**를 건드린 뒤 다른 봉이 결정적 히트를 내면 `targetBeforeStop = null` (`untradableOppositeBarrierTouch`). 같은 봉 동시 도달의 기존 null 규칙은 그대로다.
- ZERO 이후에는 후속 봉을 **timestamp 오름차순**으로 계속 평가한다(`barsEvaluatedAfterUntradable`). `evaluatedAt` 이후 봉은 `rejectedFutureBars`로 차단 — 기간 건너뜀·미래 봉 참조 없음.
- 마지막 봉이 비확정이면 그 종가를 평가 종가로 쓰지 않고 직전 거래 가능 봉 종가를 쓴다.

## 2. 증거 노출 (스키마 불변)

`PersistentSignalOutcome`에 필드를 추가하면 18차 저장 Outcome 바이트 비교가 깨지므로 **20개 키 스키마를 그대로 두고**, `buildScannerSignalOutcomeWithEvidence()`가 돌려주는 `volumeEvidence`를 배치 `item.reasons`로 노출한다.

- `ZERO_VOLUME_BAR_TOUCH_SKIPPED`
- `UNVERIFIED_VOLUME_BAR_SKIPPED`
- `TARGET_BEFORE_STOP_UNKNOWN_VOLUME_ORDER`

`normalizePostSignalBars()`가 평가용 bar에 `volumeState`를 보존한다(24차 `volumeEvidence`와 동일 원천).

## 3. 수정 내역 (실결함/누락만)

| 파일 | 변경 |
|---|---|
| `api-server/src/services/signal-performance-learning.service.ts` | `SignalOutcomeBar.volumeState`(선택), `SignalOutcomeUntradableTouch`, 판정 루프의 ZERO/NULL 스킵·접촉 기록, `decisiveVolumeState`, `barsEvaluatedAfterUntradable`, `untradableOppositeBarrierTouch`, `volumeStatePolicy`, 평가 종가 선택 보정 |
| `api-server/src/services/scanner-post-bars.service.ts` | 평가용 bar에 `volumeState: volumeStateOf(...)` 보존(1줄) |
| `api-server/src/services/scanner-natural-signal.service.ts` | `buildScannerSignalOutcomeWithEvidence()` 추가(기존 함수는 위임), `targetBeforeStop`에 비확정 반대편 접촉 반영 |
| `api-server/src/services/scanner-signal-outcome-batch.service.ts` | `volumeEvidence.reasonCodes`를 item `reasons`로 전달(3개 분기) |
| `api-server/test.mjs` | 신규 테스트 groups.unit 등록 |

기존 `barHash`·`volumeEvidenceHash`·원장·3단계 연속성·항등식 로직은 변경하지 않았다.

## 4. 실측 probe (읽기 전용)

`tools/app-audit/out/probe-signal-eval-zero-volume-bar-handling.ts` → `.json`

- 원천: Bitget `MEMEUSDT` 15m 실 캔들 80봉, **그중 11봉이 실제 volume=0**
- 0 거래 봉 단독(목표 터치): `EXPIRED`, `target1Hit=false`, 접촉은 기록(`ZERO_VOLUME_BAR_TOUCH_SKIPPED`)
- ZERO 이후 후속 봉: `WIN`, `decisiveVolumeState=POSITIVE`, `barsEvaluatedAfterUntradable=68`, timestamp 오름차순
- 반대편 배리어 순서 불명: `targetBeforeStop=null`, `TARGET_BEFORE_STOP_UNKNOWN_VOLUME_ORDER`
- 15차 계약: `grossPnl/netPnl/netReturnPercent = null`
- checks 7종 **전부 true** (`zeroBarNotDecisive`, `continuesInOrder`, `oppositeBarrierUnknown`, `nullIsUncertaintyNotNoTrade`, `contract15Preserved`, `round18Preserved`, `noSyntheticBars`)

## 5. 재집계·18차 보존

| 항목 | 결과 |
|---|---|
| 18차 확정 | recorded 11 → replay **matched 11 / mismatched 0 / notReplayed 0** |
| 재실행 | 저장 Outcome **바이트 동일**(12/12), 중복 삽입 0 |
| 규칙 영향 재평가 | `CONFLICT` + `EXISTING_OUTCOME_DIFFERS`, 원본 보존 |
| 항등식 | `input = 확정+기존확정+미결+결측+충돌+오류`, `detected = missingConfirmed+noTrade+unverified+sourceUnavailable`, `missingSlotsBefore = recovered+residual+unresolved` 유지 |
| 0 거래 봉으로 확정된 WIN/LOSS | **0건** |

## 6. 테스트·타입체크·빌드

| 항목 | 결과 |
|---|---|
| 신규 `scanner-zero-volume-bar-handling.test.ts` | **14/14 PASS** (test.mjs groups.unit 등록) |
| 백엔드 `tsc --noEmit` / unit | **0 errors** / **2947/2947 PASS (fail 0)** |
| 프론트 `tsc --noEmit` / unit / build | **0 errors** / **397/397 PASS** / **vite build PASS** |

## 7. 보호 대상 무결성 (전후 동일)

| 대상 | 값 |
|---|---|
| HEAD / branch | `1c9124231` / `agent/research-ui-markets-20261202` |
| crontab | 42줄, sha1 `d4fb761517bd11c263a996fedaa4f64ab1d32f18` |
| BTC Grid 데몬 | PID 4022323 생존 |
| 스캐너 소스 | sha256 `e2194b3f82394c10a0d7b239e48b8c82a19b0b1e` (무변경) |
| PM2 / healthz | 26 online / 200 on :8080 |
| Stage2 SHA256SUMS | **42/42 OK** |
| funding-v2 / derivatives | `923103039780502db694` / `c63bc2256862474e7eb6` |
| 재시작·배포·병합·push | **미수행** |
| FROZEN.sha256 | 트리에서 미발견 → **확인 불가**로 정직 표기 |

## 8. 인벤토리·큐·26차

- `auditRound = round25`, `audit25` 블록 추가
- 큐: ZERO-VOLUME-BAR-HANDLING **DONE(completedRound 25)**, 신규 OPEN **P3-SIGNAL-EVAL-TRADABLE-BAR-RATIO**
- counts: **total 37 / open 2 / done 28 / blocked 7**
- `next-task.mjs` → **P3-SIGNAL-EVAL-TRADABLE-BAR-RATIO** (OPEN, approvalRequired=false)

## 9. 정직 고지

- 0 거래 봉 규칙은 '체결 증거 없음'을 **미결로 남기는** 보수적 처리이며, 실제 체결 가능성·슬리피지를 모델링하지 않는다.
- NULL 봉은 실 관측 표본이 드물어 계약을 합성 스텁으로 고정했다.
- ZERO 봉만 있고 후속 양수 거래 봉이 없는 구간은 EXPIRED(미결)이며 손익이 아니다.
- 0값의 정의(거래소 집계 정책)는 거래소별로 다르므로 일반화하지 않는다.
- 복구 원장·배치·평가 모듈은 스케줄러·라우트·DB에 **미연결**(오프라인 계약).
- bridge-sync는 PM2 구 코드 계속 실행(pm_uptime 1796041240230) — 재시작·배포 금지 유지.
- KRX 달력 CURATED, 실 관측 구간 2026-12-01~03, 15m Virgin Holdout 미개봉·1H research_hold 유지.
- BLOCKED 7건·P1-1-LOOP-SCHEDULER 승인 대기 **그대로** — 임의 실행·PASS 위장 없음.
- 확정/복구/거래량 검증 건수로 승률·수익성·예측력을 주장하지 않는다.

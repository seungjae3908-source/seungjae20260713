# 18차 자율 실행 보고 — P3-SIGNAL-EVAL-POST-BARS-SOURCE

- 일시: 2026-12-03 (KST)
- 과제: 17차 `next-task.mjs` 자동 선택 → P3-SIGNAL-EVAL-POST-BARS-SOURCE
- 목표: 16차 배치가 `NO_POST_SIGNAL_BARS`로 남긴 공백을 **실제 공개 캔들**로 해소하되 look-ahead·합성 봉·과장 주장 금지

## 1. 연결 구조

`api-server/src/services/scanner-post-bars.service.ts` (신규)

| 단계 | 함수 | 계약 |
|---|---|---|
| 정규화 | `normalizePostSignalBars` | 확정봉(`max(signal, data)`) **이후** + 평가 시각까지 **마감된** 봉만 수용. OHLC 유효성, 중복/충돌/순서 집계 |
| 수집 | `collectScannerPostBars` | 이벤트 50 · 봉 200 · 기간 72h · 동시성 2 · 데드라인 20s 제한, 실패/미시작 사유 기록 |
| 원천 | `createBitgetPostSignalCandleFetcher` | `GET /api/v2/mix/market/history-candles?productType=USDT-FUTURES` **읽기 전용**, 직렬화 + 최소 간격 150ms + 타임아웃 8s + start/end/limit 바운드 |
| 배치 | `runScannerOutcomeBatchFromSource` | 기존 `runScannerOutcomeBatch`에 `barsFor`만 주입 — 배치 로직 무변경 |

### look-ahead / 합성 봉 차단
- `ts ≤ featureCutoff` → `droppedPreCutoff`
- `ts + barDuration > evaluatedAt`(형성 중·미래) → `droppedUnclosed`
- OHLC 불성립(high<low, open/close 범위 밖, 비양수) → `droppedInvalid`
- 같은 시각 충돌 봉은 **첫 봉 유지 + `duplicateConflicts`** (덮어쓰기 금지)
- 합성·보간·체결 추정 봉을 만드는 코드 없음. 봉이 없으면 **PENDING** 유지

### 추적성 (provenance)
`source · symbol · granularity · requestedFrom/To · fetched · accepted · dropped{PreCutoff,Unclosed,Invalid} · duplicatesCollapsed · duplicateConflicts · reordered · fetchFailed/error · skippedReason · completeThrough · bars`

## 2. 실제 원천 재집계 (읽기 전용 probe)

`tools/app-audit/out/probe-signal-eval-post-bars.ts` (writesPerformed 0, 메모리 저장소)

| 항목 | 값 |
|---|---|
| 평가 시각 | 2026-12-02T18:31Z |
| 후보 이벤트 | 89 (조회 12, `MAX_EVENTS_EXCEEDED` 77) |
| 수신 봉 | 288 |
| 수용 봉 | 277 |
| 확정봉 이전 제외 | 11 |
| 형성 중/미래 제외 | 0 |
| 무효 OHLC | 0 |
| 중복 접힘/충돌 | 0 / 0 |
| 원천 실패 | 1 (해당 이벤트는 PENDING + fetchError) |
| **배치** | 확정 **11** · 미결 **78** · 결측 0 · 충돌 0 · 오류 0 |
| 집계 항등식 | 89 = 11 + 78 → **성립** |

확정 11건 구성: WIN 3 · LOSS 4 · EXPIRED 4. 전부 `grossPnl/totalCost/netPnl/netReturnPercent = null`, 모호 봉은 `targetBeforeStop=null`, `resolutionSource=FUTURES_SCAN_POST_BARS`.

## 3. 15·16차 계약 유지

- 사후 봉 없으면 확정 금지(테스트: 확정봉 이전·형성 중 봉만 주면 PENDING, 원장 0건)
- 미결 → EXPIRED(종가 표류 WIN 승격 금지)
- 동시 도달 봉 → LOSS + `targetBeforeStop=null`
- `scan-outcome:<signalId>` 멱등: 재실행 시 ALREADY_RESOLVED, 저장 1건
- 원천 실패는 PENDING으로 남고 `sourceFailures`/provenance로 드러남(0 대체 금지)
- 배치 서비스 코드 무변경(회귀 13건도 그대로 통과)

## 4. 회귀 테스트 (12건 신규)

정규화(사전/형성/무효/중복/충돌/순서), 순서 무관·재현성, 원천→확정 및 멱등, 사후 봉 없음→PENDING, 조회 실패→PENDING+provenance, 72h 조회 기간 스킵, maxEvents 제한(배치는 전체 회계), 동시성 상한, 호출 직렬화·최소 간격·바운드 파라미터, 15차 계약(모호 봉/표류), 잘못된 평가 시각 fail-closed, 데드라인 미시작 사유 노출.

## 5. 전체 검증

| 검증 | 결과 |
|---|---|
| `api-server` tsc | EXIT 0 |
| `api-server` unit | **2870/2870 PASS** (17차 2858 + 12) |
| `stock-analyzer` tsc | EXIT 0 |
| `stock-analyzer` unit | **397/397 PASS** |
| `stock-analyzer` build | PASS (PWA precache 141) |

## 6. 정직 고지

- **캔들 확보 ≠ 평가 가능 ≠ Outcome 확정 ≠ 수익성**. 확정 11건은 성과 근거가 아니며, 표본 30건 미만·비용 모델 부재로 승률·수익성·예측력을 주장하지 않는다.
- 조회는 공개 시세 읽기 전용이며 주문/자금/거래소 쓰기 0건. 운영 스케줄러·원장 기록에는 연결하지 않았다(재시작·배포 금지 조건).
- 4시장 중 이번 연결은 **CRYPTO_FUTURES(Bitget)** 만이다. KR/US/SPOT은 19차 과제로 남겼다.
- bridge-sync는 여전히 PM2 online **구 코드** 실행 중이다.

## 7. 인벤토리·큐 / 19차

- inventory: `auditRound='round18'`, `audit18` 블록(원천·정규화·probe·테스트·한계).
- queue: total **30** / OPEN **2** / DONE **21** / BLOCKED **7**
  - `P3-SIGNAL-EVAL-POST-BARS-SOURCE` → **DONE**(round 18)
  - 신규 OPEN `P3-SIGNAL-EVAL-4MARKET-POST-BARS`
- 19차 자동 선택: **P3-SIGNAL-EVAL-4MARKET-POST-BARS**
- `P1-1-LOOP-SCHEDULER`는 approvalRequired=true로 계속 승인 대기.

## 8. BLOCKED / 보호 대상

BLOCKED 7건 유지: P0-DEPLOY-SHA-LINEAGE · P1-AUTHENTICATED-READONLY-PROBE · P2-2-MOBILE-PC-UI-VERIFY · E2E-AUTHENTICATED-USER-FLOW · P3-RESEARCH-LOOP-HASH · P3-STAGE6-H1 · P3-SCANNER-FEED-EVAL-EVIDENCE.

| 대상 | 값 |
|---|---|
| HEAD | `1c9124231` (branch `agent/research-ui-markets-20261202`) |
| 크론 | 42줄 / `d4fb761517bd11c263a996fedaa4f64ab1d32f18` |
| BTC Grid 데몬 | PID 4022323 생존 |
| funding-v2 / derivatives / manifest | `92310303…` / `c63bc225…` / `de7a7335…` |
| Stage2 SHA256SUMS | 42/42 OK |
| PM2 / healthz | 26 online / 200 (:8080) |

배포·PM2 재시작·병합/push·실주문·거래소 쓰기 0건.

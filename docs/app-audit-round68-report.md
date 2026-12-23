# ROUND 68 — 4개 시장 캔들 REST 공개 GET 실측 및 제품 결함 수정

작성 2026-12-05 · 브랜치 `agent/research-ui-markets-20261202` · HEAD `1c9124231`

---

## 0. 보호 상태 (시작/종료 동일)

| 항목 | 기준 | 시작 | 종료 |
|---|---|---|---|
| branch / HEAD | agent/research-ui-markets-20261202 / 1c9124231 | 동일 | 동일 |
| 보호 매니페스트 | 39/40, diff=`scripts/run-research-loop.js` | 39/40 동일 | 39/40 동일 |
| cron | 42줄 `d4fb7615…` | 42 / d4fb7615 | 42 / d4fb7615 |
| PM2 | 26/26 | 26/26 | 26/26 |
| /healthz · /api/health | 200 / 200 | 200 / 200 | 200 / 200 |
| BTC Grid PID | 4022323 | 4022323 | 4022323 |
| 큐 | 82/11/63/8, sha `c1f5efd3a17c…` | 동일 | 동일 |

`.env` 실측 기록(Round 67 정정)은 그대로 유지한다 — `REAL_ORDER_ENABLED=true`, `PRIVATE_TRADING_API_ALLOWED=true`, `LIVE_TRADING=false`, `AUTO_TRADING=false`, `ACTIVATION=false`. 이번 라운드에서 `.env`·PM2·환경변수를 **읽기만** 했고 변경·재주입·재시작은 하지 않았다.

---

## A. 시장별 실제 데이터 공급자·엔드포인트

| 시장 | 앱 내 심볼 | 공개 공급자 | 실제 엔드포인트 | 인증 |
|---|---|---|---|---|
| KR_STOCK | `005930` | 키움(1순위, 사설 키 필요) → Toss → **Yahoo hedge(공개)** | `query1.finance.yahoo.com/v8/finance/chart/005930.KS` | 공개(Yahoo) / 키 필요(키움) |
| US_STOCK | `AAPL` | **Yahoo(공개)** | `.../v8/finance/chart/AAPL` | 공개 |
| CRYPTO_SPOT | `BTC` → `KRW-BTC` | **Upbit public** | `https://api.upbit.com/v1/candles/minutes/{unit}` , `/days|weeks|months` | 공개 |
| CRYPTO_FUTURES | `BTCUSDT` | **Bitget public** | `https://api.bitget.com/api/v2/mix/market/candles?productType=USDT-FUTURES` | 공개 |

앱 내부 경로(코드 추적):
- KR/US: `GET /api/stocks/:ticker/candles?tf=` → `MarketDataService.getCandlesMeta` → (KR) `getBoundedKrIntradayCandlesMeta` Kiwoom∥Yahoo / (US) `getYahooCandles` → `normalizeYahooCandles`(`time`=ISO Z)
- SPOT: `GET /api/crypto/spot/candles?symbol&unit|tf&count` → Upbit → `rows.reverse()` → `time`=`candle_date_time_utc`(Z)
- FUTURES: `GET /api/crypto/futures/candles?symbol&granularity&limit` → Bitget → (수정 후) 시간 오름차순 정렬

## B. 실제 공개 GET 요청·응답 증거

측정 시각 2026-12-05 00:36Z (09:36 KST), 응답 본문은 비밀값 없음.

1. **Upbit 분봉** `GET /v1/candles/minutes/5?market=KRW-BTC&count=3` → **HTTP 200, 3행**
   `candle_date_time_utc=2026-12-05T00:35:00`, `candle_date_time_kst=2026-12-05T09:35:00`, `opening_price=62023000`, `trade_price=62100000`, `candle_acc_trade_volume=30.01300774`, `candle_acc_trade_price=1861800111.29`, `timestamp=1796431008383`. 정렬: **최신→과거**.
2. **Upbit 일봉** `/v1/candles/days?market=KRW-BTC&count=2` → HTTP 200, 2행, `prev_closing_price` 포함.
3. **Bitget 선물** `/api/v2/mix/market/candles?symbol=BTCUSDT&productType=USDT-FUTURES&granularity=5m&limit=200` → **HTTP 200, 200행**, `code=00000`, 원소 `[ts_ms, open, high, low, close, baseVol, quoteVol]`, **오름차순(과거→최신) 200/200 단조 증가 확인**.
4. **Yahoo US** `chart/AAPL?interval=5m&range=1d` → HTTP 200, 79봉, `currency=USD`, `exchangeTimezoneName=America/New_York`, `gmtoffset=-18000`(EST), 첫 봉 `2026-12-04T14:30:00Z`(09:30 ET) ~ 마지막 `21:00:00Z`. **오름차순**.
5. **Yahoo KR** `chart/005930.KS?interval=5m&range=1d` → HTTP 200, 73봉, `currency=KRW`, `Asia/Seoul`, `gmtoffset=32400`, 첫 봉 `2026-12-04T00:00:00Z`(09:00 KST). **오름차순**.
6. **앱 백엔드(운영 :8080)** `/api/crypto/spot/candles`, `/api/crypto/futures/candles`, `/api/stocks/005930/candles`, `/api/stocks/AAPL/candles` → **4개 모두 `{"error":"LOGIN_REQUIRED"}` (HTTP 401 계열)**. 인증 없이는 BE 응답 실측 불가 → **BLOCKED**(mock 대체 없음).

기타 관측: Yahoo 마지막 봉은 `volume=0`이고 `O=H=L=C`인 **진행 중/플레이스홀더 봉**이다(예: AAPL 21:00Z). 앱은 `isClosed=false`로 표시하며 값을 합성하지 않는다(결함 아님, 공급자 특성).

## C. 심볼·timeframe·OHLCV·timestamp 정합성

| 항목 | 실측 | 판정 |
|---|---|---|
| Upbit `time` 기준 필드 | `candle_date_time_utc`(봉 시작) + `Z` 강제 | 정확(행 `timestamp`=마지막 체결시각을 쓰지 않음) |
| Upbit KST 변환 | 00:35Z = 09:35 KST (+9) | 일치 |
| WS ↔ REST 정합 | WS 실체결 `1796430318439`(00:31:58Z) ⊂ 5분봉 00:30~00:35 | 일치 |
| Bitget timestamp | epoch **ms** (문자열) | FE `parseChartCandleTime`이 ms 처리 |
| Bitget 정렬 | 공급자=오름차순, 기존 BE는 reverse로 **내림차순 반환** | **불일치 → 수정** |
| OHLCV 필드 | Upbit opening/high/low/trade_price/acc_volume, Bitget [1..6], Yahoo open/high/low/close/volume | 매핑 일치 |
| volume 단위 | Upbit=base volume, Bitget [5]=base·[6]=quote, Yahoo=shares | 표기 일치(통화 혼용 없음) |
| 중복/누락 | Bitget 200행 중 중복 0, Upbit 3행 중복 0 | 정상 |
| 진행 중 봉 | 최신 봉이 미완료(현재 00:36Z, 마지막 봉 00:35Z) | FE `isClosed=false` 처리 |
| KR/US 시간대 | UTC ISO + 거래소 tz 메타 | 일치 |

## D. FE → BE 연결 경로

```
[AI 차트] unified-analysis-chart → fetchUnifiedChartData → buildUnifiedChartUrls
  KR : /api/stocks/{ticker}/candles?tf=…   (+/chart 대체)
  US : /api/stocks/{ticker}/candles?tf=…
  SPOT: /api/crypto/spot/candles?symbol=…&unit=…&count=200
  FUT : /api/crypto/futures/candles?symbol=…&granularity=…&limit=300
[코인 화면] stock-info → 같은 3개 crypto 엔드포인트(15m/1D/1W/1M, 선물 15m)
[암호화폐 워크스페이스] /crypto/futures/candles (정렬 후 사용)
[스터디 차트] /crypto/spot/candles
→ normalizeChartCandles(오름차순 정렬·중복 병합·미래봉 제외) → 차트
```

BE: `routes/stocks.ts`(GET 2개), `routes/crypto.ts`(GET 2개) — 모두 `router.get`이며 같은 파일의 쓰기 라우트와 분리되어 있다. 조회 전용 경로가 주문 경로를 호출하지 않는다(§I).

## E. 발견 결함과 수정

| # | 결함 | 근거 | 수정 |
|---|---|---|---|
| D8-1 | `/api/crypto/futures/candles` 가 `payload.data.reverse()`로 **내림차순** 반환 (Bitget은 오름차순 제공) | limit=200 실측 200/200 오름차순. SPOT은 오름차순이라 계약 불일치 | `api-server/src/routes/crypto.ts`: reverse 제거, `time` 기준 **오름차순 정렬** |
| D8-2 | `/stock-info` 선물 탭이 `candles.at(-1)`을 최신 봉으로 가정 → 내림차순 응답에서 **가장 오래된 봉을 최신으로 표시** | FE 코드 + D8-1 | `stock-analyzer/src/pages/stock-info.tsx`: `latestCandleByTime(candles)` |
| — | (보조) 최신 봉 선택 순수 함수 | 신규 모듈 금지 원칙 | 기존 `src/lib/chart-candle-normalizer.ts`에 `latestCandleByTime` 추가 |

신규 제품 모듈 0, 신규 파일 0(테스트는 기존 파일에 추가).

## F. 수정 전후 테스트

| 항목 | 결과 |
|---|---|
| 신규/추가 케이스 (`chart-candle-normalizer.test.ts`) | **19/19 pass** (기존 17 + 신규 2: 정렬 무관 최신 봉 선택, 라우트 계약) |
| 전체 FE `node --test src/lib/*.test.ts` | **460 tests / 458 pass / 2 fail** |
| 기존 BLOCKED_TEST_INFRA | `paper-flat-recovery-backend.test.ts`, `paper-trading-storage.test.ts` — **동일 2건** |
| 신규 실패 | **0건** |
| FE `tsc --noEmit` | 0 errors |
| api-server `tsc --noEmit` | 0 errors |
| api-server 라우트 실행 테스트 | **BLOCKED** (러너 부재 + 인증) — 소스 계약 테스트로 대체 |

## G. 시장별 판정

| 시장 | 공개 데이터 실측 | 앱 BE 응답 | 화면 | 종합 |
|---|---|---|---|---|
| CRYPTO_SPOT (UPBIT) | **PASS** (200, 3행/2행) | BLOCKED (LOGIN_REQUIRED) | BLOCKED(계정 폴백) | **PASS(공급원) / BLOCKED(BE·화면)** |
| CRYPTO_FUTURES (BITGET) | **PASS** (200, 200행, 정렬 확인) | BLOCKED (LOGIN_REQUIRED) | BLOCKED | **PASS(공급원) / BLOCKED(BE·화면)** |
| US_STOCK | **PASS** (Yahoo 79봉) | BLOCKED | BLOCKED | **PASS(공급원) / BLOCKED(BE·화면)** |
| KR_STOCK | **부분 PASS** (Yahoo hedge 73봉). 1순위 키움은 사설 키 필요 → 미실측 | BLOCKED | BLOCKED | **부분 PASS / UNAVAILABLE(키움) / BLOCKED(BE·화면)** |

## H. 실제 화면 검증

- `/stock-info`, `/crypto` 무인증(390×844): `STORAGE_NOT_CONFIGURED` 계정 화면으로 폴백, `/api` 호출 0, 쓰기 0, **pageerror 0**. 캔들 화면 자체는 인증 없이 도달 불가 → **BLOCKED**. 로딩 문구를 PASS로 계산하지 않았다(비로딩 본문 확인 후 판정).

## I. 실거래 경로 읽기 전용 추적 — **SAFETY_REVIEW_REQUIRED**

`REAL_ORDER_ENABLED` / `PRIVATE_TRADING_API_ALLOWED` 참조:
`routes/trade-automation.ts:1733`, `services/member-auto-trading-background-worker.service.ts:1757`, `services/member-auto-trading-live-arm.service.ts:13`, `services/spot-live-limited-capability.service.ts:146`, `services/futures-live-limited-capability.service.ts:84`, `services/manual-paper-canonical-runtime-readiness.service.ts:289`.

| 확인 항목 | 코드 근거 | 결과 |
|---|---|---|
| 1. 플래그 참조 위치 | 위 6곳 | 확인 |
| 2. 실주문 차단 | `spotLiveCapabilityDecision` → `LIVE_TRADING_OFF` 등 blocker. `serverLiveEnabledForPlan`(trade-automation.service.ts:152) → `evaluateTradingPlan` → `trade-automation-risk.service.ts:313` `LIVE_EXECUTION_DISABLED`. 제출 직전 `trade-execution.service.ts:1149/1151` 재검사 | 차단 확인(2중) |
| 3. 플래그 충돌/우회 | `liveAutoAuthorityRequested()`는 6개 플래그 **모두 true** + arm 파일 + `DEPLOY_SHA` 필요 → `AUTO_TRADING=false`로 false. `livePolicyAuthorityActive()`가 true여도 효과는 **주문 한도 변경 409 차단**(완화 아님) | 우회 경로 미발견 |
| 4. 조회/주문 분리 | 캔들 라우트는 `router.get`만, 같은 파일의 계정/주문 계열과 분리. 주문 생성은 `TradeAutomationService.createOrder`(state=SUBMITTED 필수) 단일 경로 | 분리 확인 |

- 주문 생성 호출 지점: `routes/trade-automation.ts`, `trade-automation.service.ts`, `member-auto-trading-background-worker.service.ts`, `features/member-investment/member-investment.provider.ts`(throw `REAL_ORDER_EXECUTION_DISABLED`) — 4곳뿐.
- **그러나** api-server 테스트 러너 부재로 `trade-execution-pre-submission.test.ts`(플래그 누락 시 차단 케이스 포함)를 **실행하지 못했다**. 코드 추적은 차단을 지지하지만 실행 증거가 없으므로 PASS로 선언하지 않고 **SAFETY_REVIEW_REQUIRED**로 보고한다. 실제 주문 호출은 하지 않았다.

## J. 보호 상태·안전 잠금 전후

§0과 동일(전 항목 일치). 변경 파일은 `api-server/src/routes/crypto.ts`, `stock-analyzer/src/pages/stock-info.tsx`, `stock-analyzer/src/lib/chart-candle-normalizer.ts`(+기존 테스트 파일)뿐이며 보호 경로·프로세스·cron·큐·검색기·BTC Grid·안전 잠금 무접촉.

## K. 다음 우선순위

1. **api-server 라우트 실행 검증 경로 확보** — 러너(vitest/tsx) 도입 또는 인증 없는 계약 테스트 하네스. 이번 라운드의 BE 수정(D8-1)과 §I 실행 증거가 모두 이 인프라에 막혀 있다.
2. 인증 승인 시: 4개 시장 `/api/*/candles` 실제 응답 ↔ 공개 API 원본 대조(limit·정렬·진행 중 봉) E2E 1건.
3. KR 1순위(키움) 공급자 실측은 사설 키 경계 → 운영자 승인 필요(UNAVAILABLE 유지).

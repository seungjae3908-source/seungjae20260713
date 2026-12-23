# 19차 자율 실행 보고서 — P3-SIGNAL-EVAL-4MARKET-POST-BARS

- 실행 시각: 2026-12-03 04:00 KST 내외
- 브랜치/HEAD: `agent/research-ui-markets-20261202` / `1c9124231` (불변)
- 직전 라운드: 18차 P3-SIGNAL-EVAL-POST-BARS-SOURCE (Bitget 단일 원천)
- 금번 완료: **P3-SIGNAL-EVAL-4MARKET-POST-BARS** — 4시장 사후 캔들 원천 라우팅·세션/공백 구분·방향 정책·provenance 확장
- 다음 자동 선택: **P3-SIGNAL-EVAL-SESSION-CALENDAR**

---

## 1. 무엇을 만들었나 (원천 연결 구조)

18차는 CRYPTO_FUTURES(Bitget) 한 시장만 사후 봉을 조회할 수 있었다. 19차는 같은 계약(정규화·look-ahead 차단·조회 제한·provenance)을 그대로 두고 **원천만 4시장으로 확장**했다.

| 시장 | 원천 라벨 | 세션 모델 | 방향 정책 | 조회 바운드 |
| --- | --- | --- | --- | --- |
| CRYPTO_FUTURES | `bitget-public:history-candles?productType=USDT-FUTURES` | ALWAYS_OPEN | LONG_SHORT | startTime/endTime/limit, 직렬화 큐, 150ms |
| CRYPTO_SPOT | `upbit-public:candles` | ALWAYS_OPEN | LONG_ONLY | `to`=평가시각, `count ≤ 200`, 직렬화 큐, 120ms |
| KR_STOCK | `yahoo-public:chart` | KR_REGULAR (09:00–15:30 Asia/Seoul) | LONG_ONLY | `period1/period2`(초), `includePrePost=false`, 150ms |
| US_STOCK | `yahoo-public:chart` | US_REGULAR (09:30–16:00 America/New_York) | LONG_ONLY | 동일 |

- **디스패처**: `createFourMarketPostSignalCandleFetcher`. 미지원 시장은 `SCANNER_POST_BARS_MARKET_UNSUPPORTED`로 fail-closed (임의 원천 대체 없음).
- **타임존**: `Intl.DateTimeFormat.formatToParts` 기반 `zonedClock` → 서머타임 자동 반영(고정 오프셋 하드코딩 아님).
- **파서**: `parseUpbitCandles`(UTC 컬럼 + `Z`, opening/high/low/trade_price), `parseYahooChart`(초×1000, **null 행은 버린다 = 보간 금지**), Bitset 파서는 18차 재사용.
- **봉 검증(18차 계약 재사용)**: 확정봉 이전 봉 `droppedPreCutoff`, 형성 중 봉(`ts+barMs > evaluatedAt`) `droppedUnclosed`, 무효 OHLC `droppedInvalid`, 중복 접기·충돌·재정렬 카운트.

### 공백 판정 — 정상 장외/휴장 vs 실제 누락

```
공백 시작과 "다음 봉 직전 시각"이 **둘 다 장중**일 때만 → UNVERIFIED_MISSING
그 외(야간·주말·개장 전)                                  → SESSION_BREAK
```

이 규칙은 이번 라운드에서 **실제로 고친 결함**이다(F4). 초기 구현은 "공백 시작이 장중"만 보아 KR 야간 공백(15:15 → 다음날 09:00)을 누락으로 오분류했다. 회귀 테스트로 고정했다.

> 정직한 한계: **휴장일 달력과 조기폐장(반일장)을 이 모듈은 모른다.** 따라서 장중 공백은 `UNVERIFIED_MISSING`으로 남기며, "거래정지/휴장/데이터 누락" 중 무엇인지 단정하지 않는다. 이 공백을 줄이는 일은 20차(P3-SIGNAL-EVAL-SESSION-CALENDAR)로 넘겼다.

---

## 2. 시장별 재집계 / 배치 검증 (실측)

probe: `tools/app-audit/out/probe-signal-eval-4market-post-bars.ts` → `.json`
읽기 전용(`writesPerformed: 0`), 메모리 저장소만 사용, 봉 합성·보간 없음.

### 2-1. 18차 확정 11건 보존 (핵심)

| 검증 | 결과 |
| --- | --- |
| 18차 기록 | 확정 **11** (WIN 3 · LOSS 4 · EXPIRED 4) |
| 같은 평가 시각(`2026-12-02T18:31:02.550Z`) 재실행 | 확정 **12** 중 round-18 레코드 **11/11 동일**, 불일치 **0** |
| 더 늦은 시각(`18:59Z`) 재실행 | 기존 11건은 **바이트 동일 보존**, 달라진 10건은 `EXISTING_OUTCOME_DIFFERS` **CONFLICT로 분리**(덮어쓰기 0) |
| 같은 시각 2회 실행(멱등) | 1차 6 RESOLVED → 2차 **6 ALREADY_RESOLVED**, 충돌 0, 저장값 불변 |

즉 "새 원천/재평가로 결과가 달라져도 기존 확정은 훼손하지 않고 충돌로 드러낸다"는 16차 계약이 4시장 확장 후에도 그대로 작동한다.

### 2-2. 배치 회계

| 배치 | 확정 | 미결 | 결측 | 충돌 | 오류 | 항등식 |
| --- | --- | --- | --- | --- | --- | --- |
| CRYPTO_FUTURES 12건(이미 확정분 재평가) | 0 | 0 | 0 | **12** | 0 | 12 = 12 ✔ |
| KR/US/SPOT 3건(원천 연결 검증) | 3 | 0 | 0 | 0 | 0 | 3 = 3 ✔ |
| 멱등 1차/2차(6건) | 6 / 0 | 0 | 0 | 0 / 0 | 0 | 성립 ✔ |

- 캔들 계수: fetched **444** · accepted **432** · droppedPreCutoff 12 · unclosed 0 · invalid 0 · 중복충돌 0 · fetchFailed **0**.
- FUTURES의 "확정 0 / 충돌 12"는 실패가 아니다. 이미 확정된 12건을 **더 많은 사후 봉이 있는 시각으로 재평가**한 결과이며, 계약대로 원본을 지키고 충돌만 기록한 것이다.

### 2-3. 시장별 세션/공백 provenance

| 시장 | 원천 | accepted | SESSION_BREAK | UNVERIFIED | completeThrough |
| --- | --- | --- | --- | --- | --- |
| KR_STOCK(005930, 1h) | yahoo-public:chart | 5 | 0 | 0 | 2026-12-02T07:00Z |
| US_STOCK(AAPL, 1h) | yahoo-public:chart | 10 | **1** (21:30Z→14:30Z 야간) | 0 | 2026-12-02T18:30Z |
| CRYPTO_SPOT(KRW-BTC, 4h) | upbit-public:candles | 6 | 0 | 0 | 2026-12-02T16:00Z |

- 3개 원천 모두 **실호출 성공(fetchFailed 0)** — 라우팅·파서·바운드가 실제 응답에서 동작함을 확인.
- KR/US/SPOT의 **자연 스캐너 표본은 존재하지 않는다**(스캐너는 선물 시장만 생산). 따라서 이 3건은 첫 실제 사후 봉 종가에서 파생한 **합성 신호 레벨**이며, **전략 성과가 아니다**(전부 EXPIRED, 금액 필드 null). 원천 연결 검증에만 쓴다.

---

## 3. 실제 수정 내역 (최소 수정)

| # | 내용 | 근거 |
| --- | --- | --- |
| F4 | `countBarGaps` — 공백 **시작과 다음 봉 직전이 모두 장중**일 때만 `UNVERIFIED_MISSING` | 야간 공백 오분류(테스트 실패 `2 !== 1`)로 발견 |
| F5 | `PostBarsFetcher` 요청에 `market` 필수화에 따른 배선·source 라벨 계산 수정 | TSC2345/TS18004 |
| — | 4시장 세션 모델·공백 분류·provenance 필드·LONG_ONLY 조회 차단·Upbit/Yahoo 파서·fetcher·디스패처 추가 | 18차 파일에 append, 기존 함수 시그니처 최소 변경 |

- 15차(`scanner-natural-signal`), 16차(`scanner-signal-outcome-batch`), 12차 read model, 학습 모듈(`evaluateSignalOutcome`)은 **한 줄도 수정하지 않았다.**
- 보호 대상(sig-*, watch_*.mjs, 크론, BTC Grid 데몬) **미접촉**.

### 고정 계약 보존

- 조기 확정 차단(`EVALUATED_BEFORE_FIRST_CLOSED_BAR`), 사후 봉 없음 → `PENDING(NO_POST_SIGNAL_BARS)`
- 미결은 `EXPIRED`(종가 표류 WIN 승격 금지), 동시 도달 봉은 보수적 LOSS + `targetBeforeStop=null`
- 비용/수량 모델 부재 → `grossPnl/totalCost/netPnl/netReturnPercent = null`, `profitabilityClaimed: false`
- `outcomeId = scan-outcome:<signalId>` 신호당 1건, `IDENTITY_CONFLICT` / `EXISTING_OUTCOME_DIFFERS` 차단
- `source='SHADOW'`, `executionAuthority='NONE'`
- LONG_ONLY 시장의 SELL/SHORT는 **조회조차 하지 않고** `skippedReason='UNSUPPORTED_DIRECTION'`(0/승/패로 바꾸지 않음)

---

## 4. 회귀 테스트 및 전체 검증

| 항목 | 결과 |
| --- | --- |
| 신규 `scanner-post-bars-4market.test.ts` | **10/10 PASS** (세션 DST·장중/장외 공백 분리·KR 정규화 provenance·Upbit/Yahoo 파싱·시장 라우팅·혼합 배치 항등식·확정 보존+CONFLICT·LONG_ONLY 차단·조회/데드라인 바운드) |
| 기존 `scanner-post-bars.service.test.ts` | **12/12 PASS** (18차 계약 회귀) |
| 백엔드 타입체크 | `tsc -p tsconfig.json --noEmit` → **0 errors** |
| 백엔드 unit | **2880/2880 PASS** (fail 0) — 18차 2870 + 신규 10 |
| 프론트 타입체크 | `tsc --noEmit` → **0 errors** |
| 프론트 unit | **397/397 PASS** |
| 프론트 build | `vite build` → **PASS** (dist/public 생성) |
| `test.mjs` 등록 | `groups.unit`에 4market 테스트 등록(이전 라운드에서 미등록이었던 CI 공백 보완) |

---

## 5. 정직 고지 (주장하지 않는 것)

- **캔들 확보 ≠ 평가 가능 ≠ Outcome 확정 ≠ 수익성.** 4시장 사후 평가가 "완성"된 것이 아니다.
- KR/US/SPOT은 **자연 표본 0**이며, 이번 검증은 합성 신호 레벨 기반 **원천 연결 확인**이다.
- 확정 표본은 소수이고 비용·수량 모델이 없으므로 **승률·수익성·예측력·전략 우위를 주장하지 않는다.**
- KR/US **공휴일·조기폐장 달력 미반영** → 장중 공백은 `UNVERIFIED_MISSING`으로 남긴다(임의 "누락" 단정 금지).
- 배치/원천 모듈은 어떤 스케줄러·라우트에도 연결하지 않았다(오프라인 계약만).
- 15m Virgin Holdout(2026-09-01~2026-10-09)은 **열지 않았다.** 조회 창은 2026-12-02~03뿐이다.

---

## 6. 전체 검증 · 보호 대상 무결성

| 보호 대상 | 기준값 | 현재 |
| --- | --- | --- |
| HEAD / 브랜치 | `1c9124231` / `agent/research-ui-markets-20261202` | 동일 |
| crontab | 42줄, sha1 `d4fb761517bd11c263a996fedaa4f64ab1d32f18` | 동일 |
| BTC Grid 데몬 | PID 4022323 | 생존 |
| funding-v2 | `923103039780502db694…` | 동일 |
| derivatives-suite | `c63bc2256862474e7eb6…` | 동일 |
| protected-manifest | `de7a7335cbdc9f373cab…` | 동일 |
| Stage2 SHA256SUMS | 42/42 | 42/42 OK |
| PM2 / healthz | 26 online / 200 | 동일 |

- `FROZEN.sha256`은 이 작업 트리에서 발견되지 않아 **"확인 불가"로 정직 기록**한다.
- PM2 재시작·배포·push·main 병합·실계좌 주문 **없음**. `executionAuthority=NONE`, `liveTrading=false` 유지.
- **bridge-sync는 여전히 구 코드로 PM2 online 실행 중**(14차 수정은 자연 재시작 시 적용). 승인 전 재시작 금지 조건에 따라 손대지 않았다.

## 7. 인벤토리 / 큐 / 20차 선택

- `docs/app-audit-inventory.json`: `auditRound='round19'`, `audit19` 추가(원천·세션·공백 정책·probe 결과·테스트·정직 고지).
- `docs/app-audit-next-queue.json`: `P3-SIGNAL-EVAL-4MARKET-POST-BARS` → **DONE(round 19)**, evidenceRefs 추가. 신규 OPEN **P3-SIGNAL-EVAL-SESSION-CALENDAR**.
  - counts: total **31** / OPEN **2** / DONE **22** / BLOCKED **7**
- `next-task.mjs --json` 실행 결과 20차 자동 선택: **`P3-SIGNAL-EVAL-SESSION-CALENDAR`** (approvalRequired=false, OPEN).
- **BLOCKED 7건 유지**(PASS 위장 없음): P0-DEPLOY-SHA-LINEAGE, P1-AUTHENTICATED-READONLY-PROBE, P2-2-MOBILE-PC-UI-VERIFY, E2E-AUTHENTICATED-USER-FLOW, P3-RESEARCH-LOOP-HASH, P3-STAGE6-H1, P3-SCANNER-FEED-EVAL-EVIDENCE.
- 승인 대기 유지: **P1-1-LOOP-SCHEDULER**(approvalRequired=true).

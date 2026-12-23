# 20차 자율 실행 보고서 — P3-SIGNAL-EVAL-SESSION-CALENDAR

- 실행 시각: 2026-12-03 05:00 KST 내외
- 브랜치/HEAD: `agent/research-ui-markets-20261202` / `1c9124231` (불변)
- 직전 라운드: 19차 P3-SIGNAL-EVAL-4MARKET-POST-BARS (4시장 원천 라우팅)
- 금번 완료: **P3-SIGNAL-EVAL-SESSION-CALENDAR** — 거래소 달력 기반 공백 3분류
- 다음 자동 선택: **P3-SIGNAL-EVAL-MISSING-BAR-RECOVERY**

---

## 1. 달력 모듈 (신규, 별도 Stage 아님)

`api-server/src/services/market-trading-calendar.ts` — 기존 사후 캔들 경로에만 연결했다.

| 달력 | 버전 | 적용 연도 | 근거/신뢰도 | 세션 |
| --- | --- | --- | --- | --- |
| KRX | `krx-calendar-v1` | 2025–2026 | **큐레이션**(설/추석·대체·임시공휴일) `CURATED` | 09:00–15:30 KST, 조기폐장 없음 |
| NYSE | `nyse-calendar-v1` | 2024–2030 | **규칙 기반** `RULE` | 09:30–16:00 America/New_York |
| NASDAQ | `nasdaq-calendar-v1` | 2024–2030 | **규칙 기반** `RULE` + 거래소별 override 자리 | 동일 |

- **NYSE/Nasdaq 분리**: 서로 다른 `id`·`version`·override 맵. 하나로 합치지 않았다. US 거래소를 알 수 없으면 NYSE 달력을 쓰되 provenance에 `calendarResolution='EXCHANGE_UNKNOWN_DEFAULT_NYSE'`(추정)로 남긴다.
- **미국 규칙**: 고정일 관측 보정(토→금, 일→월), MLK/대통령의 날/메모리얼/노동절(n번째 요일), 추수감사절(4번째 목), 부활절 기반 성금요일, Juneteenth(2022+).
- **조기폐장(13:00 ET)**: 추수감사절 다음날, 7/3(단, 7/3이 관측 휴장이면 **7/2**), 12/24(월–목). 세션 **종료**만 앞당긴다.
- **DST**: `Intl.DateTimeFormat.formatToParts` + 2-pass 오프셋 보정 → 전환일에도 개장 UTC가 정확.
- **커버리지 밖 연도는 추측하지 않는다** → `UNKNOWN_CALENDAR`.

## 2. 공백 3분류 판정 기준

| 분류 | 조건 |
| --- | --- |
| `SESSION_BREAK` | 공백 구간에 **거래 시간이 0분** (야간·주말·휴장일·조기폐장 이후) |
| `MISSING` | 공백 구간에 **완전한 봉 슬롯**이 존재 + 달력이 커버하는 연도 |
| `UNVERIFIED_MISSING` | 달력 커버리지 밖 연도, 또는 24시간 시장(암호화폐) |

- **부분 봉 규칙**: 세션 꼬리의 부분 봉(예: KRX 15:00–15:30, 1h 그리드)은 *완전한 봉*이 아니므로 MISSING으로 세지 않는다. 이 규칙은 이번 라운드에서 실제 오탐(실 KR 1h 데이터의 꼬리 봉 부재를 MISSING으로 표시)을 보고 추가했다.
- provenance 추가: `calendarId`, `calendarVersion`, `calendarConfidence`, `calendarResolution`, `missingGaps`, `gapSamples[]{expectedBars, reason, calendarId}`.

## 3. 검증 결과

### 3-1. 달력 판정(오프라인 실측)

| 확인 | 결과 |
| --- | --- |
| KRX 2026 휴장 | 2026-12-25, 03-02, 10-05 → `HOLIDAY` / 12-01 → `TRADING_DAY` |
| KRX 미확인 연도 | 2027-01-05 → **UNKNOWN_CALENDAR** (추측 없음) |
| NYSE 휴장·조기폐장 | 11-26 `HOLIDAY`, 11-27 `EARLY_CLOSE`, 12-24 `EARLY_CLOSE`, 12-25 `HOLIDAY`, 7-02 `EARLY_CLOSE`, 7-03 `HOLIDAY` |
| DST | 2026-03-06 개장 `14:30Z`(EST) → 2026-03-09 개장 `13:30Z`(EDT), 11-02 `14:30Z`로 복귀 |
| KRX 세션 분 | 390분(=6h30m), 추수감사절 주간 210분(휴장+조기폐장) |
| 기대 봉 슬롯 | 야간 0, 휴장 0, 미확인 연도 `unknownDays=1`, 장중 15m 구멍 2 |

### 3-2. 실제 캔들(Yahoo 1h) 공백 분류

| 시장 | 달력 | accepted | SESSION_BREAK | MISSING | UNVERIFIED |
| --- | --- | --- | --- | --- | --- |
| KR_STOCK(005930) | KRX | 11 | **1** (12-01 15:00Z→12-02 00:00Z) | 0 | 0 |
| US_STOCK(AAPL) | NYSE | 11 | **1** (12-01 21:30Z→12-02 14:30Z) | 0 | 0 |

19차 휴리스틱에서는 두 공백 모두 "장중 공백"으로 오인될 수 있었다. 달력 기준으로는 **거래 시간이 0분인 정상 장외**로 정확히 분류된다.

### 3-3. 18차 확정 보존 · 배치 항등식

| 항목 | 결과 |
| --- | --- |
| 18차 기록 | 확정 11 (WIN 3 / LOSS 4 / EXPIRED 4) |
| 같은 평가 시각(`2026-12-02T18:31:02.550Z`) 재실행 | **matched 11 / mismatched 0 / notReplayed 0** |
| 회계 | input 12 = accounted 12, `accountingIdentityHolds: true` |
| KR/US 합성(원천 연결) 배치 | 2 확정, 충돌 0, 2 = 2 성립 |

## 4. 실제 수정 내역

| # | 내용 |
| --- | --- |
| F1 | 달력 모듈 신설 + `countBarGaps` 3분류(19차 휴리스틱 대체), `classifyMarketTime` 달력 반영 |
| F2 | 세션 꼬리 **부분 봉**을 MISSING으로 오탐하던 문제 수정(완전 슬롯만 누락으로 계산) |
| F3 | 7/4가 토요일인 해 조기폐장을 7/2로 계산하도록 수정 |
| — | `PostBarProvenance`에 달력/누락 필드 추가, `normalizePostSignalBars`에 `exchange` 선택 인자 추가 |

- 15차(이벤트 생산)·16차(배치)·학습 모듈은 **무변경**. 보호 대상(sig-*, watch_*.mjs, 크론, BTC Grid 데몬) **미접촉**.
- 19차 테스트의 공백 기대값은 새 계약에 맞게 갱신했다(휴리스틱 → 달력). 나머지 계약 assertion은 그대로다.

## 5. 정직 고지

- **KRX 휴장일은 큐레이션(2025–2026)이며 공식 공고 대조 재검증이 남아 있다** (`confidence='CURATED'`로 노출). 커버리지 밖 연도는 `UNKNOWN_CALENDAR`로 남기고 MISSING으로 단정하지 않는다.
- 실 관측 구간은 **2026-12-01~03**뿐이다. 성탄절·추수감사절 휴장 공백은 **실측이 아니라 달력 판정**으로만 확인했다.
- KR/US 자연 스캐너 표본은 여전히 없다(합성 신호 레벨 = 원천 연결 전용).
- **확정 표본 ≠ 수익성.** 승률·수익성·예측력·"4시장 사후 평가 완성"을 주장하지 않는다.
- 15m Virgin Holdout(2026-09-01~2026-10-09) **미개봉**.

## 6. 회귀 테스트 · 전체 검증

| 항목 | 결과 |
| --- | --- |
| 신규 `market-trading-calendar.test.ts` | **9/9 PASS** (달력 분리·규칙 휴장·조기폐장·DST·미확인 연도·기대 슬롯·거래 분) |
| `scanner-post-bars-4market.test.ts` | **11/11 PASS** (3분류·휴장 공백·미확인 연도·조기폐장·provenance) |
| `scanner-post-bars.service.test.ts` | **12/12 PASS** (18차 계약) |
| 백엔드 타입체크 | **0 errors** |
| 백엔드 unit | **2890/2890 PASS** (fail 0) |
| 프론트 타입체크 | `tsc --noEmit` → **0 errors** |
| 프론트 unit | **397/397 PASS** |
| 프론트 build | `vite build` → **PASS** |

## 7. 보호 대상 무결성 (전후 동일)

HEAD `1c9124231` / crontab 42줄 `d4fb7615…` / PID 4022323 생존 / funding-v2 `923103039780502db694…` / derivatives `c63bc2256862474e7eb6…` / manifest `de7a7335cbdc9f373cab…` / Stage2 42/42 OK / PM2 26 online / healthz 200.
`FROZEN.sha256`은 트리에서 발견되지 않아 **확인 불가**. PM2 재시작·배포·push 없음, `executionAuthority=NONE` 유지.
**bridge-sync는 여전히 구 코드로 실행 중**(14차 수정 미적용) — 사실 그대로 유지.

## 8. 인벤토리 / 큐 / 21차

- inventory: `auditRound='round20'` + `audit20`.
- queue: `P3-SIGNAL-EVAL-SESSION-CALENDAR` → **DONE(round 20)**, 신규 OPEN `P3-SIGNAL-EVAL-MISSING-BAR-RECOVERY`.
  counts: total **32** / OPEN 2 / DONE 23 / BLOCKED 7.
- 21차 자동 선택: **`P3-SIGNAL-EVAL-MISSING-BAR-RECOVERY`** (approvalRequired=false).
- BLOCKED 7건·P1-1 승인 대기 유지, PASS 위장 없음.

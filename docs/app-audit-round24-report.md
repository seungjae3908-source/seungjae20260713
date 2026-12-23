# 24차 자율 실행 사이클 — P3-SIGNAL-EVAL-NO-TRADE-EVIDENCE

- 완료 시각: 2026-12-03T00:05Z (KST 09:05)
- 계보: 23차 P3-SIGNAL-EVAL-CONTINUITY-GAP → **24차 P3-SIGNAL-EVAL-NO-TRADE-EVIDENCE**
- 23차 F4("무거래 vs 유실을 구분할 volume 근거를 버린다")를 해소하는 라운드. 별도 Stage 신설 없음.

---

## 1. volume / turnover 보존 구조

| 항목 | 구현 |
|---|---|
| 원천 봉 | `RawSourceBar.volume?`, `.turnover?` — **undefined = 필드 미제공**, **null = 제공되었으나 null/빈 문자열/비수치**, **0 = 명시적 0** |
| 상태 | `volumeState: POSITIVE \| ZERO \| NULL \| MISSING` (`volumeStateOf`) |
| null 함정 | `Number(null) === 0`이므로 `volumeValueOf()`로 분리 — **null이 0으로 변하지 않는다** (테스트로 고정) |
| provenance | `volumeEvidence{checkedBars, provided, positive, zero, nullValue, missingField, turnoverProvided, turnoverMissingField, volumeUnit, turnoverUnit, neighborZeroVolumeCandidates}` |
| 단위 | volume: `BASE_ASSET`(선물/현물) · `SHARES`(주식) · `UNKNOWN` / turnover: `QUOTE_ASSET`(선물 USDT·현물 KRW), 주식은 **미제공(null)** |
| 파서 | Bitget `row[5]`·`row[6]`, Upbit `candle_acc_trade_volume`·`candle_acc_trade_price`, Yahoo `quote.volume` — 변환·반올림 없음 |

### NO_TRADE / MISSING / UNVERIFIED_MISSING 분리
- **NO_TRADE**: 원천이 그 슬롯을 **명시적 0 거래 봉으로 제공**한 경우. 봉은 존재하고 **평가에 사용**한다(결측 아님).
- **MISSING**: 재조회가 **봉을 확인**해 준 경우(과거 전달 유실 확인) → 복구.
- **UNVERIFIED_MISSING**: 재조회에도 봉이 없음. **volume 미제공/null/조회 실패는 NO_TRADE로 확정하지 않는다.**
- 항등식 2종 유지: `detected = missingConfirmed + noTrade + unverified + sourceUnavailable`, `missingSlotsBefore = recovered + residual + unresolved` (= `missingConfirmed + noTrade + residual + unresolved`).

### barHash 계약
- 기존 `barHash = sha256(sourceTimestamp|open|high|low|close)` **불변**(볼륨과 무관).
- 별도 `volumeEvidenceHash = sha256(sourceTimestamp|volumeState|volume|turnover)` + 원장 `recovered[].volumeHash`.
- 22차 레코드(volumeHash 없음)는 그대로 읽히고, 값이 있으면 재사용 시 **재검증**한다(불일치 → `VOLUME_HASH_MISMATCH`).

---

## 2. 필수 회귀 시나리오 — 실측 결과

| 시나리오 | 결과 |
|---|---|
| 0 / null / 미제공 분리 | 80봉 중 provided 80 · positive **67** · zero **13** · null 0 · missing 0, `positive+zero+null+missing = checkedBars` |
| volume=0 + 정상 캔들 | accepted **80** (0 거래 봉도 OHLC 유효 시 채택) |
| volume>0 + 무효 OHLC | `droppedInvalid 1` — **volume>0이 유효성을 구제하지 않음** |
| volume 존재·turnover 미제공 | 주식(Yahoo) `turnoverUnit null`, turnover 전부 미제공으로 기록 |
| 거래소별 단위 | 선물 BASE/QUOTE(USDT), 현물 BASE/QUOTE(KRW, 550,542,292.72), 주식 SHARES/없음 |
| 조회 실패 vs 무거래 | 429 → recovered 0 · residual 0 · **unresolved 2 · noTrade 0** |
| 재시작 후 volume/turnover | 원장 `volume 0 / 18881`, `turnover 0 / 5.5019234` → 재사용 시 동일 복원, barHash 불변, child 재시작 fetches **0** |

**실측 무거래 사례**: Bitget **MEMEUSDT 15m 80봉 중 13봉이 실제 `volume=0`(quoteVolume=0)** 이며 OHLC는 존재. 반면 Upbit KRW 6종 200봉 표본에서는 0 거래 봉이 **0건**(최소 volume 1.9e-07) — 원천별 정책이 다르므로 일반화하지 않는다.

**분리 실증**: 1차 응답에서 0 거래 봉 1개 + 정상 봉 1개를 제거 → 후보 2 → 재조회 결과
`detected 2 / missingConfirmed 1 / noTrade 1 / unverified 0 / sourceUnavailable 0`
`2 = 1+1+0+0`, `2 = 2+0+0` 두 항등식 동시 성립. 복구 봉 volume `0`(ZERO)·`18881`(POSITIVE).

---

## 3. 18차 확정 보존 / 배치 항등식

| 항목 | 값 |
|---|---|
| recorded / replay resolved | 11 / 12 |
| matched / mismatched / notReplayed | **11 / 0 / 0** |
| 항등식 | input 12 = accounted 12, resolved 12·pending 0·missing 0·conflicts 0·errors 0 |
| 재실행(늦은 시각) | conflicts 12, **저장 Outcome 12/12 바이트 동일** |
| 배치 volumeEvidence | 0건 — 18차 구간에 연속성 후보가 없어 복구 자체가 없었다(후보 억지 생성 없음) |

---

## 4. 실제 수정 내역 (최소 수정)

| ID | 내용 |
|---|---|
| F1 | `volume`/`turnover` 원본 보존 + 3상태 분리. `volumeValueOf`로 `Number(null)===0` 함정 차단. |
| F2 | NO_TRADE 분리: 원천이 명시적 0 거래 봉을 준 슬롯만 `noTrade`. stages 항등식 확장(`noTrade` 추가) 및 `recoveredCount = missingConfirmed + noTrade`. |
| F3 | `barHash` 불변 + 별도 `volumeEvidenceHash`/원장 `volumeHash` 검증(22차 레코드 하위 호환). |
| F4 | 관측: MEMEUSDT 13/80봉 0 거래, Upbit 6종 표본 0건 — 거래소별 차이를 숨기지 않고 기록. |
| F5 | 정직 한계: 봉 부재 + 이웃 0 volume은 여전히 UNVERIFIED(원천 무거래 봉 생략 정책 미확인). |
| F6 | 정직 한계: **0 거래 봉의 OHLC로 손절/목표 도달을 판정**하는 문제는 미해결 → **25차 과제**. |

15~23차 계약(확정봉 이후 확정·EXPIRED·`targetBeforeStop=null`·금액 null·LONG_ONLY·`scan-outcome` 멱등·IDENTITY_CONFLICT·원장 원자성/손상 fail-closed/재사용 barHash·3단계 연속성) 유지.

---

## 5. 테스트

| 구분 | 결과 |
|---|---|
| 신규 거래량 계약 | **12/12 PASS** (`scanner-volume-evidence.test.ts`, unit 등록) |
| 연속성 / 복구 / 원장 | 9/9 · 11/11 · 11/11 PASS |
| 달력 / 4시장 / 사후봉 | 9/9 · 11/11 · 12/12 PASS |
| 백엔드 타입체크 / unit | 0 errors / **2933/2933 PASS** |
| 프론트 타입체크 / unit / build | 0 errors / **397/397** / **vite build PASS** |

---

## 6. 보호 대상 무결성 (전후 동일)

HEAD `1c9124231` · `agent/research-ui-markets-20261202` · crontab 42줄 `d4fb7615…` · PID 4022323 생존 · funding-v2 `923103039780502db694` · derivatives `c63bc2256862474e7eb6` · manifest `de7a7335cbdc9f373cab` · Stage2 **42/42 OK** · PM2 26 online · healthz **200 :8080** · 스캐너 원본 `e2194b3f…` 무변경 · FROZEN.sha256 **확인 불가** 정직 기록 · 재시작·배포·병합·push 미수행.

---

## 7. 인벤토리 / 큐 / 25차
- 인벤토리 `auditRound='round24'` + `audit24`.
- 큐: `P3-SIGNAL-EVAL-NO-TRADE-EVIDENCE` → **DONE(round 24)** + evidenceRefs 5건, 신규 OPEN `P3-SIGNAL-EVAL-ZERO-VOLUME-BAR-HANDLING`. counts **total 36 / OPEN 2 / DONE 27 / BLOCKED 7**.
- **25차 자동 선택**: `P3-SIGNAL-EVAL-ZERO-VOLUME-BAR-HANDLING` — 0 거래 봉의 OHLC로 손절/목표 도달을 확정하지 않도록 거래량 근거를 평가 경로에 연결.
- BLOCKED 7건 유지, `P1-1-LOOP-SCHEDULER` 승인 대기 유지, bridge-sync 구 코드 실행 유지.

## 8. 정직 고지
NO_TRADE는 원천이 0 거래 봉을 제공할 때만 쓰는 제한적 상태다(일반화 금지). 봉 부재 + 이웃 0 volume은 여전히 UNVERIFIED. 0 거래 봉 OHLC로 도달 판정하는 문제는 미해결(25차). volume > 0은 캔들 유효성·완전성을 보증하지 않는다. 거래소별 volume 단위·turnover 제공 여부가 다르므로 직접 비교하지 않는다. 원장/복구는 오프라인 계약만. KRX CURATED, 실 관측 2026-12-01~03, 15m Virgin Holdout 미개봉. 복구/확정 건수로 승률·수익성을 주장하지 않는다.

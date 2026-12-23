# 26차 자율 실행 사이클 보고 — P3-SIGNAL-EVAL-TRADABLE-BAR-RATIO

- 완료 시각: 2026-12-03
- 선행: 25차 ZERO 봉 평가 규칙 → 26차 평가 구간 거래 가능 봉 비율
- 별도 Stage 신설 없음 · 15~25차 계약 유지 · 최소 수정

---

## 1. tradableBarRatio 정의 (구현)

| 요소 | 내용 |
|---|---|
| **분모** | 평가 구간(확정봉 이후 ~ 평가 시각)의 **고유 원천 봉 슬롯**. 달력 시장은 `expectedSlotStarts`(세션·완전 봉), 24시간 시장은 **관측 위상 기준 격자**로 확정봉 직후의 결측까지 역방향으로 채움 → 관측 봉 수가 아니라 슬롯 수이므로 **MISSING 슬롯이 누락되지 않는다** |
| **분자** | 그 슬롯 중 **volume POSITIVE + 유효 OHLC** 봉 |
| **상호 배타 6분류** | `positive / zero / nullValue / missingVolumeField / invalidOhlcSlots / missingSlots` — 합이 `denominatorSlots`와 정확히 일치 |
| **품질 속성 분리** | 무효 OHLC는 `invalidOhlcSlots`로 따로 센다(ZERO 여부와 복합 집계하지 않음) |
| **분모 0** | `ratio = null` + `unavailableReason='NO_EXPECTED_SLOTS'` (0%로 대체 금지) |
| **구간 과다** | `denominatorSlots > 2000` → `ratio = null` + `'EVALUATION_WINDOW_TOO_WIDE'`, 분모/분자 수치는 그대로 보고 |
| **별도 집계** | `duplicateSlotsCollapsed`(중복), `futureOrUnclosedBars`(미래/미확정), `outsideWindowBars`(확정봉 이전) — 분모·분자에서 제외 |
| **의미 제한** | `meaning='POST_HOC_DATA_EVIDENCE_ONLY'` — 체결 확률·유동성·호가 잔량·스프레드·시장 충격 비용이 아니며 승률·수익성 근거가 아니다 |

기록 위치: `PostBarProvenance.tradableBarRatio` — **`PersistentSignalOutcome` 20키 스키마는 변경하지 않았다**(18차 저장 바이트 비교 보존).

## 2. 수정 내역 (실결함/누락만)

| 파일 | 변경 |
|---|---|
| `api-server/src/services/scanner-post-bars.service.ts` | `TradableBarRatio`·`UnavailableReason`·`TRADABLE_BAR_RATIO_MEANING`·`MAX_SLOTS`, `tradableBarRatioOf()` 순수 함수, 무효 OHLC 슬롯 추적(`invalidSlots`), `normalizePostSignalBars`에서 기대 슬롯 산출·비율 기록 |
| `api-server/test.mjs` | 신규 테스트 groups.unit 등록 |

기존 `countBarGaps`·3단계 공백 판정·`volumeEvidence`·원장·25차 평가 규칙은 무변경.

## 3. 실측 probe (읽기 전용, Bitget MEMEUSDT 15m)

`tools/app-audit/out/probe-signal-eval-tradable-bar-ratio.ts` → `.json`

| 확인 | 결과 |
|---|---|
| 기준선 | fetched 80 / accepted 80, **slots 80 / positive 76 / zero 4 / null 0 / 미제공 0 / invalid 0 / missing 0 → ratio 0.95** |
| 실제 봉 1개 제거 | 분모 **80 유지**, `missingSlots 0→1`, 분자 76 유지, accepted 79 — *분모가 관측 봉 수가 아님을 실측 확인* |
| 무효 OHLC 슬롯 주입 | `invalidOhlcSlots=1`, `missingSlots` 불변, 6분류 합 = 분모 |
| 구간 과다 | `ratio null` + `EVALUATION_WINDOW_TOO_WIDE`(0% 아님) |
| 18차 보존 | recorded 11 → **matched 11 / mismatched 0 / notReplayed 0**, 재실행 저장 Outcome 바이트 동일 |
| checks | **8/8 true** |

단위 테스트에서 달력 시장(NASDAQ 15m)은 세션 밖 야간이 분모에 들어가지 않음을, 위상이 어긋난 관측(15:45 대신 15:37)은 0%로 단정하지 않음을 함께 고정했다.

## 4. 재집계·원장 검증

| 항목 | 결과 |
|---|---|
| 6분류 합 = 분모 | 실측·픽스처 모두 성립 |
| 배치 항등식 | `input = 확정+기존확정+미결+결측+충돌+오류` 유지 |
| 복구 항등식 | `missingSlotsBefore = recovered+residual+unresolved`, `detected = missingConfirmed+noTrade+unverified+sourceUnavailable` 유지 |
| 18차 Outcome | 11건 보존, 재평가 차이는 `CONFLICT`+`EXISTING_OUTCOME_DIFFERS`로 원본 보존 |
| 원장 | 22차 원자성·손상 fail-closed·재시작 재사용·barHash/volumeHash 검증 회귀 통과 |

## 5. 테스트·타입체크·빌드

| 항목 | 결과 |
|---|---|
| 신규 `scanner-tradable-bar-ratio.test.ts` | **12/12 PASS** |
| 백엔드 `tsc --noEmit` / unit | **0 errors** / **2959/2959 PASS (fail 0)** |
| 프론트 `tsc --noEmit` / unit / build | **0 errors** / **397/397 PASS** / **vite build PASS** |

## 6. 보호 대상 전후 무결성 (동일)

HEAD `1c9124231` · branch `agent/research-ui-markets-20261202` · crontab 42줄 `d4fb7615…` · PID 4022323 생존 · 스캐너 `e2194b3f8239…` 무변경 · Stage2 **42/42 OK** · PM2 **26 online** · healthz **200** · bridge-sync 구 코드 유지 · 재시작/배포/병합/push **미수행** · FROZEN.sha256 **확인 불가** 정직 표기 · BLOCKED 7건·승인 대기 유지.

## 7. 인벤토리·큐·27차

- `auditRound='round26'` + `audit26` 블록, `verification-round26.json`
- 큐: TRADABLE-BAR-RATIO **DONE(completedRound 26)**, 신규 OPEN **P3-SIGNAL-EVAL-RATIO-AWARE-SAMPLE-STATUS**
- counts: **total 38 / open 2 / done 29 / blocked 7**
- `next-task.mjs` → **P3-SIGNAL-EVAL-RATIO-AWARE-SAMPLE-STATUS** (OPEN, approvalRequired=false)

## 8. 정직 고지

- tradableBarRatio는 **사후 데이터 근거 비율**일 뿐 체결 확률·유동성·슬리피지·호가 잔량 지표가 아니다.
- 실 표본은 Bitget MEMEUSDT 15m 1개 시리즈(80 슬롯)와 18차 replay 12건뿐이며, 이 비율로 성과를 주장하지 않는다.
- 달력 시장 비율은 세션 슬롯 기준이고, 원천이 세션 일부만 제공하면 `missingSlots`로 남는다.
- 2000 슬롯을 넘는 장기 구간은 `null`(추측 금지) — 별도 설계가 필요하다.
- 비율은 아직 통계 read model·스케줄러·라우트·DB에 연결되지 않았다(27차 과제).
- KRX 달력 CURATED, 실 관측 구간 2026-12-01~03, Virgin Holdout 미개봉·1H research_hold 유지.
- 확정/복구/비율 검증 건수로 승률·수익성·예측력을 주장하지 않는다.

# 29차 자율 실행 보고 — P3-SIGNAL-EVAL-GRANULARITY-ISOLATION

- 브랜치: `agent/research-ui-markets-20261202` (HEAD 기준선 `1c9124231`), 커밋·push·병합·배포·재시작 없음
- 실거래/자금 이동/거래소 쓰기 없음. `executionAuthority=NONE`, `liveTrading=false` 유지

## 1. 문제와 최소 수정

27차 표본 상태(read model)와 27차 배치 진단은 신호별 `tradableBarRatio`만 받았다. 5m·15m·1h가 섞이면
서로 다른 봉 간격의 분모·비율이 한 집계에 들어갈 수 있었고, 같은 signalId가 두 granularity에 있으면
표본이 두 번 세어질 수 있었다.

| # | 수정 | 파일 |
|---|---|---|
| 1 | `classifyGranularityIsolatedSample` 신규 — granularity 라벨별 그룹, 각 그룹의 barMs·슬롯 분모·ratio 분포·표본 수 분리 | `signal-granularity-isolation.service.ts` |
| 2 | 그룹을 합친 단일 비율 금지 — `combinedRatio=null`, `MIXED_GRANULARITY_AGGREGATION_NOT_ALLOWED` | 동일 |
| 3 | 동일 signalId 다중 granularity → 전역 독립 1건, `overlapSignals`/`crossGranularityDuplicate*` 표기, 항등식 `holds` | 동일 |
| 4 | 라벨 미상(7m 등)·granularity 미제공 → 그룹 추측 없이 `unassigned(UNVERIFIED)` | 동일 |
| 5 | 증거 barMs ≠ 라벨 표준 barMs → `barMsMismatch` + `INSUFFICIENT_DATA_EVIDENCE` / 같은 그룹 내 근거 충돌은 덮지 않고 `conflictingEvidenceSignals` | 동일 |
| 6 | read model에 `granularityIsolatedSample`, 복구 배치 반환에 `granularityIsolation` 노출(기존 필드 불변) | `signal-performance-persistence.service.ts`, `scanner-missing-bar-recovery.service.ts` |
| 7 | `RatioEvidenceEntry`에 선택 필드 `granularity`/`barMs`만 추가 — 27차 3축 판정 로직 무변경 | `signal-ratio-aware-sample.service.ts` |

합성 봉 생성·보간·look-ahead 코드는 추가하지 않았다(신규 모듈은计数·분류만 수행).

## 2. 실측 probe (읽기 전용, Bitget MEMEUSDT)

| granularity | barMs | accepted | denominator | ratio | 판정 |
|---|---|---|---|---|---|
| 5m | 300,000 | 200 | 200 | 1.0 | INSUFFICIENT_SAMPLE(min 30) |
| 15m | 900,000 | 200 | 200 | 0.995 | INSUFFICIENT_SAMPLE |
| 1h | 3,600,000 | 200 | 200 | 0.985 | INSUFFICIENT_SAMPLE |

- 3개 그룹 분리, `combinedRatio=null` — 그룹을 합친 비율 없음
- 동일 signalId를 5m·1h에 중복 배치: totals records 5 / independent 4 / 교차 중복 신호 1 / `identity.holds=true`
- 모르는 라벨 1건 → unassigned(UNVERIFIED), barMs 불일치 1건 → 5m 그룹 `INSUFFICIENT_DATA_EVIDENCE`
- 18차 확정 11건: matched 11 / mismatched 0, 재실행 12/12 CONFLICT·저장 바이트 12/12 동일
- checks 9/9 true

## 3. 테스트·타입체크·빌드

| 항목 | 결과 |
|---|---|
| 신규 `scanner-granularity-isolation.test.ts` | 15/15 PASS |
| 백엔드 unit (`node ./test.mjs unit`) | 3000/3000 PASS (fail 0) |
| 백엔드 `tsc --noEmit` | 0 errors |
| 프론트 unit | 397/397 PASS |
| 프론트 `tsc --noEmit` / `vite build` | 0 errors / PASS |

## 4. 보존 확인

- `PersistentSignalOutcome` 20키, 18차 11건, 28차 SlotSchedule 경계(1999/2000/2001/0), 27차 3축, 26차 6분류, 25차 ZERO, 24차 4상태, 복구 원장/멱등/CONFLICT 분리 모두 회귀 통과
- 금액·순수익률 null, LONG_ONLY, 호출 제한·데드라인 유지

## 5. 정직 고지

- granularity 분리는 **사후 데이터 근거 정리**이며 승률·수익성·체결성·유동성 증거가 아니다. `READY_FOR_REVIEW`는 유의성·채택을 뜻하지 않는다.
- 18차 replay 12건은 전부 15m 단일 granularity — 실 표본에 혼합은 없고, 혼합 계약은 신규 테스트와 실 캔들 3종 probe로만 검증했다.
- 29차 실측은 Bitget MEMEUSDT 1심볼 3 granularity뿐. 모듈은 스케줄러·라우트·DB 미연결(오프라인 계약).
- 15m Virgin Holdout 미개봉, 1H research_hold 유지. BLOCKED 7건·승인 대기(P1-1-LOOP-SCHEDULER) 유지, bridge-sync는 구 코드 실행 상태 그대로.
- 전체 앱은 여전히 미완성이다.

## 6. 인벤토리/큐

- 인벤토리 `auditRound=round29`, `audit29` 추가
- 큐: `P3-SIGNAL-EVAL-GRANULARITY-ISOLATION` DONE(completedRound 29), 신규 OPEN `P2-COSTS-CONFIG-PARITY`
- counts **41 / OPEN 2 / DONE 32 / BLOCKED 7**, `policy.nextAutoSelection=P2-COSTS-CONFIG-PARITY`

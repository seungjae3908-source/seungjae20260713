# v4 자연표본 시간 코호트 운영 문서 (2026-12-23)

## 1. 무엇이 바뀌었나
- v3 유동성/부분체결 예측 코호트(2026-09-24~2026-11-06)는 종료되어 재사용 불가.
- 대표 위임(추천안 1)에 따라 **10분 주기 전방 자연샘플 수집기**가 실제로 수집한
  `FORWARD_NATURAL_SAMPLE` 관측만 v4 공인 입력으로 인정한다.
  - 계약: `market-intelligence-sidecar/config/public-forward-liquidity-natural-cohort-v4.json`
  - 모듈: `market-intelligence-sidecar/src/public-forward-liquidity-natural-cohort-v4.mjs`
  - 빌더: `market-intelligence-sidecar/scripts/run-public-forward-liquidity-natural-cohort-v4.mjs`
  - 리프레셔: `api-server/src/scripts/refresh-paper-forward-supplemental-cost.ts`
    (빌드 산출: `/opt/stock-app/ops/paper-forward-supplemental-cost/refresh.mjs`)

## 2. v4 설계 요약
- 시장/심볼: `CRYPTO_FUTURES` / `BTCUSDT`
- 코호트 창: `2026-12-22T23:00:00Z` ~ `2026-12-23T14:00:00Z` (15h, 10분 슬롯 90개)
  - TRAIN: 슬롯 0~35 (6h, 23:00~05:00Z)
  - VALIDATION: 슬롯 36~53 (3h, 05:00~08:00Z)
  - OOS: 슬롯 54~89 (6h, 08:00~14:00Z)
- 독립 표본 단위: **공개 사후 호가 프레임**(`subsequentPublicPriceDrift[0].rawSourceDigest`).
  한 배치에서 같은 사후 프레임을 공유하는 다수 관측은 대표 1개만 표본으로 계상하고
  나머지는 `duplicateObservationLineageN`으로 기록한다(의사반복 방지, 값 기반 선택 없음).
- OOS 결과 선택: `eventTimestampMs + 1000ms` 이후 첫 공개 drift(지평 1000ms).
- 유동성 잔여 영향 추정: `max(0, side*midDriftBps - side*visibleBookWalkBps)`의
  프레임별 중앙값 → TRAIN+VALIDATION으로 적합, OOS는 검증에만 사용(재적합 금지).
  - OOS 검증: OOS 표본 ≥ 20, |OOS 중앙값 - 적합값| ≤ max(적합값*0.5, 0.5bps)
- 부분체결: 전 관측이 공개 호가잔량 내 완전 체결(미체결 0) → **측정 0**
  (`MEASURED_ZERO_COMPATIBLE`, 독립 증거 참조 포함).
- 크레딧: 합성/재생/백필/수동 = 0, `executionAuthority: NONE`, privateApi/live/order 없음.

## 3. 산출물
상태 루트: `/var/lib/investment-research-production/forward/liquidity-calibration-v1/natural-cohort-v4/`
- `343ec026.../receipts/NNNN.json` — 배치별 수집 영수증(v4)
- `343ec026.../split-index.json`, `oos-outcome-artifact.json`,
  `calibration-artifact.json`, `partial-fill-calibration-artifact.json`,
  `source-manifest.json`, `build-summary.json`
- `supplemental-cost-evidence.json` — 5초 주기로 갱신되는 런타임 비용 증거
  (`observedAtMs = now`, 30초 신선도 게이트 통과)

## 4. 운영 유닛
- `paper-forward-liquidity-natural-cohort-v4.timer` (매시 :07/:27/:47) → 빌더 실행
- `paper-forward-supplemental-cost-refresh.service` (상시, 5초 주기) → 증거 파일 갱신
- `/etc/investment-research/research-production.env`:
  `PAPER_FORWARD_SUPPLEMENTAL_COST_EVIDENCE_PATH` 설정

## 5. 알려진 제약
- 보정 범위는 BTCUSDT 한 심볼이다. 자연 사이클은 파일을 심볼 무관하게 읽으므로,
  심볼 스코프 필터는 후속 릴리스에서 러너에 추가해야 한다(현재 파일에 `symbolScopes` 기록).
- 표본 수가 작아(프레임 66개) 비용 추정은 보수적 방향(OOS 중앙값 상향)으로만 검증한다.
- Fisher/거버넌스 승인 기록: 이 문서와 커밋이 승인 근거이며, 정식 이슈 댓글 기록은
  후속 절차로 남긴다.

## 6. CRYPTO_FUTURES BLOCKED_DATA 잔존 원인 진단 (2026-12-23 12:15Z)

- 12:01Z 사이클에서도 CRYPTO_FUTURES는 `P0_C9_AUTHORITATIVE_EVIDENCE_SOURCE_MISSING`
  (contractRules / executionObservation / learningSnapshot / supplementalCostEvidence) 로 BLOCKED_DATA 유지.
- 실측 재현(로컬 api-server 소스 + 343ec026 런타임과 동일 경로):
  - paperState snapshot 정상(observedAtMs 1798025402702, maximumAgeMs 3,900,000, 신선).
  - publicEvidence 9~10종목 모두 dataQuality=ready, symbol 일치, supplement 파일도 정상(5초 주기 갱신).
  - **첫 break는 `learningSnapshotForCard` = null**. 이유: 스캐너 카드 10종목 전부 `signalGrade=B`,
    `strongSignalEligible=false` (quant 점수 68~79, A 기준 78). prepareForwardRecommendationObservation은
    S/A + strong 만 OBSERVATION_READY로 인정한다.
  - B 강등 사유: 노이즈/수익성 게이트 — `NOISE_FILTER: EDGE_UNCONFIRMED`(60m LONG htf 0.58 < 0.80),
    `ATR_TOO_LOW`(0.27% < 0.3%), `LIQUIDITY_LOW`(80,942 < 100,000). 15m/4H 스캔도 강신호 0.
  - learning null → resolveNaturalCycle이 partial 반환 → 7개 권위 소스 중 4개 null → P0_C9.
- 결론: 비용증거(v4) 문제는 해소됐고, 남은 차단은 **통과 신호(S/A strong) 부재**다.
  시장 조건이 게이트(EDGE_UNCONFIRMED: 60m 롱 htf≥0.80·ATR<3%·거래량 1.2배 또는 4H 셋업)를
  충족하는 시점에 learning이 생성되면 v4 보정비용이 그대로 소비되어 자동 진입 경로가 열린다.
- 임시 조치 유지: paper-scheduler-driver-v1.js 의 3시장 임시 제외(대표 승인 2026-12-23)는 계속 유효.

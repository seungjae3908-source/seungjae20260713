# STAGE 5 — VIRGIN HOLDOUT 봉인 등록부 (DO NOT OPEN)

> **이 구간은 Stage 6에서 단 1회만 개봉한다.**
> 개봉 전까지 이 구간의 신호·확률·손익·지표를 어떤 스크립트로도 계산하지 않는다.
> 개봉 후에는 파라미터·규칙·분할을 수정하지 않는다.

## 봉인 대상

| 항목 | BTCUSDT | ETHUSDT |
|---|---|---|
| 기간 (UTC) | 2026-09-01T00:00:00Z ~ 2026-10-09T23:45:00Z | 동일 |
| 봉 수 (15m) | 3,744 | 3,744 |
| 캔들 SHA256 | `5e4a525147dffcf4f4dd7d2a2147116de901abe19b7d5248ea4969f01075d497` | `c1c8bd88d48e817407092a99324338ccfa8402e4499b5ccde38fa46101e05678` |
| 펀딩 정산 | ACTUAL 110 / PROXY 63 | ACTUAL 110 / PROXY 63 |

## 등록 정보

| 항목 | 값 |
|---|---|
| 등록 시각 (ISO) | **2026-12-02T00:32:08.769Z** |
| 등록 스크립트 | `repro/stage5-extend-seal-fit.mjs` (결정적: 재실행 시 동일 구간·동일 해시) |
| 등록 파일 SHA256 | `d69854da665514c9acc9613350734ffa4e4690811868c58c51ddaca761c05d9a` (`stage5-registration.json`) |
| 결과 파일 SHA256 | `75dd6de9a9302d473df8a59f5c4569925f2cf1576f499903235e7ff4813d4315` (`stage5-results.json`) |
| 상태 | `SEALED` |

## 분할·누출 방지 규칙 (사전 고정)

1. **시간순 분할**: train(2025-10-28~2026-06-30) → validation(2026-07-01~2026-08-31) → virginHoldout(2026-09-01~2026-10-09). 셔플 없음.
2. **purge 8봉 / embargo 8봉**: 경계에서 horizon(2시간) 라벨 중첩을 제거하고 직후 동일 길이를 비운다.
3. **poisoned(2026-10-10~2026-12-02)**: Stage 2·3·4에서 사용된 구간. **폐기**, 신호 계산 제외, 해시만 기록.
4. Holdout 구간 레코드는 Stage 5에서 **생성하지 않았다**(확률·신호·손익 미계산).

## Stage 6 개봉 절차 (승인 후에만)

1. `stage5-registration.json`의 `holdoutSeal[].candleSha256`을 재수집 데이터와 **먼저 대조**한다. 불일치면 `UNVERIFIABLE`로 종료한다.
2. train에서 고정된 F(tp=1.0×ATR, sl=2.5×ATR) 및 Stage 6에서 사전 등록한 가설만 평가한다.
3. 비용 3 시나리오 × 4 fold × 방향 × 레짐 지표를 1회 산출한다.
4. 판정은 사전 등록된 8개 조건으로만 결정한다(`STAGE5_DATA_SEAL_AND_F_REPORT.md` §5.2).
5. 결과는 `stage6-holdout-results.json`에 새 파일로 기록한다. **기존 파일 수정 금지.**

## 경고

- 예상 거래 수는 약 **208건**이며, 이는 표본 충분성을 뜻할 뿐 수익성을 뜻하지 않는다.
- Train Gross EV는 **-0.44 bps/거래**였다. 이 사실을 지우거나 재해석하지 않는다.

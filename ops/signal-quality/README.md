# signal-quality — MFE/MAE · 목표스윕 · 국면 진단

`ml4t/skills`(Apache-2.0)의 regime-awareness / triple-barrier 방법론을 이 저장소 4시장 신호에 적용한 분석 도구입니다.
실주문·전략 변경은 하지 않는 **읽기 전용 분석**이며, 결과는 규칙 변경의 근거로만 사용합니다.

## 실행

```bash
node ops/signal-quality/mfe-regime-analysis.mjs
```

- 입력: `/tmp/fut-hist-eval2.json`(선물 v2 A + 게이트 통과), `/tmp/spot-hist-15m.json`(현물 A), `/tmp/kr-us-history-eval.json`(KR/US 후보), `/tmp/hist-candles.json`(KR/US 60m 캐시)
- 출력: `/tmp/quant-mfe-crypto.json`, `/tmp/quant-mfe-stock.json`
- 지표: ATR/EMA(닫힌 봉만 사용), R배수별 목표 스윕(같은 봉 동시 도달 시 손절 우선, 다음 봉 기준), MFE/MAE(2h/4h/24h), 레인별 비용 차감(`costs.json` 기준 bps)

## 2026-12-17 분석 요약 (15m/24h, 비용 후)

| 레인 | 표본 | 1.0R net | 1.5R net | 메모 |
|---|---|---|---|---|
| FUTURES SHORT | 144 | +0.378% | **+0.583%** | 전·후반 모두 양호(+0.75/+0.42) |
| FUTURES LONG | 219 | +0.141% | -0.200% | 전반 -0.086 / 후반 +0.365 → 안정적 우위 없음 |
| SPOT A (게이트 후) | 193 | +0.831% | **+1.146%** | 전·후반 +1.20/+1.09 |
| KR A (게이트 후) | 18 | -0.045% | +0.294% | 24h 지평에서 66.7% 타임아웃 → 5일 지평으로 평가 수정 |
| US A (LONG) | 18 | +0.194% | +0.111% | 표본 부족(INSUFFICIENT) |

- 분석 기간은 BTC -44%, KOSPI 급락, SPY 고변동의 **단일 위험회피 국면**이라 국면별 승률 비교는 불가능(모든 신호 DOWN/HIGH).
  국면은 하드 차단이 아니라 `daily-eval`의 `byRegime` 진단 필드로 축적한다.
- 적용: FUTURES LONG 목표를 1.5R → **1.0R**로 축소(`FUTURES_RR_LONG`/`RR_MULT_LONG`, env 롤백). SHORT/SPOT은 1.5R 유지.
- KR 평가 지평을 24h → **5일**로 수정(`daily-eval.mjs`, 일봉 스윙·손절 6% 특성 반영).

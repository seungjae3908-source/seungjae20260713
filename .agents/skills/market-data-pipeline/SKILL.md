---
name: market-data-pipeline
description: Trace and repair the market data path in this repository — provider fetch, normalization to UTC/KST, candle cache keys, gap and duplicate detection, freshness/stale marking, and provider-failure versus empty-result separation. Use when candles are missing or duplicated, when a gap must be judged as holiday versus missing data, when quotes look stale after close, when a provider fails, when counts differ between lanes, or before trusting a data-driven signal.
---

# 시장 데이터 파이프라인 (수집 → 정규화 → 캐시 → 신선도)

데이터 문제는 신호 문제로 위장한다. 먼저 **경로**를 확인하고, 실패와 "0건"을 구분한다.

## 1. 정본

| 역할 | 파일 |
|---|---|
| 프로바이더 | `api-server/src/providers/` (`kiwoom.ts`, `krx.ts`, `naver.ts`, `finnhub.ts`, `alphavantage.ts`, `dart.ts`, `sec-edgar.ts`, `nasdaq-trader.ts`) |
| 캔들 캐시 | 키 프리픽스 `candles:v2:`, 값 `{candles, provider}` |
| 데이터 규칙 | 스킬 `data-provenance` (Yahoo v8 버킷 붕괴, Kiwoom 차트 ID) |
| 데이터 품질 | `api-server/src/services/scanner-data-quality.service.ts` |

## 2. 파이프라인 체크

1. **수집** — 응답 코드·본문 형태를 먼저 확인. 429/빈 배열/에러 JSON 을 구분한다.
2. **정규화** — 시간은 UTC 저장 + KST 표시. 자정 경계·서머타임 영향 확인(미국장).
3. **정렬·중복** — 시간 오름차순, 동일 timestamp 중복 제거. 중복은 재수집 시 자주 생긴다.
4. **갭** — 기대 간격과 실제 간격 비교(1분봉 60초, 일봉 거래일). 갭은 "휴장"과 "누락"을 구분한다.
5. **신선도** — 마지막 봉 시각을 함께 반환. 장중인데 마지막 봉이 오래됐으면 `STALE` 로 표시.
6. **실패 vs 0건** — 프로바이더 실패는 `null`/`PROVIDER_FAILED`, 실제 0건은 `EMPTY`. 절대 합치지 않는다.

## 3. 검증

```bash
cd api-server && npm test
rg -n "candles:v2:" api-server/src market-prediction-lab/src | head
```

- 캔들 개수·간격·마지막 시각을 수치로 보고한다("데이터 있음" 같은 서술 금지).
- 제공자별 결과가 다르면 `data-provenance` 규칙으로 어느 쪽이 정본인지 먼저 정한다.

## 4. 금지

- 결측을 0 또는 직전 값으로 채워 지표 계산
- 프로바이더 실패를 "신호 없음"으로 보고
- 샘플/합성 캔들로 검증 결과 만들기

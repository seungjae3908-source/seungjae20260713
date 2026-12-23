---
name: market-event-calendar
description: Use this repository's market calendar before interpreting any signal or backtest — trading sessions, holidays, half-days, timezone boundaries, event dates (earnings, dividends, expiry), and peak-window buffers. Use when a signal fires near open/close, when backtest trade-day counts look off around holidays, or when scheduling jobs around KST peak windows. Not for detecting missing candles, duplicates, or stale quotes — those belong to the data pipeline.
---

# 시장 캘린더 (거래일 · 휴장 · 세션 경계)

캘린더를 무시한 신호/백테스트는 조용히 틀린다.

## 1. 정본

| 역할 | 파일 |
|---|---|
| 거래 캘린더 | `api-server/src/services/market-trading-calendar.ts` (+ `.test.ts`) |
| 데이터 신선도 | `api-server/src/services/scanner-data-quality.service.ts` |
| 피크 창(KST) | `tools/app-audit/lib/ai-dev-loop/peak-window.mjs` (평일 10–13, 15–19 + 10분 버퍼) |

## 2. 규칙

1. **세션 경계** — 국내 정규장 09:00–15:30 KST, 미국장 서머타임 변동. 저장은 UTC, 표시는 KST.
2. **휴장/반장** — 캘린더가 휴장이면 "신호 없음"이 아니라 `MARKET_CLOSED`. 반장은 종료 시각이 다르다.
3. **경계 직후 데이터** — 개장 직후·마감 직전 봉은 미완성일 수 있다(확정봉 규칙: `chart-analysis`).
4. **백테스트** — 휴장일을 거래일로 세면 연수익률이 부풀려진다. 거래일 수를 함께 보고한다.
5. **스케줄러** — 피크 창(10–13, 15–19 KST) 전후 10분은 자동 정지/재개 구간이다(버퍼 무시 금지).

## 3. 점검

```bash
cd api-server && node --test dist/services/market-trading-calendar.test.js
```

- 특정 날짜(휴장일·반장·서머타임 경계)를 넣어 캘린더 응답을 확인한다.

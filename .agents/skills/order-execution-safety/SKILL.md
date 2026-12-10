---
name: order-execution-safety
description: Verify order safety before any live or paper order in this repository — policy normalization, allowed-entry KRW, tick/step alignment, duplicate-order suppression, partial-fill handling, and the rule that a missing order id is a failure. Use when AutoTrade could place an order, when an order path is edited, when a broker response looks like success, or before enabling a market lane for live trading.
---

# 주문 실행 안전 (실주문 전 검증)

실주문 사고는 전략이 아니라 **주문 경로**에서 난다. 주문을 내기 전에 아래를 순서대로 통과시킨다.

## 1. 정본 모듈

| 역할 | 파일 |
|---|---|
| 정책 정규화·계획 평가 | `api-server/src/services/trade-automation-risk.service.ts` — `normalizeTradingPolicy`, `evaluateTradingPlan`, `finalAllowedEntryKrw`, `requestedEntryExceedsAllowed` |
| 주문 제출 | `api-server/src/services/trade-execution.service.ts` (+ `trade-execution-pre-submission.test.ts`) |
| 페이퍼 가드 | `api-server/src/services/trade-approval-paper-guard.service.ts` |
| 호가/스텝 | `upbitKrwPriceStep`, `isAlignedToStep` (같은 파일) |
| 호가창/주문 라우트 | `api-server/src/routes/stock-orderbook-core.ts`, `api-server/src/features/member-investment/member-investment.provider.ts` |
| 브로커 프로바이더 | `api-server/src/providers/kiwoom.ts`, `nasdaq-trader.ts` |

## 2. 주문 전 체크리스트 (하나라도 실패하면 주문 금지)

1. **정책 정규화** — `normalizeTradingPolicy` 를 통과한 정책으로만 주문한다(원본 요청 값을 그대로 쓰지 않는다).
2. **허용 금액** — `finalAllowedEntryKrw` 결과를 기준으로 `requestedEntryExceedsAllowed` 가 true 면 차단. 초과분을 "조금 줄여서" 임의 집행하지 않는다.
3. **가격·수량 정렬** — 호가 단위/최소 주문 단위에 맞춘다(`upbitKrwPriceStep`, `isAlignedToStep`). 반올림으로 허용 금액을 넘기면 안 된다.
4. **중복 주문** — 같은 시장·심볼·방향·가격대의 주문이 최근 N초 안에 있으면 재전송하지 않는다(재시도 루프·타임아웃 후 재전송이 대표 사고).
5. **부분 체결** — 부분 체결은 "실패"도 "완료"도 아니다. 주문 id + 체결 수량 + 잔량을 함께 보고한다.
6. **성공 판정** — 주문 id/응답 코드가 없으면 **실패**다. HTTP 200 이라도 주문 id 가 없으면 성공으로 보고하지 않는다.
7. **페이퍼/실거래 분리** — `shadowOnly`/paper 행은 실주문 증거가 아니다. live 로 승격하려면 `paper-forward-evidence-audit` 를 먼저 통과한다.
8. **드라이런 기본** — 새 경로·새 시장은 `dryRun` 으로 1회 실행해 요청 payload(수량·금액·스텝)를 확인한 뒤에만 실집행한다.

## 3. 검증 명령

```bash
cd api-server && npm test                  # 주문/체결 서비스 테스트 포함
node --test dist/services/trade-execution-pre-submission.test.js   # 빌드 산출물 기준
```

- 변경 후 `trade-execution-pre-submission` 계열 테스트가 **통과하지 않으면 배포 금지**.
- 주문 경로를 손댔으면 `differential-review` 로 되돌림(회귀) 위험을 함께 본다.

## 4. 보고 형식

```
• 시장/심볼: KR_STOCK 005930 / BTCUSDT
• 요청: 10주 @ 71,000 (710,000 KRW)
• 허용: 650,000 KRW → 차단 (초과 60,000)
• 사유: ALLOWED_ENTRY_EXCEEDED
• 주문 id: 없음 → 실패로 기록
```

## 5. 금지

- 허용 금액을 넘겼는데 수량을 임의로 깎아 집행
- 타임아웃 후 응답 확인 없이 같은 주문 재전송
- 부분 체결을 전량 체결로 집계
- paper 결과를 live 성과로 합산

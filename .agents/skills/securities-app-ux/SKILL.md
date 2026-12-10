---
name: securities-app-ux
description: Apply Korean securities-app UI conventions in this repository — number and currency formatting, up/down colors, order confirmation, user-facing copy for order states (accepted/partial/filled/rejected), stale/last-updated marks, empty vs zero states, and mobile-first layout. Use when building or reviewing balance, quote, order, or signal screens, when deciding what text to show the user for an order result, or when numbers look wrong/rounded on the dashboard.
---

# 증권 앱 UX (잔고 · 호가 · 주문 · 신호 화면)

금융 화면의 오류는 "보기 불편"이 아니라 **오판**이다. 숫자와 상태 표기를 고정한다.

## 1. 정본

| 역할 | 파일 |
|---|---|
| 대시보드 UI | `research-dashboard/public/app.js`, `styles.css`, `index.html` (`server.mjs` 정적 서빙) |
| 표시 계약 | `evidence-ui-contract/evidence-display-contract.mjs` |
| 디자인 가이드 | 스킬 `web-design-guidelines`, `frontend-design` |

## 2. 규칙

1. **숫자 포맷** — 통화는 `1,234,500원` / `$1,234.50`, 수량은 코인 소수 8자리까지(불필요한 0 제거), 퍼센트는 소수 2자리. 반올림은 표시에서만, 계산은 원값.
2. **등락 색상** — 국내 관례: 상승 빨강 / 하락 파랑. 색만으로 상태를 전달하지 말고 `▲/▼`·부호를 함께.
3. **기준 시각** — 모든 시세·잔고에 `기준 시각` 표시. `STALE` 이면 흐리게 + "지연" 배지.
4. **빈 값 vs 0** — `null` 은 `—`(대시), 0 은 `0`. `NaN`/`undefined` 노출 금지.
5. **주문 전 확인** — 수량·예상 금액·수수료·세금을 한 화면에서 확인 후 제출(확인 없이 즉시 전송 금지).
6. **상태 표기** — 접수 / 부분체결 / 체결 / 취소 / 거부를 구분. 부분체결은 잔량을 함께 표시.
7. **모바일 우선** — 한 손 조작, 최소 터치 44px, 표는 가로 스크롤 대신 핵심 열 우선.
8. **접근성** — 대비 4.5:1, 포커스 링 유지, 색맹 대비 부호 병기.

## 3. 점검

```bash
cd research-dashboard && npm test && npm run check
```

- 화면을 바꾸면 (a) null/0/지연 (b) 부분체결 (c) 모바일 폭 3가지를 확인한다.

## 4. 금지

- 로딩 중 가짜 0 표시
- 반올림된 값으로 손익 계산
- 색상만으로 상승/하락 전달
- 확인 없이 주문 전송

---
name: kr-market-compliance
description: Keep this repository's user-facing wording inside Korean market regulation boundaries — no guaranteed returns, no unlicensed advisory phrasing, clear past-performance disclaimers, and masked account data. Use when writing Telegram signal messages, dashboard copy, marketing text, or any output that names a stock or coin with a direction.
---

# 국내 증시 문구 · 규제 가드

앱/알림 문구 한 줄이 유사투자자문이나 허위 표시가 될 수 있다. 문구를 쓰기 전에 등급을 매긴다.

## 1. 적용 대상

| 대상 | 파일(예) |
|---|---|
| 텔레그램 신호 메시지 | `api-server/src/services/telegram-signal-message-v2.service.ts` |
| 시장 브리프 | `api-server/src/services/telegram-market-brief.service.ts` |
| 대시보드 문구 | `research-dashboard/public/index.html`, `app.js` |

## 2. 금지 문구 (위험도 높음)

- "수익 보장", "원금 보존", "무조건 오릅니다", "확정 수익"
- 특정 종목에 대한 매수/매도 **권유**(근거·리스크 없이 방향만 제시)
- 백테스트 성과를 미래 성과처럼 표기("이 전략은 연 30% 벌어줍니다")
- 계좌번호·잔고 등 민감정보를 마스킹 없이 노출

## 3. 허용/권장 표현

- "과거 데이터 기준 결과입니다. 미래 성과를 보장하지 않습니다."
- "신호: 조건 충족(근거: A, B). 투자 판단과 책임은 사용자에게 있습니다."
- 수치에는 항상 기준 기간·비용 반영 여부를 붙인다(`tax-and-fees-kr`, `cost-model-approval`).

## 4. 점검 절차

1. 새 문구를 `rg` 로 뽑아 위 금지어 목록과 대조한다.
2. 방향성 문구가 있으면 근거(데이터·기간)와 리스크 문장을 같은 화면/메시지에 넣는다.
3. 성과 수치는 세전/세후·기간·비용 반영을 명시한다.

## 5. 한계 (정직하게)

- 이 스킬은 **문구 가드**다. 법률 검토를 대체하지 않는다. 실제 서비스 문구는 변호사/컴플라이언스 검토가 필요하다고 표시한다.

---
name: alerting-rules
description: Design and audit notification behavior in this repository — three signal types (accepted/done/failed), duplicate suppression keys, quiet hours, failure reasons, and the ban on edits that never notify. Use when adding or changing Telegram alerts, when users say "작업이 끝난지 모르겠다", when duplicate alerts fire, or when an alert could be mistaken for a trade signal.
---

# 알림 규칙 (텔레그램 · 신호 알림)

알림은 **상태 변화**를 알리는 것이지, 진행 로그를 중계하는 것이 아니다.

## 1. 정본

| 역할 | 파일 |
|---|---|
| 게이트웨이 완료 표식 | `tools/app-audit/gateway-control/own-gateway.mjs` — `turnFooter`, `finishTurn` |
| 텔레그램 알림 서비스 | `api-server/src/services/telegram-notification.service.ts`, `notification.service.ts` |
| 신호 메시지 | `api-server/src/services/telegram-signal-message-v2.service.ts` |
| 지능 워커 | `api-server/src/services/telegram-intelligence-worker.service.ts` |

## 2. 규칙

1. **알림 종류는 3개** — 접수(ACK) / 완료 / 실패. 중간 진행은 같은 메시지 **편집**으로만.
2. **긴 작업은 완료를 새 메시지로** — 텔레그램 편집은 푸시 알림을 주지 않는다. 기준(기본 60초) 초과 턴은 결과를 새 메시지로 보낸다(`notifyAfterMs`).
3. **중복 억제 키** — `시장+심볼+신호종류+가격대`(또는 이벤트 id). 같은 키는 창(window) 내 1회.
4. **야간/휴장 무음** — 알림 정책에 quiet hours 를 두고, 무음 구간에도 실패는 기록에 남긴다.
5. **실패는 원인 포함** — `code`, `reason`, 원문 1줄. "실패"만 보내면 재현이 불가능하다.
6. **신호로 오인 금지** — 리서치/점검 알림에 매수·매도처럼 읽히는 문구를 쓰지 않는다.

## 3. 점검

```bash
rg -n "editMessage|sendMessage" tools/app-audit/gateway-control/own-gateway.mjs | head
cd api-server && npm test
```

- 새 알림을 추가하면 (a) 중복 억제 키, (b) 무음 정책, (c) 실패 시 문구를 함께 정의한다.

## 4. 금지

- 편집만 하고 끝내기(사용자는 완료를 알 수 없다 — 실측 2026-12-07)
- 같은 실패를 5초마다 반복 전송
- 알림 본문에 검증되지 않은 수치/추정 수익률 넣기

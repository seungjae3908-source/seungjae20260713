---
name: incident-runbook
description: Handle operational incidents in this repository in a fixed order — classify symptom, check state, stop safely, isolate provider versus gateway versus app, recover, and record evidence. Use when a service is down or crash-looping, the Telegram gateway stops replying, a provider is down, or orders fail. Not for plain stop/resume/continue commands (those are control commands, not incidents).
---

# 장애 대응 런북 (게이트웨이 · 데이터 · 주문)

장애 때 가장 위험한 것은 **확인 없는 재시작**이다. 순서를 고정한다.

## 1. 상태 확인 (먼저, 항상)

```bash
cd /root/seungjae20260713
node tools/app-audit/gateway-control/controller.mjs --state-root /var/lib/investment-research-production status
systemctl is-active goose-own-gateway goose-gateway-control-poll goose-gateway-control-dispatch goose-gateway-control-bridge
tail -5 /root/qa-staging/data/gw-control-logs/own-gateway.log
```

- 이벤트 원장: `/var/lib/investment-research-production/ai-dev-loop/control/commands.jsonl`
- 미러/수신 기록: 같은 디렉터리의 `mirror.jsonl`, `own-gateway-offset.json`

## 2. 분류 → 조치

| 증상 | 확인 | 조치 |
|---|---|---|
| 텔레그램 무응답 | `OWN_RECEIVED` 로그 유무, 409 Conflict | 수신기 단일 소비자 확인(하나만 active), 재시작은 마지막 수단 |
| 작업이 안 멈춤 | `status` 의 state/PID | `ask --text "멈춰"` → 그래도 살아있으면 PID 직접 확인 |
| 주문 실패 | 주문 id 유무, 브로커 응답 | id 없으면 실패로 기록, 재전송 금지(`order-execution-safety`) |
| 시세 없음/이상 | 프로바이더 응답, 캐시 마지막 시각 | `market-data-pipeline` 순서로 격리 |
| 재시작 루프 | `journalctl -u <unit> -n 50` | 설정 오류 먼저 읽기(중복 확장·경로 오류) |

## 3. 안전 정지 vs 재시작

- **정지가 먼저**: 실주문이 살아있으면 `controller stop` 으로 멈춘 뒤에 서비스를 만진다.
- 재시작은 최대 1회. 두 번째 재시작 전에 로그에서 원인을 찾는다(같은 실패를 반복하지 않기 위해).

## 4. 사후 기록

- 원인·영향 범위·복구 시각·재발 방지 1줄을 남긴다(문서 또는 이벤트 로그).
- 같은 원인이 두 번 나오면 런북/테스트로 고정한다.

## 5. 금지

- 원인 확인 없이 `systemctl restart` 반복
- 진행 중 턴을 SIGKILL 로 끊고 세션 DB 손상 방치
- 장애를 "일시적"으로 보고하고 증거 없이 종료

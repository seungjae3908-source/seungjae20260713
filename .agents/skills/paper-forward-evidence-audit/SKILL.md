---
name: paper-forward-evidence-audit
description: Audit paper-trading and forward-test results in this repository against its own evidence contract — shadowOnly rows, missing cost-table approval, nonzero private-request/order counts, null-vs-zero handling, and heuristic fallback values. Use when someone asks whether paper forward is "ready", reports a forward Sharpe/PnL, or proposes promoting a strategy to the next stage.
---

# Paper Forward 증거 감사 (seungjae20260713 전용)

이 저장소의 페이퍼/포워드 결과는 **자기 증거 계약**을 만족할 때만 "준비됨"으로 취급한다.
이 스킬은 그 계약을 실제 파일로 확인하고, 없으면 **통과시키지 않는다**.

## 대전제 (위반 시 즉시 `BLOCKED`)

1. **없는 값을 0으로 채우지 않는다.** 값이 없으면 `null`, 상태는 `MISSING` / `INSUFFICIENT`.
2. **`shadowOnly: true` 행(모의 체결)은 "실전 Forward 증거"가 아니다.** `ready=false`.
3. **비용 테이블 해시가 사람 승인 이력에 없으면** 성과를 인정하지 않는다.
4. **privateRequestCount / financialMutationCount / orderCount 는 전부 0**, `liveTrading === false`.
5. **휴리스틱 대체값 금지.** 적정가·목표가·손절가를 `currentPrice * 비율` 로 만들지 않는다 (`.agents/memory/no-fake-data-rules.md`).
6. 실주문·비공개 API·무승인 배포는 이 스킬의 범위 밖이며, 발견 시 즉시 보고한다.

## 1단계: 계약 검증기 실행 (읽기 전용)

```bash
cd market-prediction-lab

# 정본 증거 검증 — ready=false면 exit code 2
node scripts/validate-paper-forward-evidence.js
```

- `market-prediction-lab/scripts/validate-paper-forward-evidence.js` →
  `src/paper-forward-evidence-runtime-v1.js` 의
  `validateCanonicalPaperForwardEvidence()` 호출.
- 출력은 JSON. `ready`, 각 사유 코드, 결측 필드를 그대로 인용한다.
- **스크립트를 수정해서 통과시키지 않는다.** 실패 사유를 보고하는 것이 목적이다.

## 2단계: 산출물 재집계 (필요할 때만)

```bash
cd market-prediction-lab
node scripts/build-paper-forward-evidence.js --json
# 특정 시장만: --market CRYPTO_FUTURES | CRYPTO_SPOT | KR_STOCK | US_STOCK
```

이 스크립트의 원칙(파일 헤더에 명시됨):
- 새 시뮬레이터를 만들지 않고 **이미 쌓인 `paper-ledger.jsonl` 행만 집계**한다.
- `shadowOnly=true` 행은 실전 Forward 증거로 쓰지 않는다.
- `costs.json` 해시가 승인 이력에 없으면 `ready=false`.

## 3단계: 무권한/무주문 확인 (아티팩트가 있을 때)

```bash
# 코호트 비용 윈도우 정합성
node ops/verify-paper-forward-genuine-cost-window.mjs

# 활성화/런타임 아티팩트 검증 (40자 SHA 필요)
node ops/verify-production-paper-forward-readiness.mjs --activation-artifact <file> <sha40>
node ops/verify-production-paper-forward-readiness.mjs --runtime-artifact    <file> <sha40>
```

검사 항목: `privateRequestCount=0`, `financialMutationCount=0`, `orderCount=0`,
`liveTrading=false`, `disabledSentinelPresent=false`, `rawCredentialsExposed=false`,
4개 시장 레인(`CRYPTO_FUTURES`/`CRYPTO_SPOT`/`KR_STOCK`/`US_STOCK`) 전부 `READY`.

## 4단계: 회귀 테스트

```bash
cd market-prediction-lab
node --test tests/paper-forward-evidence.test.js
node --test tests/paper-forward-schedule-runtime-v1.test.js tests/paper-scheduler-driver-v1.test.js
```

## 판정 기준표 (출력에 그대로 사용)

| 항목 | 통과 조건 | 실패 시 |
|---|---|---|
| `ready` | `true` | `BLOCKED` — 사유 코드 인용 |
| 체결 출처 | `shadowOnly=false` 행 존재 | `INSUFFICIENT` — 모의 체결만 있음 |
| 비용 승인 | `costs.json` 해시 ∈ 승인 이력 | `BLOCKED` — 미승인 비용 |
| 무권한 | private/mutation/order = 0 | `BLOCKED` — 권한 초과 |
| 실거래 | `liveTrading=false` | `BLOCKED` — 즉시 중단 |
| 결측 처리 | `0` 대신 `null`/`MISSING` | `BLOCKED` — 데이터 조작 위험 |
| 표본 수 | 거래 수·기간 명시 | `INSUFFICIENT` — 유의성 없음 |
| OOS | 워크포워드/OOS 구간 존재 | `walk-forward-validation` 스킬로 재검증 |

## 출력 형식

```
[Paper Forward 감사]
판정: READY | INSUFFICIENT | BLOCKED
근거: <실행한 명령 + 핵심 출력 라인>
사유: <코드/필드>
조치: <다음 단계 1~3개>
```

- 수치를 새로 만들지 않는다. 인용은 실제 출력에서만.
- Sharpe/PnL을 보고할 때는 **표본 수·기간·비용 반영 여부**를 함께 적는다.
- "수익 가능", "안전" 같은 단정 표현 금지. 증거 상태만 보고한다.

## 관련 파일

- `market-prediction-lab/src/paper-forward-evidence-runtime-v1.js`
- `market-prediction-lab/scripts/build-paper-forward-evidence.js`
- `ops/verify-paper-forward-genuine-cost-window.mjs`
- `ops/verify-production-paper-forward-readiness.mjs`
- `ops/run-paper-forward-one-shot-close.mjs`, `run-paper-forward-flat-snapshot-republish.mjs`, `run-paper-forward-risk-window-rollover.mjs`
- `docs/manual-paper-owner-handoff-20260917.md`
- `docs/HANDOVER.md` §1.3 (Fail-Closed / No-Look-Ahead / Evidence-Based)

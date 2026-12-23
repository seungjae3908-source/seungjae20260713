---
name: api-contract-guard
description: Keep the api-server HTTP contract and the dashboard UI in sync in this repository — additive-only field changes, null-vs-zero rules, fixed error shapes, unit and timezone notation, and the evidence display contract. Use when changing an API response, when the UI shows empty/0/NaN, when adding a screen field, or before deploying both sides together.
---

# API 계약 가드 (api-server ↔ 대시보드)

화면이 깨지는 원인은 대개 "필드가 사라짐" 또는 "null 을 0 으로 표시"다. 서버·UI 를 같은 계약으로 묶는다.

## 1. 정본

| 역할 | 파일 |
|---|---|
| 라우터 마운트·정적 서빙 | `api-server/src/app.ts` (`app.use("/api", router)`, `app.get("/api/healthz")`) |
| 표시 계약 | `evidence-ui-contract/evidence-display-contract.mjs` (+ `.test.mjs`) |
| 대시보드 UI | `research-dashboard/public/app.js`, `research-dashboard/server.mjs` |
| 서버 테스트 | `api-server/test.mjs` (`npm test`) |

## 2. 계약 규칙

1. **추가만 허용** — 필드 추가는 자유. 이름 변경·삭제·의미 변경은 UI 를 같은 배포에 고치고, 불가하면 새 필드를 병행 제공한다.
2. **null ≠ 0** — 값이 없으면 `null` + 상태(`MISSING`/`INSUFFICIENT`). 0 은 "실제로 0"일 때만.
3. **타입 고정** — 같은 필드가 어떤 응답에서는 string, 어떤 응답에서는 number 이면 안 된다. 금액은 단위를 이름에 넣는다(`krw`, `usd`, `qty`).
4. **에러 형태 고정** — 실패는 `{ok:false, reason}` 형태로 통일하고, 사람이 읽을 문구는 별도 필드.
5. **시간** — ISO8601 + 시간대 표기. KST/UTC 를 섞지 않는다(`asOf`, `asOfKst` 구분).
6. **부분 실패** — 프로바이더 일부 실패 시 전체 500 이 아니라 부분 결과 + 실패 목록을 반환한다.

## 3. 변경 절차

1. 서버 응답 변경 → `evidence-display-contract` 테스트에 케이스 추가(null/0/누락).
2. UI 가 읽는 필드를 `rg` 로 확인: `rg -n "<필드명>" research-dashboard/public/app.js`
3. `api-server` 테스트 + 대시보드 `npm test` 모두 통과해야 배포.
4. 배포 후 `/api/healthz` 와 실제 화면 1개를 스모크 확인(값이 0/빈칸이면 즉시 롤백 판단).

## 4. 금지

- UI 에서 `value || 0` 로 null 을 0 으로 덮기
- 서버에서 필드명을 조용히 바꾸고 UI 를 나중에 고치기
- 실패를 HTTP 200 + 빈 배열로 반환(장애가 정상처럼 보인다)

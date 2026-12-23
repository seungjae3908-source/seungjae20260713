# 유동성/부분체결 보정 코호트 v4 설계 초안 (2026-12-23)

## 1. 배경 — v3가 더 이상 쓸 수 없는 이유
- 유동성 V3 예측 코호트: `2026-09-24T15:17:00Z` ~ `2026-11-06T07:17:00Z` (1시간 슬롯 1024개).
- 부분체결 V3 코호트: `endExclusiveUtc = 2026-11-06T07:17:00Z` (동일 종료).
- 현재 시각(2026-12-23) 기준 캡처는 계약상 `POST_COHORT_ATTEMPT` → `prospectiveSlotCredit = 0`.
  `backfillCredit / replayCredit / syntheticCredit / manualCredit = 0` 하드코딩.
- 활성화 바인딩 검증(`verifyActivationBinding`)이 승인 댓글 ID·기준 main SHA·동결 시각을
  소스 상수로 강제하므로 JSON 수정만으로는 재개 불가.

## 2. 무엇을 새로 만들어야 하는가
1. **새 코호트 계약(v4)** — 설정 JSON + 소스 상수 + 검증 로직.
2. **동결(freeze) 승인 기록** — 이슈 #838(정책) / #23(Release Control)에 사람 승인 댓글.
3. **활성화 바인딩 PR** — 새 comment id / numeric freeze digest / cutover 시각 반영.
4. **6/6 Application CI** (`futures-public-network-smoke.yml`, workflow_dispatch, main, attempt 1) 통과.
5. **활성화 댓글** — 이슈 #1555에 OWNER 계정으로
   `/authorize-public-only-partial-fill-v3-schedule-activation <mainSHA> <bindingDigest>` 형식
   (v4에서는 명령어/이슈 제목이 바뀔 수 있음 — 워크플로 게이트 수정 필요).
6. **예측 슬롯 캡처 누적** → OOS split index → calibration artifact → runtime measurement →
   firewall → `supplemental-cost-evidence.json` → `PAPER_FORWARD_SUPPLEMENTAL_COST_EVIDENCE_PATH`.

## 3. 권장 파라미터 (초안, 사람 승인 필요)
### A안 — 최소 슬롯(빠른 해제)
- `totalSlotN = 48`, `splits = TRAIN 24 / VALIDATION 12 / OOS 12` (기존 capture-seam-v3 최소치와 동일).
- `slotCadenceMs = 3600000`, `triggerMinutesUtc = [17, 27, 37]`, `scheduledAttemptNPerSlot = 3`.
- `cutoverStartMs`: 승인 머지 직후 다음 UTC `:17` (예: `2026-12-24T00:17:00Z`).
- 필요 캡처: 최소 48시간(2일) 연속.

### B안 — 현행 규모 유지
- `totalSlotN = 1024`, `splits = 512 / 256 / 256`.
- 필요 캡처: 1024시간(약 43일).

두 경우 모두 부분체결(partial-fill) 코호트도 별도 동결·승인이 필요하다.

## 4. 수정 대상 파일(예상)
- `market-intelligence-sidecar/config/public-forward-liquidity-successor-schedule-reliability-v4.json`
- `market-intelligence-sidecar/config/public-forward-liquidity-successor-schedule-reliability-activation-v4.json`
- `market-intelligence-sidecar/src/public-forward-liquidity-successor-schedule-reliability-v3.mjs` (v4 상수/검증)
- `market-intelligence-sidecar/src/public-forward-liquidity-successor-schedule-seam-v1.mjs` (v4 슬롯 파생)
- `.github/workflows/public-forward-liquidity-successor-scheduled-capture.yml` (게이트/명령어)
- `api-server/src/services/public-forward-partial-fill-v3-cohort-freeze.service.ts` 등 부분체결 동결 상수

## 5. 안전 불변식 (유지)
- 합성/재생/백필/수동 크레딧 금지, unknownIsZero=false.
- 실행 권한 없음(executionAuthority NONE) — 보정 증거는 연구 게이트 통과용일 뿐.
- 캡처 슬롯은 실제 스케줄 실행(1회차)만 크레딧.

# 라운드 51 보고 — 선행 정비 3종 + 대시보드·매매일지 연속 완성

> 기준 시각 2026-12-04 22:05 KST · 브랜치 `agent/research-ui-markets-20261202` · HEAD `1c91242316`

## 1. 보호 무결성 (전/후 동일)

| 항목 | 전 | 후 |
|---|---|---|
| 브랜치 / HEAD | agent/research-ui-markets-20261202 / 1c91242316 | 동일 |
| 크론 | 42줄, sha1 `d4fb7615…d32f18` | 동일(미수정) |
| disabled research 타이머 | 9종 | 9종(접촉 0) |
| PM2 | 26/26 online | 26/26 online(재시작 0) |
| /healthz · /api/health (8080) | 200 / 200 | 200 / 200 |
| BTC Grid PID | 4022323 | 4022323 |
| 검색기 sha256 | e2194b3f…6b873 | 동일 |
| 보호 스냅샷 | manifest 40개 기준 HEAD 40/40 | 40/40 (사이클 러너 `protection.ok=true, changed=[]`) |
| 안전 잠금 | executionAuthority=NONE, liveTrading=false, paidFallback=false | 동일 |

정직 기록: 작업 트리에는 **2026-12-01 자 선행 미커밋 변경** `market-prediction-lab/scripts/run-research-loop.js` 1건이 남아 있다(HEAD 내용은 manifest 해시와 일치). 이번 라운드에서 만들거나 수정한 변경이 아니다.

## 2. 선행 정비 3종

### 2-1. ITEM_RUNCOMMAND_SET — DONE
- `planItemUpdateV1` / `applyItemUpdateV1`: 항목 필드만 수정, `mergeHistory` 에 `event="ITEM_RUNCOMMAND_SET"` + `fields` + `countsBefore/After` 기록, 불변 필드(id/status/dedupeKey/addedRound) 보호, 백업 후 원자적 쓰기.
- `runCommand` 는 계약 v2 허용 목록(NODE_TEST_TS_SINGLE / NODE_TEST_LEGACY / TSC_NOEMIT_PROJECT)으로 사전 검증하고, 목록 밖이면 `RUN_COMMAND_NOT_ALLOWED` 로 거부.
- 복수 명령은 `runTests` 가 `commands[]` 로 **명령별 결과·실패 사유를 개별 기록**하고 첫 실패에서 중단.
- 이번 라운드 실제 사용: `P2-JOURNAL-DEDICATED-VIEW` 의 `evidenceRefs` 에 `app-sidebar.tsx` 추가(라우트+메뉴 동시 수정 필요) — 큐 sha `e94bdf4e2a1e`, 카운트 불변.

### 2-2. DeepSeek 출력·파싱 안정화 — DONE
- 프롬프트 파일 본문을 300줄 창(head 150 + tail 150, middle omitted)으로 제한.
- `finish_reason='length'` → `DEEPSEEK_PATCH_TRUNCATED` 로 분리하고 응답 문자수 기록.
- 이번 라운드 추가: `parseModelJsonV1` **2차 복구** — ` ```diff ` 펜스, 또는 `--- a/` + `+++ b/` 원문 diff 를 추출해 `recovered:true` 로 반환. diff 가 없으면 여전히 `null`(fail-closed).
- 실효 확인: 라운드51 1차 시도는 `DEEPSEEK_PATCH_UNPARSEABLE:stop:chars=2963`, 2차 시도는 파싱을 통과해 `PATCH_CONTEXT_MISMATCH` 단계까지 진행 → 파싱 실패가 병목이 아니게 됨.
- 원복 동작 유지: 실패·충돌 시 `restoreOriginalsV1` 로 원복, 원장 `TASK_PATCH_ROLLED_BACK`. 이번 2회 실패 모두 작업 트리 잔존 0.

### 2-3. 매매일지 FE 테스트 경로 — DONE
원인: 5종 테스트가 확장자 없는 상대 import(`from './error-reason'` 등)를 사용해 Node ESM 이 `ERR_MODULE_NOT_FOUND` 로 즉시 실패했고, 저장소에 `tsx`/`vitest` 가 없어 `npm run test:unit`(tsx) 경로도 실행 불가였다.

조치: 테스트 파일의 상대 import 5곳에 `.ts` 확장자를 명시(소스 모듈 무변경).

| 테스트 | 수정 전 | 수정 후 |
|---|---|---|
| ui-error-state-guards | pass 0 / fail 1 | **pass 5 / fail 0** |
| journal-safety-display | pass 0 / fail 1 | **pass 4 / fail 0** |
| ui-data-consistency | pass 0 / fail 1 | **pass 4 / fail 0** |
| display-count | pass 0 / fail 1 | **pass 6 / fail 0** |
| research-center-status-display | pass 0 / fail 1 | **pass 3 / fail 0** |

실행되지 않은 항목을 PASS 로 처리하지 않았다 — 수정 전 0/1 실패를 먼저 기록했다.

## 3. 두 항목 처리 결과

### 3-1. P2-DASHBOARD-FOUR-MARKET-AGGREGATION — DONE
- 변경 파일: `stock-analyzer/src/pages/home.tsx` (+17)
- 테스트: `node --test stock-analyzer/src/lib/dashboard-four-market-contract.test.ts` → **3/3 pass (테스트 3건, 단언 6개)**
- 교차검토: Gemini/Groq **AGREED** → 자동 DONE. 원복 불필요.
- 큐 전이: OPEN→DONE, counts 82/12/62/8, sha `c344c883eb1e`.

### 3-2. P2-JOURNAL-DEDICATED-VIEW — DONE (3차 시도)
| 시도 | 결과 | 처리 |
|---|---|---|
| 1 | `DEEPSEEK_PATCH_UNPARSEABLE:stop:chars=2963` | 격리, 트리 변경 0 |
| 2 | `PATCH_CONTEXT_MISMATCH:app-sidebar.tsx` | 격리, 원복(잔존 0) |
| 3 | 패치 적용 → 계약 테스트 6/6 → Gemini/Groq **AGREED** | **DONE 전이** |

- 300초 재개 가드 경과(13:40:16Z → 13:59:04Z) 확인 후 진행.
- 변경 파일: `App.tsx`(+14: lazy import·`JournalPage` 래퍼·`<Route path="/journal">`), `app-navigation.ts`(+9: `APP_ROUTES.journal`·`JOURNAL_ROUTE_PRESENTATION`·`APP_NAVIGATION` 메뉴), `journal-route-contract.test.ts`(6종으로 확장).
- 검증 내역:
  - 라우트: `/journal` → `JournalPage`(`<main aria-label="매매일지">`) → `UnifiedTradeJournalPanel`
  - 메뉴: `APP_ROUTES.journal` → `APP_NAVIGATION`(assets 그룹) → `SIDEBAR_NAVIGATION` 경유 사이드바 노출, `resolveAppRoutePresentation` 이 `JOURNAL_ROUTE_PRESENTATION` 반환
  - 목록/상세: `unified-journal-list` ↔ `unified-journal-detail` 연결
  - 빈/오류 구분: 빈 목록은 `unified-journal-empty-filter-result`, 오류는 `error` 조건 + `role="alert"` — 서로 다른 분기
- 미검증 한계: 브라우저·인증 세션 부재로 실제 렌더링/실데이터 조회는 미확인, 전체 `tsc` 타입체크도 미실행.

## 4. 큐 및 보류 상태
- `docs/app-audit-next-queue.json`: **total 82 / OPEN 11 / DONE 63 / BLOCKED 8**, round 49, sha256 `c1f5efd3a17c…`
- 비보호 OPEN 잔여: **0건** (승인 대기 11건만 OPEN 으로 남음)
- 승인 대기 11건: 미변경(일괄 승인 없음)
- BLOCKED 8건: 미변경
- `RESEARCH_OPS_TELEGRAM_*` 401: 미변경(토큰 교체·원문/마스킹 출력 없음)
- `build-next-queue.mjs`: 미실행(동결 유지), 실주문 0 / PM2 재시작 0 / 운영 배포 0 / main push 0

## 5. 테스트 총괄
- AI 개발 루프 도구: **93/93 pass** (unified-diff 9/9 포함)
- 매매일지 FE 5종: **22 assertions pass**
- 대시보드 계약: **3/3 pass**
- 매매일지 계약: **6/6 pass**

## 6. 판정
**완료** — 선행 정비 3종 DONE, 대시보드 4시장 집계 DONE, 매매일지 전용 화면 DONE(3차 AGREED). 비보호 OPEN 0건.

남은 것은 승인 대기 11건과 BLOCKED 8건이며, 이번 라운드에서 변경하지 않았다.

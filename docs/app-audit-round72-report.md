# ROUND 72 — Canonical Trade Journal Fixture Repair + Test Group Reclassification

작성 2026-12-05 · 브랜치 `agent/research-ui-markets-20261202` · HEAD `1c9124231`
승인 범위: **A1 + A2**. 제품 코드 **0줄**.

---

## 1. 작업 전 보호 상태 (Round 71 종료 상태와 대조)

| 항목 | Round 71 종료 | Round 72 시작 | 판정 |
|---|---|---|---|
| branch | agent/research-ui-markets-20261202 | 동일 | ✅ |
| HEAD | 1c9124231 | 1c9124231 | ✅ |
| protected manifest | 39/40 (diff=`scripts/run-research-loop.js`) | 39/40 (동일) | ✅ |
| cron | 42줄 / d4fb761517bd | 42 / d4fb761517bd | ✅ |
| PM2 | 26/26 | 26/26 | ✅ |
| health | 200/200 | 200/200 | ✅ |
| BTC Grid daemon | PID 4022323 | 4022323 | ✅ |
| queue | 82 / 11 / 63 / 8, sha c1f5efd3a17c | 동일 | ✅ |
| 사전 미커밋 | test.mjs `acafa9b2…`, package.json `6ab7b4d9…`, run-research-loop.js `a68fe057…` | 동일 | ✅ |
| 실행 플래그 | NONE / false | 변경 시도 0 | ✅ |

→ 불일치 0. 중단 조건 미발생.

---

## 2. A1 변경 파일과 정확한 diff

`api-server/src/services/unified-trade-journal-canonical-binding.service.test.ts` — **+5 / −0**

```diff
@@ -66,6 +66,11 @@ function syncedJournalPayload(overrides: Record<string, unknown> = {}) {
   return {
     id: 'journal-1',
     tradeId: 'trade-authenticated-1',
+    // PaperJournalEntry.orderId is required (paper-trading.types.ts) and the same
+    // broker order identity is stored on the authenticated owner journal entry.
+    // ownerJournalMatchesTrade() compares these two values, so a synced payload
+    // without orderId can never represent the same trade as the owner state.
+    orderId: 'order-1',
     source: 'APP_PAPER',
     status: 'open',
     symbol: 'BTCUSDT',
```

- assertion 삭제·완화 **0**. 기대 상태(`NOT_AVAILABLE`/`VERIFIED`/`MISMATCH`/reason 문자열) **전부 그대로**.
- 8개 테스트 본문·이름 **무변경**. 변경은 fixture 1필드(+설명 주석 4줄)뿐.

---

## 3. `orderId` 값의 출처와 일치 근거

| 근거 | 내용 |
|---|---|
| 값의 출처 | 같은 파일 `ownerState()`가 만드는 **인증된 owner 원장 항목의 `orderId: 'order-1'`** (193행). 임의 상수 아님 — 테스트가 이미 "동일 거래"로 선언한 두 레코드의 실제 주문 식별자 |
| 타입 계약 | `paper-trading.types.ts:183` `PaperJournalEntry.orderId: string` — **필수 필드** |
| 저장 경로 | `paper_journal_entries.payload` = 클라이언트 `PaperJournalEntry` **원본** 저장 → production APP_PAPER 레코드는 항상 `orderId` 보유 |
| 비교 계약 | `unified-trade-journal-canonical-binding.service.ts:220` `owner.orderId === trade.initialEntry.orderId` |
| 유도 경로 | `unified-trade-journal.service.ts:881` `orderId: nullableText(payload.orderId,160) ?? id` → payload에 orderId가 없으면 `tradeId`로 대체되어 owner의 `order-1`과 **구조적으로 일치 불가** |
| 동일 의미 여부 | 양쪽 모두 **브로커 주문 식별자**(journal entry의 `orderId`, unified cycle의 `initialEntry.orderId`). 동일 개념이며, 값이 다르면 "같은 거래"가 아니다 |

⇒ production 비교 조건을 완화하지 않고, **production 데이터 형태에 fixture를 맞췄다**.

---

## 4. 대상 테스트 8개 각각의 결과

`node test.mjs ungroupedDrift` (이동 직전, RC=0)

| # | 테스트 | 결과 |
|---|---|---|
| 1 | missing authenticated owner readback keeps APP_PAPER binding unavailable | **ok** |
| 2 | client-side forged canonicalPaper self-claim is never trusted without owner lineage | **ok** |
| 3 | authenticated owner state plus genuine validation receipt verifies candidate binding | **ok** |
| 4 | synced journal economic identity mismatch fails closed | **ok** |
| 5 | synced journal gross PnL tampering fails closed before candidate binding | **ok** |
| 6 | only full canonical settlement identity sets settlementBindingVerified | **ok** |
| 7 | owner lineage bound to a different deploy SHA cannot verify | **ok** |
| 8 | missing exact DEPLOY_SHA returns fail-closed readback without calling state reader | **ok** |

`# tests 8 / pass 8 / fail 0`

---

## 5. A2 그룹 이동 전후 등록 상태

| 시점 | `ungroupedSafe` | `ungroupedDrift` | `allowedModes` |
|---|---|---|---|
| 이동 전 | 71 파일 | 1 파일(대상) | `…, 'ungroupedSafe', 'candlesContract', 'ungroupedDrift'` |
| 이동 후 | **72 파일**(대상 추가) | **그룹 제거** | `…, 'ungroupedSafe', 'candlesContract'` |

- 대상 파일 등록 횟수: `ungroupedSafe` 내 **정확히 1회**(중복 0), `ungroupedDrift`에서 제거.
- **`ungroupedDrift` 빈 그룹 제거 사유**: 마지막 구성원이 이동해 빈 배열이 되면 `node test.mjs ungroupedDrift` 실행 시 `node --test`에 파일 인자가 0개로 전달되어 **cwd 전체를 스캔**할 위험이 있다. 그래서 그룹과 모드를 함께 제거했고, 모드 호출은 이제 명시적으로 실패한다(아래 8항).
- 다른 파일의 그룹 분류 변경 **0**. 실행 범위 확대·축소 **0**(대상 8개 테스트가 그룹 사이를 이동했을 뿐).

```diff
 groups.ungroupedSafe = [
   path.join(root, 'src/services/unified-trade-journal-average-cost.test.ts'),
+  // Round 72: fixture(syncedJournalPayload)에 필수 orderId 를 반영해 계약 드리프트가 해소됨.
+  // Round 71 판정: 4건 모두 DATA_FIXTURE_INVALID → 이제 8/8 이 실제로 통과하므로 정상 그룹으로 복귀.
+  path.join(root, 'src/services/unified-trade-journal-canonical-binding.service.test.ts'),

-// Round 70 dry-run 에서 … 드리프트로 실패가 확인된 파일.
-groups.ungroupedDrift = [
-  path.join(root, 'src/services/unified-trade-journal-canonical-binding.service.test.ts'),
-];
+// Round 72: … 빈 그룹이 되었다. … 그룹과 모드를 함께 제거한다.
+// (드리프트를 숨긴 것이 아니라, 해당 8개 테스트가 ungroupedSafe 에서 실제로 통과한다.)

-const allowedModes = [..., 'telegram', 'ungroupedSafe', 'candlesContract', 'ungroupedDrift'];
+const allowedModes = [..., 'telegram', 'ungroupedSafe', 'candlesContract'];
```

---

## 6. 그룹별 파일 수 및 테스트 수

| 그룹 | 파일 수 | 실행 테스트 | 결과 |
|---|---|---|---|
| `ungroupedSafe` | **72** (71 → 72) | **546** (538 → 546) | 546 pass / 0 fail, RC=0 |
| `candlesContract` | 1 | 5 | (R70 기준 5/5) |
| `ungroupedDrift` | **0 (제거)** | — | 모드 호출 시 RC=1(Unknown test mode) |
| `phase2` | 불변 | 22 | 22/22, RC=0 (회귀 canary) |
| `phase6` | 불변 | 122 | R70 기준 122/122 (이번 변경과 무관) |
| `phase12` | 불변 | 903 | R70 기준 903/903 (이번 변경과 무관) |

등록 커버리지(api-server/src): **256 / 298** (미등록 42 = 네트워크 22 · WRITE_RISK 18 · ENV 2). 이번 라운드로 미등록이 줄지는 않았고(대상은 이미 등록 상태였음), **분류 위치만 정상화**했다.

---

## 7. `ungroupedSafe` 전체 결과

```
RC=0
# tests 546 / suites 1 / pass 546 / fail 0
```
이전(R70): 538/538. 차이 **+8 = 대상 파일의 8개 테스트**. 그 외 71개 파일 결과 변화 **0**.

---

## 8. `ungroupedDrift` 전체 결과

그룹 제거 후 실행:

```
$ node test.mjs ungroupedDrift
Error: Unknown test mode: ungroupedDrift
RC=1
```
- 이는 **실패 테스트를 숨긴 것이 아니라** 빈 그룹을 없앤 결과다. 대상 8개 테스트는 `ungroupedSafe`에서 **실제로 실행되어 통과**한다(7항).
- Round 70에서 `ungroupedDrift`에 있던 실패 4건은 **테스트 자체가 아니라 fixture 결함**이었고, A1으로 해소됐다(4항).

---

## 9. TypeScript 및 diff 검사

| 검사 | 결과 |
|---|---|
| `api-server` `tsc --noEmit` | **RC=0, 0 errors** |
| `stock-analyzer` `tsc --noEmit` | **RC=0, 0 errors** |
| `node --check api-server/test.mjs` | SYNTAX_OK |
| `git diff --check` | **에러 없음**(공백/충돌 마커 0) |

---

## 10. 제품 코드 변경 0줄 증명

| 증거 | 값 |
|---|---|
| `unified-trade-journal-canonical-binding.service.ts` sha256 | `ed0d2afecc1bf0cf…` — Round 71과 **동일** |
| `git status --porcelain` 해당 파일 | 출력 0줄 (변경 없음) |
| 이번 라운드 변경 파일 | 테스트 1 + `test.mjs` 1 **뿐** |
| API·FE·원장·`.env`·PM2·DB | 변경 0 |

---

## 11. 최종 변경 파일 목록 및 변경 줄 수

| 파일 | 변경 (vs HEAD) |
|---|---|
| `api-server/src/services/unified-trade-journal-canonical-binding.service.test.ts` | **+5 / −0** |
| `api-server/test.mjs` | **+138 / −1** (Round 70의 +136/−1 위에 이번 라운드 **+3 / −1** + 빈 그룹 정리) |
| `docs/app-audit-round72-report.md` · `tools/app-audit/out/ai-dev-loop-round72.json` · `docs/app-audit-master-dashboard.md` | 산출물 |

---

## 12. 보호 상태 전후 비교

| 항목 | 시작 | 종료 | 판정 |
|---|---|---|---|
| branch / HEAD | agent/…20261202 / 1c9124231 | 동일 | ✅ |
| manifest | 39/40 (diff=run-research-loop.js) | **39/40, diff 동일** | ✅ |
| cron | 42 / d4fb761517bd | **42 / d4fb761517bd** | ✅ |
| PM2 | 26/26 | **26/26** | ✅ |
| health | 200/200 | **200/200** | ✅ |
| BTC Grid | 4022323 | **4022323** | ✅ |
| queue | 82/11/63/8, c1f5efd3a17c | **동일** | ✅ |
| `scripts/run-research-loop.js` | `a68fe057…` | **`a68fe057…` 무변경** | ✅ |
| `stock-analyzer/package.json` | `6ab7b4d9…` | **`6ab7b4d9…` 무변경** | ✅ |
| 플래그 | NONE/false | 변경 0 | ✅ |
| 금지 작업 | 계정/storageState/VITE_SUPABASE/.env/PM2/배포/재부팅/main/DB/실주문·개인 API/보호파일·검색기·cron·BTC·run-research-loop | **전부 0건** | ✅ |

---

## 13. 미해결 사항과 다음 작업 후보

| # | 항목 | 상태 |
|---|---|---|
| 1 | 미등록 42건 (WRITE_RISK 18 / 네트워크 22 / ENV 2) | **미실행 유지** — 개별 감사 후 편입 여부 결정 |
| 2 | "필드 누락 vs 값 불일치" 상태 구분(enum 확장) | **CONTRACT_AMBIGUOUS** — Round 71 A4, 보류 |
| 3 | `ungroupedDrift` 모드 제거에 따른 CI 문서/스크립트 참조 | 저장소 내 참조 0 확인 필요(차기 점검) |
| 4 | 인증 필요 화면 E2E(차트 인증 배지·4시장 candles BE 대조) | **BLOCKED(세션 없음)** |
| 5 | 운영 `.env` REAL_ORDER_ENABLED/PRIVATE_TRADING_API_ALLOWED 불일치 | 보고 유지(운영자 판단) |
| 6 | 다음 후보 1순위 | **WRITE_RISK 18건 쓰기 대상 감사**(tmp 여부 확인 → 안전 증명분만 편입) |

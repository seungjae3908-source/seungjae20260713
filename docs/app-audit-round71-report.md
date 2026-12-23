# ROUND 71 — ungroupedDrift 4건 제품 계약 판정 및 수정 영향도 조사 (읽기 전용)

작성 2026-12-05 · 브랜치 `agent/research-ui-markets-20261202` · HEAD `1c9124231`
**제품 코드 0줄 · 테스트 코드 0줄 · fixture 0줄 변경. DB/원장/.env/PM2/패키지/lockfile 무변경. 실주문 0회.**
상태: **APPROVAL_REQUIRED**

---

## A. 4건 각각의 계약 판정

대상 파일: `api-server/src/services/unified-trade-journal-canonical-binding.service.test.ts` (396줄, 8 tests)

| # | 테스트 | 기대값 | 실제값(원본 fixture) | 판정 |
|---|---|---|---|---|
| 1 | `client-side forged canonicalPaper self-claim is never trusted without owner lineage` | `NOT_AVAILABLE` / `CANONICAL_PAPER_LINEAGE_NOT_PRESENT` | `MISMATCH` / **`SYNCED_JOURNAL_OWNER_STATE_MISMATCH`** | **DATA_FIXTURE_INVALID** |
| 2 | `authenticated owner state plus genuine validation receipt verifies candidate binding` | `VERIFIED` | `MISMATCH` / `SYNCED_JOURNAL_OWNER_STATE_MISMATCH` | **DATA_FIXTURE_INVALID** |
| 3 | `only full canonical settlement identity sets settlementBindingVerified` | `VERIFIED` (+ settlement/trigger/fullCost/netPnl sub-flags) | `MISMATCH` / `SYNCED_JOURNAL_OWNER_STATE_MISMATCH` | **DATA_FIXTURE_INVALID** |
| 4 | `owner lineage bound to a different deploy SHA cannot verify` | `CANONICAL_PAPER_OWNER_LINEAGE_MISMATCH` | `MISMATCH` / `SYNCED_JOURNAL_OWNER_STATE_MISMATCH` | **DATA_FIXTURE_INVALID** |

**공통 판정 근거**: 4건의 실제값이 **모두 동일한 코드**(`SYNCED_JOURNAL_OWNER_STATE_MISMATCH`)이며, 이는 테스트가 의도한 검증 지점(각각 lineage 부재 / 정상 VERIFIED / settlement / deploy SHA)에 **도달하기 전**에 발생하는 **동기화 게이트**의 실패다. 게이트를 통과하도록 **production 필수 필드 1개만** fixture에 추가하면 4건을 포함해 **8/8 전부 통과**한다(아래 C-5 실행 증거).

→ 어느 항목도 `IMPLEMENTATION_BUG_CONFIRMED`가 아니며, 테스트 **기대값 자체가 틀린 것도 아니다**(`TEST_EXPECTATION_OUTDATED` 아님). **입력 데이터(fixture)가 실제 계약을 충족하지 못한 경우**다.

---

## B. 구현과 테스트가 불일치한 근본 원인

3단 원인이며, 각각 커밋/실행 증거가 있다.

### B-1. 구현이 더 엄격해진 커밋 (2026-09-24 19:54:08)
`17699e12c fix(journal): harden economic and settlement identity binding`

```diff
 function ownerJournalMatchesTrade(owner: PaperJournalEntry, trade: UnifiedTradeCycle): boolean {
   ...
+    && owner.orderId === trade.initialEntry.orderId
     && sameNumber(owner.grossPnl, trade.grossPnl)
```

### B-2. 테스트 fixture는 그 **14분 전**에 작성됨 (2026-09-24 19:40:54)
`a2d0b8558 test(journal): reject forged canonical binding claims` — `bin/merge-base`로 확인: `a2d0b8558`이 `17699e12c`의 **조상**. 즉 fixture가 먼저 쓰였고, 14분 뒤 구현이 새 identity 비교를 추가했으나 `syncedJournalPayload()`는 갱신되지 않았다.

`syncedJournalPayload()`에는 `id`, `tradeId`, `orderId` 중 **`orderId`가 없다**(현재 65~97행). 반면 `ownerState()`의 원장 항목에는 `orderId: 'order-1'`(193행)이 있다.

### B-3. 이 파일은 **어떤 CI 그룹에도 등록된 적이 없었다**
`git log -S "unified-trade-journal-canonical-binding.service.test.ts" -- api-server/test.mjs` → **결과 없음**. Round 69에서 확인한 미등록 114개 중 하나였고, Round 70에서 처음 그룹에 편입되면서 드리프트가 드러났다. ⇒ 2026-09-24부터 2026-12-05까지 **한 번도 실행되지 않아** 불일치가 누적됐다.

### B-4. 왜 조용히 절반만 통과하는가
같은 파일의 test 4·5는 **경제적 불일치를 의도**하고 `SYNCED_JOURNAL_OWNER_STATE_MISMATCH`를 기대하므로, 같은 게이트에서 실패해도 **PASS**한다. 그래서 "4 pass / 4 fail"이라는 부분 통과가 오래 유지됐다.

---

## C. 판정에 사용한 코드·타입·데이터 흐름 증거

### C-1. 상태 판정 진입점 — `bindCanonicalResearchToUnifiedJournal` (438행~)

```ts
if (trade.source !== 'APP_PAPER')            → NOT_APPLICABLE ('NON_PAPER_JOURNAL_SOURCE')
else if (ownerReadback.status !== 'PRESENT')  → NOT_AVAILABLE (owner readback reason)
else matches = ownerJournal.filter(e => e.tradeId === trade.id)
  matches.length === 0      → NOT_AVAILABLE ('AUTHENTICATED_PAPER_JOURNAL_RECORD_NOT_FOUND')
  matches.length !== 1      → MISMATCH      ('AUTHENTICATED_PAPER_JOURNAL_RECORD_AMBIGUOUS')
  !ownerJournalMatchesTrade → MISMATCH      ('SYNCED_JOURNAL_OWNER_STATE_MISMATCH')   ← 4건이 여기서 종료
  그 외                      → verifiedLineage(...)
```

### C-2. 동기화 게이트 — `ownerJournalMatchesTrade` (213~231행)

```ts
return owner.tradeId === trade.id
  && owner.symbol.toUpperCase() === trade.symbol
  && side === trade.positionSide
  && status === trade.status
  && owner.orderId === trade.initialEntry.orderId   // ← 220행, 17699e12c에서 추가
  && sameNumber(owner.entryPrice, trade.entryPrice)
  && sameNullableNumber(owner.exitPrice, trade.exitPrice)
  && sameNumber(owner.initialQuantity, trade.totalQuantity)
  && sameNumber(owner.closedQuantity, trade.closedQuantity)
  && sameNumber(owner.remainingQuantity, trade.remainingQuantity)
  && sameNumber(owner.grossPnl, trade.grossPnl)
  && Date.parse(owner.filledAt) === Date.parse(trade.openedAt)
  && sameNullableTimestamp(owner.closedAt, trade.closedAt)
  && (trade.strategy == null || owner.strategyName === trade.strategy);
```

### C-3. journal 쪽 orderId 유도 — `directCycle` (`unified-trade-journal.service.ts:881`)

```ts
const initialEntry: TradeLeg = {
  orderId: nullableText(payload.orderId, 160) ?? id,   // payload.orderId 없으면 trade id로 대체
  ...
};
```

`syncedJournalPayload()`에는 `orderId`가 없으므로 `trade.initialEntry.orderId === 'trade-authenticated-1'`(=tradeId), 원장 쪽은 `'order-1'` → **항상 불일치**.

### C-4. production 계약: `orderId`는 **필수 필드**다

| 증거 | 내용 |
|---|---|
| `paper-trading.types.ts:183` | `export type PaperJournalEntry = { … orderId: string; … }` — **non-optional** |
| 저장 경로 | `paper_journal_entries.payload`에 **클라이언트가 올린 PaperJournalEntry 객체 그대로** 저장(`listJournalPayloads` → `row.payload`), 즉 production APP_PAPER 레코드에는 항상 `orderId`가 있다 |
| 동기화 검증 | `paper-journal-sync.service.ts` `validateRecord`는 payload 내부 스키마를 강제하지 않음(과거 레코드 호환) → **누락 가능성은 이론적으로 존재**(아래 F-3 잔여 위험) |
| FE 타입 | `stock-analyzer` 쪽 journal entry도 `orderId` 필수 |

### C-5. 실행 증거 — fixture에 필수 필드 1개만 추가 → 8/8

`/tmp/r71-probe.test.ts` (테스트 파일을 `/tmp`로 복사 후 import 경로만 절대경로화 + `orderId: 'order-1'` 1줄 추가, **리포지토리 파일은 무변경**):

```
ok 1 - missing authenticated owner readback keeps APP_PAPER binding unavailable
ok 2 - client-side forged canonicalPaper self-claim is never trusted without owner lineage
ok 3 - authenticated owner state plus genuine validation receipt verifies candidate binding
ok 4 - synced journal economic identity mismatch fails closed
ok 5 - synced journal gross PnL tampering fails closed before candidate binding
ok 6 - only full canonical settlement identity sets settlementBindingVerified
ok 7 - owner lineage bound to a different deploy SHA cannot verify
ok 8 - missing exact DEPLOY_SHA returns fail-closed readback without calling state reader
# tests 8 / pass 8 / fail 0
```

원본 fixture 실제값(같은 방식으로 계측, `/tmp/r71-probe2.test.ts`):

```
PROBE {"name":"forged-self-claim(owner에 lineage 없음)","status":"MISMATCH","reason":"SYNCED_JOURNAL_OWNER_STATE_MISMATCH"}
PROBE {"name":"owner+receipt(정상)","status":"MISMATCH","reason":"SYNCED_JOURNAL_OWNER_STATE_MISMATCH"}
PROBE {"name":"settlement=valid","status":"MISMATCH","reason":"SYNCED_JOURNAL_OWNER_STATE_MISMATCH"}
PROBE {"name":"deploy-sha-diff","status":"MISMATCH","reason":"SYNCED_JOURNAL_OWNER_STATE_MISMATCH"}
```

### C-6. lineage 검증부 — `verifiedLineage` (252~268행)

```ts
if (!lineage) return binding('NOT_AVAILABLE', 'CANONICAL_PAPER_LINEAGE_NOT_PRESENT');   // 259행
if (!validateIdentity(lineage.identity)
  || lineage.identity.researchCodeSha !== sourceSha            // deploy SHA 대조
  || lineage.identity.symbol.toUpperCase() !== trade.symbol
  || lineage.identity.side !== trade.positionSide
  || lineage.executionAuthority !== 'NONE'
  || lineage.naturalSampleCredit !== 0
  || !text(lineage.naturalPositionId) || !text(lineage.paperSampleId))
  return binding('MISMATCH', 'CANONICAL_PAPER_OWNER_LINEAGE_MISMATCH');                  // 268행
```

⇒ 게이트만 통과하면 item 1은 259행(NOT_AVAILABLE), item 4는 268행(OWNER_LINEAGE_MISMATCH)에 **정확히 도달**한다.

### C-7. 상태 타입/상수

```ts
export type CanonicalResearchBindingStatus = 'VERIFIED' | 'NOT_AVAILABLE' | 'MISMATCH' | 'NOT_APPLICABLE';
export type CanonicalResearchBindingSummary['status'] = 'VERIFIED' | 'PARTIAL' | 'NOT_AVAILABLE';
schemaVersion = 'unified-journal-canonical-research-binding-v1'
executionAuthority: 'NONE'; profitabilityCredit: 0
```

### C-8. API 응답 형태 (변경 없음)

`GET /paper-journal/unified-ledger` → `analysisEnvelope({ ok, result: { ...bound, paperJournalMirrorAudit, externalHistoryDedupAudit, liveAccountHistory, safety } })`
`result.trades[i].canonicalResearchBinding = { schemaVersion, status, reason, candidateId, … , settlementBindingVerified, triggerBindingVerified, fullCostBindingVerified, netPnlBindingVerified, executionAuthority, profitabilityCredit }`
`result.canonicalResearchBinding = { status, source:'AUTHENTICATED_PAPER_STATE', sourceSha, paperTradeCount, verifiedTradeCount, mismatchTradeCount, unavailableTradeCount, … }`

### C-9. FE 소비 지점

| 위치 | 사용 방식 |
|---|---|
| `stock-analyzer/src/components/unified-trade-journal-panel.tsx:203-211` | 배지 색: `VERIFIED`=emerald, `MISMATCH`=destructive, 그 외=muted. `status ?? 'NOT_AVAILABLE'` |
| 동 214-233 | candidateId/strategyId/Research SHA/settlement/trigger/exitTriggerId를 **각각 별도 표시**, 하단에 `reason · …` 원문 노출 |
| 동 236-238 | 명시 문구: "이 연결은 **후보 identity용**입니다. Journal fees/tax나 Research 8개 Full Cost 수익성 검증을 대신하지 않습니다." |
| 동 331-345 | `bindingFilter`(상태 필터), `triggerFilter`(triggerBindingVerified)로 목록 필터 |
| `stock-analyzer/e2e/phase7-journal-sync.spec.ts:376-391` | `SYNCED_JOURNAL_OWNER_STATE_MISMATCH`, `CANONICAL_PAPER_LINEAGE_NOT_PRESENT` 문자열을 **E2E에서 고정** |
| `stock-analyzer/src/pages/phase7-journal-sync-e2e.tsx` | 동일 코드 문자열을 화면 fixture로 사용 |

⇒ FE는 `reason` 문자열을 **표시·검색·E2E 계약**으로 소비한다. ⇒ 코드명 변경은 호환성 파괴.

---

## D. 올바른 상태값 및 오류 코드 정의 (확정안)

### D-1. 상태 우선순위 (구현과 일치, 테스트 기대와도 일치)

| 순서 | 조건 | status | reason |
|---|---|---|---|
| 1 | `trade.source !== 'APP_PAPER'` | `NOT_APPLICABLE` | `NON_PAPER_JOURNAL_SOURCE` |
| 2 | owner readback 불가(DEPLOY_SHA 없음·조회 실패) | `NOT_AVAILABLE` | `PAPER_STATE_EXACT_DEPLOY_SHA_UNAVAILABLE` 등 |
| 3 | owner journal에 동일 tradeId 없음 | `NOT_AVAILABLE` | `AUTHENTICATED_PAPER_JOURNAL_RECORD_NOT_FOUND` |
| 4 | 동일 tradeId 복수 | `MISMATCH` | `AUTHENTICATED_PAPER_JOURNAL_RECORD_AMBIGUOUS` |
| 5 | synced journal ↔ owner state 필드 불일치 | `MISMATCH` | `SYNCED_JOURNAL_OWNER_STATE_MISMATCH` |
| 6 | owner 레코드에 canonicalPaper lineage 없음 | `NOT_AVAILABLE` | `CANONICAL_PAPER_LINEAGE_NOT_PRESENT` |
| 7 | lineage identity/배포 SHA/심볼/방향/권한/크레딧 불일치 | `MISMATCH` | `CANONICAL_PAPER_OWNER_LINEAGE_MISMATCH` |
| 8 | validation receipt 없음·미래·재검증 실패 | `MISMATCH` | `CANONICAL_PAPER_VALIDATION_RECEIPT_INVALID` |
| 9 | 위 전부 통과 | `VERIFIED` | `AUTHENTICATED_PAPER_STATE_IDENTITY_MATCHED` |

**부재(absence)와 불일치(contradiction)의 구분**: 구현은 2·3·6을 `NOT_AVAILABLE`, 4·5·7·8을 `MISMATCH`로 분리한다. ⇒ §4-A의 요구("데이터 부재와 불일치를 동일 취급해도 되는가")에 대해 **분리하는 것이 현 계약**임을 확인.

### D-2. `VERIFIED`의 정확한 의미 (§4-B)

`VERIFIED` = **후보(candidate) identity 및 그 lineage가 인증된 owner 상태와 일치**한다는 뜻이며, **settlement/trigger/full-cost/netPnl 전체 검증을 의미하지 않는다.** 그 층은 별도 boolean으로 노출된다:

| 필드 | 의미 | test 6의 기대 |
|---|---|---|
| `settlementBindingVerified` | settlement identity + digest + trigger/execution 일치 | `valid`=true, `invalid`=false, `invalid-cost`=true |
| `triggerBindingVerified` | exitTrigger/exitExecution 일치 | 동일 패턴 |
| `fullCostBindingVerified` | 8개 cost component 완전·품질·provenance 충족 | `invalid-cost`=false |
| `netPnlBindingVerified` | settlement netPnl == identity == owner == synced journal | `invalid-net`=false |

⇒ "검증 완료 상태가 불일치보다 우선 표시되는 구조"가 **아니다**. 오히려 **후보 identity(VERIFIED)와 비용·정산 검증(별도 flag)을 의도적으로 분리**한 구조이며, FE도 그 문구를 명시한다(C-9). `profitabilityCredit`는 항상 `0`이라 수익성 크레딧으로 승격되지 않는다.

### D-3. 두 오류 코드는 **서로 다른 계층**이다 (§4-C)

| 항목 | `SYNCED_JOURNAL_OWNER_STATE_MISMATCH` | `CANONICAL_PAPER_OWNER_LINEAGE_MISMATCH` |
|---|---|---|
| 검증 계층 | **교차 소스 동기화** (통합 매매일지 read model ↔ 인증된 paper 원장) | **단일 레코드 내부 lineage** (owner의 canonicalPaper identity vs 배포 SHA·심볼·방향·권한·크레딧) |
| 비교 대상 | `orderId·entryPrice·exitPrice·수량·grossPnl·시각·전략·상태` | `researchCodeSha·symbol·side·executionAuthority·naturalSampleCredit·positionId·paperSampleId` |
| 발생 시점 | lineage 검증 **이전** (게이트) | lineage 검증 **내부** |
| 의미 | "일지와 원장이 같은 거래를 말하고 있지 않다" | "원장의 리서치 계보가 이 배포/후보와 맞지 않는다" |
| FE/E2E 계약 | E2E에서 문자열 고정 | 서비스·테스트에만 존재(FE 문자열 고정 없음) |

⇒ **동일 상황의 중복 코드가 아니다. 병합·개명 금지.** 다만 두 코드 모두 `MISMATCH` 상위 상태로 묶여 FE에서 붉은 배지로 동일 표현된다(의도된 fail-closed 표시).

---

## E. 수정 필요 파일과 최소 변경안

### E-1. 필수 (1줄)

| 파일 | 위치 | 변경 |
|---|---|---|
| `api-server/src/services/unified-trade-journal-canonical-binding.service.test.ts` | `syncedJournalPayload()` 68행 뒤 | `+    orderId: 'order-1',` |

근거: `PaperJournalEntry.orderId`는 필수(C-4). 이 1줄로 8/8 통과(C-5 실측).

### E-2. 권장 (선택, 회귀 방지용 2건 — 승인 시에만)

| # | 추가 테스트 | 목적 |
|---|---|---|
| R1 | `orderId`만 다르고 경제 값이 같은 payload → `MISMATCH` / `SYNCED_JOURNAL_OWNER_STATE_MISMATCH` | 주문 identity 위조 차단을 **명시적 계약**으로 고정 |
| R2 | `orderId` 누락 payload → `MISMATCH` / `SYNCED_JOURNAL_OWNER_STATE_MISMATCH` | "필드 누락은 통과가 아니라 fail-closed"임을 고정(F-3 잔여 위험 문서화) |

### E-3. 변경하지 말아야 할 것
- 구현 `unified-trade-journal-canonical-binding.service.ts` — **0줄**
- 상태값·reason 문자열·API envelope — **0줄**
- FE/E2E — **0줄**

### E-4. 예상 규모

| 항목 | 값 |
|---|---|
| 수정 파일 | 1 (테스트) / 선택 시 1 |
| 변경 줄 | **+1** (선택 시 +약 24줄 테스트) |
| 함수 | `syncedJournalPayload()` (선택: 신규 test 2개) |
| 위험도 | **매우 낮음** (제품 코드·계약·FE·원장 무변경) |

---

## F. API·FE·원장 호환성 영향

| 영역 | 영향 |
|---|---|
| API 응답 스키마 | **없음** (fixture만 수정) |
| reason 코드 | **없음** — 문자열·의미 불변 ⇒ E2E `phase7-journal-sync.spec.ts` 영향 0 |
| FE | **없음** |
| 원장 데이터 | **없음** (읽기 전용 테스트, DB 쓰기 0) |
| CI | `ungroupedDrift` 4 fail → 8/8 pass. 이후 `ungroupedDrift`를 `unit`으로 승격할지 별도 결정 필요 |

### F-3. 잔여 위험 (별도 관리 항목, **CONTRACT_AMBIGUOUS**)
`paper-journal-sync.service`는 payload 내부 스키마를 강제하지 않으므로, **`orderId`가 없는 과거 레코드**가 저장돼 있으면 이 게이트에서 `MISMATCH`가 된다. 그 경우 실제 사유는 "불일치"가 아니라 **"검증에 필요한 필드 누락"**(§4-A)인데, 현재 enum에는 이를 구분할 상태가 없다(`NOT_AVAILABLE`도 아님).
- 현재 확인된 실제 데이터: 없음(운영 DB 조회 금지). ⇒ **가상 사례로 단정하지 않음.**
- 권고(승인 별건): 상태 enum에 `INSUFFICIENT_EVIDENCE`를 추가하거나, 필드 누락 시 reason을 `SYNCED_JOURNAL_OWNER_STATE_FIELD_MISSING`로 분리. 비용 대비 효익 낮음 → **이번 라운드 범위 밖, 결정 보류**.

---

## G. 회귀 테스트 계획 (수정 승인 후)

1. `node test.mjs ungroupedDrift` → **8/8 pass, exit 0** (현재 4/8, exit 1)
2. `node test.mjs unit` → 기존 538(ungroupedSafe) + 5(candlesContract) + 신규 드리프트 파일 포함 **회귀 0 확인**
3. `node test.mjs phase2` / `phase6` / `phase12` → **22/22 · 122/122 · 903/903** 유지
4. FE `test:unit` → **458/458** 유지(이 변경은 FE 무관)
5. `tsc --noEmit` FE·api-server → 0 errors
6. 선택 R1·R2 추가 시: 해당 2건 pass + 나머지 8건 pass = 10/10
7. 실패 시 롤백: **1줄 revert** (`git checkout` 금지 → 해당 행 수동 삭제 또는 `git apply -R`로 되돌리되 사전 미커밋 3종은 건드리지 않음)

---

## H. 보호 상태 및 안전 잠금 전후 비교

| 항목 | Round 70 | Round 71(현재) | 판정 |
|---|---|---|---|
| branch | agent/research-ui-markets-20261202 | 동일 | ✅ |
| HEAD | 1c9124231 | 1c9124231 | ✅ |
| manifest | 39/40, diff=`scripts/run-research-loop.js` | **39/40, diff=동일** | ✅ |
| cron | 42줄 / d4fb761517bd | **42 / d4fb761517bd** | ✅ |
| PM2 | 26/26 | **26/26** | ✅ |
| health | 200/200 | **200/200** | ✅ |
| BTC Grid | PID 4022323 | **4022323** | ✅ |
| queue | 82/11/63/8, sha c1f5efd3a17c | **동일** | ✅ |
| 사전 미커밋 | test.mjs `acafa9b2`, package.json `6ab7b4d9`, run-research-loop.js `a68fe057` | **동일(무변경)** | ✅ |
| executionAuthority / LIVE_TRADING / AUTO_TRADING / ACTIVATION / liveTrading / paidFallback | NONE·false | **변경 시도 0** | ✅ |
| 이번 라운드 리포지토리 변경 | — | **0** (조사용 파일은 모두 `/tmp`) | ✅ |

---

## I. 수정 승인 요청 사항

| # | 요청 | 범위 | 위험 |
|---|---|---|---|
| **A1** | `syncedJournalPayload()`에 `orderId: 'order-1'` **1줄 추가** → `ungroupedDrift` 8/8 | 테스트 1파일 +1줄 | 매우 낮음 |
| **A2** | (선택) R1·R2 회귀 테스트 2건 추가 — orderId 위조/누락을 명시 계약으로 고정 | 테스트 1파일 +약 24줄 | 낮음 |
| **A3** | (선택) `ungroupedDrift`를 CI `unit`으로 승격(현재는 별도 모드) | `test.mjs` 그룹 1줄 | 낮음 |
| **A4** | (보류 권고) "필드 누락 vs 값 불일치" 상태 분리 — enum 확장 필요 | 제품 코드 다수 | 중간 · **이번 범위 밖** |

**A1은 제품 계약을 바꾸지 않으며, 테스트를 약화시키지 않는다**(assert 삭제·완화 0, fixture를 실제 production 필드에 맞추는 것). A1·A2·A3만 승인해 주시면 다음 라운드에서 실행하고, A4는 별도 판단 부탁드립니다.

**본 라운드는 위 4건 모두 `DATA_FIXTURE_INVALID`로 계약이 확정되었으므로, 수정 라운드 범위 제안이 가능한 상태입니다.**

# Round 74 — WRITE_RISK cleanup 보강 + 안전 테스트 16건 등록

- 라운드: 74
- 기간: 2026-12-05
- 승인 범위: A1(2개 테스트 파일 cleanup 보강) + A2(16개 파일 ungroupedSafe 등록)
- 허용 변경 파일: `api-server/src/services/forward-observer-scanner-quality-consumer.service.test.ts`(#3), `api-server/src/services/telegram-v3-signal-followup.service.test.ts`(#6), `api-server/test.mjs`
- 제품 코드 변경: **0줄**
- 최종 상태: **ROUND_74_COMPLETE**

---

## 1. 사전 보호 상태 (Round 73 종료 대조)

| 항목 | 기대값 | 실측값 | 판정 |
|---|---|---|---|
| Branch | agent/research-ui-markets-20261202 | agent/research-ui-markets-20261202 | ✅ |
| HEAD | 1c9124231 | 1c9124231 | ✅ |
| protected-manifest | 39/40 (diff=scripts/run-research-loop.js) | matched 39/40, DIFF=scripts/run-research-loop.js | ✅ |
| run-research-loop.js 미커밋 diff | 보존 | sha256 a68fe0574353ac3d… (변경 없음) | ✅ |
| Cron | 42줄 / d4fb761517bd | 42줄 / d4fb761517bd | ✅ |
| PM2 | 26/26 | 26 procs / 26 online | ✅ |
| Health | 200/200 | /healthz=200, /api/health=200 | ✅ |
| BTC Grid PID | 4022323 | `4022323 node src/paper-forward/daemon.js` | ✅ |
| Queue | 82 / OPEN 11 / DONE 63 / BLOCKED 8 / c1f5efd3a17c | total 82, DONE 63, OPEN 11, BLOCKED 8, sha256 c1f5efd3a17c | ✅ |
| 대시보드 | P8 / S76 / B46 / N1 | 8/130 = 6.2% | ✅ |

→ 불일치 0건이므로 작업을 진행했다. 보호 상태 복원·덮어쓰기는 수행하지 않았다.

### 라운드 시작 시점의 pre-existing uncommitted 변경

라운드 시작 직후 `git status --porcelain`에서 이미 `M`으로 표시된 파일들(예: `api-server/src/routes/crypto.ts`, `signal-performance-learning.service.ts`, `member-auto-trading-background-worker.service.ts`, `stock-analyzer/src/App.tsx` 등)은 **이번 라운드 이전부터 존재하던 미커밋 변경**이다. 이번 라운드에서 해당 파일들을 열어 수정한 사실이 없으며, mtime 으로도 확인된다(아래 11절).

---

## 2. #3 cleanup 변경 diff

파일: `api-server/src/services/forward-observer-scanner-quality-consumer.service.test.ts`

```diff
-import { mkdtemp, writeFile } from 'node:fs/promises';
+import { mkdtemp, rm, writeFile } from 'node:fs/promises';

 test('exact immutable quality artifact is read only after manifest digest and safety validation', async () => {
   const root = await mkdtemp(path.join(os.tmpdir(), 'forward-quality-'));
-  const artifact = artifactFor();
-  … (본문)
-  assert.equal(loaded.entries[0]?.quality.status, 'verified');
+  try {
+    const artifact = artifactFor();
+    … (본문 그대로)
+    assert.equal(loaded.entries[0]?.quality.status, 'verified');
+  } finally {
+    await rm(root, { recursive: true, force: true });
+  }
 });

 test('manifest digest mismatch fails closed', async () => {
   const root = await mkdtemp(path.join(os.tmpdir(), 'forward-quality-'));
-  const artifact = artifactFor();
-  … (본문)
-  );
+  try {
+    … (본문 그대로)
+  } finally {
+    await rm(root, { recursive: true, force: true });
+  }
 });
```

- 증감: **+35 / −27** (본문 들여쓰기 이동 포함, 로직·assertion 변경 0)
- assertion 원문 유지: `assert.equal(loaded.entries.length, 1)`, `assert.equal(loaded.entries[0]?.quality.status, 'verified')`, `assert.rejects(..., /SCANNER_QUALITY_ARTIFACT_MANIFEST_INVALID/u)` 모두 **문자 그대로 유지**.

## 3. #6 cleanup 변경 diff

파일: `api-server/src/services/telegram-v3-signal-followup.service.test.ts`

```diff
-import test from 'node:test';
-import { mkdtemp, writeFile } from 'node:fs/promises';
+import test, { after } from 'node:test';
+import { mkdtemp, rm, writeFile } from 'node:fs/promises';

+// 테스트별 mkdtemp 디렉터리는 파일 단위 hook 에서 정리한다. mkdtemp 직후에 등록하므로
+// 이후 초기화가 실패해도 생성된 디렉터리가 남지 않고, cleanup 실패는 hook 실패로 드러난다.
+const temporaryDirectories: string[] = [];
+after(async () => {
+  await Promise.all(temporaryDirectories.map((dir) => rm(dir, { recursive: true, force: true })));
+});
+
 async function harness(prices: Array<number | null>) {
   const dir = await mkdtemp(path.join(tmpdir(), 'telegram-v3-followup-'));
+  temporaryDirectories.push(dir);
   const store = new TelegramV3FollowupStore(path.join(dir, 'state.json'));
```

- 증감: **+10 / −2**
- `harness()` 가 테스트마다 9회 호출되므로 per-test `finally` 대신 파일 단위 `after()` + 레지스트리 방식을 사용했다(테스트 본문 무수정, 5개 테스트 제목·assertion 전부 유지).

---

## 4. cleanup 대상 경로 및 정리 방식

| 항목 | #3 | #6 |
|---|---|---|
| 생성 경로 | `mkdtemp(path.join(os.tmpdir(), 'forward-quality-'))` ×2 | `mkdtemp(path.join(tmpdir(), 'telegram-v3-followup-'))` ×9회(테스트 5개) |
| 정리 대상 | mkdtemp 가 반환한 정확한 root 만 | 레지스트리에 push 된 mkdtemp 반환 dir 만 |
| 정리 방식 | 테스트별 `try/finally` → `rm(root, {recursive:true, force:true})` | 파일 단위 `after()` → `Promise.all(rm(dir,…))` |
| `tmpdir()` 자체 삭제 | 없음 | 없음 |
| 공용 상위 경로 삭제 | 없음 (경로 조립은 `path.join(os.tmpdir(), prefix)` 뿐) | 없음 |
| 초기화 실패 시 | `mkdtemp` 이후 본문 전체가 try 안 → writeFile/read 실패해도 finally 실행 | `mkdtemp` 직후 push → 이후 harness 초기화 실패해도 after() 실행 |
| cleanup 오류 은폐 | `force:true` 는 ENOENT 만 무시, 권한/IO 오류는 throw → 테스트 실패로 노출 | 동일, `after()` 실패는 훅 실패로 보고됨 |
| assertion/의미 변경 | 0 | 0 |
| 추가 부작용 | 없음(파일·DB·큐·네트워크 쓰기 추가 0) | 없음 |

---

## 5. #3 / #6 테스트 결과

| 대상 | tests | pass | fail | RC | 잔여 디렉터리 |
|---|---|---|---|---|---|
| #3 forward-observer-scanner-quality-consumer | 7 | 7 | 0 | 0 | 0 (실행 중 peak 1 → 종료 후 0) |
| #6 telegram-v3-signal-followup | 5 | 5 | 0 | 0 | BEFORE=12 → AFTER=12, **NEW_LEAKS=0** |

- #3 정리 검증: 실행 중 10ms 간격 폴링으로 `PEAK_DIRS=1`(생성 확인), 종료 후 `AFTER=0`(정리 확인). 즉 "생성되지 않아 0" 이 아니라 **생성 후 정리**되었음을 실측했다.
- #6 정리 검증: 이전 라운드 실행에서 남은 12개 디렉터리는 이번 변경이 건드리지 않으며(삭제하지 않음), 이번 실행에서 새로 만든 5개는 전부 정리되어 순증가 0.
- 초기화 실패 경로: #3 은 `mkdtemp` 다음 문장부터 try 블록 안이므로 `writeFile`/`readFile` 실패 시에도 finally 가 실행된다(정적 검토, `test.mjs` 의 번들→실행 구조상 실패 시에도 동일 코드 경로). #6 은 `mkdtemp` 직후 push 하므로 harness 내부 이후 단계 실패 시에도 after() 가 실행된다.

---

## 6. A2 편입 16개 파일 (Round 73 보고서·JSON 대조 확정)

Round 73 원본 보고서 표(61–78행)와 `ai-dev-loop-round73.json` 의 `eligible=true` 레코드를 **양쪽 대조**해 확정했다. 번호 추측 없음.

| # | 파일 (api-server 기준 상대 경로) | 등록 |
|---|---|---|
| 1 | src/routes/research-workspace-pit-minute-coverage.smoke.test.ts | ✅ |
| 2 | src/services/signal-intelligence-telegram-subscriber.service.test.ts | ✅ |
| 4 | src/services/public-forward-partial-fill-calibration-runtime-locator-activation.service.test.ts | ✅ |
| 5 | src/services/public-forward-partial-fill-calibration-split-audit.service.test.ts | ✅ |
| 7 | src/services/public-forward-partial-fill-calibration-runtime-binding-resolver.service.test.ts | ✅ |
| 8 | src/services/research-bundle-file-store.test.mjs | ✅ |
| 9 | src/services/public-forward-partial-fill-calibration-production-reader.service.test.ts | ✅ |
| 10 | src/services/research-paper-dataset-identity-prewire.test.ts | ✅ |
| 11 | src/services/strategy-promotion.service.test.ts | ✅ |
| 12 | src/services/forward-observer-validation-receipt-owner.service.test.ts | ✅ |
| 13 | src/services/public-forward-partial-fill-calibration-runtime-binding-contract.test.ts | ✅ |
| 14 | src/services/public-forward-partial-fill-calibration-pointer-recovery.service.test.ts | ✅ |
| 15 | src/services/public-forward-partial-fill-calibration-production-caller.service.test.ts | ✅ |
| 16 | src/services/public-forward-partial-fill-calibration-dataset-store.service.test.ts | ✅ |
| 17 | src/services/fast-profitability-evidence-runtime.service.test.ts | ✅ |
| 18 | src/services/public-forward-partial-fill-calibration-capture-ingest.service.test.ts | ✅ |

### 파일명 확정 시 주의점 (기록)

- #13 은 보고서 표기에서 `…runtime-binding-contract.service.test.ts` 처럼 보이지만, 실제 저장소 파일과 Round 73 JSON 레코드는 **`public-forward-partial-fill-calibration-runtime-binding-contract.test.ts`**(`.service` 없음)이다. 존재하는 실제 파일명으로 등록했고, 보고서 표기는 오기(誤記)로 판정했다.
- 모든 16개 파일은 등록 전 `os.path.exists == True` 로 실존을 확인했다.

### 제외

- #3, #6: 이번 라운드에서 cleanup 만 보강했고 **등록하지 않았다**(지시대로 별도 승인 대기). 등록 여부 재확인 결과 `test.mjs` 내 참조 0회.

---

## 7. 그룹 이동 전후 파일 수 및 테스트 수

| 지표 | 변경 전 | 변경 후 | 증감 |
|---|---|---|---|
| `groups.ungroupedSafe` 항목 수 | 72 | 88 | **+16** |
| `ungroupedSafe` 내 중복(distinct 기준) | 72/72 | 88/88 | 중복 0 |
| `ungroupedSafe` 실행 테스트 수 | 546 | **713** | **+167** |
| api-server 테스트 파일 수(디스크) | 298 | 298 | 0 (신규 파일 없음) |
| 등록된 api-server 테스트 파일 | 256 | **272** | **+16** |
| 미등록 테스트 파일 | 42 | **26** | **−16** |
| test.mjs 전체 path 참조 | 287 | 303 | +16 |
| test.mjs distinct 경로 | 278 | 294 | +16 |

- `ungroupedSafe` 546 → 713 증가분 167 은 16개 파일 개별 실행 합계 167 과 **정확히 일치**한다.
- 미등록 26 = ENV_DEPENDENT_NETWORK_REVIEW 22 + ENVIRONMENT_DEPENDENT 2 + #3 + #6.

---

## 8. 중복 등록 검사 결과

- 16개 각각: `ungroupedSafe` 내 등록 횟수 **1**, `test.mjs` 전체 등록 횟수 **1** → 중복 0건.
- `ungroupedSafe` 88개 항목 중 distinct 88 → 그룹 내부 중복 0.
- test.mjs 전체 distinct 294 / ref 303 → 초과 9건은 **이번 라운드 이전부터 존재하던 크로스그룹 중복**(phase9↔phase12, smoke↔telegram, `path.join(root, 변수)` 2건 등)이며 이번 라운드에서 추가·변경하지 않았다.
- 다른 그룹(phase2·risk·phase4~9·phase12·search·smoke·telegram·candlesContract)의 배열 내용 변경 0. `allowedModes` 및 실행 명령·옵션 변경 0.

---

## 9. `ungroupedSafe` 전체 결과 및 RC

```
cd api-server && node test.mjs ungroupedSafe
# tests 713
# suites 1
# pass 713
# fail 0
# cancelled 0
# skipped 0
RC=0
```

`not ok` 라인 0건.

---

## 10. 관련 회귀 · TypeScript · 문법 검사

| 검사 | 결과 |
|---|---|
| `node test.mjs ungroupedSafe` | 713/713 PASS, RC=0 |
| 16개 파일 개별 실행(러너와 동일 cwd=repo root) | 16/16 파일 PASS, 167/167 테스트 PASS |
| `node test.mjs phase2` (canary) | 22/22 PASS, RC=0 |
| `node test.mjs candlesContract` | 5/5 PASS |
| api-server `tsc --noEmit` | 오류 0 (RC=0) |
| stock-analyzer `tsc --noEmit` | 오류 0 (RC=0) |
| `node --check api-server/test.mjs` | RC=0 |
| `git diff --check` | RC=0 (공백/충돌 마커 없음) |

### 개별 실행 중 발견한 1건과 원인 분류 (은폐 없음)

- 최초 개별 실행에서 #5(`…runtime-binding-resolver.service.test.ts`)의 T29 가 `ENOENT … /api-server/.github/workflows/public-forward-partial-fill-release-binding-publication.yml` 로 실패했다.
- **원인: 검증 하네스 결함(제품·테스트 결함 아님).** 해당 테스트는 `resolve(process.cwd(), '.github/workflows/…')` 로 워크플로 파일을 읽고, `test.mjs` 러너는 `spawnSync(..., { cwd: repositoryRoot })` 로 저장소 루트에서 실행한다. 필자가 만든 임시 하네스가 `cwd=api-server` 로 실행해 경로가 어긋난 것이었다.
- **조치: 하네스 cwd 를 `repositoryRoot` 로 맞춤 → 30/30 PASS.** 제품 코드·테스트 코드는 수정하지 않았다.
- 이 실패는 환경 의존이 아니라 **하네스 cwd 불일치**이며, 러너 경로에서는 재현되지 않는다(그룹 실행 713/713 통과와 일치).

---

## 11. 제품 코드 변경 0줄 증명

1. **라운드 시작 스냅샷**: 작업 시작 직후 `git status --porcelain` 에 이미 `M api-server/src/routes/crypto.ts`, `M api-server/src/services/signal-performance-learning.service.ts`, `M stock-analyzer/src/App.tsx` 등이 포함되어 있었다 → 이번 라운드 이전부터 존재하던 미커밋 변경.
2. **mtime 비교**(2026-12-05):

| 파일 | mtime | 구분 |
|---|---|---|
| api-server/test.mjs | 11:34:37 | 이번 라운드 수정 |
| forward-observer-scanner-quality-consumer.service.test.ts | 11:29:50 | 이번 라운드 수정 |
| telegram-v3-signal-followup.service.test.ts | 11:29:25 | 이번 라운드 수정 |
| api-server/src/routes/crypto.ts | 10:11:49 | 이번 라운드 미수정 |
| api-server/src/services/signal-performance-learning.service.ts | 2026-12-03 09:29 | 이번 라운드 미수정 |

3. **변경 파일 집합**: 이번 라운드에 수정된 파일은 정확히 승인된 3개뿐(`git status --porcelain -- <3개>` 결과가 그 3개). 그 외 어떤 제품 파일도 이번 라운드에 열어 쓰지 않았다.
4. 따라서 **이번 라운드의 제품 코드 변경 라인 수 = 0**.

---

## 12. 최종 변경 파일과 변경 줄 수

| 파일 | 증감 | 성격 |
|---|---|---|
| api-server/test.mjs | **+21 / −2** (주석 5줄 + 등록 16줄) | 테스트 그룹 등록 |
| api-server/src/services/forward-observer-scanner-quality-consumer.service.test.ts | **+35 / −27** | 테스트 cleanup(들여쓰기 이동 포함) |
| api-server/src/services/telegram-v3-signal-followup.service.test.ts | **+10 / −2** | 테스트 cleanup |
| **합계** | **+66 / −31** | 전부 테스트 자산, 제품 코드 0 |

> 참고: `git diff --numstat` 은 HEAD 기준 누적값(`test.mjs 159/1`)을 보여주는데, 이는 Round 70(+47)·Round 72 변경분이 함께 포함된 값이다. 이번 라운드 자체 증분은 위 표와 같이 `+21/−2` 이다.

부산물: `/tmp/r74-*` 검증 산출물(리포지토리 외부, 커밋 대상 아님).

---

## 13. 보호 상태 전후 비교

| 항목 | 라운드 전 | 라운드 후 |
|---|---|---|
| Branch | agent/research-ui-markets-20261202 | agent/research-ui-markets-20261202 |
| HEAD | 1c9124231 | 1c9124231 (커밋 없음) |
| protected-manifest | 39/40 (diff=run-research-loop.js) | 39/40 (diff=run-research-loop.js) |
| run-research-loop.js | a68fe0574353ac3d… | a68fe0574353ac3d… |
| Cron | 42 / d4fb761517bd | 42 / d4fb761517bd |
| PM2 | 26/26 | 26/26 |
| Health | 200/200 | 200/200 |
| BTC Grid PID | 4022323 | 4022323 |
| Queue | 82/11/63/8, c1f5efd3a17c | 82/11/63/8, c1f5efd3a17c |
| 대시보드 | P8/S76/B46/N1 | P8/S76/B46/N1 (변동 없음) |
| 안전 잠금 | executionAuthority=NONE, liveTrading=false, paidFallback=false, AUTO_TRADING=false, REAL_ORDER_ENABLED=false, PRIVATE_TRADING_API_ALLOWED=false | 동일 |

보호 상태 변화 0건.

---

## 14. 미해결 항목 및 다음 라운드 후보

1. **#3·#6 등록 대기**: cleanup 이 완료되어 이제 등록 가능. 다음 승인에서 `ungroupedSafe` 편입(예상 +12 테스트) 필요.
2. **미등록 26건 잔여**: ENV_DEPENDENT_NETWORK_REVIEW 22 + ENVIRONMENT_DEPENDENT 2(`research-workspace-authorization-v5.test.ts`, `features/account-readonly/tests/account-readonly.test.ts`) + #3·#6. 22건은 fetch 스텁 여부·DB 요구사항 읽기 전용 감사(A3)가 선행되어야 한다.
3. **크로스그룹 중복 9건(기존)**: phase9↔phase12 등 기존 중복은 이번 범위 밖. 정리 시 실행 횟수 변화가 생기므로 별도 판단 필요.
4. **CONTRACT_AMBIGUOUS A4**: 필수 필드 누락이 `MISMATCH/SYNCED_JOURNAL_OWNER_STATE_MISMATCH` 로 보고되는 문제 — 실사례 미확인, 보류 유지.
5. **인증 필요 항목 BLOCKED 지속**: AI 차트 실시간 상태 배지 E2E, 실제 401/403 렌더링, 4시장 캔들 BE↔공개소스 E2E, 티어별 CapabilityGate 실행 검증 — 승인된 세션 필요.
6. **대시보드 점수**: 이번 라운드는 테스트 인프라 라운드로 13기능×10기준 신규 통과 항목이 없어 **P8/S76/B46/N1 = 6.2% 유지**.

---

## 완료 판정

| 완료 조건 | 결과 |
|---|---|
| A1 #3 cleanup 검증(7/7, 생성→정리 실측) | ✅ |
| A1 #6 cleanup 검증(5/5, NEW_LEAKS=0) | ✅ |
| A2 16건 정확히 1회 등록, #3·#6 제외 | ✅ |
| 16개 파일 개별 PASS(167/167) | ✅ |
| ungroupedSafe 전체 fail 0 / RC=0 (713/713) | ✅ |
| 회귀 없음(phase2 22/22, candlesContract 5/5) | ✅ |
| TypeScript 오류 0(api-server, stock-analyzer) | ✅ |
| 중복 등록 0건 | ✅ |
| 제품 코드 변경 0줄 | ✅ |
| 보호 상태 무변경 | ✅ |

**최종 상태: ROUND_74_COMPLETE**

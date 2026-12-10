# 전체 앱 완성 프로젝트 — 2차 자율 실행 보고서

- 작성 시각: 2026-12-02 (KST)
- 저장소: `/root/seungjae20260713` · 브랜치 `agent/research-ui-markets-20261202` · HEAD `1c9124231`
- 실행 범위: P1-1 → P1-2 → P1-3 → P2-1 → P2-2
- 운영 배포 0건 / PM2 재시작 0건 / main 병합·push 0건 / 실계좌 주문 0건 / executionAuthority=NONE 유지

---

## 0. 이번 라운드 결과 요약

| 항목 | 상태 | 핵심 증거 |
| --- | --- | --- |
| P1-1 자율 연구 루프 | DONE(1차 실증 + 2차 회귀 11/11) | `autonomous-loop/loop.test.mjs` 11/11, 4사이클 실행 이력, 예산 정지, 하드킬 재개 |
| P1-2 라우트 부작용 감사·읽기전용 실호출 | DONE(무인증) / 인증 200검증 BLOCKED | 203 라우트 분류, 86 경로 실호출, 401 fail-closed 85, 미검증 111 전부 목록화 |
| P1-3 프론트 단위테스트 | DONE | `tsx --test src/lib/*.test.ts` **350/350 PASS** |
| 통합(백엔드↔프론트) | DONE(라우트 실호출) | `trade-automation-safety-gate.route.test.ts` 3/3 (실 HTTP) |
| P2-1 안전 게이트 5대 항목 | DONE(API+UI) | `GET /api/trade-automation/safety-gate`, UI 패널, 서비스 7/7 + 라우트 3/3 |
| P2-2 CI 편입·인벤토리 큐 | DONE(부분 BLOCKED) | `.github/workflows/frontend-unit-tests.yml`, `docs/app-audit-next-queue.json`, `next-task.mjs` |
| P2-2 모바일·PC UI 실검증 | BLOCKED | 로그인 세션 부재로 인증 화면 캡처·조작 불가(사유 명시) |

---

## 1. P1-1 — AI 자율 연구 루프 (실행·복구·예산)

구현/검증 자산

- `market-prediction-lab/autonomous-loop/loop.mjs` — Holdout 가드, Train 전용 창, 중복 실험 차단, 예산 3종(사이클/시간/실패), 원자적 상태 저장, append-only 원장, 실패 시 다음 가설 자동 전환, 체크포인트 재개
- `market-prediction-lab/autonomous-loop/status-server.mjs` — `127.0.0.1:18111` 읽기 전용(GET만, POST 405), `/health` `/status` `/history` `/hypotheses`
- `market-prediction-lab/autonomous-loop/loop.test.mjs` — **11/11 PASS (2차 라운드 재확인)**

증거(1차 실행, 파일 보존)

- 4사이클 실제 실행: `H-ema-fast-cross`(52거래, Gross -14.19), `H-ema-mid-cross`(24, +18.98 / 표본 미달), `H-ema-slow-cross`(14), `H-ema-fast-tight-tp`(58, -14.06) — 전건 REJECT
- 예산 정지: `MAX_CYCLES`, `MAX_FAILURES` 분기 실제 발동
- 하드 킬 후 재개: `resumedFromCheckpoint: true`, 재실행 시 이미 시도한 가설 재실행 0건
- Holdout 가드: Holdout 창 실험 시도 → `ERROR HOLDOUT_GUARD: virgin holdout window is sealed...` 차단
- 상태 API: 4개 엔드포인트 200, `POST /status` 405, `guardrails.executionAuthority=NONE` / `liveTrading=false` / `promoted=false`

미완(승인 필요): 주기 스케줄러 편입, 앱 화면에서 상태 API 조회 노출(api-server 수정 → 배포 리스크).

---

## 2. P1-2 — 부작용 감사 + 무부작용 읽기전용 실호출

### 2.1 정적 분류 (203 라우트)

하네스: `tools/app-audit/route-sideeffect-audit.mjs --classify`
산출: `tools/app-audit/out/route-sideeffect-classification.json`

| 분류 | 건수 | 실호출 |
| --- | --- | --- |
| READ_ONLY_SAFE | 88 | ✅ 실호출 |
| GET_EXTERNAL_IO | 31 | ❌ 제외(외부 provider/도메인 호출) |
| MUTATING | 84 | ❌ 제외(POST/PUT/PATCH/DELETE 또는 GET 내 쓰기 토큰) |
| **합계** | **203** | |

라우트 수 정합성: 기존 추출 199 대비 누락 9건(`/device-trust/*`, `/admin/agent-hub/*` — `app.ts` 직속 마운트)을 감사 스크립트에 편입해 경로 집합 완전 일치 확인(차집합 0).

분류 정밀도 보정 3건(오탐 제거, 근거 기록)

1. 쓰기 토큰 접두어 오탐: `persistentGlobalStop → persist`, `canPlaceOrders → placeOrder` → 호출형(`persist(`, `placeOrder(`) 매칭으로 교정
2. 외부 I/O 오탐: `'kiwoom'` 같은 거래소 라벨 문자열/객체 키(`bitget:`)를 외부 호출로 오판 → 문자열 리터럴·객체 키 제외(`tokenInCode`)
3. 감사 대상 라우트가 늘어난 뒤에도 보수 원칙 유지: `GET_EXTERNAL_IO` 는 실호출 제외

검증된 사실: `GET /trade-automation/safety-gate` 는 `getPolicy`(select + 기본값), `getConnections`, `getGlobalEmergencyStop`, 보관소 상태 읽기만 수행 → 쓰기 없음(소스 확인).

### 2.2 실호출 결과 (비인증 fail-closed 회귀)

실행: `node tools/app-audit/route-sideeffect-audit.mjs --probe --base http://127.0.0.1:8080`
산출: `tools/app-audit/out/readonly-probe-results.json`

- 실호출 경로: **86** (중복 `/healthz` 포함, 고유 85)
- `OK_200_ACCESSIBLE` **3** → `/healthz`, `/healthz/data-plane`, 중복 `/healthz` — 인증 불필요 공개 헬스 경로만 200
- `FAIL_CLOSED_VERIFIED` **85** → 전부 `401 {"error":"LOGIN_REQUIRED"}`. 200/404/기타 상태 0건
- 잘못된 토큰 주입 회귀: `AUDIT_BEARER=not-a-real-token` → 동일하게 85건 401 (`readonly-probe-results-invalid-token.json`). 즉 토큰을 붙였다는 이유로 통과시키지 않는다.
- 응답 본문은 저장하지 않고 상태코드·최상위 키만 기록(민감정보 미보존)

미검증 경로: **111건** — `readonly-probe-results.json` 의 `notProbed` 에 `method/path/kind/reason` 전건 수록(누락 없음). PASS로 위장하지 않으며, 200 응답 스키마 검증은 인증 세션이 없어 **BLOCKED**.

인증 세션 실호출 재실행 방법(승인 후 즉시):

```bash
AUDIT_BEARER=<member access token> node tools/app-audit/route-sideeffect-audit.mjs --probe --base http://127.0.0.1:8080
```

운영 계정 생성·비밀번호 변경은 금지 조건이므로 토큰 발급을 임의로 수행하지 않았다.

---

## 3. P1-3 — 프론트 단위테스트 전건 통과

- 실행: `cd stock-analyzer && npx --no-install tsx --test src/lib/*.test.ts`
- 결과: **350/350 PASS, fail 0** (기존 346 + 이번 신규 4)
- 1차 실패 원인 규명: `import.meta.env` 직접 접근이 Vite 번들 밖(node 테스트)에서 `TypeError` 로 하드 크래시 → `(import.meta.env ?? {})` 방어적 읽기로 5개 모듈 수정(`supabase.ts`, `api.ts`, `signal-live-price.ts`, `watchlist-sync.ts`, `notifications.ts`). Vite 인라인 동작은 probe env 주입 빌드로 별도 확인.
- 2차에서 추가 발견·수정: 3개 테스트가 `fileURLToPath(import.meta.url)` 로 저장소 루트를 구하면 백엔드 테스트 하네스(esbuild CJS 번들)에서 `import.meta.url` 이 `undefined` 가 되어 `ERR_INVALID_ARG_TYPE` 로 크래시 → `resolveRepositoryRoot()`(cwd 상향 탐색) 로 교체. 이 수정으로 백엔드 `unit` 그룹의 크래시 3건이 사라졌다.

백엔드: `node ./test.mjs unit` → **2761 pass / 1 fail** (실패 1건은 root 로 실행할 때 `chmod 000` 권한 차단이 무력화되는 테스트 인프라 이슈, 기존 P3 항목).

백엔드·프론트 통합: `api-server/src/routes/trade-automation-safety-gate.route.test.ts` 가 express 라우터를 실제 포트에 바인딩해 HTTP 로 호출(**3/3 PASS**).

---

## 4. P2-1 — 자동매매 안전 게이트 5대 항목 (API + UI)

### API

`GET /api/trade-automation/safety-gate` (`api-server/src/routes/trade-automation.ts`), 파생 로직은 순수 함수 `api-server/src/services/auto-trading-safety-gate.service.ts`.

응답 5대 항목

1. `blockedReasons` — 지금 잠긴 이유(코드·라벨·시장·심각도)
2. `preconditions` — 시장별 전제조건 충족/미충족
3. `areas` — 정상/주의/위험 영역(시장·비상정지·자격증명·정책)
4. `requirements` — 필요한 승인/자격증명/설정 + 충족 여부
5. `protections` — 활성 보호장치 목록(주문상한·보유·일주문·긴급정지·암호화·검증·서버게이트·게이트해제불가·실행권한 NONE)

`guardrails`: `executionAuthority:"NONE"`, `liveTrading:false`, `promoted:false`, `orderSubmittedByThisRequest:false`, `gateOverrideAvailable:false` — 응답에 강제 포함.

### UI

`stock-analyzer/src/components/auto-trading-safety-gate-panel.tsx` → `/auto-trading` 라이브 대시보드 최상단 마운트.
GET 1회 + 60초 폴링만 수행하며, 주문/승인/게이트 해제 요청은 코드에 존재하지 않는다. 401/403 이면 "로그인/권한 필요" 안내로 fail-closed 표시.

### 테스트

- 서비스 파생 로직 7/7 (긴급정지 전 시장 DANGER, 선물 권한만 미충족 시 선물만 차단, 검증 미완/보관소 미설정 노출, 승인모드 CAUTION, 가드레일 강제, 라벨 폴백)
- 라우트 실 HTTP 3/3 — 5대 항목 스키마, 미인증 거부, **게이트 강제 해제 쓰기 경로 부재(POST 3종 404)**

### 미승인 상태 차단 유지

- 게이트 해제 API 자체를 만들지 않음(설계상 부재) + POST 404 테스트로 회귀 고정
- 실주문 경로(`/run`, `/plans/:id/approve` 등)는 이번 변경에서 손대지 않았고 기존 capability/게이트를 그대로 통과해야 한다(`executionAuthority=NONE` 유지)

---

## 5. P2-2 — CI 편입·인벤토리 갱신·다음 자율 큐

### CI 편입

`.github/workflows/frontend-unit-tests.yml` 신규: PR(pull_request)에서 `pnpm install --frozen-lockfile` → `stock-analyzer` `pnpm run test:unit` → `api-server` safety-gate 테스트. 기존 `application-fast-ci.yml`(changed-scope)은 건드리지 않았다.

### 인벤토리 갱신

`docs/app-audit-inventory.json` 에 `auditRound: 2`, `audit2`(라우트 분류·probe 요약·테스트 결과·완료 항목·안전 게이트 엔드포인트), `nextQueue` 포인터 추가.

### 다음 자율 작업 큐(3차 이후 자동 선택)

- 생성기: `node tools/app-audit/build-next-queue.mjs` → `docs/app-audit-next-queue.json`
- 재실행 인터페이스: `node tools/app-audit/next-task.mjs` (다음 실행 가능 1건 출력) / `--all` / `--json`, 실행 가능 항목이 없으면 exit 2
- 선택 규칙: priority ASC → OPEN → `approvalRequired=false` 우선. 상태는 손으로 적지 않고 증거 파일에서 계산.

현재 큐: 총 10건(OPEN 3 / DONE 2 / BLOCKED 5). 다음 자동 선택 대상은 `P3-BACKEND-TEST-INFRA`.

### 모바일·PC UI 검증 — BLOCKED(사유 명시)

로그인 세션이 없어 인증 필요 화면의 실제 조작·캡처가 불가하다. 이번 라운드에서 확보한 대체 증거는 ① 타입체크 PASS ② `test:unit` 350/350 ③ 라우트 실 HTTP 호출 ④ Vite 프로덕션 빌드(`--outDir /tmp/audit-ui-build`) 성공 및 번들 내 `trade-automation/safety-gate` 포함 확인이다. **PASS로 위장하지 않고 BLOCKED로 남긴다.** 세션 제공 시 `--base` + `AUDIT_BEARER` 로 즉시 재실행 가능.

---

## 6. 보호 대상 무결성 (전후 동일)

| 대상 | 기대값 | 실측 | 판정 |
| --- | --- | --- | --- |
| `crypto-futures-15m-funding-v2.json` | `923103039780…` | `923103039780…` | 동일 |
| `derivatives-suite-result.json` | `c63bc2256862…` | `c63bc2256862…` | 동일 |
| `protected-manifest.json` | `de7a7335cbdc…` | `de7a7335cbdc…` | 동일 |
| `FROZEN.sha256` (`/root/btc-grid-3regime/out/_frozen/`) | `e9417a2f5a33…` | `e9417a2f5a33…` | 동일 |
| crontab | 42줄, `d4fb761517bd…` | 42줄, `d4fb761517bd…` | 동일 |
| BTC Grid 데몬 | PID 4022323 | `4022323 node` | 생존 |
| Stage 2~5 산출물 | `SHA256SUMS` 42항목 | `sha256sum -c` 42/42 OK | 동일 |
| 15m Virgin Holdout | 봉인 유지 | 열람·개봉 0건 | 유지 |
| 1H research_hold | 유지 | 변경 0건 | 유지 |
| PM2 | 26 online | 26 online | 동일 |
| `/api/healthz` | 200 | 200 | 동일 |
| git HEAD | `1c9124231` | `1c9124231` | 동일 |

`scripts/run-research-loop.js` 해시 불일치는 금지 조건에 따라 **미수정** 유지.

---

## 7. 이번 라운드 변경 파일

신규

- `tools/app-audit/route-sideeffect-audit.mjs` (+`out/route-sideeffect-classification.json`, `out/readonly-probe-results*.json`)
- `tools/app-audit/build-next-queue.mjs`, `tools/app-audit/next-task.mjs`
- `docs/app-audit-next-queue.json`
- `api-server/src/services/auto-trading-safety-gate.service.ts` (+`.test.ts`)
- `api-server/src/routes/trade-automation-safety-gate.route.test.ts`
- `stock-analyzer/src/components/auto-trading-safety-gate-panel.tsx`
- `stock-analyzer/src/lib/auto-trading-safety-gate.ts` (+`.test.ts`)
- `.github/workflows/frontend-unit-tests.yml`

수정

- `api-server/src/routes/trade-automation.ts` (안전 게이트 라우트 추가, 기존 라우트 무변경)
- `api-server/test.mjs` (신규 테스트 2종을 unit 그룹에 등록)
- `stock-analyzer/src/pages/auto-trading.tsx` (패널 마운트)
- `stock-analyzer/src/lib/{asset-navigation,scanner-request,unified-asset-search}.test.ts` (CJS 번들에서도 동작하는 루트 해석)
- `docs/app-audit-inventory.json`

api-server 는 **소스만** 수정했고 빌드 산출물 교체·PM2 재시작·`/opt/stock-app` 배포는 수행하지 않았다.

---

## 8. 별도 승인 대기

1. **P0** 운영 deploySha `6308c81d…` 계보 복구(배포 시 커밋 SHA 고정 + `/opt/stock-app/.deploy/current-sha` 재기록)
2. 인증 세션 토큰 제공 → 읽기전용 200 스키마 검증 및 모바일/PC UI 실검증
3. 자율 루프 스케줄러·상태 API 앱 노출(api-server 변경 배포)
4. Stage 6 후속 가설(H1/H2/H3) 및 Virgin Holdout 1회 개봉 배정
5. `scripts/run-research-loop.js` 해시 거버넌스 결정

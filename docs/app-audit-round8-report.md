# 8차 자율 실행 사이클 — E2E-AUTOMATION-WORKER-STATE

- 실행 시각: 2026-12-02 (KST)
- 선택: 7차 `next-task.mjs` 자동 선택 → `E2E-AUTOMATION-WORKER-STATE`
- 범위: 자동매매 화면·API 상태 ↔ 워커 하트비트·작업 진행·실행/중단/오류/차단·보호 상태 일치
- 원칙: 보호 조건 전부 유지(배포·PM2 재시작·main 병합·push·실주문 0건), 실제 불일치만 최소 수정

## 1. 점검 결과 (실제 결함 3건 / 무결 확인 3건)

| 항목 | 판정 | 근거 |
| --- | --- | --- |
| 화면 "작동 중" 배지 | **FIXED** | 배지가 정책 상태(`autoRun.state==='RUNNING'`)만 사용 → 워커 중단·오류·하트비트 지연·핸드오프 차단에서도 "작동 중"으로 표시되던 화면↔워커 불일치 |
| 마지막 성공/진행 구분 | **FIXED** | health에 `lastTickAt`(시도)+`tickOk`만 있어 "마지막 성공 작업"과 "마지막 실제 진행"을 구분 불가 → `lastSuccessfulTickAt`·`lastActivityAt`·`lastActivity` 추가 |
| /status 조회 실패 표시 | **FIXED** | 조회 실패 시 배지가 "정지됨"으로 보임 → "상태 조회 실패"(warn) |
| 프로세스 중단 | 무변경 확인 | `stop()` → `enabled=false`, `tickOk=null`, `errorCode=BACKGROUND_WORKER_STOPPED`, 마지막 성공 증거 보존 |
| 유휴 vs 고장 | 무변경 확인 | 조용한 틱은 실행 중, 작업 없음은 `lastActivityAt` 미갱신 → 정상 유휴를 오류로 표시하지 않음 |
| overlap skip | 무변경 확인 | `overlapSkipped` 틱은 health 미갱신(중복 실행을 신선한 하트비트로 위장하지 않음) |

### 수정 내용 (최소)
1. **서버 health 전이 분리** — `member-auto-trading-background-worker.service.ts`
   - 타입/초기값: `lastSuccessfulTickAt`, `lastActivityAt`, `lastActivity{evaluated,filledOrders,createdPlans,paperExitOrders,liveExitOrders}`
   - 순수 함수 `buildMemberAutoTradingBackgroundRuntimeHealth(previous, result, atIso, liveModeRequested)`로 틱 전이를 분리
   - `tickOk=true`일 때만 `lastSuccessfulTickAt` 갱신, 실제 작업(평가·체결·계획·청산)>0일 때만 `lastActivityAt` 갱신. 실패/유휴 틱이 성공·진행을 위장하지 못함
   - `/status` sanitizer에 3개 필드 추가(쓰기·주문 없음)
2. **화면 판정 헬퍼** — `stock-analyzer/src/lib/auto-trading-worker-state.ts` (신규, 순수)
   - `describeWorkerRuntime`: `UNKNOWN | STOPPED | STALE | ERROR | BLOCKED | RUNNING` + 원인/마지막 성공/마지막 진행 문구
   - `resolveEffectiveRunLabel`: 정책 RUNNING이어도 워커가 RUNNING이 아니면 `정책 ON · 워커 …` + `mismatch=true`
   - 6분 신선도, 미래 5초 초과 차단, 하트비트 누락/무효 처리
3. **화면 반영** — `auto-trading.tsx`, `auto-trading-run-control.tsx`
   - 배지: `data-policy-state`/`data-worker-state` 노출, 불일치 경고(`auto-trading-worker-mismatch`, `auto-trading-run-worker-mismatch`)
   - 상세 행: 서버 워커 · 마지막 하트비트 · 마지막 작업 진행(요약 포함)
   - `trade-automation-settings.tsx` 응답 타입에 신규 필드 반영

## 2. 상태 판정 규칙 (화면)
- 상태 미수신 → **확인 불가**(정상 간주 금지)
- `enabled=false` → **중단**
- 하트비트 누락/6분 초과/미래 5초 초과 → **지연**
- 최근 `errorCode` → **오류**(원인 코드 표시, 마지막 성공 시각 보존)
- `tickOk=false` 또는 `handoffReady=false` → **차단**
- 위 조건 모두 통과 → **실행 중**(마지막 성공·마지막 진행 표시)

## 3. 테스트/검증 (실행 증거)
- 신규 프론트 `auto-trading-worker-state.test.ts` **10/10**
  - 미수신/중단/지연/미래/누락/오류/실패틱/핸드오프 차단/정책 ON 불일치/정지 유지 + 화면 소스 계약
- 신규 백엔드 health 전이 **2/2** (기존 worker 테스트 파일에 추가)
  - 깨끗한 틱→성공 갱신, 유휴 틱→진행 미갱신, 실패 틱→성공/진행 보존+오류 코드, sync 실패→비성공, 잘못된 시각 fail-closed
- 백엔드 타입체크 **PASS**, 백엔드 unit **2797/2797, fail 0**
- 프론트 타입체크 **PASS**, 프론트 unit **383/383, fail 0**, `vite build` **PASS**
- 증거: `tools/app-audit/out/verification-round8.json`
- 참고: 개별 worker 테스트 파일을 `api-server/` cwd에서 단독 실행하면 기존 `automatic-live-preactivation-audit`가 `.github/config/...` 상대경로 때문에 실패한다(제품 결함 아님). 공식 러너·repo root 실행에서는 통과.

## 4. 보호 대상 무결성 (전/후 동일)
- HEAD `1c9124231`, 크론 42줄 `d4fb761517bd`, 데몬 PID `4022323` 생존
- funding-v2 `923103039780502d…`, derivatives `c63bc2256862474e…`, manifest `de7a7335cbdc9f37…`, FROZEN `e9417a2f5a33c076…`
- Stage2 SHA256SUMS 42/42 OK, PM2 26 online, `/api/healthz` 200(:8080)
- `executionAuthority=NONE`, `liveTrading=false`, 주문/배포/재시작/병합/push 0건, `run-research-loop.js` 미수정

## 5. BLOCKED 유지 (PASS 위장 금지)
- 인증 세션 200 스키마(111건 미검증 API)·모바일/PC 실화면·`E2E-AUTHENTICATED-USER-FLOW`
- P0 `deploySha 6308c81d…` 계보 복구, 운영 배포·PM2 재시작·main 병합
- 루프 스케줄러 배포, Stage 6 Holdout, `run-research-loop.js` 해시 거버넌스
- Paper Forward 데몬 관측 지속(`PAPER_FORWARD_CONTINUE`, 채택 아님)

## 6. 큐 갱신 / 9차 자동 선택
- `E2E-AUTOMATION-WORKER-STATE` → **DONE**
- 큐: total 22 / OPEN 5 / DONE 11 / BLOCKED 6
- 9차 자동 선택: **`E2E-BACKTEST-COST-PARITY`** (백테스트 가정 비용 ↔ 실제 Paper 체결 비용 일치)

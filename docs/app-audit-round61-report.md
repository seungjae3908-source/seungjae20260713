# 라운드 61 보고 — MASTER PROJECT: FE 테스트 실행 기반 복구

## 1. 목적
13개 핵심 기능·4개 시장을 "실제로 검증 가능한" 상태로 만들기 위한 선행 조건 = 프론트엔드 테스트 스위트가 실제로 실행되는 것.
이전 라운드까지 `node --test src/lib/*.test.ts` 는 104건 중 50건 실패로 사실상 검증 불가 상태였다.

## 2. 결과 요약
| 항목 | 이전 | 이후 |
|---|---|---|
| 실행된 테스트 | 104 | 417 |
| 통과 | 54 | **415** |
| 실패 | 50 | **2** (`BLOCKED_TEST_INFRA`) |
| tsc --noEmit (stock-analyzer) | 0 | 0 |
| tsc --noEmit (api-server) | 0 | 0 |

주요 계약 테스트(대시보드 4시장 집계, 매매일지 전용 화면 6종)는 실제 실행·통과했다.

## 3. 근본 원인과 수정 (모두 비보호 코드 / 동작 변경 없음)
1. **Node ESM 확장자 누락** — 상대 import 에 `.ts/.tsx` 미기재로 `ERR_MODULE_NOT_FOUND`. 테스트 56개, 소스 39개 파일에 확장자 명시.
2. **Vite 전용 별칭** `@/lib/*` 가 src/lib 내부에서 사용되어 Node 에서 해석 불가 → 상대경로로 치환(20개).
3. **Node 22 strip-only 모드 미지원 문법** — TS 파라미터 프로퍼티(`constructor(public x)`) 8개 클래스에서 필드 선언 + 대입으로 전개.
4. **JSX 파일에 갇힌 순수 로직** — `analysis-selection.tsx` 의 타입·정규화·URL 쿼리 함수를 `analysis-selection-core.ts` 로 분리하고 `.tsx` 는 재export. React 컨텍스트/훅은 그대로 유지(앱 동작 불변). 이로써 `.tsx` 를 로드할 수 없는 Node 테스트가 순수 로직을 검증할 수 있게 됨.
5. **잘못된 테스트 단언** — 자동매매 주문 수 테스트가 `'./display-count.ts'` 리터럴만 인정했으나 페이지는 정상적으로 `@/lib/display-count` 사용 → 별칭/상대경로 모두 허용.
6. **회귀 수정** — 파라미터 프로퍼티 전개 과정에서 `EmaAccumulator.period` 필드가 누락되어 tsc 3건 오류 발생 → 필드 복원, 0 오류 확인.

## 4. 남은 2건 — 정직한 분류
`paper-flat-recovery-backend.test.ts`, `paper-trading-storage.test.ts` 는 stock-analyzer 테스트가 **api-server 의 TS 서비스를 직접 import** 한다.
api-server 소스는 확장자 없는 import 를 쓰고, api-server `tsconfig` 는 `outDir: dist` 로 emit 하므로 `allowImportingTsExtensions` 를 켤 수 없고, 저장소에 vitest/tsx 같은 번들러 기반 러너도 설치되어 있지 않다(api-server 자체 테스트도 동일 이유로 실행 불가 — 기존 인프라 공백).
따라서 이 2건은 **BLOCKED_TEST_INFRA** 로 기록한다. PASS 로 표기하지 않는다. 해결에는 api-server 약 760개 파일의 import 확장자 정비 + 테스트 러너 도입이 필요하며, 이는 "한 번에 많은 파일 변경 금지" 원칙에 따라 별도 승인·별도 라운드 과제로 둔다.

## 5. 보호 무결성 (변경 전/후 동일)
- 브랜치 `agent/research-ui-markets-20261202`, HEAD `1c9124231`
- 보호 매니페스트 40개 중 39개 일치, 1개 차이 = `scripts/run-research-loop.js` (2026-12-01 선행 미커밋 변경, **미접촉**)
- cron 42줄 sha1 `d4fb761517bd11c263a996fedaa4f64ab1d32f18`, PM2 26/26 online, /healthz 200·/api/health 200, BTC Grid PID 4022323 유지
- 안전 플래그: executionAuthority=NONE, liveTrading=false, AUTO_TRADING=false, REAL_ORDER_ENABLED=false, PRIVATE_TRADING_API_ALLOWED=false, paidFallback=false
- 큐: 82 / OPEN 11 / DONE 63 / BLOCKED 8, sha `c1f5efd3a17c…` **미변경** (승인 대기 11건 일괄 승인 없음, BLOCKED 8건 변경 없음)

## 6. 완성도 산정 (임의 % 없음)
- 검증 인프라: FE 테스트 실행률 417/417 실행, 통과율 415/417 (99.5%) — 단, **테스트 통과 ≠ 기능 PASS**.
- 13개 기능의 화면 단위 E2E는 QA 계정 부재로 여전히 BLOCKED. 인증 영역은 PASS 로 올리지 않는다.
- 이번 라운드는 "검증 자체가 불가능했던 상태"를 해소한 선행 정비이며, 기능 PASS 판정은 별도 증거(렌더+핵심 데이터+권한+빈/오류 구분)로만 한다.

## 7. 다음 자동 선택 작업
1. 비보호 코드에서 화면·API 계약이 실제로 이어지는지 **공개(비인증) 영역부터** E2E 로 확인 — 기존 `playwright.readonly-gate` public 게이트 재사용.
2. 4개 시장(KR/US/SPOT/FUTURES)별 데이터 파이프라인 응답 계약을 read-only 로 실측(서버 GET 전용).
3. api-server 테스트 러너 공백은 큐 신규 항목 후보로 제안(대량 변경이므로 승인 필요).

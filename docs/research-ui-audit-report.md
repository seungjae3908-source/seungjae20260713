# 연구 UI 통합 감사 보고서 (2026-12-02)

- 브랜치: `agent/research-ui-markets-20261202`
- 범위: market-prediction-lab 연구 산출물 조사 → 오류 확인·수정 → Trading 탭 AI 연구소 조회 연동
- 금지 준수: 운영 배포/PM2 재시작/main 병합 없음, executionAuthority=NONE, 실거래·주문·거래소 개인 API 미사용

## 1. Git 상태

| 항목 | 값 |
|---|---|
| 서버 HEAD | `1c9124231` (branch `fix/worker-esy-dirname-20261023`에서 분기) |
| GitHub main | `00c23ea30ede14d4a0b630508b50057a6e69cc37` |
| 관계 | fast-forward 불가(분기) — 좌/우 10469 / 10484, main 병합 금지 |
| 작업 브랜치 | `agent/research-ui-markets-20261202` (로컬) |
| 커밋/푸시/PR | **미수행** — 사용자 승인 전 배포·병합 금지 규칙에 따름 |

## 2. 조사한 결과물 (원본 검증)

| 시장 | 시간봉 | 사이클/모델 | 생성·기준 시각 | 데이터 기간 | TRAIN/VAL/OOS | LogLoss 기준→후보 | ECE 기준→후보 | Acc 기준→후보 | MacroF1 기준→후보 | 비용 | 판정 | 상태 | 원본 | SHA256(16) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| crypto-futures-15m | 15m | tiny-softmax-...-15m-funding-v2-calibrated | 2026-12-01 (suite) | 2026-12-01 | 1674/354/356 | 1.136→1.129 | 0.1274→0.1143 | 28.37→29.21% | 0.2360→0.2585 | 미반영 | SHADOW_CANDIDATE_ISOLATED | 활성/승격 아님 | `docs/candidate-models-v2/crypto-futures-15m-funding-v2.json` | `923103039780502d` |
| crypto-futures-1h | 1H | tiny-softmax-...-1h-funding-v2-calibrated | 2026-12-01 (suite) | 2026-12-01 | 1246/254/256 | 1.230→1.229 | 0.2473→0.2505 | 17.97→17.58% | 0.1307→0.1266 | 미반영(게이트 왕복 12bps) | RESEARCH_HOLD | 활성/승격 아님 | `docs/candidate-models-v2/crypto-futures-1h-funding-v2.json` | `d6191788f185b81c` |
| spot-upbit-4h | 4H | 기준선 유지 | status 2026-11-30 | MISSING(원본에 기간 메타 없음) | —/—/360 | 1.280→1.160 | 0.2036→0.1459 | 36.11→31.39% | 0.2428→0.2571 | 왕복 20bps | RESEARCH_HOLD | 활성/승격 아님 | `docs/upbit-spot-suite-result.json` | `93c624366f0df4d3` |
| kr-stock-1d | 1D | tiny-softmax-kr-stock-1d-v1-calibrated | suite | 2016-12-05~2026-12-01 | 2351/498/498 | 1.265→1.150 | 0.1667→0.1084 | 42.97→34.14% | 0.3497→0.3279 | 왕복 33bps | RESEARCH_HOLD | 활성/승격 아님 | `docs/stock-market-suite-result.kr-stock-1d.json` | `d91a54ba4b6e37ab` |
| us-stock-1d | 1D | tiny-softmax-us-stock-1d-v1-calibrated | suite | 2016-12-05~2026-12-01 | 2421/513/516 | 1.324→1.172 | 0.2032→0.1562 | 35.08→26.94% | 0.3033→0.2601 | 왕복 6bps | RESEARCH_HOLD | 활성/승격 아님 | `docs/stock-market-suite-result.us-stock-1d.json` | `6bd3848963a8666c` |
| 실험 이력 | — | 34 사이클 | 마지막 2026-11-30T05:52:26.747Z | — | — | — | — | — | — | — | ABORT 1건 포함 보존 | — | `docs/research-loop/history.jsonl` | `f16c6f65e14d35bc` |
| BTC Grid | — | D 규칙 Paper Forward | 포워드 2026-12-02 | 시드 2026-11-01~12-01 | RT 24(시드) | — | — | — | — | 수수료 10.81/슬리피지 1.55/펀딩 0.60 | PAPER_FORWARD_CONTINUE | 실거래 미승격 | `/root/btc-grid-3regime/paper-forward` (모델 OOS와 분리) | — |

- 모든 수치는 **실제 원본 아티팩트**에서 읽었다(시뮬레이션/하드코딩 없음).
- 최신 결과 규칙: `max(verifiedAt, suiteEndTime, generatedAt)` 기준, 7일 초과 시 `STALE`. 동일 `experimentKey`는 최신 1건만 표시.

## 3. 발견 오류 및 조치

| # | 심각도 | 내용 | 조치 |
|---|---|---|---|
| 1 | 높음 | 15m `promotion.promoted=true`를 "승격 완료"로 표시할 위험(shadow 등록 의미) | **수정**: `activeModel/promoted=false`, `promotionBlocked=true`, verdict `SHADOW_CANDIDATE_ISOLATED` 강제 + 테스트 |
| 2 | 중간 | `research-center-status.json` markets에 15m 누락 | **미수정(보고)**: 원본 산출물 변경 금지. UI는 후보 아티팩트 직접 조회, `statusArtifactMissingCandidateMarkets`로 노출 |
| 3 | 중간 | 사용자 설명 "1H ECE 0.254→0.2505(개선)" vs 원본 0.2473→0.2505(악화) | **미수정(원본 우선)**: 원본 값 표시·보고, 데이터 보정 없음 |
| 4 | 중간 | 상태 파일이 후보/서비스 산출물보다 약 1일 지연 | **미수정(보고)**: 각 원본 직접 조회로 지연 영향 차단, STALE 규칙 적용 |
| 5 | 중간 | 기존 UI에 MISSING/STALE/WRONG_SHA/OOS 미완료 구분 없음 | **수정**: `dataStatus`, `freshness`, `integrity(SHA)`, `oosComplete` 필드·배지 추가 |
| 6 | 중간 | 절대경로·시크릿이 연구 텍스트에 섞이면 노출 가능 | **수정**: 계약 sanitizer에서 `/root|/home/...`, `apiKey=`, `sk_live_`, `ghp_` redaction + 테스트 |
| 7 | 낮음 | 동일 실험 사이클 중복 표시 가능 | **수정**: experimentKey dedupe, `duplicateExperimentKeys` 계수 |
| 8 | 낮음 | crypto 후보는 비용 미반영 ML 지표 | **미수정(원본 한계)**: "비용 미반영"으로 표시, 거래 게이트 비용은 별도 표기 |
| 9 | 정보 | KR/US는 거래 게이트 pass여도 ML 개선 미달 | **미수정(정책)**: research_hold 유지, 자동 승격 없음 |

## 4. 변경 파일과 이유

| 파일 | 변경 이유 |
|---|---|
| `research-dashboard/server.mjs` | `readResearchMarkets()` 신설 — 상태/후보/suite/history 원본 로딩, MISSING 행 생성, STALE/SHA/OOS/dedupe 계산, `researchMarkets` 제공 |
| `api-server/src/services/research-center-readonly-contract.service.ts` | `researchMarkets` 화이트리스트 sanitizer — 스키마·verdict·dataStatus enum 검증, 절대경로/시크릿 redaction, 활성/승격 강제 false |
| `stock-analyzer/src/lib/research-center.ts` | `ResearchMarkets`·`ResearchMarketResult` 타입 추가(dataStatus/integrity/freshness/oosComplete) |
| `stock-analyzer/src/components/research-markets-panel.tsx` | 신규 패널 — 시장 선택, 기준선/후보 비교, 상태 배지, 실험 이력, 상세 근거(SHA), 승격 버튼 없음 |
| `stock-analyzer/src/pages/research-center.tsx` | 연구 현황 탭에 패널 삽입 |
| `stock-analyzer/src/components/research-center-general.tsx` | 간편 보기에도 동일 패널 삽입 |
| `research-dashboard/test/research-markets.test.mjs` | 실원본 검증 2건 |
| `research-dashboard/test/research-markets-status.test.mjs` | fixture 5건(MISSING/WRONG_SHA/STALE/OOS/dedupe) + 실원본 1건 |
| `api-server/src/services/research-center-markets-contract.test.ts` | 계약 3건(승격 차단/경로·스키마/시크릿) |
| `stock-analyzer/e2e/research-markets-panel.spec.ts` | 모바일/데스크톱 캡처·검증 스펙(자격증명 없으면 skip) |
| `market-prediction-lab/docs/research-loop/research-center-artifacts.sha256.json` | **신규** 무결성 기준선(원본 미수정, 해시만 기록) |
| `docs/research-center-integration-20261202.md` | 조사·통합 보고서 |
| `docs/research-ui-audit-report.md` | 본 보고서 |

## 5. 테스트 결과 (실원본 vs fixture 구분)

| # | 항목 | 구분 | 결과 |
|---|---|---|---|
| 1 | 4개 시장+15m 결과 로딩(5행) | 실원본 | PASS (`research-markets.test.mjs`) |
| 2 | 시간봉별 결과 분리(시장\|시간봉 5조합) | 실원본 | PASS |
| 3 | 15m 후보 격리 표시 | 실원본 | PASS |
| 4 | 1H 개선 미달(LogLoss 개선, ECE/Acc/F1 악화) | 실원본 | PASS |
| 5 | 주식·현물 research_hold | 실원본 | PASS |
| 6 | 기준선/후보 비교 값 존재 | 실원본 | PASS |
| 7 | MISSING / WRONG_SHA / STALE / INVALID 표시 | fixture | PASS (3건) — INVALID는 스키마 거부 테스트로 확인 |
| 8 | OOS 미완료 표시(oos=0) | fixture | PASS |
| 9 | 오래된 결과와 최신 구분(7일 규칙, ageDays) | fixture | PASS |
| 10 | 중복 사이클 표시 방지 | fixture | PASS |
| 11 | 모바일 화면 | E2E | **SKIP** — 인증 세션/베이스 URL 미제공, 운영 배포 금지 |
| 12 | 데스크톱 화면 | E2E | **SKIP** — 동일 사유 |
| 13 | API 권한·비밀정보 노출 검사 | fixture(계약) | PASS (경로/키/계정 텍스트 redaction) |
| 14 | 기존 UI/API 회귀 | 실원본 | PASS — dashboard 72/72, api route 3/3, tsc 2개 PASS |
| 15 | 실거래 잠금·실행 권한 불변 | 실환경 읽기 | PASS — `liveTrading=false`, executionAuthority=NONE, 크론 sha1 불변 |

전체 실행:
- `research-dashboard`: **72/72 PASS**
- `api-server`: route 3/3, service 3/3 PASS, `tsc --noEmit` PASS
- `stock-analyzer`: `tsc --noEmit` PASS, Playwright 2건 **SKIP**(사유 명시)
- 실패 0건. 원본 데이터 수정·검증 조건 완화 없음.

## 6. 무결성 (SHA 전후)

`research-center-artifacts.sha256.json` 기준 8개 아티팩트 전부 **OK**(작업 전/후 동일):

- status `5a59694c71c98a07`, history `f16c6f65e14d35bc`, 15m `923103039780502d`, 1H `d6191788f185b81c`, spot `93c624366f0df4d3`, kr `d91a54ba4b6e37ab`, us `6bd3848963a8666c`, derivatives `c63bc2256862474e`
- 원본 mtime 변화 0건(읽기 전용), WRONG_SHA 0건.

## 7. 화면 캡처

- 경로(예정): `docs/research-ui-captures/research-markets-mobile.png`, `docs/research-ui-captures/research-markets-desktop.png`
- **현재 상태: 미생성(BLOCKED)** — 연구센터는 인증 세션이 필요하고, 이번 작업은 운영 배포·PM2 재시작 금지다. `RESEARCH_MARKETS_E2E=1`, `RESEARCH_MARKETS_E2E_BASE_URL`, 인증 스토리지가 제공되면 스펙이 캡처를 생성한다.
- 대체 검증: 반응형 클래스(`sm:`, `lg:`, `overflow-x-auto`, `grid-cols-2`)와 표 최소폭 스크롤 구조를 코드·타입 검사로 확인.

## 8. 남은 작업 / 배포 전 승인 필요

1. 인증 환경에서 모바일/데스크톱 캡처 생성 및 육안 확인.
2. `research-center-status.json` 재생성(15m 포함) — 원본 산출물 갱신이므로 별도 승인.
3. crypto 후보의 비용 반영 OOS 백테스트.
4. PR 생성·리뷰·main 병합, 운영 배포는 **사용자 승인 후**.
5. GitHub main과 서버 이력 분기(10469/10484) 해소 방침 결정.

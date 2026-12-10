# ROUND 86 — 운영 FE 결함 수정 및 배포 (D3 + FE 타입 결함 7종)

- 시각: 2026-12-05 16:5x~17:2x KST
- 성격: **오류 탐지 → 원인 분석 → 최소 수정 → 타입체크 → 빌드 → 운영 배포 → 검증**
- 실거래·자금이동·거래소 설정·.env·cron·BTC Grid 변경: **0건**

## 작업 1 — D3: 최신 봉을 "가장 오래된 봉"으로 표시하는 결함

| 항목 | 내용 |
|---|---|
| 원인 | 공급자별 캔들 정렬이 다름(업비트 최신→과거, 비트겟 과거→최신). `candles.at(-1)` 은 배열 끝을 최신으로 가정 |
| 수정 | `latestCandleByTime()` 신규(시각 기준 최대값 선택, 파싱 실패 시 배열 마지막 fallback), 코인 차트 최신봉 선택에 적용 |
| 부수 | 피드 신선도 문구 `시각 데이터 대기` → `시각 확인 필요`(시각 미확인과 지연을 구분) |
| 배포 | 운영 FE 소스 반영 후 `vite build` (1m 9s) → `dist/public` 정적 서빙 갱신 (백엔드 재시작 불필요) |
| 검증 | 빌드 성공 · 신규 chunk `stock-info-Btn6fUes` 에 신규 문구 포함 · 해당 chunk 내 `at(-1)` 0건 · 라우트 200 |

## 작업 2 — 운영 FE 타입 결함 36건 → 0건

| 결함 | 파일 | 성격 | 수정 |
|---|---|---|---|
| `setActivePopup` 미정의 | `pages/trading-ai.tsx` | **런타임 ReferenceError**(클릭 시 화면 파손) | `setOpenModal('accuracy')` |
| `ModalKind` 유니온 누락 | `pages/trading-ai.tsx` | 5건 타입오류, 모달 타입 불일치 | `ev/accuracy/indicators/indicator_all/indicator_ai` 추가 |
| `embedded` prop 미지원 | `pages/auto-trading.tsx` | 워크스페이스 탭 내부에 페이지 헤더·하단여백 중복 | `embedded?: boolean` 지원, 임베드 시 헤더 생략 |
| breadcrumb 널 안전성 | `components/app-sidebar.tsx` | 타입오류 | 지역변수 `breadcrumb` 로 정리 |
| 마커 타입 미지정 | `components/trade-chart.tsx` | 타입오류 | `SeriesMarker<Time>` 지정 |
| 존재하지 않는 prop 전달 | `components/paper-journal-sync-analytics-panel.tsx` | 조용히 무시되던 prop | 제거 |
| fixture 주입 미지원 | `pages/phase12-trade-automation-e2e.tsx` | **거짓 E2E**(시뮬레이션처럼 보이나 무시됨) | props 제거 + 주석, 실제 주입은 P2 |

`npx tsc -p tsconfig.json --noEmit` → **0 errors** · `vite build` 성공 · 운영 라우트 14개 전부 200 · `/healthz` 200 · `/api/health` 200.

## 상태 라벨 (임무 §13 기준)

| 기능 | 상태 |
|---|---|
| 알림/텔레그램 설정 병합(D6) | **DEPLOYED** (실데이터 병합 검증 완료, 인증 E2E는 차단) |
| AI 차트 최신봉 정합(D3) | **DEPLOYED** (E2E 미검증 — 로그인 필요) |
| FE 런타임 오류(`setActivePopup`) | **DEPLOYED** |
| 자동매매 임베드 렌더 | **DEPLOYED** |
| AI 연구소 자율 운영(§8) | **INVESTIGATED** (다음 작업 1순위) |

## 남은 작업 (다음 자동 실행)

1. **AI 연구소 자율성**: 현재 루프(231줄)는 AI가 target/hypothesis를 제안하고 스크립트를 실행하는 수준. OOS 검증·paper-forward·통계적 유의성·실패 원인 분석·실패 원장·다음 연구 선택·종료 판정이 없다 → 원장+선택 결정 모듈부터 순수 함수로 구현.
2. `paper_accounts/orders/positions/fills` 0행 vs `paper_journal_entries` 219행 조사(P1-7).
3. P0-SAFETY: `REAL_ORDER_ENABLED`/`PRIVATE_TRADING_API_ALLOWED` false 전환(사용자 확인 대기).
4. 인증 E2E 차단 해소(QA DB 비밀번호 또는 테스트 계정 승인).

## 롤백 방법

```
cp /opt/stock-app/stock-analyzer/.bak-round86/index.html.20261205-1700 /opt/stock-app/stock-analyzer/dist/public/index.html
cp /opt/stock-app/api-server/dist/index.mjs.bak.round85-20261205-164545 /opt/stock-app/api-server/dist/index.mjs && pm2 restart stock-app
```

---

## 작업 5 — AI 연구소 자율 판단 계층 (신규 구현, TESTED)

기존 `market-prediction-lab/autonomous-loop/loop.mjs`(231줄)에는 HOLDOUT 가드, 비용 반영 평가(ACCEPT/REJECT),
예산 종료, 중복 실험 차단, 원장 무결성 검사가 이미 있었다. 그러나 §8 이 요구하는
**통계적 유의성 / 실패 원인 분류 / 다음 연구 선택 / 종료 판정** 단계가 없었다.

신규 `autonomous-loop/judgment.mjs` (순수 함수, 파일·네트워크·시각 비의존):

| 함수 | 역할 |
|---|---|
| `significanceOf` | 정규근사 단측 z검정. 표본<30 은 판정 보류(과신 금지), 분산 0 은 통과 금지 |
| `failureCauseOf` | 사유 → 9종 원인 분류(NO_TRADES·SAMPLE_TOO_SMALL·NO_RAW_EDGE·COST_EROSION·FOLD_CONCENTRATION·NOT_SIGNIFICANT·OOS_DEGRADATION·DATA_QUALITY·UNKNOWN) |
| `CAUSE_REMEDY` | 원인별 "다음에 바꿀 것" 결정적 제안 |
| `failureRecordOf` | 실패 원장 행(가설·사유·원인·조치·지표·유의성) |
| `nextHypothesisFrom` | 원인 기반 변형 1개만 생성. 과최적화 의심 시 **폐기 후 이동** |
| `decideContinuation` | 미시도 가설 → 마지막 실패 변형 → 종료(예산·실패지배·소진) |
| `judgeExperiment` | evaluateExperiment + 유의성 → 최종 verdict(ACCEPT/HOLD/REJECT)·실패기록·다음가설 |
| `freeModelOnly` | 무료(Gemini/Groq/Llama/Gemma/Qwen) 외 모델 차단 |

**판정 규칙(중요)**: 비용을 넘긴 ACCEPT 라도 ①표본이 작으면 `HOLD`(승격 금지), ②유의하지 않으면 `REJECT(NOT_SIGNIFICANT)` 로 강등한다.
즉 "수익처럼 보이는 것"을 자동 승격하지 않는다.

테스트: **20/20 PASS** (신규) + 기존 loop **18/18 PASS** (회귀 없음) = `npm run test:autonomy` **38/38**.
`market-prediction-lab/package.json` 에 `test:autonomy` 스크립트 추가.

상태: **TESTED** (운영 루프 미연결 — 연결은 다음 작업).

## 작업 6 — 판정 계층을 실행기에 결선 (loop.mjs 무수정)

`withJudgment({ execute, judge, onRecord, tradesOf })` 를 추가해 **loop.mjs 를 한 줄도 고치지 않고** 자율 판정을 결선:
- `execute` 결과에 유의성·최종 verdict 를 덮어쓴다(비유의 ACCEPT → `REJECT(NOT_SIGNIFICANT)`).
- 실패 시 `FAILURE` 행(원인·조치·지표·유의성)과 `NEXT_HYPOTHESIS` 행(변형 가설)을 `onRecord` 로 내보낸다.
- 정상 ACCEPT 는 손대지 않고, executor 예외/거절도 그대로 통과(투명 래퍼).

테스트 3건 추가 → `npm run test:autonomy` **41/41 PASS** (judgment 23 + 기존 loop 18).

| 항목 | 상태 |
|---|---|
| 판정 계층 구현 | **IMPLEMENTED** |
| 테스트 | **TESTED** (41/41) |
| 운영 루프 결선 | **미적용** (스케줄러/루프 실행 파일은 보호 대상 → 별도 승인 후 1줄 교체) |
| 실거래 영향 | 없음(`executionAuthority: NONE` 유지) |

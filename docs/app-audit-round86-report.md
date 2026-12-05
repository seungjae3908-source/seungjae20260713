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

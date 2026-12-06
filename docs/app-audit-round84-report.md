# ROUND 84 — FULL APP FUNCTIONAL COMPLETION AUDIT

- 시각: 2026-12-05 16:3x KST
- 성격: **조사·계획 전용**. 코드/설정/DB 변경 0, 배포 0, PM2 조작 0
- 원칙: 테스트 통과 수 ≠ 완성도, 코드 존재 ≠ 완료. 실행으로 확인하지 못한 항목은 `BLOCKED`/`UNVERIFIED`로 남긴다.

---

## A. 보호 상태 (조사 전 = 조사 후)

| 항목 | 값 |
|---|---|
| branch / HEAD | `agent/research-ui-markets-20261202` / `1c9124231` |
| api-server/test.mjs | `41502071bb5a34d5…` |
| stock-analyzer/package.json | `6ab7b4d9d82ab9ee…` |
| run-research-loop.js | `a68fe0574353ac3d…` (기존 M 유지) |
| queue | `c1f5efd3a17c…` |
| cron | 42줄 / `d4fb761517bd` |
| PM2 | **26/26 online**, stock-app restart 60 |
| health | `/healthz` 200 · `/api/health` 200 |
| BTC Grid | PID 4022323 |
| /opt 번들 | `2026-11-30 09:27:22` 무변경 |

---

## B. 조사 방법과 증거

| 증거 종류 | 이번 라운드 실측 |
|---|---|
| 무인증 API 6종 GET | `/research/overview`·`/backtests`·`/paper-trading/accounts`·`/trade-automation/plans`·`/watchlist`·`/account-connections` → **전부 401 `LOGIN_REQUIRED`** |
| FE 라우트 | `App.tsx` 33개 라우트, `pages/` 37개 파일 |
| API 마운트 | `routes/index.ts` 40+ 마운트, 데이터 라우터 앞 `requireAuthenticated`(112행) |
| DB | 43 up 마이그레이션 / 51 테이블(R84 E2 조사) |
| 코드 참조 | 페이지 → 도메인 라우터 정적 매칭(예: `auto-trading.tsx`→`/trade-automation/*`, `admin.tsx`→`/admin`, `ai-chat.tsx`→`/api/ai/chat`) |
| 런타임 렌더 | R62~64 측정: `/login`, `/ai-chart`, `/account` 390/834/1440px 오버플로 0 (mock/게이트 모드) |

**검증 불가의 구조적 원인 3개**
1. 모든 데이터 라우터가 `requireAuthenticated` 뒤 → 무인증 401 (이번 라운드 재확인)
2. QA DB에 스키마 미적용(E2 미승인) → QA 계정·세션 발급 불가
3. QA 스테이징 미기동(E7) → 실제 저장/재조회 실험 불가

---

## C. 완성도 산정 기준 (가중치 공개)

9개 기준, 합계 100점:

| 기준 | 가중치 | 근거 |
|---|---|---|
| 1 화면 존재·렌더 | 10 | 파일+라우트 정적, 렌더는 실측 |
| 2 API 연결 | 15 | FE 호출 ↔ 마운트 경로 정합 |
| 3 DB 연결 | 15 | 사용 테이블이 마이그레이션에 존재 |
| 4 정상 데이터 표시 | **20** | 실제 응답 데이터가 화면에 표시되는지 |
| 5 저장·재조회 | **15** | 쓰기 후 재조회 일치 |
| 6 빈/오류 처리 | 5 | 빈 상태·오류 문구 구분 |
| 7 인증·권한 | 10 | capability 게이트 실효 |
| 8 모바일 상호작용 | 5 | 390×844 실제 조작 |
| 9 E2E 검증 | 5 | 인증 E2E 통과 |

배점 계수: **V(실행 검증)=1.0 · S(정적 근거)=0.5 · B(차단)=0 · N(해당없음)=0**

- **공식 완성도(검증률)** = 기존 130항목(13×10) 판정 기준 → **8/130 = 6.2%** (이번 라운드 신규 실행 검증 0건이므로 불변)
- **구현 성숙도(가중)** = 위 9기준 가중 평균 → **29.4%** (정적 배선 포함)
- 두 수치는 정의가 다르다. **"완료"는 6.2% 쪽만 인정**한다.

---

## D. 13개 기능별 판정

| # | 기능 | 라우트 | 상태 | 가중 성숙도 | 검증된 항목 | 핵심 근거 / 남은 차단 |
|---|---|---|---|---|---|---|
| 1 | AI 연구센터 | /research-center | **BLOCKED** | 27.5% | 0/100 | 페이지 900줄·`/research` 마운트(canAccessBasicInfo)·파일기반 산출물. 데이터 표시·저장 미검증 |
| 2 | 자동매매 | /auto-trading | **BLOCKED** | 27.5% | 0/100 | 1069줄·`/trade-automation/*`(canAccessAutoTrading)·trade_* 10테이블. 실행 검증 불가(잠금·인증) |
| 3 | 자동 모의매매 | /paper-trading | **BLOCKED** | 27.5% | 0/100 | auto-trading 재사용(initialMode=paper)·`/paper-trading`·`/paper-journal`·paper_* 6테이블 |
| 4 | 자동 백테스터 | /backtests | **BLOCKED** | 27.5% | 0/100 | 얇은 래퍼(18줄)→자동매매 흐름, `/backtests`(canAccessBacktests). 결과 저장 미검증 |
| 5 | AI 차트 | /ai-chart | **PARTIAL** | **40.0%** | 20/100 | 화면 렌더·빈 상태("종목 미선택")·3해상도 오버플로 0 **실측**. 실데이터·저장 차단 |
| 6 | AI 차트 실시간 | /ai-chart 내 | **BLOCKED** | 27.5% | 0/100 | 스트리밍·재연결 코드 존재(R67 수정). 실시간 수신 실측 불가 |
| 7 | AI 분석 | /ai-chat | **BLOCKED** | 27.5% | 0/100 | 258줄·`/api/ai/chat`·AI 캐시. 응답·저장 미검증 |
| 8 | 매매일지 | /journal | **BLOCKED** | 27.5% | 0/100 | `App.tsx` 내 JournalPage·`/paper-journal`·paper_journal_entries. 동기화 미검증 |
| 9 | 회원관리 | /admin | **BLOCKED** | 27.5% | 0/100 | 265줄·`/admin`(requireAdmin)·profiles·member_permission_audit. 승인/권한 변경 미검증 |
| 10 | 신호검색기 | /scanner | **BLOCKED** | 27.5% | 0/100 | 1783줄·`/market/scan`·`/scanner/crypto`. 신호 수신·저장 미검증 |
| 11 | 텔레그램 | /telegram-order | **BLOCKED** | 27.5% | 0/100 | 217줄·`/user-integrations`(canConnectPersonalTelegram)·telegram_* 5테이블 |
| 12 | 거래소 계정 연결 | /account | **PARTIAL** | **40.0%** | 20/100 | 화면·입력 2개·제출 버튼·설정누락 안내 **실측**(R62~64). 계정 저장·조회 차단 |
| 13 | AI 기능 통합 | /ai-chart·/ai-chat | **BLOCKED** | 27.5% | 0/100 | 교차 기능. 통합 흐름 검증 불가 |

**분포**: COMPLETE 0 · PARTIAL 2 · UI_ONLY 0 · API_ONLY 0 · MOCK 0 · BLOCKED 11 · MISSING 0
→ **13개 중 실제 사용 검증 완료 0개.** `MOCK`은 테스트 전용이며 제품 경로에 없음.

### 알려진 결함이 특정 기능에 미치는 영향
| 결함 | 영향 기능 | 내용 |
|---|---|---|
| D3 번들 시차 | 5·6·10 | `/opt` 번들(11-30)에 futures 캔들 정렬·`time=null` 필터 없음 → 런타임 차트 계약 불일치. FE 빌드(12-04)에도 `latestCandleByTime` 없음 |
| D2 분봉 캐시 부재 | 5·6 | 1D 캐시 129개만 존재, 분봉 캐시 0 → 장중 차트는 매 요청 라이브 의존 |
| D1 고아 산출물 | 10 | `latest_scanner_signals.json` 참조 0 → 현재 UI는 라이브 API 사용(영향 없음, 위생 문제) |
| **D6 (신규)** | 2·11 | push 설정 저장이 `enabled_types`를 교체해 **텔레그램 설정을 기본값으로 리셋** |
| D4 공개 표면 부재 | 전체 | 비로그인 시장 데이터 노출 없음(제품 판단 필요) |

---

## E. 남은 작업 전체 목록 (우선순위)

### P0 — 검증·사용을 막는 문제
| ID | 작업 | 대상 | 예상 | 선행 |
|---|---|---|---|---|
| P0-1 | E2 QA DB 마이그레이션 적용(B1 패치 + 42/43파일) | QA DB | 3h | 승인(DB 쓰기) |
| P0-2 | E4 QA 계정 + `profiles` 행(canPlaceOrders=false) | QA DB | 1h | P0-1 |
| P0-3 | E6 `.qa-dist` 빌드 + E7 :8082 기동 | QA staging | 2h | P0-1 |
| P0-4 | D3 `/opt` 번들 재빌드·배포(futures 캔들 정렬/필터) | 운영 번들 | 2h+ | **별도 배포 승인** |
| P0-5 | D6 알림 설정 저장 시 기존 설정 파괴 | `routes/push.ts` | 3h | 없음 |

### P1 — 핵심 기능 미완성
| ID | 작업 | 예상 | 의존 |
|---|---|---|---|
| P1-1 | 인증 E2E 7단계 실행(로그인→읽기→쓰기→재조회) | 4h | P0-1~3 |
| P1-2 | D2 분봉 캐시 생성·검증(장중 차트) | 12h | P0-3 |
| P1-3 | E9 FE QA 리빌드(`VITE_API_BASE_URL`, `latestCandleByTime` 포함) | 2h | P0-3 |
| P1-4 | D4 공개 데이터 표면 결정·구현 | 8h | 제품 결정 |
| P1-5 | P1-AUTHENTICATED-READONLY-PROBE(큐 항목) | 4h | P0-1~3 |
| P1-6 | E8 PM2 등록(선택) — 미등록 유지 시 수동 기동 | 1h | P0-3 |

### P2 — 안정성·UX
| ID | 작업 | 예상 |
|---|---|---|
| P2-1 | signal_events/outcomes/snapshots RLS 부재 정리(B2 연계) | 2h |
| P2-2 | D1 고아 산출물 정리 또는 생산자 재등록 | 1h |
| P2-3 | O1 stage1_scanner 25중복 프로세스 조사 | 2h |
| P2-4 | R5 `.env` 644→600 (승인 필요) | 0.5h |
| P2-5 | 기능별 빈/오류 상태 문구 정리(11개 BLOCKED 화면) | 8h |
| P2-6 | `notification_preferences` user_id UNIQUE 운영 반영(승인) | 1h |

### P3 — 개선
| ID | 작업 | 예상 |
|---|---|---|
| P3-1 | 테스트 중복 등록 9건 정리 | 2h |
| P3-2 | top-level assertion 파일 subtest 정규화 | 1h |
| P3-3 | `normalizeTimeframe` allowlist | 2h |
| P3-4 | 감사 문서·대시보드 정리 | 1h |

**합계 예상**: P0 11h · P1 31h · P2 14.5h · P3 6h = **약 62.5시간**(승인 대기·검증 재시도 제외)

---

## F. QA 환경 별도 추적

| 항목 | 상태 | 근거 |
|---|---|---|
| E1 QA 프로젝트 | **COMPLETE** | ref `ehbwizzrhrbpmttfxbfg`, 지문 `1121d96f33b6` ≠ `f83d89f0336d`, 키 2건 0600, preflight PASS, service key DIFFERENT, `GET /auth/v1/settings` **200** |
| B1 notification_preferences 충돌 | **정적 검토 완료 · 미적용** | 패치 초안 23/23 정적 + 8/8 계약 테스트, 부분 UNIQUE 불충분(42P10) 확인, canonical은 `member_id` |
| B2 signal performance | **제외 확정** | draft 헤더·코드 참조 0·RLS 0 |
| E2 마이그레이션 | **NOT_STARTED** (승인 대기) | 계획·순서·트랜잭션 위험표 완료 |
| E3 seed / E4 계정 / E5 env / E6 빌드 / E7 기동 / E8 PM2 / E9 FE / E10 쓰기검증 | NOT_STARTED | 각각 별도 승인 |
| 운영 프로젝트 접근 | **0회** | 이번 라운드 네트워크 호출 없음(로컬 401 프로브만) |

---

## G. 선행 관계

```
E2(P0-1) ─→ E4(P0-2) ─→ E6/E7(P0-3) ─→ P1-1 인증 E2E ─→ 13기능 검증
                                    └→ P1-2 분봉캐시, P1-3 FE 리빌드
P0-5(D6) ─ 독립, 즉시 가능 (승인 불필요)
P0-4(D3) ─ 배포 승인 필요, P1-3과 함께 처리 권장
P1-4(D4) ─ 제품 결정 선행
```

---

## H. 다음에 실제로 구현할 기능 1개 — **D6: 알림/텔레그램 설정 병합 저장**

선정 이유: 승인·환경 의존이 없고, 데이터 손실(사용자가 끈 알림이 되살아남)을 즉시 제거하며, 계약 테스트로 회귀 방지가 가능하다.

### 작업 단위
1. `routes/push.ts` PUT 핸들러에서 기존 행을 먼저 읽어 `DEFAULT_NOTIFICATION_TYPES` 밖 항목(텔레그램 마커·이벤트 키)을 보존하는 병합 함수 도입
2. 병합 함수 단위 테스트 추가(마커 중복 금지, 사용자 지정 유지, 신규 항목 추가)
3. API 계약 테스트: push 저장 후 텔레그램 설정이 유지되는지 (실제 모듈 사용, DB 없이 가능)
4. 회귀: 기존 `enabled_types` 소비자 7곳 동작 불변 확인(정적)
5. 문서·감사 대시보드 기록

예상 3시간 · 변경 파일 2개(`push.ts`, 테스트 1개) · **운영 .env/PM2/DB 무변경**

---

## I. 금지 준수
PM2 재시작 0 · 운영 배포 0 · Git push/merge 0 · 운영 DB 변경 0 · 실거래 0 · 거래소 설정 0 · `.env` 변경 0 · cron/BTC Grid/연구 루프 변경 0 · QA DB 접속 0. 이번 라운드는 조사·계획만 수행.

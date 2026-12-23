# Round 88 — 프로덕션 FE 정렬 · Agent Skills 설치 · OSS PoC · 자율 개발 루프 검증

작성: 2026-12-05 (KST) / 총괄 개발 + AI 연구 책임자
상태 라벨: INVESTIGATED / IMPLEMENTED / TESTED / E2E_VERIFIED / DEPLOYED / STABILIZED

---

## A. 보호 상태 (작업 전 = 작업 후)

| 항목 | 값 | 판정 |
|---|---|---|
| HEAD | 3c002e6af | 기록 |
| 보호 cron 라인/해시 | 40줄(`grep -c .`) / sha1 `d4fb761517bd…` | 불변 |
| PM2 | 26/26 online | 불변 |
| BTC Grid daemon | PID 4022323 `node src/paper-forward/daemon.js` | 생존 |
| /healthz, /api/health | 200 / 200 | 정상 |
| LIVE_TRADING | false | 불변 |
| FUTURES_LIVE_EXECUTION_AUTHORITY | NONE | 불변 |
| 실거래/입출금/자금이동 | 0건 | 없음 |

**P0-SAFETY (미해결, 사용자 승인 필요)**: `stock-app` 프로세스 환경에 `REAL_ORDER_ENABLED=true`,
`PRIVATE_TRADING_API_ALLOWED=true` 가 **기존부터** 설정되어 있음(금번 라운드에서 변경하지 않음).
미션 요구값은 `false`. 한 줄 수정 + stock-app 재시작으로 해결되나, 실거래 스위치이므로 단독 변경하지 않고 승인 대기.

---

## B. 근본 원인: 프로덕션 프론트엔드가 워크스페이스보다 3주 낡음 (해결)

브라우저 실측(로그인 후 12개 라우트)에서 발견한 3개 결함의 **공통 원인은 코드 버그가 아니라 빌드 소스 불일치**였다.

- 워크스페이스 `/root/seungjae20260713/stock-analyzer/src` = 2026-12-04 최신 (tsc 0 errors)
- 프로덕션 `/opt/stock-app/stock-analyzer/src` = 2026-11-12 스냅샷 (273개 파일 차이)

즉 프로덕션 번들은 **3주 전 프론트엔드**를 서빙하고 있었다. 워크스페이스 쪽에는 이미 수정된 상태였다.

| 결함 | 프로덕션(구) 증상 | 워크스페이스(신) |
|---|---|---|
| `/journal` 404 | 매매일지 화면이 `404 페이지를 찾을 수 없습니다` | `/journal` → `JournalPage`(UnifiedTradeJournalPanel) |
| `/scanner`, `/backtests` 권한 오류 | 정회원에게 `회원 관리 권한이 필요합니다` | `canAccessBasicInfo` / `canAccessBacktests` |
| `/paper-trading` 404 API | `GET /api/summary/paper` 404 + `정책 조회 실패` | 페이지가 해당 레거시 엔드포인트를 호출하지 않음(자동모의매매 단일 화면으로 통합) |

### 조치 (DEPLOYED)
1. 워크스페이스 FE 빌드: `VITE_SUPABASE_URL/ANON_KEY` 를 `/opt` env 에서 주입(값 비출력), `npx vite build` → 1m 2s, 143 precache entries.
2. 번들 검증: 프로덕션 Supabase ref 포함(`bawcbkoyovbeajkrnduq`) 확인, `/journal` 라우트 문자열 존재 확인.
3. 배포: `dist/public` → `/opt/stock-app/stock-analyzer/dist/public` (정적 파일 교체, PM2 재시작 불필요).
   롤백 백업: `dist/public.bak.round88` (19M). 롤백 = `cp -a public.bak.round88/. public/`.

### 실측 결과 (E2E_VERIFIED, 실제 Chromium + 실제 QA 회원 로그인)

PC 1440×900:

| 라우트 | capability-denied | 렌더 결과 |
|---|---|---|
| /journal | 0 | 통합 매매일지 렌더 |
| /scanner | 0 | 기술 검색기 렌더 |
| /backtests | 0 | 기술 과거검증 렌더 |
| /paper-trading | 0 | 모의매매(자동모의매매) 렌더 |
| /ai-chart | 0 | AI 차트 렌더(종목 미선택 상태 정직 표시) |
| /home | 0 | 코스피 5,241.55 -5.01% 등 실데이터 |
| /admin | 1 | 정상 차단(정회원) |

모든 라우트에서 콘솔 에러/페이지 에러 0건.

모바일 390×844 (isMobile+hasTouch):

| 라우트 | 가로 오버플로 | 노출 버튼 | 판정 |
|---|---|---|---|
| /journal | 0px | 8 | PASS |
| /scanner | 0px | 16 | PASS |
| /ai-chart | 0px | 11 | PASS |
| /paper-trading | 0px | 13 | PASS |
| /home | 0px | 13 | PASS |

로그인은 앱의 실제 해시 이메일 경로(`sha256('seungjae-stock-account:'+login)`)를 그대로 사용했고,
QA 계정은 regular 등급(주문/회원관리 권한 없음)이다. 스크린샷: `/root/qa-staging/artifacts/r88-mobile-home.png`.

---

## C. Agent Skills 13종 설치 (goose 1.60.1)

로딩 경로 확인: `~/.agents/skills/`(전역), `.agents/skills/`(프로젝트), 플러그인. `goose skills list` 로 인식 확인 완료.

| 스킬 | 출처 | 영역 |
|---|---|---|
| webapp-testing | anthropics/skills | Browser automation / Playwright |
| frontend-design | anthropics/skills | UI/UX |
| skill-creator | anthropics/skills | Agent skill 개발 |
| mcp-builder | anthropics/skills | Agent/MCP 개발 |
| react-best-practices | vercel-labs/agent-skills | React/Next 성능 |
| web-design-guidelines | vercel-labs/agent-skills | 접근성/UX 감사 |
| composition-patterns | vercel-labs/agent-skills | 컴포넌트 아키텍처 |
| property-based-testing | trailofbits/skills | 통계/불변식 테스트 |
| reproduce-bug | trailofbits/skills | Root cause analysis |
| validate-bug | trailofbits/skills | 독립 재현 판정 |
| differential-review | trailofbits/skills | 코드리뷰/보안 |
| supply-chain-risk-auditor | trailofbits/skills | 의존성 공급망 감사 |
| post-patch-validation | trailofbits/skills | 패치 사후 검증 |

- 커밋: anthropics `c82f95b`, vercel-labs `5a37a63`, trailofbits `149d7b2`
- 보안 검사: `curl|wget` 토큰 전송, `base64 -d | sh`, `/dev/tcp`, `~/.ssh`, `chmod 777`, `nc -e` 패턴 스캔 → **실질 위험 0건**(매치는 예제 코드의 정상적 `process.env` 사용)
- 설치 용량 1.6M, 기존 2개(builtin: goose-doc-guide, web-search)와 중복 없음
- **라이선스**: trailofbits = CC BY-SA 4.0(LICENSE 확인). anthropics/skills · vercel-labs/agent-skills 는 저장소 루트에 LICENSE 파일이 없어 **UNVERIFIED** — 내부 참조용으로만 사용하고, 외부 배포물에 포함하지 말 것.

---

## D. 투자 AI OSS 9종 평가 (실측 메타데이터)

| 프로젝트 | ★ | 라이선스 | 최근 push | 판정 |
|---|---|---|---|---|
| microsoft/qlib | 50,864 | MIT | 2026-12-04 | **보류** — torch/대용량, 기존 백테스터와 기능 중복. 개념 참조만 |
| microsoft/RD-Agent | 15,629 | MIT | 2026-10-21 | **보류** — LLM 비용/파이프라인 중복, 가설 자동화 아이디어만 차용 |
| freqtrade/freqtrade | 57,575 | GPL-3.0 | 2026-12-04 | **미채택** — GPL 전염 위험. 개념만 참조 |
| optuna/optuna | 15,145 | MIT | 2026-11-29 | **채택(PoC 통과)** — 하이퍼파라미터 자동 최적화 |
| evidentlyai/evidently | 8,098 | Apache-2.0 | 2026-09-29 | **후보** — 드리프트 감시, 의존성 큼(추후 격리 PoC) |
| nautechsystems/nautilus_trader | 32,067 | LGPL-3.0 | 2026-12-05 | **미채택** — Rust 체결엔진, 현행 어댑터로 충분 |
| QuantConnect/Lean | 22,878 | Apache-2.0 | 2026-12-05 | **미채택** — C# 런타임, 운영 부담 |
| ccxt/ccxt | 45,091 | MIT | 2026-12-04 | **후보(이미 설치됨)** — 현재 앱 참조 0건. 거래소 어댑터 통합 시 유용 |
| PyPortfolio/PyPortfolioOpt | 6,204 | MIT | 2026-07-07 | **보류** — cvxpy 컴파일 의존성, 4시장 비중 최적화 필요 시 도입 |

### optuna PoC (격리 실행, 실제 결과)
- 설치: `pip install --target /root/qa-staging/poc/optuna optuna==4.*` → **시스템 site-packages 오염 없음**
- 실행: 2변수 이차목적함수, TPE 샘플러, 60 trials
- 결과: `optuna 4.9.0 trials 60 best 0.0366 params {'x': 1.445, 'y': -2.183}` (해 1.5, -2.0에 수렴)
- 기존 전략 파라미터 탐색을 대체하지 않고 **AI 연구센터의 하이퍼파라미터 탐색 계층**으로만 도입 제안.

---

## E. DeepSeek 자율 개발 시스템 검증 (기존 구현 재사용)

구성 확인: `active_provider=custom_deepseek`, `model=deepseek-flash`, MCP 확장 `deepseek-audit-readonly`(읽기전용 fs) / `deepseek-paper-dev`(격리 작업디렉토리), 교차검토는 Gemini+Groq(무료 티어 강제: `resolveModelTier(...,'FREE')`).

검증 결과:
- `node tools/app-audit/ai-dev-loop.mjs status` → 큐 sha256 `c1f5efd3…`, 총 82(open 11 / done 63 / blocked 8), round 49, docIntegrity true, 레거시 작성기 FROZEN_HASH_MATCH, 주말 peak=false
- `notify:dry-run` → 14 결정(7종×2), **중복 억제 7**, **네트워크 호출 0**
- 체크포인트/재개/실패격리/리스/피크윈도우/쿼터: `checkpoint-store.mjs` + `loop-runner.mjs` 에 구현되어 있고 테스트로 고정
- 패치 실행기와 듀얼 리뷰어 실연결: `run-ai-dev-cycle.mjs`(patch-executor + createDualReviewer)

### 이번 라운드 개선 (IMPLEMENTED/TESTED)
`node --test <디렉토리>` 는 Node 22에서 디렉토리를 단일 테스트로 취급해 실패로 보였다(실제 결함 아님).
단일 명령으로 검증 가능하도록 npm 스크립트를 추가:

```
npm run test:ai-dev-loop   → # tests 93 / # pass 93 / # fail 0
```

(파일별 실행도 전부 통과: checkpoint 8, loop-runner 15, patch-executor 6, peak-window 13, queue-merge 11, risk-classifier 7, rollback 5, safety-guard 8, telegram-notify 11, unified-diff 9)

---

## F. AI 연구센터 자율성 (판정 계층)

- `market-prediction-lab/autonomous-loop/judgment.mjs`: 유의성(z검정, n<30 평가불가, 분산0 불통과), 9종 실패원인 분류 + 처방, 실패 원장, 단일변수 다음가설, 중단/지속 판단, 무료모델 가드, `withJudgment` 실행 래퍼
- `npm run test:autonomy` → **41/41 PASS** (이번 라운드 재확인)
- 남은 1줄: 프로덕션 `run-research-loop.js` 연결 — **보호 파일**이므로 승인 대기

---

## G. 남은 작업 (다음 자동 작업 순서)

1. P0-SAFETY: `REAL_ORDER_ENABLED` / `PRIVATE_TRADING_API_ALLOWED` → false 전환(승인 필요)
2. 13개 모듈 실사용 상호작용 E2E: 탭/모달/폼 저장·재조회/검색/삭제 (렌더 검증은 완료)
3. AI 차트: 종목 선택 → 실시간 갱신/누락·중복 캔들 감지/재연결 실증(4시장)
4. 연구센터: judgment 1줄 연결 + OOS/페이퍼포워드 단계 자동 진행
5. paper_* 정규화 미러 0행 원인(P1-7) 조사
6. intraday 캔들 캐시 부재(D2) / 익명 공개 데이터 표면(D4) 결정
7. QA DB 마이그레이션(E2~E10, 별도 승인)

---

## H. 금지 항목 준수

실거래 주문·취소·포지션 진입/청산 0건, 입출금·자금이동 0건, 거래소 권한 변경 0건,
`executionAuthority` 변경 0건, 운영 DB 스키마/데이터 변경 0건, 보호 cron/BTC Grid/연구루프 변경 0건,
운영 `.env` 변경 0건(값은 읽어서 빌드에 주입만), PM2 재시작 0건.

---

## I. AI 차트 실사용 검증 (추가, E2E_VERIFIED)

실제 QA 회원 세션 + 실제 프로덕션 API 로 측정. 값은 모두 실데이터이며 없는 데이터는 만들지 않았다.

### I-1. 4시장 캔들 무결성 (정렬·중복·누락)

| 시장 | TF | n | 오름차순 | 중복 | 비정상 누락 | 구간 |
|---|---|---|---|---|---|---|
| KR 005930 | 1D | 2447 | true | 0 | 523(주말·휴장, 최대 11봉) | 2016-12-05→2026-12-04 |
| KR 005930 | 1H | 2906 | true | 0 | 484(장 마감) | 2024-12-05→2026-12-04 |
| US AAPL | 1D | 2514 | true | 0 | 521(주말·휴장, 최대 4봉) | 2016-12-05→2026-12-04 |
| US AAPL | 1H | 3492 | true | 0 | 500(장 마감) | 2024-12-05→2026-12-04 |
| US AAPL | 4H | 501 | true | 0 | — | 최근 구간 |
| SPOT KRW-BTC | 1D | 200 | true | 0 | 0 | 2026-05-20→2026-12-05 |
| SPOT KRW-BTC | 1H | 200 | true | 0 | 0 | 2026-11-27→2026-12-05 |
| FUT BTCUSDT | 4H | 300 | true | 0 | 0 | 2026-10-16→2026-12-05 |
| FUT BTCUSDT | 1D | 90 | true | 0 | 0 | 2026-09-06→2026-12-04 |

- KR/US 주간 갭은 휴장일이므로 결함이 아니다(24시간 시장인 SPOT/FUT는 갭 0).
- 존재하지 않는 파라미터 조합은 502/404 로 **명시적 오류**를 반환한다(빈 캔들로 위장하지 않음).

### I-2. AI 차트 화면 (딥링크 = 스캐너/보유종목이 생성하는 실제 URL 계약)

`/ai-chart?assetType=…&market=…&symbol=…&ticker=…&name=…&timeframe=…`

| 케이스 | canvas | 요청 | 상태 표기 |
|---|---|---|---|
| AAPL US 1D | 7 | `/api/stocks/AAPL/candles?tf=1D` n=2514 | REST_ONLY(공개 WS 없음 — 정직 표기) |
| 005930 KR 1D | 7 | `/api/stocks/005930/candles?tf=1D` n=2447 | REST_ONLY |
| BTCUSDT BITGET 4H | 7 | `/api/crypto/futures/candles?...&granularity=4H` n=300 | LIVE_STREAM(공개 read-only) |

### I-3. 시간봉 전환 (실제 클릭)
`1시간` 클릭 → `tf=1H` 요청 발생, `4시간` 클릭 → `tf=4H` 요청 발생. 화면 상태·데이터 동시 갱신, pageerror 0.

### I-4. 지표 설정 저장·재조회 (실제 클릭 + 새로고침)
- 지표 설정 패널: **17개 토글**(SMA5 등) 노출
- `✓ SMA5` 클릭 → `+ SMA5` 로 상태 전이, localStorage `unified-analysis-chart-overlays.v1` 변경
- 새로고침 후에도 `+ SMA5` 유지 → **브라우저 저장·재조회 성공**
- 참고: 이 차트는 확률·승률·EV를 검증표본 연결 전까지 `INSUFFICIENT_SAMPLE`/`UNAVAILABLE`로 표기한다(수익성 허위 표시 없음).

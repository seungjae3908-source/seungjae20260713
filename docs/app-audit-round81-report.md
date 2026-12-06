# ROUND 81 — 인증된 QA 환경 준비도 확인 및 D3 번들 시차 계약 기록

- 작성: 2026-12-05 13:5x KST
- 성격: READ-ONLY 준비도 점검. 계정·세션 생성 0건, 쓰기 0건, 번들 변경·빌드·배포·PM2 조작 0건, 외부 API 0건, 시크릿 출력 0건.
- 최종 상태: `QA_READINESS_BLOCKED` / 대시보드 **6.2% 유지**

---

## A. 작업 전후 보호 상태 대조

| 항목 | 기준(R80) | R81 종료 | 판정 |
|---|---|---|---|
| branch / HEAD | agent/research-ui-markets-20261202 / 1c9124231 | 동일 | OK |
| run-research-loop.js | a68fe0574353ac3d… (미커밋 diff 보존) | 동일 | OK |
| api-server/test.mjs | 41502071bb5a34d5… | 동일 | OK |
| stock-analyzer/package.json | 6ab7b4d9d82ab9ee… | 동일 | OK |
| cron | 42줄 / d4fb761517bd | 동일 | OK |
| PM2 | 26/26 online, stock-app restart_time 60 | 26/26, 60 (무증가) | OK |
| /healthz · /api/health | 200 / 200 | 200 / 200 (:8080) | OK |
| BTC Grid | PID 4022323 | 동일 | OK |
| 작업 큐 | sha c1f5efd3a17c | 동일 | OK |
| 실거래 잠금 | executionAuthority=NONE, LIVE_TRADING=false, AUTO_TRADING=false, arm 부재 | 변동 없음 | OK |
| 대시보드 | 6.2% | 변동 없음 | OK |

불일치 0건.

---

## B. QA 환경 준비도 판정: **`BLOCKED`**

인증 E2E를 위한 3대 전제(격리 환경 / 분리 DB / 전용 계정)가 **모두 미충족**이므로, 이번 라운드에서도 인증 후 쓰기·조회 검증은 수행하지 않았다.

| 전제 | 상태 | 차단 사유(증거) | 필요 준비물 |
|---|---|---|---|
| 격리 QA 환경 | **없음** | `seungjae-staging` **PM2 목록에 부재**. 리스닝 포트는 `0.0.0.0:3000`(kiwoom-proxy), `0.0.0.0:8080`(stock-app) 뿐. staging 정의(`/opt/stock-app/ecosystem.config.js`)는 존재하나 **미구동** | 별도 포트·별도 cwd의 staging 기동 승인(현재 금지 항목) |
| QA DB 분리 | **없음(공유)** | `SUPABASE_URL`·`SUPABASE_SERVICE_ROLE_KEY`가 워크스페이스 .env = `/opt` .env = `.env.production` **3개 모두 동일**. 단일 Supabase 프로젝트 = 운영과 동일 저장소 | 별도 QA 프로젝트 또는 스키마/테넌트 격리 + 주입 승인 |
| 전용 QA 계정 | **없음** | `/root/.config/qa-readonly-storage-state.json` **부재**, QA 디렉터리 없음, 3개 env 파일 모두 `QA|TEST_EMAIL|TEST_PASSWORD|E2E|STORAGE_STATE` 키 **0건** | 운영자가 발급한 전용 QA 계정(역할·권한 명시) |
| 세션 보관·유효성 | **검증 불가** | 계정 미확보 → 토큰 발급·만료·권한 확인 자체가 불가 | 계정 확보 후 격리 경로(예: `chmod 600` 임시 파일)로만 보관 |

**금지 준수**: QA 계정 임의 생성 0, 운영 계정 로그인 시도 0, 로그인 우회·권한 변경 0, `VITE_SUPABASE_*` 주입 0, mock auth를 인증으로 간주 0. 인증 필요 응답은 전부 **`BLOCKED_AUTH_REQUIRED`**로 기록.

---

## C. Staging · QA DB · 계정 실측 상세

### C-1. Staging 구동 여부
- PM2 26개 중 `seungjae-staging` **없음** (이름 집합 검사). `kiwoom-proxy`는 존재.
- 리스닝 포트 실측: **3000, 8080만**. 4173/4174/5173/5180/9090 등 QA·개발용 포트 **미개방**.
- `/opt/stock-app/ecosystem.config.js`의 `seungjae-staging`(script=/opt dist, cwd=/opt/stock-app/api-server, env_file=/opt/.env)은 **정의만 존재**.
- 결론: **격리 staging 미구동**. 현재 인증 가능한 표면은 운영 표면(`:8080`) 하나뿐이며, 여기서 쓰기 검증은 금지.

### C-2. QA DB 분리 여부
```
SUPABASE_URL            : ws=set opt=set prod=set | ws==opt True  ws==prod True  opt==prod True
SUPABASE_SERVICE_ROLE_KEY: ws=set opt=set prod=set | ws==opt True  ws==prod True  opt==prod True
SUPABASE_ANON_KEY        : ws=set opt=set prod=set | ws==opt True  ws==prod False opt==prod False
```
- 3개 환경 파일이 **동일 프로젝트·동일 service role**을 가리킴 → **QA/운영 저장소 분리 없음**.
- 따라서 "저장 → 재조회" 검증은 **운영 데이터 변경**이 되어 **금지**. 읽기 전용 조회만 허용 가능하나, 인증 자체가 없어 실질 BLOCKED.
- 참고: anon key만 `.env.production`이 다름(키 세대 차이 추정). service role 동일이므로 **데이터 경계는 공유**로 판정.

### C-3. 전용 QA 계정·권한
- 계정 자료 파일·디렉터리·env 키 **모두 부재**.
- 권한(`canPlaceOrders` 등) 확인은 계정 확보 후 `/api/auth/profile` 응답으로만 가능 → 현재 **`BLOCKED_AUTH_REQUIRED`**.
- 운영 계정 사용은 명시 금지 사항이므로 **시도하지 않음**.

### C-4. 세션 보관·유효성
- 보관 수단만 정리(실행 안 함): 격리 임시 경로 + `chmod 600`, **리포지토리 커밋 금지**, 만료·`auth/profile` 재확인 절차. 현재는 **세션 자체가 없음**.

---

## D. D3 번들 시차 계약 차이표 (배포 없이 기록만)

### D-1. 산출물 시점
| 산출물 | 시각 | 소스 대비 |
|---|---|---|
| 워크스페이스 소스(HEAD 1c9124231 + 미커밋) | — | 기준 |
| **/opt API 번들(실행 중)** | **2026-11-30 09:27** | 번들 이후 변경된 **비테스트 소스 27개** |
| 워크스페이스 dist | 2026-11-20 20:45 | 더 오래됨(참조용) |
| **FE 정적 빌드(서빙 중)** | **2026-12-04 16:11** | **FE 소스 140개가 빌드 이후 변경** |

⇒ **양쪽 모두 stale**: API 번들은 소스보다 5일, FE 빌드는 소스보다 뒤짐(오늘 09:41 변경분 미반영). Round 79의 "FE가 API보다 최신"은 상대 비교일 뿐, **FE도 소스 기준으로는 stale**임을 이번에 확인.

### D-2. 항목별 계약 차이

| # | 계약 항목 | 소스(HEAD+미커밋) | /opt 번들(11-30) | FE 빌드(12-04) | 판정 |
|---|---|---|---|---|---|
| 1 | **futures 캔들 시간 오름차순 정렬** | **반영**(`.sort((left,right)=>…)`) | **미반영** — 해당 핸들러 영역에 `.sort(` **없음**, `.reverse()` **존재** | — | **런타임 결함 재현 가능** (Round 68 수정 미적용) |
| 2 | **`time=null` 캔들 제거** | **반영**(`.filter(candle => candle.time != null)`) | **미반영**(`.filter(` 없음) | — | 동일 |
| 3 | spot 캔들 `tf=1D/1W/1M` 지원 | 반영(`'days'` path) | **반영**(`candles/days` 3, `weeks` 1, `months` 1, `minutes` 7) | — | 양쪽 일치 |
| 4 | futures `granularity` allowlist 11종 | 반영 | **반영**(`granularity` 문자열 존재) | — | 양쪽 일치 |
| 5 | `latestCandleByTime` 최신봉 정규화(FE lib) | 반영 (`chart-candle-normalizer.ts` mtime **2026-12-05 09:41**) | — | **미반영 후보**(빌드 12-04 16:11 < 소스 12-05 09:41) | **PARTIALLY_CONFIRMED** (난독화로 번들 내 식별 불가, 파일 시점 근거) |
| 6 | FE API 경로 26종 | — | **26/26 존재** | 26종 사용 | 일치(R80) |
| 7 | 인증 요구 | `requireAuthenticated` | 동일 | 401 처리 | 일치 |

### D-3. 사용자 영향(현재 운영 표면)
- 인증 사용자에게 **futures 캔들 순서가 최신→과거로 뒤집혀** 표시되거나 `time=null` 봉이 최신봉처럼 노출될 수 있음(= Round 68에서 수정한 결함이 **런타임에는 아직 살아 있음**).
- spot/주식 캔들 계약은 양쪽 일치 → 영향 없음.
- 404류 엔드포인트 단절 근거 없음.

### D-4. 별도 배포 승인 대상 분리
| 대상 | 조치 | 위험도 | 승인 |
|---|---|---|---|
| /opt API 번들 재빌드·배포 | #1, #2 반영 | **높음**(운영 교체·PM2 재시작) | **필요** |
| FE 재빌드 | #5 및 140개 소스 반영 | 중(정적 자산 교체) | **필요** |
| 소스 추가 수정 | 없음(이미 수정됨) | — | 불필요 |

---

## E. 인증 E2E 7단계 실행 계획 및 격리 쓰기 규칙 (계획만, 미실행)

| 단계 | 화면 | API | 데이터 | 쓰기 여부 |
|---|---|---|---|---|
| 1 | 로그인 | `POST /api/auth/*` → `GET /api/auth/profile` | 세션 쿠키/토큰 | **QA 계정만**, 운영 계정 금지 |
| 2 | `/`,`/home`,`/market-overview` | `GET /api/market-overview` | 읽기 | 없음 |
| 3 | `/stocks`,`/stock-info`,`/ai-chart` | `GET /api/stocks/:t/candles?tf=`, `/api/crypto/{spot,futures}/candles` | 읽기(캐시+라이브) | 없음 |
| 4 | `/ai-chat`,`/scanner` | AI 분석·스캐너 조회 | 읽기 | 없음(프롬프트 전송도 쓰기로 간주 → 보류) |
| 5 | `/backtests`,`/paper-trading` | 백테스트/페이퍼 조회 | **기존 아티팩트 읽기** | 신규 백테스트 실행 = **QA DB에서만** |
| 6 | `/research-center` | `/api/research/*` | 읽기 | 없음 |
| 7 | `/journal`,`/account`,`/auto-trading` | 저널·계정 조회 | 읽기 | **주문·연결 변경 절대 금지**(안전 잠금 유지) |

**격리 쓰기 규칙**
1. 쓰기(POST/PUT/PATCH/DELETE)는 **QA 전용 DB/스토리지가 확인된 경우에만** 허용. 현재는 **공유 Supabase**이므로 **쓰기 검증 전면 금지**.
2. 기존 저장 데이터(차트 캐시·아티팩트·저널 스냅샷)는 **읽기 전용 재조회**만.
3. 쓰기 검증 시에도 주문/포지션/거래소 개인 API는 영구 제외.
4. 모든 요청·응답은 증거로 기록하되 토큰·키·비밀번호는 **마스킹**.
5. 세션 파일은 격리 경로 + `chmod 600`, 리포지토리 커밋 금지.

---

## F. 대시보드 점수 유지 근거

**P8 / S76 / B46 / N1 = 6.2% — 변동 없음.**
- 이번 라운드는 **준비도 점검 + 계약 기록**이며, 13개 기능 × 10기준 중 새로 검증된 항목 **0건**.
- 인증 게이트로 7개 영역이 여전히 BLOCKED(QA 계정·격리 DB 미확보).
- staging 미구동·DB 공유·계정 부재를 "환경 있음"으로 간주하지 않았고, 번들 계약 차이를 기능 PASS로 승격하지 않았다.

---

## G. 다음 단계 권장안

**즉시(승인 불필요, 읽기 전용)**
1. D3 #1·#2를 **릴리스 차단 항목**으로 등록(런타임 캔들 순서 결함 잔존).

**승인 필요(운영자 결정)**
2. **QA 계정 발급**(전용, 최소 권한) — 인증 E2E의 유일한 선행 조건.
3. **QA DB 분리**: 별도 Supabase 프로젝트 또는 스키마 격리 후 `.env` 주입(현재 금지 항목 → 명시 승인 필요).
4. **staging 기동**: 별도 포트·cwd로 격리 기동(PM2 추가 = 승인 필요, 기존 26개 프로세스 무접촉).
5. **번들/빌드 정합**: API 재빌드(#1·#2) 및 FE 재빌드(#5·140파일) — 위험도 높음, 별도 승인.

**권장 순서**: ②QA 계정 → ④staging(읽기 전용 검증 먼저) → ③QA DB(쓰기 검증) → ⑤번들·FE 재빌드 → 인증 E2E 7단계 실행.

---

## 보호 무결성 (시작 ↔ 종료)

branch/HEAD `agent/research-ui-markets-20261202` / `1c9124231` · run-research-loop.js `a68fe057…`(미커밋 diff 보존) · test.mjs `41502071…` · package.json `6ab7b4d9…` · cron **42줄/d4fb7615** · PM2 **26/26**, stock-app restart_time **60 무증가** · health **200/200** · BTC Grid **4022323** · queue **c1f5efd3** · 실거래 잠금(executionAuthority=NONE, LIVE_TRADING=false, AUTO_TRADING=false, arm 부재) **변동 없음** · 대시보드 **6.2%**.

쓰기 0건: 계정/세션 생성 0, DB 접속·쓰기 0, 파일 생성/수정 0(보고 산출물 제외), 캐시 0, cron 0, PM2 0, 빌드/배포 0, 외부 API 0, 시크릿 출력 0.

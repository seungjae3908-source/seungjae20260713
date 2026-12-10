# ROUND 80 — D1~D4 데이터·번들·공개 경로 읽기 전용 정밀 조사

- 작성: 2026-12-05 13:4x KST
- 성격: **READ-ONLY 조사**. 코드·설정·캐시·cron·PM2·DB·번들 변경 **0건**. 외부 API 호출 **0건**(로컬 파일·기존 로그·로컬 GET만).
- 최종 상태: `READ_ONLY_INVESTIGATION_COMPLETE`

---

## 0. 판정 요약

| ID | 원인 판정 | 조사 상태 | 핵심 근거 |
|---|---|---|---|
| **D1** `latest_scanner_signals.json` 15일 미갱신 | **`PRODUCER_NOT_REGISTERED`** (부수적으로 `STALE_DATA`) | **CONFIRMED** | 저장소·워크스페이스 dist·/opt 번들·FE 번들·PM2 로그 224개 **전수에서 참조 0건**. producer·consumer 모두 코드에 존재하지 않음 |
| **D2** 분봉·인트라데이 캐시 부재 | **`SOURCE_EXISTS_CACHE_MISSING`** | **CONFIRMED** | BE는 인트라데이 **지원**(spot `unit` 1~240 / futures `granularity` 11종 / stocks `tf` + 캐시 TTL·1분봉 파생). 캐시에는 `-1D` 129건만 존재 = 요청 이력 부재의 결과 |
| **D3** FE·API 번들 시차 | **`BUNDLE_STALE`** (엔드포인트·스키마는 `COMPATIBLE_WITH_WARNINGS`) | **CONFIRMED** | FE 빌드 2026-12-04 16:11 > /opt 번들 2026-11-30 09:27. 번들 이후 변경된 비테스트 소스 **27개**. FE API 경로 26종은 양쪽 번들에 모두 존재 |
| **D4** 비로그인 공개 데이터 표면 부재 | Round 79 **원문 복원 성공** — 별도 조사 | **CONFIRMED**(문서·코드 근거) | `routes/index.ts`의 `requireAuthenticated`가 사실상 전 엔드포인트 적용. D1~D3와 **중복 아님**(인증 경계 항목) |

---

## D1 — latest_scanner_signals.json 미갱신 원인

### 1) 현재 상태
- 파일: `api-server/latest_scanner_signals.json` (git tracked), 크기 1,410,705 bytes
- **mtime = 2026-11-20 07:59:47**
- 내부 최신 timestamp = `2026-11-20 07:59:47` (entry[0]) — mtime과 **정확히 일치**
- 구조: 100개 엔트리 링버퍼, 각 `{timestamp, total_count:68, signals[68]}`, 5분 간격(07:59:47 → 07:54:39 → 07:49:31 …), 최古 `2026-11-19 23:30:35` ⇒ **약 8시간 구간을 덮는 롤링 스냅샷**

### 2) 실제 확인한 파일·함수·경로
- 참조 검색 범위(전수, `node_modules`/`.git` 제외): 저장소 전체 소스, `api-server/dist/index.mjs`, `/opt/stock-app/api-server/dist/index.mjs`, `stock-analyzer/dist/public/assets/*.js`(118 chunk), `/opt/stock-app`, `/opt/stock-app-releases`, `/root/.pm2/logs`(224 파일)
- 결과: **`latest_scanner_signals` 문자열 참조 0건** (문자열 상수·경로 조합·로그 어디에도 없음)
- `git log -S "latest_scanner_signals" --all` → **0 커밋**(추적 파일 내용에도, 어떤 소스 diff에도 이 이름이 등장한 적 없음)
- 참조가 존재하는 곳은 **감사 산출물뿐**: `docs/app-audit-round12/14/79-report.md`, `tools/app-audit/out/probe-*.ts`, `docs/app-audit-next-queue.json`

### 3) 관련 코드 위치
- **producer 없음**: `api-server/src`, `stock-analyzer/src`, `scripts/`, `*.py` 전수에서 0건
- **consumer 없음**: FE 라우트/훅에서 0건. 현재 스캐너 화면은 파일이 아니라 **라이브 API**를 사용:
  - `stock-analyzer/src/pages/signal-scanner.tsx:704` → `fetchSignalScanner(request, signal)`
  - `stock-analyzer/src/pages/scanner.tsx:596` → `refetchInterval: 30_000` (30초 주기 라이브 조회)

### 4) 로그·타임스탬프·해시
- PM2 로그 224개에서 `scanner_signals` 언급 **0건**
- 파일 mtime(11-20 07:59) 이후 갱신 이력 없음. 동일 시기 git 커밋: `b1a161ff5 fix(pipeline): harden runtime guards, pm2 cwd, lock cleanup, and feature validation`, `d84db9f01 fix(research-ai): …`
- 대조군: 같은 디렉터리의 `api-server/candidates.json`은 **13:33 현재도 갱신 중**(워커 활성) ⇒ "디렉터리 쓰기 권한/프로세스 이상" 문제가 아님을 배제

### 5) 소스 기준 / 6) /opt 번들 기준
- 소스: producer·consumer **모두 부재** → dead artifact
- /opt 번들: 동일하게 부재(문자열 0) → **런타임도 이 파일을 읽지 않음**

### 7) 원인 확정 여부 → **CONFIRMED**
현재 코드베이스에 이 파일을 **생성하는 프로세서가 등록되어 있지 않고**, 소비자도 없다. 즉 11-20 이후 갱신이 멈춘 것이 아니라 **해당 산출물 경로 자체가 리타이어(orphan)** 되었고, 마지막 기록 시점의 파일이 그대로 남아 있다.

### 8) 사용자에게 미치는 실제 영향 → **없음(현재 기준)**
- 화면이 이 파일을 읽지 않으므로 **stale 데이터를 최신 신호처럼 표시할 경로가 존재하지 않음**.
- 스캐너 화면은 라이브 API + 30초 재조회 구조 → 오래된 스냅샷 노출 위험 **NOT_REPRODUCED**.
- 다만 이 파일이 "스캐너 최신 신호"로 오인될 수 있는 **문서·운영 혼동 위험**은 존재(감사 중 실제로 D1로 오탐된 사례가 그 증거).

### 9) 후속 조치 / 10) 위험도·승인
- (a) orphan 파일을 삭제·아카이브하거나, (b) 스캐너 스냅샷을 계속 유지할 거라면 producer를 **명시적으로 재등록**하고 파일 내 `timestamp`와 화면 표시를 연결.
- 위험도 **낮음**(읽기 전용 확인 완료), 단 파일 삭제·이동은 보호 대상 접점이므로 **별도 승인 필요**.

---

## D2 — 분봉·인트라데이 캐시 부재

### 1) 현재 상태
- `api-server/data/chart-cache/` : **129파일, 129개 전부 `-{1D}` 접미사**, 53MB, 최신 mtime 2026-12-05 13:03
- 분봉 캐시 디렉터리 **없음**(`data/*minute*` 0건)
- 기타 로컬 캔들 파일: `api-server/ws_candles.json`(2026-11-18, 69,821B) — 정적 스냅샷

### 2) 다른 경로에 분봉이 있는가 → **있다(설계상 지원)**
`api-server/src/services/market-data.base.service.ts`:
- 캐시 키가 **시간봉 단위**: `candleCachePath()` → `${ticker}-${timeframe}.json` (line ~117)
- TTL: 분·시간봉 `2분`, 그 외 `12시간` (line ~123)
- **1분봉 파생**: `oneMinuteDerivationSize()`가 `3m/5m/15m/30m`를 1분봉에서 합성 (line ~130)
⇒ 캐시 구조 자체가 인트라데이를 전제로 설계되어 있고, **`-1D`만 존재하는 것은 "미지원"이 아니라 "인트라데이 요청이 없었다"**는 뜻

### 3) 화면 요청 시간봉 vs 백엔드 제공 시간봉
| 시장 | FE가 쓰는 시간봉 | BE 엔드포인트 | BE 제공 범위 |
|---|---|---|---|
| KR/US 주식 | `1m`,`5m`,`15m`,`1D`,`1W` (소스 실측) | `GET /api/stocks/:ticker/candles|chart?tf=` → `stocks.ts:1428`, `MarketDataService` | `normalizeTimeframe()`은 **무검증 통과**(기본값 `1D`) — 값은 provider/캐시 레이어로 전달 |
| CRYPTO_SPOT | `unit`(분) / `tf=1D·1W·1M` | `GET /api/crypto/spot/candles` → `crypto.ts:179` | `unit` **1~240분**(기본 15), `1D/1W/1M`은 Upbit days/weeks/months |
| CRYPTO_FUTURES | `granularity` | `GET /api/crypto/futures/candles` → `crypto.ts:248` | allowlist **11종**: `1m,3m,5m,15m,30m,1H,4H,6H,12H,1D,1W` (기본 15m, limit ≤1000) |

### 4) 미지원인가, 다른 저장소/API에 존재하는가 → **API에 존재**(공개 시세 직접 조회)
- 인트라데이 캔들은 **캐시 없이 공개 provider에서 online 조회**하는 구조. 캐시는 KR/US(Kiwoom 계열) 경로에만 붙음.
- 따라서 "분봉 데이터 부재"는 **기능 미지원이 아니라 캐시 커버리지 0**이다.

### 5) 일봉을 분봉으로 오인하거나 오래된 데이터 재사용 경로가 있는가
- 캐시 키에 timeframe이 포함되므로 `1D` 파일이 분봉 요청에 재사용되는 **구조적 경로 없음**(키 분리).
- TTL(분봉 2분)과 `savedAt` 비교 로직으로 stale 판정.
- **관찰(경미)**: `normalizeTimeframe()`이 **allowlist 없이 원문 통과** → 임의 문자열이 캐시 파일명이 될 수 있음(경로 정규화로 traversal은 차단되지만 무한 키 생성 가능). 결함 확정은 아님(P3 관찰).

### 6) 판정 및 의미
- **`SOURCE_EXISTS_CACHE_MISSING`** — 인트라데이는 지원·제공되며, 로컬 캐시만 일봉이다.
- 실제 사용자 영향: 인증 세션만 있으면 인트라데이 차트는 **동작 가능성이 높음**(정적 근거). 단 **인증 없이 실측 불가 → `BLOCKED_AUTH_REQUIRED`**.
- 후속 조치: (a) 인증 확보 후 4개 시장 인트라데이 실측, (b) "캐시=일봉, 분봉=라이브" 정책을 문서화. 위험도 낮음 / 조치 없음(조사만).

---

## D3 — 프론트엔드와 API 번들 시차

### 1) 빌드 시각
| 산출물 | 시각 | 크기 | 비고 |
|---|---|---|---|
| FE 정적 빌드 (`stock-analyzer/dist/public/assets/index-BEBp8E-c.js` 등 118 chunk) | **2026-12-04 16:11** | 총 1.94M chars(비-vendor) | `app.ts:26` 경로로 서빙 |
| /opt API 번들 (`/opt/stock-app/api-server/dist/index.mjs`) | **2026-11-30 09:27** | 4,339,878B / 4,336,647 chars | 실행 중인 코드 |
| 워크스페이스 dist | 2026-11-20 20:45 | 4,153,899B | 참조용(더 오래됨) |
| HEAD 커밋 | 2026-11-29 21:15 | — | /opt 번들은 HEAD 이후 빌드 |

### 2) 소스 ↔ /opt 번들 비교
- 모듈 마커(`// src/...ts`) 추출: **/opt 357개**, 워크스페이스 dist 343개, opt-only 14개(exchange-rate, grid-auto-trade, hybrid-auto-trade, research-loop, research-video, shadow-status, bitget-order-client, automatic-execution-journal-sync 등), ws-only 0개 → **/opt가 더 최신**
- 라우트 모듈 46개 중 /opt 번들에 마커 없음 **3개**: `agent-hub-control-bridge.ts`, `agent-hub-control-contract.ts`, `futures-market-data.network-smoke.ts` (워크스페이스 dist도 동일 → **양쪽 동일 = FE/API 불일치 아님**, 번들 인라인/비출력 성격)
- **번들 이후 변경된 비테스트 소스 27개** (예: `routes/crypto.ts` 2026-12-05 10:11, `routes/trade-automation.ts`, `services/member-auto-trading-background-worker.service.ts`)
- 구체 미반영: 캔들 정렬/`time=null` 제거 수정(소스 `crypto.ts`에 존재) 및 `latestCandleByTime` 정규화 — **두 번들 모두 `latestCandleByTime` 0건**

### 3) FE 호출 경로 vs 번들 등록 경로
- FE 번들에서 추출한 API 후보 36개 중 클라이언트 라우트 성격 10개(`/market-overview`, `/stocks/kr`, `/crypto/:symbol` 등)를 제외한 **API 경로 26종 → /opt 번들·워크스페이스 dist 모두 존재(누락 0)**
- 결론: **엔드포인트 삭제·개명으로 인한 404 위험은 이번 조사 범위에서 발견되지 않음**
- FE가 `BASE='/api'`(`stock-analyzer/src/lib/api.ts:618`)로 상대 호출 → 경로 prefix 계약 일치

### 4) 파라미터·응답 필드·enum·인증·에러 형식
- 캔들 응답 필드(FE 정규화기 사용: `time/open/high/low/close/volume`) **모두 /opt 번들에 존재**
- 마커 카운트(opt ≥ ws): `granularity` 25 vs 16, `quoteVolume` 25 vs 24, `fetchedAt` 48 vs 44 → **/opt가 더 많은 처리 경로 포함**(구버전 아님)
- 인증 요구: 양쪽 동일(`requireAuthenticated`) → FE가 비인증 상태에서 401 처리하는 동작 일치(라운드 79 실측: 인증 전 API 호출 0)
- 에러 형식: `{ok:false,error,...}` 계열 문자열이 양쪽에 존재 → 형식 불일치 증거 없음

### 5) 삭제·변경 엔드포인트 또는 스키마 불일치 가능성
- 경로 수준: 불일치 0
- **스키마 수준: 미검증(부분)** — 실제 응답을 인증 후 비교하지 않았으므로 "필드 존재" 이상의 계약 검증은 `BLOCKED_AUTH_REQUIRED`

### 6) 소스 기준 정상 vs /opt 번들 기준 정상 (분류)
| 기능 | 소스 기준 | /opt 번들 기준 | 비고 |
|---|---|---|---|
| 캔들 정렬 계약(futures ascending, null 제거) | **정상**(2026-12-05 수정) | **미반영**(stale) | 런타임에서 순서 결함 재현 가능 |
| `latestCandleByTime` 최신봉 정규화 | 정상 | 미반영 | 실행 중 앱은 구 로직 |
| 라우트 표면(26 API 경로) | 정상 | 정상 | 일치 |
| 인증 게이트 | 정상 | 정상 | 일치 |
| FE(2026-12-04 빌드) | — | **최신** | FE가 API보다 앞섬 |

### 7) 런타임 혼동 방지
- 실행 중 PM2 `stock-app`의 `pm_exec_path`는 `/opt/stock-app/api-server/dist/index.mjs`이고 `pm_cwd`는 워크스페이스다(라운드 78 실측). **정적 FE는 워크스페이스 `stock-analyzer/dist/public`(12-04)**, **API는 /opt 번들(11-30)** 이라는 **비대칭 조합**이 실제 운영 표면이다.

### 8) 판정
- 주 판정 **`BUNDLE_STALE`**, 부 판정 **`COMPATIBLE_WITH_WARNINGS`**
- 사용자 영향: 인증 후 캔들 정렬/최신봉 표시가 소스와 다르게 보일 수 있음(계약 위반 1건 상당). 404류 단절은 근거 없음.
- 후속: /opt 번들 재빌드 여부 결정 → **빌드·배포·PM2 재시작 필요, 별도 승인 필수(위험도 높음)**.

---

## D4 — Round 79 원문 복원 및 확인

### 원문 복원 (추측 없음)
Round 79 보고서 원문 그대로:
- `docs/app-audit-round79-report.md:96` — `| D4 | 비로그인 공개 데이터 표면 부재 | 설계상 전 API 인증 필수 | "공개 화면 E2E"·비로그인 사용자 시장 데이터 노출 요건과 충돌 가능(제품 판단) | P2 |`
- `docs/app-audit-round79-report.md:115` — `4. (P2) D4 제품 결정: 비로그인 사용자에게 시장 데이터를 노출할지(공개 라우트 신설) 여부 — 보안/비즈니스 판단이므로 코드 변경 전 승인 필요.`
- JSON 원문: `{"id":"D4","title":"비로그인 공개 데이터 표면 부재","cause":"전 API 인증 필수 설계","impact":"공개 E2E 요건과 충돌 가능(제품 판단)","priority":"P2"}`

⇒ **D4 = "비로그인(anonymous) 공개 데이터 표면 부재"** (복원 성공, `D4_NOT_RECOVERABLE` 아님)

### 읽기 전용 확인
- 코드 위치: `api-server/src/routes/index.ts` — `router.use(requireAuthenticated)`가 `/auth/profile` 이후 **모든 라우트 앞**에 위치. 그 앞에 있는 예외는 `autoRehearsalPreviewRouter`, `/telegram/webhook`, `/admin`, `/research/copilot`, `/auth/profile`뿐
- 공개 엔드포인트 실측(라운드 79): `/healthz`·`/api/health`만 200, 데이터 계열 6종은 전부 401 `LOGIN_REQUIRED`
- FE도 비인증 시 전 라우트에서 로그인 폼만 렌더
- **D1~D3와 중복 아님**: D1은 orphan 산출물, D2는 캐시 커버리지, D3는 번들 시차, D4는 **인증 경계/제품 정책**

### 판정
- **CONFIRMED** (코드·실측 근거). 성격: **제품 정책 결정 사항**(결함 아님). 공개 라우트 신설은 보안 영향이 있으므로 **별도 승인 필요**.

---

## 추가 관찰 (D1~D4 범위 밖, 기록만)

| ID | 관찰 | 근거 | 우선순위 |
|---|---|---|---|
| O1 | `stage1_scanner.mjs` 프로세스가 **동시 25개** 실행 중 (cwd `api-server`, mtime 2026-11-30 21:20, 출력 대상 `/root/futures_scan_latest.json`) | `ps -eo args` 카운트 25, `/proc/644610/cwd` | P2 (자원·중복 실행 여부 확인 필요, **중단·정리 금지 — 별도 승인**) |
| O2 | `api-server/latest_scanner_signals.json`(1.4MB) + `ws_candles.json` + `pre_rise_candidates.json` 등 **orphan 후보 산출물 잔존** | 참조 0건 | P3 |
| O3 | `normalizeTimeframe()` 무검증 통과(주식 캔들 `tf`) | `stocks.ts:220-226` | P3 |
| O4 | 운영 표면이 **FE 12-04 + API 11-30** 비대칭 조합 | 라운드 79·80 실측 | P1 (D3와 동일) |

---

## 최종 결론 (요청 형식)

### A. 즉시 수정이 필요한 항목과 이유
1. **D3 (P1)**: 실행 중 API 번들이 소스보다 뒤처져 **캔들 정렬/최신봉 계약 수정이 런타임에 미적용**. 사용자에게 순서 결함이 노출될 수 있음. (수정 자체는 재빌드·배포·PM2 재시작 = 별도 승인)
2. **O1 (P2)**: 스캐너 프로세스 25개 동시 실행 — 중복 실행/자원 경합 여부 확인 필요.
3. **D1 (P2)**: orphan 산출물 정리 또는 producer 재등록 결정(현재 사용자 영향 0이므로 긴급도 낮음).

### B. 별도 승인 또는 QA 환경이 필요한 항목
1. **D2** 검증: 4개 시장 인트라데이 차트 실측 → **인증 세션 필요**(현재 `BLOCKED_AUTH_REQUIRED`).
2. **D4** 결정: 비로그인 공개 데이터 표면 신설 여부(보안·비즈니스 판단).
3. **D3** 조치: /opt 번들 재빌드·배포(위험도 높음).
4. **O1/O2**: 프로세스 정리·파일 아카이브(보호 대상 접점).

### C. 인증된 E2E 검증으로 넘어가기 위한 선행 조건
1. QA 계정 또는 읽기 전용 세션 승인(계정 발급 / storageState / 격리 QA 중 택1) — **없으면 D2·D3 스키마 검증 영구 BLOCKED**
2. 번들 정합 결정(FE 12-04 vs API 11-30) — 검증 기준선을 "소스 기준"과 "실행 번들 기준"으로 분리 유지할지 확정
3. 안전 잠금 재확인(라운드 78 §G 체크리스트) 및 상태변경 요청 금지 원칙 유지
4. E2E 3계층(정적/인증후 렌더/스키마) 증거 템플릿 합의

---

## 보호 무결성 (시작 ↔ 종료)

| 항목 | 시작 | 종료 | 판정 |
|---|---|---|---|
| branch / HEAD | agent/research-ui-markets-20261202 / 1c9124231 | 동일 | OK |
| run-research-loop.js | a68fe0574353ac3d… (미커밋 diff 보존) | 동일 | OK |
| api-server/test.mjs | 41502071bb5a34d5… | 동일 | OK |
| stock-analyzer/package.json | 6ab7b4d9d82ab9ee… | 동일 | OK |
| cron | 42줄 / d4fb761517bd | 동일 | OK |
| PM2 | 26/26 online, stock-app restart_time 60 | 동일 | OK |
| health | 200 / 200 | 200 / 200 | OK |
| BTC Grid | PID 4022323 | 동일 | OK |
| queue | sha c1f5efd3a17c | 동일 | OK |
| 실거래 잠금 | executionAuthority=NONE, LIVE_TRADING=false, AUTO_TRADING=false, arm 부재 | 변동 없음 | OK |
| dashboard | 6.2% | **변동 없음** | OK |

- 이번 라운드 쓰기 0건: 파일 생성/수정/삭제 0, 캐시 생성/갱신 0, cron 변경 0, PM2 조작 0, 외부 API 호출 0, 테스트 실행 0, 시크릿 출력 0.

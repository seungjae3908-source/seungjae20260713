# 라운드 37 — AI 개발 협업 자동화 실동작 읽기 전용 감사

- 작성 시각: 2026-12-04 13:29 KST
- 모드: **읽기 전용 감사** (소스·설정·보호 파일·PM2·크론 무수정, 감사 산출물·인벤토리·큐 기록만 갱신)
- 산출물: `tools/app-audit/out/ai-collab-audit-round37.json`, 본 문서, 인벤토리(`auditRound=round37`)·큐 갱신

---

## 0. 한 줄 결론

**Gemini/Groq 검토는 실제로 돌고 있고(크론 + 로그 + 상태 파일), 중복·호출 상한 방지도 작동한다. 그러나 (1) DeepSeek은 코드·설정·트리거가 전무하고, (2) 검토 지적을 수정 작업으로 바꾸는 소비자가 0건이며, (3) 체크포인트/재개는 어디에도 구현되어 있지 않다. 게다가 research/ops용 Gemini 키가 2026-11-30부터 401로 죽어 5일간 607건의 교차검토가 반쪽(PARTIAL/FAILED)으로 돌았다.**

---

## 1. 보호 대상 전후 무결성

| 항목 | 기준값 | 실측(2026-12-04 13:29 KST) | 판정 |
|---|---|---|---|
| Branch | agent/research-ui-markets-20261202 | 동일 | 유지 |
| HEAD | 1c9124231 | 1c9124231 | 유지 |
| crontab | 42줄 / sha1 d4fb761517bd… | 42줄 / d4fb761517bd11c263a996fedaa4f64ab1d32f18 | 유지 |
| BTC Grid daemon | PID 4022323 | `node src/paper-forward/daemon.js` 생존 | 유지 |
| 검색기 sha256 | e2194b3f82394c10… | e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873 | 유지 |
| Stage2 SHA256SUMS | 42/42 | 42줄 | 유지 |
| healthz | 200 | 200 | 유지 |
| PM2 | 26 online | 26 total / 26 online | 유지 |
| executionAuthority / liveTrading | NONE / false | NONE / false | 유지 |
| 15m Virgin Holdout / 1H research_hold | 봉인 / 유지 | 변경 없음 | 유지 |
| 미승인·외부차단 | P3-AI-RETRY-AFTER-ADHERENCE, P1-1-LOOP-SCHEDULER, costs.json 12vs13·33vs37, 인증 BLOCKED 8건 | 그대로 | 유지 |

이번 라운드에서 **수정된 소스·설정·크론·PM2는 0건**이다. 쓰기 작업은 감사 산출물 JSON/MD와 인벤토리/큐 JSON뿐이다.

---

## 2. 4대 흐름 판정표

판정 규칙: **흐름 = 종단 자동 연계(코드→트리거→상태 전달→런타임 흔적)의 가장 약한 고리**, 세부 기능은 각각 별도 판정.

| 흐름 | 판정 | 핵심 근거 |
|---|---|---|
| **A. DeepSeek 완료 → Gemini/Groq 자동 검토** | **NOT_IMPLEMENTED** | DeepSeek 문자열은 감사 산출물 2개에만 존재(코드·설정 0건). Gemini/Groq 검토 구간 자체는 LIVE |
| **B. AI 검토 지적 → 수정 작업 자동 전달** | **NOT_IMPLEMENTED** | `state/reviews`, `ledger.jsonl`, `blockedProfiles`를 읽어 작업을 만드는 소비자 0건 |
| **C. 무료 한도 소진 → 중단 → 체크포인트 재개** | **NOT_IMPLEMENTED** | 안전 중단·기록은 research 경로에서 LIVE, 그러나 **checkpoint/resume 구현 0건** |
| **D. 중복 생성·무한 반복 방지** | **LIVE_VERIFIED** | 중복 리뷰 0, 일일 상한 준수, `NO_NEW_BAR` 스킵 실제 작동. 단 cross-verify 가설 dedupe는 NOT_IMPLEMENTED |

### 2-1. 세부 판정 (파일:라인 + 런타임 증거)

#### 흐름 A
| 세부 | 판정 | 파일:라인 | 런타임 증거 |
|---|---|---|---|
| A1 DeepSeek 실행/완료 → 다음 단계 트리거 | NOT_IMPLEMENTED | repo-wide `rg -il deepseek` → 0건(코드/설정) | 없음 |
| A2 연구 사이클 완료 → Gemini/Groq 교차 검토 | LIVE_VERIFIED | crontab:15 `45 */3`; `run-video-research.mjs:291`; `research-ai-review.mjs:40`; `research-ai-review-worker.mjs:386` | `logs/ai-review.log` 21:45/00:45/03:45Z 3회, `ai-review/latest.json` (researchSha 1c912423…, provider groq) |
| A3 영상별 Gemini+Groq 교차 검토 | LIVE_VERIFIED | crontab:13 `*/15`; `run-video-research.mjs:240,252` | `state/reviews/*.json` 753건, `review-ledger.json` 오늘 68건 |
| A4 shadow ML → Groq 선별 → Gemini 심사 | LIVE_VERIFIED | crontab:31,32; `pipeline.mjs:382`; `pipeline.mjs:293`(429 분기) | `pipeline.log` 2026-12-03T22:10Z: groq ok:true / gemini ok:false |

**발견 결함(A-1): research/ops Gemini 키 401 — 5일간 교차검토 반쪽**
- 증거: `state/reviews` 753건 중 gemini 실패 607건 전부 `GEMINI_HTTP_401`, 마지막 성공 `2026-11-30T01:52:16Z`, 최초 실패 `2026-11-30T02:07:05Z`. 일자별 401: 11-30 123, 12-01 164, 12-02 143, 12-03 153, 12-04 24.
- 상태: `PARTIAL 629 / FAILED 32 / CROSS_REVIEWED 92` → **92건만 진짜 교차검토**.
- 동일 키를 쓰는 `shadow-multi`도 `gemini-worker.json lastError=GEMINI_HTTP_401`, `pipeline.log gemini ok:false`.
- 간접 증거: api-server 키(53자, 지문 다름)를 쓰는 `dual-ai-verify`는 `gemini-3.5-flash-lite`로 정상 OK → **두 키 중 research/ops 키만 무효**로 추정(키 값 원문은 출력하지 않음. 실제 API 재호출로 확정하지 않았다).
- 안전 측면: **유료 모델 전환 없음**(`safety.paidFallback:false`, 429→종료). 즉 "조용히 유료로 넘어가는" 위험은 없고, 대신 **조용히 반쪽 검토**가 5일간 지속됐다.

#### 흐름 B
| 세부 | 판정 | 파일:라인 | 런타임 증거 |
|---|---|---|---|
| B1 video reviews → 수정 작업 변환 | NOT_IMPLEMENTED | `rg 'state/reviews|NEEDS_FIX'` → 0건 | reviews 753건, 소비 0 |
| B2 cross-verification ledger → 작업 변환 | NOT_IMPLEMENTED | 쓰기측 `research-dual-ai-verify.mjs:237-238,254`만 존재 | ledger 매일 1건 append, 소비 0 |
| B3 worker blocked/deferred → 작업 변환 | NOT_IMPLEMENTED | `research-ai-review-worker.mjs:540` (저장만) | `latest.json deferredProfiles[forward, STALE_RELEASE_EVIDENCE]` 5일 방치 |
| B4 지적 → 코드 수정 재투입·재검토 | DISCONNECTED_CODE | `auto-dev-loop.js:526`(가드 파이프라인 존재), crontab:6-9 `#PAUSED-20261130#` | `logs/auto-dev-*.log` 없음, `latest-cycle.json` 2026-12-01 이후 정지 |

#### 흐름 C
| 세부 | 판정 | 파일:라인 | 런타임 증거 |
|---|---|---|---|
| C1 429 시 유료 전환 없이 안전 중단(research) | LIVE_VERIFIED | `research-ai-review-worker.mjs:307,13,502`; `research-ai-review.mjs:40`(exit 75) | `ai-review.log` `NO_NEW_EVIDENCE / CONFIGURED_FREE_ONLY_QUOTA_UNKNOWN`, `latest.json safety.paidFallback:false` |
| C2 429 cooldown·DAILY_EXHAUSTED(quota governor) | TEST_ONLY_UNVERIFIED | `research-provider-quota-v1.mjs:64,87`; 테스트 6/6 | 런타임 429 사례 미관측, governor 상태가 파일로 영속되지 않음(메모리 Map) |
| C3 coordinator quota gate 읽기/쓰기 | DISCONNECTED_CODE | `autonomous-research-coordinator-v2.mjs:60,88` | 크론/PM2 호출 0건 → 자동 실행 안 됨 |
| C4 체크포인트/재개 | NOT_IMPLEMENTED | `run-video-research.mjs:226`(일자 카운터만), `:240`(geminiDisabled 회차 지역변수), 429 처리 0건; `auto-dev-loop.js:78`(가드 상태 파일) | 재개 가능한 단계·오프셋 저장 없음 |

**발견 결함(C-1): video 잡은 429/Retry-After도, 실패 격리 영속화도 없다**
- `rg '429' run-video-research.mjs` → **0건**. gemini 401이 나도 `geminiDisabled`는 그 회차 변수라 다음 15분 회차에 다시 호출 → 5일간 607회 무효 호출 + Groq 호출/일일 카운터 소모.

#### 흐름 D
| 세부 | 판정 | 파일:라인 | 런타임 증거 |
|---|---|---|---|
| D1 video 중복 검토 방지 + 일일 250 상한 | LIVE_VERIFIED | `run-video-research.mjs:37,229,252` | 고유 videoId 753개(중복 0), 오늘 68/250 |
| D2 evidence-digest 캐시 + 호출/재시도 상한 | LIVE_VERIFIED | `research-ai-review-worker.mjs:441,404,465` | `latest.json {providerNetworkCalls:0, maxTransientRetriesPerProfile:1}` |
| D3 shadow 예산·바 구간 가드 | LIVE_VERIFIED | `ai.mjs:61,87`; `gemini-worker.mjs:30` | `api-budget.json skipped{crypto-futures-1h: NO_NEW_BAR, window_run_cap:1}` |
| D4 auto-dev cycle guard | DISCONNECTED_CODE | `auto-dev-loop.js:526`; 테스트 `auto-dev-cycle-guard.test.js:207` | 크론 PAUSED → 미작동 |
| D5 dual-ai-router 시도 상한 | LIVE_VERIFIED | `dual-ai-router.js:48,312`; 테스트 `:82` | 상한 도달 사례는 로그에 없음 |
| D6 cross-verify 가설 dedupe | NOT_IMPLEMENTED | `research-dual-ai-verify.mjs:236` `hypothesisId=live-${Date.now()}` | ledger 매일 동일 가설이 새 ID로 누적(19KB) |
| D7 큐 재선택 무한 루프 방지 | LIVE_VERIFIED | `next-task.mjs`(blockedOn 스킵) | `next-task --json` → `no runnable task; exit=2` |

---

## 3. 실제 AI 호출량·한도 상태 (관측값)

| 경로 | 오늘 호출 | 설정 상한 | 근거 |
|---|---|---|---|
| video-ai-review | 68 videos / 68 calls, failures 0 | 250/일 | `state/review-ledger.json` |
| shadow pipeline | groq 32 / gemini 0 | groq 700 / gemini 1050 | `state/api-budget.json` |
| gemini-worker(위임) | 1 call, lastError `GEMINI_HTTP_401` | 150/일 | `state/gemini-worker.json` |
| research ai-review | providerNetworkCalls 0 | maxCalls 3/스캔 | `ai-review/latest.json` |
| dual-ai-verify | 1회/일 | governor rpm 8·rpd 200·tpm 200k(gemini) | crontab:5 + ledger |

- **잔여 무료 한도: UNKNOWN** — 공급자가 클라이언트에 노출하지 않음(`PROVIDER_QUOTA_NOT_EXPOSED_TO_CLIENT`).
- **AI별 비용(USD): null** — 사용 원장 없음. 추정하지 않았다.
- **유료 폴백 경로: 0건** (코드·설정·산출물 확인).

---

## 4. 테스트 커버리지와 사각지대

**잘 덮인 곳**
- `research-production/test/research-ai-review-worker.test.mjs` (25+): 무료 전용 fail-closed, digest 캐시 1회 검토, stale-release deferral, 429/401/408/5xx 매핑, 백오프 보존, "예산 1콜이면 4번째 요청 금지".
- `research-production/test/research-provider-quota-v1.test.mjs` 6/6: RPM 대기, RPD 중단, 429 쿨다운, TPM, 대기 예산 초과.
- `market-prediction-lab/tests/auto-dev-cycle-guard.test.js`: 중복 가설 차단 + `AI_LIMITS` 상한(provider 2/총 4).
- `api-server` ai-chat 관련 18/18 + 4/4: 429 매핑, malformed 200 fail-closed, 유료 경로 0건.

**사각지대**
1. `/opt/stock-app/ops/video-research/run-video-research.mjs`(398줄) **테스트 0건** — 이번 401/무한 재시도 결함이 여기서 5일간 unnoticed.
2. `/opt/stock-app/ops/shadow-multi/pipeline.mjs`·`ai.mjs`·`gemini-worker.mjs` 테스트 없음(이벤트 수집 selftest 1개뿐).
3. `research-dual-ai-verify.mjs` 엔트리포인트(모델 기본값, hypothesisId) 테스트 없음.
4. `invocationMode`가 크론 실행을 `MANUAL`로 기록하는 문제를 잡는 테스트 없음.
5. AI 검토 결과→큐 자동 등록 검증 테스트 없음(기능 자체가 없음).

---

## 5. 새로 발굴·등록한 큐 항목 (9건, 이번 라운드 실행 금지)

| ID | 우선순위 | approvalRequired | 요지 |
|---|---|---|---|
| P2-RESEARCH-GEMINI-CREDENTIAL-401 | P2 | **true** | research/ops Gemini 키 401(5일, 607건). 키 회전·설정은 운영자 결정 |
| P2-VIDEO-AI-REVIEW-RESILIENCE | P2 | **true** | video 잡에 429/Retry-After·영속 실패 격리·1건 단위 체크포인트 추가(운영 스크립트) |
| P2-RESEARCH-AI-INVOCATION-HONESTY | P2 | false | `invocationMode`가 SYSTEMD_TIMER만 인식 → 크론 실행도 `MANUAL/scheduledInvocationObserved:false`로 기록 |
| P2-AI-REVIEW-TO-TASK-PIPELINE | P2 | **true** | 흐름 B 미구현. AI 지적→큐/작업 명세 자동 생성은 거버넌스 결정 |
| P2-DUAL-AI-VERIFY-DEDUPE | P2 | **true** | `hypothesisId=live-${Date.now()}` → 동일 가설 매일 중복 append. 원장 계보 정책 필요 |
| P3-DUAL-AI-VERIFY-MODEL-FALLBACK-DRIFT | P3 | false | 기본 폴백 `gemini-2.5-flash`/`llama-3.3-70b-versatile` vs registry `3.5-flash-lite`/`gpt-oss-20b` (env 우선이라 런타임 영향 없음) |
| P2-AUTO-DEV-LOOP-RESUME | P2 | **true** | auto-dev 4개 루프 PAUSED + `latest-cycle.json` 3일 정지 + checkpoint/resume 부재 |
| P2-RESEARCH-QUOTA-GATE-SCHEDULER | P2 | **true** | coordinator(quota gate read/write)가 크론/PM2에 없음 → 42줄 크론 변경 승인 필요 |
| P2-DEEPSEEK-INTEGRATION | P2 | **true** | DeepSeek 코드·설정 0건. 신규 공급자 도입 전략 결정 |

큐 카운트: 53 → **62** (OPEN 2 → 11, DONE 43, BLOCKED 8). 실행 가능(approvalRequired=false + 차단 없음) OPEN은 2건(P2-RESEARCH-AI-INVOCATION-HONESTY, P3-DUAL-AI-VERIFY-MODEL-FALLBACK-DRIFT)이지만 **이번 라운드는 등록까지만** 했다.

---

## 6. 수정하지 않은 항목과 사유

| 대상 | 사유 |
|---|---|
| `research-production/src/research-ai-review-worker.mjs` | 읽기 전용 감사 라운드 — 수정 금지 |
| `research-production/bin/research-dual-ai-verify.mjs` | 동일 + 모델 기본값·hypothesisId는 정책/계보 결정 |
| `/opt/stock-app/ops/video-research/run-video-research.mjs` | 운영 런타임 스크립트 |
| `/etc/investment-research/*.env` | 자격증명 — 키 회전은 운영자 결정(값 원문 미출력) |
| `auto-dev-loop.js`, `dual-ai-router.js`, `run-research-loop.js` | 보호 매니페스트 등재 |
| crontab(42줄), PM2, 배포, main 병합·push | 절대 보호 조건 |
| `costs.json` 12 vs 13 / 33 vs 37 | 운영자 결정 대기(기존 유지) |

---

## 7. 정직 고지

**확인된 사실**
- 3개 AI 검토 경로가 크론으로 실제 실행 중이며 로그·상태 파일로 확인됨.
- 자동 경로에 유료 모델 전환 코드는 없다(429는 종료/쿨다운).
- DeepSeek 연계, 검토→작업 변환, 체크포인트/재개는 **구현 0건**.
- research/ops Gemini 키가 401로 5일간 실패해 교차검토 92/753만 정상.

**확인하지 못한 영역**
- 실제 잔여 무료 한도(RPM/TPM/RPD) → **UNKNOWN**. 유료 결제·쿼터 대시보드도 확인 불가.
- 429 발생 시 실제 대기 시간 준수 여부 → 런타임 429 사례 미관측(TEST_ONLY).
- AI별 비용(USD) → 원장 없음(null), 추정하지 않음.
- API 키 유효성은 **간접 증거**(동일 키 사용 경로 모두 401, 다른 키 경로 정상)로 판단. 실제 키로 재호출해 확정하지 않았다.
- 검토 품질·판정 정확도, 자동 수정의 실제 개선 효과는 주장하지 않는다. `ledger finalDecision`은 `INSUFFICIENT`이며 채택·승격 근거가 아니다.
- 37개 화면 UI 전수 육안 검증은 이번 라운드 범위가 아니다.

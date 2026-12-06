# ROUND 67 — AI 차트 실시간 스트리밍 재연결·오류 표시 개선

작성 2026-12-05 · 브랜치 `agent/research-ui-markets-20261202` · HEAD `1c9124231`

---

## 0. 보호 상태 대조 (Round 66 기준)

| 항목 | Round 66 기준 | 이번 라운드 종료 | 판정 |
|---|---|---|---|
| branch / HEAD | agent/research-ui-markets-20261202 / 1c9124231 | 동일 | 일치 |
| 보호 매니페스트 | 39/40, diff=`scripts/run-research-loop.js`(선행) | 39/40, diff 동일 | 일치 |
| cron | 42줄 `d4fb7615…` | 42줄 `d4fb7615` | 일치 |
| PM2 | 26/26 online | 26/26 online | 일치 |
| /healthz · /api/health | 200 / 200 | 200 / 200 | 일치 |
| BTC Grid PID | 4022323 | 4022323 | 일치 |
| 작업 큐 | 82/OPEN 11/DONE 63/BLOCKED 8, sha `c1f5efd3a17c…` | 동일 | 일치 |
| run-research-loop.js 미커밋 | 유지 | 유지(미접촉) | 일치 |

### ⚠️ 보호 플래그 불일치 (선행 상태, 미수정)

운영 PM2 프로세스 `stock-app`(`/opt/stock-app/api-server/dist/index.mjs`, 2026-12-01 08:00 기동·restart 60회, 이번 세션 이전)의 **배포 환경값**이 문서 기준과 다르다.

| 플래그 | 기준(문서) | 운영 프로세스 실제 | 비고 |
|---|---|---|---|
| LIVE_TRADING | false | **false** | 일치 |
| AUTO_TRADING | false | **false** | 일치 |
| LIVE_TRADING_ACTIVATION_APPROVED | false | **false** | 일치 |
| REAL_ORDER_ENABLED | false | **true** | **불일치** |
| PRIVATE_TRADING_API_ALLOWED | false | **true** | **불일치** |

- 위치: `/opt/stock-app/api-server/.env`(운영 배포 산출물, git 작업 트리 밖). 이 저장소 `api-server/.env`에는 해당 키가 없다.
- Round 66 보고의 "전부 false"는 **read-only 대시보드 안전 페이로드**(`readOnlyDashboard:true, liveTrading:false, privateApi:false, orderAuthority:false, forbiddenAuthorityObserved:false`)를 근거로 한 값이었고, 운영 배포 `.env`를 직접 대조한 값이 아니었다. → **Round 66 기록의 근거 오류를 정정한다.**
- 실주문 경로는 `LIVE_TRADING=false` + `LIVE_TRADING_ACTIVATION_APPROVED=false` + per-capability 게이트(`spot-live-limited-capability`, `futures-live-limited-capability`)로 여전히 차단되지만, 헌장의 "REAL_ORDER_ENABLED=false / PRIVATE_TRADING_API_ALLOWED=false"와 문자 그대로 불일치한다.
- **지시 §2에 따라 이 영역은 수정하지 않았다.** `.env` 변경·PM2 재시작은 금지 행위다. 운영자 판단이 필요하다(승인 없이는 손대지 않음).

---

## A. 실제 스트리밍 구조와 데이터 공급원

```
/ai-chart (App.tsx, CapabilityGate canAccessAiChart)
  └─ components/unified-analysis-chart.tsx
       ├─ useQuery fetchUnifiedChartData (REST 스냅샷/폴링: UPBIT·BITGET 8s, 1D 30s)
       │    └─ lib/unified-chart-data.ts  (시장별 /api 엔드포인트, 2-엔드포인트 hedge)
       └─ lib/ai-chart-public-stream-client.ts  (실시간)
            ├─ UPBIT  : wss://api.upbit.com/websocket/v1        (공개 trade, 인증 없음)
            ├─ BITGET : wss://ws.bitget.com/v2/ws/public        (공개 trade, 인증 없음)
            └─ 실패 시 FALLBACK_POLLING → 위 REST refetchInterval 로 fail-closed
```

1. **진입점/공급원**: `unified-analysis-chart.tsx` effect → `createAiChartPublicStreamClient`. 공급원은 거래소 **공개** 체결 피드(Upbit/Bitget). KR/US 주식은 공개 WS owner 범위가 아니므로 REST polling만 사용.
2. **전송 방식**: WebSocket 1순위 + REST polling 폴백. SSE 없음. 본 라운드 실측: 실제 Upbit 피드에서 12초간 **80건 실체결** 수신.
3. **이벤트 처리**: `onopen` → subscribe 전송 → `WAITING_FIRST_EVENT`; `onmessage` → 파싱/필터 → rAF 배치 flush; `onerror`는 진단만(`SOCKET_ERROR`); `onclose`가 재연결/폴백 결정.
4. **heartbeat/마지막 수신**: 30s heartbeat(`PING`), watchdog 5s 주기, `lastEventAtMs`(마지막 유효 체결 시각) 유지, `aiChartStreamFreshness`로 FRESH/DELAYED/STALE/UNAVAILABLE 계산.
5. **끊김 감지**: `onclose`, connect timeout(45s), first-event timeout(90s), staleness > 45s(지연)/> 90s(중단→폴백), 버퍼 오버플로.
6. **재연결/중복 방지**: 단일 `reconnectTimer`, close/성공 시 clear, `socket !== nextSocket` 가드, `start()`/`connect()` 상태 가드, `restart()` 1회 연결.
7. **실패 전달**: `onStatus(status, reason)` + `onDiagnostic(snapshot)` → `realtimeHealth`(connectionState/dataStatus/recoveryState/lastValidEventAt/integrityIssues) → 화면 배지·진단 패널.
8. **unmount 정리**: effect cleanup에서 generation 증가 후 `client.stop()` — 소켓 close(1000), 4종 타이머, rAF 프레임, 대기 이벤트 전부 해제.
9. **401/403 vs 5xx/네트워크**: 공개 WS에는 인증이 없다. 인증 구분이 필요한 곳은 REST 스냅샷이며, 이번 라운드에 `unauthorized`/`forbidden` kind를 분리했다.
10. **실시간 갱신 확인 경로**: 체결 수신 → `reconcileAiChartPublicTrades` → `applyRealtimeCandle` → 캔버스 갱신 + `PUBLIC_TRADE_BATCH` 진단 → `lastEventAtMs`/DATA AGE.

---

## B. 발견한 결함과 재현 방법

| # | 결함 | 영향 | 재현 |
|---|---|---|---|
| D1 | `RECOVERING` 상태에서 소비자가 `chartQuery.refetch()`를 호출 → effect 재실행 → 클라이언트 **재생성** → `reconnectAttempts` 0으로 리셋 | 재시도 상한(5)에 도달하지 못하고 **무한 재연결 + 주기적 REST 중복 요청** | 하네스에서 close 후 상태 전이를 관찰하면 attempts가 1에서 다시 0으로 돌아감. 실서비스에서는 매 재시도마다 REST GET 1건 추가 |
| D2 | 폴백/쿨다운 후 **수동 재시도 경로 없음**. `restart()`를 추가해도 `connect()`가 `status === 'FALLBACK_POLLING'`에서 early-return | 사용자가 복구를 강제할 수 없고 최대 90초 쿨다운을 기다려야 함 | 시나리오10b 테스트에서 `restart()` 후 소켓 수 미증가(5→5)로 검출 |
| D3 | 핸드셰이크 실패(onopen 이전 close)가 **0회 재시도**로 즉시 장기 폴백 | 일시적 네트워크 실패가 90초 폴링 저하로 고정 | 시나리오2: 첫 close → 바로 FALLBACK |
| D4 | 수신 중단(STALE) 시 `STREAM_DELAYED`만 발행, STALE 상태 미전달 | "데이터 지연"과 "수신 중단"을 화면에서 구분 불가 | 시나리오9: 95초 경과 시 진단에 DELAYED만 존재 |
| D5 | 마지막 정상 수신 **시각** 미표시(DATA AGE ms만) | 사용자가 "언제 마지막으로 실제 데이터가 왔는지" 알 수 없음 | `/ai-chart` 진단 패널 |
| D6 | REST 401/403이 `client` 일반 오류로 뭉개지고, 5xx의 **비-JSON 본문**(게이트웨이 HTML)이 `malformed-response`(재시도 불가)로 오분류 | 로그인 만료 안내 불가, 일시적 5xx를 재시도하지 않음 | 시나리오8에서 503+text → `malformed-response` 확인 |

---

## C. 수정한 제품 코드

| 파일 | 변경 |
|---|---|
| `src/lib/ai-chart-public-stream-client.ts` | `restart()` API 추가(쿨다운 삭제·기존 소켓/타이머 정리·상태 초기화 후 1회 연결, FALLBACK 가드 통과). 핸드셰이크 실패 1회 백오프 재시도(`MAX_PREOPEN_RETRIES=1`). watchdog에서 `STREAM_DATA_STALE` 진단을 폴백 전에 발행 |
| `src/components/unified-analysis-chart.tsx` | RECOVERING에서 REST refetch 제거(무한 루프 차단). FALLBACK 사유 `STREAM_STALE` → `dataStatus='STALE'`. `STREAM_DATA_STALE` → STALE/DATA_STALE 표시. **재연결 버튼**(`chart-stream-retry`) + `streamClientRef` 연결. **마지막 정상 수신 시각**(`chart-stream-last-event`, 시각+경과). 401/403은 `chart-auth-required`(계정·로그인 이동), 그 외는 `chart-error-state`(다시 시도) |
| `src/lib/unified-chart-data.ts` | `UnifiedChartErrorKind`에 `unauthorized`/`forbidden` 추가 + 401/403 매핑. 실패 응답의 비-JSON 본문이 HTTP 상태 분류를 덮어쓰지 않도록 파싱 실패를 흡수(성공 응답의 malformed는 그대로 유지) |

기존 파일 재사용, 신규 제품 모듈 0개. API 계약·안전 잠금 변경 없음.

---

## D. 재연결·백오프 동작 결과 (실측)

- 지수 백오프: 1s → 2s → 4s → 8s (상한 30s, `nextAiChartReconnectDelayMs`), 최대 5회 도달 시 `RECONNECT_LIMIT_REACHED` → 폴백.
- 실제 TCP 단절(undici 소켓 destroy → close code 1006) 실험:
  ```
  1.2s LIVE_STREAM:FIRST_VALID_EVENT_ACCEPTED
  1.3s RECOVERING:SOCKET_CLOSED
  2.3s RECOVERING:RECONNECTING
  2.3s WAITING_FIRST_EVENT:PUBLIC_STREAM_CONNECTED_WAITING_FOR_DATA
  2.4s LIVE_STREAM:FIRST_VALID_EVENT_ACCEPTED
  ```
  복구 후 25초간 **실체결 231건** 추가 수신, 소켓 총 2개(중복 없음), `reconnectAttempts=0` 초기화.
- 정상 종료: `stop()` → `DISCONNECTED`, 이후 80건 수신이 즉시 멈춤(누수 없음).

---

## E. 12개 시나리오 결과

| # | 시나리오 | 검증 방식 | 결과 |
|---|---|---|---|
| 1 | 최초 연결 성공 | **실제 공급원**(Upbit) + 단위 | PASS |
| 2 | 최초 연결 실패 | 단위(가짜 소켓) | PASS (Node undici는 connect 거부 시 onclose를 발행하지 않아 실제망 재현 불가 — 브라우저 의존) |
| 3 | 도중 네트워크 단절 | **실제 공급원** TCP destroy(1006) | PASS |
| 4 | 서버 연결 종료 | 실제(1006) + 단위(1000) | PASS |
| 5 | 1차 재연결 실패 후 성공 | 단위 | PASS |
| 6 | 연속 실패 → 최대 도달 | 단위 | PASS (실제 공급원 반복 5회는 스로틀 유발 우려로 미실시) |
| 7 | 인증 만료 401/403 | 단위(REST 매핑) | PASS(단위) / 실제 화면 BLOCKED |
| 8 | 서버 5xx | 단위(503 JSON·비-JSON) | PASS(단위) |
| 9 | 수신 중단·지연 DATA_STALE | 단위(가짜 시계 95s) | PASS(단위; 실계측은 90초 무거래 구간 필요) |
| 10 | 재연결 중 중복 요청 방지 | 단위 + **실측 소켓 2개** | PASS |
| 11 | unmount 정리 | **실제**: stop 후 수신 중단·소켓 close | PASS |
| 12 | 복구 후 갱신 재개 | **실제**: 231건 추가 체결 | PASS |

신규 테스트: `src/lib/ai-chart-public-stream-reconnect.test.ts` 14/14 통과.

---

## F. 실제 화면 검증 결과

- `/ai-chart` 무인증(프로덕션 유사, Vite 4180, 390×844): **계정 화면으로 폴백** — `STORAGE_NOT_CONFIGURED`, `/api` 호출 0, 쓰기 0, pageerror 0, 소켓은 Vite HMR 1개뿐. → **실시간 스트리밍 화면은 인증/설정 없이 도달 불가(BLOCKED)**, mock으로 PASS 처리하지 않음.
- 공개 게이트 회귀(`playwright.gate-plain.config.ts`): **47 passed / 1 skipped**(로그인 폼은 실제 Supabase 미설정으로 skip). 11개 기능 라우트 게이트·4개 시장 진입점·공개 7개 페이지·설치 페이지 상호작용 전부 오류 0/쓰기 0.

## G. 인증 때문에 BLOCKED

- AI 차트 실시간 **실화면** 상태 배지(재연결/STALE/인증 만료) 확인 — 계정·세션 필요.
- 실제 401/403 응답이 화면에서 `chart-auth-required`로 표시되는지 — 보호 API 호출 필요.
- 등급별 CapabilityGate 실행 검증.

## H. 전체 FE·TypeScript

| 항목 | 결과 |
|---|---|
| FE `node --test src/lib/*.test.ts` | **458 tests / 456 pass / 2 fail** |
| 기존 BLOCKED_TEST_INFRA | `paper-flat-recovery-backend.test.ts`, `paper-trading-storage.test.ts` (api-server 교차 import, 러너 부재) — **동일 2건** |
| 신규 실패 | **0건** |
| FE tsc --noEmit | 0 errors |
| api-server tsc --noEmit | 0 errors |

## I. 신규 파일

- `src/lib/ai-chart-public-stream-reconnect.test.ts` (테스트, 14케이스)
- `docs/app-audit-round67-report.md` (본 문서)
- `tools/app-audit/out/ai-dev-loop-round67.json` (산출물)
- 제품 모듈 신규 0개. 삭제 0개.

## J. 보호 상태·안전 잠금 전후

위 §0 표와 동일(전 항목 일치). **단, 운영 배포 `.env`의 REAL_ORDER_ENABLED/PRIVATE_TRADING_API_ALLOWED=true 불일치는 선행 상태로 발견·보고만 하고 미수정.** 이번 라운드 변경 파일은 `stock-analyzer` 3개 + 테스트/문서뿐이며 보호 경로·프로세스·cron·큐·검색기·BTC Grid 무접촉.

## K. 다음 미완성 제품 기능 1순위

1. **4개 시장 캔들 REST 실측(공개 GET)** — `fetchUnifiedChartData`를 KR/US/UPBIT/BITGET에 대해 실제 호출해 `데이터출처`·`FE→BE` 항목의 실행 증거를 4시장 단위로 확보(인증 불필요, 쓰기 0). AI 차트의 남은 `S`를 `P`로 승격하는 가장 안전한 경로.
2. 인증 승인 시: AI 차트 실시간 실화면 상태 표시(재연결/STALE/AUTH_REQUIRED) E2E 1건.
3. 인프라: api-server 테스트 러너 도입은 대량 변경이므로 승인 문서만 유지.

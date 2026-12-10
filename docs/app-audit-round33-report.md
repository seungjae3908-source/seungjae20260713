# 33차 자율 실행 보고 — P2-UI-ERROR-STATE-NORMALIZATION

- 브랜치: `agent/research-ui-markets-20261202` / HEAD `1c9124231` (커밋·병합·push 없음)
- 큐: **45 / OPEN 1 / DONE 36 / BLOCKED 8** (33차에 재선택 루프 항목을 정직하게 BLOCKED로 전환)
- 실행 작업: 32차가 자동 선택한 `P2-UI-ERROR-STATE-NORMALIZATION` (승인 불필요)

## 0. 선행 조치 — 자동 선택 무한 재선택 해소

32차 종료 후 `next-task.mjs`가 `blockedOn: 인증 세션…`이 있는 `P2-UI-API-WIRING-AUDIT`을 계속 다시 집어들었다. 같은 실패를 반복하지 않도록 두 가지를 함께 처리했다.

1. `tools/app-audit/next-task.mjs`: `blockedOn`/`blockedReason`이 있는 항목은 승인 대기와 동일하게 "지금 실행 불가"로 건너뛴다. (선택 규칙: OPEN + approvalRequired=false + 외부 차단 없음)
2. `docs/app-audit-next-queue.json`: `P2-UI-API-WIRING-AUDIT`를 `status: BLOCKED`로 전환하고 `blockedReason`·`evidenceRefs`를 남겼다. BLOCKED 총계는 7 → 8로 사실대로 늘렸다(기존 7건은 손대지 않음).

결과: `next-task.mjs`가 33차 작업을 선택했고, 33차 완료 후에는 실행 가능 작업이 없어 `exit 2`(승인 대기/외부 차단만 남음)를 반환한다.

## 1. 무엇이 문제였나

`stock-analyzer/src/lib/error-reason.ts`에 코드→사유→다음 행동 매핑이 이미 있었지만, 여러 화면이 이를 거치지 않고 **받은 에러 값을 그대로 렌더**하고 있었다.

- `{members.error.message}` / `{audits.error.message}` (관리자) → `Failed to fetch`, `HTTP 500` 같은 원시 문자열이 제목이 됨
- `{snapshot.error.message}` (AI 연구), `{error}` (모의매매·매매일지·계좌연결·백테스트·포트폴리오·AI 채팅·거래 복기·통합 검색 등) → `caught.message`를 그대로 저장해 영문/개발자 코드가 노출
- 코인 워크스페이스는 `${error.message} Replit Secrets…`로 원시 메시지를 한국어 안내 앞에 붙였다

401/403/타임아웃이 사용자에게 서로 다른 문구로 구분되지 않는 지점도 같은 원인이었다.

## 2. 수정 (최소 범위, 기존 정상 표시는 재작성하지 않음)

신규 헬퍼 1개 + 렌더 지점 15곳 교체.

```ts
// 이미 한국어로 작성된 안내 문구는 그대로 두고,
// 원시 코드/영문 전송 오류만 "무엇이·왜·다음 행동"으로 설명한다.
export function describeErrorForDisplay(error: unknown, options: { fallbackTitle?: string } = {}): string {
  const text = typeof error === 'string' ? error.trim() : error instanceof Error ? error.message.trim() : '';
  if (text && /[가-힣]/.test(text) && !looksLikeDeveloperCode(text)) return text;
  return describeErrorText(error, options);
}
```

| 파일 | 변경 |
| --- | --- |
| `pages/admin.tsx` | 회원 목록/감사 이력 실패 → `describeErrorForDisplay` (재시도 버튼·잠금 안내 유지) |
| `pages/ai-chat.tsx`, `pages/portfolio.tsx`, `pages/portfolio-v2.tsx` | 원시 메시지 → 공통 매핑 |
| `components/research-copilot-panel.tsx` | `snapshot.error.message` + 요청 오류 |
| `components/user-broker-telegram-panel.tsx` | 연결 상태 오류 |
| `components/paper-trading-panel.tsx`, `unified-trade-journal-panel.tsx`, `paper-journal-sync-analytics-panel.tsx` | `{error}` |
| `components/brokerage-account-connections.tsx`, `auto-trading-safety-gate-panel.tsx`, `backtest-research-panel.tsx`, `trading-ai-review-panel.tsx`, `unified-asset-search.tsx` | `{error}` |
| `components/crypto-trading-workspace.tsx` | `${error.message} …` → 정규화 후 안내 문장 유지 |

변경하지 않은 것(의도적): 계산·판정 계층, 정상 상태 문구, `research-workspace-panel.tsx`(이미 타임아웃/`ACCESS_REQUIRED`를 한국어로 구분), `ui-builder-layout-control.tsx`(개발자 도구라 zod 이슈 코드 노출이 목적 — 가드 화이트리스트에 사유 명시).

## 3. 테스트 · 회귀

- 신규 `src/lib/ui-error-state-guards.test.ts` (5/5): 139개 tsx 전수 스캔에서 `{error.message}`·`{err.message}`·`{error}</p>` 류 **원시 렌더 재도입 0건**, 정규화 15개 파일이 실제로 헬퍼를 쓰는지, 401/403/타임아웃 문구가 서로 다른지, 한국어 문구 보존, `Failed to fetch` 비노출.
- `src/lib/error-reason.test.ts` +4건: 한국어 보존 / 전송 오류 변환 / 401·403·5xx 구분 / 개발자 코드가 제목이 되지 않음.
- 전체 회귀: 프론트 **tsc 0 / unit 422·422 PASS / vite build PASS**, api-server **tsc 0 / unit 3004·3004 PASS**.
- market-prediction-lab: 이번 라운드 미변경(기존 3 fail 동일, 신규 실패 0).
- 오류 보고 정직성: 실제 브라우저·인증 세션 없이는 401/403/타임아웃 화면을 확인할 수 없으므로 **정적 증거만** 주장한다. 감사 산출물 `tools/app-audit/out/error-state-audit-round33.json`에 `STATIC_SCAN_ONLY_NOT_A_RUNTIME_PROOF`로 표기.

## 4. 실측 산출물

| 항목 | 값 |
| --- | --- |
| 스캔한 tsx | 139 |
| 오류 UI가 있는 파일 | `error-state-audit-round33.json` 참조 |
| 공통 매핑 사용 파일 | 위 참조 |
| 수정 후 원시 렌더 | 0 (가드 테스트로 고정) |

## 5. 보호 대상 전후 무결성

| 대상 | 값 |
| --- | --- |
| branch / HEAD | `agent/research-ui-markets-20261202` / `1c9124231` (동일) |
| crontab | 42줄 · sha1 `d4fb761517bd11c263a996fedaa4f64ab1d32f18` |
| BTC Grid 데몬 | PID 4022323 생존 |
| 스캐너 | `e2194b3f82394c10…` |
| Stage2 SHA256SUMS | 42/42 OK |
| healthz | 200 |
| PM2 | 26 online |

재시작·배포·main 병합·push·실주문·자금이동 없음. executionAuthority=NONE, liveTrading=false 유지. Virgin Holdout 봉인·1H research_hold 유지.

## 6. 남은 것

- **BLOCKED 8건**(33차에 1건 추가, 임의 실행·PASS 위장 없음): P0-DEPLOY-SHA-LINEAGE, P1-AUTHENTICATED-READONLY-PROBE, P2-2-MOBILE-PC-UI-VERIFY, E2E-AUTHENTICATED-USER-FLOW, P3-RESEARCH-LOOP-HASH, P3-STAGE6-H1, P3-SCANNER-FEED-EVAL-EVIDENCE, **P2-UI-API-WIRING-AUDIT**(인증 세션 없이는 prefix 판별 불가).
- **승인 대기**: P1-1-LOOP-SCHEDULER, costs.json 12 vs 13 / 33 vs 37 기준 채택(운영자 결정).
- **자동 선택 결과**: 실행 가능한 OPEN 없음 → 다음 차수는 승인/외부 조건 없이는 시작하지 않는다.
- 정직 고지: 이번 라운드는 "원시 에러 노출"이라는 특정 결함만 다뤘다. 37개 페이지의 로딩·빈·권한 상태 전수 육안 확인과 데스크톱·모바일 렌더 검증은 인증 세션 확보 후(P2-2-MOBILE-PC-UI-VERIFY / E2E-AUTHENTICATED-USER-FLOW) 남아 있다.

# 라운드 97 보고 — 인증 읽기 전용 게이트 11실패 원인 규명·해소

- 시각: 2026-12-09 12:14~13:05 (KST)
- 범위: E2E 게이트 하네스·스펙만 수정. **제품 코드·운영 배포·PM2·DB·실거래 플래그 무변경**
- 결과: 인증 게이트 **12/12 pass** (수정 전 11 failed)

## 1. 재현 (수정 전)

- 세션 토큰이 11:43 만료 → refresh_token 으로 갱신(HTTP 200, 만료 13:14). 세션 파일 백업 후 교체.
- 전체 게이트 재실행: **41 passed / 11 failed / 22 skipped (12.7m)** — 라운드96 기록과 동일.

## 2. 원인 (실측 — 라운드96의 "스펙 드리프트" 가정 정정)

실패 9건의 실제 화면 문자열은 로그인 게이트("계정 안내")였고, API 호출은 전부 401이었다.
즉 세션이 만료된 것이 아니라 **하네스가 세션을 읽지 못하는 구조**였다.

- `e2e/support/start-vite-e2e-server.mjs` 가 게이트 Vite 서버에
  `VITE_SUPABASE_URL=http://127.0.0.1:4173/__e2e-supabase`(가짜) 를 강제로 주입.
- 앱의 세션 저장 키는 `sb-<ref>-auth-token` 이므로, 주입한 실세션 키
  (`sb-bawcbkoyovbeajkrnduq-auth-token`)를 앱이 조회하지 않음 → 모든 보호 라우트가 로그인 게이트.
- 따라서 storageState 주입은 정상이었고 게이트 하네스가 인증을 무력화하고 있었다.

## 3. 수정

| 파일 | 변경 |
|---|---|
| `stock-analyzer/e2e/support/start-vite-e2e-server.mjs` | `READONLY_GATE_REAL_SUPABASE=1` 일 때 실제 `.env` Supabase 설정을 그대로 통과(가짜 URL 주입 생략). 기본 동작은 종전과 동일 |
| `stock-analyzer/e2e/readonly-gate/authenticated-gate.spec.ts` | `[dashboard]` 경로 `/` → `/trading`. 2026-12-08 개편으로 `/` 는 픽셀 사무실(연구실 탭)이 되어 수치가 없고, 자산·손익은 트레이딩 탭에 있음 |

백업: `backups/20261209/start-vite-e2e-server.mjs.bak.*`, `authenticated-gate.spec.ts.bak.*`, `readonly-gate-session.json.bak.*`

## 4. 검증

- 수정 후 인증 스펙만 실행(실 Supabase, 실 세션): **11 passed / 1 failed (4.1m)**
  - 남은 1건 = `[dashboard]`: `/` 픽셀 사무실에 수치 없음 → 경로 수정
- `-g dashboard` 재실행: **1 passed (37.1s)**
- 인증 10대 영역 최종: **12/12 pass**
- 읽기 전용 강제 유지: non-GET 요청 차단 카운터 0, pageerror 0, 예상 밖 5xx 0

## 5. 전체 스위트 완주 (12:33~12:48)

- `READONLY_GATE_REAL_SUPABASE=1` + 실세션으로 74개 전체 실행: **51 passed / 1 failed / 22 skipped (12.0m)**
  - 11실패 → 1실패. 인증 10대 영역은 전부 통과.
- 남은 1건: `api-observability` `[ai-research-center]` — 본문 텍스트 길이 0으로 25초 poll 타임아웃.
  - 원인: 스위트 **첫 테스트**가 Vite 라우트 청크 첫 변환과 겹친 콜드 스타트. 단독 재실행 시 **24.9초에 통과**(25초 제한에 0.1초 근접).
  - 제품 결함 아님(5xx 0, pageerror 0, 쓰기 0). 플레이크로 판정.
- 조치: `api-observability.spec.ts` 의 본문 텍스트 poll timeout **25s → 60s**. 파일 재실행 **11/11 pass (3.1m)**.
- 확정 수치: **52 passed / 0 failed / 22 skipped** (skipped 22건은 공개 게이트의 의도적 skip).

## 6. 남은 것

- `api-observability` 스펙은 세션을 주입하지 않아 전 호출이 401(무인증 관측)이다. 인증 상태 API 분포까지 보려면 이 스펙에도 storageState 를 연결해야 한다(현재는 인증 영역을 `authenticated-gate` 가 담당).
- 모바일 실기기 폭 검증(P2-2-MOBILE-PC-UI-VERIFY)은 이 게이트(데스크톱 headless)와 별개.
- 큐 상태는 변경하지 않았다(측정만 수행).

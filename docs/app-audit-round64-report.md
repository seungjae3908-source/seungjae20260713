# 라운드 64 보고 — 권한 판정 정정(18 → 6)과 공개 라우트 정직성 검증

## 1. 왜 정정했나 (자기 검증)
라운드 62 에서 "권한 검증(6번) 12건 PASS" 로 계산했으나, 게이트 **종류를 DOM 마커로 식별**하도록 E2E 를 고도화하자 두 가지 오판이 드러났다.

| 오판 | 원인 | 정정 |
|---|---|---|
| 로딩 스켈레톤을 게이트로 계산 | 판정 정규식에 `화면을 불러오는 중` 포함 | 게이트 문자열에서 제거, DOM 마커(`capability-denied` / `capability-bootstrap-error` / `account-storage-not-configured` / 로그인 폼)로 판정 |
| 설정 부재를 권한 거부로 계산 | 프로덕션 유사 모드에서 11개 라우트 전부 `STORAGE_NOT_CONFIGURED` 폴백 | 이는 권한 거부가 아니라 **설정 누락** → 6번을 `P` 에서 `S` 로 하향 |

→ **필수 항목 통과: 18/130 → 6/130 (4.6%)**. 완성도 수치는 이 낮은 값이 실제 상태다.

## 2. 라우트별 차단 사유 실측 (GATE_KIND)
| 모드 | 결과 |
|---|---|
| 프로덕션 유사(`gate-plain`) | 11개 라우트 전부 `STORAGE_NOT_CONFIGURED` — 계정 저장소 설정 누락 안내. **24 통과 / 1 skip** |
| mock 인증(`readonly-gate`) | 9개 라우트 `LOGIN_REQUIRED`(로그인 폼), 2개(`/auto-trading`, `/ai-chart`)는 `VITE_PHASE*_E2E` 공개 테스트 변형이라 **권한 증거로 불가** → 11건 skip, **13 통과 / 12 skip** |

→ mock 모드 11건은 이제 **skip(BLOCKED)** 처리해 "mock 으로 권한 PASS" 주장 경로를 코드 차원에서 차단했다.

## 3. 공개 라우트 정직성 점검 (신규 E2E 2종)
| 스펙 | 대상 | 결과 |
|---|---|---|
| `public-pages-observability.spec.ts` | /alerts, /settings, /more, /install | **4/4 통과** — pageerror 0, 5xx 0, 쓰기 0, 무한 로딩 0, 의미 있는 상태 표시 |
| `install-page-interaction.spec.ts` | /install "링크 복사" 버튼 | **통과** — 클릭 후 복사 결과 피드백 표시, 쓰기 0 |

관찰: `/alerts`·`/settings`·`/more` 는 무인증에서 계정 화면으로 폴백(설정 누락 안내), `/install` 만 실제 콘텐츠를 렌더링한다. 모두 **가짜 데이터 없이** 상태를 표시한다.

## 4. 이번 라운드 코드 변경
| 파일 | 내용 |
|---|---|
| `stock-analyzer/e2e/readonly-gate/feature-route-gate.spec.ts` | 로딩 오판 제거, 게이트 종류 DOM 판정·기록, mock 모드 11건 skip |
| `stock-analyzer/e2e/readonly-gate/public-pages-observability.spec.ts` (신규) | 공개 4개 라우트 정직성·무한로딩·5xx 점검 |
| `stock-analyzer/e2e/readonly-gate/install-page-interaction.spec.ts` (신규) | 공개 화면 실제 버튼 동작 검증 |
| `stock-analyzer/playwright.gate-plain.config.ts` | testMatch 확장(신규 스펙 포함) |

앱 제품 코드 변경 없음(테스트/검증 코드만). 라운드 63 의 `account.tsx` 설정 안내 개선은 유지.

## 5. 보호 무결성 / 큐
- 브랜치 `agent/research-ui-markets-20261202`, HEAD `1c9124231` — 유지
- 보호 매니페스트 39/40(차이 1 = `run-research-loop.js`, 선행) — 유지
- cron 42줄 `d4fb7615…`, PM2 26/26, health 200/200, BTC Grid 4022323, 안전 플래그 비활성 — 유지
- 큐 `82 / OPEN 11 / DONE 63 / BLOCKED 8`, sha `c1f5efd3a17c…` — 미변경

## 6. 정직한 현재 상태
- 실행 검증 통과 6/130 (4.6%), 정적 근거만 74, BLOCKED 49
- 인증 세션 없이는 6번(등급별 권한)과 7·8·10번을 올릴 수 없다.
- 다음 작업도 "인증 없이 검증 가능한 것"의 정직성 강화에 집중한다(허위 PASS 를 늘리지 않는다).

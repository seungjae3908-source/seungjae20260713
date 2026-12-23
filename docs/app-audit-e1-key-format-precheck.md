# E1 사전 점검 — QA 키 형식(`sb_publishable_` / `sb_secret_`) 호환성

- 시각: 2026-12-05 15:2x KST
- 범위: **사전 점검만**. 키 입력 0, QA 기동 0, DB 쓰기 0, 마이그레이션 0, 코드/스크립트 수정 0
- 비밀값: 실제 키 사용 0건. 로컬 검증은 **가짜 문자열**과 localhost 캡처 서버로만 수행

---

## 1. `store-qa-secret.sh` 형식 지원 여부

| 질문 | 결과 |
|---|---|
| `sb_publishable_` 값 저장 가능? | **가능** (exit 0, mode 600) |
| `sb_secret_` 값 저장 가능? | **가능** (exit 0, mode 600) |
| 형식/길이 검증 로직 존재? | **없음** — 비어 있지 않은 임의 문자열을 그대로 저장 |
| 셸 메타문자(`$HOME`, backtick, `\n`, `"`) 안전? | **안전** — `printf '%s\n' "$value"`로 확장 없이 원문 저장 확인 |
| 빈 입력 | 거부(exit 3), 파일 미생성 |
| 운영 키와 SHA-256 동일 | 거부(exit 2), 파일 미기록 |

검증 방법: 동일 스크립트를 `/tmp` 샌드박스로 복제(`secrets_dir`만 변경)해 더미 값으로 실행 후 삭제. **실제 `/root/qa-staging/secrets`에는 파일 추가 0건**(여전히 `qa-supabase-url` 1건뿐).

### 개선 후보 (수정하지 않음 — 승인 필요)

| # | 공백 | 위험 | 해결안 |
|---|---|---|---|
| S1 | 형식·길이 검증 없음 | 잘린 붙여넣기/오타가 조용히 저장되고 preflight는 "운영과 다름"만 확인하므로 통과 | anon 슬롯: `sb_publishable_` 또는 `eyJ` 접두 허용, secret 슬롯: `sb_secret_` 또는 `eyJ` 허용, 그 외 거부 |
| S2 | anon/secret 역할 구분 없음 | **secret 키를 anon 슬롯에 붙여넣으면 권한 누출** 위험 | 슬롯별 접두 교차 거부(`sb_secret_`를 qa-anon-key에 저장 거부) |
| S3 | `bytes=` 표기가 개행 포함(len+1) | 길이 오해 소지 | 표기 수정 또는 개행 제외 계산 |

---

## 2. Supabase SDK의 두 키 형식 사용 가능 여부

설치 버전: **`@supabase/supabase-js 2.110.2`** (api-server, stock-analyzer 동일)

### 2-1. 정적 근거

- 패키지 자체 문서(README/주석) 예제가 `createClient(url, 'your-publishable-key')` 형태 → 신형 키가 공식 사용 대상.
- 번들(`dist/index.mjs`)에 `eyJ` / `jwtDecode` / 키 디코딩 로직 **0건** → 키를 JWT로 파싱하지 않고 불투명 문자열로 취급.
- 헤더 구성(`src/SupabaseClient.ts:598-602`): `Authorization: Bearer <key>` + `apikey: <key>` 를 형식 분기 없이 설정.
- `_getAccessToken()`(`:571-579`): 세션 없으면 access token 대신 **키 자체**를 반환 → 신형 키도 기존 anon과 동일 경로로 동작.

### 2-2. 로컬 캡처 실증 (localhost:8099, 가짜 publishable 키)

| 시나리오 | 전송 헤더 | 판정 |
|---|---|---|
| PostgREST, 세션 없음 (`from().select()`) | `apikey=KEY`, `Authorization: Bearer KEY` | 기존 anon과 동일 동작. 게이트웨이가 신형 키를 수용하면 그대로 성립 |
| `auth.getUser(userJwt)` | `apikey=KEY`, `Authorization: Bearer <userJwt>` | **정상 조합** — GoTrue는 user JWT로 인증, `apikey`로 프로젝트/role 판별 |
| 커스텀 Authorization (`getUserSupabase`) | `apikey=KEY`, `Authorization: Bearer <userJwt>` | 커스텀 헤더가 키-Bearer를 덮어씀(우리 코드 의도대로) |

### 2-3. 우리 코드 측 점검

| 항목 | 결과 |
|---|---|
| 키를 JWT로 디코딩/형식 검증하는 코드 | **0건** (`SUPABASE_*KEY` 참조 29곳 전수 확인) |
| 서버 secret 키 경로 | `serverKey() = SUPABASE_SECRET_KEY ?? SUPABASE_SERVICE_ROLE_KEY` → `sb_secret_` 값 수용 **가능** |
| 서버 anon 키 경로 | `process.env.SUPABASE_ANON_KEY` **만** 읽음 → `sb_publishable_` 값을 이 변수명에 넣어야 함(변수명 불일치, 기능 문제 아님) |
| FE 키 경로 | `VITE_SUPABASE_ANON_KEY` 만 사용 → publishable 값 사용 가능 |
| RLS 영향 | publishable = 기존 anon과 동일 role. service/secret = service_role. 변경 없음 |

### 2-4. 남는 미확인 1건

호스팅 게이트웨이/GoTrue가 `sb_secret_` 키를 **서버측 `/auth/v1/user` 호출의 `apikey`로 수용**하는지는 로컬에서 입증 불가(네트워크·실키 필요) → **UNVERIFIED**. SDK·문서·설계상 수용이 기대되며, E단계에서 비파괴 1회 호출로 확정 가능:
`GET https://<qa-ref>.supabase.co/auth/v1/settings` (apikey 헤더만, DB 쓰기 0) → 200이면 키 형식 수용 확인.

---

## 3. 결론

- 스크립트: **두 형식 모두 지원**(형식 제한 없음). 단 **검증 부재**(S1~S3)는 승인 후 보완 권장.
- SDK 2.110.2: **두 형식 지원**(키를 불투명 문자열로 취급, `apikey` + `Bearer` 병행 전송).
- 우리 코드: **호환**. 유일한 주의점은 변수명(`SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_ROLE_KEY` 또는 `SUPABASE_SECRET_KEY`).
- 호환성 차단 요인: **없음**. 플랫폼 수용만 라이브 1회 확인 항목으로 남김(UNVERIFIED).
- 변경 0: 실제 스크립트·코드·운영 .env·PM2·크론·BTC Grid·연구 루프 무변경(HEAD 1c9124231, test.mjs 41502071bb5a34d5, PM2 26/26, cron 42/d4fb761517bd, PID 4022323, /opt 번들 11-30, health 200).

---

## 4. S1~S3 실제 적용 및 검증 (2026-12-05 15:3x KST)

### 4-1. 변경 파일 (QA 영역만, 저장소 코드 0)

| 파일 | mode | 변경 |
|---|---|---|
| `/root/qa-staging/bin/lib/validate-qa-key.py` | 600 | **신규** 검증기 — 접두/길이/문자셋/슬롯 역할/운영키 해시 비교 |
| `/root/qa-staging/bin/store-qa-secret.sh` | 700 | 검증기 호출로 교체, 종료코드 0/2/3/4 정리, `bytes` 개행 제외 |
| `/root/qa-staging/bin/qa-preflight.sh` | 700 | `[2b]` 키 형식·슬롯 역할 단계 추가(라이브 검증 전 fail-closed) |
| `/root/qa-staging/bin/qa-key-live-check.sh` | 700 | **신규** GET 전용 검증 스크립트(`--confirm-live` 없으면 네트워크 0) |
| `/root/qa-staging/bin/tests/store-qa-secret.test.sh` | 700 | **신규** 18케이스 회귀 하네스(샌드박스 전용) |

### 4-2. 적용된 규칙

| 슬롯 | 허용 | 최소~최대 | 금지 |
|---|---|---|---|
| `qa-anon-key` | `sb_publishable_…`, legacy JWT(role=`anon`) | 32~200 / JWT 100~4000 | `sb_secret_…`, role≠anon |
| `qa-service-role-key` | `sb_secret_…`, legacy JWT(role=`service_role`) | 30~200 / JWT 100~4000 | `sb_publishable_…`, role≠service_role |

추가: 공백 포함 거부, `[A-Za-z0-9._-]` 외 문자 거부, JWT 3분절·payload 디코딩 검사, 운영키와 SHA-256 동일 시 거부(해시 미출력), `bytes`는 개행 제외한 실제 키 길이.

### 4-3. 테스트 결과 — 18/18 PASS (샌드박스, 실제 secrets 무변경)

정상 4(publishable/secret/anon-JWT/service_role-JWT) · S1 잘림/오염 6(20자 publishable, 16자 secret, garbage, 내부 공백, `$` 문자, 2분절 JWT) · S2 역할 교차 4(secret→anon, publishable→service, service-JWT→anon, anon-JWT→service) · 빈 입력 2 · 운영키 동일 1 · bytes/권한 1(reported 44 / on_disk 45 / mode 600).

- 최초 1건 FAIL은 **테스트 기대값 오류**(픽스처 44자인데 46으로 하드코딩)였고, 스크립트 결함이 아니었음. 기대값을 입력 길이에서 계산하도록 하네스 수정 후 18/18 PASS.
- preflight 샌드박스 종단 검증: 유효 더미 → `PREFLIGHT_PASS`(exit 0, digest DIFFERENT 2건), 잘린 키 → `LENGTH_OUT_OF_RANGE`(exit 2), 역할 교차 → `ROLE_CROSS`(exit 2).
- 실제 `/root/qa-staging/secrets`는 여전히 `qa-supabase-url` 1건뿐 — **QA 비밀 파일 변경 0**.

### 4-4. 라이브 검증 스크립트 (준비만, 실행 안 함)

`/root/qa-staging/bin/qa-key-live-check.sh` — `GET <qa-url>/auth/v1/settings`, `apikey` 헤더만. DB 쓰기·테이블 조회·서비스키 요청 0. `--confirm-live` 없이 실행하면 계획만 출력하고 종료(네트워크 0). 현재 실행하지 않음.

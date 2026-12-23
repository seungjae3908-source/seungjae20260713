# 거래소 자격증명 관리 경계 (P2-EXCHANGE-CREDENTIAL-MANAGEMENT-BOUNDARY)

- 상태: 설계 확정 / 구현 범위 = 순수 검증·마스킹·계획 모듈 (`api-server/src/services/trade-credential-redaction.ts`)
- 불변식: **이 문서와 모듈은 실거래 실행 플래그를 바꾸지 않는다.**
  `LIVE_TRADING=false`, `REAL_ORDER_ENABLED=false`, `PRIVATE_TRADING_API_ALLOWED=false`, `FUTURES_LIVE_EXECUTION_AUTHORITY=NONE` 유지.

## 1. 현재 상태(사실)
- `api-server/src/routes/account-connections.ts` 는 **GET 3개만** 노출: `/contract`, `/status`, `/snapshot`.
  모든 응답이 `credentialsReturned:false`, `mutationsAllowed:false`, `privateProviderRequests:0`.
- 저장 형식은 `trade-credential-vault.service.ts` 의 AES-256-GCM 봉투(base64) — 평문 저장 없음, 마스터 키는 `TRADING_CREDENTIAL_MASTER_KEY`(base64 32바이트).
- 키 **등록/회전/삭제 경로는 없음**(의도적 미구현). 이 항목은 그 경계를 설계로 고정한다.

## 2. 설계: 쓰기 경로 (구현 시)

| 동작 | 엔드포인트(제안) | 요구사항 |
|---|---|---|
| 등록 | `POST /api/account-connections/credentials` | 재인증(비밀번호+2FA) → `validateCredentialRegistrationV1` → `encryptTradingCredentials` → 응답은 마스킹만 |
| 회전 | `PUT /api/account-connections/credentials/:exchange` | 재인증 → 신규 키 검증 → 암호문 교체 → 구 키 폐기 → 감사 로그 |
| 삭제 | `DELETE /api/account-connections/credentials/:exchange` | 재인증 → 암호문 파기 → 연결 상태 DISCONNECTED |

공통 규칙
1. `planCredentialLifecycleV1` 이 만든 계획을 **오퍼레이터 승인 후** 실행한다(`requiresOperatorApproval:true` 고정).
2. 어떤 응답에도 `secretFieldsReturned` 는 항상 `[]`. 마스킹은 `maskSecretV1`(마지막 4자리만, 12자 미만은 전면 마스킹).
3. 알 수 없는 입력 필드는 거부(`CREDENTIAL_UNKNOWN_FIELD`) — 부가 필드로 비밀값이 새는 경로 차단.
4. 감사 이벤트: `TRADE_CREDENTIAL_REGISTER|ROTATE|DELETE` (누가/언제/거래소/라벨만, 값 없음).
5. 계획 객체의 `executionAuthority` 는 `NONE`, `liveTrading:false`, `orderAllowed:false` — 자격증명 등록이 곧 주문 권한이 아니다.

## 3. UI 설계(요약)
- 계정 연결 화면: 거래소별 카드. 상태 배지(미연결/읽기전용 연결/오류) + 키 마지막 4자리만 표시.
- 입력 폼: 키/시크릿/패스프레이즈. 제출 시 재인증 모달 → 서버 검증 → 마스킹된 결과만 화면에 반영.
- 회전 버튼: 기존 키 삭제 전 신규 키 검증 성공을 요구(원자적 교체). 실패 시 기존 키 유지.
- 삭제 버튼: 2단계 확인 + "주문 권한은 별도이며 이 작업으로 활성화되지 않음" 문구 고정.

## 4. 노출 0건 검증
- `findSecretLeaksV1(text)` 로 응답/로그 직렬화 문자열을 검사: 공급자 키 접두어(`sk-`), Bearer 토큰, `apiKey=...` 형태, 32자 이상 base64/hex 덩어리.
- 마스킹 결과(`••••EFGH`)는 오탐이 나지 않도록 `•` 를 값 문자에서 제외.
- 테스트: `api-server/src/services/trade-credential-redaction.test.ts` (9건)
  - 중첩/배열 마스킹, 원본 불변, 누출 탐지, 마스킹 응답 통과, 계획에 비밀 없음, 승인·재인증 고정.

## 5. 구현 순서(승인 시)
1. 마스터 키 운영 절차(키 회전 시 기존 암호문 재암호화) 문서화
2. 라우트 추가 + 재인증 미들웨어 + 감사 로그 테이블
3. 프런트 계정 연결 폼
4. 통합 테스트: 등록→조회(마스킹)→회전→삭제, 전 구간 `credentialsReturned:false` 유지

## 6. 검증 명령
```
node --test api-server/src/services/trade-credential-redaction.test.ts
```

// TRADE_CREDENTIAL_REDACTION_V1 — 거래소 자격증명 취급 경계(순수 모듈).
// 원칙:
//   1) 비밀 필드는 응답/로그로 절대 원문 반환하지 않는다(마스킹만).
//   2) 등록/회전/삭제는 항상 재인증 + 오퍼레이터 승인 + 감사 이벤트를 요구한다.
//   3) 어떤 계획(plan) 객체에도 비밀 원문을 담지 않는다.
//   4) 실거래 실행 권한과 무관하다 — 이 모듈은 실행 플래그를 바꾸지 않는다.

export const TRADE_CREDENTIAL_REDACTION_CONTRACT_V1 = 'TRADE_CREDENTIAL_REDACTION_V1';

export const SECRET_FIELD_NAMES_V1: ReadonlySet<string> = new Set([
  'apikey', 'api_key', 'key',
  'apisecret', 'api_secret', 'secret', 'secretkey', 'secret_key',
  'passphrase', 'password',
  'privatekey', 'private_key',
  'accesstoken', 'access_token', 'refreshtoken', 'refresh_token',
]);

export const CREDENTIAL_ACTIONS_V1 = Object.freeze(['REGISTER', 'ROTATE', 'DELETE'] as const);
export type CredentialActionV1 = (typeof CREDENTIAL_ACTIONS_V1)[number];

const MAX_FIELD_LENGTH = 512;
const MAX_LABEL_LENGTH = 64;

function normalizedName(name: string): string {
  return String(name).toLowerCase().replace(/[^a-z0-9_]/gu, '');
}

export function isSecretFieldV1(name: string): boolean {
  return SECRET_FIELD_NAMES_V1.has(normalizedName(name));
}

/** 마스킹: 앞뒤를 감추고 마지막 4자리만 남긴다. 12자 미만은 통째로 가린다. */
export function maskSecretV1(value: unknown): string {
  const text = typeof value === 'string' ? value : '';
  if (!text) return '';
  if (text.length < 12) return '••••';
  return `••••${text.slice(-4)}`;
}

/**
 * 임의 깊이 객체에서 비밀 필드만 마스킹한 사본을 만든다.
 * 배열/중첩 객체를 보존하며, 원본을 변경하지 않는다(불변).
 */
export function redactCredentialFieldsV1(input: unknown, depth = 0): unknown {
  if (depth > 6) return '[DEPTH_LIMIT]';
  if (Array.isArray(input)) return input.map((item) => redactCredentialFieldsV1(item, depth + 1));
  if (!input || typeof input !== 'object') return input;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    out[key] = isSecretFieldV1(key) ? maskSecretV1(value) : redactCredentialFieldsV1(value, depth + 1);
  }
  return out;
}

/**
 * 직렬화된 응답/로그 문자열에서 비밀 패턴을 찾는다(노출 0건 검증용).
 * - 알려진 공급자 키 접두어, Bearer 토큰, 'apikey=...' 형태, 32자 이상 hex/base64 덩어리.
 * 오탐을 줄이려고 '필드명=값' 형태와 알려진 접두어만 본다.
 */
const LEAK_PATTERNS: ReadonlyArray<RegExp> = Object.freeze([
  /\bsk-[A-Za-z0-9_-]{10,}/u,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/u,
  /\b["']?(?:api[_-]?key|api[_-]?secret|secret|passphrase|password|private[_-]?key)["']?\s*[:=]\s*["']?[^\s"',}•]{8,}/iu,
  /\b[A-Za-z0-9+/]{32,}={0,2}\b/u,
]);

export function findSecretLeaksV1(text: unknown): readonly string[] {
  const haystack = typeof text === 'string' ? text : JSON.stringify(text ?? '');
  const hits: string[] = [];
  for (const pattern of LEAK_PATTERNS) {
    const match = haystack.match(pattern);
    if (match) hits.push(pattern.source);
  }
  return Object.freeze(hits);
}

export function assertNoSecretLeakV1(text: unknown): true {
  const hits = findSecretLeaksV1(text);
  if (hits.length > 0) {
    const error = new Error('CREDENTIAL_SECRET_LEAK_DETECTED');
    (error as Error & { patterns?: readonly string[] }).patterns = hits;
    throw error;
  }
  return true;
}

export type CredentialRegistrationInputV1 = Readonly<{
  exchange: string;
  label: string;
  apiKey: string;
  apiSecret: string;
  passphrase?: string;
}>;

const ALLOWED_INPUT_FIELDS = Object.freeze(['exchange', 'label', 'apiKey', 'apiSecret', 'passphrase']);
const EXCHANGE_ID = /^[a-z0-9-]{2,32}$/u;

/**
 * 등록/회전 입력 검증. 알 수 없는 필드는 거부한다(비밀 필드가 부가 필드로 새는 것을 막는다).
 * 반환값에는 secret 이 포함되지만 호출자는 즉시 암호화(encryptTradingCredentials)해야 하며,
 * 이 객체를 그대로 로그/응답에 쓰면 안 된다.
 */
export function validateCredentialRegistrationV1(input: unknown): CredentialRegistrationInputV1 {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('CREDENTIAL_INPUT_INVALID');
  const record = input as Record<string, unknown>;
  const unknownFields = Object.keys(record).filter((key) => !ALLOWED_INPUT_FIELDS.includes(key));
  if (unknownFields.length > 0) throw new Error(`CREDENTIAL_UNKNOWN_FIELD:${unknownFields.join(',')}`);

  const exchange = String(record.exchange ?? '').trim().toLowerCase();
  if (!EXCHANGE_ID.test(exchange)) throw new Error('CREDENTIAL_EXCHANGE_INVALID');
  const label = String(record.label ?? '').trim();
  if (!label || label.length > MAX_LABEL_LENGTH) throw new Error('CREDENTIAL_LABEL_INVALID');

  const apiKey = String(record.apiKey ?? '');
  const apiSecret = String(record.apiSecret ?? '');
  if (apiKey.length < 8 || apiKey.length > MAX_FIELD_LENGTH) throw new Error('CREDENTIAL_API_KEY_INVALID');
  if (apiSecret.length < 8 || apiSecret.length > MAX_FIELD_LENGTH) throw new Error('CREDENTIAL_API_SECRET_INVALID');

  const passphrase = record.passphrase === undefined ? undefined : String(record.passphrase);
  if (passphrase !== undefined && (passphrase.length < 4 || passphrase.length > MAX_FIELD_LENGTH)) {
    throw new Error('CREDENTIAL_PASSPHRASE_INVALID');
  }
  return Object.freeze({ exchange, label, apiKey, apiSecret, ...(passphrase ? { passphrase } : {}) });
}

export type CredentialLifecyclePlanV1 = Readonly<{
  contract: string;
  action: CredentialActionV1;
  exchange: string;
  label: string;
  requiresReauthentication: true;
  requiresOperatorApproval: true;
  auditEvent: string;
  executionAuthority: 'NONE';
  liveTrading: false;
  orderAllowed: false;
  secretFieldsReturned: readonly string[];
  steps: readonly string[];
}>;

/**
 * 등록/회전/삭제 계획. 비밀 원문을 담지 않고, 어떤 경우에도 실행 권한을 주지 않는다.
 * 외부 거래소 호출/DB 접근은 이 계획을 소비하는 라우트(승인 후)에서만 한다.
 */
export function planCredentialLifecycleV1({ action, exchange, label = '' }: { action: CredentialActionV1; exchange: string; label?: string }): CredentialLifecyclePlanV1 {
  if (!CREDENTIAL_ACTIONS_V1.includes(action)) throw new Error('CREDENTIAL_ACTION_INVALID');
  const normalizedExchange = String(exchange ?? '').trim().toLowerCase();
  if (!EXCHANGE_ID.test(normalizedExchange)) throw new Error('CREDENTIAL_EXCHANGE_INVALID');
  const normalizedLabel = String(label ?? '').trim();
  if (normalizedLabel.length > MAX_LABEL_LENGTH) throw new Error('CREDENTIAL_LABEL_INVALID');

  const steps = action === 'REGISTER'
    ? ['재인증(비밀번호/2FA) 확인', '입력 검증 + AES-256-GCM 암호화', '마스킹된 키만 응답', '감사 로그 기록', '거래소 읽기전용 연결 확인']
    : action === 'ROTATE'
      ? ['재인증 확인', '신규 키 검증 + 암호화 교체', '구 키 즉시 폐기', '마스킹된 키만 응답', '감사 로그 기록']
      : ['재인증 확인', '자격증명 삭제(암호문 파기)', '연결 상태 DISCONNECTED 기록', '감사 로그 기록'];

  return Object.freeze({
    contract: TRADE_CREDENTIAL_REDACTION_CONTRACT_V1,
    action,
    exchange: normalizedExchange,
    label: normalizedLabel,
    requiresReauthentication: true,
    requiresOperatorApproval: true,
    auditEvent: `TRADE_CREDENTIAL_${action}`,
    executionAuthority: 'NONE',
    liveTrading: false,
    orderAllowed: false,
    secretFieldsReturned: Object.freeze([]),
    steps: Object.freeze(steps),
  });
}

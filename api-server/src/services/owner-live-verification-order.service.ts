/**
 * 오너 실거래 검증 주문(OWNER_LIVE_VERIFICATION_ORDER_V1)
 *
 * 배경
 *  - 코인 현물/선물 live 진입은 시장 인텔리전스 포워드 증거(기본 300건)가
 *    쌓이기 전까지 `MARKET_INTELLIGENCE_FORWARD_EVIDENCE_REQUIRED` 로 막힌다.
 *  - 이 게이트는 그 자체로 옳지만, 오너가 "주문이 실제로 나가고 체결·손절·익절이
 *    도는지" 최소 금액으로 확인할 수단이 없다.
 *
 * 원칙
 *  - 증거를 조작하지 않는다. 대신 "검증 주문"임을 명시적으로 표시한 요청만,
 *    서버 환경변수로 오너가 1회 허용한 동안만, 코인 두 시장에 한해 통과시킨다.
 *  - 허용 조건이 하나라도 어긋나면 즉시 false (fail-closed).
 *  - 한 번 쓰면 끝나도록 nonce 를 환경변수에 고정해 두고, 사용 후 지운다.
 *    (환경변수 변경 = 재시작 = 실거래 게이트 자동 닫힘)
 */

export const OWNER_VERIFICATION_REASON_PREFIX = 'OWNER_VERIFICATION_ORDER_V1:';

/** 검증 주문 상한의 절대 상한. 이 값을 넘는 설정은 무시한다. */
export const OWNER_VERIFICATION_HARD_CAP_KRW = 20_000;

export type OwnerVerificationPlanShape = {
  accountMode?: string | null;
  exchange?: string | null;
  market?: string | null;
  estimatedKrw?: number | null;
  leverage?: number | null;
  marginMode?: string | null;
  signalReasons?: unknown;
  reduceOnly?: boolean | null;
};

export type OwnerVerificationDecision = {
  allowed: boolean;
  reasonCode: string | null;
  nonce: string | null;
  capKrw: number | null;
};

const DENIED = (reasonCode: string): OwnerVerificationDecision => ({
  allowed: false,
  reasonCode,
  nonce: null,
  capKrw: null,
});

function verificationNonces(signalReasons: unknown): string[] {
  if (!Array.isArray(signalReasons)) return [];
  return signalReasons
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith(OWNER_VERIFICATION_REASON_PREFIX))
    .map((entry) => entry.slice(OWNER_VERIFICATION_REASON_PREFIX.length).trim());
}

/**
 * 이 계획이 "오너 검증 주문"으로 통과할 수 있는지 판정한다.
 * 통과하더라도 주문 상한·중복 방지·긴급정지·자격증명·capability 게이트는 그대로 적용된다.
 */
export function ownerVerificationOrderDecision(
  plan: OwnerVerificationPlanShape,
  environment: NodeJS.ProcessEnv = process.env,
): OwnerVerificationDecision {
  if (environment.OWNER_LIVE_VERIFICATION_ORDER_ENABLED !== 'true') {
    return DENIED('OWNER_LIVE_VERIFICATION_DISABLED');
  }
  if (plan.accountMode !== 'live') return DENIED('OWNER_LIVE_VERIFICATION_NOT_LIVE');
  if (plan.exchange !== 'upbit' && plan.exchange !== 'bitget') {
    return DENIED('OWNER_LIVE_VERIFICATION_MARKET_NOT_ALLOWED');
  }
  if (plan.reduceOnly === true) return DENIED('OWNER_LIVE_VERIFICATION_REDUCE_ONLY_NOT_APPLICABLE');

  const nonces = verificationNonces(plan.signalReasons);
  if (nonces.length === 0) return DENIED('OWNER_LIVE_VERIFICATION_NOT_REQUESTED');
  if (nonces.length > 1) return DENIED('OWNER_LIVE_VERIFICATION_NONCE_AMBIGUOUS');

  const nonce = nonces[0]!;
  if (!/^[A-Za-z0-9_-]{8,64}$/u.test(nonce)) return DENIED('OWNER_LIVE_VERIFICATION_NONCE_INVALID');

  const expectedNonce = String(environment.OWNER_LIVE_VERIFICATION_NONCE ?? '').trim();
  if (expectedNonce.length === 0) return DENIED('OWNER_LIVE_VERIFICATION_NONCE_NOT_CONFIGURED');
  if (expectedNonce !== nonce) return DENIED('OWNER_LIVE_VERIFICATION_NONCE_MISMATCH');

  const configuredCap = Number(environment.OWNER_LIVE_VERIFICATION_MAX_KRW ?? 0);
  if (!Number.isFinite(configuredCap) || configuredCap <= 0) {
    return DENIED('OWNER_LIVE_VERIFICATION_CAP_REQUIRED');
  }
  if (configuredCap > OWNER_VERIFICATION_HARD_CAP_KRW) {
    return DENIED('OWNER_LIVE_VERIFICATION_CAP_TOO_HIGH');
  }

  const estimated = Number(plan.estimatedKrw ?? 0);
  if (!Number.isFinite(estimated) || estimated <= 0 || estimated > configuredCap) {
    return DENIED('OWNER_LIVE_VERIFICATION_AMOUNT_EXCEEDS_CAP');
  }

  // Upbit 현물은 1x 현금 거래만. 레버리지/마진 필드가 오면 검증 주문이라도 거부한다.
  if (plan.exchange === 'upbit' && (plan.leverage != null || plan.marginMode != null)) {
    return DENIED('OWNER_LIVE_VERIFICATION_SPOT_LEVERAGE_NOT_APPLICABLE');
  }
  // Bitget 은 격리마진 + 2~10배만.
  if (plan.exchange === 'bitget') {
    if (plan.marginMode !== 'isolated') return DENIED('OWNER_LIVE_VERIFICATION_ISOLATED_MARGIN_REQUIRED');
    const leverage = Number(plan.leverage);
    if (!Number.isInteger(leverage) || leverage < 2 || leverage > 10) {
      return DENIED('OWNER_LIVE_VERIFICATION_LEVERAGE_INVALID');
    }
  }

  return { allowed: true, reasonCode: null, nonce, capKrw: configuredCap };
}

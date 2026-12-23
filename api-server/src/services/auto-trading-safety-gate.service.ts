/**
 * 자동매매 안전 게이트 5대 항목 — 순수 파생 함수.
 *
 * 입력은 라우터가 이미 읽어오는 상태(정책·연결·보관소·서버 게이트·권한)뿐이고,
 * 이 모듈은 I/O 를 하지 않는다. 그래서 어떤 주문/승인도 이 계산으로 발생하지 않으며
 * (executionAuthority 는 여전히 라우터 정책이 결정한다) 단위 테스트가 가능하다.
 *
 * 5대 항목:
 *   1) blockedReasons      — 지금 자동매매가 왜 잠겨 있는지
 *   2) preconditions       — 어떤 조건이 충족되지 않았는지
 *   3) areas               — 무엇이 정상/주의/위험인지
 *   4) requirements        — 어떤 승인·자격증명·설정이 필요한지
 *   5) protections         — 어떤 보호장치가 작동 중인지
 */

export type SafetyGateSeverity = "OK" | "CAUTION" | "DANGER";

export type SafetyGateExchangeReadiness = {
  connectionConfigured: boolean;
  providerVerified: boolean;
  manualServerGateEnabled: boolean;
};

export type SafetyGateInput = {
  policy: {
    mode: "approval" | "automatic";
    automaticEnabled: boolean;
    emergencyStopped: boolean;
    newEntriesStopped: boolean;
    marketEnabled: Record<string, boolean>;
    exchangeEnabled: Record<string, boolean>;
    maxOrderKrw: number;
    maxOpenPositions: number;
    maxDailyOrders: number;
  };
  memberStopped: boolean;
  globalStopEnabled: boolean;
  environmentStopEnabled: boolean;
  vaultEncryptionConfigured: boolean;
  capabilities: { canPlaceOrders: boolean; canAccessFutures: boolean };
  exchangeReadiness: Record<string, SafetyGateExchangeReadiness>;
  serverLiveEnabled: Record<string, boolean>;
  serverAutomaticEnabled: Record<string, boolean>;
  marketToExchange: Record<string, string>;
};

export type SafetyGateBlocker = { code: string; label: string; scope: string; severity: SafetyGateSeverity };
export type SafetyGatePrecondition = { code: string; label: string; met: boolean; scope: string };
export type SafetyGateArea = { area: string; severity: SafetyGateSeverity; detail: string };
export type SafetyGateRequirement = { kind: "APPROVAL" | "CREDENTIAL" | "SETTING"; code: string; label: string; met: boolean };
export type SafetyGateProtection = { code: string; label: string; active: boolean };

export type SafetyGateView = {
  generatedAtIso: string;
  overall: SafetyGateSeverity;
  blocked: boolean;
  blockedReasons: SafetyGateBlocker[];
  preconditions: SafetyGatePrecondition[];
  areas: SafetyGateArea[];
  requirements: SafetyGateRequirement[];
  protections: SafetyGateProtection[];
  guardrails: {
    executionAuthority: "NONE";
    liveTrading: false;
    promoted: false;
    orderSubmittedByThisRequest: false;
    gateOverrideAvailable: false;
  };
};

const BLOCKER_LABELS: Record<string, string> = {
  GLOBAL_EMERGENCY_STOP_ACTIVE: "전역 긴급정지가 켜져 있습니다",
  MEMBER_POLICY_STOPPED: "내 계정 정책이 신규 진입을 정지했습니다",
  AUTOMATIC_POLICY_OFF: "자동매매 모드가 꺼져 있습니다",
  MEMBER_ORDER_CAPABILITY_REQUIRED: "주문 권한이 없습니다",
  FUTURES_CAPABILITY_REQUIRED: "선물 접근 권한이 없습니다",
  AUTOMATIC_LIVE_SERVER_GATE_OFF: "서버 자동 실거래 게이트가 닫혀 있습니다",
  LIVE_SERVER_GATE_OFF: "서버 실거래 게이트가 닫혀 있습니다",
  CONNECTION_NOT_CONFIGURED: "거래소 연결 정보가 없습니다",
  PROVIDER_NOT_VERIFIED: "거래소 연결 검증이 완료되지 않았습니다",
  CREDENTIAL_VAULT_NOT_CONFIGURED: "자격증명 암호화 키가 설정되지 않았습니다",
  MARKET_AUTOMATIC_DISABLED: "해당 시장 자동매매가 꺼져 있습니다",
  EXCHANGE_AUTOMATIC_DISABLED: "해당 거래소 자동매매가 꺼져 있습니다",
};

export function blockerLabel(code: string): string {
  return BLOCKER_LABELS[code] ?? code;
}

function orderOf(severity: SafetyGateSeverity): number {
  return severity === "DANGER" ? 2 : severity === "CAUTION" ? 1 : 0;
}

export function buildSafetyGate(input: SafetyGateInput, now: Date = new Date()): SafetyGateView {
  const { policy, capabilities } = input;
  const markets = Object.keys(input.marketToExchange);
  const automaticPolicyOn = policy.mode === "automatic" && policy.automaticEnabled;

  const preconditions: SafetyGatePrecondition[] = [];
  const requirements: SafetyGateRequirement[] = [];
  const blockedReasons: SafetyGateBlocker[] = [];
  const areas: SafetyGateArea[] = [];

  const globalStop = input.globalStopEnabled || input.environmentStopEnabled;
  const memberStop = input.memberStopped || policy.emergencyStopped;

  // --- 2) 미충족 전제조건 (시장 단위)
  for (const market of markets) {
    const exchange = input.marketToExchange[market];
    const readiness = input.exchangeReadiness[exchange] ?? {
      connectionConfigured: false,
      providerVerified: false,
      manualServerGateEnabled: false,
    };
    const checks: Array<[string, boolean]> = [
      ["MEMBER_ORDER_CAPABILITY_REQUIRED", capabilities.canPlaceOrders],
      ...(market === "crypto_futures" ? ([["FUTURES_CAPABILITY_REQUIRED", capabilities.canAccessFutures]] as Array<[string, boolean]>) : []),
      ["AUTOMATIC_POLICY_OFF", automaticPolicyOn],
      ["MEMBER_POLICY_STOPPED", !memberStop],
      ["GLOBAL_EMERGENCY_STOP_ACTIVE", !globalStop],
      ["CONNECTION_NOT_CONFIGURED", readiness.connectionConfigured],
      ["PROVIDER_NOT_VERIFIED", readiness.providerVerified],
      ["CREDENTIAL_VAULT_NOT_CONFIGURED", input.vaultEncryptionConfigured],
      ["MARKET_AUTOMATIC_DISABLED", Boolean(policy.marketEnabled[market])],
      ["EXCHANGE_AUTOMATIC_DISABLED", Boolean(policy.exchangeEnabled[exchange])],
      ["LIVE_SERVER_GATE_OFF", Boolean(input.serverLiveEnabled[exchange])],
      ["AUTOMATIC_LIVE_SERVER_GATE_OFF", Boolean(input.serverAutomaticEnabled[exchange])],
    ];
    const unmet = checks.filter(([, met]) => !met);
    for (const [code, met] of checks) {
      preconditions.push({ code, label: blockerLabel(code), met, scope: market });
    }
    for (const [code] of unmet) {
      blockedReasons.push({
        code,
        label: blockerLabel(code),
        scope: market,
        severity: code === "GLOBAL_EMERGENCY_STOP_ACTIVE" || code === "MEMBER_POLICY_STOPPED" ? "DANGER" : "CAUTION",
      });
    }
    areas.push({
      area: `${market} (${exchange})`,
      severity: unmet.length === 0 ? "OK" : unmet.length >= 4 ? "DANGER" : "CAUTION",
      detail: unmet.length === 0 ? "자동 주문 평가에 필요한 게이트가 모두 열려 있습니다" : `미충족 ${unmet.length}건: ${unmet.map(([code]) => code).join(",")}`,
    });
  }

  // --- 4) 필요한 승인·자격증명·설정
  requirements.push({
    kind: "APPROVAL",
    code: "AUTOMATIC_MODE_APPROVAL",
    label: "자동매매 모드 사용 설정(승인 모드에서 전환)",
    met: automaticPolicyOn,
  });
  requirements.push({
    kind: "CREDENTIAL",
    code: "CREDENTIAL_VAULT",
    label: "거래소 자격증명 암호화 키 설정",
    met: input.vaultEncryptionConfigured,
  });
  for (const market of markets) {
    const exchange = input.marketToExchange[market];
    const readiness = input.exchangeReadiness[exchange];
    requirements.push({
      kind: "CREDENTIAL",
      code: `CONNECTION_${exchange.toUpperCase()}`,
      label: `${exchange} 연결 등록·검증`,
      met: Boolean(readiness?.connectionConfigured && readiness?.providerVerified),
    });
  }
  requirements.push({
    kind: "SETTING",
    code: "ORDER_CAP",
    label: `1회 최대 주문 ${policy.maxOrderKrw.toLocaleString("ko-KR")}원 · 최대 보유 ${policy.maxOpenPositions}건 · 일 최대 ${policy.maxDailyOrders}건`,
    met: policy.maxOrderKrw > 0 && policy.maxOpenPositions > 0 && policy.maxDailyOrders > 0,
  });
  requirements.push({
    kind: "SETTING",
    code: "MEMBER_ORDER_CAPABILITY",
    label: "주문 권한(canPlaceOrders)",
    met: capabilities.canPlaceOrders,
  });

  // --- 3) 영역별 상태: 게이트 외에 자금·자격증명·비상정지 영역도 본다
  areas.push({
    area: "비상정지",
    severity: globalStop || memberStop ? "DANGER" : "OK",
    detail: globalStop
      ? "전역/환경 긴급정지 활성 — 모든 자동 주문이 차단됩니다"
      : memberStop
        ? "내 계정 정책 정지 활성 — 신규 진입이 차단됩니다"
        : "긴급정지 없음",
  });
  areas.push({
    area: "자격증명 보관소",
    severity: input.vaultEncryptionConfigured ? "OK" : "DANGER",
    detail: input.vaultEncryptionConfigured ? "암호화 키 설정됨" : "암호화 키 미설정 — 실주문 불가",
  });
  areas.push({
    area: "자동매매 정책",
    severity: automaticPolicyOn ? "OK" : policy.mode === "automatic" ? "CAUTION" : "CAUTION",
    detail: automaticPolicyOn ? "automatic 모드 활성" : `mode=${policy.mode}, automaticEnabled=${policy.automaticEnabled}`,
  });

  // --- 5) 활성 보호장치
  const protections: SafetyGateProtection[] = [
    { code: "GATE_OVERRIDE_DISABLED", label: "안전 게이트 강제 해제 API 없음(읽기 전용)", active: true },
    { code: "ORDER_CAP", label: `주문 상한 ${policy.maxOrderKrw.toLocaleString("ko-KR")}원`, active: policy.maxOrderKrw > 0 },
    { code: "MAX_OPEN_POSITIONS", label: `최대 보유 ${policy.maxOpenPositions}건`, active: policy.maxOpenPositions > 0 },
    { code: "MAX_DAILY_ORDERS", label: `일 최대 주문 ${policy.maxDailyOrders}건`, active: policy.maxDailyOrders > 0 },
    { code: "EMERGENCY_STOP", label: "긴급정지", active: !globalStop },
    { code: "CREDENTIAL_VAULT", label: "자격증명 암호화", active: input.vaultEncryptionConfigured },
    { code: "PROVIDER_VERIFICATION", label: "거래소 연결 검증 필수", active: markets.every((m) => Boolean(input.exchangeReadiness[input.marketToExchange[m]]?.providerVerified)) },
    { code: "LIVE_SERVER_GATE", label: "서버 실거래 게이트", active: markets.some((m) => Boolean(input.serverLiveEnabled[input.marketToExchange[m]])) },
    { code: "EXECUTION_AUTHORITY_NONE", label: "실행권한 NONE (이 API는 주문하지 않음)", active: true },
  ];

  const overall = [...areas.map((a) => a.severity), ...blockedReasons.map((b) => b.severity)]
    .reduce<SafetyGateSeverity>((acc, s) => (orderOf(s) > orderOf(acc) ? s : acc), "OK");

  return {
    generatedAtIso: now.toISOString(),
    overall,
    blocked: blockedReasons.length > 0,
    blockedReasons,
    preconditions,
    areas,
    requirements,
    protections,
    guardrails: {
      executionAuthority: "NONE",
      liveTrading: false,
      promoted: false,
      orderSubmittedByThisRequest: false,
      gateOverrideAvailable: false,
    },
  };
}

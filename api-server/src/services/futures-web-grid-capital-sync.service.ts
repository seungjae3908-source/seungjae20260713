import { readEngineConfig, writeEngineConfig, type WebGridEngineConfig } from './futures-web-grid-store';
import { readKrwPerUsdt } from './crypto-auto-pilot.service';

const GRID_CAPITAL_MIN_KRW = 10_000;
const GRID_CAPITAL_STEP_KRW = 10_000;

type PolicyLike = {
  maxAssetClassKrw?: Record<string, unknown> | null;
  bitgetLeverage?: unknown;
  takeProfitPercent?: unknown;
  stopLossPercent?: unknown;
};

function finitePositive(value: unknown): number | null {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  return Number.isFinite(num) && num > 0 ? num : null;
}

function pctOf(value: unknown, max: number): number | null {
  const num = finitePositive(value);
  if (num == null || num > max) return null;
  return Math.round(num * 100) / 100;
}

/** 정책의 코인선물 투입자본·배율·익절/손절을 엔진 설정 값으로 변환한다. */
export function engineCapitalFieldsFromPolicy(policy: PolicyLike | null | undefined, existing: WebGridEngineConfig): {
  capitalKrw: number;
  leverage: number | null;
  tpMarginPct: number | null;
  slMarginPct: number | null;
} | null {
  const raw = finitePositive(policy?.maxAssetClassKrw?.crypto_futures);
  if (raw == null || raw < GRID_CAPITAL_MIN_KRW) return null;
  const capitalKrw = Math.floor(raw / GRID_CAPITAL_STEP_KRW) * GRID_CAPITAL_STEP_KRW;
  const leverageRaw = finitePositive(policy?.bitgetLeverage);
  const leverage = leverageRaw != null && leverageRaw >= 1 && leverageRaw <= 125
    ? Math.round(leverageRaw)
    : existing.leverage ?? null;
  const tpPricePct = pctOf(policy?.takeProfitPercent, 100);
  const slPricePct = pctOf(policy?.stopLossPercent, 50);
  const tpMarginPct = tpPricePct != null && leverage != null ? Math.round(tpPricePct * leverage * 100) / 100 : existing.tpMarginPct ?? null;
  const slMarginPct = slPricePct != null && leverage != null ? Math.round(slPricePct * leverage * 100) / 100 : existing.slMarginPct ?? null;
  return { capitalKrw, leverage, tpMarginPct, slMarginPct };
}

/**
 * 환경설정(자동매매 정책) 저장 시 코인선물 엔진 운용자본(engine_config)을 자동 동기화한다.
 * UI 저장 경로(자동매매 모달·환경설정)가 /api/grid-auto-trade/capital 을 따로 호출하지 않아도
 * 설정금액이 엔진에 반영되도록 서버에서 보장한다. 값이 그대로면 환율 조회 없이 건너뛴다.
 * 환율을 못 읽으면 USDT 를 지어내지 않고 기존 설정을 유지한다(엔진 env 기본값으로 떨어지는 것 방지).
 */
export async function syncFuturesWebGridCapitalFromPolicy(
  policy: PolicyLike | null | undefined,
  deps: { dir?: string; readFx?: () => Promise<number | null> } = {},
): Promise<{ synced: boolean; reason: string; config: WebGridEngineConfig }> {
  // 테스트(node --test)에서 정책 저장 라우트를 호출할 때 운영 데이터 파일을 덮어쓰지 않는다.
  if (!deps.dir && (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test')) {
    return { synced: false, reason: 'TEST_ENV', config: readEngineConfig() };
  }
  const existing = readEngineConfig(deps.dir);
  const desired = engineCapitalFieldsFromPolicy(policy, existing);
  if (!desired) return { synced: false, reason: 'NO_POLICY_CAPITAL', config: existing };
  const unchanged = existing.capitalKrw === desired.capitalKrw
    && existing.capitalUsdt != null
    && (existing.leverage ?? null) === desired.leverage
    && (existing.tpMarginPct ?? null) === desired.tpMarginPct
    && (existing.slMarginPct ?? null) === desired.slMarginPct;
  if (unchanged) return { synced: false, reason: 'UNCHANGED', config: existing };
  let fxRate: number | null = null;
  try {
    fxRate = deps.readFx ? await deps.readFx() : await readKrwPerUsdt();
  } catch {
    fxRate = null;
  }
  if (fxRate == null || !Number.isFinite(fxRate) || fxRate <= 0) {
    // 자본이 바뀌었는데 환율을 모르면 기존 설정을 유지한다(잘못된 USDT 로 덮어쓰지 않는다).
    return { synced: false, reason: 'FX_UNAVAILABLE', config: existing };
  }
  const capitalUsdt = Math.round((desired.capitalKrw / fxRate) * 100) / 100;
  const config: WebGridEngineConfig = {
    capitalKrw: desired.capitalKrw,
    capitalUsdt,
    fxRate,
    fxSource: 'UPBIT:KRW-USDT',
    updatedAt: new Date().toISOString(),
    leverage: desired.leverage,
    ...(desired.tpMarginPct != null ? { tpMarginPct: desired.tpMarginPct } : {}),
    ...(desired.slMarginPct != null ? { slMarginPct: desired.slMarginPct } : {}),
  };
  writeEngineConfig(config, deps.dir);
  return { synced: true, reason: 'SYNCED', config };
}

/**
 * 코인 실거래 무장(autoRenew) 자동 연장 — 24시간 상시(24/7) 자동매매용.
 *
 * 작동 버튼이 남긴 `cryptoLiveArm.autoRenew === true` 정책을 주기적으로 읽어
 * 만료 12시간 전이면 24시간 뒤로 다시 연장한다. 브라우저를 닫아도(요청이 없어도)
 * 서버가 직접 연장하므로 무장이 만료되어 자동매매가 조용히 멈추는 일이 없다.
 * 무장 해제(armed:false) 시 cryptoLiveArm 자체가 null 이 되므로 연장도 멈춘다.
 */
import { getSupabase, hasSupabaseServerKey } from '../lib/supabase';
import { renewedAutoRenewArm, type CryptoLiveArm } from './crypto-live-arm.service';

export const CRYPTO_LIVE_ARM_RENEW_INTERVAL_MS = 10 * 60_000;

type ProfileRow = { user_id?: unknown; payload?: unknown };

export type ArmRenewal = { userId: string; arm: CryptoLiveArm };

/** 순수 함수 — 조회한 정책 행들 중 연장이 필요한 무장만 골라 새 무장을 돌려준다(테스트용). */
export function collectArmRenewals(rows: readonly ProfileRow[], now = new Date()): ArmRenewal[] {
  const out: ArmRenewal[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const userId = typeof row?.user_id === 'string' ? row.user_id : '';
    const payload = row?.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
      ? row.payload as Record<string, unknown>
      : null;
    if (!userId || !payload) continue;
    const renewed = renewedAutoRenewArm(payload.cryptoLiveArm, now);
    if (!renewed) continue;
    out.push({ userId, arm: renewed });
  }
  return out;
}

let renewLock = false;

/** 한 번 훑어 autoRenew 무장을 연장한다(실패해도 던지지 않는다). */
export async function renewAutoArmedPolicies(now = new Date(), fetchImpl?: () => Promise<ProfileRow[]>): Promise<{ checked: number; renewed: number; failed: number }> {
  if (renewLock) return { checked: 0, renewed: 0, failed: 0 };
  renewLock = true;
  try {
    let rows: ProfileRow[] = [];
    if (fetchImpl) {
      rows = await fetchImpl();
    } else if (hasSupabaseServerKey()) {
      const { data, error } = await getSupabase()
        .from('trade_automation_profiles')
        .select('user_id,payload')
        .limit(500);
      if (error) throw error;
      rows = (data ?? []) as ProfileRow[];
    } else {
      return { checked: 0, renewed: 0, failed: 0 };
    }
    const renewals = collectArmRenewals(rows, now);
    let renewed = 0;
    let failed = 0;
    for (const item of renewals) {
      try {
        const row = rows.find((candidate) => candidate?.user_id === item.userId);
        const payload = row?.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
          ? { ...(row.payload as Record<string, unknown>), cryptoLiveArm: item.arm }
          : null;
        if (!payload) { failed += 1; continue; }
        if (fetchImpl) { renewed += 1; continue; } // 테스트 주입 시 DB 쓰기 생략
        const { error } = await getSupabase()
          .from('trade_automation_profiles')
          .update({ payload, updated_at: new Date().toISOString() })
          .eq('user_id', item.userId);
        if (error) throw error;
        renewed += 1;
        console.log('[crypto-live-arm-renew] autoRenew 연장', { userId: item.userId.slice(0, 8), expiresAt: item.arm.expiresAt });
      } catch {
        failed += 1;
      }
    }
    return { checked: rows.length, renewed, failed };
  } catch {
    return { checked: 0, renewed: 0, failed: 0 };
  } finally {
    renewLock = false;
  }
}

let renewTimer: NodeJS.Timeout | null = null;

/** 서버 시작 시 1회 + 10분마다 자동 연장 워커(중복 시작 방지). */
export function startCryptoLiveArmRenewer(): { stop(): void } | null {
  if (renewTimer) return { stop: () => { if (renewTimer) clearInterval(renewTimer); renewTimer = null; } };
  if (!hasSupabaseServerKey()) return null;
  void renewAutoArmedPolicies().catch(() => null);
  renewTimer = setInterval(() => { void renewAutoArmedPolicies().catch(() => null); }, CRYPTO_LIVE_ARM_RENEW_INTERVAL_MS);
  return { stop: () => { if (renewTimer) clearInterval(renewTimer); renewTimer = null; } };
}

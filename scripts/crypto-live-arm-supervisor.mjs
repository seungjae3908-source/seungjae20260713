#!/usr/bin/env node
// 코인 현물/선물 실거래 게이트 감독 프로세스.
// 대시보드 "작동" 버튼이 남긴 무장(arm) 기록을 읽어서
//  - 무장 유효 → enable-live-trading.sh (pm2 env 주입)
//  - 무장 없음/만료 → disable-live-trading.sh
// 를 20초 주기로 수렴시킨다. watchdog 재시작으로 env 가 초기화되어도 자동 복구된다.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const ENV_PATH = '/opt/stock-app/api-server/.env';
const ENABLE = '/root/seungjae20260713/scripts/enable-live-trading.sh';
const DISABLE = '/root/seungjae20260713/scripts/disable-live-trading.sh';
const INTERVAL_MS = 20_000;
const PATH_WITH_PM2 = `${process.env.PATH ?? ''}:/usr/bin:/bin:/usr/local/bin`;

function readEnv() {
  const map = {};
  for (const line of fs.readFileSync(ENV_PATH, 'utf8').split('\n')) {
    if (!line.includes('=') || line.trim().startsWith('#')) continue;
    const at = line.indexOf('=');
    map[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return map;
}

function log(message, extra = {}) {
  console.log(`[crypto-live-arm] ${message}`, Object.keys(extra).length ? JSON.stringify(extra) : '');
}

async function activeArm() {
  const env = readEnv();
  const base = env.SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) throw new Error('supabase env missing');
  const response = await fetch(`${base}/rest/v1/trade_automation_profiles?select=user_id,payload&limit=200`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!response.ok) throw new Error(`profiles read ${response.status}`);
  const rows = await response.json();
  const now = Date.now();
  for (const row of rows) {
    const arm = row?.payload?.cryptoLiveArm;
    if (!arm || typeof arm !== 'object') continue;
    const expires = Date.parse(String(arm.expiresAt ?? ''));
    const markets = Array.isArray(arm.markets) ? arm.markets : [];
    const cap = Number(arm.maximumOrderKrw);
    if (!Number.isFinite(expires) || expires <= now) continue;
    if (!markets.includes('CRYPTO_SPOT') && !markets.includes('CRYPTO_FUTURES')) continue;
    if (!Number.isFinite(cap) || cap <= 0) continue;
    return { userId: row.user_id, expiresAt: new Date(expires).toISOString(), markets, cap,
      autoRenew: arm.autoRenew === true, expiresMs: expires };
  }
  return null;
}

// autoRenew 무장: 만료 30분 전에 24시간 연장한다(대표 요청: 24시간 상시 운용).
// 자동 연장은 payload 의 cryptoLiveArm.expiresAt 만 갱신하며 다른 정책 값은 건드리지 않는다.
async function renewIfNeeded(arm) {
  if (!arm?.autoRenew) return null;
  const remainingMs = arm.expiresMs - Date.now();
  if (!Number.isFinite(remainingMs) || remainingMs > 30 * 60_000) return null;
  const env = readEnv();
  const base = env.SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) return { ok: false, reason: 'supabase env missing' };
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const read = await fetch(`${base}/rest/v1/trade_automation_profiles?select=payload&user_id=eq.${arm.userId}`,
    { headers });
  if (!read.ok) return { ok: false, reason: `read ${read.status}` };
  const rows = await read.json();
  const payload = rows?.[0]?.payload;
  if (!payload?.cryptoLiveArm) return { ok: false, reason: 'arm payload missing' };
  // armedAt 도 함께 갱신해야 TTL(expiresAt-armedAt)이 24시간 상한을 넘지 않는다.
  // (armedAt 을 고정하면 두 번째 연장에서 TTL>24h 가 되어 arm 이 무효화된다.)
  // 24h 상한을 정확히 넘기면 normalizeCryptoLiveArm 이 무장을 무효로 판정한다
  // (실측: TTL 24h+1.088s → armed=false 로 조용히 해제됨). 60초 여유를 둔다.
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextExpiry = new Date(nowMs + 24 * 60 * 60_000 - 60_000).toISOString();
  const nextPayload = {
    ...payload,
    cryptoLiveArm: { ...payload.cryptoLiveArm, armedAt: nowIso, expiresAt: nextExpiry },
  };
  const patch = await fetch(`${base}/rest/v1/trade_automation_profiles?user_id=eq.${arm.userId}`, {
    method: 'PATCH', headers: { ...headers, Prefer: 'return=minimal' },
    body: JSON.stringify({ payload: nextPayload }),
  });
  return { ok: patch.ok, expiresAt: nextExpiry, status: patch.status };
}

function gatesOpen() {
  try {
    const list = JSON.parse(execFileSync('/usr/bin/pm2', ['jlist'], {
      encoding: 'utf8', env: { ...process.env, PATH: PATH_WITH_PM2 },
    }));
    const app = list.find((proc) => proc.name === 'stock-app');
    const env = app?.pm2_env ?? {};
    return { open: env.LIVE_TRADING === 'true' && env.REAL_ORDER_ENABLED === 'true',
      authority: env.FUTURES_LIVE_EXECUTION_AUTHORITY ?? null, status: app?.pm2_env?.status ?? null };
  } catch (error) {
    return { open: null, error: error instanceof Error ? error.message.slice(0, 120) : 'pm2 unavailable' };
  }
}

function apply(script) {
  try {
    const out = execFileSync('/bin/bash', [script], {
      encoding: 'utf8', timeout: 90_000, env: { ...process.env, PATH: PATH_WITH_PM2 },
    });
    return { ok: true, out: out.trim().split('\n').slice(-1)[0] ?? '' };
  } catch (error) {
    return { ok: false, out: error instanceof Error ? error.message.slice(0, 160) : 'apply failed' };
  }
}

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    const arm = await activeArm();
    if (arm) {
      const renewed = await renewIfNeeded(arm);
      if (renewed) log(renewed.ok ? '무장 자동 연장(24h)' : '무장 자동 연장 실패',
        { arm: arm.userId, result: renewed });
    }
    const gates = gatesOpen();
    if (gates.open === null) { log('pm2 상태 확인 실패', gates); return; }
    if (arm && !gates.open) {
      const result = apply(ENABLE);
      log(result.ok ? 'armed → 실거래 게이트 OPEN' : 'armed → 게이트 열기 실패', { arm: arm.userId, result });
      return;
    }
    if (!arm && gates.open) {
      const result = apply(DISABLE);
      log(result.ok ? '무장 없음/만료 → 실거래 게이트 CLOSE' : '게이트 닫기 실패', { result });
      return;
    }
  } catch (error) {
    log('tick 실패', { error: error instanceof Error ? error.message.slice(0, 160) : 'unknown' });
  } finally {
    running = false;
  }
}

log('supervisor 시작', { intervalMs: INTERVAL_MS });
await tick();
setInterval(tick, INTERVAL_MS);

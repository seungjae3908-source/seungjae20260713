import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

// 번들(esbuild CJS)에서는 import.meta.url 이 사라져 new URL(..., import.meta.url) 이
// 'Invalid URL' 로 실패한다(리포 표준 테스트 러너도 동일). 리포 루트를 워크스페이스
// 표식으로 찾아 cwd 의존 없이 파일을 읽는다.
function repositoryFile(relative: string): string {
  let dir = process.cwd();
  for (let depth = 0; depth < 4; depth += 1) {
    if (existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return path.join(dir, relative);
    dir = path.dirname(dir);
  }
  return path.resolve(process.cwd(), relative);
}
import test from 'node:test';
import { automaticLiveExecutionEnabled, liveExecutionEnabled } from './trade-automation.service';
import {
  DEFAULT_TRADING_POLICY,
  type TradingPlan,
} from './trade-automation.types';
import {
  approvalOnlyPolicy,
  assertPaperApprovalEnvelope,
  assertPaperApprovalPlan,
} from './trade-approval-paper-guard.service';

function errorCode(operation: () => void) {
  try {
    operation();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

test('paper approval envelope rejects automatic and live elevation attempts', () => {
  assert.equal(errorCode(() => assertPaperApprovalEnvelope({ mode: 'automatic' })), 'AUTOMATIC_MODE_FORBIDDEN');
  assert.equal(errorCode(() => assertPaperApprovalEnvelope({ automaticEnabled: true })), 'AUTOMATIC_MODE_FORBIDDEN');
  assert.equal(errorCode(() => assertPaperApprovalEnvelope({ accountMode: 'live' })), 'LIVE_MODE_FORBIDDEN');
  assert.equal(errorCode(() => assertPaperApprovalEnvelope({ liveOrderEnabled: true })), 'LIVE_MODE_FORBIDDEN');
});

test('paper approval envelope rejects unknown or mismatched adapters', () => {
  assert.equal(errorCode(() => assertPaperApprovalEnvelope({ accountMode: 'paper', adapter: 'bitget-live' })), 'PAPER_ADAPTER_REQUIRED');
  assert.equal(errorCode(() => assertPaperApprovalEnvelope({ accountMode: 'mock', executionAdapter: 'paper' })), 'PAPER_ADAPTER_REQUIRED');
  assert.equal(errorCode(() => assertPaperApprovalEnvelope({ accountMode: 'sandbox' })), 'PAPER_ACCOUNT_MODE_REQUIRED');
});

test('paper approval envelope permits only explicit paper or mock modes', () => {
  assert.doesNotThrow(() => assertPaperApprovalEnvelope({ mode: 'approval', accountMode: 'paper', adapter: 'paper' }, { requireAccountMode: true }));
  assert.doesNotThrow(() => assertPaperApprovalEnvelope({ mode: 'approval', accountMode: 'mock', adapter: 'mock-simulator' }, { requireAccountMode: true }));
  assert.equal(errorCode(() => assertPaperApprovalEnvelope({ mode: 'approval' }, { requireAccountMode: true })), 'PAPER_ACCOUNT_MODE_REQUIRED');
});

test('stored live plan cannot enter the approval execution path', () => {
  const plan = { accountMode: 'live' } as TradingPlan;
  assert.equal(errorCode(() => assertPaperApprovalPlan(plan)), 'LIVE_MODE_FORBIDDEN');
});

test('approval policy always disables automatic execution and every exchange switch', () => {
  const policy = approvalOnlyPolicy({
    ...DEFAULT_TRADING_POLICY,
    mode: 'automatic',
    automaticEnabled: true,
    exchangeEnabled: { bitget: true, upbit: true, kiwoom: true, toss: true },
    enabledAssets: { bitget: ['BTCUSDT'], upbit: ['BTC'], kiwoom: ['005930'], toss: ['005930'] },
    enabledStrategies: ['unsafe-auto'],
  });
  assert.equal(policy.mode, 'approval');
  assert.equal(policy.automaticEnabled, false);
  assert.deepEqual(policy.exchangeEnabled, { bitget: false, upbit: false, kiwoom: false, toss: false });
  assert.deepEqual(policy.enabledAssets, { bitget: [], upbit: [], kiwoom: [], toss: [] });
  assert.deepEqual(policy.enabledStrategies, []);
});

test('production deploy resets every live-order authority gate to fail closed', () => {
  const deploy = readFileSync(repositoryFile('ops/deploy-production.sh'), 'utf8');
  for (const flag of [
    'LIVE_TRADING=false',
    'AUTO_TRADING=false',
    'REAL_ORDER_ENABLED=false',
    'PRIVATE_TRADING_API_ALLOWED=false',
    'ORDER_EXECUTION_ENABLED=false',
    'LIVE_TRADING_ACTIVATION_APPROVED=false',
    'SPOT_LIVE_LIMITED_ACTIVATION_APPROVED=false',
    'LIVE_AUTOMATIC_TRADING_ENABLED=false',
    'SPOT_LIVE_CAPABILITY_ALLOWLIST=',
    'SPOT_LIVE_MARKET_ALLOWLIST=',
    'BITGET_LIVE_ORDER_ENABLED=false',
    'UPBIT_LIVE_ORDER_ENABLED=false',
    'KIWOOM_LIVE_ORDER_ENABLED=false',
    'TOSS_LIVE_ORDER_ENABLED=false',
    'executionAuthority=NONE',
  ]) {
    assert.ok(deploy.includes(flag), `missing deploy reset: ${flag}`);
  }
  assert.ok(deploy.includes('bool("ORDER_EXECUTION_ENABLED")'));
  assert.ok(deploy.includes('bool("LIVE_AUTOMATIC_TRADING_ENABLED")'));
  assert.ok(deploy.includes('application_runtime_ready()'));
});

test('spot live providers require exact limited authority plus capability and market allowlists', () => {
  const previous = {
    ORDER_EXECUTION_ENABLED: process.env.ORDER_EXECUTION_ENABLED,
    LIVE_TRADING_ACTIVATION_APPROVED: process.env.LIVE_TRADING_ACTIVATION_APPROVED,
    REAL_ORDER_ENABLED: process.env.REAL_ORDER_ENABLED,
    PRIVATE_TRADING_API_ALLOWED: process.env.PRIVATE_TRADING_API_ALLOWED,
    BITGET_LIVE_ORDER_ENABLED: process.env.BITGET_LIVE_ORDER_ENABLED,
    UPBIT_LIVE_ORDER_ENABLED: process.env.UPBIT_LIVE_ORDER_ENABLED,
    KIWOOM_LIVE_ORDER_ENABLED: process.env.KIWOOM_LIVE_ORDER_ENABLED,
    TOSS_LIVE_ORDER_ENABLED: process.env.TOSS_LIVE_ORDER_ENABLED,
    LIVE_AUTOMATIC_TRADING_ENABLED: process.env.LIVE_AUTOMATIC_TRADING_ENABLED,
    LIVE_TRADING: process.env.LIVE_TRADING,
    AUTO_TRADING: process.env.AUTO_TRADING,
    executionAuthority: process.env.executionAuthority,
    SPOT_LIVE_LIMITED_ACTIVATION_APPROVED: process.env.SPOT_LIVE_LIMITED_ACTIVATION_APPROVED,
    SPOT_LIVE_CAPABILITY_ALLOWLIST: process.env.SPOT_LIVE_CAPABILITY_ALLOWLIST,
    SPOT_LIVE_MARKET_ALLOWLIST: process.env.SPOT_LIVE_MARKET_ALLOWLIST,
  };
  try {
    process.env.ORDER_EXECUTION_ENABLED = 'true';
    process.env.LIVE_TRADING_ACTIVATION_APPROVED = 'true';
    process.env.REAL_ORDER_ENABLED = 'true';
    process.env.PRIVATE_TRADING_API_ALLOWED = 'true';
    process.env.BITGET_LIVE_ORDER_ENABLED = 'true';
    process.env.UPBIT_LIVE_ORDER_ENABLED = 'true';
    process.env.KIWOOM_LIVE_ORDER_ENABLED = 'true';
    process.env.TOSS_LIVE_ORDER_ENABLED = 'true';
    process.env.LIVE_TRADING = 'false';
    process.env.AUTO_TRADING = 'false';
    process.env.SPOT_LIVE_LIMITED_ACTIVATION_APPROVED = 'true';
    process.env.SPOT_LIVE_CAPABILITY_ALLOWLIST = 'BALANCE_READ,POSITION_READ,OPEN_ORDER_READ,ORDER_CREATE,ORDER_CANCEL,ORDER_AMEND';
    process.env.SPOT_LIVE_MARKET_ALLOWLIST = 'KR_STOCK,US_STOCK,CRYPTO_SPOT';
    process.env.executionAuthority = 'MANUAL';
    assert.equal(liveExecutionEnabled('bitget'), false);
    assert.equal(liveExecutionEnabled('upbit'), false);
    assert.equal(liveExecutionEnabled('kiwoom'), false);
    assert.equal(liveExecutionEnabled('toss'), false);

    process.env.LIVE_TRADING = 'true';
    process.env.executionAuthority = 'NONE';
    assert.equal(liveExecutionEnabled('bitget'), false);
    assert.equal(liveExecutionEnabled('upbit'), false);
    assert.equal(liveExecutionEnabled('kiwoom'), false);
    assert.equal(liveExecutionEnabled('toss'), false);

    process.env.executionAuthority = 'SPOT_LIVE_LIMITED';
    assert.equal(liveExecutionEnabled('bitget'), false);
    assert.equal(liveExecutionEnabled('upbit'), true);
    assert.equal(liveExecutionEnabled('kiwoom'), true);
    assert.equal(liveExecutionEnabled('toss'), true);
    assert.equal(automaticLiveExecutionEnabled('bitget'), false);
    assert.equal(automaticLiveExecutionEnabled('upbit'), false);
    assert.equal(automaticLiveExecutionEnabled('kiwoom'), false);
    assert.equal(automaticLiveExecutionEnabled('toss'), false);

    process.env.LIVE_AUTOMATIC_TRADING_ENABLED = 'true';
    process.env.executionAuthority = 'SPOT_LIVE_LIMITED';
    process.env.AUTO_TRADING = 'false';
    assert.equal(automaticLiveExecutionEnabled('bitget'), false);
    assert.equal(automaticLiveExecutionEnabled('upbit'), false);
    assert.equal(automaticLiveExecutionEnabled('kiwoom'), false);
    assert.equal(automaticLiveExecutionEnabled('toss'), false);

    process.env.AUTO_TRADING = 'true';
    assert.equal(automaticLiveExecutionEnabled('bitget'), false);
    assert.equal(automaticLiveExecutionEnabled('upbit'), true);
    assert.equal(automaticLiveExecutionEnabled('kiwoom'), true);
    assert.equal(automaticLiveExecutionEnabled('toss'), true);

    process.env.LIVE_AUTOMATIC_TRADING_ENABLED = 'false';
    process.env.AUTO_TRADING = 'false';
    process.env.executionAuthority = 'SPOT_LIVE_LIMITED';
    assert.equal(liveExecutionEnabled('bitget'), false);
    assert.equal(liveExecutionEnabled('upbit'), true);

    process.env.REAL_ORDER_ENABLED = 'false';
    assert.equal(liveExecutionEnabled('bitget'), false);
    assert.equal(liveExecutionEnabled('upbit'), false);
    assert.equal(liveExecutionEnabled('kiwoom'), false);
    assert.equal(liveExecutionEnabled('toss'), false);

    process.env.REAL_ORDER_ENABLED = 'true';
    process.env.PRIVATE_TRADING_API_ALLOWED = 'false';
    assert.equal(liveExecutionEnabled('bitget'), false);
    assert.equal(liveExecutionEnabled('upbit'), false);
    assert.equal(liveExecutionEnabled('kiwoom'), false);
    assert.equal(liveExecutionEnabled('toss'), false);

    process.env.PRIVATE_TRADING_API_ALLOWED = 'true';
    process.env.LIVE_TRADING_ACTIVATION_APPROVED = 'false';
    assert.equal(liveExecutionEnabled('bitget'), false);
    assert.equal(liveExecutionEnabled('upbit'), false);
    assert.equal(liveExecutionEnabled('kiwoom'), false);
    assert.equal(liveExecutionEnabled('toss'), false);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

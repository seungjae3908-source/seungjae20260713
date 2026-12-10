// 이미 주입된 pm2 env 를 그대로 유지한 채 한 개 키만 바꿔 재시작한다.
// (watchdog 재시작으로 env 가 초기화되는 사고를 피하려고 전체 env 를 명시적으로 전달)
import { execFileSync } from 'node:child_process';

const overrides = JSON.parse(process.argv[2] ?? '{}');
const list = JSON.parse(execFileSync('/usr/bin/pm2', ['jlist'], { encoding: 'utf8' }));
const app = list.find((item) => item.name === 'stock-app');
if (!app) throw new Error('stock-app not found');
const env = { ...process.env, ...(app.pm2_env.env ?? {}), ...overrides };
for (const key of Object.keys(env)) {
  if (env[key] === undefined) delete env[key];
}
execFileSync('/usr/bin/pm2', ['restart', 'stock-app', '--update-env'], { env, stdio: 'inherit' });
const after = JSON.parse(execFileSync('/usr/bin/pm2', ['jlist'], { encoding: 'utf8' }))
  .find((item) => item.name === 'stock-app').pm2_env.env ?? {};
console.log(JSON.stringify({
  paperOnly: after.MEMBER_AUTO_TRADING_PAPER_ONLY_ENABLED,
  live: after.LIVE_TRADING, real: after.REAL_ORDER_ENABLED, auto: after.AUTO_TRADING,
  pilot: after.CRYPTO_AUTO_PILOT_ENABLED, futuresAuthority: after.FUTURES_LIVE_EXECUTION_AUTHORITY,
}));

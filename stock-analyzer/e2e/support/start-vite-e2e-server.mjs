import { spawn } from 'node:child_process';
import path from 'node:path';

const allowedConfigs = new Set([
  'vite.config.ts',
  'vite.research-workspace.config.ts',
]);

const config = process.argv[2] ?? 'vite.config.ts';
const port = Number(process.env.RESEARCH_E2E_PORT ?? 4173);
/**
 * 인증 세션 주입 게이트(READONLY_GATE_STORAGE_STATE)를 쓸 때는 실제 Supabase 설정을 유지해야 한다.
 * 가짜 VITE_SUPABASE_URL 로 덮으면 앱이 세션 저장 키(sb-<ref>-auth-token)를 찾지 못해
 * 모든 보호 라우트가 로그인 게이트로 떨어지고, 세션을 주입해도 "미인증"으로 오판한다.
 * READONLY_GATE_REAL_SUPABASE=1 일 때만 실제 .env 값을 통과시킨다(비밀값은 출력하지 않는다).
 */
const useRealSupabase = process.env.READONLY_GATE_REAL_SUPABASE === '1';
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid isolated E2E port');

if (!allowedConfigs.has(config)) {
  console.error(`Unsupported E2E Vite config: ${config}`);
  process.exit(1);
}

const viteCli = path.join(
  process.cwd(),
  'node_modules', 'vite', 'bin', 'vite.js',
);

const child = spawn(
  process.execPath,
  [viteCli, '--config', config, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
  {
    env: {
      ...process.env,
      ...(useRealSupabase
        ? {}
        : {
            VITE_SUPABASE_URL: `http://127.0.0.1:${port}/__e2e-supabase`,
            VITE_SUPABASE_ANON_KEY: 'e2e-public-anon-key',
          }),
      VITE_PHASE4_E2E: 'true',
      VITE_PHASE5_E2E: 'true',
      VITE_PHASE6_E2E: 'true',
      VITE_PHASE7_E2E: 'true',
      VITE_PHASE8_E2E: 'true',
      VITE_PHASE9_E2E: 'true',
      VITE_PHASE11_E2E: 'true',
      VITE_PHASE12_E2E: 'true',
    },
    stdio: 'inherit',
  },
);

child.once('error', (error) => {
  console.error('Unable to start the E2E Vite server:', error);
  process.exit(1);
});

child.once('exit', (code) => {
  process.exit(code ?? 1);
});

const stop = () => child.kill();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

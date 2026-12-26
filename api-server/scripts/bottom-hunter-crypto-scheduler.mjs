#!/usr/bin/env node
// Bottom Hunter CRYPTO ULTIMATE 스케줄러 래퍼: esbuild 번들 후 실행(.env 로드).
// 공개 조회 전용. 주문 권한 없음(executionAuthority=NONE).
import { build } from 'esbuild';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

async function loadEnv(filePath) {
  try {
    const text = await readFile(filePath, 'utf8');
    for (const line of text.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const index = trimmed.indexOf('=');
      if (index <= 0) continue;
      const key = trimmed.slice(0, index).trim();
      let value = trimmed.slice(index + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch {
    // .env 없으면 환경변수만 사용
  }
}
await loadEnv(path.join(root, '.env'));

const dir = await mkdtemp(path.join(tmpdir(), 'bh-crypto-sched-'));
const outfile = path.join(dir, 'bottom-hunter-crypto-scheduler.mjs');
try {
  await build({
    entryPoints: [path.join(root, 'src/tools/bottom-hunter-crypto-scheduler.ts')],
    outfile, bundle: true, platform: 'node', format: 'esm', target: 'node20',
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    logLevel: 'warning',
  });
  const result = spawnSync(process.execPath, [outfile, ...process.argv.slice(2)], { stdio: 'inherit', env: process.env });
  process.exitCode = result.status ?? 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}

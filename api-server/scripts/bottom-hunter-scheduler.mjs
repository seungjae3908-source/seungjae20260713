#!/usr/bin/env node
/**
 * Bottom Hunter ULTIMATE 2.0 스케줄러 실행기 — src/tools/bottom-hunter-scheduler.ts 를 esbuild 로 번들해 실행한다.
 *
 * 사용 예:
 *   node scripts/bottom-hunter-scheduler.mjs --once
 *   node scripts/bottom-hunter-scheduler.mjs                    # 상주 루프(pm2)
 *   node scripts/bottom-hunter-scheduler.mjs --once --live     # 실제 발송 시도(ENV 플래그 필요)
 *
 * 관찰·알림·집계 전용. 주문 API 를 호출하지 않는다(executionAuthority=NONE).
 */
import { build } from 'esbuild';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const repositoryRoot = path.resolve(root, '..');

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
    // .env 가 없으면 환경변수만 쓴다.
  }
}

await loadEnv(path.join(root, '.env'));
await loadEnv(path.join(repositoryRoot, '.env'));

const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'bottom-hunter-scheduler-'));
const outputFile = path.join(temporaryDirectory, 'bottom-hunter-scheduler.mjs');

try {
  await build({
    entryPoints: [path.join(root, 'src/tools/bottom-hunter-scheduler.ts')],
    outfile: outputFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    logLevel: 'warning',
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
  });
  const result = spawnSync(process.execPath, [outputFile, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: process.env,
  });
  process.exitCode = result.status ?? 1;
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}

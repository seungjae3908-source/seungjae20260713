#!/usr/bin/env node
/**
 * 코인 소셜·뉴스 수집기 실행 래퍼 — src/tools/crypto-social-collect.ts 를 esbuild 로 번들해 실행한다.
 * 주문 API를 호출하지 않는다. 조회·파일 기록만 한다.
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
    // .env 없으면 환경변수만 사용
  }
}

await loadEnv(path.join(root, '.env'));
await loadEnv(path.join(repositoryRoot, '.env'));

const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'crypto-social-collect-'));
const outputFile = path.join(temporaryDirectory, 'crypto-social-collect.mjs');
try {
  await build({
    entryPoints: [path.join(root, 'src/tools/crypto-social-collect.ts')],
    outfile: outputFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    logLevel: 'warning',
  });
  const result = spawnSync(process.execPath, [outputFile, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: process.env,
  });
  process.exitCode = result.status ?? 1;
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}

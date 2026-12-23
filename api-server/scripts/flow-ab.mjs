#!/usr/bin/env node
/**
 * 수급 피처 A/B 실행기 — src/tools/flow-ab.ts 를 esbuild 로 번들해 실행한다(test.mjs 와 같은 방식).
 *
 * 사용 예:
 *   node scripts/ml-train.mjs --symbols KR:005930,KR:000660,US:AAPL --timeframes 1D,1H
 *
 * .env 는 api-server/.env 와 저장소 루트 .env 를 순서대로 읽는다(이미 있는 값은 덮지 않는다).
 * 이 스크립트는 주문 API를 호출하지 않는다. 오직 봉 조회 + 학습 + 기록만 한다.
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

const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'ml-train-'));
const outputFile = path.join(temporaryDirectory, 'ml-train.mjs');

try {
  await build({
    entryPoints: [path.join(root, 'src/tools/flow-ab.ts')],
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

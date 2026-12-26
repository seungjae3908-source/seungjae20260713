// 지정한 TypeScript 테스트 파일을 esbuild 로 번들한 뒤 node --test 로 실행한다.
// api-server 는 test.mjs 에서도 같은 방식(esbuild 번들 → node --test)을 표준으로 쓴다.
// (tsx 는 이 워크스페이스 의존성/lockfile 에 없어 `pnpm exec tsx` 는 CI 에서 실패한다.)
//
// 사용: (api-server 디렉터리에서) node ./scripts/run-ts-test.mjs <test-file> [...]
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const entries = process.argv.slice(2);
if (entries.length === 0) {
  throw new Error('Usage: node ./scripts/run-ts-test.mjs <test-file> [...]');
}

const root = process.cwd();
const repositoryRoot = path.resolve(root, '..');
const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'api-single-ts-test-'));
const outputFiles = [];

try {
  for (const [index, entryPoint] of entries.entries()) {
    const outputFile = path.join(temporaryDirectory, `api-single-${index}.test.cjs`);
    await build({
      entryPoints: [path.resolve(root, entryPoint)],
      outfile: outputFile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      sourcemap: 'inline',
      logLevel: 'warning',
      define: { 'import.meta.env': '{}' },
    });
    outputFiles.push(outputFile);
  }

  const result = spawnSync(process.execPath, ['--test', ...outputFiles], {
    cwd: repositoryRoot,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}

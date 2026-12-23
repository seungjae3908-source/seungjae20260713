import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';

const files = process.argv.slice(2);
if (files.length === 0) process.exit(1);
mkdirSync('.test-dist', { recursive: true });
const outfiles = [];
for (const file of files) {
  const out = `.test-dist/${file.replace(/[\\/]/g, '_').replace(/\.ts$/, '.mjs')}`;
  await build({ entryPoints: [file], bundle: true, platform: 'node', format: 'esm', target: 'node20', outfile: out, packages: 'external', logLevel: 'error' });
  outfiles.push(out);
}
const r = spawnSync(process.execPath, ['--test', ...outfiles], { stdio: 'inherit' });
process.exit(r.status ?? 1);

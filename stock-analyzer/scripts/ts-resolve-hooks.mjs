// Node 22 네이티브 테스트 실행기용 TypeScript 해석/변환 훅.
// 기존 테스트/소스는 번들러(vite·tsx) 해석을 전제로 상대경로 확장자와
// '@/' 별칭을 생략하고, .tsx(JSX)·파라미터 프로퍼티 같은 TypeScript 구문도 쓴다.
// Node 네이티브 실행기는 (1) 확장자 생략 상대경로를 찾지 못하고
// (2) strip-only 모드에서 JSX/파라미터 프로퍼티를 지원하지 않으므로,
// 여기서 번들러와 동일한 해석 규칙과 변환(vite 가 포함한 esbuild)을 적용한다.
// 소스 파일은 수정하지 않는다 — 실행 환경 해석·변환 규칙만 맞춘다.
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformWithEsbuild } from 'vite';

const HOOK_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(HOOK_DIR, '..', 'src');

async function isFile(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

function basePathFor(specifier, parentURL) {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    return path.resolve(path.dirname(fileURLToPath(parentURL)), specifier);
  }
  if (specifier.startsWith('@/')) {
    return path.resolve(SRC_ROOT, specifier.slice(2));
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  const parentURL = context.parentURL;
  const parentIsTs =
    typeof parentURL === 'string' &&
    parentURL.startsWith('file:') &&
    /\.(ts|tsx|mts|cts)$/i.test(parentURL);

  if (parentIsTs) {
    const base = basePathFor(specifier, parentURL);
    if (base) {
      const resolved = await firstExisting([
        base,
        `${base}.ts`,
        `${base}.tsx`,
        path.join(base, 'index.ts'),
        path.join(base, 'index.tsx'),
      ]);
      if (resolved) {
        return { url: pathToFileURL(resolved).href, shortCircuit: true };
      }
    }
  }

  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.startsWith('file:') && /\.(ts|tsx|mts|cts)$/i.test(url)) {
    const filename = fileURLToPath(url);
    const source = await readFile(filename, 'utf8');
    const loader = filename.endsWith('x') ? 'tsx' : 'ts';
    const transformed = await transformWithEsbuild(source, filename, {
      loader,
      jsx: 'automatic',
      sourcemap: 'inline',
    });
    return { format: 'module', source: transformed.code, shortCircuit: true };
  }
  return nextLoad(url, context);
}

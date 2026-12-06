/**
 * P2-UI-API-WIRING-AUDIT — 런타임 라우트 열거 probe (32차).
 *
 * 31차의 정적 리터럴 추출은 /api/health 조차 unmatched 로 만드는 오탐이었다.
 * 여기서는 **실제 express Router 스택을 열거**해 메서드·경로를 얻고, 프론트가
 * 호출하는 '/api/...' 리터럴과 대조한다.
 *
 * - 앱을 listen 하지 않고 라우터 모듈만 import 한다(DB/거래/네트워크 부작용 없음).
 * - app.ts 가 직접 등록하는 경로(/api, /api/healthz, /api/auth/profile)와
 *   별도 마운트(/api/device-trust, /api/admin/agent-hub)는 소스에서 수집한다.
 * - 불일치는 '후보'로만 기록한다. 인증이 필요한 경로는 401/403 으로 정상 동작할 수 있다.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import apiRouter from '../../../api-server/src/routes/index.ts';
import deviceTrustRouter from '../../../api-server/src/features/device-trust/device-trust.route.ts';
import agentHubControlBridge from '../../../api-server/src/routes/agent-hub-control-bridge.ts';

const REPO = '/root/seungjae20260713';
const FRONTEND_SRC = path.join(REPO, 'stock-analyzer/src');

type Collected = { method: string; path: string };

function prefixOfRegexp(layer: any): string {
  const source = String(layer?.regexp?.source ?? '');
  // 예: /^\/trade-automation\/?(?=\/|$)/i  →  '/trade-automation'
  let text = source.replace(/^\^/u, '');
  const cut = text.indexOf('\\/?(?=');
  if (cut >= 0) text = text.slice(0, cut);
  // 정규식 이스케이프(\/, \-, \. 등)를 모두 해제한다.
  text = text.replace(/\\(.)/gu, '$1').replace(/\/+$/u, '');
  return text.startsWith('/') ? text : `/${text}`;
}

function walk(stack: readonly any[], base: string, out: Collected[], depth = 0): void {
  if (depth > 6) return;
  for (const layer of stack) {
    if (layer?.route) {
      const routePath = String(layer.route.path ?? '');
      const full = joinPath(base, routePath);
      const methods: string[] = layer.route.methods ? Object.keys(layer.route.methods) : ['get'];
      for (const method of methods) out.push({ method: method.toUpperCase(), path: full });
      continue;
    }
    const handle = layer?.handle;
    if (handle?.stack) {
      const prefix = prefixOfRegexp(layer);
      walk(handle.stack, joinPath(base, prefix), out, depth + 1);
    }
  }
}

function joinPath(base: string, sub: string): string {
  const b = base.replace(/\/+$/u, '');
  const s = String(sub ?? '').replace(/^\/+/u, '');
  if (!s) return b || '/';
  return `${b}/${s}`;
}

function normalize(routePath: string): string {
  return routePath
    .replace(/\/+$/u, '')
    .replace(/:[A-Za-z_][A-Za-z0-9_]*\??/gu, ':p')
    .replace(/\*/gu, ':p') || '/';
}

function segments(routePath: string): string[] {
  return routePath.split('/').filter(Boolean);
}

function routeMatches(frontendPath: string, backend: readonly { method: string; path: string }[]): Collected[] {
  const target = segments(normalize(frontendPath));
  return backend.filter((row) => {
    const candidate = segments(normalize(row.path));
    if (candidate.length !== target.length) return false;
    return candidate.every((segment, index) => {
      const want = target[index]!;
      return segment === want || segment === ':p' || segment.startsWith(':p');
    });
  });
}

function collectFrontendPaths(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const walkDir = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) { walkDir(abs); continue; }
      if (!/\.(ts|tsx)$/u.test(entry.name) || /\.test\.(ts|tsx)$/u.test(entry.name)) continue;
      const source = fs.readFileSync(abs, 'utf8');
      for (const match of source.matchAll(/['"`](\/api\/[A-Za-z0-9_\-/{}$.:]*)['"`]/gu)) {
        const raw = match[1]!
          .replace(/\$\{[^}]*\}/gu, ':p')
          .replace(/\/+$/u, '');
        const list = found.get(raw) ?? [];
        list.push(path.relative(REPO, abs));
        found.set(raw, list);
      }
    }
  };
  walkDir(FRONTEND_SRC);
  return found;
}

function appDirectRoutes(): Collected[] {
  const source = fs.readFileSync(path.join(REPO, 'api-server/src/app.ts'), 'utf8');
  const out: Collected[] = [];
  for (const match of source.matchAll(/app\.(get|post|put|patch|delete)\(\s*["']([^"']+)["']/gu)) {
    out.push({ method: match[1]!.toUpperCase(), path: match[2]! });
  }
  return out;
}

function main() {
  const collected: Collected[] = [];
  walk((apiRouter as any).stack ?? [], '/api', collected);
  walk((deviceTrustRouter as any).stack ?? [], '/api/device-trust', collected);
  walk((agentHubControlBridge as any).stack ?? [], '/api/admin/agent-hub', collected);
  collected.push(...appDirectRoutes());

  // 중복 제거
  const seen = new Set<string>();
  const routes = collected.filter((row) => {
    const key = `${row.method} ${normalize(row.path)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const frontend = collectFrontendPaths();
  const results = [...frontend.entries()].map(([apiPath, files]) => {
    const hits = routeMatches(apiPath, routes);
    return {
      path: apiPath,
      files: [...new Set(files)].slice(0, 3),
      referenced: files.length,
      matchedMethods: [...new Set(hits.map((hit) => hit.method))].sort(),
      matchedRoutes: [...new Set(hits.map((hit) => `${hit.method} ${hit.path}`))].slice(0, 4),
    };
  });
  const unmatched = results.filter((row) => row.matchedMethods.length === 0);

  const sanity = {
    totalRoutes: routes.length,
    hasApiHealthz: routes.some((row) => row.path === '/api/healthz'),
    hasApiRoot: routes.some((row) => row.path === '/api'),
    hasAuthProfile: routes.some((row) => row.path === '/api/auth/profile'),
    hasTradeAutomationStatus: routes.some((row) => row.path.includes('/trade-automation/status')),
    hasDeviceTrustStatus: routes.some((row) => row.path === '/api/device-trust/status'),
  };

  const output = {
    generatedAtIso: new Date().toISOString(),
    method: 'runtime express router stack enumeration (no listen, no DB)',
    sanity,
    counts: {
      routes: routes.length,
      frontendPaths: results.length,
      matched: results.length - unmatched.length,
      unmatched: unmatched.length,
    },
    unmatched,
    routes: routes.map((row) => `${row.method} ${normalize(row.path)}`).sort(),
  };
  const outPath = path.join(REPO, 'tools/app-audit/out/probe-ui-api-wiring.json');
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify({ sanity, counts: output.counts, unmatched: unmatched.map((row) => row.path) }, null, 2));
}

main();

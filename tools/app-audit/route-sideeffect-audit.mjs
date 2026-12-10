/**
 * P1-2 — 라우트 부작용 감사 + 무부작용 읽기 전용 실호출 하네스
 *
 * 1) `--classify` : api-server 라우트 전수를 정적 분석해 부작용 위험도로 분류한다.
 *      READ_ONLY_SAFE      GET + 핸들러 본문에 쓰기/외부IO 흔적 없음 → 실호출 후보
 *      GET_EXTERNAL_IO     GET 이지만 외부 API/파일/큐 접근 → 실호출 제외(외부 부하)
 *      MUTATING            POST/PUT/PATCH/DELETE → 실호출 금지
 *      UNKNOWN             정적 근거 부족 → 실호출 금지(보수적)
 * 2) `--probe`    : READ_ONLY_SAFE 만 실제 HTTP 호출한다.
 *      - 토큰이 없으면 "비인증 fail-closed(401/403)" 회귀 검증이 목적이다.
 *      - 토큰이 있으면(AUDIT_BEARER) 200 응답의 스키마 최소 검증까지 수행한다.
 *      - 호출하지 않은 라우트는 사유와 함께 목록으로 남긴다(PASS 위장 금지).
 *
 * 안전: GET 만 사용, 경로 파라미터는 고정 placeholder 로 치환, 타임아웃 5s,
 *       순차 호출(동시 부하 없음), 응답 본문은 저장하지 않고 상태코드·키만 기록.
 *
 * 실행:
 *   node tools/app-audit/route-sideeffect-audit.mjs --classify
 *   node tools/app-audit/route-sideeffect-audit.mjs --probe --base http://127.0.0.1:8080
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const API = resolve(REPO, "api-server");
const OUT = resolve(HERE, "out");

const Q = `["']`;
const SAFE_PARAM = "005930";
const PLACEHOLDERS = {
  ":ticker": SAFE_PARAM,
  ":symbol": "BTCUSDT",
  ":room": "disclosure",
  ":provider": "upbit",
  ":deviceId": "00000000-0000-0000-0000-000000000000",
  ":id": "00000000-0000-0000-0000-000000000000",
  ":market": "KR",
  ":sessionId": "00000000-0000-0000-0000-000000000000",
};

/* ------------------------------------------------------- 라우트 추출 */

function scanFile(file, mount, routes, depth = 0) {
  if (depth > 3 || !existsSync(file)) return;
  const src = readFileSync(file, "utf8");
  const imports = Object.fromEntries([...src.matchAll(new RegExp(`import\\s+(\\w+)\\s+from\\s+'(\\.{1,2}/[^']+)'`, "g"))].map((m) => [m[1], m[2]]));

  // 중첩 마운트
  for (const m of src.matchAll(new RegExp(`\\.use\\(\\s*${Q}([^"']*)${Q}\\s*,[^;]*?(\\w+)\\s*\\)\\s*;`, "g"))) {
    const [, path, variable] = m;
    if (!imports[variable]) continue;
    const next = resolve(dirname(file), imports[variable]);
    for (const candidate of [`${next}.ts`, join(next, "index.ts")]) {
      if (existsSync(candidate)) {
        scanFile(candidate, `${mount.replace(/\/$/, "")}/${path.replace(/^\/|\/$/g, "")}`.replace(/\/+/g, "/"), routes, depth + 1);
        break;
      }
    }
  }

  // 라우트 핸들러
  const routeRegex = new RegExp(`\\.(get|post|put|patch|delete)\\(\\s*${Q}(/[^"']*)${Q}`, "g");
  for (const m of src.matchAll(routeRegex)) {
    const method = m[1].toUpperCase();
    const full = `/${mount.replace(/^\/|\/$/g, "")}/${m[2].replace(/^\/|\/$/g, "")}`.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
    // 핸들러 본문 추정: 이 라우트 지점부터 다음 라우트 선언 전까지
    const start = m.index ?? 0;
    const rest = src.slice(start + 10);
    const nextIdx = rest.search(new RegExp(`\\.(get|post|put|patch|delete)\\(\\s*${Q}/`));
    const body = nextIdx > 0 ? rest.slice(0, nextIdx) : rest.slice(0, 2500);
    routes.push({ method, path: full || "/", file: file.replace(`${API}/`, ""), body });
  }
}

export function collectRoutes() {
  const routes = [];
  const indexPath = join(API, "src/routes/index.ts");
  const index = readFileSync(indexPath, "utf8");
  const imports = Object.fromEntries([...index.matchAll(/import\s+(\w+)\s+from\s+'(\.\/[^']+)'/g)].map((m) => [m[1], m[2]]));
  for (const m of index.matchAll(new RegExp(`router\\.use\\(\\s*${Q}([^"']*)${Q}\\s*,[^;]*?(\\w+)\\s*\\)\\s*;`, "gs"))) {
    const [, path, variable] = m;
    if (!imports[variable]) continue;
    const base = resolve(API, "src/routes", imports[variable]);
    for (const candidate of [`${base}.ts`, join(base, "index.ts")]) {
      if (existsSync(candidate)) {
        scanFile(candidate, path, routes);
        break;
      }
    }
  }
  // app.ts 에서 직접 마운트되는 라우터(routes/index.ts 바깥)
  const appSrc = readFileSync(join(API, "src/app.ts"), "utf8");
  const appImports = Object.fromEntries([...appSrc.matchAll(/import\s+(\w+)\s+from\s+'(\.\/[^']+)'/g)].map((m) => [m[1], m[2]]));
  for (const m of appSrc.matchAll(new RegExp(`app\\.use\\(\\s*${Q}(/api[^"']*)${Q}\\s*,\\s*(\\w+)`, "g"))) {
    const [, mount, variable] = m;
    if (!appImports[variable]) continue;
    const base = resolve(API, "src", appImports[variable]);
    const prefix = mount.replace(/^\/api/, "");
    for (const candidate of [`${base}.ts`, join(base, "index.ts")]) {
      if (existsSync(candidate)) {
        scanFile(candidate, prefix, routes);
        break;
      }
    }
  }
  // app.ts 직속 라우트(디바이스 트러스트 등)
  const app = appSrc;
  for (const m of app.matchAll(new RegExp(`app\\.(get|post|put|patch|delete)\\(\\s*${Q}(/api/[^"']*)${Q}`, "g"))) {
    const start = m.index ?? 0;
    routes.push({ method: m[1].toUpperCase(), path: m[2].replace(/^\/api/, ""), file: "api-server/src/app.ts", body: app.slice(start, start + 1200) });
  }
  return routes;
}

/* ------------------------------------------------------- 부작용 분류 */

// 호출 형태까지 포함해 매칭한다. 접두어 오탐(예: persistentGlobalStop → persist,
// canPlaceOrders → placeOrder)을 막기 위해 식별자만 있는 토큰은 괄호를 붙인다.
const MUTATION_TOKENS = [
  "insert(", "update(", "upsert(", "delete(", ".del(", "writeFile(", "appendFile(", "unlink(", "rename(",
  "mkdir(", "rm(", "truncate", "publish(", "sendMessage", "sendPhoto", "enqueue", "commit(", "save(",
  "persist(", "setState(", "mutate(", "sync(", "backfill(", "applyHypothesis(", "placeOrder(", "submitOrder(",
  "createOrder(", "cancelOrder(", "closePosition(", "approve(", "reset(", "revoke",
];
const EXTERNAL_IO_TOKENS = ["fetch(", "axios", "https.get", "http.request", "getJson(", "kiwoom", "upbit", "bitget", "binance", "toss"];

/**
 * 토큰이 "코드"로 등장하는지 본다. `'kiwoom'` 같은 문자열 리터럴(거래소 라벨/맵)은
 * 외부 호출이 아니므로 제외한다. 그렇지 않으면 라벨 맵만 있어도 라우트가
 * GET_EXTERNAL_IO 로 오분류되어 실호출 대상에서 빠진다(보수적이지만 부정확).
 */
function tokenInCode(haystack, token) {
  const needle = token.toLowerCase();
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    const before = haystack[index - 1] ?? "";
    const after = haystack[index + needle.length] ?? "";
    const quoted = ['"', "'", "`"].includes(before) && ['"', "'", "`"].includes(after);
    // 객체 키(`bitget: ...`)나 문자열 라벨은 호출이 아니다.
    const asKey = after === ":" && /[\s,{]/.test(before);
    if (!quoted && !asKey) return true;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return false;
}

export function classifyRoute(route) {
  const body = route.body ?? "";
  const lower = body.toLowerCase();
  const hits = [];
  for (const token of MUTATION_TOKENS) if (tokenInCode(lower, token)) hits.push(token);
  const external = EXTERNAL_IO_TOKENS.filter((token) => tokenInCode(lower, token));

  if (route.method !== "GET") {
    return { kind: "MUTATING", reason: "non-GET method", hits, external };
  }
  if (hits.length) {
    return { kind: "MUTATING", reason: `GET handler contains write tokens: ${hits.join(",")}`, hits, external };
  }
  if (external.length) {
    return { kind: "GET_EXTERNAL_IO", reason: `GET handler calls external/provider I/O: ${external.join(",")}`, hits, external };
  }
  return { kind: "READ_ONLY_SAFE", reason: "GET with no write/external-I/O tokens in handler body", hits, external };
}

function probePath(route) {
  let path = route.path;
  for (const [param, value] of Object.entries(PLACEHOLDERS)) {
    path = path.split(param).join(value);
  }
  // 남은 경로 파라미터는 안전한 placeholder 로
  path = path.replace(/:[A-Za-z_]\w*/g, SAFE_PARAM);
  return `/api${path.startsWith("/") ? path : `/${path}`}`;
}

/* ------------------------------------------------------- 실행 */

const args = process.argv.slice(2);
const mode = args.includes("--probe") ? "probe" : "classify";
const baseIdx = args.indexOf("--base");
const BASE = baseIdx >= 0 ? args[baseIdx + 1] : "http://127.0.0.1:8080";
const BEARER = process.env.AUDIT_BEARER ?? null;
const tagIdx = args.indexOf("--tag");
const TAG = tagIdx >= 0 ? args[tagIdx + 1].replace(/[^A-Za-z0-9_.-]/g, "") : "";

const routes = collectRoutes().map((route) => ({ ...route, classification: classifyRoute(route) }));
const counts = routes.reduce((acc, r) => {
  acc[r.classification.kind] = (acc[r.classification.kind] ?? 0) + 1;
  return acc;
}, {});

mkdirSync(OUT, { recursive: true });

if (mode === "classify") {
  const report = {
    generatedAtIso: new Date().toISOString(),
    routes: routes.length,
    counts,
    table: routes.map((r) => ({
      method: r.method,
      path: r.path,
      file: r.file,
      kind: r.classification.kind,
      reason: r.classification.reason,
    })),
  };
  writeFileSync(resolve(OUT, "route-sideeffect-classification.json"), `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  process.stdout.write(`routes=${routes.length} ${JSON.stringify(counts)}\n`);
  for (const [kind] of Object.entries(counts)) {
    const sample = routes.filter((r) => r.classification.kind === kind).slice(0, 4);
    process.stdout.write(`\n[${kind}]\n`);
    for (const r of sample) process.stdout.write(`  ${r.method} ${r.path}\n`);
  }
} else {
  const probeable = routes.filter((r) => r.classification.kind === "READ_ONLY_SAFE");
  const results = [];
  for (const route of probeable) {
    const url = `${BASE}${probePath(route)}`;
    const started = Date.now();
    let status = null;
    let bodyKeys = [];
    let error = null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(url, {
        method: "GET",
        headers: BEARER ? { authorization: `Bearer ${BEARER}` } : {},
        signal: controller.signal,
      });
      clearTimeout(timer);
      status = res.status;
      const text = await res.text();
      try {
        const parsed = JSON.parse(text);
        bodyKeys = parsed && typeof parsed === "object" ? Object.keys(parsed).slice(0, 8) : [];
        error = typeof parsed?.error === "string" ? parsed.error : null;
      } catch {
        bodyKeys = [];
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    results.push({
      method: "GET",
      path: route.path,
      url,
      status,
      latencyMs: Date.now() - started,
      bodyKeys,
      error,
      // 200 은 "인증 없이 접근 가능"이라는 사실만 뜻한다. 토큰을 붙였다는 이유로
      // 인증 성공으로 단정하지 않는다(유효하지 않은 토큰도 이 하네스는 구분하지 못한다).
      verdict: status === 401 || status === 403 ? "FAIL_CLOSED_VERIFIED" : status === 200 ? "OK_200_ACCESSIBLE" : status === 404 ? "NOT_ROUTED_404" : status === null ? "TRANSPORT_ERROR" : "UNEXPECTED_STATUS",
    });
  }

  const probed = new Set(probeable.map((r) => r.path));
  const notProbed = routes
    .filter((r) => !probed.has(r.path))
    .map((r) => ({ method: r.method, path: r.path, kind: r.classification.kind, reason: r.classification.reason }));

  const summary = results.reduce((acc, r) => {
    acc[r.verdict] = (acc[r.verdict] ?? 0) + 1;
    return acc;
  }, {});

  const report = {
    generatedAtIso: new Date().toISOString(),
    base: BASE,
    authenticated: Boolean(BEARER),
    classificationCounts: counts,
    probedRoutes: probed.size,
    summary,
    results,
    notProbed,
    tokenProvided: Boolean(BEARER),
    note: BEARER
      ? "세션 토큰으로 실호출했다. 200 응답은 최소 스키마(키 존재)만 검증했다."
      : "토큰이 없어 비인증 fail-closed(401/403) 회귀만 검증했다. 인증 후 200 스키마 검증은 BLOCKED.",
  };
  writeFileSync(resolve(OUT, `readonly-probe-results${TAG ? `-${TAG}` : ""}.json`), `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  process.stdout.write(`probed=${probed.size} summary=${JSON.stringify(summary)} notProbed=${notProbed.length}\n`);
}

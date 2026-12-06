#!/usr/bin/env node
/**
 * ai-skill-agent.mjs — 공용 스킬 + 읽기 전용 도구 루프(tool-use)를 무료 AI에 붙인다.
 *
 * ai-skill-cli.mjs 는 단발 질의지만, 이 에이전트는 최대 N스텝 동안
 * 파일 읽기 / 디렉터리 목록 / rg 검색 / node --test / node --check 를 스스로 호출한다.
 *
 * 안전 경계 (레포 규칙):
 *   - 쓰기 도구 없음. 파일 생성·수정·삭제 불가.
 *   - 명령은 셸 문자열이 아니라 인자 배열로만 실행 (주입 불가).
 *   - 실행 허용: `node --test <repo 내 test 파일>`, `node --check <repo 내 js/mjs>`
 *   - 경로는 repo 루트 밖으로 나갈 수 없고, .env/.git/node_modules 접근 금지.
 *   - 유료 모델 폴백 없음. 무료 승인 모델 allowlist 밖이면 fail-closed.
 *   - 무료 쿼터 게이트 1회 확인 후 세션 전체가 1회 패스로 간주된다(스텝당 1요청).
 *   - 기본은 dry-run. --live 필요.
 *
 * usage:
 *   node tools/ai-skill-agent.mjs doctor
 *   node tools/ai-skill-agent.mjs run --skill signal-search --provider groq \
 *        --task "tests/signal-direction-contract-v1.test.js 를 읽고 실행해 요약" [--live] [--max-steps 4]
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  aiIntervalMinutesV1,
  decideFreeAiRunV1,
  readFreeAiQuotaGateV1,
  recordFreeAiOutcomeV1,
  writeFreeAiQuotaGateV1,
} from '../research-production/src/free-ai-quota-gate-v1.mjs';
import {
  APPROVED_FREE_GEMINI_MODELS,
  APPROVED_FREE_GROQ_MODELS,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GROQ_MODEL,
} from '../research-production/src/research-dual-ai-model-policy-v1.mjs';

const REPO_ROOT = resolve(process.cwd());
const BUCKETS_PATH = process.env.SKILL_BUCKETS || join(homedir(), '.agents', 'skill-buckets.json');
const SKILL_ROOTS = [join(homedir(), '.agents', 'skills'), join(REPO_ROOT, '.agents', 'skills')];
const ENV_FILE = process.env.RESEARCH_ENV_FILE || resolve('api-server/.env');
const STATE_DIR = process.env.SKILL_CLI_STATE || resolve('data/skill-cli');
const LEDGER = join(STATE_DIR, 'agent-ledger.jsonl');
const DENY_SEGMENTS = new Set(['.git', 'node_modules', '.env']);
const MAX_OUTPUT = 4000;
const RATE_LIMIT_PATTERN = /RATE_LIMITED|HTTP_429|RESOURCE_EXHAUSTED|QUOTA_EXCEEDED/u;

const EXIT = Object.freeze({ OK: 0, USAGE: 2, NOT_SHARED: 3, MODEL: 4, UPSTREAM: 5, QUOTA: 6, CONFIG: 7 });

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List files in a repository directory (relative path).',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file inside the repository. Returns up to 6000 chars.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Search repository text with ripgrep. Returns matching lines (max 40).',
      parameters: {
        type: 'object',
        properties: { pattern: { type: 'string' }, path: { type: 'string' } },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_node_test',
      description: 'Run `node --test <file>` for a test file inside the repository.',
      parameters: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_node_check',
      description: 'Run `node --check <file>` syntax check for a .js/.mjs/.cjs file.',
      parameters: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
    },
  },
];

function fail(code, message, extra = {}) {
  process.stderr.write(`${JSON.stringify({ ok: false, code, message, ...extra })}\n`);
  process.exit(code);
}

function redact(value) {
  return String(value ?? '')
    .replace(/(?:sk-|gsk_)[A-Za-z0-9_-]{10,}/gu, '[REDACTED]')
    .replace(/bearer\s+\S+/giu, 'Bearer [REDACTED]')
    .replace(/(?:api[_ -]?key|secret|password)\s*[:=]\s*\S+/giu, '$1=[REDACTED]');
}

function sha256(value) { return createHash('sha256').update(value).digest('hex'); }

function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/u, '');
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (key) out[key] = value;
  }
  return out;
}

function loadEnv() { return existsSync(ENV_FILE) ? parseEnvFile(readFileSync(ENV_FILE, 'utf8')) : {}; }

function safeRepoPath(raw, { mustExist = true } = {}) {
  const target = resolve(REPO_ROOT, String(raw ?? ''));
  const rel = relative(REPO_ROOT, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('PATH_OUTSIDE_REPO');
  const segments = rel.split(/[\\/]/u);
  if (segments.some((segment) => DENY_SEGMENTS.has(segment) || segment.startsWith('.env'))) throw new Error('PATH_DENIED');
  if (mustExist && !existsSync(target)) throw new Error('PATH_NOT_FOUND');
  return { abs: target, rel };
}

function toolListDir(args) {
  const { abs } = safeRepoPath(args.path);
  if (!statSync(abs).isDirectory()) throw new Error('NOT_A_DIRECTORY');
  return readdirSync(abs, { withFileTypes: true })
    .slice(0, 200)
    .map((entry) => `${entry.isDirectory() ? 'dir ' : 'file'} ${entry.name}`)
    .join('\n');
}

function toolReadFile(args) {
  const { abs } = safeRepoPath(args.path);
  if (!statSync(abs).isFile()) throw new Error('NOT_A_FILE');
  const text = readFileSync(abs, 'utf8');
  return text.length > 6000 ? `${text.slice(0, 6000)}\n...[truncated]` : text;
}

function toolGrep(args) {
  const pattern = String(args.pattern ?? '');
  if (!pattern || pattern.length > 200) throw new Error('INVALID_PATTERN');
  const { abs } = safeRepoPath(args.path ?? '.', { mustExist: false });
  const result = spawnSync('rg', ['-n', '--max-count', '40', '--glob', '!node_modules', pattern, abs], {
    encoding: 'utf8', timeout: 20_000, maxBuffer: 2 * 1024 * 1024,
  });
  if (result.error) throw new Error(`RG_FAILED: ${result.error.message}`);
  const out = `${result.stdout ?? ''}`.trim();
  return out || '(no matches)';
}

function toolRunNodeTest(args) {
  const { abs, rel } = safeRepoPath(args.file);
  if (!/(^|\/)(tests?|__tests__)\/.*\.(test|spec)\.[cm]?[jt]s$/u.test(rel)) throw new Error('TEST_PATH_NOT_ALLOWED');
  const result = spawnSync(process.execPath, ['--test', abs], { encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024, cwd: REPO_ROOT });
  if (result.error) throw new Error(`TEST_SPAWN_FAILED: ${result.error.message}`);
  return `exit=${result.status}\n${(`${result.stdout ?? ''}${result.stderr ?? ''}`).slice(-MAX_OUTPUT)}`;
}

function toolRunNodeCheck(args) {
  const { abs, rel } = safeRepoPath(args.file);
  if (!/\.[cm]?js$/u.test(rel)) throw new Error('CHECK_PATH_NOT_ALLOWED');
  const result = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024, cwd: REPO_ROOT });
  if (result.error) throw new Error(`CHECK_SPAWN_FAILED: ${result.error.message}`);
  return `exit=${result.status}\n${(`${result.stdout ?? ''}${result.stderr ?? ''}`).slice(-MAX_OUTPUT)}`;
}

const HANDLERS = {
  list_dir: toolListDir,
  read_file: toolReadFile,
  grep: toolGrep,
  run_node_test: toolRunNodeTest,
  run_node_check: toolRunNodeCheck,
};

function readBuckets() {
  if (!existsSync(BUCKETS_PATH)) fail(EXIT.CONFIG, 'skill_buckets_missing', { path: BUCKETS_PATH });
  const parsed = JSON.parse(readFileSync(BUCKETS_PATH, 'utf8'));
  return { shared: Array.isArray(parsed?.shared) ? parsed.shared : [] };
}

function resolveSkill(name) {
  for (const root of SKILL_ROOTS) {
    const file = join(root, name, 'SKILL.md');
    if (existsSync(file)) return { name, file, text: readFileSync(file, 'utf8') };
  }
  return null;
}

function pickProvider(flags, env) {
  const provider = String(flags.provider ?? 'groq').toLowerCase();
  if (provider !== 'groq' && provider !== 'gemini') fail(EXIT.USAGE, 'provider_must_be_groq_or_gemini');
  const approved = provider === 'groq' ? APPROVED_FREE_GROQ_MODELS : APPROVED_FREE_GEMINI_MODELS;
  const model = provider === 'groq' ? (env.GROQ_MODEL || DEFAULT_GROQ_MODEL) : (env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL);
  if (!approved.includes(model)) fail(EXIT.MODEL, 'model_not_in_free_allowlist', { provider, model, approved });
  const endpoint = provider === 'groq'
    ? (env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1/chat/completions')
    : (env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  const apiKey = provider === 'groq' ? env.GROQ_API_KEY : env.GEMINI_API_KEY;
  return { provider, model, endpoint, apiKey };
}

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[key] = true;
    else { flags[key] = next; i += 1; }
  }
  return flags;
}

function cmdDoctor() {
  const buckets = readBuckets();
  const env = loadEnv();
  const rows = buckets.shared.map((name) => {
    const skill = resolveSkill(name);
    return { name, found: Boolean(skill), path: skill?.file ?? null };
  });
  const missing = rows.filter((row) => !row.found).map((row) => row.name);
  process.stdout.write(`${JSON.stringify({
    ok: missing.length === 0,
    repoRoot: REPO_ROOT,
    keys: { gemini: Boolean(env.GEMINI_API_KEY), groq: Boolean(env.GROQ_API_KEY) },
    tools: Object.keys(HANDLERS),
    writeTools: [],
    shared: rows,
    missing,
    paidFallback: false,
  }, null, 2)}\n`);
  if (missing.length) process.exitCode = EXIT.CONFIG;
}

async function callModel({ endpoint, apiKey, payload }) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: response.status, ok: response.ok, text, parsed };
}

async function cmdRun(flags) {
  const skillName = String(flags.skill ?? '');
  const task = String(flags.task ?? '').trim();
  if (!skillName || !task) fail(EXIT.USAGE, 'missing_skill_or_task');

  const buckets = readBuckets();
  if (!buckets.shared.includes(skillName)) fail(EXIT.NOT_SHARED, 'skill_not_in_shared_bucket', { skill: skillName });
  const skill = resolveSkill(skillName);
  if (!skill) fail(EXIT.CONFIG, 'skill_not_found', { skill: skillName });

  const env = loadEnv();
  const { provider, model, endpoint, apiKey } = pickProvider(flags, env);
  const live = Boolean(flags.live);
  const maxSteps = Math.min(Math.max(Number(flags['max-steps'] ?? 4) || 4, 1), 8);
  const sessionSha = sha256(`${skill.text}\n${task}`);

  const system = [
    'You are a read-only research agent for a quantitative research lab.',
    'Follow the SKILL instructions below exactly.',
    'You may call tools to inspect the repository and run tests. You cannot write files or run arbitrary commands.',
    'Never fabricate data. If evidence is missing, answer INSUFFICIENT and name what is missing.',
    'When done, give a short final answer with: what you checked, exact command results, and a verdict.',
    '',
    skill.text,
  ].join('\n');

  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: task },
  ];

  if (!live) {
    process.stdout.write(`${JSON.stringify({
      ok: true, mode: 'dry-run', provider, model, endpoint, skill: skillName,
      tools: Object.keys(HANDLERS), maxSteps, sessionSha256: sessionSha,
      note: 'no request sent; pass --live to run the tool loop',
    }, null, 2)}\n`);
    return;
  }

  if (!apiKey) fail(EXIT.CONFIG, 'api_key_missing', { provider, envFile: ENV_FILE });

  const nowMs = Date.now();
  const gate = await readFreeAiQuotaGateV1(STATE_DIR, provider);
  const decision = decideFreeAiRunV1({ gate, nowMs, researchCodeSha: sessionSha, intervalMinutes: aiIntervalMinutesV1(process.env) });
  if (!decision.run) {
    fail(EXIT.QUOTA, 'free_quota_interval_not_due', {
      reason: decision.reason,
      nextAiAt: decision.nextAiAt ? new Date(decision.nextAiAt).toISOString() : null,
    });
  }

  const trace = [];
  let rateLimited = false;
  let final = null;
  let step = 0;

  while (step < maxSteps) {
    step += 1;
    const result = await callModel({
      endpoint, apiKey,
      payload: { model, temperature: 0.1, max_tokens: 800, messages, tools: TOOLS, tool_choice: 'auto' },
    });
    if (result.status === 429 || RATE_LIMIT_PATTERN.test(result.text)) rateLimited = true;
    if (!result.ok || !result.parsed) {
      trace.push({ step, error: `HTTP_${result.status}`, body: redact(result.text).slice(0, 300) });
      break;
    }

    const message = result.parsed?.choices?.[0]?.message ?? null;
    if (!message) { trace.push({ step, error: 'NO_MESSAGE' }); break; }

    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (toolCalls.length === 0) {
      final = String(message.content ?? '').trim();
      trace.push({ step, action: 'final', chars: final.length });
      break;
    }

    messages.push({ role: 'assistant', content: message.content ?? '', tool_calls: toolCalls });
    for (const call of toolCalls) {
      const name = call?.function?.name;
      let args = {};
      try { args = JSON.parse(call?.function?.arguments ?? '{}'); } catch { args = {}; }
      let observation;
      try {
        const handler = HANDLERS[name];
        if (!handler) throw new Error('UNKNOWN_TOOL');
        observation = handler(args);
      } catch (error) {
        observation = `TOOL_ERROR: ${String(error?.message ?? error)}`;
      }
      trace.push({ step, tool: name, args: redact(JSON.stringify(args)).slice(0, 300), resultHead: redact(observation).slice(0, 200) });
      messages.push({ role: 'tool', tool_call_id: call.id, content: redact(observation).slice(0, MAX_OUTPUT) });
    }
  }

  await writeFreeAiQuotaGateV1(STATE_DIR, recordFreeAiOutcomeV1({
    gate, nowMs, researchCodeSha: sessionSha, provider, rateLimited,
  }), provider);

  mkdirSync(dirname(LEDGER), { recursive: true, mode: 0o700 });
  appendFileSync(LEDGER, `${JSON.stringify({
    ts: new Date(nowMs).toISOString(),
    provider, model, skill: skillName,
    sessionSha256: sessionSha,
    taskSha256: sha256(task),
    steps: step,
    toolCalls: trace.filter((row) => row.tool).length,
    tools: trace.filter((row) => row.tool).map((row) => row.tool),
    status: final ? 'OK' : 'FAILED',
    rateLimited,
    finalChars: final ? final.length : 0,
    final: final ? redact(final).slice(0, 4000) : null,
  })}\n`);

  const out = {
    ok: Boolean(final), mode: 'live', provider, model, skill: skillName,
    steps: step, maxSteps, trace, final: final ? redact(final) : null, rateLimited,
    paidFallback: false,
  };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  if (!final) process.exitCode = rateLimited ? EXIT.QUOTA : EXIT.UPSTREAM;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseArgs(rest);
  if (!command || command === 'help' || flags.help) {
    process.stdout.write([
      'usage:',
      '  node tools/ai-skill-agent.mjs doctor',
      '  node tools/ai-skill-agent.mjs run --skill <name> --provider groq|gemini --task "..." [--live] [--max-steps 4]',
      '',
    ].join('\n'));
    return;
  }
  if (command === 'doctor') return cmdDoctor();
  if (command === 'run') return cmdRun(flags);
  return fail(EXIT.USAGE, 'unknown_command', { command });
}

main().catch((error) => fail(EXIT.UPSTREAM, 'unhandled_error', { detail: redact(error?.message ?? error) }));

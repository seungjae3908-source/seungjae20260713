#!/usr/bin/env node
/**
 * ai-skill-cli.mjs — 공용 스킬(SKILL.md)을 무료 AI API에 주입해 단발 질의하는 읽기 전용 CLI.
 *
 * 왜 필요한가:
 *   Gemini CLI는 ~/.agents/skills 를 읽지만, Groq는 채팅 완성 API만 제공하고
 *   스킬을 읽는 에이전트 루프가 없다. 그래서 "공용 스킬"을 Groq에서도 쓰려면
 *   스킬 본문을 시스템 프롬프트로 주입하는 얇은 CLI가 필요하다.
 *
 * 안전 원칙 (레포 규칙 준수):
 *   - research-only / advisory-only. 주문·실거래 권한 없음.
 *   - 유료 모델 폴백 없음. 무료 승인 모델 allowlist 밖이면 fail-closed.
 *   - 무료 쿼터 게이트(free-ai-quota-gate-v1)를 그대로 사용: 인터벌당 1회, 429 시 백오프.
 *   - 비밀값(api key)은 절대 출력·기록하지 않는다.
 *   - 기본값은 dry-run. --live 를 명시해야 실제 호출한다.
 *
 * usage:
 *   node tools/ai-skill-cli.mjs doctor
 *   node tools/ai-skill-cli.mjs list [--json]
 *   node tools/ai-skill-cli.mjs show <skill>
 *   node tools/ai-skill-cli.mjs ask --skill four-market-research \
 *        --provider groq|gemini --question "..." [--live] [--json]
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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

const BUCKETS_PATH = process.env.SKILL_BUCKETS || join(homedir(), '.agents', 'skill-buckets.json');
const SKILL_ROOTS = [
  join(homedir(), '.agents', 'skills'),
  join(process.cwd(), '.agents', 'skills'),
];
const ENV_FILE = process.env.RESEARCH_ENV_FILE || resolve('api-server/.env');
const STATE_DIR = process.env.SKILL_CLI_STATE || resolve('data/skill-cli');
const LEDGER = join(STATE_DIR, 'ledger.jsonl');
const MAX_SKILL_BYTES = 64 * 1024;
const RATE_LIMIT_PATTERN = /RATE_LIMITED|HTTP_429|RESOURCE_EXHAUSTED|QUOTA_EXCEEDED/u;

const EXIT = Object.freeze({
  OK: 0, USAGE: 2, NOT_SHARED: 3, MODEL_NOT_APPROVED: 4,
  UPSTREAM: 5, QUOTA: 6, CONFIG: 7,
});

function fail(code, message, extra = {}) {
  process.stderr.write(`${JSON.stringify({ ok: false, code, message, ...extra })}\n`);
  process.exit(code);
}

function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/u, '');
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

function loadEnv() {
  if (!existsSync(ENV_FILE)) return {};
  return parseEnvFile(readFileSync(ENV_FILE, 'utf8'));
}

function redact(value) {
  return String(value ?? '')
    .replace(/(?:sk-|gsk_)[A-Za-z0-9_-]{10,}/gu, '[REDACTED]')
    .replace(/bearer\s+\S+/giu, 'Bearer [REDACTED]')
    .replace(/(?:api[_ -]?key|secret|password)\s*[:=]\s*\S+/giu, '$1=[REDACTED]');
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function readBuckets() {
  if (!existsSync(BUCKETS_PATH)) fail(EXIT.CONFIG, 'skill_buckets_missing', { path: BUCKETS_PATH });
  let parsed;
  try { parsed = JSON.parse(readFileSync(BUCKETS_PATH, 'utf8')); }
  catch (error) { fail(EXIT.CONFIG, 'skill_buckets_invalid_json', { path: BUCKETS_PATH, detail: String(error.message) }); }
  const shared = Array.isArray(parsed?.shared) ? parsed.shared : [];
  const gooseOnly = Array.isArray(parsed?.goose_only) ? parsed.goose_only : [];
  return { shared, gooseOnly };
}

function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text);
  if (!match) return { name: null, description: null };
  const fields = {};
  for (const line of match[1].split('\n')) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/u.exec(line.trim());
    if (m) fields[m[1]] = m[2];
  }
  return { name: fields.name ?? null, description: fields.description ?? null };
}

function resolveSkill(name) {
  for (const root of SKILL_ROOTS) {
    const file = join(root, name, 'SKILL.md');
    if (existsSync(file)) {
      const text = readFileSync(file, 'utf8');
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > MAX_SKILL_BYTES) fail(EXIT.CONFIG, 'skill_too_large', { name, bytes, limit: MAX_SKILL_BYTES });
      return { name, file, text, bytes, ...parseFrontmatter(text) };
    }
  }
  return null;
}

function assertShared(name, shared) {
  if (!shared.includes(name)) {
    fail(EXIT.NOT_SHARED, 'skill_not_in_shared_bucket', { name, hint: 'shared 버킷에 있는 스킬만 AI에 주입한다' });
  }
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) flags[key] = true;
      else { flags[key] = next; i += 1; }
    } else positional.push(token);
  }
  return { flags, positional };
}

function cmdDoctor() {
  const buckets = readBuckets();
  const env = loadEnv();
  const rows = buckets.shared.map((name) => {
    const skill = resolveSkill(name);
    return { name, found: Boolean(skill), path: skill?.file ?? null, bytes: skill?.bytes ?? 0 };
  });
  const missing = rows.filter((row) => !row.found).map((row) => row.name);
  const out = {
    ok: missing.length === 0,
    bucketsPath: BUCKETS_PATH,
    envFile: ENV_FILE,
    keys: {
      gemini: Boolean(env.GEMINI_API_KEY),
      groq: Boolean(env.GROQ_API_KEY),
    },
    models: {
      gemini: env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
      groq: env.GROQ_MODEL || DEFAULT_GROQ_MODEL,
      approved: { gemini: APPROVED_FREE_GEMINI_MODELS, groq: APPROVED_FREE_GROQ_MODELS },
    },
    shared: rows,
    missing,
    stateDir: STATE_DIR,
    paidFallback: false,
  };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  if (missing.length > 0) process.exitCode = EXIT.CONFIG;
}

function cmdList(flags) {
  const buckets = readBuckets();
  const rows = buckets.shared.map((name) => {
    const skill = resolveSkill(name);
    return { name, description: skill?.description ?? null, found: Boolean(skill) };
  });
  if (flags.json) process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  else for (const row of rows) process.stdout.write(`${row.found ? '✓' : '✗'} ${row.name} — ${row.description ?? '(no description)'}\n`);
}

function cmdShow(positional) {
  const name = positional[0];
  if (!name) fail(EXIT.USAGE, 'usage: show <skill>');
  const buckets = readBuckets();
  assertShared(name, buckets.shared);
  const skill = resolveSkill(name);
  if (!skill) fail(EXIT.CONFIG, 'skill_not_found', { name });
  process.stdout.write(skill.text.endsWith('\n') ? skill.text : `${skill.text}\n`);
}

function pickProvider(flags, env) {
  const provider = String(flags.provider ?? 'groq').toLowerCase();
  if (provider !== 'groq' && provider !== 'gemini') {
    fail(EXIT.USAGE, 'provider_must_be_groq_or_gemini', { provider });
  }
  const approved = provider === 'groq' ? APPROVED_FREE_GROQ_MODELS : APPROVED_FREE_GEMINI_MODELS;
  const model = provider === 'groq'
    ? (env.GROQ_MODEL || DEFAULT_GROQ_MODEL)
    : (env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL);
  if (!approved.includes(model)) {
    fail(EXIT.MODEL_NOT_APPROVED, 'model_not_in_free_allowlist', { provider, model, approved });
  }
  const endpoint = provider === 'groq'
    ? (env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1/chat/completions')
    : (env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  const apiKey = provider === 'groq' ? env.GROQ_API_KEY : env.GEMINI_API_KEY;
  return { provider, model, endpoint, apiKey };
}

/** 무료 모델 1회 호출(쿼터 게이트 포함). ask/route 공용. */
async function callFreeModel({ provider, model, endpoint, apiKey, payload, researchCodeSha }) {
  if (!apiKey) fail(EXIT.CONFIG, 'api_key_missing', { provider, envFile: ENV_FILE });
  const nowMs = Date.now();
  const gate = await readFreeAiQuotaGateV1(STATE_DIR, provider);
  const decision = decideFreeAiRunV1({ gate, nowMs, researchCodeSha, intervalMinutes: aiIntervalMinutesV1(process.env) });
  if (!decision.run) {
    fail(EXIT.QUOTA, 'free_quota_interval_not_due', {
      reason: decision.reason,
      nextAiAt: decision.nextAiAt ? new Date(decision.nextAiAt).toISOString() : null,
    });
  }
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    await writeFreeAiQuotaGateV1(STATE_DIR, recordFreeAiOutcomeV1({ gate, nowMs, researchCodeSha, provider, rateLimited: false }), provider);
    fail(EXIT.UPSTREAM, 'network_error', { detail: String(error?.message ?? error).slice(0, 120) });
  }
  const raw = await response.text();
  const rateLimited = response.status === 429 || RATE_LIMIT_PATTERN.test(raw);
  return { response, raw, rateLimited, nowMs };
}

async function cmdAsk(positional, flags) {
  const skillName = String(flags.skill ?? '');
  if (!skillName) fail(EXIT.USAGE, 'missing_skill', { usage: 'ask --skill <name> --question "..."' });
  const question = String(flags.question ?? positional.join(' ')).trim();
  if (!question) fail(EXIT.USAGE, 'missing_question');

  const buckets = readBuckets();
  assertShared(skillName, buckets.shared);
  const skill = resolveSkill(skillName);
  if (!skill) fail(EXIT.CONFIG, 'skill_not_found', { name: skillName });

  const env = loadEnv();
  const { provider, model, endpoint, apiKey } = pickProvider(flags, env);
  const live = Boolean(flags.live);
  const maxTokens = Number(flags['max-tokens'] ?? 1200);

  const system = [
    'You are a research assistant for a quantitative research lab.',
    'Follow the SKILL instructions below exactly.',
    'Never fabricate data: if evidence is missing, say "INSUFFICIENT" and what is missing.',
    'Analysis and methodology only. You have no order, account, or deployment authority.',
    '',
    skill.text,
  ].join('\n');

  const payload = {
    model,
    temperature: 0.2,
    max_tokens: Number.isSafeInteger(maxTokens) && maxTokens > 0 ? maxTokens : 1200,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: question },
    ],
  };

  const summary = {
    ok: true,
    mode: live ? 'live' : 'dry-run',
    provider,
    model,
    endpoint,
    skill: skillName,
    skillBytes: skill.bytes,
    skillSha256: sha256(skill.text),
    questionChars: question.length,
    paidFallback: false,
  };

  if (!live) {
    process.stdout.write(`${JSON.stringify({ ...summary, note: 'no request sent; pass --live to call the API' }, null, 2)}\n`);
    return;
  }

  const { response, raw, rateLimited, nowMs } = await callFreeModel({
    provider, model, endpoint, apiKey, payload, researchCodeSha: summary.skillSha256,
  });
  await writeFreeAiQuotaGateV1(STATE_DIR, recordFreeAiOutcomeV1({ gate, nowMs, researchCodeSha, provider, rateLimited }), provider);

  let content = null;
  let parseError = null;
  try {
    const parsed = JSON.parse(raw);
    content = parsed?.choices?.[0]?.message?.content ?? null;
    if (!content || !String(content).trim()) { parseError = 'no_choices_content'; content = null; }
  } catch {
    parseError = 'response_not_json';
  }

  mkdirSync(dirname(LEDGER), { recursive: true, mode: 0o700 });
  appendFileSync(LEDGER, `${JSON.stringify({
    ts: new Date(nowMs).toISOString(),
    provider, model, skill: skillName,
    skillSha256: summary.skillSha256,
    questionSha256: sha256(question),
    httpStatus: response.status,
    rateLimited,
    status: response.ok && content ? 'OK' : 'FAILED',
    parseError,
    responseChars: content ? content.length : 0,
    response: content ? redact(content).slice(0, 4000) : null,
  })}\n`);

  if (!response.ok || !content) {
    fail(EXIT.UPSTREAM, 'upstream_failed', {
      httpStatus: response.status,
      rateLimited,
      parseError,
      body: redact(raw).slice(0, 400),
    });
  }

  if (flags.json) process.stdout.write(`${JSON.stringify({ ...summary, httpStatus: response.status, content: redact(content) }, null, 2)}\n`);
  else process.stdout.write(`${redact(content)}\n`);
}

/**
 * 모델 응답(JSON) → {요청번호: 스킬명|'none'}.
 * 코드펜스·설명문이 섞여도 첫 JSON 객체를 읽는다(모델이 지시를 어겨도 평가는 진행).
 */
export function parseRouteResponse(content, ids = []) {
  const text = String(content ?? '');
  const cleaned = text.replace(/```[a-zA-Z]*\n?/gu, '').replace(/```/gu, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed;
  try { parsed = JSON.parse(cleaned.slice(start, end + 1)); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const out = {};
  for (const id of ids) {
    const value = parsed[String(id)] ?? parsed[Number(id)] ?? null;
    out[String(id)] = value === null ? null : String(value).trim().toLowerCase();
  }
  return out;
}

/**
 * 라우팅 채점. expect 는 스킬명 또는 'none'.
 * - hit: 기대 스킬을 골랐다
 * - falsePositive: 기대와 다른 스킬을 골랐다(근접 오답)
 * - missed: 아무 스킬도 고르지 않았다('none')
 */
export function gradeRoute(evals = [], predictions = {}) {
  const rows = evals.map((item, index) => {
    const id = String(item?.id ?? index + 1);
    const expect = item?.expect === null || item?.expect === undefined ? 'none' : String(item.expect).toLowerCase();
    const got = predictions?.[id] ?? null;
    return { id, query: item?.query ?? '', expect, got, ok: got === expect };
  });
  // 기대에 없던 스킬을 골랐어도(근접 오답) 그 스킬의 false positive 로 집계한다.
  const skills = [...new Set(rows.flatMap((row) => [row.expect, row.got]).filter((name) => name && name !== 'none'))];
  const perSkill = skills.map((name) => ({
    skill: name,
    positives: rows.filter((row) => row.expect === name).length,
    hit: rows.filter((row) => row.expect === name && row.got === name).length,
    missed: rows.filter((row) => row.expect === name && row.got !== name).length,
    falsePositive: rows.filter((row) => row.expect !== name && row.got === name).length,
  }));
  const correct = rows.filter((row) => row.ok).length;
  return {
    total: rows.length,
    correct,
    accuracy: rows.length > 0 ? Number((correct / rows.length).toFixed(3)) : 0,
    negatives: rows.filter((row) => row.expect === 'none').length,
    negativeFalsePositive: rows.filter((row) => row.expect === 'none' && row.got !== 'none').length,
    perSkill,
    mismatches: rows.filter((row) => !row.ok).map(({ id, expect, got, query }) => ({ id, expect, got, query })),
    rows,
  };
}

/** 스킬 라우팅(트리거) 평가 — 쿼리 묶음을 한 번의 모델 호출로 채점한다. */
async function cmdRoute(flags) {
  const skillNames = String(flags.skills ?? '').split(',').map((name) => name.trim()).filter(Boolean);
  if (skillNames.length < 2) fail(EXIT.USAGE, 'route_needs_two_skills', { usage: 'route --skills a,b,c --evals <file> [--live] [--provider groq|gemini]' });
  const evalsPath = flags.evals ? resolve(String(flags.evals)) : null;
  if (!evalsPath || !existsSync(evalsPath)) fail(EXIT.USAGE, 'evals_file_missing', { path: evalsPath });
  let evals;
  try { evals = JSON.parse(readFileSync(evalsPath, 'utf8')); }
  catch { fail(EXIT.CONFIG, 'evals_invalid_json', { path: evalsPath }); }
  if (!Array.isArray(evals) || evals.length === 0) fail(EXIT.CONFIG, 'evals_empty', { path: evalsPath });
  if (evals.length > 40) fail(EXIT.CONFIG, 'evals_too_many', { count: evals.length, limit: 40 });

  const loaded = skillNames.map((name) => {
    const skill = resolveSkill(name);
    if (!skill) fail(EXIT.CONFIG, 'skill_not_found', { name });
    return skill;
  });

  const env = loadEnv();
  const { provider, model, endpoint, apiKey } = pickProvider(flags, env);
  const live = Boolean(flags.live);
  const ids = evals.map((_item, index) => String(index + 1));

  const skillBlock = loaded
    .map((skill) => `- ${skill.name}: ${String(skill.description ?? '(no description)').replace(/\s+/gu, ' ').trim()}`)
    .join('\n');
  const queryBlock = evals
    .map((item, index) => `${index + 1}. ${String(item?.query ?? '').replace(/\s+/gu, ' ').trim()}`)
    .join('\n');
  const system = [
    'You are a request router for a software repository agent.',
    'For each request below, choose the single skill whose description best matches the intent.',
    'Rules:',
    '- Judge by intent, not keyword overlap. Near-miss requests that merely share words must not match.',
    '- If no listed skill is the right tool (another skill or plain answering is better), answer "none".',
    '- Answer every request exactly once.',
    '',
    'SKILLS:',
    skillBlock,
    '',
    'Output ONLY a JSON object mapping request number -> skill name or "none". No prose, no code fence.',
  ].join('\n');

  // 추론형 모델(gpt-oss 등)은 reasoning 에 토큰을 먼저 쓴다 → 라우팅 16문항 기준 2000 이 안전.
  const maxTokens = Number(flags['max-tokens'] ?? 2000);
  const payload = {
    model,
    temperature: 0,
    max_tokens: Number.isSafeInteger(maxTokens) && maxTokens > 0 ? maxTokens : 2000,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: `REQUESTS:\n${queryBlock}` },
    ],
  };

  const summary = {
    ok: true,
    mode: live ? 'live' : 'dry-run',
    provider,
    model,
    endpoint,
    skills: loaded.map((skill) => skill.name),
    evalsPath,
    evalCount: evals.length,
    evalsSha256: sha256(JSON.stringify(evals)),
    promptChars: system.length + queryBlock.length,
    paidFallback: false,
  };

  if (!live) {
    process.stdout.write(`${JSON.stringify({ ...summary, note: 'no request sent; pass --live to call the API' }, null, 2)}\n`);
    return;
  }

  const { response, raw, rateLimited, nowMs } = await callFreeModel({
    provider, model, endpoint, apiKey, payload, researchCodeSha: summary.evalsSha256,
  });

  let content = null;
  let parseError = null;
  try {
    const parsed = JSON.parse(raw);
    content = parsed?.choices?.[0]?.message?.content ?? null;
    if (content === null) parseError = 'no_choices_content';
  } catch {
    parseError = 'response_not_json';
  }

  const predictions = content ? parseRouteResponse(content, ids) : null;
  const grade = predictions ? gradeRoute(evals, predictions) : null;

  const routingDir = join(STATE_DIR, 'routing');
  mkdirSync(routingDir, { recursive: true, mode: 0o700 });
  const artifactPath = join(routingDir, `${new Date(nowMs).toISOString().replace(/[:.]/gu, '-')}-${provider}.json`);
  const artifact = {
    contract: 'skill-routing-eval/v1',
    ts: new Date(nowMs).toISOString(),
    ...summary,
    httpStatus: response.status,
    rateLimited,
    parseError,
    predictions,
    grade,
  };
  writeFileSync(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, { mode: 0o600 });
  appendFileSync(join(routingDir, 'routing.jsonl'), `${JSON.stringify({
    ts: artifact.ts,
    provider,
    model,
    skills: summary.skills,
    evalsSha256: summary.evalsSha256,
    evalCount: summary.evalCount,
    httpStatus: response.status,
    rateLimited,
    parseError,
    accuracy: grade?.accuracy ?? null,
    correct: grade?.correct ?? null,
    total: grade?.total ?? null,
    artifact: artifactPath,
  })}\n`);

  if (!response.ok || !content) {
    fail(EXIT.UPSTREAM, 'upstream_failed', {
      httpStatus: response.status, rateLimited, parseError, body: redact(raw).slice(0, 400),
    });
  }
  if (!predictions) {
    fail(EXIT.UPSTREAM, 'route_response_unparsable', { content: redact(content).slice(0, 400), artifact: artifactPath });
  }

  process.stdout.write(`${JSON.stringify({ ...summary, httpStatus: response.status, grade, artifact: artifactPath }, null, 2)}\n`);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseArgs(rest);

  if (!command || command === 'help' || flags.help) {
    process.stdout.write([
      'usage:',
      '  node tools/ai-skill-cli.mjs doctor',
      '  node tools/ai-skill-cli.mjs list [--json]',
      '  node tools/ai-skill-cli.mjs show <skill>',
      '  node tools/ai-skill-cli.mjs ask --skill <name> --provider groq|gemini --question "..." [--live] [--json]',
      '  node tools/ai-skill-cli.mjs route --skills a,b,c --evals <file.json> --provider groq|gemini [--live] [--json]',
      '',
    ].join('\n'));
    return;
  }

  if (command === 'doctor') return cmdDoctor();
  if (command === 'list') return cmdList(flags);
  if (command === 'show') return cmdShow(positional);
  if (command === 'ask') return cmdAsk(positional, flags);
  if (command === 'route') return cmdRoute(flags);
  return fail(EXIT.USAGE, 'unknown_command', { command });
}

const invokedDirectly = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (invokedDirectly) {
  main().catch((error) => fail(EXIT.UPSTREAM, 'unhandled_error', { detail: redact(error?.message ?? error) }));
}

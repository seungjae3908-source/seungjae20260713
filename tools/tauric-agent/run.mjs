#!/usr/bin/env node
/**
 * 타우릭 엔진 실행기 (Tauric Research `TradingAgents` → 우리 앱)
 *
 * 사용:
 *   node tools/tauric-agent/run.mjs --question "질문" [--provider gemini|groq] [--json]
 *   node tools/tauric-agent/run.mjs --question "질문" --session <dir>
 *
 * 하는 일:
 *  - 승인된 무료 모델만 고른다(policy.mjs).
 *  - 자식에게 유료 제공자 키를 넘기지 않는다(환경 격리).
 *  - 하루 호출 상한을 우리 쪽에서 먼저 건다.
 *  - 엔진 출력(JSONL)을 답변·출처·사용량으로 정규화해 파일로 남긴다.
 *
 * 하지 않는 일:
 *  - 주문, 계좌, 시세 쓰기. executionAuthority 는 항상 NONE 이다.
 */
import { spawn } from 'node:child_process';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUTHORITY,
  DEFAULT_LIMITS,
  TAURIC_AGENT_POLICY_VERSION,
  buildChildEnv,
  buildEngineConfig,
  evaluateQuota,
  nextQuotaState,
  parseJsonl,
  providerCanHostEngine,
  resolveModel,
  TauricAgentPolicyError,
} from './policy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const ENGINE_CLI = join(ROOT, 'packages', 'tradingagents', 'dist', 'cli', 'main.js');
const DATA_DIR = join(ROOT, 'data', 'tauric-agent');
const ENV_FILE = process.env.TAURIC_ENV_FILE ?? join(ROOT, 'api-server', '.env');

const CONTEXT_WINDOW = { gemini: 1_000_000, groq: 131_072 };

function parseArgs(argv) {
  const out = { provider: 'gemini', question: null, json: false, session: null, limitPerDay: null, stream: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') out.json = true;
    else if (arg === '--stream') out.stream = true;
    else if (arg === '--question' || arg === '-p') out.question = argv[++i] ?? null;
    else if (arg === '--provider') out.provider = argv[++i] ?? null;
    else if (arg === '--session') out.session = argv[++i] ?? null;
    else if (arg === '--limit-per-day') out.limitPerDay = Number(argv[++i]);
  }
  return out;
}

/** 서비스 env 파일에서 필요한 키만 읽는다. 값은 절대 출력하지 않는다. */
export async function readServiceKey(provider, envFile = ENV_FILE) {
  const names = provider === 'gemini' ? ['GEMINI_API_KEY', 'GOOGLE_API_KEY'] : ['GROQ_API_KEY'];
  if (!existsSync(envFile)) return null;
  const text = await readFile(envFile, 'utf8');
  const found = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.indexOf('=') < 1) continue;
    const eq = line.indexOf('=');
    const key = line.slice(0, eq).trim().replace(/^export\s+/u, '');
    if (!names.includes(key)) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (value) found[key] = value;
  }
  return names.map((name) => found[name]).find(Boolean) ?? null;
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function runChild({ env, question, home, timeoutMs, onLine = null }) {
  return new Promise((resolveRun) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [ENGINE_CLI, '-p', question, '--json'], {
      cwd: home,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    let buffer = '';
    const flush = () => {
      if (!onLine) return;
      const line = buffer.trim();
      buffer = '';
      if (line) onLine(line);
    };
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      if (!onLine) return;
      buffer += text;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) onLine(line);
        index = buffer.indexOf('\n');
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolveRun({ stdout, stderr: `${stderr}\n${error.message}`, exitCode: null, timedOut, elapsedMs: Date.now() - startedAt });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      flush();
      resolveRun({ stdout, stderr, exitCode: code, timedOut, elapsedMs: Date.now() - startedAt });
    });
  });
}

export async function runTauricAgent({
  question,
  provider = 'gemini',
  session = null,
  limitPerDay = 20,
  key = null,
  baseEnv = process.env,
  now = new Date(),
  onEvent = null,
} = {}) {
  if (typeof question !== 'string' || !question.trim()) {
    throw new TauricAgentPolicyError('TAURIC_QUESTION_REQUIRED', 'a question is required');
  }
  if (!existsSync(ENGINE_CLI)) {
    throw new TauricAgentPolicyError('TAURIC_ENGINE_NOT_BUILT', `engine not built: ${ENGINE_CLI}`);
  }
  const resolved = resolveModel(provider, null);
  const apiKey = key ?? (await readServiceKey(provider));
  if (!apiKey) throw new TauricAgentPolicyError('TAURIC_KEY_MISSING', `no key for ${provider}`);

  // 엔진 프롬프트가 제공자 무료 한도를 넘으면 호출하지 않는다(제공자 에러로 조용히 실패하지 않도록).
  const capacity = providerCanHostEngine(provider);
  if (!capacity.allowed) {
    return {
      ok: false,
      status: 'BLOCKED_CAPACITY',
      code: capacity.reason,
      policy: TAURIC_AGENT_POLICY_VERSION,
      engine: { model: resolved.engineModel },
      requiredTokens: capacity.required,
      providerTokenBudget: capacity.budget,
      detail: '이 제공자의 무료 토큰 한도가 엔진 프롬프트보다 작습니다. 엔진 두뇌는 gemini 를 쓰고, groq 은 가벼운 교차검증에만 쓰세요.',
      authority: AUTHORITY,
    };
  }

  await mkdir(DATA_DIR, { recursive: true });
  const quotaPath = join(DATA_DIR, 'quota.json');
  const quota = evaluateQuota(await readJson(quotaPath, null), { now, limitPerDay });
  if (!quota.allowed) {
    return { ok: false, code: quota.reason, policy: TAURIC_AGENT_POLICY_VERSION, quota, authority: AUTHORITY };
  }

  const home = session ? resolve(DATA_DIR, 'sessions', session) : join(DATA_DIR, `home-${provider}`);
  await mkdir(home, { recursive: true });
  const limits = DEFAULT_LIMITS;
  await writeFile(
    join(home, 'config.json'),
    `${JSON.stringify(buildEngineConfig({ provider, model: resolved.model, contextWindow: CONTEXT_WINDOW[provider], limits }), null, 2)}\n`,
    'utf8',
  );

  const env = buildChildEnv(baseEnv, { provider, key: apiKey, home });
  const timeoutMs = 3 * 60_000 + 30_000;
  const raw = await runChild({ env, question: question.trim(), home, timeoutMs, onLine: onEvent });
  const parsed = parseJsonl(raw.stdout);

  const status = raw.timedOut ? 'TIMEOUT' : parsed.status;
  const ok = status === 'COMPLETED' && raw.exitCode === 0;
  const artifact = {
    ok,
    status,
    policy: TAURIC_AGENT_POLICY_VERSION,
    engine: { name: 'tradingagents', model: resolved.engineModel, providerLabel: resolved.provider },
    question: question.trim(),
    answer: parsed.answer,
    sources: parsed.sources,
    tools: parsed.tools,
    usage: parsed.usage,
    durationMs: parsed.durationMs,
    engineElapsedMs: raw.elapsedMs,
    exitCode: raw.exitCode,
    reason: parsed.reason ?? (raw.timedOut ? 'TAURIC_RUN_TIMEOUT' : null),
    brokenLines: parsed.brokenLines,
    stderrTail: raw.stderr.trim().split('\n').slice(-4).join('\n') || null,
    authority: AUTHORITY,
    checkedAt: now.toISOString(),
  };

  const stamp = now.toISOString().replace(/[:.]/gu, '-');
  const runDir = session ? join(DATA_DIR, 'sessions', session, 'runs') : join(DATA_DIR, 'runs');
  await mkdir(runDir, { recursive: true });
  const artifactPath = join(runDir, `${stamp}-${provider}.json`);
  await writeFile(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  await appendFile(join(DATA_DIR, 'runs.jsonl'), `${JSON.stringify({ ...artifact, answer: undefined, artifact: artifactPath })}\n`, 'utf8');

  // 실패해도 쿼터는 소모된 것으로 센다(제공자 쪽에서 이미 호출됐을 수 있다).
  await writeFile(quotaPath, `${JSON.stringify(nextQuotaState(quota), null, 2)}\n`, 'utf8');

  return { ...artifact, artifact: artifactPath, quota: { ...quota, used: quota.used + 1, remaining: Math.max(0, quota.remaining - 1) } };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const result = await runTauricAgent({
      question: args.question,
      provider: args.provider,
      session: args.session,
      limitPerDay: Number.isFinite(args.limitPerDay) ? args.limitPerDay : 20,
      onEvent: args.stream ? (line) => { process.stdout.write(`${line}\n`); } : null,
    });
    if (args.stream) {
      // 스트리밍 모드: 이벤트는 이미 stdout 으로 흘러나갔다. 최종 요약만 stderr 한 줄로 남긴다.
      process.stderr.write(`__RUNNER_RESULT__${JSON.stringify(result)}\n`);
    } else if (args.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.ok) {
      process.stdout.write(`${result.answer ?? '(no answer)'}\n`);
      for (const source of result.sources) process.stdout.write(`  [${source.n}] ${source.tool ?? ''} ${source.label ?? ''} (${source.source ?? ''})\n`);
      process.stdout.write(`\nmodel=${result.engine.model} elapsed=${result.engineElapsedMs}ms remainingToday=${result.quota?.remaining}\n`);
    } else {
      process.stderr.write(`FAILED ${result.code ?? result.status}: ${result.detail ?? result.reason ?? ''}\n`);
    }
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    if (error instanceof TauricAgentPolicyError) {
      process.stderr.write(`POLICY ${error.code}: ${error.message}\n`);
      process.exit(2);
    }
    process.stderr.write(`ERROR ${error?.message ?? error}\n`);
    process.exit(1);
  }
}

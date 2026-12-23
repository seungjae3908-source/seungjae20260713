/**
 * 무료 AI 호출 예산 장부 — 하루에 몇 번 호출했는지(성공/실패·제공자별)를 남긴다.
 * - 무료 한도(모델별 RPD/TPD)가 작아 호출량을 눈으로 확인하고 예산(기본 800회/일)의 70%에서 경고한다.
 * - 파일: data/futures-web-grid/ai_usage.json (UTC 날짜 기준으로 자동 리셋)
 * - 쓰기는 5초에 1회로 제한하고, 경고 시점에는 즉시 기록한다.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { webGridDataDir } from './futures-web-grid-store';

export type WebGridAiUsage = {
  date: string;
  ok: number;
  fail: number;
  byProvider: Record<string, { ok: number; fail: number }>;
  warnedAt: string | null;
};

const DEFAULT_DAILY_BUDGET = 800;
const WARN_RATIO = 0.7;
const WRITE_INTERVAL_MS = 5_000;

let cached: { usage: WebGridAiUsage; atMs: number } | null = null;
let lastWriteAt = 0;

export function webGridAiDailyBudget(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.WEB_GRID_AI_DAILY_BUDGET);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_DAILY_BUDGET;
}

function dateKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function usagePath(): string {
  return path.join(webGridDataDir(), 'ai_usage.json');
}

function emptyUsage(date: string): WebGridAiUsage {
  return { date, ok: 0, fail: 0, byProvider: {}, warnedAt: null };
}

export function readWebGridAiUsage(nowMs: number = Date.now()): WebGridAiUsage {
  const date = dateKey(nowMs);
  if (cached && cached.usage.date === date) return cached.usage;
  let loaded: WebGridAiUsage | null = null;
  try {
    const parsed = JSON.parse(readFileSync(usagePath(), 'utf8')) as Partial<WebGridAiUsage> | null;
    if (parsed && parsed.date === date) {
      loaded = {
        date,
        ok: Number(parsed.ok) || 0,
        fail: Number(parsed.fail) || 0,
        byProvider: (parsed.byProvider && typeof parsed.byProvider === 'object') ? parsed.byProvider as WebGridAiUsage['byProvider'] : {},
        warnedAt: typeof parsed.warnedAt === 'string' ? parsed.warnedAt : null,
      };
    }
  } catch { /* 장부가 없으면 새로 시작 */ }
  cached = { usage: loaded ?? emptyUsage(date), atMs: nowMs };
  return cached.usage;
}

function saveUsage(usage: WebGridAiUsage, nowMs: number, force = false): void {
  const now = Date.now();
  if (!force && now - lastWriteAt < WRITE_INTERVAL_MS) return;
  lastWriteAt = now;
  try {
    mkdirSync(webGridDataDir(), { recursive: true });
    writeFileSync(usagePath(), JSON.stringify(usage, null, 2), 'utf8');
  } catch { /* 기록 실패가 거래 흐름을 막지 않는다 */ }
  cached = { usage, atMs: nowMs };
}

/**
 * AI 호출 1건을 장부에 기록한다.
 * 예산 70%를 처음 넘는 날 1회 경고 로그를 남긴다(워치독이 AI_BUDGET_WARN 으로 수집).
 */
export function recordWebGridAiAttempt(provider: string, ok: boolean, nowMs: number = Date.now()): WebGridAiUsage {
  const usage = readWebGridAiUsage(nowMs);
  const key = provider || 'unknown';
  if (ok) usage.ok += 1; else usage.fail += 1;
  const bucket = usage.byProvider[key] ?? { ok: 0, fail: 0 };
  if (ok) bucket.ok += 1; else bucket.fail += 1;
  usage.byProvider[key] = bucket;
  const total = usage.ok + usage.fail;
  const budget = webGridAiDailyBudget();
  let force = false;
  if (usage.warnedAt == null && total >= Math.floor(budget * WARN_RATIO)) {
    usage.warnedAt = new Date(nowMs).toISOString();
    force = true;
    console.warn('[web-grid-ai] daily call budget', JSON.stringify({
      date: usage.date, total, budget, ok: usage.ok, fail: usage.fail, byProvider: usage.byProvider,
    }));
  }
  saveUsage(usage, nowMs, force || !ok);
  return usage;
}

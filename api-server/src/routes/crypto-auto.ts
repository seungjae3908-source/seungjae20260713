import { Router, type IRouter, type Request } from 'express';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireMember } from '../middleware/auth';

const router: IRouter = Router();
const BITGET_BASE = 'https://api.bitget.com';
const PRODUCT_TYPE = 'USDT-FUTURES';
const MARGIN_COIN = 'USDT';
const APPROVAL_TTL_MS = 10 * 60_000;
const JOURNAL_LIMIT = 1000;

type Direction = 'LONG' | 'SHORT';
type PositionMode = 'one_way_mode';
type MarginMode = 'isolated';
type ApprovalKind = 'OPEN' | 'CLOSE' | 'CONFIGURE';

type OpenPlan = {
  kind: 'OPEN';
  symbol: string;
  direction: Direction;
  side: 'buy' | 'sell';
  tradeSide?: 'open';
  positionMode: PositionMode;
  marginMode: MarginMode;
  leverage: number;
  marginAmountUSDT: number;
  notionalUSDT: number;
  currentPrice: number;
  size: number;
  sizeText: string;
  stopPrice: number;
  targetPrice: number;
  score: number;
  oppositeScore: number;
  minScore: number;
  reasons: string[];
  createdAt: string;
};

type ClosePlan = {
  kind: 'CLOSE';
  symbol: string;
  holdSide: 'long' | 'short' | null;
  positionMode: PositionMode;
  positionSize: number;
  markPrice: number | null;
  unrealizedPL: number | null;
  reason: string;
  createdAt: string;
};

type ConfigurePlan = {
  kind: 'CONFIGURE';
  symbol: string;
  positionMode: PositionMode;
  marginMode: MarginMode;
  leverage: number;
  createdAt: string;
};

type ApprovalPlan = OpenPlan | ClosePlan | ConfigurePlan;

type ApprovalRecord = {
  token: string;
  memberId: string;
  kind: ApprovalKind;
  plan: ApprovalPlan;
  expiresAt: number;
  used: boolean;
};

type JournalEntry = {
  id: string;
  memberId: string;
  action: 'OPEN_LONG' | 'OPEN_SHORT' | 'CLOSE_LONG' | 'CLOSE_SHORT' | 'CLOSE_ALL' | 'CONFIGURE';
  symbol: string;
  status: 'SUCCESS' | 'FAILED';
  orderId: string | null;
  clientOid: string | null;
  message: string;
  details: Record<string, unknown>;
  createdAt: string;
};

const approvals = new Map<string, ApprovalRecord>();
let journalLoaded = false;
let journalEntries: JournalEntry[] = [];
let journalWriteQueue = Promise.resolve();

function storageDirectory() {
  const cwd = process.cwd();
  return path.basename(cwd) === 'api-server'
    ? path.join(cwd, 'data')
    : path.join(cwd, 'api-server', 'data');
}

function journalFile() {
  return path.join(storageDirectory(), 'crypto-auto-journal.json');
}

async function ensureJournalLoaded() {
  if (journalLoaded) return;
  journalLoaded = true;
  try {
    const raw = await readFile(journalFile(), 'utf8');
    const parsed = JSON.parse(raw) as { entries?: JournalEntry[] };
    journalEntries = Array.isArray(parsed.entries) ? parsed.entries.slice(0, JOURNAL_LIMIT) : [];
  } catch {
    journalEntries = [];
  }
}

function saveJournal() {
  journalWriteQueue = journalWriteQueue.then(async () => {
    await mkdir(storageDirectory(), { recursive: true });
    await writeFile(
      journalFile(),
      JSON.stringify({ version: 1, entries: journalEntries.slice(0, JOURNAL_LIMIT) }, null, 2),
      'utf8',
    );
  });
  return journalWriteQueue;
}

async function appendJournal(entry: JournalEntry) {
  await ensureJournalLoaded();
  journalEntries = [entry, ...journalEntries].slice(0, JOURNAL_LIMIT);
  await saveJournal();
}

function safeSymbol(value: unknown) {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 30);
}

function finiteNumber(value: unknown, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function memberId(req: Request) {
  return String((req as Request & { member?: { id?: string } }).member?.id ?? 'unknown');
}

function normalizeExecutionKey(value: unknown) {
  let normalized = String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .trim();

  const first = normalized.at(0);
  const last = normalized.at(-1);
  const quoted =
    (first === '"' && last === '"') ||
    (first === "'" && last === "'") ||
    (first === '`' && last === '`');

  if (quoted && normalized.length >= 2) {
    normalized = normalized.slice(1, -1).trim();
  }

  return normalized;
}

function configuredExecutionKey() {
  return normalizeExecutionKey(
    process.env.CRYPTO_AUTO_TRADE_KEY ??
      process.env.KIWOOM_AUTO_TRADE_KEY ??
      '',
  );
}

function constantTimeEqual(left: string, right: string) {
  const leftHash = createHash('sha256').update(left).digest();
  const rightHash = createHash('sha256').update(right).digest();
  return timingSafeEqual(leftHash, rightHash);
}

function executionKeyValid(req: Request) {
  const configured = configuredExecutionKey();
  const supplied = normalizeExecutionKey(
    req.header('X-Crypto-Auto-Trade-Key') ??
      req.header('X-Auto-Trade-Key') ??
      '',
  );
  return Boolean(configured && supplied && constantTimeEqual(configured, supplied));
}

function tradingEnabled() {
  const requiredTrue = [
    'CRYPTO_AUTO_LEGACY_EXECUTION_ENABLED',
    'CRYPTO_AUTO_TRADE_ENABLED',
    'BITGET_AUTO_TRADE_ENABLED',
    'LIVE_TRADING',
    'AUTO_TRADING',
    'LIVE_AUTOMATIC_TRADING_ENABLED',
    'FUTURES_LIVE_LIMITED_ACTIVATION_APPROVED',
    'BITGET_FUTURES_LIVE_ORDER_ENABLED',
    'MEMBER_AUTO_TRADING_BACKGROUND_ENABLED',
    'MEMBER_AUTO_TRADING_LIVE_BACKGROUND_ENABLED',
  ];
  return requiredTrue.every((key) => String(process.env[key] ?? '').toLowerCase() === 'true')
    && String(process.env.FUTURES_LIVE_EXECUTION_AUTHORITY ?? '') === 'FUTURES_LIVE_LIMITED'
    && String(process.env.FUTURES_LIVE_MARGIN_MODE ?? '') === 'isolated';
}

function credentialsConfigured() {
  return Boolean(
    String(process.env.BITGET_API_KEY ?? '').trim() &&
      String(process.env.BITGET_SECRET_KEY ?? '').trim() &&
      String(process.env.BITGET_PASSPHRASE ?? '').trim(),
  );
}

function cleanupApprovals() {
  const now = Date.now();
  for (const [token, record] of approvals) {
    if (record.used || record.expiresAt <= now) approvals.delete(token);
  }
}

function issueApproval(member: string, plan: ApprovalPlan) {
  cleanupApprovals();
  const token = randomBytes(32).toString('base64url');
  approvals.set(token, {
    token,
    memberId: member,
    kind: plan.kind,
    plan,
    expiresAt: Date.now() + APPROVAL_TTL_MS,
    used: false,
  });
  return { token, expiresAt: new Date(Date.now() + APPROVAL_TTL_MS).toISOString() };
}

function consumeApproval(req: Request, expectedKind: ApprovalKind) {
  cleanupApprovals();
  const token = String(req.body?.approvalToken ?? '').trim();
  const record = approvals.get(token);
  if (!record) throw new Error('승인 토큰이 없거나 만료됐습니다. 주문계획을 다시 생성하세요.');
  if (record.used) throw new Error('이미 사용된 승인 토큰입니다.');
  if (record.kind !== expectedKind) throw new Error('승인 토큰의 작업 종류가 일치하지 않습니다.');
  if (record.memberId !== memberId(req)) throw new Error('다른 사용자의 승인 토큰입니다.');
  if (record.expiresAt <= Date.now()) {
    approvals.delete(token);
    throw new Error('승인 토큰이 만료됐습니다. 주문계획을 다시 생성하세요.');
  }
  record.used = true;
  approvals.delete(token);
  return record.plan;
}

function bitgetHeaders(method: 'GET' | 'POST', requestPath: string, query = '', body = '') {
  const apiKey = String(process.env.BITGET_API_KEY ?? '').trim();
  const secret = String(process.env.BITGET_SECRET_KEY ?? '').trim();
  const passphrase = String(process.env.BITGET_PASSPHRASE ?? '').trim();
  if (!apiKey || !secret || !passphrase) throw new Error('BITGET_PRIVATE_KEYS_NOT_CONFIGURED');

  const timestamp = Date.now().toString();
  const queryPart = query ? `?${query}` : '';
  const signature = createHmac('sha256', secret)
    .update(`${timestamp}${method}${requestPath}${queryPart}${body}`)
    .digest('base64');

  return {
    'ACCESS-KEY': apiKey,
    'ACCESS-SIGN': signature,
    'ACCESS-TIMESTAMP': timestamp,
    'ACCESS-PASSPHRASE': passphrase,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    locale: 'en-US',
    'User-Agent': 'seungjae-investment-app/1.0',
  };
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    let payload: unknown = {};
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { raw: text.slice(0, 300) };
    }
    if (!response.ok) throw new Error(`HTTP_${response.status}:${text.slice(0, 240)}`);
    return payload as T;
  } finally {
    clearTimeout(timeout);
  }
}

async function bitgetPrivate<T>(method: 'GET' | 'POST', requestPath: string, query = '', data?: unknown) {
  const body = method === 'POST' ? JSON.stringify(data ?? {}) : '';
  const payload = await requestJson<{ code?: string; msg?: string; data?: T }>(
    `${BITGET_BASE}${requestPath}${query ? `?${query}` : ''}`,
    {
      method,
      headers: bitgetHeaders(method, requestPath, query, body),
      body: method === 'POST' ? body : undefined,
    },
  );
  if (String(payload.code ?? '') !== '00000') {
    throw new Error(`BITGET_${String(payload.code ?? 'INVALID')}:${String(payload.msg ?? '요청 실패')}`);
  }
  return payload.data as T;
}

async function bitgetPublic<T>(requestPath: string, query: string) {
  const payload = await requestJson<{ code?: string; msg?: string; data?: T }>(
    `${BITGET_BASE}${requestPath}?${query}`,
    { headers: { Accept: 'application/json', 'User-Agent': 'seungjae-investment-app/1.0' } },
  );
  if (String(payload.code ?? '') !== '00000') {
    throw new Error(`BITGET_${String(payload.code ?? 'INVALID')}:${String(payload.msg ?? '요청 실패')}`);
  }
  return payload.data as T;
}

async function currentTicker(symbol: string) {
  const rows = await bitgetPublic<any[]>(
    '/api/v2/mix/market/ticker',
    `symbol=${encodeURIComponent(symbol)}&productType=${PRODUCT_TYPE}`,
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  const price = finiteNumber(row?.markPrice ?? row?.lastPr, 0);
  if (!(price > 0)) throw new Error('현재가를 확인하지 못했습니다.');
  return {
    price,
    lastPrice: finiteNumber(row?.lastPr, price),
    markPrice: finiteNumber(row?.markPrice, price),
    indexPrice: finiteNumber(row?.indexPrice, price),
    fundingRate: finiteNumber(row?.fundingRate, 0),
  };
}

async function contractConfig(symbol: string) {
  const rows = await bitgetPublic<any[]>(
    '/api/v2/mix/market/contracts',
    `productType=${PRODUCT_TYPE}&symbol=${encodeURIComponent(symbol)}`,
  );
  const row = Array.isArray(rows) ? rows.find((item) => String(item?.symbol ?? '').toUpperCase() === symbol) ?? rows[0] : null;
  if (!row) throw new Error('계약 규격을 확인하지 못했습니다.');
  if (!['normal', 'listed'].includes(String(row.symbolStatus ?? '').toLowerCase())) {
    throw new Error(`현재 API 주문이 제한된 종목입니다: ${String(row.symbolStatus ?? 'unknown')}`);
  }
  return {
    minTradeNum: finiteNumber(row.minTradeNum, 0),
    minTradeUSDT: finiteNumber(row.minTradeUSDT, 5),
    sizeMultiplier: finiteNumber(row.sizeMultiplier, 0.00000001),
    volumePlace: Math.max(0, Math.floor(finiteNumber(row.volumePlace, 8))),
    pricePlace: Math.max(0, Math.floor(finiteNumber(row.pricePlace, 8))),
    minLever: Math.max(1, Math.floor(finiteNumber(row.minLever, 1))),
    maxLever: Math.max(1, Math.floor(finiteNumber(row.maxLever, 20))),
    maxMarketOrderQty: finiteNumber(row.maxMarketOrderQty, Number.POSITIVE_INFINITY),
  };
}

function decimalPlaces(value: number) {
  const text = String(value);
  if (text.includes('e-')) return Number(text.split('e-')[1] ?? 0);
  return text.includes('.') ? text.split('.')[1]?.length ?? 0 : 0;
}

function floorToStep(value: number, step: number, maxDecimals: number) {
  if (!(step > 0)) return Number(value.toFixed(maxDecimals));
  const floored = Math.floor((value + Number.EPSILON) / step) * step;
  const decimals = Math.min(12, Math.max(maxDecimals, decimalPlaces(step)));
  return Number(floored.toFixed(decimals));
}

function priceText(value: number, decimals: number) {
  return value.toFixed(Math.min(12, Math.max(0, decimals))).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
}

async function allPositions() {
  const rows = await bitgetPrivate<any[]>(
    'GET',
    '/api/v2/mix/position/all-position',
    `productType=${PRODUCT_TYPE}&marginCoin=${MARGIN_COIN}`,
  );
  return (Array.isArray(rows) ? rows : [])
    .map((row) => ({
      symbol: safeSymbol(row?.symbol),
      holdSide: String(row?.holdSide ?? '').toLowerCase(),
      total: finiteNumber(row?.total, 0),
      available: finiteNumber(row?.available, 0),
      openPriceAvg: finiteNumber(row?.openPriceAvg, 0),
      markPrice: finiteNumber(row?.markPrice, 0),
      unrealizedPL: finiteNumber(row?.unrealizedPL, 0),
      leverage: finiteNumber(row?.leverage, 0),
      marginMode: String(row?.marginMode ?? ''),
    }))
    .filter((row) => row.total !== 0);
}

function todayOrderCount(member: string) {
  const today = new Date().toISOString().slice(0, 10);
  return journalEntries.filter((entry) =>
    entry.memberId === member &&
    entry.status === 'SUCCESS' &&
    (entry.action === 'OPEN_LONG' || entry.action === 'OPEN_SHORT') &&
    entry.createdAt.slice(0, 10) === today,
  ).length;
}

function requireSafety(req: Request, res: any) {
  if (!credentialsConfigured()) {
    res.status(503).json({ ok: false, message: '비트겟 개인 API 키가 서버 환경변수에 설정되지 않았습니다.' });
    return false;
  }
  if (!executionKeyValid(req)) {
    res.status(401).json({ ok: false, message: '코인 자동매매 실행키가 올바르지 않습니다.' });
    return false;
  }
  return true;
}

router.get('/crypto/futures/auto/status', requireMember, async (req, res) => {
  await ensureJournalLoaded();
  const member = memberId(req);
  let positions: Awaited<ReturnType<typeof allPositions>> = [];
  let positionError: string | null = null;
  if (credentialsConfigured()) {
    try {
      positions = await allPositions();
    } catch (error) {
      positionError = error instanceof Error ? error.message : '포지션 조회 실패';
    }
  }
  return res.json({
    ok: true,
    exchange: 'BITGET',
    productType: PRODUCT_TYPE,
    credentialsConfigured: credentialsConfigured(),
    serverTradingEnabled: tradingEnabled(),
    executionKeyConfigured: Boolean(configuredExecutionKey()),
    approvalTtlSeconds: APPROVAL_TTL_MS / 1000,
    todayOrders: todayOrderCount(member),
    positions,
    positionError,
    latestJournal: journalEntries.filter((entry) => entry.memberId === member).slice(0, 10),
    checks: [
      '서버 주문 기능 켜짐 여부',
      '실행키 일치',
      '주문별 10분 승인 토큰',
      '롱·숏 최소 점수',
      '반대 신호 점수 차이',
      '계약 최소수량·수량단위',
      '최소 주문금액',
      '최대 레버리지',
      '동시 보유 수',
      '동일 종목 중복 포지션',
      '하루 주문 횟수',
      '주문 직전 마크가격',
    ],
    updatedAt: new Date().toISOString(),
  });
});

router.post('/crypto/futures/auto/verify-key', requireMember, async (req, res) => {
  const configured = configuredExecutionKey();

  if (!configured) {
    return res.status(503).json({
      ok: false,
      verified: false,
      message: 'Production secret scope에 CRYPTO_AUTO_TRADE_KEY가 설정되지 않았습니다.',
    });
  }

  if (!executionKeyValid(req)) {
    return res.status(401).json({
      ok: false,
      verified: false,
      message: '코인 자동매매 실행키가 서버 보호키와 일치하지 않습니다.',
    });
  }

  return res.json({
    ok: true,
    verified: true,
    message: '코인 자동매매 실행키가 확인됐습니다.',
    checkedAt: new Date().toISOString(),
  });
});

router.get('/crypto/futures/auto/journal', requireMember, async (req, res) => {
  await ensureJournalLoaded();
  const limit = clamp(Math.floor(finiteNumber(req.query.limit, 100)), 1, 500);
  const entries = journalEntries.filter((entry) => entry.memberId === memberId(req)).slice(0, limit);
  return res.json({ ok: true, entries, count: entries.length });
});

router.post('/crypto/futures/auto/plan', requireMember, async (req, res) => {
  if (!requireSafety(req, res)) return;
  try {
    const symbol = safeSymbol(req.body?.symbol);
    const direction = String(req.body?.direction ?? '').toUpperCase() as Direction;
    const positionMode = String(req.body?.positionMode ?? 'one_way_mode') as PositionMode;
    const marginMode = String(req.body?.marginMode ?? 'isolated') as MarginMode;
    const requestedLeverage = finiteNumber(req.body?.leverage, 2);
    const marginAmountUSDT = finiteNumber(req.body?.marginAmountUSDT, 0);
    const score = clamp(finiteNumber(req.body?.score, 0), 0, 100);
    const oppositeScore = clamp(finiteNumber(req.body?.oppositeScore, 0), 0, 100);
    const minScore = clamp(finiteNumber(req.body?.minScore, 70), 50, 95);
    const stopLossPercent = clamp(finiteNumber(req.body?.stopLossPercent, 1.5), 0.2, 15);
    const targetProfitPercent = clamp(finiteNumber(req.body?.targetProfitPercent, 3), 0.2, 50);
    const maxOpenPositions = clamp(Math.floor(finiteNumber(req.body?.maxOpenPositions, 3)), 1, 20);
    const maxDailyOrders = clamp(Math.floor(finiteNumber(req.body?.maxDailyOrders, 5)), 1, 100);
    const reasons = Array.isArray(req.body?.reasons)
      ? req.body.reasons.map((item: unknown) => String(item).slice(0, 120)).filter(Boolean).slice(0, 8)
      : [];

    if (!symbol) return res.status(400).json({ ok: false, message: '코인 심볼이 필요합니다.' });
    if (direction !== 'LONG' && direction !== 'SHORT') {
      return res.status(400).json({ ok: false, message: 'LONG 또는 SHORT 신호만 주문계획을 만들 수 있습니다.' });
    }
    if (positionMode !== 'one_way_mode') {
      return res.status(400).json({ ok: false, message: '비트겟 선물은 단방향 모드만 허용됩니다.' });
    }
    if (marginMode !== 'isolated') {
      return res.status(400).json({ ok: false, message: '비트겟 선물은 격리 마진만 허용됩니다.' });
    }
    if (!Number.isInteger(requestedLeverage) || requestedLeverage < 2 || requestedLeverage > 7) {
      return res.status(400).json({ ok: false, message: '레버리지는 2~10배 정수만 허용됩니다.' });
    }
    if (!(marginAmountUSDT > 0)) {
      return res.status(400).json({ ok: false, message: '1회 증거금(USDT)을 입력하세요.' });
    }
    if (score < minScore || score - oppositeScore < 10) {
      return res.status(400).json({
        ok: false,
        message: `신호 조건 미달입니다. 선택 신호 ${score.toFixed(0)}점, 반대 신호 ${oppositeScore.toFixed(0)}점, 최소 ${minScore.toFixed(0)}점이 필요합니다.`,
      });
    }

    const member = memberId(req);
    await ensureJournalLoaded();
    if (todayOrderCount(member) >= maxDailyOrders) {
      return res.status(409).json({ ok: false, message: `하루 신규 주문 한도 ${maxDailyOrders}회에 도달했습니다.` });
    }

    const [ticker, config, positions] = await Promise.all([
      currentTicker(symbol),
      contractConfig(symbol),
      allPositions(),
    ]);

    if (positions.length >= maxOpenPositions) {
      return res.status(409).json({ ok: false, message: `동시 보유 한도 ${maxOpenPositions}개에 도달했습니다.` });
    }
    const duplicate = positions.find((position) => position.symbol === symbol);
    if (duplicate) {
      return res.status(409).json({
        ok: false,
        message: `${symbol} 포지션이 이미 있습니다. 기존 포지션을 먼저 확인하거나 종료하세요.`,
        position: duplicate,
      });
    }

    const serverMaxLeverage = clamp(Math.floor(finiteNumber(process.env.CRYPTO_AUTO_TRADE_MAX_LEVERAGE, 7)), 2, 7);
    if (requestedLeverage < config.minLever || requestedLeverage > config.maxLever || requestedLeverage > serverMaxLeverage) {
      return res.status(400).json({ ok: false, message: `요청 레버리지 ${requestedLeverage}배를 그대로 적용할 수 없습니다.` });
    }
    const leverage = requestedLeverage;
    const maxMarginByServer = finiteNumber(process.env.CRYPTO_AUTO_TRADE_MAX_MARGIN_USDT, 500);
    if (marginAmountUSDT > maxMarginByServer) {
      return res.status(400).json({ ok: false, message: `서버 1회 증거금 상한 ${maxMarginByServer} USDT를 초과했습니다.` });
    }

    const notionalUSDT = marginAmountUSDT * leverage;
    const rawSize = notionalUSDT / ticker.markPrice;
    const size = floorToStep(rawSize, config.sizeMultiplier, config.volumePlace);
    if (!(size >= config.minTradeNum)) {
      return res.status(400).json({
        ok: false,
        message: `계산 수량 ${size}가 최소 주문수량 ${config.minTradeNum}보다 작습니다.`,
      });
    }
    if (size > config.maxMarketOrderQty) {
      return res.status(400).json({ ok: false, message: `시장가 최대 수량 ${config.maxMarketOrderQty}를 초과했습니다.` });
    }
    if (size * ticker.markPrice < config.minTradeUSDT) {
      return res.status(400).json({ ok: false, message: `최소 주문금액 ${config.minTradeUSDT} USDT보다 작습니다.` });
    }

    const stopPriceRaw = direction === 'LONG'
      ? ticker.markPrice * (1 - stopLossPercent / 100)
      : ticker.markPrice * (1 + stopLossPercent / 100);
    const targetPriceRaw = direction === 'LONG'
      ? ticker.markPrice * (1 + targetProfitPercent / 100)
      : ticker.markPrice * (1 - targetProfitPercent / 100);
    const stopPrice = Number(priceText(stopPriceRaw, config.pricePlace));
    const targetPrice = Number(priceText(targetPriceRaw, config.pricePlace));

    const plan: OpenPlan = {
      kind: 'OPEN',
      symbol,
      direction,
      side: direction === 'LONG' ? 'buy' : 'sell',
      positionMode,
      marginMode,
      leverage,
      marginAmountUSDT,
      notionalUSDT,
      currentPrice: ticker.markPrice,
      size,
      sizeText: priceText(size, Math.max(config.volumePlace, decimalPlaces(config.sizeMultiplier))),
      stopPrice,
      targetPrice,
      score,
      oppositeScore,
      minScore,
      reasons,
      createdAt: new Date().toISOString(),
    };
    const approval = issueApproval(member, plan);
    return res.json({
      ok: true,
      approvalRequired: true,
      approvalToken: approval.token,
      approvalExpiresAt: approval.expiresAt,
      plan,
      warning: '아직 주문되지 않았습니다. 종목·방향·수량·레버리지·손절·익절을 확인한 뒤 승인해야 주문됩니다.',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '주문계획 생성 실패';
    return res.status(502).json({ ok: false, message });
  }
});

router.post('/crypto/futures/auto/execute', requireMember, async (req, res) => {
  if (!requireSafety(req, res)) return;
  if (!tradingEnabled()) {
    return res.status(409).json({
      ok: false,
      message: '레거시 실주문 경로가 비활성화되어 있거나 최신 LIVE/AUTO Gate가 완전히 열리지 않았습니다.',
    });
  }

  const member = memberId(req);
  let plan: OpenPlan | null = null;
  try {
    plan = consumeApproval(req, 'OPEN') as OpenPlan;
    const [ticker, positions] = await Promise.all([currentTicker(plan.symbol), allPositions()]);
    if (positions.some((position) => position.symbol === plan!.symbol)) {
      throw new Error(`${plan.symbol} 포지션이 주문 승인 사이에 새로 생겨 주문을 중단했습니다.`);
    }
    const slippagePercent = Math.abs(ticker.markPrice - plan.currentPrice) / plan.currentPrice * 100;
    if (slippagePercent > 1) {
      throw new Error(`주문계획 이후 가격이 ${slippagePercent.toFixed(2)}% 변해 주문을 중단했습니다. 계획을 다시 생성하세요.`);
    }

    const leverageBody: Record<string, string> = {
      symbol: plan.symbol,
      productType: PRODUCT_TYPE,
      marginCoin: MARGIN_COIN,
      leverage: String(plan.leverage),
    };
    await bitgetPrivate('POST', '/api/v2/mix/account/set-leverage', '', leverageBody);

    const clientOid = `lsj119-${Date.now()}-${randomBytes(4).toString('hex')}`;
    const orderBody: Record<string, string> = {
      symbol: plan.symbol,
      productType: PRODUCT_TYPE,
      marginMode: plan.marginMode,
      marginCoin: MARGIN_COIN,
      size: plan.sizeText,
      side: plan.side,
      orderType: 'market',
      clientOid,
      presetStopSurplusPrice: String(plan.targetPrice),
      presetStopLossPrice: String(plan.stopPrice),
    };
    orderBody.reduceOnly = 'NO';

    const result = await bitgetPrivate<{ orderId?: string; clientOid?: string }>(
      'POST',
      '/api/v2/mix/order/place-order',
      '',
      orderBody,
    );

    const entry: JournalEntry = {
      id: randomUUID(),
      memberId: member,
      action: plan.direction === 'LONG' ? 'OPEN_LONG' : 'OPEN_SHORT',
      symbol: plan.symbol,
      status: 'SUCCESS',
      orderId: String(result?.orderId ?? '') || null,
      clientOid: String(result?.clientOid ?? clientOid) || null,
      message: `${plan.direction === 'LONG' ? '롱' : '숏'} 시장가 주문이 전송됐습니다.`,
      details: { ...plan, executionPrice: ticker.markPrice },
      createdAt: new Date().toISOString(),
    };
    await appendJournal(entry);
    return res.json({ ok: true, order: result, journal: entry });
  } catch (error) {
    const message = error instanceof Error ? error.message : '주문 전송 실패';
    if (plan) {
      await appendJournal({
        id: randomUUID(),
        memberId: member,
        action: plan.direction === 'LONG' ? 'OPEN_LONG' : 'OPEN_SHORT',
        symbol: plan.symbol,
        status: 'FAILED',
        orderId: null,
        clientOid: null,
        message,
        details: plan,
        createdAt: new Date().toISOString(),
      }).catch(() => undefined);
    }
    return res.status(502).json({ ok: false, message });
  }
});

router.post('/crypto/futures/auto/close-plan', requireMember, async (req, res) => {
  if (!requireSafety(req, res)) return;
  try {
    const symbol = safeSymbol(req.body?.symbol);
    const positionMode = String(req.body?.positionMode ?? 'one_way_mode') as PositionMode;
    if (!symbol) return res.status(400).json({ ok: false, message: '종료할 코인 심볼이 필요합니다.' });
    if (positionMode !== 'one_way_mode') {
      return res.status(400).json({ ok: false, message: '비트겟 선물은 단방향 모드만 허용됩니다.' });
    }
    const positions = await allPositions();
    const position = positions.find((row) => {
      if (row.symbol !== symbol) return false;
      return true;
    });
    if (!position) return res.status(404).json({ ok: false, message: '종료할 포지션을 찾지 못했습니다.' });

    const plan: ClosePlan = {
      kind: 'CLOSE',
      symbol,
      holdSide: null,
      positionMode,
      positionSize: Math.abs(position.total),
      markPrice: position.markPrice || null,
      unrealizedPL: position.unrealizedPL,
      reason: String(req.body?.reason ?? '사용자 수동 종료').slice(0, 200),
      createdAt: new Date().toISOString(),
    };
    const approval = issueApproval(memberId(req), plan);
    return res.json({
      ok: true,
      approvalRequired: true,
      approvalToken: approval.token,
      approvalExpiresAt: approval.expiresAt,
      plan,
      warning: '아직 종료되지 않았습니다. 포지션 방향과 수량을 확인한 뒤 승인하세요.',
    });
  } catch (error) {
    return res.status(502).json({ ok: false, message: error instanceof Error ? error.message : '종료계획 생성 실패' });
  }
});

router.post('/crypto/futures/auto/close', requireMember, async (req, res) => {
  if (!requireSafety(req, res)) return;
  if (!tradingEnabled()) {
    return res.status(409).json({ ok: false, message: '서버 실주문 기능이 꺼져 있습니다.' });
  }

  const member = memberId(req);
  let plan: ClosePlan | null = null;
  try {
    plan = consumeApproval(req, 'CLOSE') as ClosePlan;
    const body: Record<string, string> = {
      symbol: plan.symbol,
      productType: PRODUCT_TYPE,
    };
    const result = await bitgetPrivate<{
      successList?: Array<{ orderId?: string; clientOid?: string; symbol?: string }>;
      failureList?: Array<{ orderId?: string; clientOid?: string; symbol?: string; errorMsg?: string; errorCode?: string }>;
    }>(
      'POST',
      '/api/v2/mix/order/close-positions',
      '',
      body,
    );
    const first = Array.isArray(result?.successList) ? result.successList[0] : null;
    if (!first && Array.isArray(result?.failureList) && result.failureList.length) {
      const failure = result.failureList[0];
      throw new Error(`BITGET_${String(failure.errorCode ?? 'CLOSE_FAILED')}:${String(failure.errorMsg ?? '포지션 종료 실패')}`);
    }
    const action = plan.holdSide === 'long'
      ? 'CLOSE_LONG'
      : plan.holdSide === 'short'
        ? 'CLOSE_SHORT'
        : 'CLOSE_ALL';
    const entry: JournalEntry = {
      id: randomUUID(),
      memberId: member,
      action,
      symbol: plan.symbol,
      status: 'SUCCESS',
      orderId: String(first?.orderId ?? '') || null,
      clientOid: String(first?.clientOid ?? '') || null,
      message: '포지션 시장가 종료 요청이 전송됐습니다.',
      details: plan,
      createdAt: new Date().toISOString(),
    };
    await appendJournal(entry);
    return res.json({ ok: true, result, journal: entry });
  } catch (error) {
    const message = error instanceof Error ? error.message : '포지션 종료 실패';
    if (plan) {
      await appendJournal({
        id: randomUUID(),
        memberId: member,
        action: plan.holdSide === 'long' ? 'CLOSE_LONG' : plan.holdSide === 'short' ? 'CLOSE_SHORT' : 'CLOSE_ALL',
        symbol: plan.symbol,
        status: 'FAILED',
        orderId: null,
        clientOid: null,
        message,
        details: plan,
        createdAt: new Date().toISOString(),
      }).catch(() => undefined);
    }
    return res.status(502).json({ ok: false, message });
  }
});

router.post('/crypto/futures/auto/configure-plan', requireMember, async (req, res) => {
  if (!requireSafety(req, res)) return;
  try {
    const symbol = safeSymbol(req.body?.symbol);
    const positionMode = String(req.body?.positionMode ?? 'one_way_mode') as PositionMode;
    const marginMode = String(req.body?.marginMode ?? 'isolated') as MarginMode;
    const leverage = finiteNumber(req.body?.leverage, 2);
    if (!symbol) return res.status(400).json({ ok: false, message: '코인 심볼이 필요합니다.' });
    if (positionMode !== 'one_way_mode') {
      return res.status(400).json({ ok: false, message: '비트겟 선물은 단방향 모드만 허용됩니다.' });
    }
    if (marginMode !== 'isolated') {
      return res.status(400).json({ ok: false, message: '비트겟 선물은 격리 마진만 허용됩니다.' });
    }
    if (!Number.isInteger(leverage) || leverage < 2 || leverage > 10) {
      return res.status(400).json({ ok: false, message: '레버리지는 2~10배 정수만 허용됩니다.' });
    }
    const positions = await allPositions();
    if (positions.length) {
      return res.status(409).json({
        ok: false,
        message: '포지션 모드·마진 모드는 보유 포지션이 없을 때만 바꿀 수 있습니다. 현재 포지션을 먼저 확인하세요.',
        positions,
      });
    }
    const plan: ConfigurePlan = { kind: 'CONFIGURE', symbol, positionMode, marginMode, leverage, createdAt: new Date().toISOString() };
    const approval = issueApproval(memberId(req), plan);
    return res.json({
      ok: true,
      approvalRequired: true,
      approvalToken: approval.token,
      approvalExpiresAt: approval.expiresAt,
      plan,
      warning: '포지션 모드 변경은 해당 상품군 전체에 영향을 줄 수 있습니다. 비트겟 미체결 주문과 포지션이 없는지 확인하세요.',
    });
  } catch (error) {
    return res.status(502).json({ ok: false, message: error instanceof Error ? error.message : '설정계획 생성 실패' });
  }
});

router.post('/crypto/futures/auto/configure', requireMember, async (req, res) => {
  if (!requireSafety(req, res)) return;
  if (!tradingEnabled()) return res.status(409).json({ ok: false, message: '서버 실주문 기능이 꺼져 있습니다.' });
  const member = memberId(req);
  let plan: ConfigurePlan | null = null;
  try {
    plan = consumeApproval(req, 'CONFIGURE') as ConfigurePlan;
    const config = await contractConfig(plan.symbol);
    const serverMaxLeverage = clamp(Math.floor(finiteNumber(process.env.CRYPTO_AUTO_TRADE_MAX_LEVERAGE, 7)), 2, 7);
    if (!Number.isInteger(plan.leverage) || plan.leverage < 2 || plan.leverage > 10
      || plan.leverage < config.minLever || plan.leverage > config.maxLever || plan.leverage > serverMaxLeverage) {
      throw new Error(`요청 레버리지 ${plan.leverage}배를 그대로 적용할 수 없습니다.`);
    }
    const leverage = plan.leverage;
    await bitgetPrivate('POST', '/api/v2/mix/account/set-position-mode', '', {
      productType: PRODUCT_TYPE,
      posMode: plan.positionMode,
    });
    await bitgetPrivate('POST', '/api/v2/mix/account/set-margin-mode', '', {
      symbol: plan.symbol,
      productType: PRODUCT_TYPE,
      marginCoin: MARGIN_COIN,
      marginMode: plan.marginMode,
    });
    await bitgetPrivate('POST', '/api/v2/mix/account/set-leverage', '', {
      symbol: plan.symbol,
      productType: PRODUCT_TYPE,
      marginCoin: MARGIN_COIN,
      leverage: String(leverage),
    });
    const entry: JournalEntry = {
      id: randomUUID(),
      memberId: member,
      action: 'CONFIGURE',
      symbol: plan.symbol,
      status: 'SUCCESS',
      orderId: null,
      clientOid: null,
      message: '비트겟 포지션 모드·마진 모드·레버리지 설정을 적용했습니다.',
      details: { ...plan, leverage },
      createdAt: new Date().toISOString(),
    };
    await appendJournal(entry);
    return res.json({ ok: true, journal: entry });
  } catch (error) {
    const message = error instanceof Error ? error.message : '거래소 설정 실패';
    if (plan) {
      await appendJournal({
        id: randomUUID(),
        memberId: member,
        action: 'CONFIGURE',
        symbol: plan.symbol,
        status: 'FAILED',
        orderId: null,
        clientOid: null,
        message,
        details: plan,
        createdAt: new Date().toISOString(),
      }).catch(() => undefined);
    }
    return res.status(502).json({ ok: false, message });
  }
});

export default router;

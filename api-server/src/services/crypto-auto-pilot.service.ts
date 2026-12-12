import type { TradingRepository } from './trade-automation.repository';
import { TradeAutomationService } from './trade-automation.service';
import { TradeExecutionService } from './trade-execution.service';
import { normalizeCryptoLiveArm } from './crypto-live-arm.service';
import type { TradingPlan, TradingPlanInput, TradingPolicy } from './trade-automation.types';
import type { PreparedExchangeRequest } from './trade-exchange-adapters.service';

/**
 * 코인 현물/선물 완전자동 파일럿.
 *
 * 대표님이 대시보드에서 무장(arm)한 동안에만 동작하며, 신호는 **닫힌 5분봉만**
 * 사용한다(재도색 없음). 주문은 기존 계획 파이프라인을 그대로 통과한다:
 * createPlan → 시장 인텔리전스(무장 예외) → 리스크 게이트 → 제출 전 재검증 →
 * capability → 어댑터 → 체결. 즉 이 파일럿은 "신호 생성 + 계획 요청"만 담당하고
 * 주문 권한·상한·보호주문 규칙은 기존 안전 장치가 그대로 집행한다.
 */
export const CRYPTO_AUTO_PILOT_INTERVAL_MS = 5 * 60_000;
// 현물 자동청산 감시 주기(거래소 손절주문이 없으므로 별도 루프로 30초마다 확인).
export const CRYPTO_AUTO_PILOT_EXIT_INTERVAL_MS = 30_000;
export const CRYPTO_AUTO_PILOT_SYMBOL_COOLDOWN_MS = 4 * 60 * 60_000;
export const CRYPTO_AUTO_PILOT_MAX_PLANS_PER_DAY = 2;
export const CRYPTO_AUTO_PILOT_ORDER_KRW = 10_000;
export const CRYPTO_AUTO_PILOT_STRATEGY_ID = 'crypto_pilot_closed_5m_trend_breakout';

export type CryptoPilotLane = { exchange: 'upbit' | 'bitget'; symbol: string };

export const DEFAULT_CRYPTO_PILOT_UNIVERSE: CryptoPilotLane[] = [
  { exchange: 'upbit', symbol: 'KRW-BTC' },
  { exchange: 'upbit', symbol: 'KRW-ETH' },
  { exchange: 'bitget', symbol: 'BTCUSDT' },
  { exchange: 'bitget', symbol: 'ETHUSDT' },
];

export type Candle = { openTimeMs: number; open: number; high: number; low: number; close: number; volume: number };

export type CryptoPilotSignal = {
  side: 'buy' | 'long' | 'short';
  entry: number;
  stopPrice: number;
  targetPrices: number[];
  reasons: string[];
};

const finite = (value: unknown): number | null => {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
};

export function ema(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]!];
  for (let index = 1; index < values.length; index += 1) {
    out.push(values[index]! * k + out[index - 1]! * (1 - k));
  }
  return out;
}

export function averageTrueRange(candles: Candle[], period = 14): number | null {
  if (candles.length < period + 1) return null;
  let sum = 0;
  for (let index = candles.length - period; index < candles.length; index += 1) {
    const current = candles[index]!;
    const previous = candles[index - 1]!;
    sum += Math.max(current.high - current.low, Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close));
  }
  return sum / period;
}

/**
 * 닫힌 캔들만 받는다(마지막 원소 = 방금 닫힌 봉). 추세(EMA20/EMA50)와
 * 20봉 돌파 + 거래량 확인이 동시에 성립할 때만 방향을 낸다.
 */
export function cryptoPilotSignal(candles: Candle[], futures: boolean): CryptoPilotSignal | null {
  if (candles.length < 60) return null;
  const closes = candles.map((candle) => candle.close);
  const fast = ema(closes, 20);
  const slow = ema(closes, 50);
  const last = candles[candles.length - 1]!;
  const fastNow = fast[fast.length - 1]!;
  const slowNow = slow[slow.length - 1]!;
  const prior = candles.slice(-21, -1);
  const priorHigh = Math.max(...prior.map((candle) => candle.high));
  const priorLow = Math.min(...prior.map((candle) => candle.low));
  const volumeAverage = prior.reduce((sum, candle) => sum + candle.volume, 0) / prior.length;
  const atr = averageTrueRange(candles);
  if (!Number.isFinite(atr) || atr === null || atr <= 0) return null;
  const volumeConfirmed = last.volume >= volumeAverage * 1.2;

  if (fastNow > slowNow && last.close > priorHigh && volumeConfirmed) {
    const stopPrice = round(last.close - 2 * atr);
    if (stopPrice <= 0) return null;
    return {
      side: futures ? 'long' : 'buy',
      entry: last.close,
      stopPrice,
      targetPrices: [round(last.close + 4 * atr)],
      reasons: ['CRYPTO_PILOT_TREND_BREAKOUT_LONG', `ATR14=${atr.toFixed(6)}`],
    };
  }
  if (futures && fastNow < slowNow && last.close < priorLow && volumeConfirmed) {
    const stopPrice = round(last.close + 2 * atr);
    return {
      side: 'short',
      entry: last.close,
      stopPrice,
      targetPrices: [round(last.close - 4 * atr)],
      reasons: ['CRYPTO_PILOT_TREND_BREAKDOWN_SHORT', `ATR14=${atr.toFixed(6)}`],
    };
  }
  return null;
}

function round(value: number): number {
  const digits = value >= 100 ? 2 : value >= 1 ? 4 : 8;
  return Number(value.toFixed(digits));
}

export const CRYPTO_AUTO_PILOT_TICK_TIMEOUT_MS = 90_000;
export const CRYPTO_AUTO_PILOT_HTTP_TIMEOUT_MS = 10_000;

/** 공개 시세만 사용한다. 실패는 신호 없음(skip)으로 처리하고 주문하지 않는다.
 *  타임아웃이 없으면 응답이 멈춘 연결 하나가 파일럿 tick 전체를 영구히 잡아먹는다. */
async function publicJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(CRYPTO_AUTO_PILOT_HTTP_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`CRYPTO_PILOT_PUBLIC_HTTP_${response.status}`);
  return response.json();
}

export async function readUpbitCandles(symbol: string): Promise<Candle[]> {
  const rows = await publicJson(
    `https://api.upbit.com/v1/candles/minutes/5?market=${encodeURIComponent(symbol)}&count=200`) as unknown[];
  if (!Array.isArray(rows)) throw new Error('CRYPTO_PILOT_CANDLES_INVALID');
  return rows.map((row) => {
    const candle = row as Record<string, unknown>;
    return {
      openTimeMs: Date.parse(String(candle.candle_date_time_utc)) || 0,
      open: Number(candle.opening_price), high: Number(candle.high_price),
      low: Number(candle.low_price), close: Number(candle.trade_price),
      volume: Number(candle.candle_acc_trade_volume),
    } satisfies Candle;
  }).filter((candle) => Number.isFinite(candle.close) && candle.close > 0)
    .sort((a, b) => a.openTimeMs - b.openTimeMs);
}

export async function readBitgetCandles(symbol: string): Promise<Candle[]> {
  const payload = await publicJson(
    `https://api.bitget.com/api/v2/mix/market/candles?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&granularity=5m&limit=200`) as Record<string, unknown>;
  const rows = Array.isArray(payload.data) ? payload.data as unknown[] : [];
  return rows.map((row) => {
    const candle = row as unknown[];
    return {
      openTimeMs: Number(candle[0]), open: Number(candle[1]), high: Number(candle[2]),
      low: Number(candle[3]), close: Number(candle[4]), volume: Number(candle[5]),
    } satisfies Candle;
  }).filter((candle) => Number.isFinite(candle.close) && candle.close > 0)
    .sort((a, b) => a.openTimeMs - b.openTimeMs);
}

async function signedRequest(request: PreparedExchangeRequest, baseUrl: string) {
  const query = request.query ? request.query.replace(/^\?/u, '') : '';
  const response = await fetch(`${baseUrl}${request.path}${query ? `?${query}` : ''}`, {
    method: request.method, headers: request.headers, body: request.body, redirect: 'error',
  });
  if (!response.ok) throw new Error(`CRYPTO_PILOT_PRIVATE_HTTP_${response.status}`);
  return response.json() as Promise<Record<string, unknown>>;
}

export type CryptoPilotBalances = { availableKrw: number; accountValueKrw: number };

/**
 * 리스크 게이트가 요구하는 가용잔고/계좌가치를 실제 계좌에서 읽는다.
 * 읽을 수 없으면 null 을 돌려주고 그 레인은 주문하지 않는다(fail-closed).
 */
export async function readCryptoPilotBalances(
  exchange: 'upbit' | 'bitget',
  credentials: Record<string, unknown>,
  adapters: {
    upbitAccounts: (credentials: never) => PreparedExchangeRequest;
    bitgetAccount: (credentials: never) => PreparedExchangeRequest;
  },
  fxKrwPerUsdt: number,
): Promise<CryptoPilotBalances | null> {
  try {
    if (exchange === 'upbit') {
      const rows = await signedRequest(adapters.upbitAccounts(credentials as never), 'https://api.upbit.com') as unknown;
      if (!Array.isArray(rows)) return null;
      const krw = rows.map((row) => row as Record<string, unknown>)
        .find((row) => String(row.currency).toUpperCase() === 'KRW');
      const available = finite(krw?.balance);
      if (available === null) return null;
      return { availableKrw: available, accountValueKrw: available };
    }
    const payload = await signedRequest(adapters.bitgetAccount(credentials as never), 'https://api.bitget.com');
    const data = (payload.data ?? {}) as Record<string, unknown>;
    const availableUsdt = finite(data.available ?? data.crossedMaxAvailable ?? data.accountEquity);
    const equityUsdt = finite(data.accountEquity ?? data.usdtEquity ?? data.available);
    if (availableUsdt === null || equityUsdt === null) return null;
    return { availableKrw: availableUsdt * fxKrwPerUsdt, accountValueKrw: equityUsdt * fxKrwPerUsdt };
  } catch {
    return null;
  }
}

export async function readKrwPerUsdt(): Promise<number | null> {
  try {
    const rows = await publicJson('https://api.upbit.com/v1/ticker?markets=KRW-USDT') as unknown[];
    const row = Array.isArray(rows) ? rows[0] as Record<string, unknown> : null;
    const price = finite(row?.trade_price);
    return price !== null && price > 0 ? price : null;
  } catch {
    return null;
  }
}

export type CryptoPilotTickResult = {
  status: 'NO_ARM' | 'STOPPED' | 'NO_SIGNAL' | 'ORDERED' | 'BLOCKED';
  reason?: string;
  attempts: Array<{ lane: string; outcome: string; planId?: string; blockCodes?: string[] }>;
};

const recentPlanForSymbol = (plans: TradingPlan[], symbol: string, nowMs: number) =>
  plans.some((plan) => plan.symbol.toUpperCase() === symbol.toUpperCase()
    && nowMs - Date.parse(plan.createdAt) < CRYPTO_AUTO_PILOT_SYMBOL_COOLDOWN_MS);

export const CRYPTO_AUTO_PILOT_PLAN_MARKER = 'CRYPTO_PILOT_CLOSED_CANDLE_ONLY';

// 파일럿이 스스로 만든 계획만 센다. 대표님이 손으로 만든 계획(오너 검증 주문 등)이
// 같은 strategyId 를 쓰더라도 일일 한도를 잡아먹지 않게 파일럿 마커까지 확인한다.
// (실측 2026-12-12: 수동 검증 계획 6건이 한도 2건을 소진해 파일럿이 하루 종일 BLOCKED)
const plansCreatedToday = (plans: TradingPlan[], nowMs: number) =>
  plans.filter((plan) => plan.strategyId === CRYPTO_AUTO_PILOT_STRATEGY_ID
    && (plan.signalReasons ?? []).includes(CRYPTO_AUTO_PILOT_PLAN_MARKER)
    && new Date(plan.createdAt).toISOString().slice(0, 10)
    === new Date(nowMs).toISOString().slice(0, 10)).length;

export async function runCryptoAutoPilotTick(input: {
  repository: TradingRepository;
  automation: TradeAutomationService;
  execution: TradeExecutionService;
  userId: string;
  nowMs?: number;
  universe?: CryptoPilotLane[];
  candles?: (lane: CryptoPilotLane) => Promise<Candle[]>;
  balances?: (lane: CryptoPilotLane, symbol: string) => Promise<CryptoPilotBalances | null>;
  spotPrice?: (symbol: string) => Promise<number | null>;
}): Promise<CryptoPilotTickResult> {
  const nowMs = input.nowMs ?? Date.now();
  const policy: TradingPolicy = await input.repository.getPolicy(input.userId);
  const arm = normalizeCryptoLiveArm(policy?.cryptoLiveArm ?? null, new Date(nowMs));
  if (!arm || Date.parse(arm.expiresAt) <= nowMs) return { status: 'NO_ARM', attempts: [] };
  if (policy.emergencyStopped || policy.newEntriesStopped
    || await input.repository.getGlobalEmergencyStop()) {
    return { status: 'STOPPED', reason: 'EMERGENCY_OR_NEW_ENTRIES_STOPPED', attempts: [] };
  }
  // '작동' 스위치가 꺼져 있으면(정지 버튼) 무장이 남아 있어도 진입하지 않는다.
  if (policy.mode !== 'automatic' || policy.automaticEnabled !== true) {
    return { status: 'STOPPED', reason: 'AUTO_RUN_OFF', attempts: [] };
  }
  // 보호(손절/익절)가 진입보다 먼저다. 현물은 거래소 보호주문이 없으므로
  // 파일럿이 직접 감시하고, 대상은 파일럿이 만든 계획의 체결분뿐이다.
  const exitGuard = await runCryptoSpotExitGuard({
    repository: input.repository, automation: input.automation, execution: input.execution,
    userId: input.userId, nowMs, price: input.spotPrice,
  });
  if (exitGuard.status === 'EXIT_REQUESTED' || exitGuard.status === 'EXIT_FAILED') {
    return {
      status: 'ORDERED',
      reason: `SPOT_EXIT:${exitGuard.exits[0]?.reason ?? 'UNKNOWN'}`,
      attempts: exitGuard.exits.map((row) => ({ lane: `upbit:${row.symbol}`,
        outcome: row.outcome, planId: row.planId })),
    };
  }
  const plans = await input.repository.listPlans(input.userId);
  if (plansCreatedToday(plans, nowMs) >= CRYPTO_AUTO_PILOT_MAX_PLANS_PER_DAY) {
    return { status: 'BLOCKED', reason: 'CRYPTO_PILOT_DAILY_PLAN_LIMIT', attempts: [] };
  }
  const attempts: CryptoPilotTickResult['attempts'] = [];
  const readCandles = input.candles ?? (async (lane: CryptoPilotLane) => lane.exchange === 'upbit'
    ? readUpbitCandles(lane.symbol) : readBitgetCandles(lane.symbol));

  for (const lane of input.universe ?? DEFAULT_CRYPTO_PILOT_UNIVERSE) {
    const label = `${lane.exchange}:${lane.symbol}`;
    if (recentPlanForSymbol(plans, lane.symbol, nowMs)) {
      attempts.push({ lane: label, outcome: 'SKIPPED_COOLDOWN' });
      continue;
    }
    let signal: CryptoPilotSignal | null = null;
    try {
      signal = cryptoPilotSignal(await readCandles(lane), lane.exchange === 'bitget');
    } catch (error) {
      attempts.push({ lane: label, outcome: `CANDLE_ERROR:${error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN'}` });
      continue;
    }
    if (!signal) { attempts.push({ lane: label, outcome: 'NO_SIGNAL' }); continue; }
    if (!input.balances) { attempts.push({ lane: label, outcome: 'BALANCE_PROVIDER_MISSING' }); continue; }
    const balances = await input.balances(lane, lane.symbol);
    if (!balances) { attempts.push({ lane: label, outcome: 'BALANCE_UNAVAILABLE' }); continue; }

    const orderKrw = Math.min(CRYPTO_AUTO_PILOT_ORDER_KRW, arm.maximumOrderKrw);
    const quantity = lane.exchange === 'upbit'
      ? orderKrw / signal.entry
      : Math.max(1, Math.floor((orderKrw * 3) / signal.entry));
    const planInput: TradingPlanInput = {
      exchange: lane.exchange,
      accountMode: 'live',
      market: lane.exchange === 'upbit' ? 'KRW' : 'USDT-FUTURES',
      strategyId: CRYPTO_AUTO_PILOT_STRATEGY_ID,
      signalId: `crypto-pilot-${lane.exchange}-${Date.now()}`,
      symbol: lane.symbol,
      side: signal.side,
      orderType: 'market',
      quantity: lane.exchange === 'upbit' ? Number(quantity.toFixed(8)) : quantity,
      quoteAmount: lane.exchange === 'upbit' ? orderKrw : null,
      estimatedKrw: orderKrw,
      stopPrice: signal.stopPrice,
      targetPrices: signal.targetPrices,
      splitRatios: [1],
      leverage: lane.exchange === 'bitget' ? 3 : null,
      marginMode: lane.exchange === 'bitget' ? 'isolated' : null,
      reduceOnly: false,
      executionMode: 'automatic',
      estimatedSlippagePercent: 0.05,
      averageSpreadPercent: 0.1,
      signalReasons: [...signal.reasons, 'CRYPTO_PILOT_CLOSED_CANDLE_ONLY'],
      marketSnapshot: {
        observedAt: new Date(nowMs).toISOString(),
        dataDelayMs: 3_000,
        oneMinuteMovePercent: 0,
        spreadPercent: 0.1,
        orderbookGapPercent: 0.1,
        halted: false,
        availableBalance: balances.availableKrw,
        accountValueKrw: balances.accountValueKrw,
        dailyPnlPercent: 0,
        assetExposurePercent: 0,
        openPositionCount: 0,
        dailyOrderCount: 0,
        consecutiveLosses: 0,
        signalState: 'entry_ready',
      },
    } as TradingPlanInput;

    try {
      const created = await input.automation.createPlan(input.userId, planInput, policy, false);
      if (!created.plan) {
        attempts.push({ lane: label, outcome: 'PLAN_BLOCKED', blockCodes: created.decision.blockCodes });
        continue;
      }
      const plan = created.duplicate || created.plan.state !== 'APPROVAL_PENDING'
        ? created.plan : await input.automation.beginAutomaticPlan(input.userId, created.plan.id);
      if (plan.state !== 'SUBMITTED') {
        attempts.push({ lane: label, outcome: `PLAN_STATE_${plan.state}`, planId: plan.id });
        continue;
      }
      const { order } = await input.automation.createOrder(input.userId, plan);
      const executed = await input.execution.execute(input.userId, plan, order);
      attempts.push({ lane: label, outcome: `EXECUTED_${executed.state}`, planId: plan.id });
      return { status: 'ORDERED', attempts };
    } catch (error) {
      attempts.push({ lane: label, outcome: `ERROR:${error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN'}` });
    }
  }
  return { status: attempts.some((row) => row.outcome.startsWith('ERROR')) ? 'BLOCKED' : 'NO_SIGNAL', attempts };
}

/**
 * 실제 프로세스에서 5분마다 도는 실행기. 무장(arm)이 없으면 아무 것도 하지 않는다.
 * 계좌 자격증명/잔고는 저장된 연결에서 읽고, 실패하면 그 레인은 주문하지 않는다.
 */
export async function startCryptoAutoPilot(input: {
  userIds: string[];
  intervalMs?: number;
  exitIntervalMs?: number;
  repositoryFor?: (userId: string) => TradingRepository;
  log?: (message: string, detail?: Record<string, unknown>) => void;
}) {
  const log = input.log ?? ((message, detail) => console.log(`[crypto-auto-pilot] ${message}`,
    detail ? JSON.stringify(detail) : ''));
  const { createServiceRoleTradingRepository } = await import('./trade-automation.repository');
  const {
    prepareUpbitAccounts, prepareBitgetAccount,
  } = await import('./trade-exchange-adapters.service');
  const { decryptTradingCredentials } = await import('./trade-credential-vault.service');
  let running = false;

  // 한 번의 tick 이 영구히 멈추면 자동매매가 조용히 죽는다(운영 실측 2026-12-12:
  // 재기동 후 첫 tick 이 반환되지 않아 로그가 0줄, 이후 setInterval tick 은
  // running=true 가드에 걸려 전부 무시됨). tick 전체에 상한을 두고 실패를 남긴다.
  const runTickOnce = async () => {
      const fx = await readKrwPerUsdt();
      for (const userId of input.userIds) {
        const repository = input.repositoryFor?.(userId) ?? createServiceRoleTradingRepository(userId);
        const automation = new TradeAutomationService(repository);
        const execution = new TradeExecutionService(repository);
        const result = await runCryptoAutoPilotTick({
          repository, automation, execution, userId,
          spotPrice: async (symbol) => {
            try {
              const candles = await readUpbitCandles(symbol);
              return candles.at(-1)?.close ?? null;
            } catch { return null; }
          },
          balances: async (lane) => {
            if (fx === null) return null;
            const connection = await repository.getConnection(userId, lane.exchange);
            if (!connection?.encryptedCredentials) return null;
            const credentials = decryptTradingCredentials(connection.encryptedCredentials) as unknown as Record<string, unknown>;
            return readCryptoPilotBalances(lane.exchange, credentials,
              { upbitAccounts: (value) => prepareUpbitAccounts(value as never),
                bitgetAccount: (value) => prepareBitgetAccount(value as never) }, fx);
          },
        });
        if (result.status !== 'NO_ARM') log(result.status, { userId: userId.slice(0, 8), result });
      }
  };
  const tick = async () => {
    if (running) return;
    running = true;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        runTickOnce(),
        new Promise<never>((_, reject) => {
          watchdog = setTimeout(
            () => reject(new Error('CRYPTO_PILOT_TICK_TIMEOUT')),
            CRYPTO_AUTO_PILOT_TICK_TIMEOUT_MS,
          );
          watchdog.unref?.();
        }),
      ]);
    } catch (error) {
      log('tick failed', { error: error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN' });
    } finally {
      if (watchdog) clearTimeout(watchdog);
      running = false;
    }
  };
  await tick();
  const timer = setInterval(tick, input.intervalMs ?? CRYPTO_AUTO_PILOT_INTERVAL_MS);
  timer.unref?.();
  // 현물은 거래소 손절주문이 없어 파일럿이 직접 감시한다. 진입 주기(5분)와 분리해
  // 30초마다 손절/목표를 확인한다(대표 요청: 급락 시 5분 공백 제거).
  // 진입은 여전히 5분 주기이며, 여기서는 청산만 수행한다.
  let exitRunning = false;
  let exitTicks = 0;
  const exitTick = async () => {
    if (exitRunning) return;
    exitRunning = true;
    try {
      for (const userId of input.userIds) {
        const repository = input.repositoryFor?.(userId) ?? createServiceRoleTradingRepository(userId);
        const automation = new TradeAutomationService(repository);
        const execution = new TradeExecutionService(repository);
        const result = await runCryptoSpotExitGuard({
          repository, automation, execution, userId,
          price: async (symbol) => {
            try {
              const candles = await readUpbitCandles(symbol);
              return candles.at(-1)?.close ?? null;
            } catch { return null; }
          },
        });
        if (result.status === 'EXIT_REQUESTED' || result.status === 'EXIT_FAILED') {
          log(result.status === 'EXIT_FAILED' ? 'SPOT_EXIT_FAILED' : 'SPOT_EXIT_REQUESTED', {
            userId: userId.slice(0, 8), exits: result.exits,
          });
        } else if (exitTicks % 20 === 0) {
          // 10분마다 감시 생존 신호(포지션 유무와 무관). 청산 루프가 죽었는지 즉시 판별용.
          log('SPOT_EXIT_WATCH', { userId: userId.slice(0, 8), status: result.status, ticks: exitTicks });
        }
      }
    } catch (error) {
      log('exit tick failed', { error: error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN' });
    } finally {
      exitRunning = false;
    }
  };
  const exitIntervalMs = input.exitIntervalMs ?? CRYPTO_AUTO_PILOT_EXIT_INTERVAL_MS;
  const exitTimer = setInterval(() => { exitTicks += 1; void exitTick(); }, exitIntervalMs);
  exitTimer.unref?.();
  log('spot exit guard started', { intervalMs: exitIntervalMs });
  // 기동 직후 1회 즉시 점검: 재기동 사이에 손절가를 이탈한 포지션을 바로 정리한다.
  void exitTick();
  return timer;
}

export type CryptoPilotExitOutcome = {
  status: 'NO_OPEN_POSITION' | 'HELD' | 'EXIT_REQUESTED' | 'EXIT_FAILED';
  exits: Array<{ symbol: string; side: string; reason: string; quantity: number;
    outcome: string; planId?: string }>;
};

/**
 * 현물(Upbit)은 거래소 손절주문을 붙일 수 없다. 그래서 파일럿이 직접 감시한다.
 * **파일럿이 만든 계획의 체결분만** 대상으로 하며, 기존 보유(수동/과거)에는
 * 절대 손대지 않는다. 손절/목표 도달 시에만 reduceOnly 매도 계획을 만들어 실행한다.
 */
export async function runCryptoSpotExitGuard(input: {
  repository: TradingRepository;
  automation: TradeAutomationService;
  execution: TradeExecutionService;
  userId: string;
  nowMs?: number;
  price?: (symbol: string) => Promise<number | null>;
}): Promise<CryptoPilotExitOutcome> {
  const nowMs = input.nowMs ?? Date.now();
  const [plans, orders, policy] = await Promise.all([
    input.repository.listPlans(input.userId),
    input.repository.listOrders(input.userId),
    input.repository.getPolicy(input.userId),
  ]);
  // 진입 계획(매수)만 포지션 후보로 본다. 청산 계획 자체는 감시 대상이 아니다.
  const pilotPlans = plans.filter((plan) => plan.strategyId === CRYPTO_AUTO_PILOT_STRATEGY_ID
    // 파일럿이 만든 계획만 청산 대상이다. strategyId 만 보면 오너 검증주문처럼
    // 같은 id 를 쓰는 수동 매수까지 자동 청산 대상이 되어 대표님 보유가 팔린다.
    && (plan.signalReasons ?? []).includes(CRYPTO_AUTO_PILOT_PLAN_MARKER)
    && plan.exchange === 'upbit' && plan.accountMode === 'live'
    && plan.side === 'buy' && plan.reduceOnly !== true);
  const exits: CryptoPilotExitOutcome['exits'] = [];
  let openCount = 0;

  for (const plan of pilotPlans) {
    const entry = orders.find((order) => order.planId === plan.id
      && order.state === 'FILLED' && order.filledQuantity > 0);
    if (!entry) continue;
    // 이미 청산 계획을 낸 종목은 다시 건드리지 않는다.
    const alreadyExited = orders.some((order) => order.state !== 'REJECTED'
      && order.createdAt > entry.createdAt
      && plans.some((candidate) => candidate.id === order.planId
        && candidate.strategyId === CRYPTO_AUTO_PILOT_STRATEGY_ID
        && candidate.reduceOnly === true
        && candidate.symbol.toUpperCase() === plan.symbol.toUpperCase()));
    if (alreadyExited) continue;
    openCount += 1;
    const last = input.price ? await input.price(plan.symbol) : null;
    if (last === null || !Number.isFinite(last) || last <= 0) {
      exits.push({ symbol: plan.symbol, side: 'sell', reason: 'PRICE_UNAVAILABLE',
        quantity: entry.filledQuantity, outcome: 'SKIPPED' });
      continue;
    }
    const stop = Number(plan.stopPrice);
    const target = Number(plan.targetPrices.at(-1));
    const reason = Number.isFinite(stop) && last <= stop ? 'CRYPTO_PILOT_STOP_LOSS'
      : Number.isFinite(target) && target > 0 && last >= target ? 'CRYPTO_PILOT_TAKE_PROFIT'
        : null;
    if (!reason) {
      exits.push({ symbol: plan.symbol, side: 'sell', reason: 'WITHIN_RANGE',
        quantity: entry.filledQuantity, outcome: 'HELD' });
      continue;
    }
    const exitInput: TradingPlanInput = {
      exchange: 'upbit', accountMode: 'live', market: 'KRW',
      strategyId: CRYPTO_AUTO_PILOT_STRATEGY_ID,
      signalId: `crypto-pilot-exit-${plan.symbol}-${Date.now()}`,
      symbol: plan.symbol, side: 'sell', orderType: 'market',
      quantity: entry.filledQuantity,
      quoteAmount: null,
      estimatedKrw: Math.max(1, Math.round(entry.filledQuantity * last)),
      stopPrice: last, targetPrices: [], splitRatios: [1],
      leverage: null, marginMode: null, reduceOnly: true,
      executionMode: 'automatic',
      estimatedSlippagePercent: 0.05, averageSpreadPercent: 0.1,
      signalReasons: [reason, 'CRYPTO_PILOT_SPOT_EXIT_GUARD'],
      marketSnapshot: {
        observedAt: new Date(nowMs).toISOString(), dataDelayMs: 3_000,
        oneMinuteMovePercent: 0, spreadPercent: 0.1, orderbookGapPercent: 0.1,
        halted: false, availableBalance: 0, accountValueKrw: 0,
        dailyPnlPercent: 0, assetExposurePercent: 0, openPositionCount: 0,
        dailyOrderCount: 0, consecutiveLosses: 0, signalState: 'entry_ready',
      },
    } as unknown as TradingPlanInput;
    try {
      const created = await input.automation.createPlan(input.userId, exitInput, policy, false);
      if (!created.plan) {
        exits.push({ symbol: plan.symbol, side: 'sell', reason, quantity: entry.filledQuantity,
          outcome: `PLAN_BLOCKED:${(created.decision.blockCodes ?? []).join(',')}` });
        continue;
      }
      const submitted = created.plan.state === 'APPROVAL_PENDING'
        ? await input.automation.beginAutomaticPlan(input.userId, created.plan.id) : created.plan;
      if (submitted.state !== 'SUBMITTED') {
        exits.push({ symbol: plan.symbol, side: 'sell', reason, quantity: entry.filledQuantity,
          outcome: `PLAN_STATE_${submitted.state}`, planId: submitted.id });
        continue;
      }
      const { order } = await input.automation.createOrder(input.userId, submitted);
      const executed = await input.execution.execute(input.userId, submitted, order);
      exits.push({ symbol: plan.symbol, side: 'sell', reason, quantity: entry.filledQuantity,
        outcome: `EXECUTED_${executed.state}`, planId: submitted.id });
      return { status: 'EXIT_REQUESTED', exits };
    } catch (error) {
      exits.push({ symbol: plan.symbol, side: 'sell', reason, quantity: entry.filledQuantity,
        outcome: `ERROR:${error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN'}` });
      return { status: 'EXIT_FAILED', exits };
    }
  }
  if (openCount === 0) return { status: 'NO_OPEN_POSITION', exits };
  return { status: exits.some((row) => row.outcome === 'HELD') ? 'HELD' : 'NO_OPEN_POSITION', exits };
}

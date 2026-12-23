import { floorQuantityToRules } from './trading-risk-engine.service';
import type { ClosePaperPositionAction, PaperCandle, PaperFill, PaperFillReason, PaperOrder, PaperPosition, PaperTradingActionResult, PaperTradingState, ProcessPaperCandleAction } from './paper-trading.types';
import { EPSILON, MARKET_FRESHNESS_MS, MODE, PaperTradingError, adverseFillPrice, finite, isFresh, limitFillPrice, positive, referencePrice, toIso, unique } from './paper-trading-core.service';
import { closePositionInternal, createPositionFromOrder, recalculateAccount, updateExcursions } from './paper-trading-position.service';

function pendingOrderTrigger(order: PaperOrder, candle: PaperCandle) {
  if (order.orderType === 'limit') {
    const limit = order.requestedPrice as number;
    const triggered = order.side === 'long' ? candle.low <= limit : candle.high >= limit;
    if (!triggered) return null;
    const reference = order.side === 'long'
      ? (candle.open <= limit ? candle.open : limit)
      : (candle.open >= limit ? candle.open : limit);
    return { reference, fill: limitFillPrice(reference, limit, order.side, order.slippageRate), reason: 'limit' as const };
  }
  if (order.orderType === 'stop_market') {
    const trigger = order.triggerPrice as number;
    const triggered = order.side === 'long' ? candle.high >= trigger : candle.low <= trigger;
    if (!triggered) return null;
    const reference = order.side === 'long'
      ? (candle.open >= trigger ? candle.open : trigger)
      : (candle.open <= trigger ? candle.open : trigger);
    return { reference, fill: adverseFillPrice(reference, order.side, order.slippageRate, 'entry'), reason: 'stop_trigger' as const };
  }
  return null;
}

function stopReference(position: PaperPosition, candle: PaperCandle) {
  return position.side === 'long'
    ? (candle.open <= position.stopLossPrice ? candle.open : position.stopLossPrice)
    : (candle.open >= position.stopLossPrice ? candle.open : position.stopLossPrice);
}

function targetReference(position: PaperPosition, candle: PaperCandle, target: number) {
  return position.side === 'long'
    ? (candle.open >= target ? candle.open : target)
    : (candle.open <= target ? candle.open : target);
}

export function processCandle(state: PaperTradingState, action: ProcessPaperCandleAction, now: Date): PaperTradingActionResult {
  const candle = action.candle;
  if (!candle.isClosed) throw new PaperTradingError('CANDLE_NOT_CLOSED', '완료된 캔들만 모의체결에 사용할 수 있습니다.');
  if (![candle.timestamp, candle.open, candle.high, candle.low, candle.close].every(finite)
    || !(candle.timestamp > 0) || !(candle.low > 0) || candle.low > candle.high
    || candle.open < candle.low || candle.open > candle.high || candle.close < candle.low || candle.close > candle.high) {
    throw new PaperTradingError('INVALID_CANDLE', '완료 캔들 값이 올바르지 않습니다.');
  }
  const at = new Date(candle.timestamp).toISOString();
  const fills: PaperFill[] = [];
  const openedPositionIds = new Set<string>();
  let lastOrder: PaperOrder | null = null;
  let lastPosition: PaperPosition | null = null;

  // A candle that opened before the order (or position) existed must never fill
  // or stop it: its high/low were already known when the order was placed.
  const startedBeforeCandle = (iso: string) => {
    const startedAt = Date.parse(iso);
    return !Number.isFinite(startedAt) || startedAt <= candle.timestamp;
  };

  for (const order of state.orders.filter((item) => item.status === 'pending' && item.symbol === candle.symbol
    && startedBeforeCandle(item.submittedAt))) {
    const trigger = pendingOrderTrigger(order, candle);
    if (!trigger) continue;
    try {
      const opened = createPositionFromOrder(state, order, trigger.reference, trigger.fill, trigger.reason, `${action.eventId}:${order.id}`, at);
      fills.push(opened.fill);
      openedPositionIds.add(opened.position.id);
      lastOrder = order;
      lastPosition = opened.position;
    } catch (error) {
      if (!(error instanceof PaperTradingError)) throw error;
      order.rejectionCodes = unique([...order.rejectionCodes, error.code]);
      order.warnings = unique([...order.warnings, error.message]);
      lastOrder = order;
    }
  }

  for (const position of state.positions.filter((item) => item.status !== 'closed' && item.symbol === candle.symbol
    && startedBeforeCandle(item.openedAt))) {
    position.currentPrice = candle.close;
    updateExcursions(position, candle.high, candle.low);
    if (openedPositionIds.has(position.id)) continue;

    const stopHit = position.side === 'long'
      ? candle.low <= position.stopLossPrice
      : candle.high >= position.stopLossPrice;
    const target1 = position.takeProfitPrice1 ?? null;
    const target2 = position.takeProfitPrice2 ?? null;
    const target1Hit = target1 != null && (position.side === 'long' ? candle.high >= target1 : candle.low <= target1);
    const target2Hit = target2 != null && (position.side === 'long' ? candle.high >= target2 : candle.low <= target2);

    if (stopHit) {
      fills.push(closePositionInternal(
        state,
        position,
        position.remainingQuantity,
        stopReference(position, candle),
        'stop_loss',
        `${action.eventId}:${position.id}:stop`,
        at,
      ));
      lastPosition = position;
      continue;
    }

    if (target1Hit && !position.target1Executed && position.remainingQuantity > EPSILON) {
      const targetQuantity = Math.min(
        position.remainingQuantity,
        floorQuantityToRules(position.quantity * position.targetClosePercent1 / 100, null, 8),
      );
      if (targetQuantity > EPSILON) {
        fills.push(closePositionInternal(
          state,
          position,
          targetQuantity,
          targetReference(position, candle, target1 as number),
          'take_profit',
          `${action.eventId}:${position.id}:tp1`,
          at,
        ));
      }
      position.target1Executed = true;
      // 1차 목표 분할 익절 후 잔량은 본전 스톱으로 보호한다(백테스트 split50 규칙과 동일).
      if (position.breakevenAfterTarget1 && position.remainingQuantity > EPSILON) {
        position.stopLossPrice = position.entryPrice;
        position.stopMovedToBreakeven = true;
      }
      lastPosition = position;
    }

    if (target2Hit && !position.target2Executed && position.remainingQuantity > EPSILON) {
      fills.push(closePositionInternal(
        state,
        position,
        position.remainingQuantity,
        targetReference(position, candle, target2 as number),
        'take_profit',
        `${action.eventId}:${position.id}:tp2`,
        at,
      ));
      position.target2Executed = true;
      lastPosition = position;
    }

    // 보유 시간 청산: 지평(예 4H 24시간·1D 5거래일)이 지나면 남은 물량을 종가로 닫는다.
    const maxHoldingHours = Number(position.maxHoldingHours);
    const openedAtMs = Date.parse(position.openedAt);
    if (position.status !== 'closed' && position.remainingQuantity > EPSILON
      && Number.isFinite(maxHoldingHours) && maxHoldingHours > 0
      && Number.isFinite(openedAtMs) && candle.timestamp - openedAtMs >= maxHoldingHours * 3_600_000) {
      fills.push(closePositionInternal(
        state,
        position,
        position.remainingQuantity,
        candle.close,
        'time_exit',
        `${action.eventId}:${position.id}:time_exit`,
        at,
      ));
      lastPosition = position;
    }
  }

  recalculateAccount(state, at);
  return {
    ok: true,
    mode: MODE,
    orderSubmitted: false,
    exchangeRequestSent: false,
    state,
    order: lastOrder,
    position: lastPosition,
    fills,
    warnings: unique(action.market?.warnings ?? []),
    duplicateEvent: false,
  };
}

export function closePosition(state: PaperTradingState, action: ClosePaperPositionAction, now: Date, canonical?: NonNullable<ReturnType<typeof import('./manual-paper-canonical-contract.service').prepareManualPaperCanonicalEvidence>>): PaperTradingActionResult {
  const at = toIso(action.at, now);
  const position = state.positions.find((item) => item.id === action.positionId);
  if (!position) throw new PaperTradingError('POSITION_NOT_FOUND', '청산할 모의포지션을 찾을 수 없습니다.');
  const positionSymbol = String(position.symbol ?? '').trim().toUpperCase();
  const marketSymbol = String(action.market.symbol ?? '').trim().toUpperCase();
  if (!positionSymbol || marketSymbol !== positionSymbol) {
    throw new PaperTradingError('MARKET_SYMBOL_MISMATCH', '모의포지션 종목과 청산 시장 데이터 종목이 일치하지 않습니다.');
  }
  if (action.market.status !== 'live' || !isFresh(action.market.updatedAt, now, MARKET_FRESHNESS_MS)) {
    throw new PaperTradingError('DATA_NOT_LIVE', '실시간 시장 데이터가 아니므로 모의청산을 처리하지 않습니다.');
  }
  const warnings = [...(action.market.warnings ?? [])];
  const reference = referencePrice(action.market, position.side === 'long' ? 'short' : 'long', warnings);
  if (reference == null) throw new PaperTradingError('MARKET_PRICE_UNAVAILABLE', '청산 기준가격을 확인할 수 없습니다.');
  let requestedQuantity: number = action.quantity ?? position.remainingQuantity;
  if (action.percentage != null) requestedQuantity = position.remainingQuantity * action.percentage / 100;
  const quantity = floorQuantityToRules(requestedQuantity, null, 8);
  const reason: PaperFillReason = quantity + EPSILON < position.remainingQuantity
    ? 'partial_close'
    : action.reason ?? 'manual_close';
  const fill = closePositionInternal(state, position, quantity, reference, reason, action.eventId, at, canonical);
  return {
    ok: true,
    mode: MODE,
    orderSubmitted: false,
    exchangeRequestSent: false,
    state,
    order: state.orders.find((item) => item.id === position.orderId) ?? null,
    position,
    fills: [fill],
    warnings: unique(warnings),
    duplicateEvent: false,
  };
}

// src/services/trading-risk-engine.service.ts
var TRADING_RISK_POLICY = Object.freeze({
  riskWarningPercent: 0.5,
  maximumRiskPercent: 1,
  minimumRiskReward: 1,
  warningRiskReward: 1.5,
  dailyLossLimitPercent: 1,
  weeklyLossLimitPercent: 3,
  consecutiveLossLimit: 3,
  totalExposureMultiple: 3,
  sameDirectionExposureMultiple: 2,
  defaultMaintenanceMarginRate: 5e-3,
  minimumStopLiquidationBufferPercent: 0.5,
  maximumAdjustmentIterations: 1e3,
  cryptoFuturesAppMaximumLeverage: 10
});
var DATA_STATUSES = /* @__PURE__ */ new Set([
  "live",
  "delayed",
  "cached",
  "disconnected",
  "error",
  "insufficient"
]);
var unique = (values) => [...new Set(values)];
function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function positiveOptional(value) {
  return value == null || finite(value) && value > 0;
}
function nonNegativeOptional(value) {
  return value == null || finite(value) && value >= 0;
}
function validPrecision(value) {
  return value == null || finite(value) && Number.isInteger(value) && value >= 0 && value <= 12;
}
function decimalPlaces(value) {
  const text3 = value.toString().toLowerCase();
  if (text3.includes("e-")) return Math.min(12, Number(text3.split("e-")[1] ?? 0));
  return Math.min(12, text3.includes(".") ? text3.split(".")[1]?.length ?? 0 : 0);
}
function effectiveQuantityStep(quantityStep, quantityPrecision) {
  const precisionStep = quantityPrecision == null ? null : 10 ** -quantityPrecision;
  const candidates = [quantityStep, precisionStep].filter((value) => finite(value) && value > 0);
  return candidates.length ? Math.max(...candidates) : null;
}
function floorQuantityToRules(value, quantityStep, quantityPrecision) {
  if (!finite(value) || value <= 0) return 0;
  const step = effectiveQuantityStep(quantityStep, quantityPrecision);
  if (step == null) return value;
  const decimals = Math.min(
    12,
    Math.max(decimalPlaces(step), quantityPrecision ?? 0)
  );
  const scale = 10 ** decimals;
  const stepUnits = Math.max(1, Math.round(step * scale));
  const valueUnits = Math.floor(value * scale + 1e-9);
  const flooredUnits = Math.floor(valueUnits / stepUnits) * stepUnits;
  return Number((flooredUnits / scale).toFixed(decimals));
}
function baseResult(calculatedAt) {
  return {
    allowed: false,
    blockCodes: [],
    warnings: [],
    maximumRiskAmount: null,
    stopDistance: null,
    stopDistancePercent: null,
    rawQuantity: null,
    recommendedQuantity: null,
    notionalValue: null,
    requiredMargin: null,
    estimatedEntryFee: null,
    estimatedExitFeeAtStop: null,
    estimatedSlippageCost: null,
    estimatedFundingCost: null,
    estimatedMaximumLoss: null,
    actualRiskPercent: null,
    estimatedProfit1: null,
    estimatedProfit2: null,
    riskReward1: null,
    riskReward2: null,
    breakEvenPrice: null,
    estimatedLiquidationPrice: null,
    stopToLiquidationDistancePercent: null,
    effectiveQuantityStep: null,
    appMaximumLeverage: null,
    exchangeMaximumLeverage: null,
    calculatedAt
  };
}
function addBlock(blocks, code) {
  if (!blocks.includes(code)) blocks.push(code);
}
function validateRiskEngineInput(input) {
  const blocks = [];
  if (!finite(input.accountBalance) || input.accountBalance <= 0) {
    addBlock(blocks, "INVALID_ACCOUNT_BALANCE");
  }
  if (!finite(input.entryPrice) || input.entryPrice <= 0) {
    addBlock(blocks, "INVALID_ENTRY_PRICE");
  }
  if (!finite(input.leverage) || input.leverage < 1) {
    addBlock(blocks, "INVALID_LEVERAGE");
  }
  if (!finite(input.riskPercent) || input.riskPercent <= 0 || input.riskPercent > TRADING_RISK_POLICY.maximumRiskPercent) {
    addBlock(blocks, "INVALID_RISK_PERCENT");
  }
  if (!finite(input.stopLossPrice) || input.stopLossPrice <= 0) {
    addBlock(blocks, "INVALID_STOP_LOSS");
  } else if (input.side === "long" && input.stopLossPrice >= input.entryPrice || input.side === "short" && input.stopLossPrice <= input.entryPrice) {
    addBlock(blocks, "INVALID_STOP_LOSS");
  }
  for (const target of [input.targetPrice1, input.targetPrice2]) {
    if (target == null) continue;
    if (!finite(target) || target <= 0 || input.side === "long" && target <= input.entryPrice || input.side === "short" && target >= input.entryPrice) {
      addBlock(blocks, "INVALID_TARGET_PRICE");
    }
  }
  const costRates = [
    input.entryFeeRate,
    input.exitFeeRate,
    input.slippageRate,
    input.estimatedFundingRate
  ];
  if (costRates.some((value) => !finite(value)) || costRates.slice(0, 3).some((value) => value < 0)) {
    addBlock(blocks, "INVALID_COST_RATE");
  }
  if (!positiveOptional(input.quantityStep) || !validPrecision(input.quantityPrecision)) {
    addBlock(blocks, "MINIMUM_QUANTITY");
  }
  if (!positiveOptional(input.minimumQuantity)) addBlock(blocks, "MINIMUM_QUANTITY");
  if (!positiveOptional(input.minimumNotional)) addBlock(blocks, "MINIMUM_NOTIONAL");
  if (!positiveOptional(input.maximumLeverage) || !positiveOptional(input.appMaximumLeverage)) {
    addBlock(blocks, "INVALID_LEVERAGE");
  }
  if (input.contractRulesStatus != null && !DATA_STATUSES.has(input.contractRulesStatus)) {
    addBlock(blocks, "CONTRACT_RULES_NOT_LIVE");
  }
  if (!nonNegativeOptional(input.openExposure) || !nonNegativeOptional(input.sameDirectionExposure)) {
    addBlock(blocks, "EXPOSURE_LIMIT");
  }
  if (!nonNegativeOptional(input.consecutiveLosses)) {
    addBlock(blocks, "CONSECUTIVE_LOSS_LIMIT");
  }
  if (input.dailyRealizedPnl != null && !finite(input.dailyRealizedPnl)) {
    addBlock(blocks, "DAILY_LOSS_LIMIT");
  }
  if (input.weeklyRealizedPnl != null && !finite(input.weeklyRealizedPnl)) {
    addBlock(blocks, "WEEKLY_LOSS_LIMIT");
  }
  return blocks;
}
function calculateBreakEven(input) {
  const entryCostRate = input.entryFeeRate + input.slippageRate;
  const exitCostRate = input.exitFeeRate + input.slippageRate;
  if (input.side === "long") {
    const denominator2 = 1 - exitCostRate;
    if (!(denominator2 > 0)) return null;
    const value2 = input.entryPrice * (1 + entryCostRate) / denominator2;
    return Number.isFinite(value2) && value2 > 0 ? value2 : null;
  }
  const denominator = 1 + exitCostRate;
  if (!(denominator > 0)) return null;
  const value = input.entryPrice * (1 - entryCostRate) / denominator;
  return Number.isFinite(value) && value > 0 ? value : null;
}
function calculateTargetProfit(input, quantity, target, entryFee, fundingCost) {
  if (target == null || !finite(target) || !(quantity > 0)) return null;
  const gross = input.side === "long" ? (target - input.entryPrice) * quantity : (input.entryPrice - target) * quantity;
  const exitFee = target * quantity * input.exitFeeRate;
  const slippage = (input.entryPrice + target) * quantity * input.slippageRate;
  const profit = gross - entryFee - exitFee - slippage - fundingCost;
  return Number.isFinite(profit) ? profit : null;
}
function liquidationPreview(input) {
  if (input.market !== "crypto-futures") {
    return { price: null, bufferPercent: null, assumedMaintenance: false };
  }
  const suppliedMaintenance = input.maintenanceMarginRate;
  const maintenanceRate = suppliedMaintenance != null && finite(suppliedMaintenance) && suppliedMaintenance >= 0 && suppliedMaintenance < 1 ? suppliedMaintenance : TRADING_RISK_POLICY.defaultMaintenanceMarginRate;
  const raw = input.side === "long" ? input.entryPrice * (1 - 1 / input.leverage + maintenanceRate) : input.entryPrice * (1 + 1 / input.leverage - maintenanceRate);
  const price = Number.isFinite(raw) ? Math.max(0, raw) : null;
  if (price == null) return { price: null, bufferPercent: null, assumedMaintenance: suppliedMaintenance == null };
  const favorableBuffer = input.side === "long" ? input.stopLossPrice - price : price - input.stopLossPrice;
  const bufferPercent = favorableBuffer / input.entryPrice * 100;
  return {
    price,
    bufferPercent: Number.isFinite(bufferPercent) ? bufferPercent : null,
    assumedMaintenance: suppliedMaintenance == null
  };
}
function calculateTradingRisk(input, now = /* @__PURE__ */ new Date()) {
  const result3 = baseResult(now.toISOString());
  const blocks = validateRiskEngineInput(input);
  const warnings = [];
  const fatalInputBlocks = [
    "INVALID_ACCOUNT_BALANCE",
    "INVALID_ENTRY_PRICE",
    "INVALID_STOP_LOSS",
    "INVALID_TARGET_PRICE",
    "INVALID_LEVERAGE",
    "INVALID_RISK_PERCENT",
    "INVALID_COST_RATE"
  ];
  if (blocks.some((code) => fatalInputBlocks.includes(code))) {
    result3.blockCodes = unique(blocks);
    result3.warnings = ["입력값을 수정한 뒤 다시 계산하세요."];
    return result3;
  }
  const appMaximumLeverage = input.market === "crypto-futures" ? input.appMaximumLeverage ?? TRADING_RISK_POLICY.cryptoFuturesAppMaximumLeverage : input.appMaximumLeverage ?? null;
  result3.appMaximumLeverage = appMaximumLeverage;
  result3.exchangeMaximumLeverage = input.maximumLeverage ?? null;
  if (appMaximumLeverage != null && input.leverage > appMaximumLeverage) {
    addBlock(blocks, "LEVERAGE_EXCEEDS_APP_LIMIT");
  }
  if (input.maximumLeverage != null && input.leverage > input.maximumLeverage) {
    addBlock(blocks, "LEVERAGE_EXCEEDS_EXCHANGE_LIMIT");
  }
  if (input.contractRulesStatus != null && input.contractRulesStatus !== "live") {
    addBlock(blocks, "CONTRACT_RULES_NOT_LIVE");
    warnings.push(
      input.contractRulesStatus === "cached" ? "캐시 계약 규칙은 확인용으로만 사용하며 진입 가능 판정은 차단합니다." : `계약 규칙 상태가 ${input.contractRulesStatus}이므로 진입 가능 판정을 차단합니다.`
    );
  }
  const maximumRiskAmount = input.accountBalance * (input.riskPercent / 100);
  const stopDistance = input.side === "long" ? input.entryPrice - input.stopLossPrice : input.stopLossPrice - input.entryPrice;
  const stopDistancePercent = stopDistance / input.entryPrice * 100;
  const perUnitEntryFee = input.entryPrice * input.entryFeeRate;
  const perUnitExitFee = input.stopLossPrice * input.exitFeeRate;
  const perUnitSlippage = (input.entryPrice + input.stopLossPrice) * input.slippageRate;
  const perUnitFunding = input.entryPrice * Math.abs(input.estimatedFundingRate);
  const perUnitMaximumLoss = stopDistance + perUnitEntryFee + perUnitExitFee + perUnitSlippage + perUnitFunding;
  result3.maximumRiskAmount = maximumRiskAmount;
  result3.stopDistance = stopDistance;
  result3.stopDistancePercent = stopDistancePercent;
  if (!(perUnitMaximumLoss > 0) || !Number.isFinite(perUnitMaximumLoss)) {
    addBlock(blocks, "INVALID_STOP_LOSS");
    result3.blockCodes = unique(blocks);
    result3.warnings = ["수량당 총 손실 비용을 계산할 수 없습니다."];
    return result3;
  }
  const rawQuantity = maximumRiskAmount / perUnitMaximumLoss;
  const step = effectiveQuantityStep(input.quantityStep, input.quantityPrecision);
  result3.effectiveQuantityStep = step;
  let recommendedQuantity = floorQuantityToRules(
    rawQuantity,
    input.quantityStep,
    input.quantityPrecision
  );
  const costsFor = (quantity) => {
    const notional = input.entryPrice * quantity;
    const entryFee = notional * input.entryFeeRate;
    const exitFee = input.stopLossPrice * quantity * input.exitFeeRate;
    const slippage = (input.entryPrice + input.stopLossPrice) * quantity * input.slippageRate;
    const funding = notional * Math.abs(input.estimatedFundingRate);
    const maximumLoss = stopDistance * quantity + entryFee + exitFee + slippage + funding;
    return { notional, entryFee, exitFee, slippage, funding, maximumLoss };
  };
  let costs = costsFor(recommendedQuantity);
  const tolerance = Math.max(1e-10, maximumRiskAmount * 1e-12);
  let iterations = 0;
  while (step != null && recommendedQuantity > 0 && costs.maximumLoss > maximumRiskAmount + tolerance && iterations < TRADING_RISK_POLICY.maximumAdjustmentIterations) {
    recommendedQuantity = floorQuantityToRules(
      recommendedQuantity - step,
      step,
      input.quantityPrecision
    );
    costs = costsFor(recommendedQuantity);
    iterations += 1;
  }
  if (step == null && costs.maximumLoss > maximumRiskAmount + tolerance) {
    recommendedQuantity = rawQuantity * (maximumRiskAmount / costs.maximumLoss) * (1 - 1e-12);
    costs = costsFor(recommendedQuantity);
  }
  result3.rawQuantity = Number.isFinite(rawQuantity) ? rawQuantity : null;
  result3.recommendedQuantity = Number.isFinite(recommendedQuantity) ? recommendedQuantity : null;
  result3.notionalValue = Number.isFinite(costs.notional) ? costs.notional : null;
  result3.requiredMargin = Number.isFinite(costs.notional / input.leverage) ? costs.notional / input.leverage : null;
  result3.estimatedEntryFee = Number.isFinite(costs.entryFee) ? costs.entryFee : null;
  result3.estimatedExitFeeAtStop = Number.isFinite(costs.exitFee) ? costs.exitFee : null;
  result3.estimatedSlippageCost = Number.isFinite(costs.slippage) ? costs.slippage : null;
  result3.estimatedFundingCost = Number.isFinite(costs.funding) ? costs.funding : null;
  result3.estimatedMaximumLoss = Number.isFinite(costs.maximumLoss) ? costs.maximumLoss : null;
  result3.actualRiskPercent = Number.isFinite(costs.maximumLoss / input.accountBalance * 100) ? costs.maximumLoss / input.accountBalance * 100 : null;
  if (input.riskPercent > TRADING_RISK_POLICY.riskWarningPercent) {
    warnings.push(
      `1회 허용 위험률 ${input.riskPercent}%는 권장 경고 기준 ${TRADING_RISK_POLICY.riskWarningPercent}%를 초과합니다.`
    );
  }
  if (input.quantityStep == null || input.minimumQuantity == null || input.minimumNotional == null) {
    warnings.push("거래소 최소 주문 규칙을 확인할 수 없습니다.");
  }
  if (input.minimumQuantity != null && recommendedQuantity < input.minimumQuantity) {
    addBlock(blocks, "MINIMUM_QUANTITY");
  }
  if (input.minimumNotional != null && costs.notional < input.minimumNotional) {
    addBlock(blocks, "MINIMUM_NOTIONAL");
  }
  const dailyPnl = input.dailyRealizedPnl ?? 0;
  const weeklyPnl = input.weeklyRealizedPnl ?? 0;
  const dailyLimitAmount = input.accountBalance * TRADING_RISK_POLICY.dailyLossLimitPercent / 100;
  const weeklyLimitAmount = input.accountBalance * TRADING_RISK_POLICY.weeklyLossLimitPercent / 100;
  if (dailyPnl <= -dailyLimitAmount) addBlock(blocks, "DAILY_LOSS_LIMIT");
  if (weeklyPnl <= -weeklyLimitAmount) addBlock(blocks, "WEEKLY_LOSS_LIMIT");
  if ((input.consecutiveLosses ?? 0) >= TRADING_RISK_POLICY.consecutiveLossLimit) {
    addBlock(blocks, "CONSECUTIVE_LOSS_LIMIT");
  }
  const totalExposure = (input.openExposure ?? 0) + costs.notional;
  const directionExposure = (input.sameDirectionExposure ?? 0) + costs.notional;
  if (totalExposure > input.accountBalance * TRADING_RISK_POLICY.totalExposureMultiple || directionExposure > input.accountBalance * TRADING_RISK_POLICY.sameDirectionExposureMultiple) {
    addBlock(blocks, "EXPOSURE_LIMIT");
  }
  const dataStatus = input.dataStatus ?? "insufficient";
  if (dataStatus !== "live") {
    addBlock(blocks, "DATA_NOT_LIVE");
    warnings.push(
      dataStatus === "cached" ? "캐시 데이터는 확인용으로만 사용하며 진입 가능 판정은 차단합니다." : `데이터 상태가 ${dataStatus}이므로 진입 가능 판정을 차단합니다.`
    );
  }
  if (input.estimatedFundingRate !== 0) {
    const positive11 = input.estimatedFundingRate > 0;
    const likelyPays = positive11 && input.side === "long" || !positive11 && input.side === "short";
    warnings.push(
      `${positive11 ? "양(+)" : "음(-)"} 펀딩 기준으로 ${input.side === "long" ? "롱" : "숏"} 포지션은 ${likelyPays ? "지급 가능성" : "수취 가능성"}이 있으나, 최대 손실 계산에서는 보수적으로 비용으로 반영했습니다.`
    );
  }
  const profit1 = calculateTargetProfit(
    input,
    recommendedQuantity,
    input.targetPrice1,
    costs.entryFee,
    costs.funding
  );
  const profit2 = calculateTargetProfit(
    input,
    recommendedQuantity,
    input.targetPrice2,
    costs.entryFee,
    costs.funding
  );
  result3.estimatedProfit1 = profit1;
  result3.estimatedProfit2 = profit2;
  result3.riskReward1 = profit1 != null && costs.maximumLoss > 0 ? profit1 / costs.maximumLoss : null;
  result3.riskReward2 = profit2 != null && costs.maximumLoss > 0 ? profit2 / costs.maximumLoss : null;
  const primaryRiskReward = result3.riskReward1 ?? result3.riskReward2;
  if (primaryRiskReward == null) {
    warnings.push("목표가가 없어 손익비 기반 진입 판정은 적용하지 않았습니다.");
  } else if (primaryRiskReward < TRADING_RISK_POLICY.minimumRiskReward) {
    addBlock(blocks, "RISK_REWARD_TOO_LOW");
  } else if (primaryRiskReward < TRADING_RISK_POLICY.warningRiskReward) {
    warnings.push(
      `손익비 ${primaryRiskReward.toFixed(2)}는 강한 경고 구간(1.0 이상 1.5 미만)입니다.`
    );
  }
  const breakEvenPrice = calculateBreakEven(input);
  result3.breakEvenPrice = breakEvenPrice;
  if (breakEvenPrice == null) warnings.push("수수료와 슬리피지를 반영한 손익분기 가격을 계산할 수 없습니다.");
  const liquidation = liquidationPreview(input);
  result3.estimatedLiquidationPrice = liquidation.price;
  result3.stopToLiquidationDistancePercent = liquidation.bufferPercent;
  if (input.market === "crypto-futures") {
    warnings.push("실제 청산가격은 거래소 유지증거금, 계정 모드 및 포지션 상태에 따라 달라질 수 있습니다.");
    if (liquidation.assumedMaintenance) {
      warnings.push(
        `유지증거금률 정보가 없어 ${(TRADING_RISK_POLICY.defaultMaintenanceMarginRate * 100).toFixed(2)}%를 적용한 단순 근사입니다.`
      );
    }
    if (liquidation.bufferPercent == null || liquidation.bufferPercent < TRADING_RISK_POLICY.minimumStopLiquidationBufferPercent) {
      addBlock(blocks, "LIQUIDATION_TOO_CLOSE");
    }
  }
  if (result3.estimatedMaximumLoss == null || result3.maximumRiskAmount == null || result3.estimatedMaximumLoss > result3.maximumRiskAmount + tolerance) {
    addBlock(blocks, "INVALID_STOP_LOSS");
    warnings.push("최종 수량의 예상 최대손실이 허용 손실액 이내인지 확인할 수 없습니다.");
  }
  result3.blockCodes = unique(blocks);
  result3.warnings = unique(warnings);
  result3.allowed = result3.blockCodes.length === 0;
  return result3;
}

// src/services/paper-trading-core.service.ts
var PaperTradingError = class extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
    this.name = "PaperTradingError";
  }
};
var MARKET_FRESHNESS_MS = 6e4;
var CONTRACT_FRESHNESS_MS = 20 * 6e4;
var EPSILON = 1e-8;
var finite2 = (value) => typeof value === "number" && Number.isFinite(value);
var positive = (value) => finite2(value) && value > 0;
var nonNegative = (value) => finite2(value) && value >= 0;
function isFresh(updatedAt, now, limitMs) {
  const timestamp3 = Date.parse(updatedAt);
  return Number.isFinite(timestamp3) && now.getTime() >= timestamp3 && now.getTime() - timestamp3 <= limitMs;
}
function validateState(state) {
  if (!state || state.schemaVersion !== 1 || !state.account) {
    throw new PaperTradingError("INVALID_PAPER_STATE", "모의거래 상태 형식이 올바르지 않습니다.");
  }
  const accountNumbers = [
    state.account.initialBalance,
    state.account.cashBalance,
    state.account.realizedPnl,
    state.account.unrealizedPnl,
    state.account.equity,
    state.account.usedMargin,
    state.account.availableMargin
  ];
  if (accountNumbers.some((value) => !finite2(value)) || !(state.account.initialBalance > 0)) {
    throw new PaperTradingError("INVALID_PAPER_STATE", "모의계좌 계산값이 올바르지 않습니다.");
  }
  if (!Array.isArray(state.orders) || !Array.isArray(state.positions) || !Array.isArray(state.fills) || !Array.isArray(state.journal)) {
    throw new PaperTradingError("INVALID_PAPER_STATE", "모의거래 목록 형식이 올바르지 않습니다.");
  }
}
function validateOrderRequest(request) {
  const symbol = String(request.symbol ?? "").trim().toUpperCase();
  if (!(request.canonicalIdentity ? /^[A-Z0-9][A-Z0-9.:-]{1,39}$/ : /^[A-Z0-9]{2,20}$/).test(symbol)) {
    throw new PaperTradingError("INVALID_SYMBOL", "종목 형식이 올바르지 않습니다.");
  }
  if (!["long", "short"].includes(request.side)) {
    throw new PaperTradingError("INVALID_SIDE", "롱·숏 방향이 올바르지 않습니다.");
  }
  if (!["market", "limit", "stop_market"].includes(request.orderType)) {
    throw new PaperTradingError("INVALID_ORDER_TYPE", "모의주문 유형이 올바르지 않습니다.");
  }
  if (!positive(request.leverage) || !positive(request.stopLossPrice)) {
    throw new PaperTradingError("INVALID_ORDER_INPUT", "레버리지와 손절가는 0보다 커야 합니다.");
  }
  if (request.orderType === "limit" && !positive(request.requestedPrice)) {
    throw new PaperTradingError("INVALID_LIMIT_PRICE", "지정가 모의주문에는 지정가가 필요합니다.");
  }
  if (request.orderType === "stop_market" && !positive(request.triggerPrice)) {
    throw new PaperTradingError("INVALID_TRIGGER_PRICE", "스탑 시장가 모의주문에는 트리거 가격이 필요합니다.");
  }
  if (request.quantity != null && !positive(request.quantity)) {
    throw new PaperTradingError("INVALID_QUANTITY", "수량은 0보다 커야 합니다.");
  }
  for (const target of [request.takeProfitPrice1, request.takeProfitPrice2]) {
    if (target != null && !positive(target)) {
      throw new PaperTradingError("INVALID_TARGET_PRICE", "목표가는 0보다 커야 합니다.");
    }
  }
  const percent1 = request.targetClosePercent1 ?? (request.takeProfitPrice2 != null ? 50 : 100);
  const percent2 = request.targetClosePercent2 ?? (request.takeProfitPrice2 != null ? 50 : 0);
  if (!nonNegative(percent1) || !nonNegative(percent2) || percent1 > 100 || percent2 > 100 || percent1 + percent2 > 100 + EPSILON) {
    throw new PaperTradingError("INVALID_TARGET_ALLOCATION", "목표가별 청산 비율 합계는 100%를 넘을 수 없습니다.");
  }
  return {
    ...request,
    symbol,
    targetClosePercent1: percent1,
    targetClosePercent2: percent2
  };
}
function openExposure(state) {
  return state.positions.filter((position) => position.status !== "closed").reduce((sum, position) => sum + position.notionalValue, 0);
}
function sameDirectionExposure(state, side) {
  return state.positions.filter((position) => position.status !== "closed" && position.side === side).reduce((sum, position) => sum + position.notionalValue, 0);
}
function buildRiskInput(state, request, market, rules, supplied, entryPrice, now) {
  const marketStatus = market.status === "live" && isFresh(market.updatedAt, now, MARKET_FRESHNESS_MS) ? "live" : "delayed";
  const rulesStatus = rules.status === "live" && isFresh(rules.updatedAt, now, CONTRACT_FRESHNESS_MS) ? "live" : "delayed";
  return {
    ...supplied,
    market: "crypto-futures",
    symbol: request.symbol,
    side: request.side,
    accountBalance: state.account.equity,
    entryPrice,
    stopLossPrice: request.stopLossPrice,
    targetPrice1: request.takeProfitPrice1,
    targetPrice2: request.takeProfitPrice2,
    leverage: request.leverage,
    quantityStep: rules.quantityStep,
    quantityPrecision: rules.quantityPrecision,
    minimumQuantity: rules.minimumQuantity,
    minimumNotional: rules.minimumNotional,
    maintenanceMarginRate: rules.maintenanceMarginRate,
    maximumLeverage: rules.maximumLeverage,
    appMaximumLeverage: TRADING_RISK_POLICY.cryptoFuturesAppMaximumLeverage,
    contractRulesStatus: rulesStatus,
    dailyRealizedPnl: state.riskState.dailyRealizedPnl,
    weeklyRealizedPnl: state.riskState.weeklyRealizedPnl,
    consecutiveLosses: state.riskState.consecutiveLosses,
    openExposure: openExposure(state),
    sameDirectionExposure: sameDirectionExposure(state, request.side),
    dataStatus: marketStatus,
    estimatedFundingRate: finite2(market.fundingRate) ? market.fundingRate : supplied.estimatedFundingRate
  };
}

// src/services/scanner-paper-admission-evidence-bundle.service.ts
import { createHash } from "node:crypto";

// src/services/trade-paper-market-contract.service.ts
var EXPECTED_PROVIDER = Object.freeze({
  KR_STOCK: "toss",
  US_STOCK: "toss",
  CRYPTO_SPOT: "upbit",
  CRYPTO_FUTURES: "bitget"
});
var MARKETS = new Set(Object.keys(EXPECTED_PROVIDER));
var DIRECTIONS = /* @__PURE__ */ new Set(["BUY", "SELL", "EXIT", "LONG", "SHORT"]);
var PARTIAL_FILL_MODELS = /* @__PURE__ */ new Set(["NONE", "PRO_RATA", "ORDER_BOOK"]);
var DEFAULT_MAX_EVIDENCE_AGE_MS = 3e4;
function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function finitePositive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
function add(blockers, blocker) {
  if (!blockers.includes(blocker)) blockers.push(blocker);
}
function result(blockers) {
  const frozenBlockers = Object.freeze([...blockers]);
  return Object.freeze({
    ready: frozenBlockers.length === 0,
    status: frozenBlockers.length === 0 ? "READY" : "BLOCKED",
    blockers: frozenBlockers,
    simulatedOnly: true,
    liveOrderAllowed: false,
    orderSubmitted: false,
    privateTradingApiAllowed: false,
    privateProviderRequests: 0,
    liveAuthority: false
  });
}
function validatePaperReadiness(evidence, nowMs = Date.now(), maxEvidenceAgeMs = DEFAULT_MAX_EVIDENCE_AGE_MS) {
  const blockers = [];
  if (!isRecord(evidence)) return result(["EVIDENCE_INVALID"]);
  const market = evidence.market;
  if (typeof market !== "string" || !MARKETS.has(market)) {
    add(blockers, "MARKET_UNSUPPORTED");
    return result(blockers);
  }
  const canonicalMarket2 = market;
  if (evidence.provider !== EXPECTED_PROVIDER[canonicalMarket2]) add(blockers, "PROVIDER_MISMATCH");
  if (!nonEmptyString(evidence.providerProvenance)) add(blockers, "PROVIDER_PROVENANCE_REQUIRED");
  const direction = evidence.direction;
  if (typeof direction !== "string" || !DIRECTIONS.has(direction)) {
    add(blockers, "DIRECTION_UNSUPPORTED");
  } else if (canonicalMarket2 === "CRYPTO_FUTURES") {
    if (direction !== "LONG" && direction !== "SHORT") add(blockers, "DIRECTION_UNSUPPORTED");
  } else if (direction === "LONG" || direction === "SHORT") {
    add(blockers, "DIRECTION_UNSUPPORTED");
  } else if ((direction === "SELL" || direction === "EXIT") && evidence.isReducing !== true) {
    add(blockers, "REDUCING_EXIT_REQUIRED");
  }
  const observedAtMs = evidence.observedAtMs;
  if (!finitePositive(observedAtMs) || !finitePositive(nowMs) || !finitePositive(maxEvidenceAgeMs)) {
    add(blockers, "EVIDENCE_TIMESTAMP_INVALID");
  } else if (observedAtMs > nowMs) {
    add(blockers, "EVIDENCE_FROM_FUTURE");
  } else if (nowMs - observedAtMs > maxEvidenceAgeMs) {
    add(blockers, "EVIDENCE_STALE");
  }
  if (!nonEmptyString(evidence.costPolicyVersion)) add(blockers, "COST_POLICY_VERSION_REQUIRED");
  if (!finiteNonNegative(evidence.feePercent)) add(blockers, "FEE_PERCENT_INVALID");
  if (!finiteNonNegative(evidence.spreadPercent)) add(blockers, "SPREAD_PERCENT_INVALID");
  if (!finiteNonNegative(evidence.slippagePercent)) add(blockers, "SLIPPAGE_PERCENT_INVALID");
  if (!finitePositive(evidence.tickSize)) add(blockers, "TICK_SIZE_INVALID");
  if (!finitePositive(evidence.liquidity)) add(blockers, "LIQUIDITY_INVALID");
  if (typeof evidence.partialFillModel !== "string" || !PARTIAL_FILL_MODELS.has(evidence.partialFillModel)) {
    add(blockers, "PARTIAL_FILL_MODEL_REQUIRED");
  }
  if (canonicalMarket2 === "KR_STOCK" || canonicalMarket2 === "US_STOCK") {
    if (!nonEmptyString(evidence.sessionCalendarVersion)) add(blockers, "SESSION_CALENDAR_VERSION_REQUIRED");
    if (evidence.marketStatus !== "OPEN") add(blockers, "MARKET_NOT_OPEN");
    if (!nonEmptyString(evidence.taxPolicyVersion)) add(blockers, "TAX_POLICY_VERSION_REQUIRED");
    if (!finiteNonNegative(evidence.taxPercent)) add(blockers, "TAX_PERCENT_INVALID");
  } else if (canonicalMarket2 === "CRYPTO_SPOT") {
    if (!finitePositive(evidence.minimumOrderNotional)) add(blockers, "MINIMUM_ORDER_NOTIONAL_INVALID");
  } else {
    if (!finitePositive(evidence.minimumOrderQuantity)) add(blockers, "MINIMUM_ORDER_QUANTITY_INVALID");
    if (!finitePositive(evidence.quantityStep)) add(blockers, "QUANTITY_STEP_INVALID");
    if (!Number.isInteger(evidence.quantityPrecision) || Number(evidence.quantityPrecision) < 0) {
      add(blockers, "QUANTITY_PRECISION_INVALID");
    }
    if (!finitePositive(evidence.markPrice)) add(blockers, "MARK_PRICE_INVALID");
    if (typeof evidence.fundingRate !== "number" || !Number.isFinite(evidence.fundingRate)) {
      add(blockers, "FUNDING_RATE_INVALID");
    }
    if (!finitePositive(evidence.leverage)) add(blockers, "LEVERAGE_INVALID");
    if (evidence.marginMode !== "isolated" && evidence.marginMode !== "cross") add(blockers, "MARGIN_MODE_INVALID");
    if (!finitePositive(evidence.liquidationDistancePercent)) add(blockers, "LIQUIDATION_DISTANCE_INVALID");
  }
  return result(blockers);
}

// src/services/scanner-profit-cost-evidence-adapter.service.ts
var DEFAULT_MAX_EVIDENCE_AGE_MS2 = 3e4;
var QUALITIES = /* @__PURE__ */ new Set(["OBSERVED", "DOCUMENTED", "ESTIMATED", "NOT_APPLICABLE"]);
function nonEmptyString2(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function finiteNonNegative2(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function add2(blockers, blocker) {
  if (!blockers.includes(blocker)) blockers.push(blocker);
}
function notApplicable(value, source, observedAtMs) {
  return Object.freeze({ valuePercent: value, quality: "NOT_APPLICABLE", source, observedAtMs });
}
function derived(value, source, observedAtMs, quality = "OBSERVED") {
  return Object.freeze({ valuePercent: value, quality, source, observedAtMs });
}
function validateComponent(component, blockers, requiredBlocker, nowMs, maxEvidenceAgeMs) {
  if (!component) {
    add2(blockers, requiredBlocker);
    return false;
  }
  let valid = true;
  if (!finiteNonNegative2(component.valuePercent) || !QUALITIES.has(component.quality)) {
    add2(blockers, "COST_COMPONENT_INVALID");
    valid = false;
  }
  if (!nonEmptyString2(component.source)) {
    add2(blockers, "COST_COMPONENT_SOURCE_REQUIRED");
    valid = false;
  }
  if (!Number.isFinite(component.observedAtMs) || component.observedAtMs <= 0) {
    add2(blockers, "COST_COMPONENT_TIMESTAMP_INVALID");
    valid = false;
  } else if (component.observedAtMs > nowMs) {
    add2(blockers, "COST_COMPONENT_FROM_FUTURE");
    valid = false;
  } else if (nowMs - component.observedAtMs > maxEvidenceAgeMs) {
    add2(blockers, "COST_COMPONENT_STALE");
    valid = false;
  }
  if (component.quality === "NOT_APPLICABLE" && component.valuePercent !== 0) {
    add2(blockers, "NOT_APPLICABLE_COMPONENT_MUST_BE_ZERO");
    valid = false;
  }
  return valid;
}
function result2(blockers, policy = null, provenance = null) {
  return Object.freeze({
    status: blockers.length === 0 ? "READY" : "NOT_EVIDENCED",
    policy: blockers.length === 0 ? policy : null,
    provenance: blockers.length === 0 ? provenance : null,
    blockers: Object.freeze([...blockers]),
    executionAuthority: "NONE",
    orderSubmitted: false,
    exchangeRequestSent: false,
    privateApiUsed: false,
    liveTrading: false
  });
}
function buildScannerTradingCostPolicy(input) {
  const nowMs = input.nowMs ?? Date.now();
  const maxEvidenceAgeMs = input.maxEvidenceAgeMs ?? DEFAULT_MAX_EVIDENCE_AGE_MS2;
  const blockers = [];
  const readiness = validatePaperReadiness(input.paperEvidence, nowMs, maxEvidenceAgeMs);
  if (!readiness.ready) add2(blockers, "PAPER_READINESS_BLOCKED");
  const supplemental = input.supplemental;
  if (!nonEmptyString2(supplemental?.costPolicyId)) add2(blockers, "COST_POLICY_ID_REQUIRED");
  if (!Number.isFinite(supplemental?.observedAtMs) || supplemental.observedAtMs <= 0) {
    add2(blockers, "SUPPLEMENTAL_TIMESTAMP_INVALID");
  } else if (supplemental.observedAtMs > nowMs) {
    add2(blockers, "SUPPLEMENTAL_EVIDENCE_FROM_FUTURE");
  } else if (nowMs - supplemental.observedAtMs > maxEvidenceAgeMs) {
    add2(blockers, "SUPPLEMENTAL_EVIDENCE_STALE");
  }
  const latencyOk = validateComponent(
    supplemental?.latency,
    blockers,
    "LATENCY_EVIDENCE_REQUIRED",
    nowMs,
    maxEvidenceAgeMs
  );
  const liquidityOk = validateComponent(
    supplemental?.liquidityImpact,
    blockers,
    "LIQUIDITY_IMPACT_EVIDENCE_REQUIRED",
    nowMs,
    maxEvidenceAgeMs
  );
  const partialFillOk = validateComponent(
    supplemental?.partialFillImpact,
    blockers,
    "PARTIAL_FILL_IMPACT_EVIDENCE_REQUIRED",
    nowMs,
    maxEvidenceAgeMs
  );
  const paper = input.paperEvidence;
  let funding;
  if (paper.market === "CRYPTO_FUTURES") {
    const fundingOk = validateComponent(
      supplemental?.funding,
      blockers,
      "FUNDING_EVIDENCE_REQUIRED",
      nowMs,
      maxEvidenceAgeMs
    );
    if (!fundingOk) {
      funding = derived(0, "missing", nowMs, "ESTIMATED");
    } else {
      funding = supplemental.funding;
      if (funding.quality === "NOT_APPLICABLE" && funding.valuePercent !== 0) {
        add2(blockers, "FUNDING_NOT_APPLICABLE_ONLY_IF_EXPLICIT_ZERO");
      }
    }
  } else {
    funding = notApplicable(0, `market-contract:${paper.market}:funding-not-applicable`, paper.observedAtMs);
  }
  if (blockers.length > 0 || !latencyOk || !liquidityOk || !partialFillOk) return result2(blockers);
  const commission = derived(paper.feePercent, `${paper.providerProvenance}:fee`, paper.observedAtMs);
  const spread = derived(paper.spreadPercent, `${paper.providerProvenance}:spread`, paper.observedAtMs);
  const slippage = derived(paper.slippagePercent, `${paper.providerProvenance}:slippage`, paper.observedAtMs);
  const tax = paper.market === "KR_STOCK" || paper.market === "US_STOCK" ? derived(paper.taxPercent, `tax-policy:${paper.taxPolicyVersion}`, paper.observedAtMs, "DOCUMENTED") : notApplicable(0, `market-contract:${paper.market}:tax-not-applicable`, paper.observedAtMs);
  const policy = Object.freeze({
    id: supplemental.costPolicyId,
    market: paper.market,
    commissionPercent: commission.valuePercent,
    taxPercent: tax.valuePercent,
    spreadPercent: spread.valuePercent,
    slippagePercent: slippage.valuePercent,
    fundingPercent: funding.valuePercent,
    latencyPercent: supplemental.latency.valuePercent,
    liquidityImpactPercent: supplemental.liquidityImpact.valuePercent,
    partialFillImpactPercent: supplemental.partialFillImpact.valuePercent,
    source: "EXPLICIT_RUNTIME_POLICY"
  });
  const provenance = Object.freeze({
    market: paper.market,
    policyId: supplemental.costPolicyId,
    paperCostPolicyVersion: paper.costPolicyVersion,
    providerProvenance: paper.providerProvenance,
    taxPolicyVersion: paper.market === "KR_STOCK" || paper.market === "US_STOCK" ? paper.taxPolicyVersion : null,
    components: Object.freeze({
      commission,
      tax,
      spread,
      slippage,
      funding,
      latency: supplemental.latency,
      liquidityImpact: supplemental.liquidityImpact,
      partialFillImpact: supplemental.partialFillImpact
    })
  });
  return result2(blockers, policy, provenance);
}

// src/services/scanner-paper-admission-evidence-bundle.service.ts
var SCANNER_PAPER_ADMISSION_BUNDLE_VERSION = "scanner-paper-admission-evidence-bundle-v1";
var SCANNER_PAPER_ADMISSION_EXECUTION_AUTHORITY = "NONE";
var DEFAULT_MAX_EVIDENCE_AGE_MS3 = 3e4;
var MARKET_PROVIDER = Object.freeze({
  KR_STOCK: "toss",
  US_STOCK: "toss",
  CRYPTO_SPOT: "upbit",
  CRYPTO_FUTURES: "bitget"
});
var RISK_MARKET = Object.freeze({
  KR_STOCK: "stock",
  US_STOCK: "stock",
  CRYPTO_SPOT: "crypto-spot",
  CRYPTO_FUTURES: "crypto-futures"
});
var LEARNING_HORIZON = Object.freeze({
  SCALPING: "SCALP",
  SWING: "SWING",
  MID_LONG: "POSITION"
});
function isRecord2(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function finite3(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function positive2(value) {
  return finite3(value) && value > 0;
}
function nonNegative2(value) {
  return finite3(value) && value >= 0;
}
function exactSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
}
function add3(blockers, blocker, condition = true) {
  if (condition && !blockers.includes(blocker)) blockers.push(blocker);
}
function stableSerialize(value) {
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  if (value && typeof value === "object") {
    const row = value;
    return `{${Object.keys(row).sort().map((key) => `${JSON.stringify(key)}:${stableSerialize(row[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
function digest(value) {
  return createHash("sha256").update(stableSerialize(value)).digest("hex");
}
function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}
function clone(value) {
  return structuredClone(value);
}
function safetyEnvelope() {
  return Object.freeze({
    executionAuthority: SCANNER_PAPER_ADMISSION_EXECUTION_AUTHORITY,
    simulatedOnly: true,
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    orderSubmitted: false,
    exchangeRequestSent: false,
    productionMutationAllowed: false
  });
}
function blocked(blockers) {
  return Object.freeze({
    status: "BLOCKED",
    bundle: null,
    blockers: Object.freeze([...new Set(blockers)]),
    ...safetyEnvelope()
  });
}
function parseIso(value) {
  if (!nonEmpty(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function expectedRiskSide(direction) {
  if (direction === "BUY" || direction === "LONG") return "long";
  if (direction === "SHORT") return "short";
  return null;
}
function validateCandidate(candidate, blockers) {
  const signal = candidate?.signal;
  if (!signal || !nonEmpty(signal.signalId) || !nonEmpty(signal.symbol)) add3(blockers, "CANONICAL_PAPER_IDENTITY_REQUIRED");
  if (!signal?.strategyIdentity || !nonEmpty(signal.strategyIdentity.costPolicyVersion)) add3(blockers, "CANONICAL_COST_POLICY_VERSION_REQUIRED");
  if (candidate?.executionAuthority !== "NONE" || candidate?.liveOrderAllowed !== false || candidate?.privateTradingApiAllowed !== false || candidate?.orderSubmitted !== false || candidate?.exchangeRequestSent !== false) add3(blockers, "CANONICAL_PAPER_SAFETY_ENVELOPE_INVALID");
  if (signal?.direction === "SELL") add3(blockers, "PAPER_ENTRY_DIRECTION_UNSUPPORTED");
}
function validateLearning(candidate, learning, blockers) {
  const signal = candidate.signal;
  if (learning?.immutable !== true || learning?.executionAuthority !== "NONE") add3(blockers, "LEARNING_SNAPSHOT_NOT_IMMUTABLE");
  if (learning?.signalId !== signal.signalId) add3(blockers, "LEARNING_SIGNAL_ID_MISMATCH");
  if (learning?.market !== signal.market) add3(blockers, "LEARNING_MARKET_MISMATCH");
  if (learning?.symbol !== signal.symbol) add3(blockers, "LEARNING_SYMBOL_MISMATCH");
  if (learning?.strategyProfileVersion !== signal.strategyIdentity.strategyVersion) add3(blockers, "LEARNING_STRATEGY_VERSION_MISMATCH");
  if (learning?.direction !== signal.direction) add3(blockers, "LEARNING_DIRECTION_MISMATCH");
  if (learning?.strategyHorizon !== LEARNING_HORIZON[signal.style]) add3(blockers, "LEARNING_HORIZON_MISMATCH");
  if (!Array.isArray(learning?.timeframes) || !learning.timeframes.includes(signal.timeframe)) add3(blockers, "LEARNING_TIMEFRAME_MISMATCH");
  const timestampMs = parseIso(learning?.timestamp);
  if (timestampMs !== signal.timestampMs) add3(blockers, "LEARNING_TIMESTAMP_MISMATCH");
  const dataTimestampMs = parseIso(learning?.dataTimestamp);
  if (dataTimestampMs == null || timestampMs != null && dataTimestampMs > timestampMs) add3(blockers, "LEARNING_DATA_TIMESTAMP_INVALID");
  if (!Array.isArray(learning?.dataProvenance) || learning.dataProvenance.length === 0 || learning.dataProvenance.some((source) => !nonEmpty(source))) add3(blockers, "LEARNING_DATA_PROVENANCE_REQUIRED");
}
function validateRisk(candidate, riskInput, riskResult, riskPolicyIdentity, nowMs, maxEvidenceAgeMs, blockers) {
  const expectedSide = expectedRiskSide(candidate.signal.direction);
  if (!expectedSide) add3(blockers, "PAPER_ENTRY_DIRECTION_UNSUPPORTED");
  if (riskInput?.market !== RISK_MARKET[candidate.signal.market]) add3(blockers, "RISK_MARKET_MISMATCH");
  if (riskInput?.symbol !== candidate.signal.symbol) add3(blockers, "RISK_SYMBOL_MISMATCH");
  if (expectedSide && riskInput?.side !== expectedSide) add3(blockers, "RISK_SIDE_MISMATCH");
  if (riskInput?.dataStatus !== "live") add3(blockers, "RISK_DATA_NOT_LIVE");
  if (candidate.signal.market === "CRYPTO_FUTURES" && riskInput?.contractRulesStatus !== "live") add3(blockers, "RISK_CONTRACT_RULES_NOT_LIVE");
  if (riskResult?.allowed !== true || !Array.isArray(riskResult?.blockCodes) || riskResult.blockCodes.length !== 0) add3(blockers, "RISK_ENGINE_NOT_APPROVED");
  const evaluatedAtMs = parseIso(riskResult?.calculatedAt);
  if (evaluatedAtMs == null) add3(blockers, "RISK_TIMESTAMP_INVALID");
  else if (evaluatedAtMs > nowMs) add3(blockers, "RISK_EVIDENCE_FROM_FUTURE");
  else if (nowMs - evaluatedAtMs > maxEvidenceAgeMs) add3(blockers, "RISK_EVIDENCE_STALE");
  if (!positive2(riskResult?.recommendedQuantity)) add3(blockers, "RISK_RECOMMENDED_QUANTITY_REQUIRED");
  if (!finite3(riskResult?.actualRiskPercent) && riskResult?.actualRiskPercent != null) add3(blockers, "RISK_PERCENT_INVALID");
  if (finite3(riskResult?.actualRiskPercent) && positive2(riskInput?.riskPercent) && riskResult.actualRiskPercent > riskInput.riskPercent + 1e-9) add3(blockers, "RISK_PERCENT_EXCEEDS_REQUEST");
  let normalizedPolicyIdentity = null;
  if (candidate.signal.market === "CRYPTO_FUTURES") {
    if (!riskPolicyIdentity || !nonEmpty(riskPolicyIdentity.policyId) || !nonEmpty(riskPolicyIdentity.policyVersion) || !nonEmpty(riskPolicyIdentity.source) || !exactSha(riskPolicyIdentity.researchCodeSha)) {
      add3(blockers, "RISK_POLICY_IDENTITY_REQUIRED");
    } else if (riskPolicyIdentity.researchCodeSha !== candidate.signal.strategyIdentity.researchCodeSha) {
      add3(blockers, "RISK_POLICY_RESEARCH_SHA_MISMATCH");
    } else {
      normalizedPolicyIdentity = Object.freeze({
        policyId: riskPolicyIdentity.policyId.trim(),
        policyVersion: riskPolicyIdentity.policyVersion.trim(),
        source: riskPolicyIdentity.source.trim(),
        researchCodeSha: riskPolicyIdentity.researchCodeSha
      });
    }
  }
  if (blockers.length > 0 || evaluatedAtMs == null || !positive2(riskResult.recommendedQuantity)) return null;
  return Object.freeze({
    status: "APPROVED",
    source: "TRADING_RISK_ENGINE",
    evaluatedAtMs,
    simulatedOnly: true,
    allowed: true,
    blockCodes: Object.freeze([]),
    recommendedQuantity: riskResult.recommendedQuantity,
    actualRiskPercent: riskResult.actualRiskPercent,
    riskReward1: riskResult.riskReward1,
    riskReward2: riskResult.riskReward2,
    policyIdentity: normalizedPolicyIdentity,
    executionAuthority: "NONE"
  });
}
function validQuoteEvidence(value, nowMs) {
  if (!isRecord2(value) || value.available !== true || !positive2(value.bid) || !positive2(value.ask) || value.bid > value.ask) return false;
  if (!finite3(value.asOfMs) || !positive2(value.maxAgeMs)) return false;
  return value.asOfMs <= nowMs && nowMs - value.asOfMs <= value.maxAgeMs;
}
function normalizedQuoteEvidence(value) {
  if (!isRecord2(value)) return void 0;
  return Object.freeze({
    available: value.available === true,
    bid: finite3(value.bid) ? value.bid : null,
    ask: finite3(value.ask) ? value.ask : null,
    last: finite3(value.last) ? value.last : null,
    asOfMs: finite3(value.asOfMs) ? value.asOfMs : null,
    maxAgeMs: finite3(value.maxAgeMs) ? value.maxAgeMs : null
  });
}
function normalizeExecutionEvidence(candidate, paper, raw, nowMs, blockers) {
  if (!isRecord2(raw)) {
    add3(blockers, "EXECUTION_DATA_EVIDENCE_REQUIRED");
    return null;
  }
  const signal = candidate.signal;
  const lifetimeValid = positive2(signal.timestampMs) && positive2(signal.ttlMs) && positive2(signal.expiresAtMs) && signal.expiresAtMs === signal.timestampMs + signal.ttlMs;
  if (!lifetimeValid) add3(blockers, "PAPER_CANDIDATE_LIFETIME_INVALID");
  else {
    if (signal.timestampMs > nowMs) add3(blockers, "PAPER_CANDIDATE_FROM_FUTURE");
    if (nowMs >= signal.expiresAtMs) add3(blockers, "PAPER_CANDIDATE_EXPIRED");
  }
  const market = signal.market;
  const expectedProvider = MARKET_PROVIDER[market];
  if (raw.provider !== expectedProvider || paper.provider !== expectedProvider) add3(blockers, "EXECUTION_PROVIDER_MISMATCH");
  if (raw.publicOnly !== true || raw.dataQuality !== "READY") add3(blockers, "EXECUTION_PUBLIC_READY_EVIDENCE_REQUIRED");
  if (!nonEmpty(raw.provenance) || raw.provenance !== paper.providerProvenance) add3(blockers, "EXECUTION_PROVENANCE_MISMATCH");
  if (!finite3(raw.asOfMs) || raw.asOfMs !== paper.observedAtMs) add3(blockers, "EXECUTION_TIMESTAMP_MISMATCH");
  if (!positive2(raw.maxAgeMs) || finite3(raw.asOfMs) && (raw.asOfMs > nowMs || nowMs - raw.asOfMs > raw.maxAgeMs)) add3(blockers, "EXECUTION_EVIDENCE_STALE_OR_FUTURE");
  if (!positive2(raw.tickSize) || raw.tickSize !== paper.tickSize) add3(blockers, "EXECUTION_TICK_SIZE_MISMATCH");
  if (raw.privateApiUsed === true || raw.privateTradingApiAllowed === true || raw.liveOrderAllowed === true || raw.orderSubmitted === true || raw.exchangeRequestSent === true) add3(blockers, "EXECUTION_SAFETY_VIOLATION");
  const realtimeBarReady = raw.barProxyRealtimeAllowed === true;
  const quoteReady = validQuoteEvidence(raw.quoteEvidence, nowMs);
  if (!realtimeBarReady && !quoteReady) add3(blockers, "EXECUTION_FILL_FIDELITY_EVIDENCE_REQUIRED");
  const common = {
    provider: expectedProvider,
    provenance: paper.providerProvenance,
    publicOnly: true,
    dataQuality: "READY",
    asOfMs: paper.observedAtMs,
    maxAgeMs: raw.maxAgeMs,
    tickSize: paper.tickSize,
    barProxyRealtimeAllowed: realtimeBarReady
  };
  const quote = normalizedQuoteEvidence(raw.quoteEvidence);
  if (quote) common.quoteEvidence = quote;
  if (market === "KR_STOCK" || market === "US_STOCK") {
    const stock = paper;
    const session = isRecord2(raw.session) ? raw.session : null;
    if (raw.taxPolicyKnown !== true || raw.taxPolicyVersion !== stock.taxPolicyVersion) add3(blockers, "EXECUTION_TAX_POLICY_MISMATCH");
    if (!session || session.version !== stock.sessionCalendarVersion || session.status !== stock.marketStatus) add3(blockers, "EXECUTION_SESSION_MISMATCH");
    if (market === "KR_STOCK") {
      if (typeof raw.volatilityInterruptionKnown !== "boolean") add3(blockers, "EXECUTION_KR_VOLATILITY_INTERRUPTION_REQUIRED");
      if (candidate.signal.style === "SCALPING" && raw.volatilityInterruptionKnown === true && raw.volatilityInterruptionActive === true) add3(blockers, "EXECUTION_KR_VOLATILITY_INTERRUPTION_ACTIVE");
    }
    if (market === "US_STOCK") {
      const kind = session?.kind;
      if (kind !== "REGULAR" && kind !== "PREMARKET" && kind !== "AFTER_HOURS") add3(blockers, "EXECUTION_US_SESSION_KIND_REQUIRED");
      if ((kind === "PREMARKET" || kind === "AFTER_HOURS") && raw.extendedHoursEvidenceReady !== true) add3(blockers, "EXECUTION_US_EXTENDED_HOURS_EVIDENCE_REQUIRED");
    }
    common.taxPolicyKnown = true;
    common.taxPolicyVersion = stock.taxPolicyVersion;
    common.session = Object.freeze({ version: stock.sessionCalendarVersion, status: stock.marketStatus, ...nonEmpty(session?.kind) ? { kind: session.kind } : {} });
    if (market === "KR_STOCK") {
      common.volatilityInterruptionKnown = raw.volatilityInterruptionKnown;
      common.volatilityInterruptionActive = raw.volatilityInterruptionActive === true;
    }
    if (market === "US_STOCK" && raw.extendedHoursEvidenceReady != null) common.extendedHoursEvidenceReady = raw.extendedHoursEvidenceReady === true;
  } else if (market === "CRYPTO_SPOT") {
    const spot = paper;
    if (raw.marketStatus !== "TRADABLE") add3(blockers, "EXECUTION_SPOT_MARKET_NOT_TRADABLE");
    if (!positive2(raw.minOrderNotional) || raw.minOrderNotional !== spot.minimumOrderNotional) add3(blockers, "EXECUTION_MIN_ORDER_NOTIONAL_MISMATCH");
    common.marketStatus = "TRADABLE";
    common.minOrderNotional = spot.minimumOrderNotional;
  } else {
    const futures = paper;
    if (raw.contractStatus !== "TRADABLE") add3(blockers, "EXECUTION_FUTURES_CONTRACT_NOT_TRADABLE");
    if (raw.minQty !== futures.minimumOrderQuantity) add3(blockers, "EXECUTION_MIN_QTY_MISMATCH");
    if (raw.qtyStep !== futures.quantityStep) add3(blockers, "EXECUTION_QTY_STEP_MISMATCH");
    if (raw.quantityPrecision !== futures.quantityPrecision) add3(blockers, "EXECUTION_QTY_PRECISION_MISMATCH");
    if (raw.markPrice !== futures.markPrice) add3(blockers, "EXECUTION_MARK_PRICE_MISMATCH");
    if (raw.fundingRate !== futures.fundingRate) add3(blockers, "EXECUTION_FUNDING_RATE_MISMATCH");
    if (raw.leverage !== futures.leverage) add3(blockers, "EXECUTION_LEVERAGE_MISMATCH");
    if (raw.marginMode !== futures.marginMode.toUpperCase()) add3(blockers, "EXECUTION_MARGIN_MODE_MISMATCH");
    if (raw.liquidationDistancePct !== futures.liquidationDistancePercent) add3(blockers, "EXECUTION_LIQUIDATION_DISTANCE_MISMATCH");
    if (!positive2(raw.indexPrice)) add3(blockers, "EXECUTION_INDEX_PRICE_REQUIRED");
    if (!nonNegative2(raw.openInterest)) add3(blockers, "EXECUTION_OPEN_INTEREST_REQUIRED");
    if (!positive2(raw.maxLeverage) || futures.leverage > raw.maxLeverage) add3(blockers, "EXECUTION_MAX_LEVERAGE_REQUIRED");
    Object.assign(common, {
      contractStatus: "TRADABLE",
      minQty: futures.minimumOrderQuantity,
      qtyStep: futures.quantityStep,
      quantityPrecision: futures.quantityPrecision,
      markPrice: futures.markPrice,
      indexPrice: raw.indexPrice,
      fundingRate: futures.fundingRate,
      openInterest: raw.openInterest,
      leverage: futures.leverage,
      maxLeverage: raw.maxLeverage,
      marginMode: futures.marginMode.toUpperCase(),
      liquidationDistancePct: futures.liquidationDistancePercent
    });
  }
  return deepFreeze(common);
}
function executionCostPolicy(provenance) {
  const c = provenance.components;
  const rate = (valuePercent) => valuePercent / 100;
  return Object.freeze({
    version: provenance.policyId,
    commissionRate: rate(c.commission.valuePercent),
    taxRate: rate(c.tax.valuePercent),
    spreadRate: rate(c.spread.valuePercent),
    slippageRate: rate(c.slippage.valuePercent),
    fundingRate: rate(c.funding.valuePercent),
    latencyRate: rate(c.latency.valuePercent),
    liquidityImpactRate: rate(c.liquidityImpact.valuePercent),
    partialFillImpactRate: rate(c.partialFillImpact.valuePercent),
    source: "SCANNER_COST_EVIDENCE_PERCENT_DIV_100",
    unitConversion: "PERCENT_DIV_100"
  });
}
function buildScannerCanonicalPaperAdmissionEvidence(input) {
  const nowMs = input.nowMs ?? Date.now();
  const maxEvidenceAgeMs = input.maxEvidenceAgeMs ?? DEFAULT_MAX_EVIDENCE_AGE_MS3;
  const blockers = [];
  if (!positive2(nowMs) || !positive2(maxEvidenceAgeMs)) return blocked(["ADMISSION_EVIDENCE_CLOCK_INVALID"]);
  validateCandidate(input.paperCandidate, blockers);
  validateLearning(input.paperCandidate, input.learningSnapshot, blockers);
  const signal = input.paperCandidate.signal;
  if (input.paperEvidence?.market !== signal.market) add3(blockers, "PAPER_READINESS_MARKET_MISMATCH");
  if (input.paperEvidence?.direction !== signal.direction) add3(blockers, "PAPER_READINESS_DIRECTION_MISMATCH");
  const canonicalCostPolicyVersion = signal.strategyIdentity.costPolicyVersion;
  if (input.paperEvidence?.costPolicyVersion !== canonicalCostPolicyVersion) add3(blockers, "PAPER_COST_POLICY_VERSION_MISMATCH");
  if (input.supplementalCostEvidence?.costPolicyId !== canonicalCostPolicyVersion) add3(blockers, "SUPPLEMENTAL_COST_POLICY_VERSION_MISMATCH");
  const readiness = validatePaperReadiness(input.paperEvidence, nowMs, maxEvidenceAgeMs);
  if (!readiness.ready) add3(blockers, "PAPER_READINESS_BLOCKED");
  const cost = buildScannerTradingCostPolicy({
    paperEvidence: input.paperEvidence,
    supplemental: input.supplementalCostEvidence,
    nowMs,
    maxEvidenceAgeMs
  });
  if (cost.status !== "READY" || !cost.policy || !cost.provenance) add3(blockers, "SCANNER_COST_EVIDENCE_NOT_READY");
  if (cost.provenance && (cost.provenance.policyId !== canonicalCostPolicyVersion || cost.provenance.paperCostPolicyVersion !== canonicalCostPolicyVersion)) add3(blockers, "COST_PROVENANCE_POLICY_VERSION_MISMATCH");
  const riskEvidence = validateRisk(
    input.paperCandidate,
    input.riskInput,
    input.riskResult,
    input.riskPolicyIdentity,
    nowMs,
    maxEvidenceAgeMs,
    blockers
  );
  const executionDataEvidence = normalizeExecutionEvidence(input.paperCandidate, input.paperEvidence, input.executionDataEvidence, nowMs, blockers);
  if (blockers.length > 0 || !riskEvidence || !executionDataEvidence || !cost.provenance) return blocked(blockers);
  const bundleWithoutDigest = {
    schemaVersion: SCANNER_PAPER_ADMISSION_BUNDLE_VERSION,
    paperCandidate: clone(input.paperCandidate),
    learningSnapshot: clone(input.learningSnapshot),
    riskEvidence,
    executionEvidence: {
      dataEvidence: executionDataEvidence,
      costPolicy: executionCostPolicy(cost.provenance),
      costProvenance: clone(cost.provenance)
    },
    ...safetyEnvelope()
  };
  const bundle = deepFreeze({ ...bundleWithoutDigest, evidenceDigest: digest(bundleWithoutDigest) });
  return Object.freeze({ status: "READY", bundle, blockers: Object.freeze([]), ...safetyEnvelope() });
}

// src/services/scanner-crypto-futures-paper-admission-composer.service.ts
var SCANNER_CRYPTO_FUTURES_PAPER_ADMISSION_COMPOSER_VERSION = "scanner-crypto-futures-paper-admission-composer-v1";
var DEFAULT_MAX_EVIDENCE_AGE_MS4 = 3e4;
var CRYPTO_FUTURES_PER_LEG_SPREAD_FACTOR = 0.5;
function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function finite4(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function positive3(value) {
  return finite4(value) && value > 0;
}
function nonNegative3(value) {
  return finite4(value) && value >= 0;
}
function nonEmpty2(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function exactSha2(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
}
function add4(blockers, code, condition = true) {
  if (condition && !blockers.includes(code)) blockers.push(code);
}
function timestamp(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function fresh(value, nowMs, maxAgeMs) {
  return positive3(value) && value <= nowMs && nowMs - value <= maxAgeMs;
}
function safetyEnvelope2() {
  return Object.freeze({
    executionAuthority: "NONE",
    simulatedOnly: true,
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    orderSubmitted: false,
    exchangeRequestSent: false,
    productionMutationAllowed: false
  });
}
function blocked2(blockers, partial = {}) {
  return Object.freeze({
    status: "BLOCKED",
    composerVersion: SCANNER_CRYPTO_FUTURES_PAPER_ADMISSION_COMPOSER_VERSION,
    admissionResult: partial.admissionResult ?? null,
    riskInput: partial.riskInput ?? null,
    riskResult: partial.riskResult ?? null,
    paperEvidence: partial.paperEvidence ?? null,
    executionDataEvidence: partial.executionDataEvidence ?? null,
    blockers: Object.freeze([...new Set(blockers)]),
    ...safetyEnvelope2()
  });
}
function spreadPercent(bid, ask) {
  if (!positive3(bid) || !positive3(ask) || bid > ask) return null;
  const midpoint = (bid + ask) / 2;
  if (!(midpoint > 0)) return null;
  const value = (ask - bid) / midpoint * 100;
  return Number.isFinite(value) && value >= 0 ? value : null;
}
function canonicalSide(direction) {
  if (direction === "LONG") return "long";
  if (direction === "SHORT") return "short";
  return null;
}
function sameNumber(left, right) {
  return finite4(left) && finite4(right) && Math.abs(left - right) <= 1e-12;
}
function validateObservedCost(value, nowMs, maxEvidenceAgeMs, blockers) {
  add4(blockers, "P0_C5_SLIPPAGE_EVIDENCE_INVALID", !nonNegative3(value?.valuePercent));
  add4(blockers, "P0_C5_SLIPPAGE_SOURCE_REQUIRED", !nonEmpty2(value?.source));
  add4(blockers, "P0_C5_SLIPPAGE_EVIDENCE_STALE_OR_FUTURE", !fresh(value?.observedAtMs, nowMs, maxEvidenceAgeMs));
}
function validSupplementalCost(value, nowMs, maxEvidenceAgeMs) {
  return nonNegative3(value?.valuePercent) && (value?.quality === "OBSERVED" || value?.quality === "ESTIMATED" || value?.quality === "DOCUMENTED") && nonEmpty2(value?.source) && fresh(value?.observedAtMs, nowMs, maxEvidenceAgeMs);
}
function riskPolicyIdentityFromFunding(funding, expectedResearchCodeSha) {
  const fundingRecord = record(funding);
  const identity2 = record(fundingRecord?.riskPolicyIdentity);
  if (!identity2 || !nonEmpty2(identity2.policyId) || !nonEmpty2(identity2.policyVersion) || !nonEmpty2(identity2.source) || !exactSha2(identity2.researchCodeSha) || !exactSha2(expectedResearchCodeSha) || identity2.researchCodeSha !== expectedResearchCodeSha) return null;
  return Object.freeze({
    policyId: identity2.policyId.trim(),
    policyVersion: identity2.policyVersion.trim(),
    source: identity2.source.trim(),
    researchCodeSha: identity2.researchCodeSha
  });
}
function composeScannerCryptoFuturesPaperAdmission(input) {
  const nowMs = input.nowMs ?? Date.now();
  const maxEvidenceAgeMs = input.maxEvidenceAgeMs ?? DEFAULT_MAX_EVIDENCE_AGE_MS4;
  const blockers = [];
  if (!positive3(nowMs) || !positive3(maxEvidenceAgeMs)) return blocked2(["P0_C5_EVIDENCE_CLOCK_INVALID"]);
  const signal = input.paperCandidate?.signal;
  add4(blockers, "P0_C5_CRYPTO_FUTURES_CANDIDATE_REQUIRED", signal?.market !== "CRYPTO_FUTURES");
  const side = signal ? canonicalSide(signal.direction) : null;
  add4(blockers, "P0_C5_FUTURES_DIRECTION_REQUIRED", side == null);
  add4(blockers, "P0_C5_LEARNING_SNAPSHOT_REQUIRED", !input.learningSnapshot);
  try {
    validateState(input.paperState);
  } catch {
    add4(blockers, "P0_C5_PAPER_STATE_INVALID");
  }
  add4(blockers, "P0_C5_PAPER_EQUITY_REQUIRED", !positive3(input.paperState?.account?.equity));
  const publicEvidence = input.publicEvidence;
  add4(blockers, "P0_C5_BITGET_PUBLIC_EVIDENCE_REQUIRED", publicEvidence?.provider !== "bitget" || publicEvidence?.dataQuality !== "ready");
  add4(blockers, "P0_C5_PUBLIC_SYMBOL_MISMATCH", Boolean(signal) && publicEvidence?.symbol !== signal.symbol);
  add4(blockers, "P0_C5_PUBLIC_TICKER_STALE_OR_FUTURE", !fresh(publicEvidence?.tickerTimestampMs, nowMs, maxEvidenceAgeMs));
  add4(blockers, "P0_C5_PUBLIC_OI_STALE_OR_FUTURE", !fresh(publicEvidence?.openInterestTimestampMs, nowMs, maxEvidenceAgeMs));
  add4(blockers, "P0_C5_PUBLIC_QUOTE_INVALID", !positive3(publicEvidence?.bidPrice) || !positive3(publicEvidence?.askPrice) || publicEvidence.bidPrice > publicEvidence.askPrice);
  add4(blockers, "P0_C5_PUBLIC_TAKER_FEE_INVALID", !nonNegative3(publicEvidence?.takerFeeRate));
  add4(blockers, "P0_C5_PUBLIC_CONTRACT_INVALID", !positive3(publicEvidence?.priceStep) || !positive3(publicEvidence?.minTradeNum) || !positive3(publicEvidence?.sizeMultiplier) || !positive3(publicEvidence?.minTradeUsdt) || !positive3(publicEvidence?.maxLeverage));
  const rules = input.contractRules;
  const rulesAtMs = timestamp(rules?.updatedAt ?? "");
  add4(blockers, "P0_C5_PAPER_CONTRACT_RULES_REQUIRED", rules?.status !== "live" || rules?.symbol !== signal?.symbol);
  add4(blockers, "P0_C5_PAPER_CONTRACT_RULES_STALE_OR_FUTURE", rulesAtMs == null || rulesAtMs > nowMs || nowMs - rulesAtMs > CONTRACT_FRESHNESS_MS);
  add4(blockers, "P0_C5_PAPER_CONTRACT_PRECISION_REQUIRED", !positive3(rules?.quantityStep) || !Number.isInteger(rules?.quantityPrecision) || Number(rules.quantityPrecision) < 0 || !positive3(rules?.minimumQuantity) || !positive3(rules?.minimumNotional) || !nonNegative3(rules?.maintenanceMarginRate) || Number(rules.maintenanceMarginRate) >= 1 || !positive3(rules?.maximumLeverage));
  add4(blockers, "P0_C5_PUBLIC_PAPER_CONTRACT_MISMATCH", !sameNumber(rules?.quantityStep, publicEvidence?.sizeMultiplier) || !sameNumber(rules?.minimumQuantity, publicEvidence?.minTradeNum) || !sameNumber(rules?.minimumNotional, publicEvidence?.minTradeUsdt) || !sameNumber(rules?.maximumLeverage, publicEvidence?.maxLeverage));
  const observation = input.executionObservation;
  const providerProvenance = observation?.providerProvenance;
  add4(blockers, "P0_C5_PROVIDER_PROVENANCE_REQUIRED", !nonEmpty2(providerProvenance) || !providerProvenance.split("+").includes("SIMULATED") || !providerProvenance.split("+").includes("public-L2"));
  add4(
    blockers,
    "P0_C5_SIMULATED_PUBLIC_L2_PROVENANCE_REQUIRED",
    observation?.executionProvenance?.evidenceClass !== "SIMULATED" || observation?.executionProvenance?.marketDataClass !== "public-L2" || observation?.executionProvenance?.executionMode !== "SIMULATED_EXECUTION_ONLY" || observation?.executionProvenance?.realFillObserved !== false || observation?.executionProvenance?.realFillClaim !== false || observation?.executionProvenance?.publicDepthIsFillProof !== false || observation?.executionProvenance?.liveSubmittedExecutionSampleCredit !== 0
  );
  validateObservedCost(observation?.slippage, nowMs, maxEvidenceAgeMs, blockers);
  add4(blockers, "P0_C5_LIQUIDITY_EVIDENCE_INVALID", !positive3(observation?.liquidity?.value));
  add4(blockers, "P0_C5_LIQUIDITY_SOURCE_REQUIRED", !nonEmpty2(observation?.liquidity?.source));
  add4(blockers, "P0_C5_LIQUIDITY_EVIDENCE_STALE_OR_FUTURE", !fresh(observation?.liquidity?.observedAtMs, nowMs, maxEvidenceAgeMs));
  add4(blockers, "P0_C5_PARTIAL_FILL_EVIDENCE_INVALID", !["NONE", "PRO_RATA", "ORDER_BOOK"].includes(observation?.partialFill?.model));
  add4(blockers, "P0_C5_PARTIAL_FILL_SOURCE_REQUIRED", !nonEmpty2(observation?.partialFill?.source));
  add4(blockers, "P0_C5_PARTIAL_FILL_EVIDENCE_STALE_OR_FUTURE", !fresh(observation?.partialFill?.observedAtMs, nowMs, maxEvidenceAgeMs));
  add4(blockers, "P0_C5_LEVERAGE_INVALID", !positive3(observation?.leverage) || positive3(rules?.maximumLeverage) && observation.leverage > rules.maximumLeverage);
  add4(blockers, "P0_C5_RISK_PERCENT_INVALID", !positive3(observation?.riskPercent) || observation.riskPercent > 1);
  add4(blockers, "P0_C5_MARGIN_MODE_REQUIRED", observation?.marginMode !== "isolated" && observation?.marginMode !== "cross");
  add4(blockers, "P0_C5_SUPPLEMENTAL_FULL_COST_EVIDENCE_REQUIRED", !input.supplementalCostEvidence);
  add4(blockers, "P0_C5_COST_POLICY_ID_MISMATCH", input.supplementalCostEvidence?.costPolicyId !== signal?.strategyIdentity?.costPolicyVersion);
  add4(
    blockers,
    "P0_C5_SUPPLEMENTAL_COST_OBSERVATION_STALE_OR_FUTURE",
    !fresh(input.supplementalCostEvidence?.observedAtMs, nowMs, maxEvidenceAgeMs)
  );
  add4(
    blockers,
    "P0_C5_LATENCY_COST_EVIDENCE_REQUIRED",
    !validSupplementalCost(input.supplementalCostEvidence?.latency, nowMs, maxEvidenceAgeMs)
  );
  add4(
    blockers,
    "P0_C5_LIQUIDITY_IMPACT_COST_EVIDENCE_REQUIRED",
    !validSupplementalCost(input.supplementalCostEvidence?.liquidityImpact, nowMs, maxEvidenceAgeMs)
  );
  add4(
    blockers,
    "P0_C5_PARTIAL_FILL_COST_EVIDENCE_REQUIRED",
    !validSupplementalCost(input.supplementalCostEvidence?.partialFillImpact, nowMs, maxEvidenceAgeMs)
  );
  add4(
    blockers,
    "P0_C5_FUNDING_COST_EVIDENCE_REQUIRED",
    !validSupplementalCost(input.supplementalCostEvidence?.funding, nowMs, maxEvidenceAgeMs)
  );
  const riskPolicyIdentity = riskPolicyIdentityFromFunding(
    input.supplementalCostEvidence?.funding,
    signal?.strategyIdentity?.researchCodeSha
  );
  add4(blockers, "P0_C5_RISK_POLICY_IDENTITY_REQUIRED", riskPolicyIdentity == null);
  const entryPrice = input.learningSnapshot?.entryPrice;
  const stopLoss = input.learningSnapshot?.stopLoss;
  add4(blockers, "P0_C5_LEARNING_ENTRY_PRICE_REQUIRED", !positive3(entryPrice));
  add4(blockers, "P0_C5_LEARNING_STOP_LOSS_REQUIRED", !positive3(stopLoss));
  if (side === "long" && positive3(entryPrice) && positive3(stopLoss)) add4(blockers, "P0_C5_LEARNING_STOP_DIRECTION_INVALID", stopLoss >= entryPrice);
  if (side === "short" && positive3(entryPrice) && positive3(stopLoss)) add4(blockers, "P0_C5_LEARNING_STOP_DIRECTION_INVALID", stopLoss <= entryPrice);
  const spread = spreadPercent(publicEvidence?.bidPrice, publicEvidence?.askPrice);
  add4(blockers, "P0_C5_SPREAD_EVIDENCE_INVALID", spread == null);
  if (blockers.length > 0 || !signal || !side || !positive3(entryPrice) || !positive3(stopLoss) || spread == null || !input.supplementalCostEvidence?.funding || !riskPolicyIdentity) {
    return blocked2(blockers);
  }
  const supplemental = input.supplementalCostEvidence;
  const fundingCost = supplemental.funding;
  const executionCostRate = (spread * CRYPTO_FUTURES_PER_LEG_SPREAD_FACTOR + observation.slippage.valuePercent + supplemental.latency.valuePercent + supplemental.liquidityImpact.valuePercent + supplemental.partialFillImpact.valuePercent) / 100;
  const fundingCostRate = fundingCost.valuePercent / 100;
  const marketData = Object.freeze({
    symbol: signal.symbol,
    price: publicEvidence.lastPrice,
    lastPrice: publicEvidence.lastPrice,
    markPrice: publicEvidence.markPrice,
    bidPrice: publicEvidence.bidPrice,
    askPrice: publicEvidence.askPrice,
    fundingRate: publicEvidence.fundingRate,
    status: "live",
    updatedAt: new Date(publicEvidence.tickerTimestampMs).toISOString(),
    warnings: []
  });
  const request = validateOrderRequest({
    symbol: signal.symbol,
    side,
    orderType: "market",
    leverage: observation.leverage,
    stopLossPrice: stopLoss,
    takeProfitPrice1: input.learningSnapshot.target1,
    takeProfitPrice2: input.learningSnapshot.target2,
    strategyName: signal.strategyIdentity.strategyId
  });
  const suppliedRisk = {
    market: "crypto-futures",
    symbol: signal.symbol,
    side,
    accountBalance: input.paperState.account.equity,
    entryPrice,
    stopLossPrice: stopLoss,
    targetPrice1: input.learningSnapshot.target1,
    targetPrice2: input.learningSnapshot.target2,
    leverage: observation.leverage,
    riskPercent: observation.riskPercent,
    entryFeeRate: publicEvidence.takerFeeRate,
    exitFeeRate: publicEvidence.takerFeeRate,
    // The Risk Engine owns quantity. Its slippage slot receives the same
    // non-fee/non-funding adverse-cost vector rechecked by P0-C9 parity.
    slippageRate: executionCostRate,
    estimatedFundingRate: fundingCostRate,
    dataStatus: "live"
  };
  const now = new Date(nowMs);
  const riskInput = buildRiskInput(
    input.paperState,
    request,
    marketData,
    rules,
    suppliedRisk,
    entryPrice,
    now
  );
  const riskResult = calculateTradingRisk(riskInput, now);
  if (!riskResult.allowed || !positive3(riskResult.recommendedQuantity)) {
    return blocked2(["P0_C5_RISK_ENGINE_NOT_APPROVED", ...riskResult.blockCodes], { riskInput, riskResult });
  }
  const liquidationPrice = riskResult.estimatedLiquidationPrice;
  const liquidationDistancePercent = positive3(liquidationPrice) ? Math.abs(entryPrice - liquidationPrice) / entryPrice * 100 : null;
  if (!positive3(liquidationDistancePercent)) {
    return blocked2(["P0_C5_LIQUIDATION_DISTANCE_NOT_EVIDENCED"], { riskInput, riskResult });
  }
  const paperEvidence = Object.freeze({
    market: "CRYPTO_FUTURES",
    provider: "bitget",
    providerProvenance: observation.providerProvenance,
    direction: signal.direction,
    observedAtMs: publicEvidence.tickerTimestampMs,
    costPolicyVersion: signal.strategyIdentity.costPolicyVersion,
    feePercent: publicEvidence.takerFeeRate * 100,
    spreadPercent: spread,
    slippagePercent: observation.slippage.valuePercent,
    tickSize: publicEvidence.priceStep,
    liquidity: observation.liquidity.value,
    partialFillModel: observation.partialFill.model,
    minimumOrderQuantity: rules.minimumQuantity,
    quantityStep: rules.quantityStep,
    quantityPrecision: rules.quantityPrecision,
    markPrice: publicEvidence.markPrice,
    fundingRate: publicEvidence.fundingRate,
    leverage: observation.leverage,
    marginMode: observation.marginMode,
    liquidationDistancePercent
  });
  const executionDataEvidence = Object.freeze({
    provider: "bitget",
    provenance: observation.providerProvenance,
    publicOnly: true,
    dataQuality: "READY",
    asOfMs: publicEvidence.tickerTimestampMs,
    maxAgeMs: maxEvidenceAgeMs,
    tickSize: publicEvidence.priceStep,
    barProxyRealtimeAllowed: false,
    quoteEvidence: Object.freeze({
      available: true,
      bid: publicEvidence.bidPrice,
      ask: publicEvidence.askPrice,
      last: publicEvidence.lastPrice,
      asOfMs: publicEvidence.tickerTimestampMs,
      maxAgeMs: maxEvidenceAgeMs
    }),
    contractStatus: "TRADABLE",
    minQty: rules.minimumQuantity,
    qtyStep: rules.quantityStep,
    quantityPrecision: rules.quantityPrecision,
    markPrice: publicEvidence.markPrice,
    indexPrice: publicEvidence.indexPrice,
    fundingRate: publicEvidence.fundingRate,
    openInterest: publicEvidence.openInterest,
    leverage: observation.leverage,
    maxLeverage: rules.maximumLeverage,
    marginMode: observation.marginMode.toUpperCase(),
    liquidationDistancePct: liquidationDistancePercent,
    privateApiUsed: false,
    executionProvenance: observation.executionProvenance,
    executionMode: "SIMULATED_EXECUTION_ONLY",
    publicL2Only: true,
    realFillObserved: false,
    realFillClaim: false,
    publicDepthIsFillProof: false,
    liveSubmittedExecutionSampleCredit: 0,
    liveFillCalibrationStatus: observation.executionProvenance.liveFillCalibrationStatus,
    privateTradingApiAllowed: false,
    liveOrderAllowed: false,
    orderSubmitted: false,
    exchangeRequestSent: false
  });
  const admissionResult = buildScannerCanonicalPaperAdmissionEvidence({
    paperCandidate: input.paperCandidate,
    learningSnapshot: input.learningSnapshot,
    riskInput,
    riskResult,
    riskPolicyIdentity,
    paperEvidence,
    supplementalCostEvidence: input.supplementalCostEvidence,
    executionDataEvidence,
    nowMs,
    maxEvidenceAgeMs
  });
  if (admissionResult.status !== "READY") {
    return blocked2([...admissionResult.blockers], {
      admissionResult,
      riskInput,
      riskResult,
      paperEvidence,
      executionDataEvidence
    });
  }
  return Object.freeze({
    status: "READY",
    composerVersion: SCANNER_CRYPTO_FUTURES_PAPER_ADMISSION_COMPOSER_VERSION,
    admissionResult,
    riskInput,
    riskResult,
    paperEvidence,
    executionDataEvidence,
    blockers: Object.freeze([]),
    ...safetyEnvelope2()
  });
}

// src/services/scanner-crypto-futures-paper-admission-evidence-producer.service.ts
var SCANNER_CRYPTO_FUTURES_PAPER_ADMISSION_EVIDENCE_PRODUCER_VERSION = "scanner-crypto-futures-paper-admission-evidence-producer-v1";
var SOURCE_KEYS = Object.freeze([
  "paperCandidate",
  "learningSnapshot",
  "paperState",
  "contractRules",
  "publicEvidence",
  "executionObservation",
  "supplementalCostEvidence"
]);
function finite5(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function positive4(value) {
  return finite5(value) && value > 0;
}
function nonNegative4(value) {
  return finite5(value) && value >= 0;
}
function safetyEnvelope3() {
  return Object.freeze({
    executionAuthority: "NONE",
    simulatedOnly: true,
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    orderSubmitted: false,
    exchangeRequestSent: false,
    productionMutationAllowed: false
  });
}
function observationId(card, signal) {
  const values = [
    signal?.signalId,
    card?.signalId,
    card?.id,
    card?.paperCandidate?.signal?.signalId
  ];
  const value = values.find((candidate) => typeof candidate === "string" && candidate.trim().length > 0);
  return typeof value === "string" ? value.trim() : null;
}
function gateObservation({
  status = "UNKNOWN",
  evaluated = false,
  passed = null,
  decision: decision2 = "UNKNOWN",
  provenance,
  observedAt = null,
  observationId: id = null,
  sourceCodes = []
}) {
  const measured = status === "MEASURED";
  return Object.freeze({
    status: measured ? "MEASURED" : "UNKNOWN",
    evaluated: measured && evaluated,
    passed: measured && typeof passed === "boolean" ? passed : null,
    decision: measured ? decision2 : "UNKNOWN",
    provenance,
    observedAt: finite5(observedAt) && observedAt > 0 ? observedAt : null,
    observationId: typeof id === "string" && id.length > 0 ? id : null,
    sourceCodes: Object.freeze([...new Set(sourceCodes.filter((code) => typeof code === "string" && code.length > 0))])
  });
}
function reasonObservations({
  sourceStage,
  sourceCodes,
  canonicalReason,
  lossless,
  provenance,
  observedAt,
  observationId: id
}) {
  return Object.freeze([...new Set(sourceCodes)].map((sourceCode) => Object.freeze({
    sourceStage,
    sourceCode,
    sourceReason: sourceCode,
    canonicalReason,
    lossless,
    provenance,
    observedAt: finite5(observedAt) && observedAt > 0 ? observedAt : null,
    identity: Object.freeze({ observationId: id }),
    naturalCredit: 0,
    replayCredit: 0,
    duplicateCredit: 0
  })));
}
function gateObservability({
  qualityGate,
  riskGate,
  reasonObservations: reasons = []
}) {
  return Object.freeze({
    schemaVersion: "scanner-crypto-futures-paper-gate-observability-v1",
    qualityGate,
    riskGate,
    reasonObservations: Object.freeze([...reasons])
  });
}
function unknownGateObservability(sourceCodes = [], observedAt = null, id = null, sourceStage = "EVIDENCE_SOURCE", canonicalReason = "UNKNOWN", lossless = false) {
  return gateObservability({
    qualityGate: gateObservation({ provenance: "scanner admission Quality gate was not evaluated", observedAt, observationId: id }),
    riskGate: gateObservation({ provenance: "Trading Risk Engine was not evaluated", observedAt, observationId: id }),
    reasonObservations: reasonObservations({
      sourceStage,
      sourceCodes,
      canonicalReason,
      lossless,
      provenance: "scanner-crypto-futures-paper-admission-evidence-producer-v1",
      observedAt,
      observationId: id
    })
  });
}
function compositionGateObservability(composition, observedAt, id) {
  const qualityPassed = Boolean(composition.riskInput && composition.riskResult);
  const riskEvaluated = Boolean(composition.riskResult);
  const riskPassed = Boolean(composition.riskResult?.allowed && positive4(composition.riskResult?.recommendedQuantity));
  const qualityCodes = qualityPassed ? [] : [...composition.blockers ?? []];
  const riskCodes = riskEvaluated && !riskPassed ? [...composition.riskResult?.blockCodes ?? [], ...composition.blockers ?? []] : [];
  return gateObservability({
    qualityGate: gateObservation({
      status: "MEASURED",
      evaluated: true,
      passed: qualityPassed,
      decision: qualityPassed ? "PASS" : "BLOCKED",
      provenance: "scanner-crypto-futures-paper-admission-composer.service.ts pre-risk validation outcome",
      observedAt,
      observationId: id,
      sourceCodes: qualityCodes
    }),
    riskGate: gateObservation({
      status: "MEASURED",
      evaluated: riskEvaluated,
      passed: riskPassed,
      decision: riskEvaluated ? riskPassed ? "PASS" : "BLOCKED" : "NOT_REACHED",
      provenance: riskEvaluated ? "scanner-crypto-futures-paper-admission-composer.service.ts riskResult" : "Trading Risk Engine not reached after measured Quality block",
      observedAt,
      observationId: id,
      sourceCodes: riskCodes
    }),
    reasonObservations: [
      ...reasonObservations({
        sourceStage: "QUALITY_GATE",
        sourceCodes: qualityCodes,
        canonicalReason: "QUALITY_GATE",
        lossless: true,
        provenance: "scanner-crypto-futures-paper-admission-composer.service.ts pre-risk blockers",
        observedAt,
        observationId: id
      }),
      ...reasonObservations({
        sourceStage: "RISK_GATE",
        sourceCodes: riskCodes,
        canonicalReason: "RISK_GATE",
        lossless: true,
        provenance: "scanner-crypto-futures-paper-admission-composer.service.ts riskResult.blockCodes",
        observedAt,
        observationId: id
      })
    ]
  });
}
function withFinalRiskBlock(observability, blockers) {
  const risk = observability.riskGate;
  return gateObservability({
    qualityGate: observability.qualityGate,
    riskGate: gateObservation({
      status: "MEASURED",
      evaluated: true,
      passed: false,
      decision: "BLOCKED",
      provenance: "scanner-crypto-futures-paper-admission-evidence-producer-v1 final risk-cost parity decision",
      observedAt: risk.observedAt,
      observationId: risk.observationId,
      sourceCodes: blockers
    }),
    reasonObservations: [
      ...observability.reasonObservations,
      ...reasonObservations({
        sourceStage: "RISK_GATE",
        sourceCodes: blockers,
        canonicalReason: "RISK_GATE",
        lossless: true,
        provenance: "scanner-crypto-futures-paper-admission-evidence-producer-v1 final risk-cost parity decision",
        observedAt: risk.observedAt,
        observationId: risk.observationId
      })
    ]
  });
}
function blocked3(blockers, composerStatus = null, observability = unknownGateObservability(blockers)) {
  return Object.freeze({
    status: "BLOCKED",
    producerVersion: SCANNER_CRYPTO_FUTURES_PAPER_ADMISSION_EVIDENCE_PRODUCER_VERSION,
    bundle: null,
    blockers: Object.freeze([...new Set(blockers)]),
    composerStatus,
    gateObservability: observability,
    ...safetyEnvelope3()
  });
}
function validBundleSafety(bundle) {
  return bundle.schemaVersion === SCANNER_PAPER_ADMISSION_BUNDLE_VERSION && bundle.executionAuthority === "NONE" && bundle.simulatedOnly === true && bundle.liveOrderAllowed === false && bundle.privateTradingApiAllowed === false && bundle.orderSubmitted === false && bundle.exchangeRequestSent === false && bundle.productionMutationAllowed === false;
}
function riskCostParityBlockers(composition, nowMs, recalculateRisk) {
  const bundle = composition.admissionResult?.bundle;
  const riskInput = composition.riskInput;
  const originalQuantity = composition.riskResult?.recommendedQuantity;
  const costPolicy = bundle?.executionEvidence?.costPolicy;
  if (!riskInput || !positive4(originalQuantity) || !costPolicy) {
    return ["P0_C9_RISK_COST_PARITY_EVIDENCE_REQUIRED"];
  }
  const executionRates = [
    // 스프레드는 레그당 ½만 반영한다(진입 mid→ask, 청산 bid→mid). composer의
    // executionCostRate와 같은 계수를 써야 P0-C9 parity가 일치한다.
    costPolicy.spreadRate * CRYPTO_FUTURES_PER_LEG_SPREAD_FACTOR,
    costPolicy.slippageRate,
    costPolicy.latencyRate,
    costPolicy.liquidityImpactRate,
    costPolicy.partialFillImpactRate
  ];
  if (!executionRates.every(nonNegative4)) {
    return ["P0_C9_RISK_COST_PARITY_EVIDENCE_INVALID"];
  }
  const conservativeExecutionRate = executionRates.reduce((sum, value) => sum + value, 0);
  const parityInput = Object.freeze({ ...riskInput, slippageRate: conservativeExecutionRate });
  const parityResult = recalculateRisk(parityInput, new Date(nowMs));
  if (!parityResult.allowed || !positive4(parityResult.recommendedQuantity)) {
    return [
      "P0_C9_RISK_COST_PARITY_BLOCKED",
      ...Array.isArray(parityResult.blockCodes) ? parityResult.blockCodes : []
    ];
  }
  const tolerance = Math.max(1e-12, originalQuantity * 1e-12);
  if (parityResult.recommendedQuantity + tolerance < originalQuantity) {
    return ["P0_C9_RISK_COST_PARITY_MISMATCH"];
  }
  return [];
}
function assertSources(sources) {
  if (!sources || typeof sources !== "object") {
    throw new TypeError("authoritative Crypto Futures Paper evidence sources are required");
  }
  for (const key of SOURCE_KEYS) {
    if (typeof sources[key] !== "function") {
      throw new TypeError(`authoritative Paper evidence source is required: ${key}`);
    }
  }
}
var AuthoritativeEvidenceSourceFailure = class extends Error {
  sourceKey;
  constructor(sourceKey) {
    super("AUTHORITATIVE_EVIDENCE_SOURCE_FAILED");
    this.name = "AuthoritativeEvidenceSourceFailure";
    this.sourceKey = sourceKey;
  }
};
function authoritativeSourceCode(kind, sourceKey) {
  return `P0_C9_AUTHORITATIVE_EVIDENCE_SOURCE_${kind}:${sourceKey}`;
}
async function readAuthoritativeSource(sources, sourceKey, context) {
  try {
    return await sources[sourceKey](context);
  } catch {
    throw new AuthoritativeEvidenceSourceFailure(sourceKey);
  }
}
function authoritativeMissingSourceCodes(values) {
  return SOURCE_KEYS.filter((sourceKey) => values[sourceKey] == null).map((sourceKey) => authoritativeSourceCode("MISSING", sourceKey));
}
function createScannerCryptoFuturesPaperAdmissionEvidenceProducer({
  sources,
  compose = composeScannerCryptoFuturesPaperAdmission,
  recalculateRisk = calculateTradingRisk,
  now = Date.now,
  maxEvidenceAgeMs
}) {
  assertSources(sources);
  if (typeof compose !== "function") throw new TypeError("Paper admission composer is required");
  if (typeof recalculateRisk !== "function") throw new TypeError("Trading Risk Engine parity recalculator is required");
  if (typeof now !== "function") throw new TypeError("Paper admission evidence clock is required");
  if (maxEvidenceAgeMs != null && (!finite5(maxEvidenceAgeMs) || maxEvidenceAgeMs <= 0)) {
    throw new TypeError("positive maxEvidenceAgeMs is required when provided");
  }
  return async function produceScannerCryptoFuturesPaperAdmissionEvidence({
    card,
    market,
    cycle,
    signal
  }) {
    const id = observationId(card, signal);
    if (market !== "CRYPTO_FUTURES") {
      return blocked3(["P0_C9_MARKET_NOT_OWNED"], null, unknownGateObservability(
        ["P0_C9_MARKET_NOT_OWNED"],
        null,
        id,
        "EVIDENCE_SOURCE",
        "UNKNOWN",
        false
      ));
    }
    let nowMs = now();
    if (!finite5(nowMs) || nowMs <= 0) return blocked3(["P0_C9_EVIDENCE_CLOCK_INVALID"], null, unknownGateObservability(
      ["P0_C9_EVIDENCE_CLOCK_INVALID"],
      null,
      id,
      "EVIDENCE_SOURCE",
      "UNKNOWN",
      false
    ));
    const context = Object.freeze({
      card,
      market,
      cycle,
      signal
    });
    let input;
    try {
      const paperCandidate = await readAuthoritativeSource(sources, "paperCandidate", context);
      const learningSnapshot = await readAuthoritativeSource(sources, "learningSnapshot", context);
      const paperState = await readAuthoritativeSource(sources, "paperState", context);
      const contractRules = await readAuthoritativeSource(sources, "contractRules", context);
      const publicEvidence = await readAuthoritativeSource(sources, "publicEvidence", context);
      const executionObservation = await readAuthoritativeSource(sources, "executionObservation", context);
      const supplementalCostEvidence = await readAuthoritativeSource(sources, "supplementalCostEvidence", context);
      nowMs = now();
      if (!finite5(nowMs) || nowMs <= 0) {
        return blocked3(["P0_C9_EVIDENCE_CLOCK_INVALID"], null, unknownGateObservability(
          ["P0_C9_EVIDENCE_CLOCK_INVALID"],
          null,
          id,
          "EVIDENCE_SOURCE",
          "UNKNOWN",
          false
        ));
      }
      const missingSourceCodes = authoritativeMissingSourceCodes({
        paperCandidate,
        learningSnapshot,
        paperState,
        contractRules,
        publicEvidence,
        executionObservation,
        supplementalCostEvidence
      });
      if (missingSourceCodes.length > 0) {
        return blocked3(["P0_C9_AUTHORITATIVE_EVIDENCE_SOURCE_MISSING"], null, unknownGateObservability(
          missingSourceCodes,
          nowMs,
          id,
          "EVIDENCE_SOURCE",
          "DATA_MISSING",
          true
        ));
      }
      input = {
        paperCandidate,
        learningSnapshot,
        paperState,
        contractRules,
        publicEvidence,
        executionObservation,
        supplementalCostEvidence,
        nowMs,
        ...maxEvidenceAgeMs == null ? {} : { maxEvidenceAgeMs }
      };
    } catch (error) {
      const exactSourceFailure = error instanceof AuthoritativeEvidenceSourceFailure;
      const sourceCodes = exactSourceFailure ? [authoritativeSourceCode("FAILED", error.sourceKey)] : ["P0_C9_AUTHORITATIVE_EVIDENCE_SOURCE_FAILED"];
      return blocked3(["P0_C9_AUTHORITATIVE_EVIDENCE_SOURCE_FAILED"], null, unknownGateObservability(
        sourceCodes,
        nowMs,
        id,
        "EVIDENCE_SOURCE",
        "UNKNOWN",
        exactSourceFailure
      ));
    }
    let composition;
    try {
      composition = compose(input);
    } catch {
      return blocked3(["P0_C9_ADMISSION_COMPOSER_FAILED"], null, unknownGateObservability(
        ["P0_C9_ADMISSION_COMPOSER_FAILED"],
        nowMs,
        id,
        "PAPER_ADMISSION",
        "UNKNOWN",
        false
      ));
    }
    const observedGates = compositionGateObservability(composition, nowMs, id);
    if (composition.status !== "READY" || composition.admissionResult?.status !== "READY" || !composition.admissionResult.bundle) {
      return blocked3([
        "P0_C9_ADMISSION_COMPOSER_BLOCKED",
        ...composition.blockers ?? [],
        ...composition.admissionResult?.blockers ?? []
      ], composition.status, observedGates);
    }
    const bundle = composition.admissionResult.bundle;
    if (!validBundleSafety(bundle)) {
      return blocked3(["P0_C9_CANONICAL_ADMISSION_BUNDLE_INVALID"], composition.status, observedGates);
    }
    const parityBlockers = riskCostParityBlockers(composition, nowMs, recalculateRisk);
    if (parityBlockers.length > 0) {
      return blocked3(parityBlockers, composition.status, withFinalRiskBlock(observedGates, parityBlockers));
    }
    return Object.freeze({
      status: "READY",
      producerVersion: SCANNER_CRYPTO_FUTURES_PAPER_ADMISSION_EVIDENCE_PRODUCER_VERSION,
      bundle,
      blockers: Object.freeze([]),
      composerStatus: composition.status,
      gateObservability: observedGates,
      ...safetyEnvelope3()
    });
  };
}

// src/services/paper-trading-state-snapshot.service.ts
import { createHash as createHash2 } from "node:crypto";
var PAPER_TRADING_STATE_SNAPSHOT_VERSION = "paper-trading-state-snapshot-v2";
function finite6(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function nonEmpty3(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function immutableSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
}
function sha256Digest(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}
function canonicalMarket(value) {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{1,39}$/u.test(value);
}
function canonicalCurrency(value) {
  return typeof value === "string" && /^[A-Z][A-Z0-9]{1,11}$/u.test(value);
}
function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}
function deepFreeze2(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze2(nested);
  }
  return value;
}
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
function stateDigest(state) {
  return createHash2("sha256").update(canonicalJson(state)).digest("hex");
}
function assertSnapshotState(state, nowMs, maximumAgeMs) {
  validateState(state);
  if (!nonEmpty3(state.account.id)) throw new Error("PAPER_STATE_ACCOUNT_ID_REQUIRED");
  if (!finite6(state.account.equity) || state.account.equity <= 0) {
    throw new Error("PAPER_STATE_EQUITY_REQUIRED");
  }
  if (!state.riskState || [
    state.riskState.dailyRealizedPnl,
    state.riskState.weeklyRealizedPnl,
    state.riskState.consecutiveLosses
  ].some((value) => !finite6(value))) {
    throw new Error("PAPER_STATE_RISK_STATE_REQUIRED");
  }
  if (!Array.isArray(state.processedEventIds)) throw new Error("PAPER_STATE_EVENT_IDS_REQUIRED");
  for (const position of state.positions) {
    if (!finite6(position.notionalValue) || position.notionalValue < 0) {
      throw new Error("PAPER_STATE_POSITION_EXPOSURE_REQUIRED");
    }
  }
  const stateUpdatedAtMs = Date.parse(state.updatedAt);
  if (!finite6(stateUpdatedAtMs) || stateUpdatedAtMs <= 0 || stateUpdatedAtMs > nowMs) {
    throw new Error("PAPER_STATE_TIMESTAMP_INVALID");
  }
  if (nowMs - stateUpdatedAtMs > maximumAgeMs) throw new Error("PAPER_STATE_STALE");
  return stateUpdatedAtMs;
}
function createImmutablePaperTradingStateSnapshot({
  state,
  sourceOwner,
  sourceSha,
  market,
  currency,
  provenance,
  publisherAccountIdSha256,
  observedAtMs = Date.now(),
  maximumAgeMs = 3e4
}) {
  if (!finite6(observedAtMs) || observedAtMs <= 0) throw new Error("PAPER_STATE_OBSERVED_AT_INVALID");
  if (!finite6(maximumAgeMs) || maximumAgeMs <= 0) throw new Error("PAPER_STATE_MAXIMUM_AGE_INVALID");
  if (!nonEmpty3(sourceOwner)) throw new Error("PAPER_STATE_SOURCE_OWNER_REQUIRED");
  if (!immutableSha(sourceSha)) throw new Error("PAPER_STATE_SOURCE_SHA_REQUIRED");
  if (!canonicalMarket(market)) throw new Error("PAPER_STATE_MARKET_REQUIRED");
  if (!canonicalCurrency(currency)) throw new Error("PAPER_STATE_CURRENCY_REQUIRED");
  if (!sha256Digest(publisherAccountIdSha256)) {
    throw new Error("PAPER_STATE_PUBLISHER_ACCOUNT_BINDING_REQUIRED");
  }
  if (!Array.isArray(provenance) || provenance.length === 0 || provenance.some((value) => !nonEmpty3(value))) {
    throw new Error("PAPER_STATE_PROVENANCE_REQUIRED");
  }
  const clonedState = cloneJson(state);
  const stateUpdatedAtMs = assertSnapshotState(clonedState, observedAtMs, maximumAgeMs);
  const openPositionCount = clonedState.positions.filter((position) => position.status !== "closed").length;
  return deepFreeze2({
    schemaVersion: PAPER_TRADING_STATE_SNAPSHOT_VERSION,
    paperStateSchemaVersion: clonedState.schemaVersion,
    sourceOwner: sourceOwner.trim(),
    sourceSha,
    market,
    currency,
    provenance: [...provenance],
    publisherAccountIdSha256,
    observedAtMs,
    stateUpdatedAtMs,
    maximumAgeMs,
    accountId: clonedState.account.id,
    equity: clonedState.account.equity,
    openPositionCount,
    stateDigestSha256: stateDigest(clonedState),
    state: clonedState,
    immutable: true,
    executionAuthority: "NONE",
    privateApiAllowed: false,
    liveTrading: false,
    financialMutationAllowed: false
  });
}
function validateImmutablePaperTradingStateSnapshot(value, nowMs = Date.now()) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("PAPER_STATE_SNAPSHOT_REQUIRED");
  }
  const snapshot = cloneJson(value);
  if (snapshot.schemaVersion !== PAPER_TRADING_STATE_SNAPSHOT_VERSION || snapshot.paperStateSchemaVersion !== 1 || snapshot.immutable !== true || snapshot.executionAuthority !== "NONE" || snapshot.privateApiAllowed !== false || snapshot.liveTrading !== false || snapshot.financialMutationAllowed !== false) {
    throw new Error("PAPER_STATE_SNAPSHOT_CONTRACT_INVALID");
  }
  const rebuilt = createImmutablePaperTradingStateSnapshot({
    state: snapshot.state,
    sourceOwner: snapshot.sourceOwner,
    sourceSha: snapshot.sourceSha,
    market: snapshot.market,
    currency: snapshot.currency,
    provenance: snapshot.provenance,
    publisherAccountIdSha256: snapshot.publisherAccountIdSha256,
    observedAtMs: snapshot.observedAtMs,
    maximumAgeMs: snapshot.maximumAgeMs
  });
  if (!finite6(nowMs) || nowMs < rebuilt.observedAtMs || nowMs - rebuilt.stateUpdatedAtMs > rebuilt.maximumAgeMs) {
    throw new Error("PAPER_STATE_SNAPSHOT_STALE_OR_FUTURE");
  }
  if (snapshot.stateUpdatedAtMs !== rebuilt.stateUpdatedAtMs || snapshot.accountId !== rebuilt.accountId || snapshot.equity !== rebuilt.equity || snapshot.openPositionCount !== rebuilt.openPositionCount || snapshot.stateDigestSha256 !== rebuilt.stateDigestSha256) {
    throw new Error("PAPER_STATE_SNAPSHOT_DIGEST_MISMATCH");
  }
  return rebuilt;
}

// src/services/scanner-price-plan-levels.ts
var SCANNER_PLAN_STOP_ATR_MULTIPLE = 1.25;
var SCANNER_PLAN_MIN_STOP_PCT = 8e-3;
var SCANNER_PLAN_TARGET1_R = 1.5;
var SCANNER_PLAN_TARGET2_R = 2.2;
var SCANNER_PLAN_FEE_RATE_PER_LEG = 6e-4;
var SCANNER_PLAN_SLIPPAGE_RATE_PER_LEG = 18e-4;
var SCANNER_PLAN_NET_RISK_REWARD = 1;
function computeScannerPlanLevels(input) {
  const { price, atr: atr2, direction } = input;
  if (!(price > 0) || !(atr2 > 0)) return null;
  const risk = Math.max(atr2 * SCANNER_PLAN_STOP_ATR_MULTIPLE, price * SCANNER_PLAN_MIN_STOP_PCT);
  if (!(risk > 0)) return null;
  const spread = Number.isFinite(input.spreadPercent) && Number(input.spreadPercent) > 0 ? Number(input.spreadPercent) / 100 / 2 : 0;
  const costPerLeg = SCANNER_PLAN_FEE_RATE_PER_LEG + SCANNER_PLAN_SLIPPAGE_RATE_PER_LEG + spread;
  const k = 1 - costPerLeg;
  const roundTripCost = 2 * price * costPerLeg;
  if (!(k > 0)) return null;
  const target1Distance = Math.max(
    risk * SCANNER_PLAN_TARGET1_R,
    (SCANNER_PLAN_NET_RISK_REWARD * (risk * k + roundTripCost) + roundTripCost) / k
  );
  const target2Distance = target1Distance * (SCANNER_PLAN_TARGET2_R / SCANNER_PLAN_TARGET1_R);
  const rewardRisk = target1Distance / risk;
  if (direction === "LONG") {
    const stopPrice2 = price - risk;
    return {
      stopPrice: stopPrice2,
      target1: price + target1Distance,
      target2: price + target2Distance,
      risk,
      rewardRisk
    };
  }
  const stopPrice = price + risk;
  const target1 = price - target1Distance;
  if (!(target1 > 0)) return null;
  return {
    stopPrice,
    target1,
    target2: Math.max(price * 0.01, price - target2Distance),
    risk,
    rewardRisk
  };
}

// src/services/scan-activity.ts
var lastScanRequestAt = 0;
function markScanActivity(nowMs = Date.now()) {
  lastScanRequestAt = nowMs;
}

// src/services/crypto-signal-scanner.service.ts
import { createHash as createHash4, randomUUID } from "node:crypto";
import { mkdir as mkdir2, readFile as readFile2, writeFile } from "node:fs/promises";
import path2 from "node:path";

// src/lib/provider-admission-control.ts
var PROVIDER_ADMISSION_CONFIG_LIMITS = Object.freeze({
  globalCapacity: Object.freeze({ min: 2, max: 64 }),
  providerCapacity: Object.freeze({ min: 1, max: 32 }),
  timeoutThreshold: Object.freeze({ min: 1, max: 32 }),
  cooldownMs: Object.freeze({ min: 10, max: 3e5 })
});
var PROVIDER_ADMISSION_TELEMETRY_LIMITS = Object.freeze({
  inactiveProviders: 128,
  inactiveOperationsPerProvider: 32
});
var ProviderAdmissionError = class extends Error {
  constructor(code, retryAfterMs) {
    super(code);
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.name = "ProviderAdmissionError";
    this.statusCode = 503;
  }
  statusCode;
};
function boundedInteger(value, label, limits) {
  if (!Number.isSafeInteger(value) || value < limits.min || value > limits.max) {
    throw new Error(`${label} must be a safe integer between ${limits.min} and ${limits.max}`);
  }
  return value;
}
function normalizedPart(value, label) {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a stable provider admission identifier`);
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized.length > 80 || !/^[a-z0-9._:-]+$/.test(normalized)) {
    throw new Error(`${label} must be a stable provider admission identifier`);
  }
  return normalized;
}
function normalizedDomain(value) {
  if (typeof value !== "string") {
    throw new Error("domain must be a stable provider admission domain");
  }
  const rawParts = value.trim().toLowerCase().split(":");
  if (rawParts.some((part) => !part)) {
    throw new Error("domain must be a stable provider admission domain");
  }
  if (rawParts[0]?.endsWith(".")) rawParts[0] = rawParts[0].slice(0, -1);
  const normalized = rawParts.join(":");
  const hostname = rawParts[0] ?? "";
  const hostnameLabels = hostname.split(".");
  const validHostname = hostname.length > 0 && hostname.length <= 253 && hostnameLabels.every((label) => label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
  const validNamespaces = rawParts.slice(1).every((part) => part.length <= 63 && /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(part));
  if (!validHostname || !validNamespaces || normalized.length > 253) {
    throw new Error("domain must be a stable provider admission domain");
  }
  return normalized;
}
function normalizedIdentity(identity2) {
  return {
    provider: normalizedPart(identity2.provider, "provider"),
    domain: normalizedDomain(identity2.domain),
    operationClass: normalizedPart(identity2.operationClass, "operationClass")
  };
}
function configuredInteger(env, name, fallback, limits) {
  const value = Number(env[name]);
  return Number.isSafeInteger(value) && value >= limits.min && value <= limits.max ? value : fallback;
}
function resolveProviderAdmissionDefaults(env = process.env) {
  const providerCapacity = configuredInteger(
    env,
    "PROVIDER_ADMISSION_PROVIDER_CAPACITY",
    6,
    PROVIDER_ADMISSION_CONFIG_LIMITS.providerCapacity
  );
  const globalCapacity = Math.max(
    providerCapacity + 1,
    configuredInteger(
      env,
      "PROVIDER_ADMISSION_GLOBAL_CAPACITY",
      12,
      PROVIDER_ADMISSION_CONFIG_LIMITS.globalCapacity
    )
  );
  const timeoutThreshold = Math.min(
    providerCapacity,
    configuredInteger(
      env,
      "PROVIDER_ADMISSION_TIMEOUT_THRESHOLD",
      providerCapacity,
      PROVIDER_ADMISSION_CONFIG_LIMITS.timeoutThreshold
    )
  );
  return {
    globalCapacity,
    providerCapacity,
    timeoutThreshold,
    cooldownMs: configuredInteger(
      env,
      "PROVIDER_ADMISSION_COOLDOWN_MS",
      2e3,
      PROVIDER_ADMISSION_CONFIG_LIMITS.cooldownMs
    )
  };
}
var PROCESS_WIDE_PROVIDER_ADMISSION_DEFAULTS = Object.freeze(
  resolveProviderAdmissionDefaults()
);
var ProviderAdmissionControl = class {
  globalCapacity;
  providerCapacity;
  timeoutThreshold;
  cooldownMs;
  maxOutstandingAgeMs;
  now;
  providers = /* @__PURE__ */ new Map();
  outstanding = /* @__PURE__ */ new Map();
  nextId = 1;
  admittedActive = 0;
  physicalOutstanding = 0;
  physicalOutstandingHighWater = 0;
  timedOutOutstanding = 0;
  lateSettledTotal = 0;
  rejectedCapacityTotal = 0;
  circuitOpenTotal = 0;
  circuitTripTotal = 0;
  constructor(options) {
    this.globalCapacity = boundedInteger(
      options.globalCapacity,
      "globalCapacity",
      PROVIDER_ADMISSION_CONFIG_LIMITS.globalCapacity
    );
    this.providerCapacity = boundedInteger(
      options.providerCapacity,
      "providerCapacity",
      PROVIDER_ADMISSION_CONFIG_LIMITS.providerCapacity
    );
    this.timeoutThreshold = boundedInteger(
      options.timeoutThreshold ?? this.providerCapacity,
      "timeoutThreshold",
      PROVIDER_ADMISSION_CONFIG_LIMITS.timeoutThreshold
    );
    this.cooldownMs = boundedInteger(
      options.cooldownMs,
      "cooldownMs",
      PROVIDER_ADMISSION_CONFIG_LIMITS.cooldownMs
    );
    this.maxOutstandingAgeMs = Math.max(1e4, options.maxOutstandingAgeMs ?? 12e4);
    this.now = options.now ?? Date.now;
    if (this.providerCapacity >= this.globalCapacity) {
      throw new Error("providerCapacity must be lower than globalCapacity to preserve provider isolation");
    }
    if (this.timeoutThreshold > this.providerCapacity) {
      throw new Error("timeoutThreshold must not exceed providerCapacity");
    }
  }
  start(identityInput, taskFactory, signal) {
    if (signal?.aborted) {
      throw new ProviderAdmissionError("ABORTED", 0);
    }
    const identity2 = normalizedIdentity(identityInput);
    const now = this.now();
    this.evictStaleOutstanding(now);
    const state = this.providerState(identity2);
    const operation = this.operationState(state, identity2.operationClass);
    let halfOpenProbe = false;
    if (state.circuitState === "open") {
      if (now < state.openUntil) {
        const error = this.circuitOpen(state, operation, state.openUntil - now);
        this.cleanupTelemetry(state);
        throw error;
      }
      if (state.physicalOutstanding >= this.providerCapacity || this.physicalOutstanding >= this.globalCapacity) {
        state.openUntil = now + this.cooldownMs;
        const error = this.circuitOpen(state, operation, this.cooldownMs);
        this.cleanupTelemetry(state);
        throw error;
      }
      state.circuitState = "half_open";
      state.halfOpenProbeActive = false;
    }
    if (state.circuitState === "half_open") {
      if (state.halfOpenProbeActive) {
        const error = this.circuitOpen(state, operation, this.cooldownMs);
        this.cleanupTelemetry(state);
        throw error;
      }
      halfOpenProbe = true;
    }
    if (this.physicalOutstanding >= this.globalCapacity || state.physicalOutstanding >= this.providerCapacity) {
      this.rejectedCapacityTotal += 1;
      state.rejectedCapacityTotal += 1;
      operation.rejectedCapacityTotal += 1;
      const error = new ProviderAdmissionError("CAPACITY_EXHAUSTED", this.cooldownMs);
      this.cleanupTelemetry(state);
      throw error;
    }
    if (halfOpenProbe) state.halfOpenProbeActive = true;
    const record7 = {
      id: this.nextId,
      admittedAt: now,
      state,
      operation,
      identity: identity2,
      logicalStatus: "active",
      physicalSettled: false,
      halfOpenProbe
    };
    this.nextId += 1;
    this.outstanding.set(record7.id, record7);
    this.admittedActive += 1;
    this.physicalOutstanding += 1;
    state.admittedActive += 1;
    state.physicalOutstanding += 1;
    operation.admittedActive += 1;
    operation.physicalOutstanding += 1;
    this.touchProvider(state);
    this.touchOperation(state, operation);
    this.physicalOutstandingHighWater = Math.max(
      this.physicalOutstandingHighWater,
      this.physicalOutstanding
    );
    state.physicalOutstandingHighWater = Math.max(
      state.physicalOutstandingHighWater,
      state.physicalOutstanding
    );
    operation.physicalOutstandingHighWater = Math.max(
      operation.physicalOutstandingHighWater,
      operation.physicalOutstanding
    );
    const task = Promise.resolve().then(taskFactory).then(
      (value) => {
        this.settlePhysical(record7);
        return value;
      },
      (reason) => {
        this.settlePhysical(record7);
        throw reason;
      }
    );
    void task.catch(() => void 0);
    let logicalSettled = false;
    const settleLogical = (status) => {
      if (logicalSettled) return;
      logicalSettled = true;
      this.settleLogical(record7, status);
    };
    return {
      task,
      lease: {
        identity: identity2,
        markCompleted: () => settleLogical("completed"),
        markRejected: () => settleLogical("rejected"),
        markTimedOut: () => settleLogical("timed_out"),
        markAborted: () => settleLogical("aborted")
      }
    };
  }
  snapshot() {
    const now = this.now();
    const providerRows = [...this.providers.values()].map((state) => ({
      provider: state.provider,
      domain: state.domain,
      circuitState: state.circuitState,
      admittedActive: state.admittedActive,
      physicalOutstanding: state.physicalOutstanding,
      physicalOutstandingHighWater: state.physicalOutstandingHighWater,
      timedOutOutstanding: state.timedOutOutstanding,
      lateSettledTotal: state.lateSettledTotal,
      rejectedCapacityTotal: state.rejectedCapacityTotal,
      circuitOpenTotal: state.circuitOpenTotal,
      circuitTripTotal: state.circuitTripTotal,
      oldestOutstandingAgeMs: this.oldestAge(now, (record7) => record7.state === state),
      consecutiveTimeouts: state.consecutiveTimeouts,
      operations: [...state.operations.values()].map((operation) => ({
        operationClass: operation.operationClass,
        admittedActive: operation.admittedActive,
        physicalOutstanding: operation.physicalOutstanding,
        physicalOutstandingHighWater: operation.physicalOutstandingHighWater,
        timedOutOutstanding: operation.timedOutOutstanding,
        lateSettledTotal: operation.lateSettledTotal,
        rejectedCapacityTotal: operation.rejectedCapacityTotal,
        circuitOpenTotal: operation.circuitOpenTotal,
        oldestOutstandingAgeMs: this.oldestAge(
          now,
          (record7) => record7.state === state && record7.operation === operation
        )
      })).sort((left, right) => left.operationClass.localeCompare(right.operationClass))
    })).sort((left, right) => `${left.provider}:${left.domain}`.localeCompare(`${right.provider}:${right.domain}`));
    return {
      configuredGlobalCapacity: this.globalCapacity,
      configuredProviderCapacity: this.providerCapacity,
      configuredTimeoutThreshold: this.timeoutThreshold,
      configuredCooldownMs: this.cooldownMs,
      admittedActive: this.admittedActive,
      physicalOutstanding: this.physicalOutstanding,
      physicalOutstandingHighWater: this.physicalOutstandingHighWater,
      timedOutOutstanding: this.timedOutOutstanding,
      lateSettledTotal: this.lateSettledTotal,
      rejectedCapacityTotal: this.rejectedCapacityTotal,
      circuitOpenTotal: this.circuitOpenTotal,
      circuitTripTotal: this.circuitTripTotal,
      oldestOutstandingAgeMs: this.oldestAge(now, () => true),
      providers: providerRows
    };
  }
  providerState(identity2) {
    const key = JSON.stringify([identity2.provider, identity2.domain]);
    const existing = this.providers.get(key);
    if (existing) {
      this.touchProvider(existing);
      return existing;
    }
    const state = {
      key,
      provider: identity2.provider,
      domain: identity2.domain,
      circuitState: "closed",
      openUntil: 0,
      halfOpenProbeActive: false,
      consecutiveTimeouts: 0,
      admittedActive: 0,
      physicalOutstanding: 0,
      physicalOutstandingHighWater: 0,
      timedOutOutstanding: 0,
      lateSettledTotal: 0,
      rejectedCapacityTotal: 0,
      circuitOpenTotal: 0,
      circuitTripTotal: 0,
      operations: /* @__PURE__ */ new Map()
    };
    this.providers.set(key, state);
    return state;
  }
  operationState(state, operationClass) {
    const existing = state.operations.get(operationClass);
    if (existing) {
      this.touchOperation(state, existing);
      return existing;
    }
    const operation = {
      operationClass,
      admittedActive: 0,
      physicalOutstanding: 0,
      physicalOutstandingHighWater: 0,
      timedOutOutstanding: 0,
      lateSettledTotal: 0,
      rejectedCapacityTotal: 0,
      circuitOpenTotal: 0
    };
    state.operations.set(operationClass, operation);
    return operation;
  }
  /**
   * task 가 영영 settle 되지 않으면 physicalOutstanding 이 회수되지 않아 공급자 용량이 잠긴다.
   * 오래된 미응답 기록을 timed_out 으로 정리해 새 요청이 들어갈 자리를 되찾는다.
   */
  evictStaleOutstanding(now) {
    for (const record7 of [...this.outstanding.values()]) {
      if (record7.physicalSettled || now - record7.admittedAt <= this.maxOutstandingAgeMs) continue;
      if (record7.logicalStatus === "active") {
        record7.logicalStatus = "timed_out";
        this.admittedActive = Math.max(0, this.admittedActive - 1);
        record7.state.admittedActive = Math.max(0, record7.state.admittedActive - 1);
        record7.operation.admittedActive = Math.max(0, record7.operation.admittedActive - 1);
        this.timedOutOutstanding += 1;
        record7.state.timedOutOutstanding += 1;
        record7.operation.timedOutOutstanding += 1;
      }
      this.settlePhysical(record7);
    }
  }
  circuitOpen(state, operation, retryAfterMs) {
    this.circuitOpenTotal += 1;
    state.circuitOpenTotal += 1;
    operation.circuitOpenTotal += 1;
    return new ProviderAdmissionError("CIRCUIT_OPEN", Math.max(1, retryAfterMs));
  }
  settleLogical(record7, status) {
    if (record7.logicalStatus !== "active") return;
    record7.logicalStatus = status;
    this.admittedActive = Math.max(0, this.admittedActive - 1);
    record7.state.admittedActive = Math.max(0, record7.state.admittedActive - 1);
    record7.operation.admittedActive = Math.max(0, record7.operation.admittedActive - 1);
    if (status === "timed_out") {
      record7.state.consecutiveTimeouts += 1;
      if (!record7.physicalSettled) {
        this.timedOutOutstanding += 1;
        record7.state.timedOutOutstanding += 1;
        record7.operation.timedOutOutstanding += 1;
      }
      if (record7.halfOpenProbe || record7.state.consecutiveTimeouts >= this.timeoutThreshold) {
        this.tripCircuit(record7.state);
      }
      this.touchProvider(record7.state);
      this.touchOperation(record7.state, record7.operation);
      this.cleanupTelemetry(record7.state);
      return;
    }
    if (status === "completed") {
      record7.state.consecutiveTimeouts = 0;
      if (record7.halfOpenProbe) this.closeCircuit(record7.state);
      this.touchProvider(record7.state);
      this.touchOperation(record7.state, record7.operation);
      this.cleanupTelemetry(record7.state);
      return;
    }
    if (status === "rejected") {
      record7.state.consecutiveTimeouts = 0;
      if (record7.halfOpenProbe) this.tripCircuit(record7.state);
      this.touchProvider(record7.state);
      this.touchOperation(record7.state, record7.operation);
      this.cleanupTelemetry(record7.state);
      return;
    }
    if (record7.halfOpenProbe) this.tripCircuit(record7.state);
    this.touchProvider(record7.state);
    this.touchOperation(record7.state, record7.operation);
    this.cleanupTelemetry(record7.state);
  }
  settlePhysical(record7) {
    if (record7.physicalSettled) return;
    record7.physicalSettled = true;
    this.outstanding.delete(record7.id);
    this.physicalOutstanding = Math.max(0, this.physicalOutstanding - 1);
    record7.state.physicalOutstanding = Math.max(0, record7.state.physicalOutstanding - 1);
    record7.operation.physicalOutstanding = Math.max(0, record7.operation.physicalOutstanding - 1);
    if (record7.logicalStatus === "timed_out") {
      this.timedOutOutstanding = Math.max(0, this.timedOutOutstanding - 1);
      record7.state.timedOutOutstanding = Math.max(0, record7.state.timedOutOutstanding - 1);
      record7.operation.timedOutOutstanding = Math.max(0, record7.operation.timedOutOutstanding - 1);
    }
    if (record7.logicalStatus === "timed_out" || record7.logicalStatus === "aborted") {
      this.lateSettledTotal += 1;
      record7.state.lateSettledTotal += 1;
      record7.operation.lateSettledTotal += 1;
    }
    this.touchProvider(record7.state);
    this.touchOperation(record7.state, record7.operation);
    this.cleanupTelemetry(record7.state);
  }
  tripCircuit(state) {
    if (state.circuitState === "open") return;
    state.circuitState = "open";
    state.openUntil = this.now() + this.cooldownMs;
    state.halfOpenProbeActive = false;
    state.circuitTripTotal += 1;
    this.circuitTripTotal += 1;
  }
  closeCircuit(state) {
    state.circuitState = "closed";
    state.openUntil = 0;
    state.halfOpenProbeActive = false;
    state.consecutiveTimeouts = 0;
  }
  touchProvider(state) {
    if (!this.providers.delete(state.key)) return;
    this.providers.set(state.key, state);
  }
  touchOperation(state, operation) {
    if (!state.operations.delete(operation.operationClass)) return;
    state.operations.set(operation.operationClass, operation);
  }
  providerCanBeEvicted(state) {
    return state.admittedActive === 0 && state.physicalOutstanding === 0 && state.timedOutOutstanding === 0 && state.circuitState === "closed" && !state.halfOpenProbeActive;
  }
  operationCanBeEvicted(state, operation) {
    return state.circuitState === "closed" && !state.halfOpenProbeActive && operation.admittedActive === 0 && operation.physicalOutstanding === 0 && operation.timedOutOutstanding === 0;
  }
  cleanupTelemetry(state) {
    if (state && state.operations.size > PROVIDER_ADMISSION_TELEMETRY_LIMITS.inactiveOperationsPerProvider) {
      let removableOperations = [...state.operations.values()].filter((operation) => this.operationCanBeEvicted(state, operation)).length - PROVIDER_ADMISSION_TELEMETRY_LIMITS.inactiveOperationsPerProvider;
      if (removableOperations > 0) {
        for (const [key, operation] of state.operations) {
          if (removableOperations <= 0) break;
          if (!this.operationCanBeEvicted(state, operation)) continue;
          state.operations.delete(key);
          removableOperations -= 1;
        }
      }
    }
    if (this.providers.size <= PROVIDER_ADMISSION_TELEMETRY_LIMITS.inactiveProviders) return;
    let removableProviders = [...this.providers.values()].filter((state2) => this.providerCanBeEvicted(state2)).length - PROVIDER_ADMISSION_TELEMETRY_LIMITS.inactiveProviders;
    if (removableProviders <= 0) return;
    for (const [key, state2] of this.providers) {
      if (removableProviders <= 0) break;
      if (!this.providerCanBeEvicted(state2)) continue;
      this.providers.delete(key);
      removableProviders -= 1;
    }
  }
  oldestAge(now, matches) {
    let oldest = 0;
    for (const record7 of this.outstanding.values()) {
      if (matches(record7)) oldest = Math.max(oldest, Math.max(0, now - record7.admittedAt));
    }
    return oldest;
  }
};
var processWideProviderAdmission = new ProviderAdmissionControl(
  PROCESS_WIDE_PROVIDER_ADMISSION_DEFAULTS
);

// src/lib/bounded-work-pool.ts
var BoundedWorkTimeoutError = class extends Error {
  constructor(timeoutMs) {
    super(`Bounded work item exceeded ${timeoutMs}ms`);
    this.timeoutMs = timeoutMs;
    this.name = "BoundedWorkTimeoutError";
  }
};
function positiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}
async function runWithTimeout(task, controller, timeoutMs) {
  let timer;
  let removeAbortListener;
  const aborted = new Promise((_resolve, reject) => {
    const onAbort = () => reject(
      controller.signal.reason instanceof Error ? controller.signal.reason : new Error("Bounded work item aborted")
    );
    controller.signal.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => controller.signal.removeEventListener("abort", onAbort);
  });
  try {
    return await Promise.race([
      task,
      aborted,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new BoundedWorkTimeoutError(timeoutMs);
          controller.abort(error);
          reject(error);
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    removeAbortListener?.();
  }
}
async function runBoundedWorkPool(items, worker, options) {
  const concurrency = Math.min(
    positiveInteger(options.concurrency, "concurrency"),
    Math.max(items.length, 1)
  );
  const deadlineMs = positiveInteger(options.deadlineMs, "deadlineMs");
  const itemTimeoutMs = positiveInteger(options.itemTimeoutMs, "itemTimeoutMs");
  const now = options.now ?? Date.now;
  const admission = options.admission === false || options.admission == null ? null : options.admission;
  if (admission && !admission.identity) {
    throw new Error("admission.identity is required for process-wide provider isolation");
  }
  const admissionControl = admission?.control ?? (admission ? processWideProviderAdmission : null);
  const admissionIdentity = admission?.identity;
  const startedAt = now();
  const deadlineAt = startedAt + deadlineMs;
  const outcomes = [];
  const activeControllers = /* @__PURE__ */ new Set();
  let nextIndex = 0;
  let activeCount = 0;
  let maxConcurrency = 0;
  let deadlineExhausted = false;
  const abortActive = () => {
    for (const controller of activeControllers) {
      if (!controller.signal.aborted) controller.abort(options.signal?.reason);
    }
  };
  options.signal?.addEventListener("abort", abortActive, { once: true });
  const takeNext = () => {
    if (deadlineExhausted || options.signal?.aborted || nextIndex >= items.length || now() >= deadlineAt) {
      return null;
    }
    const index = nextIndex;
    nextIndex += 1;
    return index;
  };
  const runWorker = async () => {
    while (true) {
      const index = takeNext();
      if (index == null) return;
      const itemStartedAt = now();
      const remainingMs = Math.max(1, deadlineAt - itemStartedAt);
      const timeoutMs = Math.min(itemTimeoutMs, remainingMs);
      const controller = new AbortController();
      let retireLane = false;
      let admitted = null;
      try {
        if (admissionControl && admissionIdentity) {
          admitted = admissionControl.start(
            admissionIdentity,
            () => worker(items[index], index, controller.signal),
            controller.signal
          );
        }
        activeControllers.add(controller);
        activeCount += 1;
        maxConcurrency = Math.max(maxConcurrency, activeCount);
        const value = await runWithTimeout(
          admitted?.task ?? worker(items[index], index, controller.signal),
          controller,
          timeoutMs
        );
        admitted?.lease.markCompleted();
        outcomes.push({
          index,
          status: "fulfilled",
          value,
          elapsedMs: Math.max(0, now() - itemStartedAt)
        });
      } catch (reason) {
        const timedOut = reason instanceof BoundedWorkTimeoutError;
        if (timedOut) admitted?.lease.markTimedOut();
        else if (controller.signal.aborted) admitted?.lease.markAborted();
        else admitted?.lease.markRejected();
        if (timedOut) {
          retireLane = true;
          if (timeoutMs === remainingMs) deadlineExhausted = true;
        }
        outcomes.push({
          index,
          status: timedOut ? "timed_out" : "rejected",
          reason,
          elapsedMs: Math.max(0, now() - itemStartedAt)
        });
      } finally {
        if (admitted || activeControllers.has(controller)) {
          activeCount = Math.max(0, activeCount - 1);
        }
        activeControllers.delete(controller);
      }
      if (retireLane) return;
    }
  };
  try {
    await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  } finally {
    options.signal?.removeEventListener("abort", abortActive);
    abortActive();
  }
  outcomes.sort((left, right) => left.index - right.index);
  const elapsedMs = Math.max(0, now() - startedAt);
  const fulfilledCount = outcomes.filter((item) => item.status === "fulfilled").length;
  const rejectedCount = outcomes.filter((item) => item.status === "rejected").length;
  const timedOutCount = outcomes.filter((item) => item.status === "timed_out").length;
  return {
    outcomes,
    startedCount: outcomes.length,
    fulfilledCount,
    rejectedCount,
    timedOutCount,
    deadlineReached: deadlineExhausted || nextIndex < items.length || elapsedMs >= deadlineMs,
    aborted: options.signal?.aborted === true,
    elapsedMs,
    maxConcurrency
  };
}

// src/lib/closed-bar-cache.ts
var CLOSED_BAR_BUCKET_MS = {
  "1m": 6e4,
  "3m": 18e4,
  "5m": 3e5,
  "15m": 9e5,
  "30m": 18e5,
  "60m": 36e5,
  "1H": 36e5,
  "4H": 144e5,
  "1D": 864e5
};
function closedBarCacheFresh(savedAtMs, timeframe, nowMs = Date.now()) {
  const bucket = CLOSED_BAR_BUCKET_MS[String(timeframe)];
  if (!bucket || !Number.isFinite(savedAtMs) || savedAtMs <= 0) return false;
  const lastClose = Math.floor(nowMs / bucket) * bucket;
  return savedAtMs >= lastClose + 1e3;
}

// src/services/scanner-signal-lifecycle.service.ts
import { createHash as createHash3 } from "node:crypto";

// src/services/scanner-data-quality.service.ts
var TIMEFRAME_MS = {
  "1m": 6e4,
  "3m": 3 * 6e4,
  "5m": 5 * 6e4,
  "15m": 15 * 6e4,
  "30m": 30 * 6e4,
  "60m": 60 * 6e4,
  "1H": 60 * 6e4,
  "4H": 4 * 60 * 6e4,
  "1D": 24 * 60 * 6e4,
  "1W": 7 * 24 * 60 * 6e4
};
var SESSION_AWARE_RECENT_STALE_MS = 4 * 24 * 60 * 6e4;
function compactKoreaTimestamp(value) {
  if (!/^(?:\d{8}|\d{14})$/.test(value)) return null;
  const digits = value;
  const year = digits.slice(0, 4);
  const month = digits.slice(4, 6);
  const day = digits.slice(6, 8);
  const hour = digits.length === 14 ? digits.slice(8, 10) : "00";
  const minute = digits.length === 14 ? digits.slice(10, 12) : "00";
  const second = digits.length === 14 ? digits.slice(12, 14) : "00";
  const parsed = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}+09:00`);
  return Number.isFinite(parsed) ? parsed : null;
}
function scannerTimestampMs(value) {
  if (typeof value === "number") {
    const parsed2 = value < 1e10 ? value * 1e3 : value;
    return Number.isFinite(parsed2) && parsed2 > 0 ? parsed2 : null;
  }
  const compact = compactKoreaTimestamp(value);
  if (compact != null) return compact;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}
function clamp(value, min = 0, max = 100) {
  return Math.min(max, Math.max(min, value));
}
function pushIssue(issues, code, severity, message) {
  if (issues.some((issue) => issue.code === code && issue.severity === severity)) return;
  issues.push({ code, severity, message });
}
function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}
var CONTINUOUS_SESSION_MINUTES = {
  "Asia/Seoul": { open: 9 * 60, close: 15 * 60 + 30 },
  "America/New_York": { open: 9 * 60 + 30, close: 16 * 60 }
};
function zonedClock(at, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date(at));
  const get = (type) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    minute: Number(get("hour")) * 60 + Number(get("minute"))
  };
}
function isOutsideContinuousSession(previousAt, currentAt, timeZone) {
  const session = CONTINUOUS_SESSION_MINUTES[timeZone];
  if (!session) return false;
  const prev = zonedClock(previousAt, timeZone);
  const cur = zonedClock(currentAt, timeZone);
  if (prev.date !== cur.date) return false;
  return prev.minute >= session.close || prev.minute < session.open || cur.minute <= session.open;
}
function shouldInspectGap(gap, expectedIntervalMs, timeframe, sessionAware, previousAt, currentAt, sessionTimeZone) {
  if (gap <= expectedIntervalMs * 1.8) return false;
  if (!sessionAware) return true;
  if (timeframe === "1D" || timeframe === "1W") return false;
  if (isOutsideContinuousSession(previousAt, currentAt, sessionTimeZone)) return false;
  if (gap >= 6 * 60 * 6e4) {
    const dates = new Intl.DateTimeFormat("en-CA", { timeZone: sessionTimeZone });
    if (dates.format(new Date(previousAt)) !== dates.format(new Date(currentAt))) return false;
  }
  return true;
}
function inspectCandles(input, issues, expectedIntervalMs, now) {
  const seen = /* @__PURE__ */ new Set();
  const ordered = [];
  let previousInputAt = null;
  for (const candle of input.candles) {
    const at = scannerTimestampMs(candle.time);
    if (at == null) {
      pushIssue(issues, "INVALID_OHLC", "blocking", "캔들 timestamp가 유효하지 않습니다.");
      continue;
    }
    if (seen.has(at)) {
      pushIssue(issues, "DUPLICATE_CANDLE", "blocking", "동일 timestamp 캔들이 중복되었습니다.");
    }
    if (at > now) {
      pushIssue(issues, "FUTURE_TIMESTAMP", "blocking", "현재 시각 이후의 캔들은 신호 근거로 사용할 수 없습니다.");
    }
    if (previousInputAt != null && at < previousInputAt) {
      pushIssue(issues, "OUT_OF_ORDER_CANDLE", "blocking", "입력 캔들의 시간 순서가 지표 계산 순서와 일치하지 않습니다.");
    }
    previousInputAt = at;
    seen.add(at);
    ordered.push({ at, candle });
    const { open, high, low, close, volume } = candle;
    const prices = [open, high, low, close];
    const validPrices = prices.every((price) => Number.isFinite(price) && price > 0);
    if (!validPrices || high < Math.max(open, close, low) || low > Math.min(open, close, high)) {
      pushIssue(issues, "INVALID_OHLC", "blocking", "OHLC 가격 관계가 유효하지 않습니다.");
    }
    if (!Number.isFinite(volume) || volume < 0) {
      pushIssue(issues, "INVALID_VOLUME", "blocking", "거래량이 음수이거나 유효한 숫자가 아닙니다.");
    }
  }
  ordered.sort((left, right) => left.at - right.at);
  if (!ordered.length) {
    pushIssue(issues, "MISSING_CANDLE", "blocking", "검증 가능한 캔들이 없습니다.");
    return null;
  }
  if (expectedIntervalMs != null && ordered.length >= 2) {
    const largeGaps = ordered.slice(1).filter((row, index) => shouldInspectGap(
      row.at - ordered[index].at,
      expectedIntervalMs,
      input.timeframe,
      input.sessionAware === true,
      ordered[index].at,
      row.at,
      input.sessionTimeZone ?? "UTC"
    ));
    if (largeGaps.length) {
      const missingCount = largeGaps.reduce((sum, row) => {
        const index = ordered.indexOf(row);
        return sum + Math.max(1, Math.round((row.at - ordered[index - 1].at) / expectedIntervalMs) - 1);
      }, 0);
      const ratio = missingCount / (ordered.length + missingCount);
      pushIssue(
        issues,
        "MISSING_CANDLE",
        ratio >= 0.08 ? "blocking" : "warning",
        `거래 구간 내 공백 ${largeGaps.length}개에서 예상 캔들 ${missingCount}개가 누락되었습니다.`
      );
    }
  }
  const last = ordered.at(-1);
  if (expectedIntervalMs != null) {
    const staleMultiplier = Math.max(1.5, input.staleMultiplier ?? 3);
    const age = now - last.at;
    if (age > expectedIntervalMs * staleMultiplier) {
      const recentClosedSession = input.sessionAware === true && age >= 0 && age <= SESSION_AWARE_RECENT_STALE_MS;
      pushIssue(
        issues,
        "STALE_TIMESTAMP",
        recentClosedSession ? "warning" : "blocking",
        recentClosedSession ? "최근 거래세션 이후 주말·휴장·미완성 세션 가능성이 있어 최신성은 보수적으로 제한합니다." : "최신 캔들 timestamp가 허용 범위를 벗어났습니다."
      );
    }
  }
  if (ordered.length >= 8) {
    const returns = [];
    for (let index = 1; index < ordered.length; index += 1) {
      const previous = ordered[index - 1].candle.close;
      const current = ordered[index].candle.close;
      if (previous > 0 && current > 0) returns.push(Math.abs(current / previous - 1));
    }
    const baseline = median(returns.slice(0, -1));
    const latestMove = returns.at(-1) ?? 0;
    const dynamicLimit = Math.max(0.12, (baseline ?? 0) * 12);
    if (latestMove > dynamicLimit) {
      pushIssue(
        issues,
        "ABNORMAL_SPIKE",
        latestMove >= 0.45 ? "blocking" : "warning",
        `직전 캔들 대비 ${(latestMove * 100).toFixed(2)}% 급변이 감지되었습니다.`
      );
    }
  }
  return new Date(last.at).toISOString();
}
function inspectProviders(input, issues) {
  const observations = (input.providerObservations ?? []).filter((row) => row.provider.trim() && Number.isFinite(row.price) && row.price > 0);
  for (const row of observations) {
    if (row.symbol.trim().toUpperCase() !== input.symbol.trim().toUpperCase()) {
      pushIssue(
        issues,
        "SYMBOL_MISMATCH",
        "blocking",
        `provider ${row.provider}의 심볼이 요청 심볼과 일치하지 않습니다.`
      );
    }
  }
  if (observations.length < 2) return;
  const prices = observations.map((row) => row.price);
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  const midpoint = (low + high) / 2;
  const disagreement = midpoint > 0 ? (high - low) / midpoint * 100 : Number.POSITIVE_INFINITY;
  const threshold = Math.max(0.1, input.providerDisagreementPercent ?? 2);
  if (disagreement > threshold) {
    pushIssue(
      issues,
      "PROVIDER_DISAGREEMENT",
      disagreement >= threshold * 2 ? "blocking" : "warning",
      `provider 가격 차이가 ${disagreement.toFixed(2)}%로 허용 범위를 넘었습니다.`
    );
  }
}
function evaluateScannerDataQuality(input) {
  const issues = [];
  const now = input.now ?? Date.now();
  const expectedIntervalMs = TIMEFRAME_MS[input.timeframe] ?? null;
  const lastTimestamp = inspectCandles(input, issues, expectedIntervalMs, now);
  inspectProviders(input, issues);
  if (input.marketClosed) {
    pushIssue(issues, "MARKET_CLOSED", "blocking", "현재 시장이 거래 가능 상태가 아닙니다.");
  }
  if (input.tradingHalt) {
    pushIssue(issues, "TRADING_HALT", "blocking", "거래 정지 상태가 감지되었습니다.");
  }
  const warningCount = issues.filter((issue) => issue.severity === "warning").length;
  const blockingCount = issues.filter((issue) => issue.severity === "blocking").length;
  const score = Math.round(clamp(100 - warningCount * 10 - blockingCount * 35));
  const state = blockingCount > 0 ? "DATA_UNTRUSTED" : warningCount > 0 ? "DEGRADED" : "TRUSTED";
  const freshnessRestricted = issues.some((issue) => issue.code === "STALE_TIMESTAMP" || issue.code === "MARKET_CLOSED");
  const closedSessionStaleOnly = state !== "DATA_UNTRUSTED" && input.sessionAware === true && issues.some((issue) => issue.code === "STALE_TIMESTAMP" && issue.severity === "warning") && issues.every((issue) => issue.severity === "warning" && (issue.code === "STALE_TIMESTAMP" || issue.code === "MISSING_CANDLE")) && lastTimestamp != null && Number.isFinite(Date.parse(lastTimestamp)) && now - Date.parse(lastTimestamp) <= SESSION_AWARE_RECENT_STALE_MS;
  return {
    state,
    score,
    strongSignalAllowed: state !== "DATA_UNTRUSTED" && score >= 80 && !freshnessRestricted,
    planAllowed: state !== "DATA_UNTRUSTED" && score >= 80 && (!freshnessRestricted || closedSessionStaleOnly),
    issues,
    observedCandleCount: input.candles.length,
    expectedIntervalMs,
    lastTimestamp
  };
}

// src/services/scanner-signal-lifecycle.service.ts
var records = /* @__PURE__ */ new Map();
var RECORD_TTL_MS = 7 * 24 * 60 * 6e4;
var SCANNER_TERMINAL_STATES = /* @__PURE__ */ new Set([
  "INVALIDATED",
  "EXPIRED",
  "REJECTED",
  "CANCELLED",
  "CLOSED"
]);
var ORDER_OWNED_STATES = /* @__PURE__ */ new Set([
  "APPROVED",
  "EXECUTING",
  "PARTIALLY_FILLED",
  "FILLED",
  "MANAGING",
  "CLOSED",
  "REJECTED",
  "CANCELLED"
]);
function alertKey(signalId2) {
  return `scanner-alert:${createHash3("sha256").update(`${signalId2}:APPROVAL_PENDING`).digest("hex").slice(0, 32)}`;
}
function lifecycleKey(memberId, baseSignalId) {
  return `${memberId}:${baseSignalId}`;
}
function invalid(card) {
  return card.dataState === "unavailable" || card.dataState === "untrusted" || card.dataQuality?.state === "DATA_UNTRUSTED" || card.dataQuality?.strongSignalAllowed === false || card.riskScore != null && card.riskScore >= 80 || card.listingStatus === "UNKNOWN" && card.dataState !== "complete";
}
function insideEntryZone(card) {
  const zone = card.pricePlan.entryZone;
  if (!zone || !Number.isFinite(card.price)) return false;
  const low = Math.min(zone.from, zone.to);
  const high = Math.max(zone.from, zone.to);
  return card.price >= low && card.price <= high;
}
function normalizedPrevious(previous) {
  if (previous === "DETECTED") return "CANDIDATE";
  if (previous === "WATCHING") return "CONFIRMED";
  if (previous === "READY_FOR_APPROVAL") return "APPROVAL_PENDING";
  if (previous === "WEAKENED") return "INVALIDATED";
  return previous;
}
function scannerCardAlertEligible(card) {
  if (card.strongSignalEligible !== true) return false;
  if (card.signalQuality && card.signalQuality.pass === false) return false;
  if (card.signalGrade != null && card.signalGrade !== "S" && card.signalGrade !== "A") return false;
  return true;
}
function nextState(previousState, card, now, freshEvidence) {
  const previous = normalizedPrevious(previousState);
  if (previous && ORDER_OWNED_STATES.has(previous)) return previous;
  if (!Number.isFinite(Date.parse(card.expiresAt)) || Date.parse(card.expiresAt) <= now) return "EXPIRED";
  if (invalid(card)) return "INVALIDATED";
  if (!scannerCardAlertEligible(card)) {
    return previous && ["CONFIRMED", "ARMED", "ENTRY_ZONE", "APPROVAL_PENDING"].includes(previous) ? "INVALIDATED" : "CANDIDATE";
  }
  if (!freshEvidence) return previous ?? "CANDIDATE";
  if (previous == null || previous === "INVALIDATED" || previous === "EXPIRED") return "CANDIDATE";
  if (previous === "CANDIDATE") return "CONFIRMED";
  if (previous === "CONFIRMED") return "ARMED";
  if (previous === "ARMED") return insideEntryZone(card) ? "ENTRY_ZONE" : "ARMED";
  if (previous === "ENTRY_ZONE") return insideEntryZone(card) ? "APPROVAL_PENDING" : "ARMED";
  if (previous === "APPROVAL_PENDING") return insideEntryZone(card) ? "APPROVAL_PENDING" : "ARMED";
  return "CANDIDATE";
}
function alertFrom(card, idempotencyKey) {
  return {
    idempotencyKey,
    signalId: card.signalId,
    assetClass: card.assetClass,
    market: card.market,
    symbol: card.symbol,
    direction: card.direction,
    state: "APPROVAL_PENDING",
    entryZone: card.pricePlan.entryZone,
    stopLoss: card.pricePlan.stopLoss,
    targets: card.pricePlan.targets,
    expiresAt: card.expiresAt,
    evidence: card.evidence.filter((item) => item.status === "matched").flatMap((item) => item.reasons).slice(0, 8),
    orderSubmitted: false,
    exchangeRequestSent: false,
    signalGrade: card.signalGrade,
    signalQualityPass: card.signalQuality ? card.signalQuality.pass : void 0
  };
}
function splitSignalId(signalId2) {
  const cycleMarker = ":cycle:";
  const markerIndex = signalId2.lastIndexOf(cycleMarker);
  return {
    baseSignalId: markerIndex >= 0 ? signalId2.slice(0, markerIndex) : signalId2,
    cycle: markerIndex >= 0 ? Number(signalId2.slice(markerIndex + cycleMarker.length)) : 1
  };
}
function strategyScopedBaseSignalId(card) {
  const baseSignalId = splitSignalId(card.signalId).baseSignalId;
  if (!card.strategyMode || baseSignalId.includes(":strategy:")) return baseSignalId;
  return `${baseSignalId}:strategy:${card.strategyMode}`;
}
function applyScannerSignalLifecycle(memberId, cards, now = Date.now()) {
  for (const [key, record7] of records) {
    if (now - record7.lastSeenAt > RECORD_TTL_MS) records.delete(key);
  }
  const alerts = [];
  const updated = cards.map((card) => {
    const baseSignalId = strategyScopedBaseSignalId(card);
    const key = lifecycleKey(memberId, baseSignalId);
    const existing = records.get(key);
    const observed = card.evidence.find((item) => item.key === "data-quality")?.observedAt ?? card.observedAt;
    const evidenceAt = scannerTimestampMs(observed);
    const validEvidence = evidenceAt != null && evidenceAt <= now;
    const freshEvidence = validEvidence && (!existing || evidenceAt > existing.lastEvidenceAt);
    let cycle = existing?.cycle ?? 1;
    const existingState = normalizedPrevious(existing?.state ?? null);
    if (existing && existingState != null && SCANNER_TERMINAL_STATES.has(existingState) && card.strongSignalEligible && freshEvidence && !["APPROVED", "EXECUTING", "PARTIALLY_FILLED", "FILLED", "MANAGING"].includes(existingState)) {
      cycle += 1;
    }
    const resetCycle = !existing || cycle !== existing.cycle;
    const previous = resetCycle ? null : existingState;
    const expiresAt = resetCycle ? Date.parse(card.expiresAt) : existing.expiresAt;
    const pricePlan2 = structuredClone(resetCycle ? card.pricePlan : existing.pricePlan);
    const stableCard = { ...card, expiresAt: Number.isFinite(expiresAt) ? new Date(expiresAt).toISOString() : "", pricePlan: pricePlan2 };
    const state = nextState(previous, validEvidence ? stableCard : { ...stableCard, dataState: "untrusted" }, now, freshEvidence);
    const confirmationStreak = card.strongSignalEligible ? resetCycle ? 1 : (existing?.confirmationStreak ?? 0) + (freshEvidence ? 1 : 0) : 0;
    const signalId2 = cycle === 1 ? baseSignalId : `${baseSignalId}:cycle:${cycle}`;
    const nextCard = {
      ...stableCard,
      signalId: signalId2,
      signalState: state,
      strongSignalEligible: card.strongSignalEligible && !SCANNER_TERMINAL_STATES.has(state)
    };
    const idempotencyKey = alertKey(signalId2);
    let lastAlertKey = resetCycle ? null : existing?.lastAlertKey ?? null;
    if (state === "APPROVAL_PENDING" && lastAlertKey !== idempotencyKey && scannerCardAlertEligible(nextCard)) {
      alerts.push(alertFrom(nextCard, idempotencyKey));
      lastAlertKey = idempotencyKey;
    }
    records.set(key, {
      baseSignalId,
      cycle,
      state,
      confirmationStreak,
      firstSeenAt: resetCycle ? now : existing?.firstSeenAt ?? now,
      lastSeenAt: now,
      lastEvidenceAt: validEvidence ? Math.max(evidenceAt, resetCycle ? 0 : existing.lastEvidenceAt) : resetCycle ? now : existing.lastEvidenceAt,
      expiresAt,
      pricePlan: structuredClone(pricePlan2),
      lastAlertKey
    });
    return nextCard;
  });
  return { cards: updated, alerts };
}

// src/services/scanner-noise-filter.service.ts
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

// src/research/agent-committee.ts
var COMMITTEE_VERSION = "committee-v1";
var AGENT_NAMES = {
  market: "시황·거시 에이전트",
  kr: "국내주식 에이전트",
  us: "해외주식 에이전트",
  spot: "코인현물 에이전트",
  futures: "코인선물 에이전트",
  chart: "차트분석 에이전트",
  news: "뉴스 에이전트",
  disclosure: "공시 에이전트",
  event: "이벤트 감시 에이전트",
  ml: "머신러닝 에이전트",
  strategy: "전략 에이전트",
  risk: "리스크·자금관리 에이전트",
  quality: "데이터 품질 에이전트"
};
var WEIGHTS = {
  market: 1.2,
  kr: 0.8,
  us: 0.8,
  spot: 0.8,
  futures: 0.8,
  chart: 1.1,
  news: 0.7,
  disclosure: 0.8,
  event: 0.75,
  ml: 1.2,
  strategy: 1,
  risk: 1.3,
  quality: 1.1
};
function clamp2(value, max = 0.95) {
  if (!Number.isFinite(value)) return 0.3;
  return Math.round(Math.min(max, Math.max(0.05, value)) * 100) / 100;
}
function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
function opinion(agentId, stance, confidence, claim, hardVeto = false) {
  return {
    agentId,
    name: AGENT_NAMES[agentId],
    stance,
    confidence: clamp2(confidence),
    weight: WEIGHTS[agentId],
    claim: claim.slice(0, 120),
    ...hardVeto ? { hardVeto: true } : {}
  };
}
function laneDesk(agentId, targetLane, input) {
  if (input.lane !== targetLane) return opinion(agentId, "NEUTRAL", 0.1, `${targetLane} 후보가 아니어서 해당 없음.`);
  if (input.direction === "NEUTRAL") return opinion(agentId, "NEUTRAL", 0.3, "방향 신호가 없어 시장 관점 판단을 보류합니다.");
  if (input.targetPct == null) return opinion(agentId, "NEUTRAL", 0.3, "목표가가 없어 비용 대비 기대폭을 확인할 수 없습니다.");
  if (input.costMultiple != null && input.costMultiple >= 3) {
    const tradeValueText = input.metrics.tradingValue != null ? ` · 거래대금 ${Math.round(input.metrics.tradingValue).toLocaleString("en-US")}` : "";
    return opinion(
      agentId,
      "SUPPORT",
      0.55 + Math.min(0.3, (input.costMultiple - 3) * 0.05),
      `목표폭 ${round(input.targetPct, 2)}% ≥ 왕복비용×3(${round(input.minTargetPct, 2)}%, ${input.costBps}bp)${tradeValueText}`
    );
  }
  return opinion(
    agentId,
    "OPPOSE",
    0.8,
    `목표폭 ${round(input.targetPct, 2)}%가 왕복비용×3(${round(input.minTargetPct, 2)}%, ${input.costBps}bp)에 못 미칩니다.`
  );
}
function findEvidence(input, matchers) {
  return input.evidence.filter((item) => {
    const key = `${item.key ?? ""} ${item.label ?? ""}`.toLowerCase();
    return matchers.some((matcher) => key.includes(matcher));
  });
}
var CRITICAL_KEYWORDS = ["상장폐지", "거래정지", "유상증자", "전환사채", "희석", "감사의견", "계속기업", "횡령", "배임", "delist", "halt", "manipulation"];
var DISCLOSURE_RISK = ["유상증자", "전환사채", "cb", "bw", "희석", "감사의견", "계속기업", "거래정지", "상장폐지", "소송", "횡령", "배임"];
function fundingPct(input) {
  const rows = findEvidence(input, ["funding-open-interest"]);
  for (const row of rows) {
    for (const reason of row.reasons ?? []) {
      const match = String(reason).match(/펀딩비\s*(-?\d+(?:\.\d+)?)\s*%/u);
      if (match) {
        const value = Number(match[1]);
        if (Number.isFinite(value)) return value;
      }
    }
  }
  return null;
}
function evaluateAgentCommittee(input) {
  const signedHtf = input.direction === "SHORT" ? -input.htfScore : input.direction === "LONG" ? input.htfScore : 0;
  const opinions = [];
  if (input.direction === "NEUTRAL") {
    opinions.push(opinion("market", "NEUTRAL", 0.3, "방향 신호가 없습니다."));
  } else if (input.htfUsed.length < 2 || !Number.isFinite(input.htfScore)) {
    opinions.push(opinion("market", "NEUTRAL", 0.2, "상위 시간봉 근거가 2개 미만이라 거시 정렬을 판정하지 않습니다."));
  } else if (signedHtf >= 0.25) {
    opinions.push(opinion(
      "market",
      "SUPPORT",
      0.5 + Math.min(0.4, signedHtf * 0.4),
      `상위 ${input.htfUsed.join("·")} 정렬 통과(방향 기준 ${signedHtf >= 0 ? "+" : ""}${round(signedHtf, 2)}).`
    ));
  } else if (signedHtf <= -0.25) {
    opinions.push(opinion(
      "market",
      "OPPOSE",
      0.5 + Math.min(0.4, Math.abs(signedHtf) * 0.4),
      `상위 ${input.htfUsed.join("·")} 추세가 진입 방향과 역행합니다(${round(signedHtf, 2)}).`
    ));
  } else {
    opinions.push(opinion("market", "NEUTRAL", 0.4, `상위 시간봉 추세 혼조(${round(signedHtf, 2)}).`));
  }
  opinions.push(laneDesk("kr", "KR", input));
  opinions.push(laneDesk("us", "US", input));
  opinions.push(laneDesk("spot", "SPOT", input));
  const futuresDesk = laneDesk("futures", "FUTURES", input);
  if (futuresDesk.stance === "SUPPORT" && input.metrics.atrPct != null && input.metrics.atrPct > 5) {
    opinions.push(opinion(
      "futures",
      "OPPOSE",
      0.6,
      `선물 레버리지 구간에서 ATR ${round(input.metrics.atrPct, 2)}%는 변동성 과다입니다.`
    ));
  } else {
    opinions.push(futuresDesk);
  }
  const quant = input.quantScore;
  if (quant) {
    const avg = (quant.technical + quant.trend + quant.momentum) / 3;
    if (quant.trend >= 50 || quant.technical >= 60 && quant.momentum >= 50) {
      opinions.push(opinion(
        "chart",
        "SUPPORT",
        0.5 + Math.min(0.35, avg / 200),
        `Quant 추세 ${round(quant.trend, 0)} · 기술 ${round(quant.technical, 0)} · 모멘텀 ${round(quant.momentum, 0)}.`
      ));
    } else if (quant.trend < 25 && quant.technical < 45) {
      opinions.push(opinion(
        "chart",
        "OPPOSE",
        0.7,
        `Quant 추세 ${round(quant.trend, 0)} · 기술 ${round(quant.technical, 0)}로 차트 근거가 약합니다.`
      ));
    } else {
      opinions.push(opinion(
        "chart",
        "NEUTRAL",
        0.45,
        `Quant 지표 혼조(추세 ${round(quant.trend, 0)} · 기술 ${round(quant.technical, 0)} · 모멘텀 ${round(quant.momentum, 0)}).`
      ));
    }
  } else {
    opinions.push(opinion("chart", "NEUTRAL", 0.25, "차트 Quant 점수가 없어 판단을 보류합니다."));
  }
  const newsRows = findEvidence(input, ["news", "뉴스"]);
  if (!newsRows.length) {
    opinions.push(opinion("news", "NEUTRAL", 0.15, "뉴스 근거가 수집되지 않아 판단하지 않습니다."));
  } else {
    const matchedNews = newsRows.filter((row) => row.status === "matched");
    const riskNews = newsRows.filter((row) => row.status === "not_matched");
    if (riskNews.length && !matchedNews.length) {
      opinions.push(opinion("news", "OPPOSE", 0.6, `뉴스 주의 신호: ${String(riskNews[0].reasons?.[0] ?? riskNews[0].key).slice(0, 80)}`));
    } else if (matchedNews.length) {
      opinions.push(opinion("news", "SUPPORT", 0.55, `뉴스 근거 확인: ${String(matchedNews[0].reasons?.[0] ?? matchedNews[0].key).slice(0, 80)}`));
    } else {
      opinions.push(opinion("news", "NEUTRAL", 0.35, "뉴스 근거 상태를 판정하지 못했습니다."));
    }
  }
  const disclosureRows = findEvidence(input, ["disclos", "공시", "dart", "filing", "sec-"]);
  if (!disclosureRows.length) {
    opinions.push(opinion("disclosure", "NEUTRAL", 0.15, "공시 근거가 수집되지 않아 판단하지 않습니다."));
  } else {
    const texts = disclosureRows.flatMap((row) => [String(row.key ?? ""), ...(row.reasons ?? []).map(String)]).join(" ").toLowerCase();
    const risky = DISCLOSURE_RISK.find((keyword) => texts.includes(keyword));
    if (risky) {
      opinions.push(opinion("disclosure", "OPPOSE", 0.85, `공시 위험 키워드 감지(${risky}).`));
    } else if (disclosureRows.some((row) => row.status === "matched")) {
      opinions.push(opinion("disclosure", "SUPPORT", 0.55, `공시 근거 확인: ${String(disclosureRows[0].reasons?.[0] ?? disclosureRows[0].label ?? "공시").slice(0, 80)}`));
    } else {
      opinions.push(opinion("disclosure", "NEUTRAL", 0.35, "공시 근거 상태를 판정하지 못했습니다."));
    }
  }
  const funding = fundingPct(input);
  const warningText = input.warnings.join(" ").toLowerCase();
  const critical = CRITICAL_KEYWORDS.find((keyword) => warningText.includes(keyword.toLowerCase()));
  if (critical) {
    opinions.push(opinion("event", "OPPOSE", 0.9, `긴급 이벤트 키워드 감지(${critical}).`));
  } else if (input.lane === "FUTURES" && funding != null && Math.abs(funding) >= 0.05) {
    opinions.push(opinion("event", "OPPOSE", 0.7, `펀딩비 ${funding}% 극단 구간 — 추격 진입 위험.`));
  } else if (input.pass) {
    opinions.push(opinion("event", "SUPPORT", 0.5, "긴급 이벤트·펀딩 극단 신호가 없습니다."));
  } else {
    opinions.push(opinion("event", "NEUTRAL", 0.35, "긴급 이벤트 신호는 없습니다(규칙 미통과 사유는 다른 위원 소관)."));
  }
  if (input.mlFilterActive && input.mlProbability != null) {
    const pct = Math.round(input.mlProbability * 100);
    if (input.mlProbability >= 0.55) {
      opinions.push(opinion(
        "ml",
        "SUPPORT",
        0.5 + Math.min(0.4, (input.mlProbability - 0.55) * 1.5),
        `게이트 통과 학습 필터 확률 ${pct}% (기준 55%).`
      ));
    } else {
      opinions.push(opinion(
        "ml",
        "OPPOSE",
        0.55 + Math.min(0.35, (0.55 - input.mlProbability) * 1.2),
        `게이트 통과 학습 필터 확률 ${pct}% < 기준 55%.`
      ));
    }
  } else {
    const backtest = input.backtestStatus && input.backtestStatus !== "missing" ? ` · 백테스트 상태 ${input.backtestStatus}` : "";
    opinions.push(opinion("ml", "NEUTRAL", 0.2, `활성 학습 필터가 없습니다(표본 축적 중)${backtest}.`));
  }
  if (!input.pass) {
    opinions.push(opinion(
      "strategy",
      "OPPOSE",
      0.85,
      `규칙 필터 미통과: ${String(input.reasons[0] ?? "사유 미확인").slice(0, 90)}`
    ));
  } else if (input.qualityScore >= 60 && (input.score ?? 0) >= 55) {
    opinions.push(opinion(
      "strategy",
      "SUPPORT",
      0.55 + Math.min(0.3, (input.qualityScore - 60) / 100),
      `규칙 필터 통과(품질 ${input.qualityScore}, 신호점수 ${round(input.score ?? 0, 1)}).`
    ));
  } else {
    opinions.push(opinion("strategy", "NEUTRAL", 0.45, `규칙은 통과했지만 품질/점수가 중간(${input.qualityScore}).`));
  }
  if (input.dataState !== "complete") {
    opinions.push(opinion("risk", "OPPOSE", 0.9, `데이터 상태가 ${input.dataState}라 신규 진입 위험을 통제합니다.`, true));
  } else if (input.riskScore != null && input.riskScore >= 80) {
    opinions.push(opinion("risk", "OPPOSE", 0.95, `위험 점수 ${input.riskScore} ≥ 80.`, true));
  } else if (input.riskScore != null && input.riskScore >= 60) {
    opinions.push(opinion("risk", "OPPOSE", 0.75, `위험 점수 ${input.riskScore} ≥ 60.`));
  } else if (input.metrics.spreadPercent != null && input.metrics.spreadPercent > 0.4) {
    opinions.push(opinion("risk", "OPPOSE", 0.7, `스프레드 ${input.metrics.spreadPercent}% 과다.`));
  } else if (input.metrics.atrPct != null && input.metrics.atrPct > 6) {
    opinions.push(opinion("risk", "OPPOSE", 0.65, `ATR ${input.metrics.atrPct}% 변동성 과다.`));
  } else if (input.pass && (input.riskScore == null || input.riskScore <= 45) && (input.costMultiple ?? 0) >= 3) {
    opinions.push(opinion(
      "risk",
      "SUPPORT",
      0.7,
      `위험 점수 ${input.riskScore ?? "미확인"} · 비용 배수 ${input.costMultiple}배로 허용 범위입니다.`
    ));
  } else {
    opinions.push(opinion("risk", "NEUTRAL", 0.4, `위험 점수 ${input.riskScore ?? "미확인"} 중간 구간.`));
  }
  if (input.dataState !== "complete" || input.dataQualityState != null && input.dataQualityState !== "TRUSTED") {
    const detail = input.dataQualityIssues[0] ?? `상태 ${input.dataQualityState ?? "미확인"}/${input.dataState}`;
    opinions.push(opinion("quality", "OPPOSE", 0.95, `데이터 품질 신뢰 불가: ${String(detail).slice(0, 90)}`, true));
  } else if (input.dataQualityState == null) {
    opinions.push(opinion("quality", "NEUTRAL", 0.35, "데이터 품질 상태가 제공되지 않아 확인을 보류합니다."));
  } else if (input.dataQualityScore != null && input.dataQualityScore < 80) {
    opinions.push(opinion("quality", "OPPOSE", 0.7, `품질 점수 ${input.dataQualityScore} < 80.`));
  } else if (input.metrics.spreadPercent != null && input.metrics.spreadPercent > 0.5) {
    opinions.push(opinion("quality", "OPPOSE", 0.85, `스프레드 ${input.metrics.spreadPercent}% > 0.5%.`, true));
  } else {
    const spread = input.metrics.spreadPercent != null ? ` · 스프레드 ${input.metrics.spreadPercent}%` : "";
    opinions.push(opinion("quality", "SUPPORT", 0.65, `데이터 품질 ${input.dataQualityState}(${input.dataQualityScore ?? "—"})${spread}.`));
  }
  const adjustments = /* @__PURE__ */ new Map();
  const rebuttals = [];
  const byStrength = (list) => list.slice().sort((a, b) => b.weight * b.confidence - a.weight * a.confidence);
  const supporters = byStrength(opinions.filter((item) => item.stance === "SUPPORT"));
  const opposers = byStrength(opinions.filter((item) => item.stance === "OPPOSE"));
  const supportRebuttal = (from, to) => {
    if (to.agentId === "strategy" && input.pass) {
      return { accepted: true, text: "규칙 필터를 통과했는데 미통과로 본 것은 모순입니다." };
    }
    if (to.agentId === "risk" && !to.hardVeto && (input.riskScore ?? 99) < 50 && (input.costMultiple ?? 0) >= 3) {
      return { accepted: true, text: `위험 점수 ${input.riskScore} · 비용 배수 ${input.costMultiple}배로 위험 반대 논거가 약합니다.` };
    }
    if (to.agentId === "chart" && signedHtf >= 0.5 && (input.quantScore?.technical ?? 0) >= 40) {
      return { accepted: true, text: `상위 추세 정렬(${round(signedHtf, 2)})과 기술 점수가 단기 혼조를 상쇄합니다.` };
    }
    if (to.agentId === "event" && !to.hardVeto && input.pass) {
      return { accepted: true, text: "긴급 이벤트 키워드 없이 규칙을 통과했습니다." };
    }
    if (to.hardVeto) return { accepted: false, text: "하드 게이트(품질·데이터·위험) 반대는 반박 대상이 아닙니다." };
    if (to.agentId === "market" && signedHtf <= -0.25) {
      return { accepted: false, text: "상위 시간봉 역행은 단기 근거로 뒤집을 수 없습니다." };
    }
    if (to.agentId === "ml" && input.mlFilterActive) {
      return { accepted: false, text: "게이트를 통과한 학습 필터 판단은 검증 없이 뒤집지 않습니다." };
    }
    return { accepted: false, text: "반박을 뒷받침하는 정량 근거가 부족합니다." };
  };
  const opposeRebuttal = (from, to) => {
    if (from.hardVeto) return { accepted: true, text: `하드 게이트(${from.claim})가 우선합니다.` };
    if (from.agentId === "market" && signedHtf <= -0.5) {
      return { accepted: true, text: `상위 추세 역행(${round(signedHtf, 2)})이 우선합니다.` };
    }
    if (from.agentId === "ml" && input.mlFilterActive && (input.mlProbability ?? 1) < 0.45) {
      return { accepted: true, text: `학습 필터 확률 ${Math.round((input.mlProbability ?? 0) * 100)}%가 낮습니다.` };
    }
    if (from.agentId === "strategy" && !input.pass) {
      return { accepted: true, text: "규칙·비용 필터 미통과는 위원회가 뒤집을 수 없습니다." };
    }
    if (from.agentId === "risk" && ((input.riskScore ?? 0) >= 60 || (input.metrics.spreadPercent ?? 0) > 0.4)) {
      return { accepted: true, text: "위험·스프레드 수치가 반대 의견을 뒷받침합니다." };
    }
    if (from.agentId === "event" && critical) {
      return { accepted: true, text: `긴급 이벤트 키워드(${critical})가 확인됩니다.` };
    }
    return { accepted: false, text: "반박을 뒷받침하는 정량 근거가 부족합니다." };
  };
  for (const supporter of supporters.slice(0, 2)) {
    for (const opposer of opposers.slice(0, 2)) {
      const verdict = supportRebuttal(supporter, opposer);
      rebuttals.push({
        from: supporter.agentId,
        fromName: supporter.name,
        to: opposer.agentId,
        toName: opposer.name,
        accepted: verdict.accepted,
        text: `${verdict.accepted ? "수용" : "기각"} — ${verdict.text}`
      });
      if (verdict.accepted) adjustments.set(opposer.agentId, (adjustments.get(opposer.agentId) ?? 0) - 0.2);
    }
  }
  for (const opposer of opposers.slice(0, 2)) {
    for (const supporter of supporters.slice(0, 2)) {
      const verdict = opposeRebuttal(opposer, supporter);
      rebuttals.push({
        from: opposer.agentId,
        fromName: opposer.name,
        to: supporter.agentId,
        toName: supporter.name,
        accepted: verdict.accepted,
        text: `${verdict.accepted ? "수용" : "기각"} — ${verdict.text}`
      });
      if (verdict.accepted) adjustments.set(supporter.agentId, (adjustments.get(supporter.agentId) ?? 0) - 0.2);
    }
  }
  if (supporters.length && opposers.length && rebuttals.length === 0) {
    rebuttals.push({
      from: supporters[0].agentId,
      fromName: supporters[0].name,
      to: opposers[0].agentId,
      toName: opposers[0].name,
      accepted: false,
      text: "기각 — 정량 반박 근거 없음."
    });
  }
  const adjusted = opinions.map((item) => {
    const delta = adjustments.get(item.agentId) ?? 0;
    if (!delta) return item;
    return { ...item, confidence: clamp2(item.confidence + delta) };
  });
  let support = 0;
  let oppose = 0;
  let neutral = 0;
  let supportWeight = 0;
  let opposeWeight = 0;
  const hardVetoReasons = [];
  for (const item of adjusted) {
    if (item.stance === "SUPPORT") {
      support += 1;
      supportWeight += item.weight * item.confidence;
    } else if (item.stance === "OPPOSE") {
      oppose += 1;
      opposeWeight += item.weight * item.confidence;
      if (item.hardVeto && item.confidence >= 0.5) hardVetoReasons.push(item.claim);
    } else {
      neutral += 1;
    }
  }
  const active = supportWeight + opposeWeight;
  const consensusScore = active > 0 ? round((supportWeight - opposeWeight) / active, 3) : 0;
  let decision2;
  let chairNote;
  if (input.direction === "NEUTRAL") {
    decision2 = "BLOCK";
    chairNote = "방향 신호가 없어 신규 진입 판단을 보류합니다.";
  } else if (!input.pass) {
    decision2 = "BLOCK";
    chairNote = `규칙·비용 필터 미통과: ${String(input.reasons[0] ?? "사유 미확인").slice(0, 90)}. 위원회는 이 게이트를 뒤집지 않습니다.`;
  } else if (hardVetoReasons.length) {
    decision2 = "BLOCK";
    chairNote = `하드 게이트 반대: ${hardVetoReasons[0]}`;
  } else if (consensusScore >= 0.25 && support >= 3) {
    decision2 = "CONSENSUS_SUPPORT";
    chairNote = `찬성 ${support} · 반대 ${oppose} · 중립 ${neutral}, 합의 ${(consensusScore * 100).toFixed(0)}% — 규칙·비용·상위추세·위험 모두 통과.`;
  } else if (consensusScore <= -0.25) {
    decision2 = "DISSENT";
    chairNote = `반대 우세(${support} 대 ${oppose}), 합의 ${(consensusScore * 100).toFixed(0)}%. 신규 진입을 보류합니다.`;
  } else {
    decision2 = "CONTESTED";
    chairNote = `의견이 갈립니다(찬성 ${support} · 반대 ${oppose} · 중립 ${neutral}, 합의 ${(consensusScore * 100).toFixed(0)}%). 합의 기준(25%) 미달로 보류합니다.`;
  }
  return {
    version: COMMITTEE_VERSION,
    evaluatedAt: new Date(input.nowMs).toISOString(),
    direction: input.direction,
    agentsTotal: opinions.length,
    support,
    oppose,
    neutral,
    consensusScore,
    decision: decision2,
    chairNote,
    hardVetoReasons,
    opinions: adjusted,
    rebuttals,
    note: "13인 규칙 기반 연구위원회 의견입니다. 주문 지시·수익 보장 아님."
  };
}

// src/research/crypto-social-features.ts
function normalizeSocialSymbol(raw) {
  const upper = String(raw ?? "").trim().toUpperCase();
  const stripped = upper.replace(/^(KRW-|USD-|USDT-)/, "");
  const withoutQuote = stripped.replace(/(USDT|USDC|BUSD|KRW|USD)$/, "");
  return withoutQuote || stripped || upper;
}

// src/research/ml-model.ts
var sigmoid = (z) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
function predictProbability(model, x) {
  if (x.length !== model.weights.length) throw new Error("ML_PREDICT_DIM_MISMATCH");
  let z = model.bias;
  for (let j = 0; j < x.length; j += 1) {
    z += model.weights[j] * ((x[j] - model.mean[j]) / model.std[j]);
  }
  return sigmoid(z);
}

// src/research/signal-edge-policy.ts
function computeEdgeIndicators(closed) {
  if (!Array.isArray(closed) || closed.length < 60) return null;
  const closes = closed.map((c) => Number(c.close));
  if (closes.some((v) => !Number.isFinite(v) || v <= 0)) return null;
  const ema = (n) => {
    const a = 2 / (n + 1);
    let seed = 0;
    for (let i = 0; i < n; i += 1) seed += closes[i];
    let value = seed / n;
    for (let i = n; i < closes.length; i += 1) value = closes[i] * a + value * (1 - a);
    return value;
  };
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= 14; i += 1) {
    const ch = closes[i] - closes[i - 1];
    gain += Math.max(ch, 0);
    loss += Math.max(-ch, 0);
  }
  let avgGain = gain / 14;
  let avgLoss = loss / 14;
  for (let i = 15; i < closes.length; i += 1) {
    const ch = closes[i] - closes[i - 1];
    avgGain = (avgGain * 13 + Math.max(ch, 0)) / 14;
    avgLoss = (avgLoss * 13 + Math.max(-ch, 0)) / 14;
  }
  const rsi14 = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  const ema120 = closes.length >= 120 ? ema(120) : Number.NaN;
  const last = closed[closed.length - 1];
  const lastClose = closes[closes.length - 1];
  const hi = Number(last.high);
  const lo = Number(last.low);
  const closePos = Number.isFinite(hi) && Number.isFinite(lo) && hi > lo ? Math.max(0, Math.min(1, (lastClose - lo) / (hi - lo))) : Number.NaN;
  const prevClose = closes.length >= 2 ? closes[closes.length - 2] : Number.NaN;
  return { close: lastClose, prevClose, ema20: ema(20), ema60: ema(60), ema120, rsi14, closePos };
}
var EMPIRICAL_EDGE_POLICY = Object.freeze({
  provenance: "signal-shadow candidates×labels join 7,430 (2026-12-15..2026-12-22), chronological H1/H2 split",
  us: Object.freeze({
    timeframes: Object.freeze(["4H"]),
    directions: Object.freeze(["LONG"]),
    minHtfScore: 0.8,
    maxAtrPct: null,
    observed: Object.freeze({ n: 33, winRate: 0.879, netPctAll: 1.134, netPctH1: 1.637, netPctH2: 0.847, symbols: 5 })
  }),
  // US 1D 보조지표 연구(2026-12-23, Yahoo 공개 1D 5년 × 58종목, 비용 7bp, 5봉=5거래일 보유):
  // ① 과매도 반등: RSI14<30은 전 표본 n=2,351, 승률 59.0%, +1.171%(t=9.40)이지만 게이트 표본(n=1,857)은
  //    승률 57.5%, +0.857%, t=7.02, 양수일 54%, LODO +0.677 에 그쳤다. 깊은 과매도(RSI<25)만으로 좁히면
  //    n=478(54종목·245일), 승률 66.5%, +1.619%, H1 +0.872/H2 +2.366, t=7.10, 양수일 67%, LODO +1.434 로
  //    전 지표가 개선됐다(진입 타이밍 개선 연구 2026-12-23). 과매도 종목은 HTF 롱 정렬이 원천적으로
  //    안 되므로(정렬 표본 3건) 이 규칙은 HTF 정렬을 요구하지 않는다.
  // ② 완전 상승 배열 + 거래량 1.5배(US_1D_BULL_VOLUME): 게이트 표본 n=2,765, 승률 53.5%, +0.553%, t=5.66.
  //    단 EMA20 대비 4 ATR 이상 과열 추격(고점 매수) 표본 n=58은 -0.443%(t=-0.54)로 손실이었다 →
  //    이격 <4 ATR 가드로 제외(n=2,707, 승률 53.7%, +0.574%, t=5.85). 같은 기간 US 1D 기준선 +0.226%.
  us1d: Object.freeze({
    oversold: Object.freeze({
      timeframes: Object.freeze(["1D"]),
      directions: Object.freeze(["LONG"]),
      maxRsi: 25,
      horizonHours: 120,
      observed: Object.freeze({ n: 478, symbols: 54, days: 245, winRate: 0.665, netPctAll: 1.619, netPctH1: 0.872, netPctH2: 2.366, tstat: 7.1, positiveDayShare: 0.67, lodoMin: 1.434 }),
      rsiUnder30: Object.freeze({ n: 1857, symbols: 58, days: 610, winRate: 0.575, netPctAll: 0.857, netPctH1: 0.736, netPctH2: 0.978, tstat: 7.02, positiveDayShare: 0.54, lodoMin: 0.677 })
    }),
    bullVolume: Object.freeze({
      timeframes: Object.freeze(["1D"]),
      directions: Object.freeze(["LONG"]),
      minVolumeRatio: 1.5,
      maxExtAboveAtr: 4,
      horizonHours: 120,
      observed: Object.freeze({ n: 2707, symbols: 58, days: 768, winRate: 0.537, netPctAll: 0.574, netPctH1: 0.507, netPctH2: 0.641, tstat: 5.85, positiveDayShare: 0.56, lodoMin: 0.54 }),
      overextendedTail: Object.freeze({ n: 58, symbols: 29, netPctAll: -0.443, tstat: -0.54 }),
      ungated: Object.freeze({ n: 2895, symbols: 58, netPctAll: 0.616, netPctH1: 0.505, netPctH2: 0.727, tstat: 6.08 }),
      baseline: Object.freeze({ n: 72326, netPctAll: 0.226 })
    })
  }),
  futures: Object.freeze({
    timeframes: Object.freeze(["5m", "60m", "4H"]),
    directions: Object.freeze(["LONG"]),
    minHtfScore: 0.8,
    maxAtrPct: 3,
    minVolumeRatio: 1.2,
    observed: Object.freeze({ n: 81, winRate: 0.42, netPctAll: 0.707, netPctH1: 1.072, netPctH2: 0.228, symbols: 21 })
  }),
  // 보조지표 조합 연구(2026-12-23): Bitget 공개 4H 캔들 40종목×1500봉, 229조건×4레인-시간봉=870회 시도 중
  // 모든 관문(H1/H2 양수·t≥2·양수일≥55%·LODO>0·종목≥8)을 통과한 유일한 조합.
  // EMA20>EMA60(상승추세) + 종가가 EMA20 아래로 되돌림 + RSI14 40~55, 24시간(6봉) 보유 기준.
  // 8시간(2봉) 보유 기준으로는 +0.29%(H2 -0.005%)로 우위가 사라지므로 이 조건은 24시간 스윙 지평 전용이다.
  futuresSwingPullback: Object.freeze({
    timeframes: Object.freeze(["4H"]),
    directions: Object.freeze(["LONG"]),
    rsiMin: 40,
    rsiMax: 55,
    minAtrPct: 4,
    minVolumeRatio: 0.5,
    minClosePos: 0.3,
    horizonHours: 24,
    // 진입 타이밍 가드(2026-12-23): 되돌림봉이 봉 하단 30%에서 마감하면(closePos<0.3, 아직 낙폭 지속)
    // 표본 n=420 순손익 +2.157%·H1 -0.496%로 반쪽이 음수였다 → 종가 위치 >=0.3(하단에서 반등 마감)만 채택.
    observed: Object.freeze({ n: 487, symbols: 26, days: 156, winRate: 0.54, netPctAll: 6.151, netPctH1: 8.545, netPctH2: 3.766, tstat: 1.96, positiveDayShare: 0.54, lodoMin: 2.1 }),
    lowCloseTail: Object.freeze({ n: 420, netPctAll: 2.157, netPctH1: -0.496, netPctH2: 4.81, tstat: 1.39 }),
    // 가드 이전(검증 게이트만): ATR>4%·거래량≥0.5배·유동성≥10만, 14bp 비용, 24h 보유
    preGuard: Object.freeze({ n: 907, symbols: 27, days: 182, winRate: 0.531, netPctAll: 4.302, netPctH1: 4.343, netPctH2: 4.261, tstat: 2.34, positiveDayShare: 0.59, lodoMin: 2.128 }),
    // 참고: 게이트 없이 조건만(ATR 무관) n=6056 +1.48%. 단 ATR<=4% 부분집합은 -0.13%,
    // HTF 정렬을 요구하면 65건만 남고 H1 -2.76% → 고변동 스윙에서는 HTF 정렬·ATR 상한을 적용하지 않는다.
    ungated: Object.freeze({ n: 6056, symbols: 40, netPctAll: 1.482, netPctH1: 1.989, netPctH2: 0.974, tstat: 3.32 }),
    recent200Bars: Object.freeze({ n: 680, netPctAll: 3.417, netPctH1: 3.613, netPctH2: 3.221, tstat: 2.22 })
  }),
  // 보조지표 SHORT 연구(2026-12-23, 동일 Bitget 4H 40종목×1500봉):
  // EMA20<EMA60<EMA120(완전 하락 배열) + 거래량 1.2배 이상. 노이즈 필터의 기존 게이트
  // (HTF 숏 정렬·ATR<=4%·유동성·스프레드·비용 하한)를 모두 통과한 표본이 기준이다.
  // 같은 기간 숏 전체 기준선은 +0.646%(하락장) → 조건 초과분 +3.25%p.
  // 진입 타이밍 가드(2026-12-23): RSI<40·EMA20 아래 1.5 ATR 초과(이미 급락한 저점 추격) 표본은
  // 물림 위험이 컸다(RSI<30 n=335 승률 44.5%·양수일 36%·H1 +0.078%). 추세 지속 구간(RSI>=40)과
  // 이격<1.5 ATR만 채택하면 승률 56.3%, H1 +0.207/H2 +1.311, t=3.21, LODO +0.464로 안정성↑
  // (대가: 급락 지속 꼬리 제외로 평균 순손익 2.95%→0.76%).
  futuresBearTrendShort: Object.freeze({
    timeframes: Object.freeze(["4H"]),
    directions: Object.freeze(["SHORT"]),
    minVolumeRatio: 1.2,
    minRsi14: 40,
    maxExtBelowAtr: 1.5,
    maxSignalBarReturnPct: 2,
    horizonHours: 24,
    // 신호봉 +2% 초과 강반등봉(저점 반등 직후 숏 추격) 제외: 그 꼬리 n=40 승률 42.5%·-0.586%(t=-0.88).
    observed: Object.freeze({ n: 421, symbols: 35, days: 51, winRate: 0.577, netPctAll: 0.903, netPctH1: 0.358, netPctH2: 1.445, tstat: 3.7, positiveDayShare: 0.57, lodoMin: 0.6 }),
    reboundBarTail: Object.freeze({ n: 40, symbols: 21, winRate: 0.425, netPctAll: -0.586, netPctH1: -0.234, netPctH2: -0.938, tstat: -0.88, positiveDayShare: 0.47 }),
    preGuard: Object.freeze({ n: 1383, symbols: 37, days: 57, winRate: 0.49, netPctAll: 2.949, netPctH1: 1.949, netPctH2: 3.948, tstat: 1.91, positiveDayShare: 0.46, lodoMin: 0.244 }),
    lowRsiTail: Object.freeze({ n: 335, symbols: 34, days: 39, winRate: 0.445, netPctAll: 7.09, netPctH1: 0.078, netPctH2: 14.06, tstat: 1.38, positiveDayShare: 0.36 }),
    ungated: Object.freeze({ n: 7563, symbols: 40, days: 227, netPctAll: 1.668, netPctH1: 1.247, netPctH2: 2.09, tstat: 3.35 }),
    baseline: Object.freeze({ n: 56520, netPctAll: 0.646 })
  }),
  observed: Object.freeze({
    KR: Object.freeze({ n: 938, netPctAll: -0.347 }),
    SPOT: Object.freeze({ n: 1304, netPctAll: -0.407 })
  })
});
function fmt(value, digits = 2) {
  if (value == null || !Number.isFinite(value)) return "미확인";
  return value.toFixed(digits);
}
function evaluateSignalEdge(input) {
  const { lane, timeframe, direction, htfScore, atrPct, volumeRatio } = input;
  if (direction === "NEUTRAL") {
    return { confirmed: false, code: "EDGE_UNCONFIRMED", note: "EDGE_UNCONFIRMED: 방향 신호가 없어 검증된 우위를 확인할 수 없습니다.", rule: null };
  }
  if (lane === "KR") {
    return {
      confirmed: false,
      code: "EDGE_UNCONFIRMED",
      rule: null,
      note: "EDGE_UNCONFIRMED: 국내주식은 결산 표본(938건) 평균 순손익 -0.35%로 비용 후 우위가 확인되지 않았습니다 — 관찰 전용."
    };
  }
  if (lane === "SPOT") {
    return {
      confirmed: false,
      code: "EDGE_UNCONFIRMED",
      rule: null,
      note: "EDGE_UNCONFIRMED: 코인 현물은 결산 표본(1,304건) 평균 순손익 -0.41%로 비용 후 우위가 확인되지 않았습니다 — 관찰 전용."
    };
  }
  if (lane === "US") {
    const ind2 = input.indicators ?? null;
    const us1d = EMPIRICAL_EDGE_POLICY.us1d;
    if (timeframe === "1D" && direction === "LONG" && ind2 != null && Number.isFinite(ind2.rsi14)) {
      const atrValue2 = atrPct != null && Number.isFinite(atrPct) && atrPct > 0 && ind2.close > 0 ? atrPct / 100 * ind2.close : Number.NaN;
      const extAboveAtr = atrValue2 > 0 ? (ind2.close - ind2.ema20) / atrValue2 : Number.NaN;
      if (ind2.rsi14 < us1d.oversold.maxRsi) {
        return {
          confirmed: true,
          code: "EDGE_CONFIRMED",
          rule: "US_1D_OVERSOLD_BOUNCE",
          note: `EDGE_CONFIRMED: 미국주식 1D 롱 깊은 과매도 반등 · RSI ${fmt(ind2.rsi14, 1)}(<25) — 5거래일 보유 검증(n=478, 승률 66.5%, 순손익 +1.62%, H1 +0.87/H2 +2.37, t=7.10, 양수일 67%, LODO +1.43; RSI<30 확대 표본 n=1,857 승률 57.5% +0.86%).`
        };
      }
      const notOverextended = !Number.isFinite(extAboveAtr) || extAboveAtr < us1d.bullVolume.maxExtAboveAtr;
      const bullVolOk = Number.isFinite(ind2.ema20) && Number.isFinite(ind2.ema60) && Number.isFinite(ind2.ema120) && ind2.ema20 > ind2.ema60 && ind2.ema60 > ind2.ema120 && volumeRatio != null && Number.isFinite(volumeRatio) && volumeRatio >= us1d.bullVolume.minVolumeRatio && notOverextended;
      if (bullVolOk) {
        return {
          confirmed: true,
          code: "EDGE_CONFIRMED",
          rule: "US_1D_BULL_VOLUME",
          note: `EDGE_CONFIRMED: 미국주식 1D 롱 상승 배열(EMA 20>60>120) + 거래량 ${fmt(volumeRatio)}배(≥1.5) · EMA20 이격 ${fmt(extAboveAtr)} ATR(<4) — 5거래일 보유 검증(n=2,707, 승률 53.7%, 순손익 +0.57%, H1 +0.51/H2 +0.64, t=5.85; 과열 >4ATR 꼬리 -0.44% 제외).`
        };
      }
    }
    const rule2 = EMPIRICAL_EDGE_POLICY.us;
    const ok2 = rule2.timeframes.includes(timeframe) && rule2.directions.includes(direction) && htfScore != null && Number.isFinite(htfScore) && htfScore >= rule2.minHtfScore;
    if (ok2) {
      return { confirmed: true, code: "EDGE_CONFIRMED", rule: "US_4H_HTF", note: `EDGE_CONFIRMED: 미국주식 ${timeframe} ${direction} · 상위추세 ${fmt(htfScore)} (표본 우위 조건 충족).` };
    }
    return {
      confirmed: false,
      code: "EDGE_UNCONFIRMED",
      rule: null,
      note: `EDGE_UNCONFIRMED: 미국주식은 4H·롱·상위추세 정렬(htf≥0.80) 또는 1D 롱(RSI<25 깊은 과매도 / EMA 20>60>120 상승 배열·거래량≥1.5배·EMA20 이격<4 ATR, 5거래일 보유) 조합만 표본에서 비용 후 우위가 확인됐습니다(현재 ${timeframe} ${direction} · htf ${fmt(htfScore)}${ind2 ? ` · EMA20 ${fmt(ind2.ema20, 2)}/EMA60 ${fmt(ind2.ema60, 2)}/EMA120 ${fmt(ind2.ema120, 2)} · RSI ${fmt(ind2.rsi14, 1)}` : ""}).`
    };
  }
  const swing = EMPIRICAL_EDGE_POLICY.futuresSwingPullback;
  const ind = input.indicators ?? null;
  const atrValue = ind != null && atrPct != null && Number.isFinite(atrPct) && atrPct > 0 && ind.close > 0 ? atrPct / 100 * ind.close : Number.NaN;
  const extBelowAtr = ind != null && atrValue > 0 ? (ind.ema20 - ind.close) / atrValue : Number.NaN;
  const closedOffLow = ind != null && typeof ind.closePos === "number" && Number.isFinite(ind.closePos) && ind.closePos >= swing.minClosePos;
  const swingOk = swing.timeframes.includes(timeframe) && swing.directions.includes(direction) && ind != null && Number.isFinite(ind.ema20) && Number.isFinite(ind.ema60) && Number.isFinite(ind.rsi14) && ind.ema20 > ind.ema60 && ind.close <= ind.ema20 && ind.rsi14 >= swing.rsiMin && ind.rsi14 <= swing.rsiMax && atrPct != null && Number.isFinite(atrPct) && atrPct > swing.minAtrPct && volumeRatio != null && Number.isFinite(volumeRatio) && volumeRatio >= swing.minVolumeRatio && closedOffLow;
  if (swingOk && ind != null) {
    return {
      confirmed: true,
      code: "EDGE_CONFIRMED",
      rule: "FUTURES_4H_PULLBACK",
      note: `EDGE_CONFIRMED: 선물 4H 롱 고변동 되돌림 · EMA20>EMA60(상승추세) · 종가 EMA20 아래 · RSI ${fmt(ind.rsi14, 1)} (40~55) · ATR ${fmt(atrPct)}%(>4) · 거래량 ${fmt(volumeRatio)}배(≥0.5) · 종가위치 ${fmt(ind.closePos, 2)}(≥0.3) — 24시간 보유 검증(n=487, 승률 54.0%, 순손익 +6.15%, H1 +8.55/H2 +3.77, t=1.96).`
    };
  }
  const bear = EMPIRICAL_EDGE_POLICY.futuresBearTrendShort;
  const prevCloseValue = ind != null && typeof ind.prevClose === "number" ? ind.prevClose : Number.NaN;
  const signalBarReturnPct = Number.isFinite(prevCloseValue) && prevCloseValue > 0 ? (ind.close / prevCloseValue - 1) * 100 : Number.NaN;
  const bearTimingOk = ind != null && Number.isFinite(ind.rsi14) && ind.rsi14 >= bear.minRsi14 && Number.isFinite(extBelowAtr) && extBelowAtr < bear.maxExtBelowAtr && Number.isFinite(signalBarReturnPct) && signalBarReturnPct <= bear.maxSignalBarReturnPct;
  const bearOk = bear.timeframes.includes(timeframe) && bear.directions.includes(direction) && ind != null && Number.isFinite(ind.ema20) && Number.isFinite(ind.ema60) && Number.isFinite(ind.ema120) && ind.ema20 < ind.ema60 && ind.ema60 < ind.ema120 && volumeRatio != null && Number.isFinite(volumeRatio) && volumeRatio >= bear.minVolumeRatio && bearTimingOk;
  if (bearOk) {
    return {
      confirmed: true,
      code: "EDGE_CONFIRMED",
      rule: "FUTURES_4H_BEAR_TREND_SHORT",
      note: `EDGE_CONFIRMED: 선물 4H 숏 하락 추세 지속 · EMA 20<60<120 완전 역배열 · 거래량 ${fmt(volumeRatio)}배(≥1.2) · RSI ${fmt(ind.rsi14, 1)}(≥40) · EMA20 이격 ${fmt(extBelowAtr)} ATR(<1.5) · 신호봉 수익률 ${fmt(signalBarReturnPct)}%(≤2) — 24시간 보유 검증(n=421, 승률 57.7%, 순손익 +0.90%, H1 +0.36/H2 +1.45, t=3.70; 반등봉 꼬리 n=40 -0.59% 제외, 가드 전 n=1,383 승률 49.0%).`
    };
  }
  const rule = EMPIRICAL_EDGE_POLICY.futures;
  const ok = rule.timeframes.includes(timeframe) && rule.directions.includes(direction) && htfScore != null && Number.isFinite(htfScore) && htfScore >= rule.minHtfScore && atrPct != null && Number.isFinite(atrPct) && atrPct < rule.maxAtrPct && volumeRatio != null && Number.isFinite(volumeRatio) && volumeRatio >= rule.minVolumeRatio;
  if (ok) {
    return { confirmed: true, code: "EDGE_CONFIRMED", rule: "FUTURES_HTF", note: `EDGE_CONFIRMED: 선물 ${timeframe} ${direction} · 상위추세 ${fmt(htfScore)} · ATR ${fmt(atrPct)}% · 거래량 ${fmt(volumeRatio)}배 (표본 우위 조건 충족).` };
  }
  return {
    confirmed: false,
    code: "EDGE_UNCONFIRMED",
    rule: null,
    note: `EDGE_UNCONFIRMED: 선물은 ① 롱·5m/60m/4H·상위추세 정렬(htf≥0.80)·ATR 3% 미만·거래량 1.2배 이상 또는 ② 4H 롱 고변동 되돌림(EMA20>EMA60·종가≤EMA20·RSI 40~55·ATR>4%·거래량≥0.5배·종가위치≥0.3, 24시간 보유) 또는 ③ 4H 숏 하락 추세(EMA 20<60<120·거래량≥1.2배·RSI≥40·EMA20 이격<1.5 ATR·신호봉 수익률≤+2%, 24시간 보유) 조합만 표본에서 비용 후 우위가 확인됐습니다(현재 ${timeframe} ${direction} · htf ${fmt(htfScore)} · ATR ${fmt(atrPct)}% · 거래량 ${fmt(volumeRatio)}배${ind ? ` · EMA20 ${fmt(ind.ema20, 4)}/EMA60 ${fmt(ind.ema60, 4)}/EMA120 ${fmt(ind.ema120, 4)} · RSI ${fmt(ind.rsi14, 1)} · 종가위치 ${fmt(ind.closePos, 2)}` : ""}).`
  };
}

// src/research/signal-quality.ts
function costBreakdownFor(market, hoursHeld = 0) {
  const hours = Number.isFinite(hoursHeld) && hoursHeld > 0 ? hoursHeld : 0;
  if (market === "KR") {
    return {
      market,
      tableBps: 33,
      feeBps: 3,
      taxBps: 20,
      spreadBps: 4,
      slippageBps: 6,
      fundingBps: 0,
      fxBps: 0,
      totalBps: 33,
      components: ["위탁수수료 3bp", "매도 거래세 20bp", "스프레드 4bp", "슬리피지 6bp"]
    };
  }
  if (market === "US") {
    return {
      market,
      tableBps: 6,
      feeBps: 0,
      taxBps: 0,
      spreadBps: 4,
      slippageBps: 2,
      fundingBps: 0,
      fxBps: 1,
      totalBps: 7,
      components: ["위탁수수료 0bp", "스프레드 4bp", "슬리피지 2bp", "FX 환전 1bp"]
    };
  }
  if (market === "SPOT") {
    return {
      market,
      tableBps: 20,
      feeBps: 10,
      taxBps: 0,
      spreadBps: 0,
      slippageBps: 10,
      fundingBps: 0,
      fxBps: 0,
      totalBps: 20,
      components: ["거래소 수수료 10bp", "슬리피지 10bp"]
    };
  }
  const extraFunding = hours > 8 ? Math.ceil((hours - 8) / 8) * 1 : 0;
  return {
    market,
    tableBps: 12,
    feeBps: 9,
    taxBps: 0,
    spreadBps: 0,
    slippageBps: 3,
    fundingBps: 1 + extraFunding,
    fxBps: 0,
    totalBps: 12 + extraFunding,
    components: [`거래소 수수료 9bp`, "슬리피지 3bp", `펀딩 ${1 + extraFunding}bp`]
  };
}
var BAR_MS = {
  "1m": 6e4,
  "3m": 18e4,
  "5m": 3e5,
  "15m": 9e5,
  "30m": 18e5,
  "60m": 36e5,
  "1H": 36e5,
  "4H": 144e5,
  "1D": 864e5,
  "1W": 6048e5,
  "1M": 2592e6
};
function timeframeMs(timeframe) {
  return BAR_MS[timeframe] ?? 864e5;
}
function shadowHorizonHours(timeframe) {
  if (timeframe === "1m") return 1;
  if (timeframe === "3m") return 2;
  if (timeframe === "5m") return 2;
  if (timeframe === "15m") return 4;
  if (timeframe === "30m") return 4;
  if (timeframe === "60m" || timeframe === "1H") return 6;
  if (timeframe === "4H") return 24;
  if (timeframe === "1D") return 120;
  if (timeframe === "1W") return 336;
  return 24;
}
function shadowHorizonBars(timeframe) {
  const hours = shadowHorizonHours(timeframe);
  const bars = Math.ceil(hours * 36e5 / timeframeMs(timeframe));
  return Math.max(1, Math.min(48, bars));
}
function candleTimestampMs(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < 1e12 ? value * 1e3 : value;
  }
  if (typeof value !== "string") return null;
  const text3 = value.trim();
  if (/^(?:\d{8}|\d{14})$/.test(text3)) {
    const hour = text3.length === 14 ? text3.slice(8, 10) : "00";
    const minute = text3.length === 14 ? text3.slice(10, 12) : "00";
    const second = text3.length === 14 ? text3.slice(12, 14) : "00";
    const ms2 = Date.parse(`${text3.slice(0, 4)}-${text3.slice(4, 6)}-${text3.slice(6, 8)}T${hour}:${minute}:${second}+09:00`);
    return Number.isFinite(ms2) ? ms2 : null;
  }
  const ms = Date.parse(text3);
  return Number.isFinite(ms) ? ms : null;
}
function candleTsMs(candle) {
  return candleTimestampMs(candle.ts ?? candle.time ?? null);
}
function closedQualityCandles(candles, timeframe, nowMs) {
  const ms = timeframeMs(timeframe);
  return candles.filter((candle) => {
    const ts = candleTsMs(candle);
    return ts != null && ts + ms <= nowMs;
  });
}
function sma(values, window) {
  if (values.length < window) return null;
  let sum = 0;
  for (let i = values.length - window; i < values.length; i += 1) sum += values[i];
  return sum / window;
}
function resampleHigherTimeframes(candles, nowMs, options = {}) {
  const withTs = candles.map((candle) => ({ candle, ms: candleTsMs(candle) })).filter((row) => row.ms != null && Number.isFinite(row.candle.close) && row.candle.close > 0).sort((a, b) => a.ms - b.ms);
  if (!withTs.length) return [];
  const lowerMs = withTs.length >= 2 ? Math.max(6e4, Math.min(...withTs.slice(1).map((row, i) => row.ms - withTs[i].ms).filter((v) => v > 0))) : 3e5;
  const targets = [
    { timeframe: "1H", bucketMs: 36e5 },
    { timeframe: "4H", bucketMs: 144e5 }
  ];
  if (options.include1D !== false) targets.push({ timeframe: "1D", bucketMs: 864e5 });
  const out = [];
  for (const target of targets) {
    if (lowerMs > target.bucketMs) continue;
    const buckets = /* @__PURE__ */ new Map();
    for (const row of withTs) {
      if (row.ms > nowMs) continue;
      const key = Math.floor(row.ms / target.bucketMs) * target.bucketMs;
      buckets.set(key, row.candle.close);
    }
    const closes = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, close]) => close);
    if (closes.length < 6) continue;
    const window = Math.min(20, closes.length);
    const ma = sma(closes, window);
    const last = closes[closes.length - 1];
    if (ma == null || !(ma > 0)) continue;
    const recent = closes.slice(-Math.min(6, closes.length));
    const slope = recent.length >= 2 && recent[0] > 0 ? (recent[recent.length - 1] - recent[0]) / recent[0] : 0;
    const dist = (last - ma) / ma * 100;
    const distScore = Math.max(-1, Math.min(1, dist / 1.5));
    const slopeScore = Math.max(-1, Math.min(1, slope / 0.02));
    const score = Math.round((distScore * 0.6 + slopeScore * 0.4) * 1e3) / 1e3;
    out.push({
      timeframe: target.timeframe,
      bars: closes.length,
      score,
      detail: `${target.timeframe} 종가 ${dist >= 0 ? "+" : ""}${dist.toFixed(2)}%(MA${window}) 기울기 ${(slope * 100).toFixed(2)}%`
    });
  }
  return out;
}
var HTF_WEIGHT = { "1H": 1, "4H": 1.5, "1D": 2 };
function evaluateHtfAlignment(trends, direction) {
  if (direction === "NEUTRAL") {
    return { score: 0, aligned: false, used: [], trends: [...trends], note: "방향 없음" };
  }
  if (trends.length < 2) {
    return {
      score: 0,
      aligned: false,
      used: trends.map((t) => t.timeframe),
      trends: [...trends],
      note: `상위 시간봉 추세를 ${trends.length}개만 계산했습니다(최소 2개: 1H·4H·1D). 판정 보류.`
    };
  }
  let weighted = 0;
  let weightSum = 0;
  for (const trend of trends) {
    const weight = HTF_WEIGHT[trend.timeframe];
    weighted += trend.score * weight;
    weightSum += weight;
  }
  const score = weightSum > 0 ? Math.round(weighted / weightSum * 1e3) / 1e3 : 0;
  const signed = direction === "LONG" ? score : -score;
  return {
    score,
    aligned: signed >= 0.25,
    used: trends.map((t) => t.timeframe),
    trends: [...trends],
    note: `${trends.map((t) => `${t.timeframe} ${t.score >= 0 ? "+" : ""}${t.score.toFixed(2)}`).join(" · ")} → ${direction === "LONG" ? "롱" : "숏"} 정렬 ${signed >= 0.25 ? "통과" : "불일치"}(종합 ${score >= 0 ? "+" : ""}${score.toFixed(2)})`
  };
}
var NOISE_FEATURE_NAMES = [
  "trendScore",
  "volumeRatio",
  "atrPct",
  "spreadPct",
  "liquidityLog10",
  "costMultiple",
  "qualityScore",
  "hourSin",
  "hourCos"
];
var NOISE_LANE_RULES = Object.freeze({
  KR: {
    minVolumeRatio: 0.5,
    minAtrPct: 0.3,
    maxAtrPct: 4,
    maxSpreadPct: 0.5,
    liquidityFloor: 1e9,
    blockUnverifiedTarget: true
  },
  US: {
    minVolumeRatio: 0.5,
    minAtrPct: 0.3,
    maxAtrPct: 8,
    maxSpreadPct: 0.5,
    liquidityFloor: 2e7,
    blockUnverifiedTarget: true
  },
  SPOT: {
    minVolumeRatio: 0.5,
    minAtrPct: 0.1,
    maxAtrPct: 8,
    maxSpreadPct: 0.5,
    liquidityFloor: 1e8,
    blockUnverifiedTarget: false
  },
  FUTURES: {
    minVolumeRatio: 0.5,
    minAtrPct: 0.3,
    maxAtrPct: 4,
    maxSpreadPct: 0.5,
    liquidityFloor: 1e5,
    blockUnverifiedTarget: false
  }
});
var MIN_TARGET_COST_MULTIPLE = 3;
var MIN_VOLUME_RATIO = NOISE_LANE_RULES.SPOT.minVolumeRatio;
var MIN_ATR_PCT = NOISE_LANE_RULES.SPOT.minAtrPct;
var MAX_ATR_PCT = NOISE_LANE_RULES.SPOT.maxAtrPct;
var MAX_SPREAD_PCT = NOISE_LANE_RULES.SPOT.maxSpreadPct;
function kstHour(nowMs) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Seoul", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(nowMs));
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? NaN);
  return Number.isFinite(hour) ? hour : 0;
}
function isWeekdayAndInSession(nowMs, timeZone, openMinute, closeMinute) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date(nowMs));
  const weekday = parts.find((part) => part.type === "weekday")?.value ?? "";
  if (weekday === "Sat" || weekday === "Sun") return false;
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? NaN);
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? NaN);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return false;
  const total = hour * 60 + minute;
  return total >= openMinute && total <= closeMinute;
}
function sessionAllows(lane, nowMs) {
  if (lane === "KR") {
    return isWeekdayAndInSession(nowMs, "Asia/Seoul", 9 * 60, 15 * 60 + 30) ? { open: true, reason: null } : { open: false, reason: "SESSION_CLOSED: 국내주식 정규장(09:00~15:30 KST) 밖입니다." };
  }
  if (lane === "US") {
    return isWeekdayAndInSession(nowMs, "America/New_York", 9 * 60 + 30, 16 * 60) ? { open: true, reason: null } : { open: false, reason: "SESSION_CLOSED: 미국주식 정규장(09:30~16:00 ET) 밖입니다." };
  }
  const hour = kstHour(nowMs);
  if (hour >= 2 && hour < 5) {
    return { open: false, reason: "LOW_LIQUIDITY_SESSION: 02~05시 KST는 코인 유동성이 얇아 신규 진입을 보류합니다." };
  }
  return { open: true, reason: null };
}
function round2(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
function mean(values) {
  if (!values.length) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}
function volumeRatioFromCandles(closed) {
  const latest = closed[closed.length - 1];
  if (!latest) return null;
  const prior = closed.slice(-21, -1).map((candle) => candle.volume).filter((v) => Number.isFinite(v) && v >= 0);
  const avg = mean(prior);
  if (avg == null || !(avg > 0) || !Number.isFinite(latest.volume)) return null;
  return latest.volume / avg;
}
function atrPctFromCandles(closed) {
  if (closed.length < 15) return null;
  const window = closed.slice(-14);
  let sum = 0;
  for (let i = 0; i < window.length; i += 1) {
    const bar = window[i];
    const previous = closed[closed.length - 14 + i - 1] ?? closed[closed.length - 15];
    if (!previous || !(bar.close > 0)) return null;
    const tr = Math.max(bar.high - bar.low, Math.abs(bar.high - previous.close), Math.abs(bar.low - previous.close));
    if (!Number.isFinite(tr)) return null;
    sum += tr / bar.close * 100;
  }
  return sum / window.length;
}
function extractNoiseFeatures(input) {
  const hour = kstHour(input.nowMs);
  const theta = hour / 24 * Math.PI * 2;
  const clamp8 = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  return [
    clamp8(input.trendScore, -1, 1),
    clamp8(input.volumeRatio ?? 0, 0, 10),
    clamp8(input.atrPct ?? 0, 0, 20),
    clamp8(input.spreadPercent ?? 1, 0, 2),
    clamp8(input.tradingValue != null && input.tradingValue > 0 ? Math.log10(input.tradingValue) : 0, 0, 15),
    clamp8(input.costMultiple ?? 0, 0, 20),
    clamp8(input.qualityScore / 100, 0, 1),
    Math.sin(theta),
    Math.cos(theta)
  ];
}
function evaluateSignalNoise(input) {
  const reasons = [];
  const closedRaw = closedQualityCandles(input.candles, input.timeframe, input.nowMs);
  const closed = closedRaw.length ? closedRaw : [...input.candles];
  const hoursHeld = shadowHorizonHours(input.timeframe);
  const cost = costBreakdownFor(input.market, hoursHeld);
  const minTargetPct = round2(cost.totalBps / 100 * MIN_TARGET_COST_MULTIPLE, 4);
  if (input.direction === "NEUTRAL") reasons.push("NO_DIRECTION: 방향 신호가 없습니다.");
  if (input.timeframe === "1m" || input.timeframe === "3m") {
    reasons.push(`NOISE_TIMEFRAME: ${input.timeframe} 분봉은 방향 투표에서 제외합니다(진입은 5m·15m 완료봉).`);
  }
  if (!closedRaw.length) reasons.push("BAR_NOT_CLOSED: 완료된 진입봉이 아직 없습니다.");
  const trends = resampleHigherTimeframes(input.contextCandles, input.nowMs, {
    include1D: input.timeframe !== "15m" && input.timeframe !== "5m"
  });
  const htf = evaluateHtfAlignment(trends, input.direction);
  const volumeRatio = input.volumeRatio !== void 0 ? input.volumeRatio : volumeRatioFromCandles(closed);
  const atrPct = input.atrPct !== void 0 ? input.atrPct : atrPctFromCandles(closed);
  const edge = evaluateSignalEdge({
    lane: input.market,
    timeframe: input.timeframe,
    direction: input.direction,
    htfScore: htf.score,
    atrPct,
    volumeRatio,
    indicators: input.market === "FUTURES" && input.timeframe === "4H" || input.market === "US" && input.timeframe === "1D" ? computeEdgeIndicators(closed) : null
  });
  const swingPullbackRule = edge.rule === "FUTURES_4H_PULLBACK";
  const edgeConfirmsTrend = swingPullbackRule || edge.rule === "US_1D_OVERSOLD_BOUNCE";
  if (input.direction !== "NEUTRAL" && !htf.aligned && !edgeConfirmsTrend) {
    reasons.push(htf.trends.length < 2 ? `HTF_UNVERIFIED: ${htf.note}` : `HTF_NOT_ALIGNED: ${input.direction === "LONG" ? "롱" : "숏"} 방향이 1H·4H·1D 추세와 정렬되지 않습니다. ${htf.note}`);
  }
  const tradingValue = input.tradingValue ?? null;
  const spreadPercent3 = input.spreadPercent ?? null;
  const rules = NOISE_LANE_RULES[input.market];
  if (volumeRatio == null) reasons.push("VOLUME_UNVERIFIED: 거래량 평균을 계산할 봉이 부족합니다.");
  else if (volumeRatio < rules.minVolumeRatio) reasons.push(`VOLUME_WEAK: 거래량 ${volumeRatio.toFixed(2)}배 < ${rules.minVolumeRatio}배.`);
  if (atrPct == null) reasons.push("ATR_UNVERIFIED: 변동성(ATR)을 계산할 봉이 부족합니다.");
  else if (atrPct < rules.minAtrPct) reasons.push(`ATR_TOO_LOW: ATR ${atrPct.toFixed(2)}% < ${rules.minAtrPct}% — 변동이 없어 비용을 못 넘습니다.`);
  else if (atrPct > rules.maxAtrPct && !swingPullbackRule) reasons.push(`ATR_TOO_HIGH: ATR ${atrPct.toFixed(2)}% > ${rules.maxAtrPct}% — 추격 위험이 큽니다.`);
  const floor = rules.liquidityFloor;
  if (tradingValue == null || !(tradingValue > 0)) reasons.push("LIQUIDITY_UNVERIFIED: 거래대금 데이터가 없습니다.");
  else if (tradingValue < floor) reasons.push(`LIQUIDITY_LOW: 거래대금 ${Math.round(tradingValue).toLocaleString("en-US")} < 최소 ${floor.toLocaleString("en-US")}.`);
  if (spreadPercent3 != null && spreadPercent3 > rules.maxSpreadPct) {
    reasons.push(`SPREAD_TOO_WIDE: 스프레드 ${spreadPercent3.toFixed(2)}% > ${rules.maxSpreadPct}%.`);
  }
  const session = sessionAllows(input.market, input.nowMs);
  if (!session.open && session.reason) reasons.push(session.reason);
  const targetPct = input.targetPct != null && Number.isFinite(input.targetPct) ? input.targetPct : null;
  const costMultiple = targetPct != null ? round2(targetPct / (cost.totalBps / 100), 2) : null;
  if (targetPct == null) {
    if (rules.blockUnverifiedTarget) {
      reasons.push("TARGET_UNVERIFIED: 목표가가 없어 비용 대비 목표 폭을 확인할 수 없습니다.");
    }
  } else if (targetPct < minTargetPct) {
    reasons.push(`COST_FLOOR: 목표 폭 ${targetPct.toFixed(2)}% < 최소 ${minTargetPct.toFixed(2)}%(왕복비용 ${cost.totalBps}bp × ${MIN_TARGET_COST_MULTIPLE}).`);
  }
  if (input.direction !== "NEUTRAL" && !edge.confirmed) reasons.push(edge.note);
  let qualityScore = 0;
  qualityScore += htf.aligned || edgeConfirmsTrend ? 30 : 0;
  qualityScore += volumeRatio != null ? Math.max(0, Math.min(20, volumeRatio * 12)) : 0;
  qualityScore += atrPct != null && atrPct >= rules.minAtrPct && (atrPct <= rules.maxAtrPct || swingPullbackRule) ? 15 : 0;
  qualityScore += tradingValue != null && tradingValue >= floor ? 15 : 0;
  qualityScore += spreadPercent3 != null && spreadPercent3 <= rules.maxSpreadPct ? 10 : 0;
  qualityScore += costMultiple != null ? Math.max(0, Math.min(10, costMultiple * 2)) : 0;
  qualityScore = Math.round(Math.max(0, Math.min(100, qualityScore)));
  const features = extractNoiseFeatures({
    trendScore: htf.score,
    volumeRatio,
    atrPct,
    spreadPercent: spreadPercent3,
    tradingValue,
    costMultiple,
    qualityScore,
    nowMs: input.nowMs
  });
  let mlProbability = null;
  if (input.learnedFilter && input.direction !== "NEUTRAL") {
    try {
      const model = input.learnedFilter.model;
      if (Array.isArray(model?.weights) && model.weights.length === features.length) {
        mlProbability = round2(predictProbability(model, features), 4);
        if (mlProbability < input.learnedFilter.threshold) {
          reasons.push(`ML_FILTER_REJECT: 학습 필터 확률 ${mlProbability.toFixed(3)} < 기준 ${input.learnedFilter.threshold.toFixed(3)} (v${input.learnedFilter.version}).`);
        }
      }
    } catch {
      mlProbability = null;
    }
  }
  const pass = reasons.length === 0;
  return {
    pass,
    action: pass ? "ACTIONABLE" : "WATCH",
    reasons,
    htf,
    cost,
    costMultiple,
    minTargetPct,
    targetPct,
    qualityScore,
    metrics: { volumeRatio, atrPct, tradingValue, spreadPercent: spreadPercent3, closedBars: closedRaw.length },
    features,
    featureNames: NOISE_FEATURE_NAMES,
    mlProbability,
    edge,
    note: pass ? `노이즈 필터 통과: ${htf.note} · 거래량 ${volumeRatio?.toFixed(2)}배 · 목표 ${targetPct?.toFixed(2)}%(${costMultiple}×비용 ${cost.totalBps}bp). 관측용이며 주문 지시가 아닙니다.` : `노이즈 필터 보류(관찰): ${reasons[0] ?? ""}`
  };
}

// src/research/episode-dedupe.ts
var MIN_EPISODE_WINDOW_MS = 10 * 6e4;
function episodeWindowMs(timeframe) {
  return Math.max(MIN_EPISODE_WINDOW_MS, shadowHorizonHours(timeframe) * 36e5);
}
function episodeKey(input) {
  const passPart = input.pass == null ? "" : `:${input.pass ? "P" : "W"}`;
  return `${input.lane}:${input.symbol}:${input.timeframe}:${input.direction}${passPart}`;
}

// src/research/strategy-horizon-policy.ts
var MODE_LABEL = Object.freeze({
  scalping: "단타",
  swing: "스윙",
  position: "포지션"
});
function horizonModeForTimeframe(timeframe) {
  if (["1m", "3m", "5m", "15m"].includes(timeframe)) return "scalping";
  if (timeframe === "1D") return "position";
  return "swing";
}
function timeframeLabel(timeframe) {
  if (timeframe === "1D") return "일봉";
  const minutes = timeframe.match(/^(\d+)m$/u);
  if (minutes) return `${minutes[1]}분봉`;
  const hours = timeframe.match(/^(\d+)H$/u);
  if (hours) return `${hours[1]}시간봉`;
  return timeframe;
}
function horizonLabelFor(timeframe) {
  const hours = shadowHorizonHours(timeframe);
  const bars = shadowHorizonBars(timeframe);
  if (timeframe === "1D") return `최대 ${Math.round(hours / 24)}거래일(${hours}시간)`;
  return `최대 ${hours}시간(${timeframeLabel(timeframe)} ${bars}봉)`;
}
var RULE_STATS = Object.freeze({
  FUTURES_4H_PULLBACK: Object.freeze({
    sampleN: 696,
    winRatePct: 48.9,
    target1HitPct: 21.8,
    stopPct: 26.6,
    timeoutPct: 51.6,
    netPct: 0.58,
    verified: true,
    exitRule: "1차 목표(1.5R)에서 50% 익절 후 나머지 손절을 진입가로 이동",
    source: "선물 4H 되돌림 재계산(손절 1.25 ATR·목표 1.5R·24시간·12bp·분할청산)"
  }),
  FUTURES_4H_BEAR_TREND_SHORT: Object.freeze({
    sampleN: 5169,
    winRatePct: 47.6,
    target1HitPct: 25.4,
    stopPct: 38.3,
    timeoutPct: 36.3,
    netPct: 0.19,
    verified: true,
    exitRule: "1차 목표(1.5R)에서 50% 익절 후 나머지 손절을 진입가로 이동",
    source: "선물 4H 하락추세 숏 재계산(손절 1.25 ATR·목표 1.5R·24시간·12bp·분할청산)"
  }),
  US_1D_OVERSOLD_BOUNCE: Object.freeze({
    sampleN: 526,
    winRatePct: 62.5,
    target1HitPct: 34,
    stopPct: 26.2,
    timeoutPct: 39.7,
    netPct: 1.53,
    verified: true,
    exitRule: "1차 목표(1.5R) 전량 익절 (분할청산은 이 규칙에서 열위)",
    source: "미국주식 1D 과매도(RSI<25) 재계산(손절 1.25 ATR·목표 1.5R·5거래일·7bp)"
  }),
  US_1D_BULL_VOLUME: Object.freeze({
    sampleN: 2873,
    winRatePct: 48.1,
    target1HitPct: 24.4,
    stopPct: 37,
    timeoutPct: 38.6,
    netPct: 0.36,
    verified: true,
    exitRule: "1차 목표(1.5R)에서 50% 익절 후 나머지 손절을 진입가로 이동",
    source: "미국주식 1D 상승배열+거래량 재계산(손절 1.25 ATR·목표 1.5R·5거래일·7bp·분할청산)"
  }),
  US_4H_HTF: Object.freeze({
    sampleN: 33,
    winRatePct: 87.9,
    target1HitPct: null,
    stopPct: null,
    timeoutPct: null,
    netPct: 1.13,
    verified: true,
    source: "그림자 결산 US 4H 롱·상위추세≥0.8 (n=33·5종목)"
  }),
  FUTURES_HTF: Object.freeze({
    sampleN: 81,
    winRatePct: 42,
    target1HitPct: null,
    stopPct: null,
    timeoutPct: null,
    netPct: 0.71,
    verified: true,
    source: "그림자 결산 선물 상위추세 정렬 롱 (n=81·21종목)"
  })
});
var SCALPING_SHADOW = Object.freeze({
  FUTURES: Object.freeze({
    sampleN: 16,
    winRatePct: 44,
    target1HitPct: null,
    stopPct: null,
    timeoutPct: null,
    netPct: -0.27,
    verified: false,
    source: "그림자 5분봉 합격 표본 n=16(2026-12-15~23)"
  })
});
function noteFor(input) {
  const { lane, mode, stats } = input;
  if (lane === "KR") return "국내주식은 비용 후 우위가 확인된 규칙이 없어 관찰 전용입니다(결산 n=938, 평균 -0.35%).";
  if (lane === "SPOT") return "코인 현물은 비용 후 우위가 확인된 규칙이 없어 관찰 전용입니다(결산 n=1,304, 평균 -0.41%).";
  if (stats?.verified) return `검증 규칙 표본 기준입니다(${stats.source}).`;
  if (mode === "scalping") return "단타는 아직 실증 검증 표본이 부족합니다 — 관찰 전용입니다.";
  return "이 조합은 실증 검증 표본이 없습니다 — 관찰 전용입니다.";
}
function describeStrategyHorizon(input) {
  const mode = input.mode === "scalping" || input.mode === "swing" || input.mode === "position" ? input.mode : horizonModeForTimeframe(input.timeframe);
  const rule = input.edgeRule ?? null;
  let stats = rule ? RULE_STATS[rule] ?? null : null;
  if (!stats && mode === "scalping") stats = SCALPING_SHADOW[input.lane] ?? null;
  return {
    mode,
    modeLabel: MODE_LABEL[mode],
    timeframe: input.timeframe,
    horizonHours: shadowHorizonHours(input.timeframe),
    horizonBars: shadowHorizonBars(input.timeframe),
    horizonLabel: horizonLabelFor(input.timeframe),
    stats,
    note: noteFor({ lane: input.lane, mode, stats })
  };
}

// src/services/scanner-noise-filter.service.ts
function learningDir() {
  return process.env.SIGNAL_LEARNING_DIR?.trim() || "/opt/stock-app/data/ml/signal-shadow";
}
var filterCache = /* @__PURE__ */ new Map();
var FILTER_TTL_MS = 6e4;
async function loadLearnedSignalFilter(lane, nowMs = Date.now()) {
  const dir = learningDir();
  const key = `${dir}:${lane}`;
  const cached = filterCache.get(key);
  if (cached && nowMs - cached.at < FILTER_TTL_MS) return cached.bundle;
  let bundle = null;
  try {
    const raw = await readFile(path.join(dir, `active-filter-${lane}.json`), "utf8");
    const parsed = JSON.parse(raw);
    const valid = parsed && parsed.status !== "INACTIVE" && parsed.market === lane && typeof parsed.version === "number" && typeof parsed.threshold === "number" && parsed.threshold > 0 && parsed.threshold < 1 && parsed.model && Array.isArray(parsed.model.weights) && Array.isArray(parsed.model.mean) && Array.isArray(parsed.model.std) && (!parsed.expiresAt || Date.parse(parsed.expiresAt) > nowMs);
    if (valid) bundle = parsed;
  } catch {
    bundle = null;
  }
  filterCache.set(key, { at: nowMs, bundle });
  return bundle;
}
var recentShadowKeys = /* @__PURE__ */ new Map();
var SHADOW_DEDUPE_MAX_MS = 24 * 36e5;
var SHADOW_DEDUPE_SEED_MAX_BYTES = 4 * 1024 * 1024;
var shadowDedupeSeeded = false;
var shadowWriteChain = Promise.resolve();
function seedRecentShadowKeysFromDisk(nowMs) {
  if (shadowDedupeSeeded) return;
  shadowDedupeSeeded = true;
  try {
    const file = path.join(learningDir(), "candidates.jsonl");
    if (!existsSync(file)) return;
    const size = statSync(file).size;
    if (size <= 0) return;
    const start = Math.max(0, size - SHADOW_DEDUPE_SEED_MAX_BYTES);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    const fd = openSync(file, "r");
    try {
      readSync(fd, buffer, 0, length, start);
    } finally {
      closeSync(fd);
    }
    const lines = buffer.toString("utf8").split("\n");
    if (start > 0) lines.shift();
    for (const line of lines) {
      if (!line.trim()) continue;
      let record7;
      try {
        record7 = JSON.parse(line);
      } catch {
        continue;
      }
      const at = Date.parse(String(record7?.at ?? ""));
      if (!Number.isFinite(at) || nowMs - at >= SHADOW_DEDUPE_MAX_MS) continue;
      if (typeof record7.lane !== "string" || typeof record7.symbol !== "string" || typeof record7.timeframe !== "string" || typeof record7.direction !== "string") continue;
      const key = episodeKey({
        lane: record7.lane,
        symbol: record7.symbol,
        timeframe: record7.timeframe,
        direction: record7.direction,
        pass: Boolean(record7.pass)
      });
      const prev = recentShadowKeys.get(key);
      if (prev == null || at > prev) recentShadowKeys.set(key, at);
    }
  } catch {
  }
}
var socialCache = { at: 0, symbols: null };
var SOCIAL_TTL_MS = 5 * 6e4;
function cryptoSocialContextFor(lane, symbol) {
  if (lane !== "SPOT" && lane !== "FUTURES") return null;
  const now = Date.now();
  if (now - socialCache.at > SOCIAL_TTL_MS) {
    socialCache.at = now;
    try {
      const raw = readFileSync(path.join(process.env.CRYPTO_SOCIAL_DIR?.trim() || "/opt/stock-app/data/ml/social", "latest.json"), "utf8");
      const parsed = JSON.parse(raw);
      socialCache.symbols = parsed && typeof parsed === "object" && parsed.symbols ? parsed.symbols : null;
    } catch {
      socialCache.symbols = null;
    }
  }
  const entry = socialCache.symbols?.[normalizeSocialSymbol(symbol)];
  if (!entry || !entry.features) return null;
  return {
    at: entry.at ?? null,
    tier: entry.features.tier ?? "TIER_5_UNVERIFIED",
    usage: "context-only-learning",
    newsCount: entry.features.newsCount ?? null,
    socialCount: entry.features.socialCount ?? null,
    toneScore: entry.features.toneScore ?? null,
    socialToneScore: entry.features.socialToneScore ?? null
  };
}
function shadowRecord(input) {
  if (process.env.SIGNAL_SHADOW_RECORD === "0") return;
  const testProcess = Boolean(process.env.NODE_TEST_CONTEXT) || process.env.NODE_ENV === "test" || /(?:^|\/)(?:\.tmp-[^/]*|.*\.test\.[cm]?[jt]s)$/u.test(process.argv[1] ?? "");
  if (testProcess && process.env.SIGNAL_SHADOW_RECORD !== "1") return;
  const id = `${input.lane}:${input.symbol}:${input.timeframe}:${input.direction}:${input.barAt}`;
  const key = episodeKey({ ...input, pass: input.result.pass });
  const windowMs = episodeWindowMs(input.timeframe);
  const now = Date.now();
  seedRecentShadowKeysFromDisk(now);
  const seen = recentShadowKeys.get(key);
  if (seen != null && now - seen < windowMs) return;
  recentShadowKeys.set(key, now);
  if (recentShadowKeys.size > 5e3) {
    for (const [k, at] of recentShadowKeys) {
      if (now - at > SHADOW_DEDUPE_MAX_MS) recentShadowKeys.delete(k);
    }
  }
  const socialContext = cryptoSocialContextFor(input.lane, input.symbol);
  const record7 = {
    id,
    at: new Date(now).toISOString(),
    lane: input.lane,
    symbol: input.symbol,
    timeframe: input.timeframe,
    direction: input.direction,
    signalId: input.signalId,
    barAt: input.barAt,
    price: input.price,
    pass: input.result.pass,
    reasons: input.result.reasons,
    qualityScore: input.result.qualityScore,
    htfScore: input.result.htf.score,
    htfUsed: input.result.htf.used,
    targetPct: input.result.targetPct,
    stopPct: input.stopPct ?? null,
    minTargetPct: input.result.minTargetPct,
    atrPct: input.result.metrics.atrPct,
    costBps: input.result.cost.totalBps,
    costMultiple: input.result.costMultiple,
    features: input.result.features,
    featureNames: input.result.featureNames,
    mlProbability: input.result.mlProbability,
    mlFilterActive: input.mlFilterActive,
    orderflowImbalance: input.orderflowImbalance ?? null,
    committeeDecision: input.committee?.decision ?? null,
    committeeScore: input.committee?.consensusScore ?? null,
    committeeSupport: input.committee?.support ?? null,
    committeeOppose: input.committee?.oppose ?? null,
    committeeNeutral: input.committee?.neutral ?? null,
    ...socialContext ? { social: socialContext } : {},
    note: "관측 기록입니다. 주문 지시가 아닙니다."
  };
  const file = path.join(learningDir(), "candidates.jsonl");
  const committeeFile = path.join(learningDir(), "committee.jsonl");
  const committeeLine = input.committee ? JSON.stringify({
    id,
    at: record7.at,
    lane: input.lane,
    symbol: input.symbol,
    name: input.name,
    timeframe: input.timeframe,
    direction: input.direction,
    price: input.price,
    pass: input.result.pass,
    signalId: input.signalId,
    committee: input.committee
  }) : null;
  shadowWriteChain = shadowWriteChain.then(async () => {
    await mkdir(learningDir(), { recursive: true });
    await appendFile(file, `${JSON.stringify(record7)}
`, "utf8");
    if (committeeLine) await appendFile(committeeFile, `${committeeLine}
`, "utf8");
  }).catch(() => void 0);
}
function directionOf(card) {
  if (card.direction === "LONG" || card.direction === "SHORT") return card.direction;
  if (card.action === "BUY" || card.action === "LONG") return "LONG";
  if (card.action === "SELL" || card.action === "SHORT") return "SHORT";
  return "NEUTRAL";
}
function targetPctFrom(card, price, direction) {
  const target = card.pricePlan?.targets?.find((value) => Number.isFinite(value) && value > 0) ?? null;
  if (target == null || !(price > 0) || direction === "NEUTRAL") return null;
  const pct = direction === "LONG" ? (target - price) / price * 100 : (price - target) / price * 100;
  return Number.isFinite(pct) && pct > 0 ? Math.round(pct * 1e3) / 1e3 : null;
}
function stopPctFrom(card, price, direction) {
  const stop = card.pricePlan?.stopLoss ?? null;
  if (stop == null || !(stop > 0) || !(price > 0) || direction === "NEUTRAL") return null;
  const pct = direction === "LONG" ? (price - stop) / price * 100 : (stop - price) / price * 100;
  return Number.isFinite(pct) && pct > 0 ? Math.round(pct * 1e3) / 1e3 : null;
}
function applyNoiseFilterToCard(input) {
  const { card, lane, timeframe, candles, contextCandles, nowMs } = input;
  const direction = directionOf(card);
  const price = Number.isFinite(card.price) && card.price > 0 ? card.price : candles.at(-1)?.close ?? 0;
  let result3;
  try {
    result3 = evaluateSignalNoise({
      market: lane,
      timeframe,
      direction,
      nowMs,
      candles,
      contextCandles: contextCandles.length ? contextCandles : candles,
      price,
      targetPct: targetPctFrom(card, price, direction),
      stopPct: stopPctFrom(card, price, direction),
      tradingValue: card.tradingValue ?? card.liquidity ?? null,
      spreadPercent: card.spreadPercent ?? null,
      learnedFilter: input.learnedFilter ?? null
    });
  } catch {
    return card;
  }
  const barAt = typeof card.observedAt === "string" && card.observedAt ? card.observedAt : new Date(nowMs).toISOString();
  let committee = null;
  try {
    committee = evaluateAgentCommittee({
      lane,
      timeframe,
      direction,
      pass: result3.pass,
      reasons: result3.reasons,
      htfScore: result3.htf.score,
      htfUsed: result3.htf.used,
      costBps: result3.cost.totalBps,
      minTargetPct: result3.minTargetPct,
      targetPct: result3.targetPct,
      costMultiple: result3.costMultiple,
      qualityScore: result3.qualityScore,
      mlProbability: result3.mlProbability,
      mlFilterActive: Boolean(input.learnedFilter),
      metrics: result3.metrics,
      score: Number.isFinite(card.score) ? card.score : null,
      confidence: Number.isFinite(card.confidence) ? card.confidence : null,
      riskScore: card.riskScore ?? null,
      dataState: card.dataState,
      dataQualityState: card.dataQuality?.state ?? null,
      dataQualityScore: card.dataQuality?.score ?? null,
      dataQualityIssues: (card.dataQuality?.issues ?? []).map((issue) => issue.message || issue.code),
      quantScore: card.quantScore ? {
        technical: card.quantScore.technical ?? 0,
        trend: card.quantScore.trend ?? 0,
        momentum: card.quantScore.momentum ?? 0,
        volume: card.quantScore.volume ?? 0,
        liquidity: card.quantScore.liquidity ?? 0,
        volatility: card.quantScore.volatility ?? 0,
        marketRegime: card.quantScore.marketRegime ?? 0,
        risk: card.quantScore.risk ?? 0
      } : null,
      pricePlan: card.pricePlan ? {
        riskReward: card.pricePlan.riskReward ?? null,
        targetCount: card.pricePlan.targets?.length ?? 0,
        hasStop: Boolean(card.pricePlan.stopLoss && card.pricePlan.stopLoss > 0)
      } : null,
      evidence: card.evidence.map((item) => ({
        key: item.key,
        label: item.label,
        status: item.status,
        reasons: item.reasons
      })),
      warnings: card.warnings,
      backtestStatus: card.backtestQuality?.status ?? null,
      nowMs
    });
  } catch {
    committee = null;
  }
  const committeeBlocked = false;
  const effectivePass = result3.pass;
  const committeeReason = result3.pass && committee && committee.decision !== "CONSENSUS_SUPPORT" ? `COMMITTEE: ${committee.chairNote}` : null;
  shadowRecord({
    lane,
    symbol: card.symbol,
    name: card.name,
    timeframe,
    direction,
    barAt,
    price,
    signalId: card.signalId,
    result: result3,
    mlFilterActive: Boolean(input.learnedFilter),
    committee,
    orderflowImbalance: card.orderflowImbalance ?? null,
    stopPct: stopPctFrom(card, price, direction)
  });
  const horizon = describeStrategyHorizon({
    lane,
    timeframe,
    mode: card.strategyMode ?? null,
    edgeRule: result3.edge.rule
  });
  const summary = {
    pass: effectivePass,
    action: effectivePass ? "ACTIONABLE" : "WATCH",
    reasons: committeeReason ? [...result3.reasons, committeeReason] : result3.reasons,
    htfScore: result3.htf.score,
    htfUsed: result3.htf.used,
    htfNote: result3.htf.note,
    costBps: result3.cost.totalBps,
    costComponents: result3.cost.components,
    minTargetPct: result3.minTargetPct,
    targetPct: result3.targetPct,
    costMultiple: result3.costMultiple,
    qualityScore: result3.qualityScore,
    volumeRatio: result3.metrics.volumeRatio,
    orderflowImbalance: card.orderflowImbalance ?? null,
    mlProbability: result3.mlProbability,
    mlFilterActive: Boolean(input.learnedFilter),
    evaluatedAt: new Date(nowMs).toISOString(),
    strategyMode: horizon.mode,
    horizonLabel: horizon.horizonLabel,
    horizonHours: horizon.horizonHours,
    horizonNote: horizon.note,
    horizonStats: horizon.stats ? { ...horizon.stats } : null,
    edgeRule: result3.edge.rule,
    edgeConfirmed: result3.edge.confirmed
  };
  if (effectivePass) {
    const promoted = card.signalGrade === "S" || card.signalGrade === "A" ? card : { ...card, signalGrade: "A", strongSignalEligible: true };
    return { ...promoted, signalQuality: summary, ...committee ? { agentCommittee: committee } : {} };
  }
  const reasons = (committeeBlocked && committeeReason ? [committeeReason] : result3.reasons).slice(0, 6);
  const evidence = [
    ...card.evidence,
    {
      key: "signal-noise-filter",
      label: "신호 노이즈 필터",
      status: "not_matched",
      source: "signal-noise-filter-v1",
      observedAt: card.observedAt,
      reasons
    }
  ];
  const downgrade = card.signalGrade === "S" || card.signalGrade === "A";
  return {
    ...card,
    strongSignalEligible: false,
    signalState: downgrade ? "CANDIDATE" : card.signalState,
    signalGrade: downgrade ? "B" : card.signalGrade,
    warnings: [.../* @__PURE__ */ new Set([
      ...card.warnings,
      ...reasons.map((reason) => `${committeeBlocked && reason.startsWith("COMMITTEE:") ? "COMMITTEE" : "NOISE_FILTER"}: ${reason.replace(/^COMMITTEE:\s*/u, "")}`)
    ])],
    evidence,
    notMatched: [.../* @__PURE__ */ new Set([...card.notMatched, "신호 노이즈 필터"])],
    signalQuality: summary,
    ...committee ? { agentCommittee: committee } : {}
  };
}

// src/services/scanner-indicator-library.service.ts
function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}
function scannerSma(values, period) {
  if (period <= 0 || values.length < period) return null;
  return average(values.slice(-period));
}
function emaSeries(values, period) {
  if (period <= 0 || values.length < period) return values.map(() => null);
  const output = values.map(() => null);
  const seed = average(values.slice(0, period));
  if (seed == null) return output;
  output[period - 1] = seed;
  const multiplier = 2 / (period + 1);
  let previous = seed;
  for (let index = period; index < values.length; index += 1) {
    previous = (values[index] - previous) * multiplier + previous;
    output[index] = previous;
  }
  return output;
}
function scannerEma(values, period) {
  return emaSeries(values, period).at(-1) ?? null;
}
function scannerRsi(values, period = 14) {
  if (!Number.isInteger(period) || period < 1 || values.length <= period) return null;
  let gains = 0;
  let losses = 0;
  for (let index = 1; index <= period; index += 1) {
    const delta = values[index] - values[index - 1];
    if (delta >= 0) gains += delta;
    else losses += Math.abs(delta);
  }
  gains /= period;
  losses /= period;
  for (let index = period + 1; index < values.length; index += 1) {
    const delta = values[index] - values[index - 1];
    gains = (gains * (period - 1) + Math.max(0, delta)) / period;
    losses = (losses * (period - 1) + Math.max(0, -delta)) / period;
  }
  if (gains === 0 && losses === 0) return 50;
  if (losses === 0) return 100;
  const relativeStrength = gains / losses;
  return 100 - 100 / (1 + relativeStrength);
}
function scannerAtr(candles, period = 14) {
  if (!Number.isInteger(period) || period < 1 || candles.length <= period) return null;
  const rows = candles;
  const ranges = [];
  for (let index = 1; index < rows.length; index += 1) {
    const current = rows[index];
    const previous = rows[index - 1];
    ranges.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));
  }
  let atr2 = average(ranges.slice(0, period));
  for (const range of ranges.slice(period)) atr2 = (atr2 * (period - 1) + range) / period;
  return atr2;
}
function scannerMacd(values) {
  if (values.length < 26) return { macd: null, signal: null, histogram: null };
  const fast = emaSeries(values, 12);
  const slow = emaSeries(values, 26);
  const macdSeries = values.map((_, index) => fast[index] != null && slow[index] != null ? fast[index] - slow[index] : null);
  const compact = macdSeries.filter((value) => value != null);
  if (compact.length < 9) {
    return { macd: macdSeries.at(-1) ?? null, signal: null, histogram: null };
  }
  const signalSeries = emaSeries(compact, 9);
  const macd = compact.at(-1) ?? null;
  const signal = signalSeries.at(-1) ?? null;
  return {
    macd,
    signal,
    histogram: macd != null && signal != null ? macd - signal : null
  };
}
function scannerAdx(candles, period = 14) {
  if (!Number.isInteger(period) || period < 2 || candles.length < 2 * period) return null;
  const rows = candles;
  let trTotal = 0;
  let plusTotal = 0;
  let minusTotal = 0;
  const dxValues = [];
  for (let index = 1; index < rows.length; index += 1) {
    const current = rows[index];
    const previous = rows[index - 1];
    const upMove = current.high - previous.high;
    const downMove = previous.low - current.low;
    const trueRange = Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    );
    const plus = upMove > downMove && upMove > 0 ? upMove : 0;
    const minus = downMove > upMove && downMove > 0 ? downMove : 0;
    if (index < period) {
      trTotal += trueRange;
      plusTotal += plus;
      minusTotal += minus;
      continue;
    }
    trTotal = trTotal - trTotal / period + trueRange;
    plusTotal = plusTotal - plusTotal / period + plus;
    minusTotal = minusTotal - minusTotal / period + minus;
    const denominator = plusTotal + minusTotal;
    dxValues.push(trTotal > 0 && denominator > 0 ? Math.abs(plusTotal - minusTotal) / denominator * 100 : 0);
  }
  let adx = average(dxValues.slice(0, period));
  for (const dx of dxValues.slice(period)) adx = (adx * (period - 1) + dx) / period;
  return adx;
}
function scannerVwap(candles, sessionTimeZone) {
  const latestAt = candles.length ? scannerTimestampMs(candles.at(-1).time) : null;
  const formatter = sessionTimeZone ? new Intl.DateTimeFormat("en-CA", {
    timeZone: sessionTimeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }) : null;
  if (formatter && latestAt == null) return null;
  const sessionDate = formatter ? formatter.format(new Date(latestAt)) : null;
  let weighted = 0;
  let volume = 0;
  for (const candle of candles) {
    if (formatter) {
      const at = scannerTimestampMs(candle.time);
      if (at == null || formatter.format(new Date(at)) !== sessionDate) continue;
    }
    if (!(candle.volume >= 0) || !Number.isFinite(candle.volume)) continue;
    const typical = (candle.high + candle.low + candle.close) / 3;
    weighted += typical * candle.volume;
    volume += candle.volume;
  }
  return volume > 0 ? weighted / volume : null;
}
function scannerRelativeVolume(candles, lookback = 20) {
  if (candles.length < 2) return null;
  const latest = candles.at(-1);
  const baseline = candles.slice(-(lookback + 1), -1).map((row) => row.volume).filter(Number.isFinite);
  const mean2 = average(baseline);
  return mean2 != null && mean2 > 0 ? latest.volume / mean2 : null;
}
function scannerTradeIntensityProxy(candles, lookback = 20) {
  const latest = candles.at(-1);
  if (!latest) return null;
  const range = latest.high - latest.low;
  const relativeVolume = scannerRelativeVolume(candles, lookback);
  if (!(range > 0) || relativeVolume == null) return null;
  const pressure = Math.max(-1, Math.min(1, (latest.close - latest.open) / range));
  return pressure * relativeVolume;
}
function scannerWaveStructure(candles, leftBars = 2, rightBars = 2) {
  if (!Number.isInteger(leftBars) || !Number.isInteger(rightBars) || leftBars < 1 || rightBars < 1 || candles.length < leftBars + rightBars + 5) {
    return Object.freeze({ structure: "INSUFFICIENT", confirmedHighs: 0, confirmedLows: 0 });
  }
  const highs = [];
  const lows = [];
  for (let index = leftBars; index < candles.length - rightBars; index += 1) {
    const row = candles[index];
    const left = candles.slice(index - leftBars, index);
    const right = candles.slice(index + 1, index + rightBars + 1);
    if (left.every((item) => row.high > item.high) && right.every((item) => row.high >= item.high)) highs.push(row.high);
    if (left.every((item) => row.low < item.low) && right.every((item) => row.low <= item.low)) lows.push(row.low);
  }
  if (highs.length < 2 || lows.length < 2) {
    return Object.freeze({ structure: "INSUFFICIENT", confirmedHighs: highs.length, confirmedLows: lows.length });
  }
  const higherHigh = highs.at(-1) > highs.at(-2);
  const higherLow = lows.at(-1) > lows.at(-2);
  const lowerHigh = highs.at(-1) < highs.at(-2);
  const lowerLow = lows.at(-1) < lows.at(-2);
  const structure = higherHigh && higherLow ? "BULLISH" : lowerHigh && lowerLow ? "BEARISH" : "MIXED";
  return Object.freeze({ structure, confirmedHighs: highs.length, confirmedLows: lows.length });
}
function buildScannerIndicatorSnapshot(candles, sessionTimeZone) {
  const closes = candles.map((row) => row.close).filter(Number.isFinite);
  const recent20 = candles.slice(-21, -1);
  const latest = candles.at(-1) ?? null;
  const firstVolumeWindow = candles.slice(-20, -10).map((row) => row.volume).filter(Number.isFinite);
  const lastVolumeWindow = candles.slice(-10).map((row) => row.volume).filter(Number.isFinite);
  const earlyVolume = average(firstVolumeWindow);
  const lateVolume = average(lastVolumeWindow);
  const volumeTrend20 = earlyVolume != null && earlyVolume > 0 && lateVolume != null ? lateVolume / earlyVolume - 1 : null;
  const momentum5 = closes.length >= 6 && closes.at(-6) > 0 ? closes.at(-1) / closes.at(-6) - 1 : null;
  const wave = scannerWaveStructure(candles);
  return {
    close: latest?.close ?? null,
    ema12: scannerEma(closes, 12),
    ema20: scannerEma(closes, 20),
    ema26: scannerEma(closes, 26),
    ema60: scannerEma(closes, 60),
    sma20: scannerSma(closes, 20),
    sma60: scannerSma(closes, 60),
    sma120: scannerSma(closes, 120),
    rsi14: scannerRsi(closes, 14),
    atr14: scannerAtr(candles, 14),
    adx14: scannerAdx(candles, 14),
    vwap: scannerVwap(candles, sessionTimeZone),
    relativeVolume20: scannerRelativeVolume(candles, 20),
    tradeIntensityProxy: scannerTradeIntensityProxy(candles, 20),
    macd: scannerMacd(closes),
    support20: recent20.length === 20 ? Math.min(...recent20.map((row) => row.low)) : null,
    resistance20: recent20.length === 20 ? Math.max(...recent20.map((row) => row.high)) : null,
    volumeTrend20,
    momentum5,
    waveStructure: wave.structure,
    confirmedPivotHighs: wave.confirmedHighs,
    confirmedPivotLows: wave.confirmedLows
  };
}

// src/services/scanner-market-profile-overlay.service.ts
var PROFILE_KEY = "market-profile-v1";
function finite7(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function clamp3(value, minimum = 0, maximum = 100) {
  return Math.min(maximum, Math.max(minimum, value));
}
function demoteStrongGrade(grade) {
  return grade === "S" || grade === "A" ? "B" : grade;
}
function timestamp2(value) {
  return scannerTimestampMs(value);
}
function wallClock(value, timeZone) {
  const at = timestamp2(value);
  if (at == null) return null;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date(at));
  const values = new Map(parts.map((part) => [part.type, part.value]));
  const hour = Number(values.get("hour"));
  const minute = Number(values.get("minute"));
  const weekday = values.get("weekday") ?? "";
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return { minuteOfDay: hour * 60 + minute, weekday };
}
function krSession(candle) {
  if (!candle) return "unknown";
  const wall = wallClock(candle.time, "Asia/Seoul");
  if (!wall) return "unknown";
  if (wall.weekday === "Sat" || wall.weekday === "Sun") return "outside";
  return wall.minuteOfDay >= 9 * 60 && wall.minuteOfDay < 15 * 60 + 30 ? "regular" : "outside";
}
function usSession(candle) {
  if (!candle) return "unknown";
  const wall = wallClock(candle.time, "America/New_York");
  if (!wall) return "unknown";
  if (wall.weekday === "Sat" || wall.weekday === "Sun") return "outside";
  if (wall.minuteOfDay >= 4 * 60 && wall.minuteOfDay < 9 * 60 + 30) return "premarket";
  if (wall.minuteOfDay >= 9 * 60 + 30 && wall.minuteOfDay < 16 * 60) return "regular";
  if (wall.minuteOfDay >= 16 * 60 && wall.minuteOfDay < 20 * 60) return "after-hours";
  return "outside";
}
function discontinuityPercent(candles) {
  if (candles.length < 2) return null;
  const current = candles.at(-1);
  const previous = candles.at(-2);
  if (!(previous.close > 0)) return null;
  return Math.abs(current.open / previous.close - 1) * 100;
}
function stockEvaluation(input, market) {
  const { card, candles, strategyMode } = input;
  const indicator = buildScannerIndicatorSnapshot(candles);
  const quant = card.quantScore;
  const intraday = strategyMode === "scalping";
  const liquidityFloor = market === "KR" ? intraday ? 62 : 52 : intraday ? 68 : 56;
  const volumeFloor = intraday ? 58 : 48;
  const trendFloor = intraday ? 52 : 58;
  const momentumFloor = intraday ? 55 : 48;
  const volatilityFloor = intraday ? 52 : 42;
  const change = Math.abs(card.changePercent ?? 0);
  const gap = discontinuityPercent(candles);
  const session = market === "KR" ? krSession(candles.at(-1)) : usSession(candles.at(-1));
  const sessionVerified = !intraday || session !== "unknown";
  const regularSession = !intraday || session === "regular";
  const relativeVolume = indicator.relativeVolume20;
  const relativeVolumePass = relativeVolume == null ? false : relativeVolume >= (intraday ? 1.05 : 0.8);
  const trendPass = quant != null && quant.trend >= trendFloor;
  const momentumPass = quant != null && quant.momentum >= momentumFloor;
  const liquidityPass = quant != null && quant.liquidity >= liquidityFloor;
  const volatilityPass = quant != null && quant.volatility >= volatilityFloor;
  const riskPass = card.riskScore != null && card.riskScore <= (market === "KR" ? 48 : 45);
  const gapPass = gap == null || gap <= (market === "KR" ? 5 : 7);
  const chasePass = change <= (market === "KR" ? 15 : 18);
  const confirmations = [trendPass, momentumPass, liquidityPass, volatilityPass, relativeVolumePass, riskPass, gapPass].filter(Boolean).length;
  const hardBlocked = (card.riskScore ?? 101) > 65 || quant != null && quant.liquidity < 30 || change > (market === "KR" ? 25 : 30) || gap != null && gap > (market === "KR" ? 10 : 12) || intraday && session === "outside";
  const sessionStrongPass = market === "KR" ? regularSession : !intraday || session === "regular";
  const confirmed = !hardBlocked && confirmations >= (intraday ? 5 : 4) && liquidityPass && riskPass && sessionStrongPass;
  const unverified = quant == null || card.riskScore == null || !sessionVerified || intraday && relativeVolume == null;
  const reasons = [
    `시장 ${market} · ${intraday ? "단타" : "스윙"} profile`,
    `추세 ${quant?.trend == null ? "미확인" : Math.round(quant.trend)} / 기준 ${trendFloor}`,
    `모멘텀 ${quant?.momentum == null ? "미확인" : Math.round(quant.momentum)} / 기준 ${momentumFloor}`,
    `유동성 ${quant?.liquidity == null ? "미확인" : Math.round(quant.liquidity)} / 기준 ${liquidityFloor}`,
    `변동성 적합도 ${quant?.volatility == null ? "미확인" : Math.round(quant.volatility)} / 기준 ${volatilityFloor}`,
    `상대거래량 ${relativeVolume == null ? "미확인" : `${relativeVolume.toFixed(2)}배`}`,
    `연속봉 갭 ${gap == null ? "미확인" : `${gap.toFixed(2)}%`}`,
    `등락 추격위험 ${change.toFixed(2)}%`,
    `세션 ${session}`,
    `확인항목 ${confirmations}/7`,
    "시장 profile은 기존 Quant 신호를 승격하지 않고 확인/강등만 합니다."
  ];
  const warnings = [];
  if (market === "US" && intraday && (session === "premarket" || session === "after-hours")) {
    warnings.push("미국 프리/애프터마켓은 V1에서 호가 깊이 검증이 없어 강한 신호로 승격하지 않습니다.");
  }
  if (!gapPass) warnings.push("갭/가격 불연속 위험이 시장별 허용 범위를 초과했습니다.");
  if (!chasePass) warnings.push("급등락 추격 위험이 시장별 허용 범위를 초과했습니다.");
  return {
    label: market === "KR" ? "국내주식 시장최적화 확인" : "미국주식 시장최적화 확인",
    source: market === "KR" ? "kr-stock-market-profile-v1" : "us-stock-market-profile-v1",
    confirmed: confirmed && chasePass,
    hardBlocked,
    unverified,
    reasons,
    warnings
  };
}
function cryptoEvaluation(input, futures) {
  const { card, candles, strategyMode } = input;
  const indicator = buildScannerIndicatorSnapshot(candles);
  const quant = card.quantScore;
  const intraday = strategyMode === "scalping";
  const spreadLimit = futures ? 0.25 : 0.35;
  const riskLimit = futures ? 45 : 50;
  const liquidityFloor = futures ? 65 : 58;
  const volatilityFloor = intraday ? 55 : 45;
  const relativeVolume = indicator.relativeVolume20;
  const spreadPass = card.spreadPercent != null && card.spreadPercent <= spreadLimit;
  const liquidityPass = quant != null && quant.liquidity >= liquidityFloor;
  const volatilityPass = quant != null && quant.volatility >= volatilityFloor;
  const riskPass = card.riskScore != null && card.riskScore <= riskLimit;
  const volumePass = relativeVolume != null && relativeVolume >= (intraday ? 1 : 0.75);
  const directionPass = futures ? card.direction !== "NEUTRAL" : card.direction === "LONG";
  const trendPass = quant != null && (card.direction === "SHORT" ? quant.trend < 50 : quant.trend > 50);
  const momentumPass = quant != null && (card.direction === "SHORT" ? quant.momentum < 50 : quant.momentum > 50);
  const funding = finite7(input.fundingRate);
  const openInterest = finite7(input.openInterest);
  const derivativesVerified = !futures || funding != null && openInterest != null && openInterest > 0;
  const crowdedFunding = futures && funding != null && (card.direction === "LONG" && funding > 8e-4 || card.direction === "SHORT" && funding < -8e-4 || Math.abs(funding) > 15e-4);
  const confirmations = [spreadPass, liquidityPass, volatilityPass, riskPass, volumePass, directionPass, trendPass, momentumPass].filter(Boolean).length;
  const hardBlocked = !directionPass || (card.riskScore ?? 101) > 65 || card.spreadPercent != null && card.spreadPercent > (futures ? 0.65 : 0.8) || Math.abs(card.changePercent ?? 0) > 30 || crowdedFunding;
  const confirmed = !hardBlocked && confirmations >= (intraday ? 6 : 5) && spreadPass && liquidityPass && riskPass && derivativesVerified;
  const unverified = quant == null || card.spreadPercent == null || card.riskScore == null || relativeVolume == null || !derivativesVerified;
  const reasons = [
    `시장 ${futures ? "코인선물" : "코인현물"} · ${intraday ? "단타" : "스윙"} profile`,
    `방향 ${card.direction}${futures ? " (LONG/SHORT)" : " (현물 LONG only)"}`,
    `스프레드 ${card.spreadPercent == null ? "미확인" : `${card.spreadPercent.toFixed(3)}%`} / 기준 ${spreadLimit}%`,
    `유동성 ${quant?.liquidity == null ? "미확인" : Math.round(quant.liquidity)} / 기준 ${liquidityFloor}`,
    `변동성 적합도 ${quant?.volatility == null ? "미확인" : Math.round(quant.volatility)} / 기준 ${volatilityFloor}`,
    `상대거래량 ${relativeVolume == null ? "미확인" : `${relativeVolume.toFixed(2)}배`}`,
    `리스크 ${card.riskScore == null ? "미확인" : card.riskScore} / 기준 ${riskLimit}`,
    ...futures ? [
      `펀딩비 ${funding == null ? "미확인" : `${(funding * 100).toFixed(4)}%`}`,
      `미결제약정 ${openInterest == null ? "미확인" : openInterest.toFixed(2)}`
    ] : [],
    `확인항목 ${confirmations}/8`,
    "24시간 시장 profile은 세션 가정 없이 공개 시세·캔들·호가만 사용합니다.",
    "시장 profile은 기존 Quant 신호를 승격하지 않고 확인/강등만 합니다."
  ];
  const warnings = [];
  if (!futures && card.direction === "SHORT") warnings.push("코인 현물 SHORT는 금지됩니다.");
  if (crowdedFunding) warnings.push("펀딩 쏠림이 포지션 방향과 겹쳐 추격 위험이 큽니다.");
  if (futures && !derivativesVerified) warnings.push("펀딩비·미결제약정 확인 전에는 선물 강한 신호를 허용하지 않습니다.");
  if (futures) warnings.push("Shadow 승격에는 별도 사용자 레버리지·청산가 검증이 추가로 필요합니다.");
  return {
    label: futures ? "코인선물 시장최적화 확인" : "코인현물 시장최적화 확인",
    source: futures ? "crypto-futures-market-profile-v1" : "crypto-spot-market-profile-v1",
    confirmed,
    hardBlocked,
    unverified,
    reasons,
    warnings
  };
}
function evaluate(input) {
  if (input.profile === "KR_STOCK") return stockEvaluation(input, "KR");
  if (input.profile === "US_STOCK") return stockEvaluation(input, "US");
  if (input.profile === "CRYPTO_SPOT") return cryptoEvaluation(input, false);
  return cryptoEvaluation(input, true);
}
function evidenceLists(evidence) {
  return {
    matched: [...new Set(evidence.filter((item) => item.status === "matched").map((item) => item.label))],
    notMatched: [...new Set(evidence.filter((item) => item.status === "not_matched").map((item) => item.label))],
    unverified: [...new Set(evidence.filter((item) => item.status === "unverified").map((item) => item.label))]
  };
}
function applyScannerMarketProfile(input) {
  const evaluation = evaluate(input);
  const profileEvidence = {
    key: `${PROFILE_KEY}:${input.profile}`,
    label: evaluation.label,
    status: evaluation.unverified ? "unverified" : evaluation.confirmed ? "matched" : "not_matched",
    source: evaluation.source,
    observedAt: input.card.observedAt,
    reasons: evaluation.reasons
  };
  const evidence = [
    ...input.card.evidence.filter((item) => !item.key.startsWith(`${PROFILE_KEY}:`)),
    profileEvidence
  ];
  const lists = evidenceLists(evidence);
  const keepStrong = input.card.strongSignalEligible && evaluation.confirmed && !evaluation.hardBlocked;
  const demote = !evaluation.confirmed || evaluation.hardBlocked || evaluation.unverified;
  const scoreCap = evaluation.hardBlocked ? 64 : demote ? 74 : 100;
  const score = Math.round(clamp3(Math.min(input.card.score, scoreCap)));
  const warnings = [
    ...input.card.warnings,
    ...evaluation.warnings,
    ...demote ? [`${evaluation.label}: 강한 신호 보존 조건 미충족`] : [],
    "시장별 최적화 V1은 수익률 최적값이 아니라 fail-closed 확인 게이트입니다."
  ];
  return {
    ...input.card,
    score,
    strongSignalEligible: keepStrong,
    signalGrade: demote ? demoteStrongGrade(input.card.signalGrade) : input.card.signalGrade,
    signalState: demote && input.card.signalState !== "INVALIDATED" ? "CANDIDATE" : input.card.signalState,
    evidence,
    matched: lists.matched,
    notMatched: lists.notMatched,
    unverified: lists.unverified,
    dataSources: [.../* @__PURE__ */ new Set([...input.card.dataSources, evaluation.source])],
    warnings: [...new Set(warnings)]
  };
}

// src/services/scanner-quant-strategy.service.ts
var SCALPING_LIMITS = Object.freeze({
  strongScore: 78,
  maxRiskScore: 40,
  minLiquidityFactor: 65,
  minVolatilityFactor: 55,
  minDataQualityScore: 85,
  sGradeScore: 90,
  sGradeMaxRiskScore: 30
});
var SWING_LIMITS = Object.freeze({
  strongScore: 74,
  maxRiskScore: 50,
  minLiquidityFactor: 50,
  minVolatilityFactor: 40,
  minDataQualityScore: 80,
  sGradeScore: 88,
  sGradeMaxRiskScore: 35
});
var POSITION_LIMITS = Object.freeze({
  strongScore: 76,
  maxRiskScore: 45,
  minLiquidityFactor: 45,
  minVolatilityFactor: 35,
  minDataQualityScore: 85,
  sGradeScore: 89,
  sGradeMaxRiskScore: 32
});
var SCALPING_WEIGHTS = {
  technical: 16,
  trend: 14,
  momentum: 16,
  volume: 16,
  liquidity: 14,
  volatility: 8,
  marketRegime: 10,
  risk: 6
};
var SWING_WEIGHTS = {
  technical: 14,
  trend: 22,
  momentum: 14,
  volume: 10,
  liquidity: 8,
  volatility: 8,
  marketRegime: 16,
  risk: 8
};
var POSITION_WEIGHTS = {
  technical: 12,
  trend: 28,
  momentum: 10,
  volume: 8,
  liquidity: 6,
  volatility: 7,
  marketRegime: 20,
  risk: 9
};
var DEFAULT_AI_VALIDATION = {
  status: "NOT_RUN",
  provider: null,
  counterEvidence: [],
  missingData: [],
  risks: [],
  explanation: null
};
var NORMALIZED_FACTOR_MIDPOINT = 50;
function clamp4(value, min = 0, max = 100) {
  return Math.min(max, Math.max(min, value));
}
function scoreRelativeVolume(value) {
  if (value == null || !Number.isFinite(value)) return 25;
  if (value < 0.5) return 20;
  if (value < 0.8) return 35;
  if (value < 1.1) return 50;
  if (value < 1.5) return 65;
  if (value < 2) return 78;
  if (value < 3) return 90;
  return 100;
}
function scoreLiquidity(spreadPercent3, tradingValue) {
  let score = tradingValue != null && tradingValue > 0 ? 65 : 30;
  if (spreadPercent3 == null) return score;
  if (spreadPercent3 <= 0.05) score += 35;
  else if (spreadPercent3 <= 0.1) score += 28;
  else if (spreadPercent3 <= 0.2) score += 18;
  else if (spreadPercent3 <= 0.4) score += 4;
  else if (spreadPercent3 <= 0.8) score -= 20;
  else score -= 40;
  return clamp4(score);
}
function scoreRisk(riskScore) {
  return riskScore == null ? 35 : clamp4(100 - riskScore);
}
function atrPercent(snapshot, price) {
  return snapshot.atr14 != null && price > 0 ? snapshot.atr14 / price * 100 : null;
}
function scoreScalpingVolatility(snapshot, price) {
  const value = atrPercent(snapshot, price);
  if (value == null) return 30;
  if (value < 0.15) return 45;
  if (value <= 0.4) return 70;
  if (value <= 2.5) return 90;
  if (value <= 4.5) return 75;
  if (value <= 7) return 50;
  return 20;
}
function scoreSwingVolatility(snapshot, price) {
  const value = atrPercent(snapshot, price);
  if (value == null) return 30;
  if (value < 0.5) return 55;
  if (value <= 4) return 90;
  if (value <= 7) return 72;
  if (value <= 12) return 48;
  return 20;
}
function scorePositionVolatility(snapshot, price) {
  const value = atrPercent(snapshot, price);
  if (value == null) return 30;
  if (value < 0.35) return 48;
  if (value <= 3.5) return 90;
  if (value <= 6.5) return 75;
  if (value <= 10) return 50;
  return 20;
}
function trendDirection(snapshot) {
  const fast = snapshot.ema20 ?? snapshot.ema12;
  const slow = snapshot.ema60 ?? snapshot.ema26;
  if (fast == null || slow == null || fast === slow) return 0;
  return fast > slow ? 1 : -1;
}
function waveDirection(snapshot) {
  if (snapshot.waveStructure === "BULLISH") return 1;
  if (snapshot.waveStructure === "BEARISH") return -1;
  return 0;
}
function scalpingFactors(primary, context, input) {
  const close = primary.close ?? input.price;
  let technical = 45;
  if (primary.vwap != null) technical += close >= primary.vwap ? 22 : -18;
  if (primary.support20 != null && close >= primary.support20) technical += 8;
  if (primary.resistance20 != null && close >= primary.resistance20) technical += 15;
  let trend = 45;
  if (primary.ema12 != null && primary.ema26 != null) trend += primary.ema12 > primary.ema26 ? 25 : -20;
  const contextTrend = trendDirection(context);
  if (contextTrend > 0) trend += 20;
  if (contextTrend < 0) trend -= 20;
  const primaryWave = waveDirection(primary);
  if (primaryWave > 0) trend += 8;
  if (primaryWave < 0) trend -= 8;
  let momentum = 45;
  if (primary.macd.histogram != null) momentum += primary.macd.histogram > 0 ? 20 : -18;
  if (primary.rsi14 != null) {
    if (primary.rsi14 >= 45 && primary.rsi14 <= 68) momentum += 20;
    else if (primary.rsi14 > 78) momentum -= 25;
    else if (primary.rsi14 < 30) momentum -= 10;
  }
  if (primary.momentum5 != null) momentum += clamp4(primary.momentum5 * 700, -15, 15);
  let volume = scoreRelativeVolume(primary.relativeVolume20);
  if (primary.tradeIntensityProxy != null) {
    momentum += clamp4(primary.tradeIntensityProxy * 10, -12, 12);
    technical += clamp4(primary.tradeIntensityProxy * 5, -8, 8);
    volume += clamp4(primary.tradeIntensityProxy * 8, -12, 12);
  }
  let marketRegime = 50;
  if (contextTrend > 0) marketRegime += 30;
  if (contextTrend < 0) marketRegime -= 30;
  const contextWave = waveDirection(context);
  if (contextWave > 0) marketRegime += 8;
  if (contextWave < 0) marketRegime -= 8;
  if (context.adx14 != null && context.adx14 >= 20) marketRegime += 12;
  return { technical: clamp4(technical), trend: clamp4(trend), momentum: clamp4(momentum), volume: clamp4(volume), liquidity: scoreLiquidity(input.spreadPercent, input.tradingValue), volatility: scoreScalpingVolatility(primary, input.price), marketRegime: clamp4(marketRegime), risk: scoreRisk(input.riskScore) };
}
function swingFactors(primary, context, input) {
  const close = primary.close ?? input.price;
  let trend = 40;
  if (primary.ema20 != null && primary.ema60 != null) trend += primary.ema20 > primary.ema60 ? 22 : -20;
  if (primary.sma20 != null && primary.sma60 != null) trend += primary.sma20 > primary.sma60 ? 14 : -12;
  if (primary.sma60 != null && primary.sma120 != null) trend += primary.sma60 > primary.sma120 ? 12 : -10;
  if (primary.adx14 != null) trend += primary.adx14 >= 25 ? 12 : primary.adx14 < 15 ? -8 : 0;
  const primaryWave = waveDirection(primary);
  if (primaryWave > 0) trend += 12;
  if (primaryWave < 0) trend -= 12;
  let technical = 45;
  if (primary.resistance20 != null && close > primary.resistance20) technical += 28;
  if (primary.ema20 != null && close >= primary.ema20 * 0.98 && close <= primary.ema20 * 1.04) technical += 14;
  if (primary.support20 != null && close < primary.support20) technical -= 28;
  if (primaryWave > 0) technical += 8;
  if (primaryWave < 0) technical -= 8;
  let momentum = 45;
  if (primary.macd.histogram != null) momentum += primary.macd.histogram > 0 ? 22 : -18;
  if (primary.rsi14 != null) {
    if (primary.rsi14 >= 45 && primary.rsi14 <= 70) momentum += 18;
    else if (primary.rsi14 > 80) momentum -= 22;
    else if (primary.rsi14 < 32) momentum -= 10;
  }
  let volume = scoreRelativeVolume(primary.relativeVolume20) * 0.65 + 35;
  if (primary.volumeTrend20 != null) volume += clamp4(primary.volumeTrend20 * 80, -20, 20);
  let marketRegime = 50;
  const contextTrend = trendDirection(context);
  if (contextTrend > 0) marketRegime += 28;
  if (contextTrend < 0) marketRegime -= 28;
  const contextWave = waveDirection(context);
  if (contextWave > 0) marketRegime += 10;
  if (contextWave < 0) marketRegime -= 10;
  if (context.adx14 != null && context.adx14 >= 20) marketRegime += 15;
  return { technical: clamp4(technical), trend: clamp4(trend), momentum: clamp4(momentum), volume: clamp4(volume), liquidity: scoreLiquidity(input.spreadPercent, input.tradingValue), volatility: scoreSwingVolatility(primary, input.price), marketRegime: clamp4(marketRegime), risk: scoreRisk(input.riskScore) };
}
function positionFactors(primary, context, input) {
  const base = swingFactors(primary, context, input);
  let trend = base.trend;
  if (primary.sma60 != null && primary.sma120 != null) trend += primary.sma60 > primary.sma120 ? 10 : -12;
  const contextTrend = trendDirection(context);
  let marketRegime = base.marketRegime + (contextTrend > 0 ? 8 : contextTrend < 0 ? -8 : 0);
  return {
    ...base,
    trend: clamp4(trend),
    momentum: clamp4(base.momentum * 0.9 + 5),
    volume: clamp4(base.volume * 0.9 + 5),
    volatility: scorePositionVolatility(primary, input.price),
    marketRegime: clamp4(marketRegime)
  };
}
function alignedDirectionalScore(value, direction) {
  return direction === "SHORT" ? 100 - value : value;
}
function weightedScore(factors, weights, direction) {
  const directional = /* @__PURE__ */ new Set(["technical", "trend", "momentum", "marketRegime"]);
  return Math.round(clamp4(Object.keys(weights).reduce((sum, key) => {
    const value = directional.has(key) ? alignedDirectionalScore(factors[key], direction) : factors[key];
    return sum + value * weights[key] / 100;
  }, 0)));
}
function inferDirection(factors, primary, context, allowShort) {
  const longBias = (factors.trend + factors.momentum + factors.marketRegime + factors.technical) / 4;
  const primaryTrend = trendDirection(primary);
  const contextTrend = trendDirection(context);
  if (longBias >= 62 && primaryTrend >= 0 && contextTrend >= 0) return "LONG";
  if (allowShort && longBias <= 42 && primaryTrend <= 0 && contextTrend <= 0) return "SHORT";
  return "NEUTRAL";
}
function limitsFor(mode) {
  if (mode === "scalping") return SCALPING_LIMITS;
  if (mode === "position") return POSITION_LIMITS;
  return SWING_LIMITS;
}
function weightsFor(mode) {
  if (mode === "scalping") return SCALPING_WEIGHTS;
  if (mode === "position") return POSITION_WEIGHTS;
  return SWING_WEIGHTS;
}
function directionAlignedFactor(value, direction) {
  if (direction === "LONG") return value > NORMALIZED_FACTOR_MIDPOINT;
  if (direction === "SHORT") return value < NORMALIZED_FACTOR_MIDPOINT;
  return false;
}
function hasIndependentSignalEvidence(factors, direction) {
  if (direction === "NEUTRAL") return false;
  return directionAlignedFactor(factors.technical, direction) && directionAlignedFactor(factors.trend, direction) && directionAlignedFactor(factors.momentum, direction) && directionAlignedFactor(factors.marketRegime, direction) && factors.volume > NORMALIZED_FACTOR_MIDPOINT;
}
function gradeFor(score, factors, input, aiValidation, direction) {
  const limits = limitsFor(input.mode);
  const sEligible = score >= limits.sGradeScore && hasIndependentSignalEvidence(factors, direction) && input.dataQuality.state === "TRUSTED" && input.dataQuality.strongSignalAllowed && input.dataQuality.score >= 90 && (input.riskScore ?? 101) <= limits.sGradeMaxRiskScore && factors.liquidity >= 70 && factors.volatility >= 60 && alignedDirectionalScore(factors.marketRegime, direction) >= 70 && aiValidation.status === "PASS";
  if (sEligible) return "S";
  if (score >= 78) return "A";
  if (score >= 68) return "B";
  if (score >= 55) return "C";
  return "D";
}
function runScannerQuantStrategy(input) {
  const primary = buildScannerIndicatorSnapshot(input.candles, input.sessionTimeZone ?? "UTC");
  const context = buildScannerIndicatorSnapshot(input.contextCandles, input.sessionTimeZone ?? "UTC");
  const contextMissing = input.contextCandles.length === 0;
  const contextInsufficient = input.contextCandles.length < 60;
  const aiValidation = input.aiValidation ?? DEFAULT_AI_VALIDATION;
  const factors = input.mode === "scalping" ? scalpingFactors(primary, context, input) : input.mode === "position" ? positionFactors(primary, context, input) : swingFactors(primary, context, input);
  const limits = limitsFor(input.mode);
  const direction = inferDirection(factors, primary, context, input.allowShort);
  let score = weightedScore(factors, weightsFor(input.mode), direction);
  if (input.dataQuality.state === "DEGRADED") score = Math.min(score, 74);
  if (input.dataQuality.state === "DATA_UNTRUSTED") score = Math.min(score, 49);
  if (aiValidation.status === "VETO") score = Math.min(score, 49);
  if (aiValidation.status === "PARTIAL") score = Math.min(score, 79);
  if (contextInsufficient) score = Math.min(score, 74);
  const independentSignalEvidence = hasIndependentSignalEvidence(factors, direction);
  const strongSignalEligible = !contextInsufficient && direction !== "NEUTRAL" && independentSignalEvidence && score >= limits.strongScore && input.dataQuality.state !== "DATA_UNTRUSTED" && input.dataQuality.strongSignalAllowed && input.dataQuality.score >= limits.minDataQualityScore && (input.riskScore ?? 101) <= limits.maxRiskScore && factors.liquidity >= limits.minLiquidityFactor && factors.volatility >= limits.minVolatilityFactor && aiValidation.status !== "VETO";
  const grade = gradeFor(score, factors, input, aiValidation, direction);
  const reasons = [
    `전략 ${input.mode}`,
    `기술 ${Math.round(factors.technical)}`,
    `추세 ${Math.round(factors.trend)}`,
    `모멘텀 ${Math.round(factors.momentum)}`,
    `거래량 ${Math.round(factors.volume)}`,
    `유동성 ${Math.round(factors.liquidity)}`,
    `변동성 ${Math.round(factors.volatility)}`,
    `시장국면 ${Math.round(factors.marketRegime)}`,
    `리스크 ${Math.round(factors.risk)}`,
    `확정파동 ${primary.waveStructure}(${primary.confirmedPivotHighs}H/${primary.confirmedPivotLows}L)`,
    `독립근거 ${independentSignalEvidence ? "충족" : "부족"}`,
    ...input.mode === "scalping" && primary.tradeIntensityProxy != null ? [`체결강도 대용지표 ${primary.tradeIntensityProxy.toFixed(2)}`] : []
  ];
  const warnings = [
    ...input.dataQuality.issues.map((issue) => `${issue.code}: ${issue.message}`),
    ...aiValidation.counterEvidence.map((reason) => `AI 반대근거: ${reason}`),
    ...aiValidation.missingData.map((reason) => `AI 데이터부족: ${reason}`),
    ...aiValidation.risks.map((reason) => `AI 위험: ${reason}`),
    ...contextMissing ? ["CONTEXT_TIMEFRAME_EVIDENCE_UNAVAILABLE"] : [],
    ...!contextMissing && contextInsufficient ? ["CONTEXT_TIMEFRAME_HISTORY_INSUFFICIENT"] : []
  ];
  return { mode: input.mode, score, grade, direction, factors, primary, context, strongSignalEligible, reasons, warnings, aiValidation };
}
function scannerContextTimeframe(mode) {
  if (mode === "scalping") return "15m";
  if (mode === "position") return "4H";
  return "60m";
}
function scannerStrategyForTimeframe(timeframe) {
  if (["1m", "3m", "5m", "15m"].includes(timeframe)) return "scalping";
  if (timeframe === "1D") return "position";
  return "swing";
}

// src/services/scanner-quant-hardening.service.ts
var EMPTY_PRICE_PLAN = {
  entryZone: null,
  invalidation: null,
  stopLoss: null,
  targets: [],
  riskReward: null
};
var LIVE_QUALITY_WINDOW = {
  scalping: 240,
  swing: 320,
  position: 400
};
function recentQualityCandles(candles, mode) {
  const limit = LIVE_QUALITY_WINDOW[mode];
  return candles.length > limit ? candles.slice(-limit) : candles;
}
function completenessFromMarketData(card, candleCount, dataQualityScore) {
  let value = dataQualityScore * 0.65;
  value += candleCount >= 60 ? 15 : candleCount >= 30 ? 10 : candleCount >= 20 ? 6 : 0;
  value += card.riskScore != null ? 8 : 0;
  value += card.tradingValue != null && card.tradingValue > 0 ? 7 : 0;
  value += card.listingStatus === "LISTED" ? 5 : 0;
  return Math.round(Math.min(100, Math.max(0, value)));
}
function evidenceLabels(evidence, status) {
  return [...new Set(evidence.filter((item) => item.status === status).map((item) => item.label))];
}
function marketProfileFor(card) {
  if (card.assetClass === "coin_spot") return "CRYPTO_SPOT";
  if (card.assetClass === "coin_futures") return "CRYPTO_FUTURES";
  return card.market === "US" ? "US_STOCK" : "KR_STOCK";
}
function futuresPriceObservations(input, qualityCandles) {
  if (input.card.assetClass !== "coin_futures") return void 0;
  const latest = qualityCandles.at(-1);
  if (!latest || !Number.isFinite(input.card.price) || input.card.price <= 0 || !Number.isFinite(latest.close) || latest.close <= 0) return void 0;
  const provider = input.card.exchange?.trim() || "CRYPTO_FUTURES";
  return [
    {
      provider: `${provider}-ticker`,
      symbol: input.card.symbol,
      price: input.card.price,
      observedAt: input.card.observedAt
    },
    {
      provider: `${provider}-candles`,
      symbol: input.card.symbol,
      price: latest.close,
      observedAt: latest.time
    }
  ];
}
function numberFromReason(reason) {
  if (!reason) return null;
  const match = reason.match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const value = Number(match[0]);
  return Number.isFinite(value) ? value : null;
}
function futuresPublicContext(card) {
  if (card.assetClass !== "coin_futures") return { fundingRate: null, openInterest: null };
  const evidence = card.evidence.find((item) => item.key === "funding-open-interest");
  const fundingPercent = numberFromReason(evidence?.reasons.find((reason) => reason.startsWith("펀딩비 ")));
  const openInterest = numberFromReason(evidence?.reasons.find((reason) => reason.startsWith("미결제약정 ")));
  return {
    fundingRate: fundingPercent == null ? null : fundingPercent / 100,
    openInterest
  };
}
function avgTrueRange(candles, period = 14) {
  if (candles.length < 2) return null;
  const start = Math.max(1, candles.length - period);
  let sum = 0;
  let count = 0;
  for (let index = start; index < candles.length; index += 1) {
    const current = candles[index];
    const previous = candles[index - 1];
    if (!current || !previous || !Number.isFinite(current.high) || !Number.isFinite(current.low) || !Number.isFinite(previous.close)) continue;
    sum += Math.max(current.high - current.low, Math.abs(current.high - previous.close), Math.abs(current.low - previous.close));
    count += 1;
  }
  return count > 0 ? sum / count : null;
}
function rebuildScannerPricePlan(candles, price, direction) {
  if (direction !== "LONG" && direction !== "SHORT") return null;
  if (!(price > 0) || candles.length < 20) return null;
  const recent = candles.slice(-20);
  const support = Math.min(...recent.map((row) => row.low));
  const resistance = Math.max(...recent.map((row) => row.high));
  const atr2 = avgTrueRange(candles);
  if (support <= 0 || resistance <= 0 || atr2 == null || !(atr2 > 0)) return null;
  const digits = price >= 1e3 ? 2 : price >= 1 ? 4 : 8;
  const scale = 10 ** digits;
  const round5 = (value) => Math.round(Math.max(0, value) * scale) / scale;
  const levels = computeScannerPlanLevels({ price, atr: atr2, direction });
  if (!levels) return null;
  const planSide = direction === "LONG" ? { from: round5(Math.max(support, price - atr2 * 0.35)), to: round5(price) } : { from: round5(price), to: round5(Math.min(resistance, price + atr2 * 0.35)) };
  return {
    entryZone: planSide,
    invalidation: round5(levels.stopPrice),
    stopLoss: round5(levels.stopPrice),
    targets: [round5(levels.target1), round5(levels.target2)],
    riskReward: Math.round(levels.rewardRisk * 100) / 100
  };
}
function applyScannerQuantHardening(input) {
  const strategyMode = input.strategyMode ?? scannerStrategyForTimeframe(input.timeframe);
  const qualityCandles = recentQualityCandles(input.candles, strategyMode);
  const primaryQuality = evaluateScannerDataQuality({
    symbol: input.card.symbol,
    timeframe: input.timeframe,
    candles: qualityCandles,
    now: input.now,
    providerObservations: futuresPriceObservations(input, qualityCandles),
    marketClosed: input.marketClosed,
    tradingHalt: input.tradingHalt,
    sessionAware: input.sessionAware,
    sessionTimeZone: input.card.market === "US" ? "America/New_York" : "Asia/Seoul"
  });
  const contextMissing = input.contextCandles !== void 0 && input.contextCandles.length === 0;
  const contextCandles = input.contextCandles ?? input.candles;
  const contextTimeframe = input.contextTimeframe ?? scannerContextTimeframe(strategyMode);
  const contextQuality = !contextMissing && input.contextCandles !== void 0 && input.contextCandles !== input.candles ? evaluateScannerDataQuality({
    symbol: input.card.symbol,
    timeframe: contextTimeframe,
    candles: recentQualityCandles(contextCandles, strategyMode),
    now: input.now,
    sessionAware: input.sessionAware,
    sessionTimeZone: input.card.market === "US" ? "America/New_York" : "Asia/Seoul"
  }) : null;
  const contextInsufficient = input.contextCandles !== void 0 && !contextMissing && contextCandles.length < 60;
  const contextRestricted = contextMissing || contextInsufficient || contextQuality != null && !contextQuality.strongSignalAllowed;
  const contextInvalid = contextQuality?.state === "DATA_UNTRUSTED";
  const quality = {
    ...primaryQuality,
    state: contextInvalid ? "DATA_UNTRUSTED" : contextRestricted && primaryQuality.state === "TRUSTED" ? "DEGRADED" : primaryQuality.state,
    score: Math.min(primaryQuality.score, contextQuality?.score ?? primaryQuality.score),
    strongSignalAllowed: !contextRestricted && primaryQuality.strongSignalAllowed,
    issues: [
      ...primaryQuality.issues,
      ...contextQuality?.issues.map((issue) => ({
        ...issue,
        message: `상위 시간봉 ${contextTimeframe}: ${issue.message}`
      })) ?? [],
      ...contextMissing ? [{
        code: "MISSING_CANDLE",
        severity: "warning",
        message: "상위 시간봉 자료가 없어 강신호와 진입 계획을 차단했습니다."
      }] : [],
      ...contextInsufficient ? [{
        code: "MISSING_CANDLE",
        severity: "warning",
        message: "상위 시간봉 EMA60 확인에 필요한 60개 봉이 없어 강신호와 진입 계획을 차단했습니다."
      }] : []
    ]
  };
  const quant = runScannerQuantStrategy({
    sessionTimeZone: input.card.assetClass === "stock" ? input.card.market === "US" ? "America/New_York" : "Asia/Seoul" : "UTC",
    mode: strategyMode,
    timeframe: input.timeframe,
    candles: input.candles,
    // Invalid higher-timeframe facts must not affect technical direction or
    // rank as if they were valid. The quant core never substitutes primary bars.
    contextCandles: contextInvalid ? [] : contextCandles,
    price: input.card.price,
    tradingValue: input.card.tradingValue,
    spreadPercent: input.card.spreadPercent,
    riskScore: input.card.riskScore,
    dataQuality: quality,
    allowShort: input.allowShort ?? input.card.assetClass === "coin_futures"
  });
  const dataCompleteness = completenessFromMarketData(input.card, qualityCandles.length, quality.score);
  const directionChanged = quant.direction !== input.card.direction;
  const dataTrustedForPlan = !contextMissing && !contextInsufficient && primaryQuality.planAllowed && (contextQuality == null || contextQuality.planAllowed) && quality.state !== "DATA_UNTRUSTED";
  const planPrice = Number.isFinite(input.card.price) && input.card.price > 0 ? input.card.price : qualityCandles.at(-1)?.close ?? 0;
  const rebuiltPlan = directionChanged && dataTrustedForPlan ? rebuildScannerPricePlan(qualityCandles, planPrice, quant.direction) : null;
  const pricePlan2 = !dataTrustedForPlan ? EMPTY_PRICE_PLAN : directionChanged ? rebuiltPlan ?? EMPTY_PRICE_PLAN : input.card.pricePlan;
  const planEligible = dataTrustedForPlan && !directionChanged && pricePlan2.riskReward != null && pricePlan2.riskReward >= 1.5;
  const strongSignalEligible = quality.state !== "DATA_UNTRUSTED" && quant.strongSignalEligible && planEligible && input.card.listingStatus === "LISTED" && dataCompleteness >= 75;
  const dataState = quality.state === "DATA_UNTRUSTED" ? "untrusted" : quality.state === "DEGRADED" || contextRestricted ? input.card.dataState === "complete" ? "partial" : input.card.dataState : input.card.dataState;
  const confidence = Math.round(Math.min(
    100,
    Math.max(0, quant.score),
    quality.score,
    dataCompleteness
  ));
  const warnings = [
    ...input.card.warnings,
    ...quant.warnings,
    ...contextMissing ? ["CONTEXT_TIMEFRAME_EVIDENCE_UNAVAILABLE"] : [],
    ...contextInsufficient ? ["CONTEXT_TIMEFRAME_HISTORY_INSUFFICIENT"] : [],
    ...contextQuality?.issues.length ? ["CONTEXT_TIMEFRAME_EVIDENCE_REJECTED"] : [],
    ...directionChanged ? [rebuiltPlan ? "Quant 방향이 기존 후보와 달라 새 방향 기준으로 진입·손절·목표를 다시 계산했습니다." : "Quant 방향이 기존 후보 방향과 달라 기존 진입·손절·목표 가격을 폐기했습니다."] : [],
    ...quality.state === "DATA_UNTRUSTED" ? ["DATA_UNTRUSTED: 승인·실행 호환 가격정보를 폐기했습니다."] : []
  ];
  const evidence = [
    ...input.card.evidence,
    {
      key: `quant-${strategyMode}`,
      label: strategyMode === "scalping" ? "단타 Quant 종합" : strategyMode === "position" ? "중장기 Quant 종합" : "스윙 Quant 종합",
      status: strongSignalEligible ? "matched" : quality.state === "DATA_UNTRUSTED" ? "unverified" : "not_matched",
      source: `scanner-${strategyMode}-engine`,
      observedAt: input.card.observedAt,
      reasons: quant.reasons
    },
    {
      key: "data-quality",
      label: "Data Quality Gate",
      status: quality.state === "TRUSTED" ? "matched" : quality.state === "DEGRADED" ? "not_matched" : "unverified",
      source: "scanner-data-quality-gate",
      observedAt: quality.lastTimestamp,
      reasons: quality.issues.length ? quality.issues.map((issue) => `${issue.code}: ${issue.message}`) : [`최근 ${qualityCandles.length}개 전략 관련 캔들의 timestamp·OHLC·volume·gap·duplicate 검증을 통과했습니다.`]
    },
    ...input.contextCandles !== void 0 ? [{
      key: "context-timeframe",
      label: "상위 시간봉 근거",
      status: contextRestricted ? "unverified" : "matched",
      source: "scanner-context-timeframe",
      observedAt: contextQuality?.lastTimestamp ?? (contextMissing ? null : primaryQuality.lastTimestamp),
      reasons: contextMissing ? ["상위 시간봉 자료를 확보하지 못했습니다. 기본 시간봉으로 대신 검증하지 않습니다."] : contextInsufficient ? ["EMA60 확인에 필요한 상위 시간봉 60개를 확보하지 못했습니다."] : contextQuality?.issues.length ? contextQuality.issues.map((issue) => `${issue.code}: ${issue.message}`) : [`${contextTimeframe} 실제 근거의 timestamp·OHLC·volume·gap·duplicate 검증을 통과했습니다.`]
    }] : []
  ];
  const hardened = {
    ...input.card,
    direction: quant.direction,
    pricePlan: pricePlan2,
    score: quant.score,
    confidence,
    dataCompleteness,
    dataState,
    strongSignalEligible,
    strategyMode,
    signalGrade: contextRestricted && (quant.grade === "S" || quant.grade === "A") ? "B" : quant.grade,
    dataQuality: {
      state: quality.state,
      score: quality.score,
      strongSignalAllowed: quality.strongSignalAllowed,
      issues: quality.issues
    },
    quantScore: quant.factors,
    aiValidation: quant.aiValidation,
    warnings: [...new Set(warnings)],
    evidence,
    matched: evidenceLabels(evidence, "matched"),
    notMatched: evidenceLabels(evidence, "not_matched"),
    unverified: evidenceLabels(evidence, "unverified")
  };
  const futuresContext = futuresPublicContext(hardened);
  return applyScannerMarketProfile({
    card: hardened,
    profile: marketProfileFor(hardened),
    candles: input.candles,
    strategyMode,
    fundingRate: futuresContext.fundingRate,
    openInterest: futuresContext.openInterest
  });
}

// src/services/crypto-signal-scanner.service.ts
var UPBIT_BASE = "https://api.upbit.com";
var BITGET_BASE = "https://api.bitget.com";
var BITGET_PRODUCT_TYPE = "USDT-FUTURES";
var CRYPTO_SCANNER_DEADLINE_MS = 1e4;
var DEADLINE_MS = CRYPTO_SCANNER_DEADLINE_MS;
var ITEM_TIMEOUT_MS = 8e3;
var CONCURRENCY = 8;
function cryptoScanConcurrency() {
  const capacity = Number(processWideProviderAdmission.snapshot().configuredProviderCapacity);
  return Number.isSafeInteger(capacity) && capacity > 0 ? Math.min(CONCURRENCY, capacity) : CONCURRENCY;
}
var CRYPTO_FAILURE_CODE_TOKENS = /\b(?:CRYPTO_[A-Z0-9_]+|UPBIT_[A-Z0-9_]+|BITGET_[A-Z0-9_]+|HTTP_[0-9]{3}|PROVIDER_[A-Z0-9_]+|SCAN_[A-Z0-9_]+|ECONN[A-Z0-9_]*|ETIMEDOUT|ABORT_ERR)\b/gu;
function safeCryptoScanFailureCode(failure) {
  if (failure.reason === "timeout") return "timeout";
  const tokens = failure.message.match(CRYPTO_FAILURE_CODE_TOKENS);
  if (tokens?.length) return [...new Set(tokens)].slice(0, 3).join("|");
  if (/abort/iu.test(failure.message)) return "ABORTED";
  return failure.reason === "invalid_data" ? "INVALID_DATA" : "UNKNOWN";
}
var MAX_BATCH_SIZE = 40;
var CACHE_TTL_MS = 5 * 6e4;
var CryptoPublicRequestGate = class {
  constructor(spacingMs) {
    this.spacingMs = spacingMs;
  }
  nextAt = 0;
  blockedUntil = 0;
  backoff(milliseconds) {
    this.blockedUntil = Math.max(this.blockedUntil, performance.now() + Math.max(0, milliseconds));
  }
  blockedRemainingMs() {
    return Math.max(0, Math.round(this.blockedUntil - performance.now()));
  }
  async run(signal, operation) {
    for (; ; ) {
      if (signal.aborted) throw signal.reason ?? new Error("CRYPTO_PROVIDER_ABORTED");
      const now = performance.now();
      const delay = Math.max(this.nextAt, this.blockedUntil) - now;
      if (delay <= 0) {
        this.nextAt = now + this.spacingMs;
        return operation(now);
      }
      await new Promise((resolve, reject) => {
        const cleanup = () => signal.removeEventListener("abort", abort);
        const timer = setTimeout(() => {
          cleanup();
          resolve();
        }, delay);
        const abort = () => {
          clearTimeout(timer);
          cleanup();
          reject(signal.reason ?? new Error("CRYPTO_PROVIDER_ABORTED"));
        };
        signal.addEventListener("abort", abort, { once: true });
      });
    }
  }
};
var upbitRequestGate = new CryptoPublicRequestGate(120);
var bitgetRequestGate = new CryptoPublicRequestGate(100);
function orderflowImbalanceFromSizes(bidSize, askSize) {
  if (bidSize == null || askSize == null || !Number.isFinite(bidSize) || !Number.isFinite(askSize)) return null;
  if (bidSize < 0 || askSize < 0) return null;
  const total = bidSize + askSize;
  if (!(total > 0)) return null;
  return Math.round((bidSize - askSize) / total * 1e3) / 1e3;
}
function upbitOrderbookImbalance(units) {
  const top = units.slice(0, 5);
  if (!top.length) return null;
  let bid = 0;
  let ask = 0;
  let seen = 0;
  for (const unit of top) {
    const bidSize = unit.bid_size == null ? null : finite8(unit.bid_size);
    const askSize = unit.ask_size == null ? null : finite8(unit.ask_size);
    if (bidSize == null && askSize == null) continue;
    bid += bidSize ?? 0;
    ask += askSize ?? 0;
    seen += 1;
  }
  if (!seen) return null;
  return orderflowImbalanceFromSizes(bid, ask);
}
var CryptoScannerProviderError = class extends Error {
  code = "CRYPTO_SCAN_PROVIDER_ERROR";
  constructor(message) {
    super(message);
    this.name = "CryptoScannerProviderError";
  }
};
function clamp5(value, min = 0, max = 100) {
  return Math.min(max, Math.max(min, value));
}
function round3(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
function finite8(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function text(value) {
  return typeof value === "string" ? value.trim() : "";
}
function average2(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}
function linkedSignal(parent, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("CRYPTO_PROVIDER_TIMEOUT")),
    timeoutMs
  );
  const abort = () => controller.abort(parent?.reason);
  if (parent?.aborted) abort();
  else parent?.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    clear() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", abort);
    }
  };
}
var CRYPTO_RATE_LIMIT_MAX_RETRIES = 2;
async function fetchJson(url, signal, timeoutMs = ITEM_TIMEOUT_MS) {
  const linked = linkedSignal(signal, timeoutMs);
  const gate = new URL(url).origin === UPBIT_BASE ? upbitRequestGate : bitgetRequestGate;
  try {
    for (let attempt = 0; ; attempt += 1) {
      const queuedAt = performance.now();
      const response = await gate.run(linked.signal, () => {
        const waitMs = Math.round(performance.now() - queuedAt);
        if (waitMs > 600) {
          console.log("[crypto-gate] wait", JSON.stringify({
            host: new URL(url).host,
            path: new URL(url).pathname,
            waitMs,
            blockedRemainingMs: gate.blockedRemainingMs()
          }));
        }
        return fetch(url, {
          headers: { Accept: "application/json", "User-Agent": "seungjae-signal-scanner/1.0" },
          signal: linked.signal
        });
      });
      if (response.status === 429) {
        const rawRetry = response.headers.get("Retry-After");
        const retry = rawRetry == null ? Number.NaN : Number(rawRetry);
        const backoffMs = Number.isFinite(retry) && retry >= 0 ? Math.min(retry * 1e3, 3e3) : 2e3;
        const willRetry = attempt < CRYPTO_RATE_LIMIT_MAX_RETRIES && !linked.signal.aborted;
        console.log("[crypto-gate] 429", JSON.stringify({
          host: new URL(url).host,
          path: new URL(url).pathname,
          backoffMs,
          attempt: attempt + 1,
          retry: willRetry
        }));
        gate.backoff(backoffMs);
        if (willRetry) {
          await response.body?.cancel().catch(() => void 0);
          continue;
        }
      }
      if (!response.ok) throw new Error(`HTTP_${response.status}`);
      return await response.json();
    }
  } finally {
    linked.clear();
  }
}
function normalizeCryptoScannerCandles(rows, now, timeframe) {
  const interval = timeframe === "1D" ? 864e5 : timeframe === "4H" ? 144e5 : timeframe === "60m" ? 36e5 : Number.parseInt(timeframe, 10) * 6e4;
  return rows.filter((row) => !Number.isFinite(row.time) || row.time <= 0 || row.time > now || row.time + interval <= now).map((row) => ({ ...row })).sort((left, right) => left.time - right.time);
}
function upbitScannerCandleTimestamp(value) {
  const utc = text(value);
  if (!utc) return Number.NaN;
  return Date.parse(/[zZ]$|[+-]\d{2}:?\d{2}$/.test(utc) ? utc : `${utc}Z`);
}
function spotCandlePath(symbol, timeframe) {
  const market = encodeURIComponent(`KRW-${symbol}`);
  if (timeframe === "1D") return `/v1/candles/days?market=${market}&count=200`;
  const unit = timeframe === "4H" ? 240 : timeframe === "60m" ? 60 : timeframe === "15m" ? 15 : timeframe === "5m" ? 5 : timeframe === "3m" ? 3 : 1;
  return `/v1/candles/minutes/${unit}?market=${market}&count=200`;
}
function bitgetGranularity(timeframe) {
  return timeframe === "60m" ? "1H" : timeframe;
}
var UPBIT_MARKET_CACHE_TTL_MS = 5 * 6e4;
var upbitKrwMarketCache = null;
async function loadUpbitKrwMarkets(signal) {
  if (upbitKrwMarketCache && Date.now() - upbitKrwMarketCache.at <= UPBIT_MARKET_CACHE_TTL_MS) {
    return upbitKrwMarketCache.listed;
  }
  const markets = await fetchJson(`${UPBIT_BASE}/v1/market/all?isDetails=true`, signal, 8e3);
  const listed = markets.map((row) => ({
    market: text(row.market),
    name: text(row.korean_name),
    warning: text(row.market_warning || "NONE") !== "NONE"
  })).filter((row) => row.market.startsWith("KRW-")).map((row) => ({ ...row, symbol: row.market.replace(/^KRW-/, "") }));
  upbitKrwMarketCache = { at: Date.now(), listed };
  return listed;
}
var SPOT_UNIVERSE_CACHE_TTL_MS = 6e4;
var spotUniverseCache = null;
async function defaultSpotUniverse(signal) {
  if (spotUniverseCache && Date.now() - spotUniverseCache.at <= SPOT_UNIVERSE_CACHE_TTL_MS) {
    return spotUniverseCache.universe;
  }
  const listed = await loadUpbitKrwMarkets(signal);
  const chunks = [];
  for (let index = 0; index < listed.length; index += 100) chunks.push(listed.slice(index, index + 100));
  const tickerRows = [];
  let providerErrorCount = 0;
  const chunkResults = await Promise.allSettled(chunks.map((chunk) => fetchJson(
    `${UPBIT_BASE}/v1/ticker?markets=${encodeURIComponent(chunk.map((row) => row.market).join(","))}`,
    signal,
    8e3
  )));
  for (const result3 of chunkResults) {
    if (result3.status === "fulfilled") {
      tickerRows.push(...result3.value);
    } else {
      if (signal?.aborted) throw result3.reason;
      providerErrorCount += 1;
    }
  }
  const names = new Map(listed.map((row) => [row.market, row]));
  const rows = tickerRows.map((row) => {
    const market = text(row.market);
    const meta = names.get(market);
    const price = finite8(row.trade_price);
    if (!meta || price == null || price <= 0) return null;
    return {
      symbol: meta.symbol,
      name: meta.name || meta.symbol,
      price,
      changePercent: (finite8(row.signed_change_rate) ?? 0) * 100,
      volume: finite8(row.acc_trade_volume_24h) ?? 0,
      tradingValue: finite8(row.acc_trade_price_24h) ?? 0,
      bid: null,
      ask: null,
      fundingRate: null,
      openInterest: null,
      timestamp: finite8(row.timestamp),
      warning: meta.warning
    };
  }).filter((row) => row != null).sort((left, right) => right.tradingValue - left.tradingValue || left.symbol.localeCompare(right.symbol));
  if (!rows.length) throw new CryptoScannerProviderError("UPBIT_TICKERS_UNAVAILABLE");
  const universe = { rows, source: "upbit-public", providerErrorCount };
  if (providerErrorCount === 0) {
    spotUniverseCache = { at: Date.now(), universe };
  }
  return universe;
}
var FUTURES_UNIVERSE_CACHE_TTL_MS = 6e4;
var futuresUniverseCache = null;
async function defaultFuturesUniverse(signal) {
  if (futuresUniverseCache && Date.now() - futuresUniverseCache.at <= FUTURES_UNIVERSE_CACHE_TTL_MS) {
    return futuresUniverseCache.universe;
  }
  const payload = await fetchJson(
    `${BITGET_BASE}/api/v2/mix/market/tickers?productType=${BITGET_PRODUCT_TYPE}`,
    signal,
    8e3
  );
  if (text(payload.code) !== "00000" || !Array.isArray(payload.data)) {
    throw new CryptoScannerProviderError(`BITGET_${text(payload.code) || "INVALID"}`);
  }
  const newest = /* @__PURE__ */ new Map();
  for (const row of payload.data) {
    const symbol = text(row.symbol).toUpperCase();
    const price = finite8(row.markPrice ?? row.lastPr);
    if (!symbol || price == null || price <= 0) continue;
    const timestamp3 = finite8(row.ts);
    const item = {
      symbol,
      name: symbol,
      price,
      changePercent: (finite8(row.change24h) ?? 0) * 100,
      volume: finite8(row.baseVolume) ?? 0,
      tradingValue: finite8(row.usdtVolume) ?? 0,
      bid: finite8(row.bidPr),
      ask: finite8(row.askPr),
      bidSize: finite8(row.bidSz),
      askSize: finite8(row.askSz),
      fundingRate: finite8(row.fundingRate),
      openInterest: finite8(row.holdingAmount),
      timestamp: timestamp3,
      warning: false
    };
    const previous = newest.get(symbol);
    if (!previous || (timestamp3 ?? 0) >= (previous.timestamp ?? 0)) newest.set(symbol, item);
  }
  const rows = [...newest.values()].sort((left, right) => right.tradingValue - left.tradingValue || left.symbol.localeCompare(right.symbol));
  if (!rows.length) throw new CryptoScannerProviderError("BITGET_TICKERS_UNAVAILABLE");
  const universe = { rows, source: "bitget-public", providerErrorCount: 0 };
  futuresUniverseCache = { at: Date.now(), universe };
  return universe;
}
var SPOT_CANDLE_CACHE_TTL_MS = {
  "1m": 15e3,
  "3m": 2e4,
  "5m": 25e3,
  "15m": 45e3,
  "60m": 9e4,
  "4H": 18e4,
  "1D": 6e5
};
var SPOT_CANDLE_CACHE_MAX = 600;
var spotCandleCache = /* @__PURE__ */ new Map();
function readSpotCandleCache(key, timeframe) {
  const entry = spotCandleCache.get(key);
  if (!entry) return null;
  const ttlExpired = Date.now() - entry.at > SPOT_CANDLE_CACHE_TTL_MS[timeframe];
  if (ttlExpired && !closedBarCacheFresh(entry.at, timeframe)) {
    spotCandleCache.delete(key);
    return null;
  }
  return entry.rows;
}
function writeSpotCandleCache(key, timeframe, rows) {
  if (!rows.length) return;
  if (spotCandleCache.size >= SPOT_CANDLE_CACHE_MAX && !spotCandleCache.has(key)) {
    const oldest = spotCandleCache.keys().next().value;
    if (oldest != null) spotCandleCache.delete(oldest);
  }
  spotCandleCache.set(key, { at: Date.now(), rows });
}
function cryptoCandleCacheDir() {
  const configured = process.env.CRYPTO_CANDLE_CACHE_DIR?.trim();
  return configured ? path2.resolve(configured) : path2.resolve(process.cwd(), "data", "crypto-candle-cache");
}
function cryptoCandleCacheFile(key) {
  return path2.join(cryptoCandleCacheDir(), `${key.replace(/[^0-9A-Za-z_-]/gu, "_")}.json`);
}
async function readCryptoCandleDiskCache(key, timeframe) {
  try {
    const parsed = JSON.parse(await readFile2(cryptoCandleCacheFile(key), "utf8"));
    const savedAt = Number(parsed.savedAt ?? 0);
    if (!Array.isArray(parsed.rows) || parsed.rows.length < 2) return null;
    if (!closedBarCacheFresh(savedAt, timeframe)) return null;
    return parsed.rows;
  } catch {
    return null;
  }
}
async function writeCryptoCandleDiskCache(key, timeframe, rows) {
  if (rows.length < 2) return;
  try {
    await mkdir2(cryptoCandleCacheDir(), { recursive: true });
    await writeFile(cryptoCandleCacheFile(key), JSON.stringify({ savedAt: Date.now(), key, timeframe, rows }), "utf8");
  } catch {
  }
}
var defaultProviders = {
  async getUniverse(market, signal) {
    return market === "spot" ? defaultSpotUniverse(signal) : defaultFuturesUniverse(signal);
  },
  async getCandles(market, symbol, timeframe, signal) {
    if (market === "spot") {
      const cacheKey2 = `spot:${symbol}:${timeframe}`;
      const cachedRows = readSpotCandleCache(cacheKey2, timeframe);
      if (cachedRows) return cachedRows;
      const diskRows = await readCryptoCandleDiskCache(cacheKey2, timeframe);
      if (diskRows) {
        writeSpotCandleCache(cacheKey2, timeframe, diskRows);
        return diskRows;
      }
      const rows = await fetchJson(`${UPBIT_BASE}${spotCandlePath(symbol, timeframe)}`, signal);
      const normalized = normalizeCryptoScannerCandles(rows.map((row) => ({
        // timestamp is the last trade time; the UTC field is the bar's start.
        time: upbitScannerCandleTimestamp(row.candle_date_time_utc),
        open: finite8(row.opening_price) ?? Number.NaN,
        high: finite8(row.high_price) ?? Number.NaN,
        low: finite8(row.low_price) ?? Number.NaN,
        close: finite8(row.trade_price) ?? Number.NaN,
        volume: finite8(row.candle_acc_trade_volume) ?? Number.NaN,
        quoteVolume: finite8(row.candle_acc_trade_price)
      })), Date.now(), timeframe);
      writeSpotCandleCache(`spot:${symbol}:${timeframe}`, timeframe, normalized);
      void writeCryptoCandleDiskCache(`spot:${symbol}:${timeframe}`, timeframe, normalized);
      return normalized;
    }
    const futuresKey = `futures:${symbol}:${timeframe}`;
    const cachedFutures = readSpotCandleCache(futuresKey, timeframe);
    if (cachedFutures) return cachedFutures;
    const diskFutures = await readCryptoCandleDiskCache(futuresKey, timeframe);
    if (diskFutures) {
      writeSpotCandleCache(futuresKey, timeframe, diskFutures);
      return diskFutures;
    }
    const payload = await fetchJson(
      `${BITGET_BASE}/api/v2/mix/market/candles?symbol=${encodeURIComponent(symbol)}&productType=${BITGET_PRODUCT_TYPE}&granularity=${encodeURIComponent(bitgetGranularity(timeframe))}&limit=200`,
      signal
    );
    if (text(payload.code) !== "00000" || !Array.isArray(payload.data)) {
      throw new Error(`BITGET_${text(payload.code) || "INVALID"}`);
    }
    const candles = [];
    for (const raw of payload.data) {
      if (!Array.isArray(raw)) continue;
      candles.push({
        time: finite8(raw[0]) ?? Number.NaN,
        open: finite8(raw[1]) ?? Number.NaN,
        high: finite8(raw[2]) ?? Number.NaN,
        low: finite8(raw[3]) ?? Number.NaN,
        close: finite8(raw[4]) ?? Number.NaN,
        volume: finite8(raw[5]) ?? Number.NaN,
        quoteVolume: finite8(raw[6])
      });
    }
    const normalizedFutures = normalizeCryptoScannerCandles(candles, Date.now(), timeframe);
    writeSpotCandleCache(futuresKey, timeframe, normalizedFutures);
    void writeCryptoCandleDiskCache(futuresKey, timeframe, normalizedFutures);
    return normalizedFutures;
  },
  async getSpread(market, ticker, signal) {
    if (market === "futures") {
      return {
        bid: ticker.bid,
        ask: ticker.ask,
        orderflowImbalance: orderflowImbalanceFromSizes(ticker.bidSize, ticker.askSize)
      };
    }
    const rows = await fetchJson(
      `${UPBIT_BASE}/v1/orderbook?markets=${encodeURIComponent(`KRW-${ticker.symbol}`)}&level=0`,
      signal
    );
    const units = rows[0]?.orderbook_units ?? [];
    const unit = units[0];
    return {
      bid: finite8(unit?.bid_price),
      ask: finite8(unit?.ask_price),
      orderflowImbalance: upbitOrderbookImbalance(units)
    };
  },
  async getSpreads(market, tickers, signal) {
    const spreads = /* @__PURE__ */ new Map();
    if (!tickers.length) return spreads;
    if (market === "futures") {
      for (const ticker of tickers) {
        spreads.set(ticker.symbol, {
          bid: ticker.bid,
          ask: ticker.ask,
          orderflowImbalance: orderflowImbalanceFromSizes(ticker.bidSize, ticker.askSize)
        });
      }
      return spreads;
    }
    const markets = tickers.map((ticker) => `KRW-${ticker.symbol}`).join(",");
    const rows = await fetchJson(
      `${UPBIT_BASE}/v1/orderbook?markets=${encodeURIComponent(markets)}&level=0`,
      signal
    );
    for (const row of rows) {
      const symbol = text(row.market).replace(/^KRW-/, "");
      const units = row.orderbook_units ?? [];
      const unit = units[0];
      if (symbol) {
        spreads.set(symbol, {
          bid: finite8(unit?.bid_price),
          ask: finite8(unit?.ask_price),
          orderflowImbalance: upbitOrderbookImbalance(units)
        });
      }
    }
    return spreads;
  },
  now: Date.now
};
function sma2(values, period) {
  return values.length >= period ? average2(values.slice(-period)) : null;
}
function rsi(values, period = 14) {
  if (values.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let index = values.length - period; index < values.length; index += 1) {
    const difference = values[index] - values[index - 1];
    if (difference >= 0) gain += difference;
    else loss += Math.abs(difference);
  }
  if (loss === 0) return 100;
  const ratio = gain / loss;
  return 100 - 100 / (1 + ratio);
}
function atr(candles, period = 14) {
  if (candles.length < 2) return null;
  const rows = candles.slice(-Math.min(period + 1, candles.length));
  const ranges = [];
  for (let index = 1; index < rows.length; index += 1) {
    const current = rows[index];
    const previous = rows[index - 1];
    ranges.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));
  }
  return average2(ranges);
}
function staleAfter(timeframe) {
  if (timeframe === "1m") return 5 * 6e4;
  if (timeframe === "3m") return 12 * 6e4;
  if (timeframe === "5m") return 20 * 6e4;
  if (timeframe === "15m") return 45 * 6e4;
  if (timeframe === "60m") return 3 * 60 * 6e4;
  if (timeframe === "4H") return 12 * 60 * 6e4;
  return 3 * 24 * 60 * 6e4;
}
function expiry(timeframe, now) {
  const ttl = timeframe === "1m" ? 3 * 6e4 : timeframe === "3m" ? 9 * 6e4 : timeframe === "5m" ? 15 * 6e4 : timeframe === "15m" ? 45 * 6e4 : timeframe === "60m" ? 3 * 60 * 6e4 : timeframe === "4H" ? 12 * 60 * 6e4 : 3 * 24 * 60 * 6e4;
  return new Date(now + ttl).toISOString();
}
function pricePlan(ticker, candles, direction, market) {
  const currentAtr = atr(candles);
  const empty = {
    pricePlan: { entryZone: null, invalidation: null, stopLoss: null, targets: [], riskReward: null },
    volatilityPercent: currentAtr != null && ticker.price > 0 ? round3(currentAtr / ticker.price * 100) : null
  };
  if (currentAtr == null || currentAtr <= 0 || candles.length < 20 || direction === "NEUTRAL") return empty;
  const recent = candles.slice(-20);
  const support = Math.min(...recent.map((row) => row.low));
  const resistance = Math.max(...recent.map((row) => row.high));
  const digits = market === "spot" ? ticker.price >= 1e3 ? 0 : ticker.price >= 1 ? 4 : 8 : ticker.price >= 1 ? 4 : 8;
  const format = (value) => round3(Math.max(0, value), digits);
  const tickerSpreadPercent = ticker.bid != null && ticker.ask != null && ticker.bid > 0 && ticker.ask >= ticker.bid ? (ticker.ask - ticker.bid) / ((ticker.ask + ticker.bid) / 2) * 100 : null;
  const levels = computeScannerPlanLevels({
    price: ticker.price,
    atr: currentAtr,
    direction,
    spreadPercent: tickerSpreadPercent
  });
  if (!levels) return empty;
  if (direction === "LONG") {
    return {
      pricePlan: {
        entryZone: { from: format(Math.max(support, ticker.price - currentAtr * 0.35)), to: format(ticker.price) },
        invalidation: format(levels.stopPrice),
        stopLoss: format(levels.stopPrice),
        targets: [format(levels.target1), format(levels.target2)],
        riskReward: round3(levels.rewardRisk)
      },
      volatilityPercent: round3(currentAtr / ticker.price * 100)
    };
  }
  return {
    pricePlan: {
      entryZone: { from: format(ticker.price), to: format(Math.min(resistance, ticker.price + currentAtr * 0.35)) },
      invalidation: format(levels.stopPrice),
      stopLoss: format(levels.stopPrice),
      targets: [format(levels.target1), format(levels.target2)],
      riskReward: round3(levels.rewardRisk)
    },
    volatilityPercent: round3(currentAtr / ticker.price * 100)
  };
}
function signalId(request, ticker, direction) {
  const digest2 = createHash4("sha256").update([
    request.memberId,
    request.market,
    ticker.symbol,
    direction,
    request.strategyMode ?? scannerStrategyForTimeframe(request.timeframe),
    request.timeframe,
    request.condition
  ].join(":")).digest("hex").slice(0, 24);
  return `signal:${digest2}`;
}
function analyze(request, ticker, candles, spread, now) {
  const closes = candles.map((row) => row.close);
  const latest = candles.at(-1);
  if (!latest || closes.length < 5) return null;
  const ma5 = sma2(closes, 5);
  const ma20 = sma2(closes, 20);
  const currentRsi = rsi(closes);
  const currentAtr = atr(candles);
  const baselineVolume = average2(candles.slice(-21, -1).map((row) => row.volume));
  const volumeRatio = baselineVolume != null && baselineVolume > 0 ? latest.volume / baselineVolume : null;
  const prior = candles.slice(-21, -1);
  const resistance = prior.length ? Math.max(...prior.map((row) => row.high)) : null;
  const support = prior.length ? Math.min(...prior.map((row) => row.low)) : null;
  const breakout = resistance != null && ticker.price >= resistance;
  const supportBreak = support != null && ticker.price <= support;
  const pullbackLong = ma20 != null && ma5 != null && ma5 > ma20 && ticker.price >= ma20 * 0.98 && ticker.price <= ma20 * 1.03;
  const pullbackShort = ma20 != null && ma5 != null && ma5 < ma20 && ticker.price <= ma20 * 1.02 && ticker.price >= ma20 * 0.97;
  const mid = spread.bid != null && spread.ask != null && spread.bid > 0 && spread.ask >= spread.bid ? (spread.bid + spread.ask) / 2 : null;
  const spreadPercent3 = mid != null && spread.ask != null && spread.bid != null ? (spread.ask - spread.bid) / mid * 100 : null;
  const volatilityPercent = currentAtr != null ? currentAtr / ticker.price * 100 : null;
  const stale = now - latest.time > staleAfter(request.timeframe) || ticker.timestamp != null && now - ticker.timestamp > 10 * 6e4;
  let longScore = 35;
  let shortScore = 35;
  const longReasons = [];
  const shortReasons = [];
  if (ma20 != null) {
    if (ticker.price > ma20) {
      longScore += 15;
      longReasons.push("현재가가 20기간 평균 위");
    } else {
      shortScore += 15;
      shortReasons.push("현재가가 20기간 평균 아래");
    }
  }
  if (ma5 != null && ma20 != null) {
    if (ma5 > ma20) {
      longScore += 12;
      longReasons.push("단기 평균이 중기 평균 위");
    } else if (ma5 < ma20) {
      shortScore += 12;
      shortReasons.push("단기 평균이 중기 평균 아래");
    }
  }
  if (currentRsi != null) {
    if (currentRsi >= 45 && currentRsi <= 68) {
      longScore += 8;
      longReasons.push(`RSI ${currentRsi.toFixed(1)} 상승 여유`);
    }
    if (currentRsi <= 35) {
      longScore += 6;
      longReasons.push(`RSI ${currentRsi.toFixed(1)} 과매도 반등 관찰`);
    }
    if (currentRsi >= 72) {
      shortScore += 7;
      shortReasons.push(`RSI ${currentRsi.toFixed(1)} 과열`);
    }
  }
  if (volumeRatio != null && volumeRatio >= 1.3) {
    if (latest.close >= latest.open) {
      longScore += 10;
      longReasons.push(`거래량 ${volumeRatio.toFixed(2)}배 양봉`);
    } else {
      shortScore += 10;
      shortReasons.push(`거래량 ${volumeRatio.toFixed(2)}배 음봉`);
    }
  }
  if (breakout) {
    longScore += 12;
    longReasons.push("20기간 고가 돌파");
  }
  if (supportBreak) {
    shortScore += 12;
    shortReasons.push("20기간 저가 이탈");
  }
  if (ticker.changePercent > 0) longScore += Math.min(6, ticker.changePercent / 2);
  if (ticker.changePercent < 0) shortScore += Math.min(6, Math.abs(ticker.changePercent) / 2);
  if (request.market === "futures" && ticker.fundingRate != null) {
    if (ticker.fundingRate > 6e-4) {
      shortScore += 4;
      shortReasons.push("양(+) 펀딩 과열");
    }
    if (ticker.fundingRate < -6e-4) {
      longScore += 4;
      longReasons.push("음(-) 펀딩 과열");
    }
  }
  const orderflow = spread.orderflowImbalance != null && Number.isFinite(spread.orderflowImbalance) ? spread.orderflowImbalance : null;
  if (orderflow != null) {
    const buyPct = Math.round((orderflow + 1) / 2 * 100);
    if (orderflow >= 0.15) {
      const points = orderflow >= 0.35 ? 10 : 6;
      longScore += points;
      longReasons.push(`호가 매수세 우위 ${buyPct}%(불균형 +${orderflow.toFixed(2)})`);
    } else if (orderflow <= -0.15) {
      const points = orderflow <= -0.35 ? 10 : 6;
      shortScore += points;
      shortReasons.push(`호가 매도세 우위 ${100 - buyPct}%(불균형 ${orderflow.toFixed(2)})`);
    }
  }
  longScore = Math.round(clamp5(longScore));
  shortScore = Math.round(clamp5(shortScore));
  const conditionMatched = request.condition === "volume" ? volumeRatio != null && volumeRatio >= 1.3 : request.condition === "breakout" ? breakout || request.market === "futures" && supportBreak : request.condition === "pullback" ? pullbackLong || request.market === "futures" && pullbackShort : ma5 != null && ma20 != null && ma5 !== ma20;
  let direction = "NEUTRAL";
  if (request.market === "spot") {
    if (longScore >= 70 && conditionMatched) direction = "LONG";
  } else if (conditionMatched) {
    if (longScore >= 70 && longScore - shortScore >= 10) direction = "LONG";
    else if (shortScore >= 70 && shortScore - longScore >= 10) direction = "SHORT";
  }
  let dataCompleteness = 0;
  if (request.market === "spot") {
    dataCompleteness += ticker.price > 0 ? 15 : 0;
    dataCompleteness += candles.length >= 30 ? 30 : Math.min(20, candles.length / 30 * 20);
    dataCompleteness += ticker.volume > 0 && ticker.tradingValue > 0 ? 15 : 0;
    dataCompleteness += !stale ? 15 : 0;
    dataCompleteness += spreadPercent3 != null ? 15 : 0;
    dataCompleteness += conditionMatched ? 10 : 0;
  } else {
    dataCompleteness += ticker.price > 0 ? 10 : 0;
    dataCompleteness += candles.length >= 30 ? 25 : Math.min(18, candles.length / 30 * 18);
    dataCompleteness += ticker.volume > 0 && ticker.tradingValue > 0 ? 10 : 0;
    dataCompleteness += !stale ? 15 : 0;
    dataCompleteness += spreadPercent3 != null ? 10 : 0;
    dataCompleteness += ticker.fundingRate != null ? 10 : 0;
    dataCompleteness += ticker.openInterest != null && ticker.openInterest > 0 ? 10 : 0;
    dataCompleteness += conditionMatched ? 10 : 0;
  }
  dataCompleteness = Math.round(clamp5(dataCompleteness));
  let riskScore = 0;
  if (spreadPercent3 == null) riskScore += 20;
  else if (spreadPercent3 > 0.6) riskScore += 35;
  else if (spreadPercent3 > 0.25) riskScore += 18;
  if (volatilityPercent == null) riskScore += 15;
  else if (volatilityPercent > 6) riskScore += 30;
  else if (volatilityPercent > 3) riskScore += 15;
  if (Math.abs(ticker.changePercent) > 25) riskScore += 30;
  else if (Math.abs(ticker.changePercent) > 12) riskScore += 15;
  if (ticker.warning) riskScore += 45;
  if (stale) riskScore += 30;
  const liquidityFloor = request.market === "spot" ? 1e9 : 5e6;
  if (ticker.tradingValue < liquidityFloor) riskScore += 20;
  if (request.market === "futures" && ticker.fundingRate != null && Math.abs(ticker.fundingRate) > 1e-3) riskScore += 15;
  riskScore = Math.round(clamp5(riskScore));
  const strongest = Math.max(longScore, shortScore);
  let scoreCap = 100;
  if (dataCompleteness < 50) scoreCap = 49;
  else if (dataCompleteness < 65) scoreCap = 59;
  else if (dataCompleteness < 80) scoreCap = 69;
  if (stale) scoreCap = Math.min(scoreCap, 49);
  if (riskScore > 60) scoreCap = Math.min(scoreCap, 64);
  const score = Math.round(Math.min(strongest, scoreCap));
  const scoreGap = Math.abs(longScore - shortScore);
  const confidence = Math.round(Math.min(
    dataCompleteness,
    scoreGap >= 20 ? 90 : scoreGap >= 10 ? 75 : 55,
    stale ? 49 : 100
  ));
  const dataState = stale ? "stale" : candles.length < 20 ? "insufficient" : dataCompleteness < 80 ? "partial" : "complete";
  const observedTimestamp = Math.max(latest.time, ticker.timestamp ?? 0);
  const observedAt = new Date(observedTimestamp).toISOString();
  const conditionLabel = request.condition === "volume" ? "거래량 증가" : request.condition === "breakout" ? "돌파·이탈" : request.condition === "pullback" ? "눌림·반등 실패" : "추세 일치";
  const evidence = [
    {
      key: request.condition,
      label: conditionLabel,
      status: conditionMatched ? "matched" : "not_matched",
      source: "public-candles",
      observedAt,
      reasons: conditionMatched ? ["선택한 기술 조건을 실제 캔들로 확인했습니다."] : ["선택한 기술 조건을 충족하지 않았습니다."]
    },
    {
      key: "volume",
      label: "거래량",
      status: volumeRatio == null ? "unverified" : volumeRatio >= 1.3 ? "matched" : "not_matched",
      source: "public-candles",
      observedAt,
      reasons: [volumeRatio == null ? "평균 거래량을 계산할 봉이 부족합니다." : `최근 평균 대비 ${volumeRatio.toFixed(2)}배`]
    },
    {
      key: "liquidity",
      label: "유동성·거래대금",
      status: ticker.tradingValue > 0 ? "matched" : "unverified",
      source: request.market === "spot" ? "upbit-public-ticker" : "bitget-public-ticker",
      observedAt,
      reasons: [ticker.tradingValue > 0 ? `24시간 거래대금 ${round3(ticker.tradingValue, 2)}` : "거래대금 데이터가 없습니다."]
    },
    {
      key: "spread",
      label: "스프레드",
      status: spreadPercent3 == null ? "unverified" : spreadPercent3 <= 0.25 ? "matched" : "not_matched",
      source: request.market === "spot" ? "upbit-public-orderbook" : "bitget-public-ticker",
      observedAt,
      reasons: [spreadPercent3 == null ? "호가 스프레드를 확인하지 못했습니다." : `스프레드 ${spreadPercent3.toFixed(3)}%`]
    },
    {
      key: "orderflow",
      label: "수급·호가 불균형",
      status: orderflow == null ? "unverified" : Math.abs(orderflow) >= 0.15 ? "matched" : "not_matched",
      source: request.market === "spot" ? "upbit-public-orderbook" : "bitget-public-ticker",
      observedAt,
      reasons: [orderflow == null ? "호가 잔량 불균형을 계산하지 못했습니다." : `매수 잔량 ${Math.round((orderflow + 1) / 2 * 100)}% 대 매도 ${100 - Math.round((orderflow + 1) / 2 * 100)}% (불균형 ${orderflow > 0 ? "+" : ""}${orderflow.toFixed(2)})`]
    },
    {
      key: "risk",
      label: "변동성·추격 위험",
      status: riskScore <= 45 ? "matched" : "not_matched",
      source: "deterministic-risk-policy",
      observedAt,
      reasons: [`위험 점수 ${riskScore}`, volatilityPercent == null ? "ATR 미확인" : `ATR 변동성 ${volatilityPercent.toFixed(2)}%`]
    }
  ];
  if (request.market === "futures") {
    evidence.push({
      key: "funding-open-interest",
      label: "펀딩비·미결제약정",
      status: ticker.fundingRate != null && ticker.openInterest != null ? "matched" : "unverified",
      source: "bitget-public-ticker",
      observedAt,
      reasons: [
        ticker.fundingRate == null ? "펀딩비 미확인" : `펀딩비 ${(ticker.fundingRate * 100).toFixed(4)}%`,
        ticker.openInterest == null ? "미결제약정 미확인" : `미결제약정 ${round3(ticker.openInterest, 2)}`
      ]
    });
  }
  const technicalPlan = pricePlan(ticker, candles, direction, request.market);
  const strongSignalEligible = direction !== "NEUTRAL" && conditionMatched && score >= 75 && confidence >= 70 && dataCompleteness >= 80 && riskScore <= 45 && dataState === "complete" && technicalPlan.pricePlan.riskReward != null && technicalPlan.pricePlan.riskReward >= 1.5;
  const warnings = [];
  if (stale) warnings.push("시세 또는 캔들이 오래됐습니다.");
  if (ticker.warning) warnings.push("업비트 유의 종목입니다.");
  if (Math.abs(ticker.changePercent) > 12) warnings.push("24시간 급변으로 추격 위험이 큽니다.");
  if (spreadPercent3 == null) warnings.push("스프레드 미확인");
  if (request.market === "spot") warnings.push("현물 Scanner에는 숏·레버리지를 적용하지 않습니다.");
  const selectedReasons = direction === "SHORT" ? shortReasons : longReasons;
  return {
    signalId: signalId(request, ticker, direction),
    assetClass: request.market === "spot" ? "coin_spot" : "coin_futures",
    market: request.market === "spot" ? "UPBIT_KRW" : "BITGET_USDT_FUTURES",
    exchange: request.market === "spot" ? "UPBIT" : "BITGET",
    symbol: ticker.symbol,
    name: ticker.name,
    currency: request.market === "spot" ? "KRW" : "USDT",
    assetType: request.market === "spot" ? "CRYPTO_SPOT" : "CRYPTO_FUTURES",
    listingStatus: "LISTED",
    price: ticker.price,
    changePercent: ticker.changePercent,
    direction,
    signalState: strongSignalEligible ? "WATCHING" : "DETECTED",
    score,
    confidence,
    dataCompleteness,
    riskScore,
    riskLevel: riskScore >= 60 ? "HIGH" : riskScore >= 30 ? "MEDIUM" : "LOW",
    liquidity: ticker.tradingValue,
    volume: ticker.volume,
    tradingValue: ticker.tradingValue,
    spreadPercent: spreadPercent3 == null ? null : round3(spreadPercent3, 4),
    orderflowImbalance: orderflow,
    volatilityPercent: technicalPlan.volatilityPercent,
    matched: evidence.filter((item) => item.status === "matched").map((item) => item.label),
    notMatched: evidence.filter((item) => item.status === "not_matched").map((item) => item.label),
    unverified: evidence.filter((item) => item.status === "unverified").map((item) => item.label),
    evidence: evidence.map((item) => item.key === request.condition && selectedReasons.length ? { ...item, reasons: selectedReasons.slice(0, 6) } : item),
    pricePlan: technicalPlan.pricePlan,
    dataState,
    dataSources: request.market === "spot" ? ["upbit-public-market", "upbit-public-ticker", "upbit-public-candles", "upbit-public-orderbook"] : ["bitget-public-ticker", "bitget-public-candles"],
    observedAt,
    expiresAt: expiry(request.timeframe, observedTimestamp),
    strongSignalEligible,
    warnings
  };
}
function cacheKey(request) {
  return [
    request.memberId,
    request.market,
    request.strategyMode ?? scannerStrategyForTimeframe(request.timeframe),
    request.timeframe,
    request.condition,
    request.cursor,
    request.batchSize
  ].join(":");
}
function staleFallback(response, message, now) {
  return {
    ...response,
    requestId: randomUUID(),
    cards: response.cards.map((card) => ({
      ...card,
      score: Math.min(card.score, 49),
      confidence: Math.min(card.confidence, 49),
      dataState: "stale",
      signalState: "INVALIDATED",
      strongSignalEligible: false,
      dataQuality: card.dataQuality ? {
        ...card.dataQuality,
        state: "DATA_UNTRUSTED",
        score: Math.min(card.dataQuality.score, 49),
        strongSignalAllowed: false,
        issues: [
          ...card.dataQuality.issues,
          {
            code: "STALE_TIMESTAMP",
            severity: "blocking",
            message: "공급자 장애로 마지막 정상 결과를 stale fallback으로 사용합니다."
          }
        ]
      } : card.dataQuality,
      warnings: [.../* @__PURE__ */ new Set([...card.warnings, "마지막 정상 결과 fallback"])]
    })),
    alerts: [],
    failures: [{ symbol: "*", reason: "provider_error", message }],
    execution: {
      ...response.execution,
      providerErrorCount: response.execution.providerErrorCount + 1,
      partial: true,
      timedOut: false,
      cancelled: false
    },
    universe: { ...response.universe, partial: true, stale: true, source: "last-good-cache" },
    dataState: "stale",
    message,
    generatedAt: new Date(now).toISOString(),
    orderSubmitted: false,
    exchangeRequestSent: false
  };
}
function createCryptoSignalScannerService(providers = defaultProviders) {
  const lastGood = /* @__PURE__ */ new Map();
  return {
    clearCache() {
      lastGood.clear();
    },
    async scan(request) {
      markScanActivity();
      const startedAt = providers.now();
      const strategyMode = request.strategyMode ?? scannerStrategyForTimeframe(request.timeframe);
      const contextTimeframe = scannerContextTimeframe(strategyMode);
      const key = cacheKey({ ...request, strategyMode });
      let universeMs = 0;
      let spreadMs = 0;
      let filterMs = 0;
      let universe;
      try {
        const universeStartedAt = providers.now();
        universe = await providers.getUniverse(request.market, request.signal);
        universeMs = Math.max(0, providers.now() - universeStartedAt);
      } catch (error) {
        if (request.signal?.aborted) throw error;
        const cached = lastGood.get(key);
        if (cached && providers.now() - cached.at <= CACHE_TTL_MS) {
          return staleFallback(cached.response, "공급자 오류로 마지막 정상 Scanner 결과를 stale 상태로 표시합니다.", providers.now());
        }
        throw error instanceof CryptoScannerProviderError ? error : new CryptoScannerProviderError(error instanceof Error ? error.message : "CRYPTO_UNIVERSE_UNAVAILABLE");
      }
      const requestedBatchSize = Math.floor(request.batchSize) || 24;
      const forwardPublicSpot = request.market === "spot" && request.memberId === "forward-observer-public-only";
      const effectiveMaxBatchSize = forwardPublicSpot ? 5 : MAX_BATCH_SIZE;
      const batchSize = Math.max(5, Math.min(effectiveMaxBatchSize, requestedBatchSize));
      const orderedRows = [...universe.rows].sort((left, right) => left.symbol.localeCompare(right.symbol));
      const rosterId = createHash4("sha256").update(JSON.stringify([
        request.market,
        universe.source,
        orderedRows.map((row) => row.symbol)
      ])).digest("hex");
      const cursor = Math.max(0, Math.min(orderedRows.length, Math.floor(request.cursor) || 0));
      const batch = orderedRows.slice(cursor, cursor + batchSize);
      const nextCursor = cursor + batch.length < universe.rows.length ? cursor + batch.length : null;
      let prefetchedSpreads = null;
      if (providers.getSpreads && batch.length > 0) {
        const spreadStartedAt = providers.now();
        const spreadPrefetch = linkedSignal(request.signal, Math.min(DEADLINE_MS, 2500));
        try {
          prefetchedSpreads = await providers.getSpreads(request.market, batch, spreadPrefetch.signal);
        } catch (error) {
          if (request.signal?.aborted) throw request.signal.reason ?? error;
          prefetchedSpreads = null;
        } finally {
          spreadPrefetch.clear();
          spreadMs = Math.max(0, providers.now() - spreadStartedAt);
        }
      }
      const filterStartedAt = providers.now();
      const learnedNoiseFilter = await loadLearnedSignalFilter(request.market === "spot" ? "SPOT" : "FUTURES").catch(() => null);
      filterMs = Math.max(0, providers.now() - filterStartedAt);
      const prePoolElapsedMs = Math.max(0, providers.now() - startedAt);
      const workDeadlineMs = Math.max(1e3, Math.floor(DEADLINE_MS - prePoolElapsedMs));
      const scanSymbol = async (ticker, _index, signal) => {
        const prefetchedSpread = prefetchedSpreads?.get(ticker.symbol);
        const [candles, contextCandles, spread] = await Promise.all([
          providers.getCandles(request.market, ticker.symbol, request.timeframe, signal),
          request.timeframe === contextTimeframe ? Promise.resolve(null) : providers.getCandles(request.market, ticker.symbol, contextTimeframe, signal).catch(() => []),
          prefetchedSpread ? Promise.resolve(prefetchedSpread) : providers.getSpread(request.market, ticker, signal)
        ]);
        const candidate = analyze(
          { ...request, strategyMode },
          { ...ticker, ...spread },
          candles,
          spread,
          providers.now()
        );
        if (!candidate) return null;
        const hardened = applyScannerQuantHardening({
          card: candidate,
          timeframe: request.timeframe,
          candles,
          contextCandles: contextCandles ?? candles,
          contextTimeframe,
          strategyMode,
          allowShort: request.market === "futures",
          now: providers.now()
        });
        return applyNoiseFilterToCard({
          card: hardened,
          lane: request.market === "spot" ? "SPOT" : "FUTURES",
          timeframe: request.timeframe,
          candles,
          contextCandles: contextCandles?.length ? contextCandles : candles,
          nowMs: providers.now(),
          learnedFilter: learnedNoiseFilter
        });
      };
      let work = await runBoundedWorkPool(
        batch,
        scanSymbol,
        {
          concurrency: cryptoScanConcurrency(),
          deadlineMs: workDeadlineMs,
          itemTimeoutMs: ITEM_TIMEOUT_MS,
          signal: request.signal,
          now: providers.now,
          admission: {
            identity: {
              provider: "crypto-scanner",
              domain: request.market,
              operationClass: "asset-scan"
            }
          }
        }
      );
      if (work.timedOutCount > 0 && !work.deadlineReached && !work.aborted && !request.signal?.aborted) {
        const retryIndexes = work.outcomes.filter((outcome) => outcome.status === "timed_out").map((outcome) => outcome.index);
        const remainingMs = DEADLINE_MS - Math.max(0, providers.now() - startedAt);
        if (retryIndexes.length > 0 && remainingMs > 300) {
          const retryBatch = retryIndexes.map((index) => batch[index]);
          const retryWork = await runBoundedWorkPool(
            retryBatch,
            (ticker, retryIndex, signal) => scanSymbol(ticker, retryIndexes[retryIndex] ?? 0, signal),
            {
              concurrency: cryptoScanConcurrency(),
              deadlineMs: Math.max(1, Math.floor(Math.min(ITEM_TIMEOUT_MS + 500, remainingMs))),
              itemTimeoutMs: ITEM_TIMEOUT_MS,
              signal: request.signal,
              now: providers.now,
              admission: {
                identity: {
                  provider: "crypto-scanner",
                  domain: request.market,
                  operationClass: "asset-scan"
                }
              }
            }
          );
          const recovered = /* @__PURE__ */ new Map();
          for (const outcome of retryWork.outcomes) {
            const originalIndex = retryIndexes[outcome.index];
            if (originalIndex == null || outcome.status !== "fulfilled") continue;
            recovered.set(originalIndex, { ...outcome, index: originalIndex });
          }
          if (recovered.size > 0) {
            const outcomes = work.outcomes.map((outcome) => recovered.get(outcome.index) ?? outcome);
            work = {
              ...work,
              outcomes,
              startedCount: outcomes.length,
              fulfilledCount: outcomes.filter((outcome) => outcome.status === "fulfilled").length,
              rejectedCount: outcomes.filter((outcome) => outcome.status === "rejected").length,
              timedOutCount: outcomes.filter((outcome) => outcome.status === "timed_out").length,
              elapsedMs: work.elapsedMs + retryWork.elapsedMs
            };
          }
        }
      }
      const scanElapsedMs = Math.max(0, providers.now() - startedAt);
      if (scanElapsedMs > 8e3 || work.elapsedMs > 7e3 || work.timedOutCount > 3) {
        console.log("[crypto-scan] scan-phases", JSON.stringify({
          market: request.market,
          timeframe: request.timeframe,
          batch: batch.length,
          scanElapsedMs,
          universeMs,
          spreadMs,
          filterMs,
          poolMs: work.elapsedMs,
          workDeadlineMs,
          started: work.startedCount,
          completed: work.fulfilledCount,
          rejected: work.rejectedCount,
          timeout: work.timedOutCount
        }));
      }
      if (request.signal?.aborted || work.aborted) throw request.signal?.reason ?? new Error("CRYPTO_SCAN_ABORTED");
      const failures = work.outcomes.filter((outcome) => outcome.status !== "fulfilled" || outcome.value == null).map((outcome) => ({
        symbol: batch[outcome.index]?.symbol ?? "UNKNOWN",
        reason: outcome.status === "timed_out" ? "timeout" : outcome.status === "rejected" ? "provider_error" : "invalid_data",
        message: outcome.status === "timed_out" ? `종목별 ${ITEM_TIMEOUT_MS}ms timeout` : outcome.reason instanceof Error ? outcome.reason.message.slice(0, 180) : "유효한 캔들·시세를 만들지 못했습니다."
      }));
      if (failures.length > 0) {
        const codes = failures.slice(0, 8).map((failure) => `${failure.symbol}:${safeCryptoScanFailureCode(failure)}`);
        console.warn(`[SCANNER_FAILURES] market=${request.market} timeframe=${request.timeframe} failed=${failures.length}/${batch.length} ${codes.join(",")}`);
      }
      const evaluatedCards = work.outcomes.filter((outcome) => outcome.status === "fulfilled" && outcome.value != null).map((outcome) => outcome.value).filter((card) => request.minimumScore == null || card.score >= request.minimumScore).filter((card) => request.maximumRiskScore == null || card.riskScore != null && card.riskScore <= request.maximumRiskScore).sort((left, right) => right.score - left.score || right.confidence - left.confidence || right.dataCompleteness - left.dataCompleteness || (right.tradingValue ?? -1) - (left.tradingValue ?? -1) || left.symbol.localeCompare(right.symbol));
      const qualityExcludedCount = evaluatedCards.filter((card) => card.dataQuality?.state === "DATA_UNTRUSTED").length;
      const cards = evaluatedCards.filter((card) => card.dataQuality?.state !== "DATA_UNTRUSTED");
      const lifecycle = applyScannerSignalLifecycle(request.memberId, cards, providers.now());
      const partial = work.deadlineReached || work.startedCount < batch.length || work.rejectedCount > 0 || work.timedOutCount > 0 || universe.providerErrorCount > 0;
      const timedOut = work.deadlineReached || work.timedOutCount > 0;
      if (batch.length > 0 && work.fulfilledCount === 0) {
        const cached = lastGood.get(key);
        if (cached && providers.now() - cached.at <= CACHE_TTL_MS) {
          return staleFallback(cached.response, "모든 종목 분석이 실패해 마지막 정상 결과를 stale 상태로 표시합니다.", providers.now());
        }
        if (!timedOut) throw new CryptoScannerProviderError("CRYPTO_BATCH_UNAVAILABLE");
      }
      const hasUntrusted = lifecycle.cards.some((card) => card.dataQuality?.state === "DATA_UNTRUSTED");
      const response = {
        ok: true,
        requestId: randomUUID(),
        assetClass: request.market === "spot" ? "coin_spot" : "coin_futures",
        market: request.market === "spot" ? "UPBIT_KRW" : "BITGET_USDT_FUTURES",
        timeframe: request.timeframe,
        cards: lifecycle.cards,
        alerts: lifecycle.alerts,
        failures,
        execution: {
          requestedCount: batch.length,
          startedCount: work.startedCount,
          completedCount: work.fulfilledCount,
          excludedCount: Math.max(0, work.fulfilledCount - lifecycle.cards.length),
          insufficientDataCount: qualityExcludedCount,
          providerErrorCount: work.rejectedCount + universe.providerErrorCount,
          timeoutCount: work.timedOutCount,
          partial,
          timedOut,
          cancelled: false,
          duplicate: false,
          elapsedMs: Math.max(work.elapsedMs, providers.now() - startedAt),
          deadlineMs: DEADLINE_MS,
          itemTimeoutMs: ITEM_TIMEOUT_MS,
          maxConcurrency: work.maxConcurrency
        },
        universe: {
          rosterId,
          totalCount: universe.rows.length,
          cursor,
          nextCursor,
          source: universe.source,
          partial: universe.providerErrorCount > 0,
          stale: false,
          listingStatusCoverage: "listed-or-unknown"
        },
        dataState: hasUntrusted ? "untrusted" : partial ? "partial" : "complete",
        message: hasUntrusted ? "Data Quality Gate가 신뢰할 수 없는 코인 데이터를 강한 신호에서 제외했습니다." : partial ? timedOut ? `제한 시간(${Math.round(DEADLINE_MS / 1e3)}초) 안에 ${work.fulfilledCount}/${batch.length}종목만 분석을 마쳤습니다${work.timedOutCount > 0 ? ` · ${work.timedOutCount}종목 보류` : ""}. 확인된 후보만 표시합니다.` : `일부 종목은 시장데이터를 받지 못해 ${work.fulfilledCount}/${batch.length}종목의 확인된 결과만 표시합니다.` : lifecycle.cards.length ? `${work.fulfilledCount}종목 ${strategyMode === "scalping" ? "단타" : "스윙"} 공개 데이터 분석을 완료했습니다.` : "현재 묶음에서 선택 조건을 충족한 결과가 없습니다.",
        generatedAt: new Date(providers.now()).toISOString(),
        orderSubmitted: false,
        exchangeRequestSent: false
      };
      if (work.fulfilledCount > 0) lastGood.set(key, { at: providers.now(), response });
      return response;
    }
  };
}
var CryptoSignalScannerService = createCryptoSignalScannerService();

// src/services/market-price-precision.service.ts
var US_RULE_612_NEW_TICK_COMPLIANCE_AT = Date.UTC(2026, 10, 2);
function bitgetContractPriceTick(pricePlace, priceEndStep) {
  const places = Number(pricePlace);
  const endStep = Number(priceEndStep);
  if (!Number.isInteger(places) || places < 0 || places > 12) return null;
  if (!Number.isFinite(endStep) || endStep <= 0) return null;
  const tick = endStep * 10 ** -places;
  return Number.isFinite(tick) && tick > 0 ? tick : null;
}
function roundPriceToTick(value, tick) {
  if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(tick) || tick <= 0) return null;
  const rounded = Math.round(value / tick) * tick;
  const decimals = tick >= 1 ? 0 : Math.min(12, Math.max(0, Math.ceil(-Math.log10(tick)) + 2));
  const normalized = Number(rounded.toFixed(decimals));
  return Number.isFinite(normalized) && normalized > 0 ? normalized : null;
}

// src/services/scanner-crypto-price-precision.service.ts
var UPBIT_BASE2 = "https://api.upbit.com";
var BITGET_BASE2 = "https://api.bitget.com";
var BITGET_PRODUCT_TYPE2 = "USDT-FUTURES";
var PRECISION_TIMEOUT_MS = 2500;
var PRECISION_CACHE_TTL_MS = 5 * 6e4;
function emptyPricePlan() {
  return { entryZone: null, invalidation: null, stopLoss: null, targets: [], riskReward: null };
}
function finite9(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}
function text2(value) {
  return typeof value === "string" ? value.trim() : "";
}
function linkedSignal2(parent) {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error("CRYPTO_PRECISION_TIMEOUT")),
    PRECISION_TIMEOUT_MS
  );
  const abort = () => controller.abort(parent?.reason);
  parent?.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    clear() {
      clearTimeout(timeout);
      parent?.removeEventListener("abort", abort);
    }
  };
}
async function fetchJson2(fetcher, url, signal) {
  const linked = linkedSignal2(signal);
  try {
    const response = await fetcher(url, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": "seungjae-signal-scanner/1.0" },
      signal: linked.signal
    });
    if (!response.ok) throw new Error(`HTTP_${response.status}`);
    return await response.json();
  } finally {
    linked.clear();
  }
}
function hasPricePlan(card) {
  return card.pricePlan.entryZone != null && card.pricePlan.stopLoss != null && card.pricePlan.invalidation != null && card.pricePlan.targets.length > 0 && card.pricePlan.riskReward != null;
}
function recomputeRiskReward(card, plan) {
  const stop = plan.stopLoss;
  const target = plan.targets[0] ?? null;
  if (stop == null || target == null || !(card.price > 0)) return null;
  if (card.direction === "LONG") {
    const risk = card.price - stop;
    const reward = target - card.price;
    return risk > 0 && reward > 0 ? Math.round(reward / risk * 100) / 100 : null;
  }
  if (card.direction === "SHORT") {
    const risk = stop - card.price;
    const reward = card.price - target;
    return risk > 0 && reward > 0 ? Math.round(reward / risk * 100) / 100 : null;
  }
  return null;
}
function snapPricePlan(card, tick) {
  const plan = card.pricePlan;
  if (!plan.entryZone || plan.stopLoss == null || plan.invalidation == null || plan.targets.length === 0) return null;
  const from = roundPriceToTick(plan.entryZone.from, tick);
  const to = roundPriceToTick(plan.entryZone.to, tick);
  const invalidation = roundPriceToTick(plan.invalidation, tick);
  const stopLoss = roundPriceToTick(plan.stopLoss, tick);
  const targets = plan.targets.map((value) => roundPriceToTick(value, tick)).filter((value) => value != null);
  if (from == null || to == null || invalidation == null || stopLoss == null || targets.length !== plan.targets.length) return null;
  const snapped = {
    entryZone: { from: Math.min(from, to), to: Math.max(from, to) },
    invalidation,
    stopLoss,
    targets,
    riskReward: null
  };
  snapped.riskReward = recomputeRiskReward(card, snapped);
  return snapped.riskReward != null ? snapped : null;
}
function cardWithPrecision(card, tick, source) {
  if (!hasPricePlan(card)) return { card, precisionMissing: false };
  const snapped = tick == null ? null : snapPricePlan(card, tick);
  if (!snapped) {
    return {
      precisionMissing: true,
      card: {
        ...card,
        pricePlan: emptyPricePlan(),
        strongSignalEligible: false,
        signalState: card.signalState === "WATCHING" ? "DETECTED" : card.signalState,
        warnings: [.../* @__PURE__ */ new Set([...card.warnings, "시장 가격 단위 데이터 부족"])]
      }
    };
  }
  return {
    precisionMissing: false,
    card: {
      ...card,
      pricePlan: snapped,
      dataSources: [.../* @__PURE__ */ new Set([...card.dataSources, source])]
    }
  };
}
function symbolKey(market, symbol) {
  return `${market}:${symbol.trim().toUpperCase()}`;
}
function uniqueSymbols(cards) {
  return [...new Set(cards.map((card) => card.symbol.trim().toUpperCase()).filter(Boolean))];
}
function createCryptoPricePrecisionService(fetcher = fetch) {
  const cache = /* @__PURE__ */ new Map();
  let upbitRefreshPromise = null;
  let bitgetRefreshPromise = null;
  const cachedTick = (market, symbol) => {
    const key = symbolKey(market, symbol);
    const row = cache.get(key);
    if (!row) return null;
    if (row.expiresAt <= Date.now()) {
      cache.delete(key);
      return null;
    }
    return row.tick;
  };
  const cacheTick = (market, symbol, tick) => {
    cache.set(symbolKey(market, symbol), { tick, expiresAt: Date.now() + PRECISION_CACHE_TTL_MS });
  };
  const upbitTicks = async (cards, signal) => {
    const symbols = uniqueSymbols(cards);
    let missing = symbols.filter((symbol) => cachedTick("spot", symbol) == null);
    if (missing.length && upbitRefreshPromise) {
      await upbitRefreshPromise;
      missing = symbols.filter((symbol) => cachedTick("spot", symbol) == null);
    }
    if (missing.length) {
      const markets = missing.map((symbol) => `KRW-${symbol}`);
      upbitRefreshPromise = (async () => {
        const rows = await fetchJson2(
          fetcher,
          `${UPBIT_BASE2}/v1/orderbook/instruments?markets=${encodeURIComponent(markets.join(","))}`,
          signal
        );
        for (const row of rows) {
          const market = text2(row.market).toUpperCase();
          const tick = finite9(row.tick_size);
          if (market.startsWith("KRW-") && tick != null) cacheTick("spot", market.replace(/^KRW-/, ""), tick);
        }
      })();
      try {
        await upbitRefreshPromise;
      } finally {
        upbitRefreshPromise = null;
      }
    }
    const ticks = /* @__PURE__ */ new Map();
    for (const symbol of symbols) {
      const tick = cachedTick("spot", symbol);
      if (tick != null) ticks.set(symbol, tick);
    }
    return ticks;
  };
  const bitgetTicks = async (cards, signal) => {
    const symbols = uniqueSymbols(cards);
    let missing = symbols.filter((symbol) => cachedTick("futures", symbol) == null);
    if (missing.length && bitgetRefreshPromise) {
      await bitgetRefreshPromise;
      missing = symbols.filter((symbol) => cachedTick("futures", symbol) == null);
    }
    if (missing.length) {
      bitgetRefreshPromise = (async () => {
        const payload = await fetchJson2(
          fetcher,
          `${BITGET_BASE2}/api/v2/mix/market/contracts?productType=${BITGET_PRODUCT_TYPE2}`,
          signal
        );
        if (text2(payload.code) !== "00000" || !Array.isArray(payload.data)) {
          throw new Error(`BITGET_${text2(payload.code) || "INVALID"}`);
        }
        for (const row of payload.data) {
          const symbol = text2(row.symbol).toUpperCase();
          if (!symbol) continue;
          const tick = bitgetContractPriceTick(row.pricePlace, row.priceEndStep);
          if (tick != null) cacheTick("futures", symbol, tick);
        }
      })();
      try {
        await bitgetRefreshPromise;
      } finally {
        bitgetRefreshPromise = null;
      }
    }
    const ticks = /* @__PURE__ */ new Map();
    for (const symbol of symbols) {
      const tick = cachedTick("futures", symbol);
      if (tick != null) ticks.set(symbol, tick);
    }
    return ticks;
  };
  return {
    async align(market, response, signal) {
      const cardsRequiringPrecision = response.cards.filter(hasPricePlan);
      if (!cardsRequiringPrecision.length) return response;
      let ticks = /* @__PURE__ */ new Map();
      let precisionProviderError = false;
      const alignStartedAt = Date.now();
      let alignError = "";
      try {
        ticks = market === "spot" ? await upbitTicks(cardsRequiringPrecision, signal) : await bitgetTicks(cardsRequiringPrecision, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        precisionProviderError = true;
        alignError = error instanceof Error ? error.message.slice(0, 80) : "UNKNOWN";
      }
      const alignElapsedMs = Date.now() - alignStartedAt;
      if (alignElapsedMs > 1e3) {
        console.log("[precision] slow", JSON.stringify({
          market,
          alignElapsedMs,
          cards: cardsRequiringPrecision.length,
          precisionProviderError,
          alignError
        }));
      }
      const source = market === "spot" ? "upbit-public-orderbook-instruments" : "bitget-public-contracts";
      const alignedCards = response.cards.map((card) => cardWithPrecision(
        card,
        ticks.get(card.symbol.trim().toUpperCase()) ?? null,
        source
      ));
      const cards = alignedCards.map((item) => item.card);
      const missingPrecisionCount = alignedCards.filter((item) => item.precisionMissing).length;
      const precisionIncomplete = precisionProviderError || missingPrecisionCount > 0;
      return {
        ...response,
        cards,
        alerts: precisionIncomplete ? [] : response.alerts,
        execution: {
          ...response.execution,
          providerErrorCount: response.execution.providerErrorCount + (precisionProviderError ? 1 : 0),
          partial: response.execution.partial || precisionIncomplete
        },
        dataState: response.dataState === "complete" && precisionIncomplete ? "partial" : response.dataState,
        message: precisionProviderError ? "시장 가격 단위 공급자 응답이 없어 가격 계획을 비운 상태로 후보를 표시합니다." : missingPrecisionCount > 0 ? `${missingPrecisionCount}개 후보의 시장 가격 단위를 확인하지 못해 해당 가격 계획을 비웠습니다.` : response.message,
        orderSubmitted: false,
        exchangeRequestSent: false
      };
    }
  };
}
var CryptoPricePrecisionService = createCryptoPricePrecisionService();

// src/services/scanner-shadow-ranking-calibration.service.ts
var SHADOW_RANKING_CALIBRATION_TTL_MS = 10 * 6e4;
function scannerShadowQualityBand(score) {
  if (typeof score !== "number" || !Number.isFinite(score)) return null;
  if (score < 20) return "0-19";
  if (score < 40) return "20-39";
  if (score < 60) return "40-59";
  if (score < 80) return "60-79";
  return "80-100";
}
function shadowKstSessionBand(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  const kstMs = ms + 9 * 36e5;
  const hour = Math.floor((kstMs % 864e5 + 864e5) % 864e5 / 36e5);
  if (hour < 6) return "00-06";
  if (hour < 12) return "06-12";
  if (hour < 18) return "12-18";
  return "18-24";
}
function shadowHtfBand(htfScore) {
  if (typeof htfScore !== "number" || !Number.isFinite(htfScore)) return null;
  if (htfScore < 0) return "<0";
  if (htfScore >= 0.5) return ">=0.5";
  return "0-0.49";
}
function shadowVolumeBand(volumeRatio) {
  if (typeof volumeRatio !== "number" || !Number.isFinite(volumeRatio)) return null;
  if (volumeRatio < 0.5) return "<0.5";
  if (volumeRatio < 0.8) return "0.5-0.8";
  if (volumeRatio < 1.2) return "0.8-1.2";
  return ">=1.2";
}

// src/services/scanner-candidate-ranking.service.ts
var DEFAULT_SCANNER_RANKING_WEIGHTS = Object.freeze({
  oosWalkForwardWinRate: 25,
  expectancy: 25,
  profitFactor: 15,
  drawdown: 10,
  regime: 10,
  oosStability: 5,
  sampleConfidence: 5,
  liveSignal: 5
});
var GRADE_ORDER = { S: 5, A: 4, B: 3, C: 2, D: 1 };
function clamp6(value, min = 0, max = 100) {
  return Math.min(max, Math.max(min, value));
}
function round4(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
function finite10(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function percentile(values, value) {
  if (!finite10(value) || !values.length) return 0;
  const ordered = [...values].sort((left, right) => left - right);
  const belowOrEqual = ordered.filter((item) => item <= value).length;
  return round4(belowOrEqual / ordered.length * 100);
}
function scannerCandidateHardFilterReasons(card) {
  const reasons = [];
  if (!Number.isFinite(card.price) || card.price <= 0) reasons.push("비정상 가격");
  if (card.listingStatus !== "LISTED") reasons.push("거래가능 상장 상태 미확인");
  if (["stale", "insufficient", "unavailable", "untrusted"].includes(card.dataState)) reasons.push(`데이터 상태 ${card.dataState}`);
  if (card.dataQuality?.state === "DATA_UNTRUSTED") reasons.push("Data Quality Gate 차단");
  if (card.dataQuality?.issues.some((issue) => issue.severity === "blocking")) reasons.push("차단형 데이터 품질 이슈");
  if (finite10(card.spreadPercent) && card.spreadPercent > (card.assetClass === "stock" ? 1 : 0.8)) reasons.push("과도한 spread");
  if (finite10(card.tradingValue) && card.tradingValue <= 0) reasons.push("거래대금 부족");
  if (finite10(card.volume) && card.volume < 0) reasons.push("비정상 거래량");
  return [...new Set(reasons)];
}
function scannerLearningBucketKey(confidence) {
  if (!finite10(confidence)) return null;
  if (confidence >= 70 && confidence < 75) return "70-74";
  if (confidence >= 75 && confidence < 80) return "75-79";
  if (confidence >= 80 && confidence < 85) return "80-84";
  if (confidence >= 85 && confidence < 1e3) return "85-100";
  return null;
}
function learningAdjustmentFor(card, adjustments) {
  if (!adjustments) return 0;
  const key = scannerLearningBucketKey(card.confidence);
  if (!key) return 0;
  const delta = adjustments[key];
  return finite10(delta) ? delta : 0;
}
function qualityAdjustmentFor(card, adjustments) {
  if (!adjustments) return 0;
  const band = scannerShadowQualityBand(card.signalQuality?.qualityScore);
  if (!band) return 0;
  const delta = adjustments[band];
  return finite10(delta) ? delta : 0;
}
function shadowLaneFor(card) {
  if (card.assetClass === "coin_spot") return "SPOT";
  if (card.assetClass === "coin_futures") return "FUTURES";
  const market = String(card.market ?? "").toUpperCase();
  return market.includes("US") || market.includes("NASDAQ") || market.includes("NYSE") ? "US" : "KR";
}
function contextAdjustmentFor(card, timeframe, adjustments) {
  if (!adjustments) return 0;
  const lane = shadowLaneFor(card);
  let total = 0;
  if (timeframe && card.direction !== "NEUTRAL") {
    const delta = adjustments.timeframeDirection?.[`${lane}:${timeframe}:${card.direction}`];
    if (finite10(delta)) total += delta;
  }
  const observedMs = typeof card.observedAt === "string" ? Date.parse(card.observedAt) : Number.NaN;
  const sessionBand = shadowKstSessionBand(observedMs);
  if (sessionBand) {
    const delta = adjustments.session?.[`${lane}:${sessionBand}`];
    if (finite10(delta)) total += delta;
  }
  const volumeBand = shadowVolumeBand(card.signalQuality?.volumeRatio);
  if (volumeBand) {
    const delta = adjustments.volume?.[`${lane}:${volumeBand}`];
    if (finite10(delta)) total += delta;
  }
  const htfBand = shadowHtfBand(card.signalQuality?.htfScore);
  if (htfBand) {
    let delta;
    const timeframeKey = timeframe ? `${lane}:${timeframe}:${htfBand}` : null;
    if (timeframeKey && adjustments.htfTimeframe && Object.prototype.hasOwnProperty.call(adjustments.htfTimeframe, timeframeKey)) {
      delta = adjustments.htfTimeframe[timeframeKey];
    } else {
      delta = adjustments.htf?.[`${lane}:${htfBand}`];
    }
    if (finite10(delta)) total += delta;
  }
  return total;
}
function metricScore(backtest, weights) {
  const winRate = clamp6(((backtest.oosWinRate ?? 0) + (backtest.walkForwardWinRate ?? backtest.oosWinRate ?? 0)) / 2);
  const expectancy = clamp6(((backtest.expectancyPercent ?? -2) + 2) / 4 * 100);
  const pf = clamp6(((backtest.profitFactor ?? 0) - 0.8) / 1.2 * 100);
  const drawdown = clamp6(100 - Math.abs(backtest.maxDrawdownPercent ?? 100) * 4);
  const regime = clamp6(backtest.regimeScore ?? 0);
  const stability = clamp6(backtest.oosStabilityScore ?? 0);
  const sample = clamp6((backtest.tradeCount ?? 0) / Math.max(1, backtest.minimumTradeCount ?? 40) * 100);
  return round4(
    winRate * weights.oosWalkForwardWinRate / 100 + expectancy * weights.expectancy / 100 + pf * weights.profitFactor / 100 + drawdown * weights.drawdown / 100 + regime * weights.regime / 100 + stability * weights.oosStability / 100 + sample * weights.sampleConfidence / 100
  );
}
function passesMinimumBacktestQuality(summary) {
  if (summary.status !== "verified") return false;
  const minTrades = summary.minimumTradeCount ?? 40;
  return (summary.tradeCount ?? 0) >= minTrades && finite10(summary.expectancyPercent) && summary.expectancyPercent > 0 && finite10(summary.profitFactor) && summary.profitFactor >= 1.05 && finite10(summary.maxDrawdownPercent) && Math.abs(summary.maxDrawdownPercent) <= 25 && finite10(summary.netReturnPercent) && summary.netReturnPercent > 0 && summary.costsIncluded === true && summary.slippageIncluded === true && summary.lookaheadGuarded === true && summary.survivorshipGuarded === true && summary.oos === true && summary.walkForward === true;
}
function gradeCandidate(card, backtest) {
  if (!backtest || !passesMinimumBacktestQuality(backtest)) return "B";
  const risk = card.riskScore ?? 101;
  const trusted = card.dataQuality?.state === "TRUSTED" && card.dataQuality.strongSignalAllowed;
  const actionable = card.direction !== "NEUTRAL" && card.pricePlan.riskReward != null && card.pricePlan.riskReward >= 1.5;
  if (card.strongSignalEligible && trusted && actionable && card.score >= 88 && risk <= 35) return "S";
  if (trusted && actionable && card.score >= 72 && risk <= 50) return "A";
  return "B";
}
function watchReasons(card, backtest) {
  const reasons = [];
  if (!backtest || backtest.status !== "verified") reasons.push("OOS/Walk-forward 검증 데이터 필요");
  else if (!passesMinimumBacktestQuality(backtest)) reasons.push("최소 전략 품질 Gate 미충족");
  if (card.direction === "NEUTRAL") reasons.push("현재 방향성 진입 신호 확인 필요");
  if (card.notMatched.length) reasons.push(...card.notMatched.slice(0, 3));
  if (card.unverified.length) reasons.push(...card.unverified.slice(0, 2).map((item) => `${item} 확인 필요`));
  if (card.pricePlan.entryZone == null) reasons.push("진입 후보가 형성 필요");
  return [...new Set(reasons)].slice(0, 5);
}
function rankScannerCandidates(input) {
  const limit = Math.max(1, Math.min(10, input.limit ?? 10));
  const weights = input.weights ?? DEFAULT_SCANNER_RANKING_WEIGHTS;
  const softMinimumScore = finite10(input.softMinimumScore) ? clamp6(input.softMinimumScore) : null;
  const tradingValues = input.cards.map((card) => card.tradingValue).filter(finite10);
  const momentumValues = input.cards.map((card) => card.quantScore?.momentum).filter(finite10);
  const trendValues = input.cards.map((card) => card.quantScore?.trend).filter(finite10);
  const volumeValues = input.cards.map((card) => card.quantScore?.volume).filter(finite10);
  const volatilityValues = input.cards.map((card) => card.quantScore?.volatility).filter(finite10);
  let hardFilterRejectedCount = 0;
  let backtestMissingCount = 0;
  const ranked = input.cards.flatMap((card) => {
    const hardReasons = scannerCandidateHardFilterReasons(card);
    if (hardReasons.length) {
      hardFilterRejectedCount += 1;
      return [];
    }
    const direction = String(card.action ?? card.direction ?? "").toUpperCase();
    const backtest = input.backtests?.[`${card.symbol}|${direction}`] ?? input.backtests?.[card.symbol];
    if (!backtest || backtest.status !== "verified") backtestMissingCount += 1;
    const relative = {
      tradingValuePercentile: percentile(tradingValues, card.tradingValue),
      momentumPercentile: percentile(momentumValues, card.quantScore?.momentum),
      trendPercentile: percentile(trendValues, card.quantScore?.trend),
      volumePercentile: percentile(volumeValues, card.quantScore?.volume),
      volatilityPercentile: percentile(volatilityValues, card.quantScore?.volatility)
    };
    const relativeScore = round4(Object.values(relative).reduce((sum, value) => sum + value, 0) / 5);
    const backtestScore = backtest?.status === "verified" ? metricScore(backtest, weights) : null;
    const belowPreferencePenalty = softMinimumScore != null && card.score < softMinimumScore ? Math.min(25, (softMinimumScore - card.score) * 0.5) : 0;
    const liveSignalScore = clamp6(card.score - belowPreferencePenalty);
    const baseRankingScore = backtestScore != null ? round4(backtestScore * (100 - weights.liveSignal) / 100 + liveSignalScore * weights.liveSignal / 100) : round4(clamp6(liveSignalScore * 0.8 + relativeScore * 0.2));
    const learningAdjustment = learningAdjustmentFor(card, input.learningScoreAdjustments) + qualityAdjustmentFor(card, input.qualityScoreAdjustments) + contextAdjustmentFor(card, input.timeframe, input.shadowContextAdjustments);
    const rankingScore = clamp6(round4(baseRankingScore + learningAdjustment));
    const signalGrade = gradeCandidate(card, backtest);
    const completion = Math.round(clamp6(card.matched.length / Math.max(1, card.matched.length + card.notMatched.length + card.unverified.length) * 100));
    const ranking = {
      rank: 0,
      score: rankingScore,
      relativeScore,
      relative,
      watchCompletionPercent: signalGrade === "B" ? completion : 100,
      watchReasons: signalGrade === "B" ? watchReasons(card, backtest) : [],
      hardFilterPassed: true,
      hardFilterReasons: [],
      ...learningAdjustment !== 0 ? { learningAdjustment } : {}
    };
    return [{ ...card, signalGrade, backtestQuality: backtest ?? { status: "missing" }, candidateRanking: ranking }];
  });
  const cards = ranked.filter((card) => card.signalGrade === "S" || card.signalGrade === "A" || card.signalGrade === "B").sort((left, right) => GRADE_ORDER[right.signalGrade ?? "B"] - GRADE_ORDER[left.signalGrade ?? "B"] || (right.candidateRanking?.score ?? 0) - (left.candidateRanking?.score ?? 0) || right.score - left.score || right.confidence - left.confidence || left.symbol.localeCompare(right.symbol)).slice(0, limit).map((card, index) => ({
    ...card,
    candidateRanking: card.candidateRanking ? { ...card.candidateRanking, rank: index + 1 } : void 0
  }));
  return {
    cards,
    diagnostics: {
      inputCount: input.cards.length,
      hardFilterPassCount: input.cards.length - hardFilterRejectedCount,
      hardFilterRejectedCount,
      softCandidateCount: ranked.length,
      finalDisplayedCount: cards.length,
      sGradeCount: cards.filter((card) => card.signalGrade === "S").length,
      aGradeCount: cards.filter((card) => card.signalGrade === "A").length,
      bGradeCount: cards.filter((card) => card.signalGrade === "B").length,
      backtestMissingCount
    }
  };
}

// src/services/scanner-market-action.service.ts
function resolveScannerTradeAction(assetClass2, direction) {
  if (direction === "NEUTRAL") return "NONE";
  if (assetClass2 === "coin_futures") return direction === "LONG" ? "LONG" : "SHORT";
  return direction === "LONG" ? "BUY" : "SELL";
}
function isScannerRecommendationDirectionAllowed(assetClass2, direction) {
  if (direction === "NEUTRAL") return false;
  if (assetClass2 === "coin_futures") return direction === "LONG" || direction === "SHORT";
  return direction === "LONG";
}
function withScannerCanonicalActions(response) {
  const cards = response.cards.filter((card) => isScannerRecommendationDirectionAllowed(card.assetClass, card.direction)).map((card) => ({
    ...card,
    action: resolveScannerTradeAction(card.assetClass, card.direction)
  }));
  const alerts = response.alerts.filter((alert) => isScannerRecommendationDirectionAllowed(alert.assetClass, alert.direction)).map((alert) => ({
    ...alert,
    action: resolveScannerTradeAction(alert.assetClass, alert.direction)
  }));
  const removedCardCount = response.cards.length - cards.length;
  return {
    ...response,
    cards,
    alerts,
    execution: {
      ...response.execution,
      excludedCount: response.execution.excludedCount + removedCardCount,
      ...response.execution.finalDisplayedCount === void 0 ? {} : { finalDisplayedCount: cards.length },
      ...response.execution.sGradeCount === void 0 ? {} : { sGradeCount: cards.filter((card) => card.signalGrade === "S").length },
      ...response.execution.aGradeCount === void 0 ? {} : { aGradeCount: cards.filter((card) => card.signalGrade === "A").length },
      ...response.execution.bGradeCount === void 0 ? {} : { bGradeCount: cards.filter((card) => card.signalGrade === "B").length }
    }
  };
}

// src/services/scanner-strategy-profile.service.ts
function freezeProfile(profile) {
  Object.freeze(profile.indicators);
  Object.freeze(profile.indicatorWeights);
  Object.freeze(profile.candlePatterns);
  Object.freeze(profile.chartPatterns);
  Object.freeze(profile.confirmationTimeframes);
  Object.freeze(profile.scannerConditions);
  return Object.freeze(profile);
}
function freezeEvidenceContract(contract) {
  Object.freeze(contract.requiredEvidence);
  Object.freeze(contract.requiredCostComponents);
  return Object.freeze(contract);
}
var VERSION = "signal-profile-v1";
var EVIDENCE_CONTRACT_VERSION = "scanner-profile-evidence-v1";
var CALIBRATION_POLICY = "OOS_CALIBRATION_REQUIRED";
var BASE = {
  SCALP: {
    indicators: ["EMA12", "EMA26", "VWAP", "RSI14", "MACD", "ATR14", "REL_VOLUME_20"],
    indicatorWeights: { trend: 18, momentum: 20, volume: 18, liquidity: 16, volatility: 12, regime: 10, risk: 6 },
    candlePatterns: ["momentum_breakout", "rejection"],
    chartPatterns: ["range_breakout", "pullback"],
    volatilityPolicy: "ATR-normalized intraday expansion with extreme-volatility guard",
    volumePolicy: "relative-volume and trading-value confirmation",
    trendPolicy: "fast EMA/VWAP alignment with higher-timeframe confirmation",
    marketRegimePolicy: "prefer aligned trend; permit mean reversion only in bounded sideways regime",
    liquidityPolicy: "strict spread and trading-value filter",
    riskPolicy: "tight risk budget; Risk Engine remains authoritative",
    scannerConditions: ["trend_alignment", "volume_spike", "breakout", "pullback"]
  },
  SWING: {
    indicators: ["EMA20", "EMA60", "SMA60", "RSI14", "MACD", "ADX14", "ATR14", "REL_VOLUME_20"],
    indicatorWeights: { trend: 25, momentum: 16, volume: 12, liquidity: 8, volatility: 10, regime: 19, risk: 10 },
    candlePatterns: ["breakout_confirmation", "pullback_reversal"],
    chartPatterns: ["trend_continuation", "support_resistance_break"],
    volatilityPolicy: "ATR-normalized swing range with volatility-regime guard",
    volumePolicy: "breakout/pullback volume confirmation",
    trendPolicy: "multi-timeframe medium-trend alignment",
    marketRegimePolicy: "trend/regime agreement required for strong signals",
    liquidityPolicy: "minimum tradability and spread quality",
    riskPolicy: "moderate risk budget; Risk Engine remains authoritative",
    scannerConditions: ["trend_alignment", "volume_spike", "breakout", "pullback"]
  },
  POSITION: {
    indicators: ["EMA20", "EMA60", "SMA60", "SMA120", "RSI14", "MACD", "ADX14", "ATR14", "OBV"],
    indicatorWeights: { trend: 31, momentum: 11, volume: 9, liquidity: 6, volatility: 8, regime: 23, risk: 12 },
    candlePatterns: ["weekly_structure_confirmation", "long_horizon_reversal"],
    chartPatterns: ["major_trend", "base_breakout", "support_resistance_structure"],
    volatilityPolicy: "long-horizon ATR regime; reject unstable volatility transitions",
    volumePolicy: "sustained accumulation/distribution confirmation",
    trendPolicy: "slow-trend and structure alignment across multiple timeframes",
    marketRegimePolicy: "regime stability is required; sideways signals are down-weighted",
    liquidityPolicy: "minimum durable liquidity filter",
    riskPolicy: "position risk budget; Risk Engine remains authoritative",
    scannerConditions: ["trend_alignment", "breakout", "pullback"]
  }
};
var TIMEFRAMES = {
  KR_STOCK: {
    SCALP: { primary: "5m", confirm: ["15m", "60m"] },
    SWING: { primary: "60m", confirm: ["4H", "1D"] },
    POSITION: { primary: "1D", confirm: ["4H", "1D"] }
  },
  US_STOCK: {
    SCALP: { primary: "5m", confirm: ["15m", "60m"] },
    SWING: { primary: "60m", confirm: ["4H", "1D"] },
    POSITION: { primary: "1D", confirm: ["4H", "1D"] }
  },
  CRYPTO_SPOT: {
    SCALP: { primary: "15m", confirm: ["60m"] },
    SWING: { primary: "4H", confirm: ["60m", "1D"] },
    POSITION: { primary: "4H", confirm: ["1D"] }
  },
  CRYPTO_FUTURES: {
    SCALP: { primary: "5m", confirm: ["15m", "60m"] },
    SWING: { primary: "60m", confirm: ["4H"] },
    POSITION: { primary: "4H", confirm: ["1D"] }
  }
};
function marketOverrides(market, horizon) {
  if (market === "KR_STOCK") {
    return {
      liquidityPolicy: horizon === "SCALP" ? "KR trading-value and spread gate with session liquidity awareness" : "KR trading-value and tradability gate",
      scannerConditions: horizon === "SCALP" ? ["volume_spike", "transaction_value", "ma_breakout", "rsi", "macd"] : ["ma_breakout", "volume_spike", "ai_score"]
    };
  }
  if (market === "US_STOCK") {
    return {
      liquidityPolicy: horizon === "SCALP" ? "US spread, dollar-volume and session liquidity gate" : "US dollar-volume and tradability gate",
      scannerConditions: horizon === "SCALP" ? ["volume_spike", "transaction_value", "ma_breakout", "rsi", "macd"] : ["ma_breakout", "volume_spike", "ai_score"]
    };
  }
  if (market === "CRYPTO_FUTURES") {
    return {
      riskPolicy: "futures leverage-aware risk budget; liquidation and Risk Engine guards remain authoritative",
      scannerConditions: horizon === "SCALP" ? ["trend_alignment", "volume_spike", "breakout", "pullback", "williams_atr"] : ["trend_alignment", "volume_spike", "breakout", "pullback"]
    };
  }
  return {
    riskPolicy: "spot no-leverage risk budget; Risk Engine remains authoritative",
    scannerConditions: horizon === "SCALP" ? ["trend_alignment", "volume_spike", "breakout", "pullback", "williams_atr"] : ["trend_alignment", "volume_spike", "breakout", "pullback"]
  };
}
function buildProfile(market, horizon) {
  const tf = TIMEFRAMES[market][horizon];
  const base = BASE[horizon];
  const override = marketOverrides(market, horizon);
  return freezeProfile({
    id: `${market}_${horizon}_V1`,
    version: VERSION,
    market,
    horizon,
    primaryTimeframe: tf.primary,
    confirmationTimeframes: [...tf.confirm],
    indicators: [...base.indicators],
    indicatorWeights: { ...base.indicatorWeights },
    candlePatterns: [...base.candlePatterns],
    chartPatterns: [...base.chartPatterns],
    volatilityPolicy: base.volatilityPolicy,
    volumePolicy: base.volumePolicy,
    trendPolicy: base.trendPolicy,
    marketRegimePolicy: base.marketRegimePolicy,
    liquidityPolicy: override.liquidityPolicy ?? base.liquidityPolicy,
    riskPolicy: override.riskPolicy ?? base.riskPolicy,
    scannerConditions: override.scannerConditions ? [...override.scannerConditions] : [...base.scannerConditions],
    executionAuthority: "NONE"
  });
}
var MARKETS2 = ["KR_STOCK", "US_STOCK", "CRYPTO_SPOT", "CRYPTO_FUTURES"];
var HORIZONS = ["SCALP", "SWING", "POSITION"];
var PROFILES = /* @__PURE__ */ new Map();
for (const market of MARKETS2) {
  for (const horizon of HORIZONS) {
    const profile = buildProfile(market, horizon);
    PROFILES.set(`${market}:${horizon}`, profile);
  }
}
function getScannerStrategyProfile(market, horizon) {
  const profile = PROFILES.get(`${market}:${horizon}`);
  if (!profile) throw new Error(`Unknown scanner strategy profile: ${market}/${horizon}`);
  return profile;
}
function listScannerStrategyProfiles() {
  return Object.freeze([...PROFILES.values()]);
}
function requiredEvidenceFor(market, horizon) {
  const weekly = horizon === "POSITION" ? ["weekly_candles"] : [];
  if (market === "KR_STOCK" || market === "US_STOCK") {
    return ["candles", "quote", "freshness", "liquidity", "session", "listing_status", ...weekly];
  }
  if (market === "CRYPTO_FUTURES") {
    return [
      "candles",
      "mark_price",
      "index_price",
      "freshness",
      "liquidity",
      "funding_rate",
      "open_interest",
      "basis",
      "liquidation_risk",
      ...weekly
    ];
  }
  return ["candles", "quote", "freshness", "liquidity", "spot_market_status", ...weekly];
}
function requiredCostsFor(market) {
  const executionCosts = ["commission", "spread", "slippage", "latency", "liquidity_impact", "partial_fill_impact"];
  if (market === "KR_STOCK" || market === "US_STOCK") return [...executionCosts, "tax"];
  if (market === "CRYPTO_FUTURES") return [...executionCosts, "funding"];
  return executionCosts;
}
function buildEvidenceContract(market, horizon) {
  const strategyProfile = getScannerStrategyProfile(market, horizon);
  return freezeEvidenceContract({
    id: `${market}_${horizon}_EVIDENCE_V1`,
    version: EVIDENCE_CONTRACT_VERSION,
    strategyProfileId: strategyProfile.id,
    market,
    horizon,
    requiredEvidence: requiredEvidenceFor(market, horizon),
    requiredCostComponents: requiredCostsFor(market),
    directionPolicy: market === "CRYPTO_FUTURES" ? "LONG_SHORT" : "LONG_ONLY",
    calibrationPolicy: CALIBRATION_POLICY,
    executionAuthority: "NONE"
  });
}
var EVIDENCE_CONTRACTS = /* @__PURE__ */ new Map();
for (const market of MARKETS2) {
  for (const horizon of HORIZONS) {
    EVIDENCE_CONTRACTS.set(`${market}:${horizon}`, buildEvidenceContract(market, horizon));
  }
}
function scannerModeToHorizon(mode) {
  if (mode === "scalping") return "SCALP";
  if (mode === "swing") return "SWING";
  return "POSITION";
}

// src/services/strategy-promotion.service.ts
import { createHash as createHash5 } from "node:crypto";

// src/services/signal-performance-learning.service.ts
var SIGNAL_PERFORMANCE_EXECUTION_AUTHORITY = "NONE";
var DEFAULT_MINIMUM_SAMPLE_SIZE = 30;
function parseTime(value) {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ISO timestamp: ${value}`);
  return parsed;
}
function validPrice(value) {
  return Number.isFinite(value) && value > 0;
}
function cloneJson2(value) {
  if (value == null) return value;
  return JSON.parse(JSON.stringify(value));
}
function deepFreeze3(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze3(child);
  return value;
}
function createImmutableSignalSnapshot(input) {
  if (!input.signalId.trim()) throw new Error("signalId is required");
  if (!input.symbol.trim()) throw new Error("symbol is required");
  if (!validPrice(input.referencePrice) || !validPrice(input.entryPrice)) throw new Error("referencePrice and entryPrice must be positive");
  if (input.stopLoss != null && !validPrice(input.stopLoss)) throw new Error("stopLoss must be positive");
  if (input.target1 != null && !validPrice(input.target1)) throw new Error("target1 must be positive");
  if (input.target2 != null && !validPrice(input.target2)) throw new Error("target2 must be positive");
  const timestamp3 = parseTime(input.timestamp);
  const dataTimestamp = parseTime(input.dataTimestamp);
  if (dataTimestamp > timestamp3) throw new Error("dataTimestamp cannot be later than signal timestamp (look-ahead guard)");
  const snapshot = {
    ...cloneJson2(input),
    immutable: true,
    executionAuthority: SIGNAL_PERFORMANCE_EXECUTION_AUTHORITY
  };
  return deepFreeze3(snapshot);
}

// src/services/strategy-promotion.service.ts
var STRATEGY_PROMOTION_EXECUTION_AUTHORITY = "NONE";
var COST_STRESS_MULTIPLIERS = [1, 1.25, 1.5, 2];
var STAGE_ORDER = [
  "RESEARCH_DESIGN",
  "HISTORICAL_BACKTEST",
  "OUT_OF_SAMPLE",
  "PURGED_WALK_FORWARD",
  "COST_STRESS",
  "REGIME",
  "FINAL_HOLDOUT",
  "PAPER",
  "SHADOW",
  "RECOMMENDATION_OUTCOMES"
];
var RESEARCH_GATES = STAGE_ORDER.slice(0, 7);
var VALID_SHA = /^[0-9a-f]{40}$/i;
var STRATEGY_PROMOTION_POLICY = Object.freeze({
  version: "STRATEGY_PROMOTION_POLICY_V1",
  stageOrder: STAGE_ORDER,
  researchGates: RESEARCH_GATES,
  costStressMultipliers: COST_STRESS_MULTIPLIERS,
  minimumObservedOutcomeSamples: DEFAULT_MINIMUM_SAMPLE_SIZE,
  thresholdAuthority: "CANONICAL_UPSTREAM_GATE_RESULTS"
});
var REQUIRED_EVIDENCE = Object.freeze({
  RESEARCH_DESIGN: ["immutable identity", "parameter hash", "exact research code SHA"],
  HISTORICAL_BACKTEST: ["lookahead control", "survivorship and delisted-asset handling", "corporate actions", "missing and stale candles", "spread", "commission", "tax", "slippage", "latency", "funding where applicable", "liquidity"],
  OUT_OF_SAMPLE: ["isolated dataset", "trades", "net return after costs", "win rate", "profit factor", "expectancy", "MDD", "Sharpe where valid", "average win/loss", "MFE/MAE"],
  PURGED_WALK_FORWARD: ["purge", "embargo where applicable", "no future leakage", "rolling stability", "positive-window ratio", "worst and median windows", "parameter stability"],
  COST_STRESS: ["baseline", "1.25x", "1.5x", "2x", "commission", "spread", "slippage", "funding where applicable", "latency impact"],
  REGIME: ["bull", "bear", "sideways", "high/low volatility", "high/low liquidity"],
  FINAL_HOLDOUT: ["selection isolation", "no parameter retuning", "no threshold retuning", "no strategy-family retuning"],
  PAPER: ["canonical Paper engine", "trade count", "net return", "expectancy", "profit factor", "MDD", "win rate", "holding time", "MFE/MAE", "cost difference"],
  SHADOW: ["SIMULATED_ONLY", "LIVE_ORDER_ALLOWED=false", "ORDER_SUBMITTED=false", "PRIVATE_TRADING_REQUEST_ALLOWED=false", "paper-shadow fill/price/latency/spread/outcome gaps"],
  RECOMMENDATION_OUTCOMES: ["immutable signal and evidence snapshot", "TP-before-SL or SL-before-TP outcome", "expiry/invalidation", "MFE/MAE", "net hypothetical return"]
});
function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, stableValue(child)])
  );
}
function strategyParameterHash(profile) {
  return createHash5("sha256").update(JSON.stringify(stableValue(profile))).digest("hex");
}
function strategyCandidateId(identity2) {
  const candidateIdentity = {
    schemaVersion: "paper-candidate-identity-v1",
    strategyFamily: identity2.strategyFamily,
    strategyId: identity2.strategyId,
    strategyVersion: identity2.strategyVersion,
    parameterHash: identity2.parameterHash,
    market: identity2.market,
    assetClass: identity2.assetClass,
    symbol: identity2.symbol,
    universe: identity2.universe,
    timeframe: identity2.timeframe,
    strategyHorizon: identity2.strategyHorizon,
    direction: identity2.direction,
    researchCodeSha: identity2.researchCodeSha,
    costPolicyVersion: identity2.costPolicyVersion,
    riskPolicyVersion: identity2.riskPolicyVersion
  };
  const digest2 = createHash5("sha256").update(JSON.stringify(stableValue(candidateIdentity))).digest("hex");
  return `paper-candidate-v1:${digest2}`;
}
function assetClass(market) {
  if (market === "CRYPTO_FUTURES") return "CRYPTO_FUTURES";
  if (market === "CRYPTO_SPOT") return "CRYPTO_SPOT";
  return "STOCK";
}
function directions(market) {
  return market === "CRYPTO_FUTURES" ? ["LONG", "SHORT"] : ["BUY", "SELL"];
}
function identity(profile, direction, sourceSha) {
  return Object.freeze({
    strategyFamily: "CANONICAL_SCANNER_PROFILE",
    strategyId: `${profile.id}_${direction}`,
    strategyVersion: profile.version,
    version: profile.version,
    parameterHash: strategyParameterHash(profile),
    market: profile.market,
    assetClass: assetClass(profile.market),
    symbol: null,
    universe: `${profile.market}_CANONICAL_UNIVERSE`,
    timeframe: profile.primaryTimeframe,
    strategyHorizon: profile.horizon,
    horizon: profile.horizon,
    direction,
    researchCodeSha: sourceSha,
    costPolicyVersion: "BACKTEST_FEES_SLIPPAGE_FUNDING_V1",
    riskPolicyVersion: "CANONICAL_RISK_ENGINE_V1"
  });
}
function emptyStage(stage, observedAt) {
  return {
    stage,
    status: "NOT_STARTED",
    startedAt: null,
    completedAt: null,
    observedAt,
    source: "UNLINKED",
    provider: null,
    sourceSha: null,
    datasetId: null,
    dataRange: null,
    sampleSize: null,
    sampleCount: null,
    tradeCount: null,
    metrics: null,
    gate: `${stage}_EVIDENCE_REQUIRED`,
    gateResult: "EVIDENCE_REQUIRED",
    failureReason: null,
    failureReasons: [],
    provenance: [],
    costAssumptions: stage === "COST_STRESS" ? { requiredMultipliers: COST_STRESS_MULTIPLIERS.join(",") } : null,
    costPolicy: stage === "COST_STRESS" ? { version: "BACKTEST_FEES_SLIPPAGE_FUNDING_V1", requiredMultipliers: COST_STRESS_MULTIPLIERS.join(",") } : null,
    dataQuality: "UNLINKED",
    fetchedAt: null,
    validatedAt: null,
    corporateActionAdjusted: null,
    survivorshipSafe: null,
    pointInTimeSafe: null,
    requiredEvidence: REQUIRED_EVIDENCE[stage]
  };
}
function researchStage(profile, sourceSha, observedAt) {
  const sourceAvailable = VALID_SHA.test(sourceSha);
  return {
    stage: "RESEARCH_DESIGN",
    status: sourceAvailable ? "PASS" : "BLOCKED",
    startedAt: observedAt,
    completedAt: observedAt,
    observedAt,
    source: "scanner-strategy-profile.service.ts",
    provider: "INTERNAL_CANONICAL_REGISTRY",
    sourceSha: sourceAvailable ? sourceSha : null,
    datasetId: null,
    dataRange: null,
    sampleSize: null,
    sampleCount: null,
    tradeCount: null,
    metrics: { profileId: profile.id, profileVersion: profile.version, executionAuthority: "NONE" },
    gate: "IMMUTABLE_PROFILE_AND_EXACT_CODE_SHA",
    gateResult: sourceAvailable ? "PASS" : "BLOCKED",
    failureReason: sourceAvailable ? null : "EXACT_RESEARCH_CODE_SHA_UNAVAILABLE",
    failureReasons: sourceAvailable ? [] : ["EXACT_RESEARCH_CODE_SHA_UNAVAILABLE"],
    provenance: ["canonical scanner strategy profile registry"],
    costAssumptions: null,
    costPolicy: null,
    dataQuality: sourceAvailable ? "VERIFIED" : "INSUFFICIENT",
    fetchedAt: null,
    validatedAt: observedAt,
    corporateActionAdjusted: null,
    survivorshipSafe: null,
    pointInTimeSafe: null,
    requiredEvidence: REQUIRED_EVIDENCE.RESEARCH_DESIGN
  };
}
function mergeEvidence(base, override, observedAt, expectedSourceSha) {
  if (!override) return base;
  const merged = {
    ...base,
    ...override,
    stage: base.stage,
    observedAt: override.observedAt ?? observedAt,
    sampleCount: override.sampleCount ?? override.sampleSize ?? base.sampleCount,
    sampleSize: override.sampleSize ?? override.sampleCount ?? base.sampleSize,
    gateResult: override.gateResult ?? override.status ?? base.gateResult,
    failureReasons: override.failureReasons ? [...override.failureReasons] : override.failureReason ? [override.failureReason] : base.failureReasons,
    provenance: override.provenance ? [...override.provenance] : base.provenance
  };
  return validateLinkedEvidence({
    ...merged,
    completedAt: override.completedAt ?? (merged.status === "RUNNING" || merged.status === "NOT_STARTED" ? null : merged.observedAt),
    validatedAt: override.validatedAt ?? merged.observedAt
  }, expectedSourceSha);
}
function validateLinkedEvidence(stage, expectedSourceSha) {
  if (stage.stage === "RESEARCH_DESIGN" || stage.status !== "PASS") return stage;
  const missing = [
    !VALID_SHA.test(stage.sourceSha ?? "") || stage.sourceSha !== expectedSourceSha ? "EXACT_SOURCE_SHA_REQUIRED" : null,
    !stage.datasetId ? "DATASET_ID_REQUIRED" : null,
    !stage.dataRange ? "DATA_RANGE_REQUIRED" : null,
    !stage.provenance.length ? "PROVENANCE_REQUIRED" : null,
    stage.dataQuality !== "VERIFIED" ? "VERIFIED_DATA_QUALITY_REQUIRED" : null,
    !stage.metrics ? "METRICS_REQUIRED" : null,
    !stage.provider ? "PROVIDER_REQUIRED" : null,
    !stage.startedAt ? "STARTED_AT_REQUIRED" : null,
    !stage.completedAt ? "COMPLETED_AT_REQUIRED" : null,
    !stage.fetchedAt ? "FETCHED_AT_REQUIRED" : null,
    !stage.validatedAt ? "VALIDATED_AT_REQUIRED" : null,
    stage.stage === "HISTORICAL_BACKTEST" && stage.corporateActionAdjusted !== true ? "CORPORATE_ACTION_ADJUSTMENT_REQUIRED" : null,
    stage.stage === "HISTORICAL_BACKTEST" && stage.survivorshipSafe !== true ? "SURVIVORSHIP_SAFETY_REQUIRED" : null,
    ["HISTORICAL_BACKTEST", "OUT_OF_SAMPLE", "PURGED_WALK_FORWARD", "FINAL_HOLDOUT"].includes(stage.stage) && stage.pointInTimeSafe !== true ? "POINT_IN_TIME_SAFETY_REQUIRED" : null,
    stage.stage === "COST_STRESS" && !stage.costPolicy ? "COST_POLICY_REQUIRED" : null
  ].filter((value) => Boolean(value));
  if (!missing.length) return stage;
  return {
    ...stage,
    status: "BLOCKED",
    gateResult: "BLOCKED",
    failureReason: missing.join(","),
    failureReasons: missing
  };
}
function stageMap(stages) {
  return new Map(stages.map((stage) => [stage.stage, stage]));
}
function blockingReason(stage) {
  if (stage.status === "PASS") return null;
  if (stage.status === "NOT_STARTED" || stage.status === "RUNNING") return `${stage.stage}_${stage.status}`;
  return `${stage.stage}_${stage.status}${stage.failureReason ? `:${stage.failureReason}` : ""}`;
}
function costStressComplete(stage) {
  if (stage.status !== "PASS" || !stage.metrics) return false;
  return COST_STRESS_MULTIPLIERS.every((multiplier) => stage.metrics?.[`cost_${multiplier}x`] === true);
}
function promotionState(stages, drift, killState) {
  if (killState === "KILLED") return "KILLED";
  if (killState === "SUSPEND_RECOMMENDED" || drift.classification === "DEGRADED" || drift.classification === "CRITICAL") return "SUSPENDED";
  const byStage = stageMap(stages);
  const research = RESEARCH_GATES.map((key) => byStage.get(key));
  if (research.some((stage) => stage.status === "BLOCKED" || stage.status === "INVALIDATED")) return "BLOCKED_DATA";
  if (research.some((stage) => ["FAIL", "INSUFFICIENT_SAMPLE", "STALE"].includes(stage.status))) return "RESEARCH_HOLD";
  if (!research.every((stage) => stage.status === "PASS") || !costStressComplete(byStage.get("COST_STRESS"))) return "RESEARCH";
  const paper = byStage.get("PAPER");
  const shadow = byStage.get("SHADOW");
  const outcomes = byStage.get("RECOMMENDATION_OUTCOMES");
  if (paper.status !== "PASS") return paper.status === "NOT_STARTED" || paper.status === "RUNNING" ? "PAPER_CANDIDATE" : "RESEARCH_HOLD";
  if (shadow.status === "BLOCKED" || shadow.status === "FAIL" || shadow.status === "INSUFFICIENT_SAMPLE" || shadow.status === "STALE" || shadow.status === "INVALIDATED") return "PAPER_VALIDATED";
  if (shadow.status !== "PASS") return "SHADOW_CANDIDATE";
  if (outcomes.status !== "PASS") return "SHADOW_VALIDATED";
  if (!promotionCandidateEvidenceComplete(outcomes, drift)) return "SHADOW_VALIDATED";
  return "PROMOTION_CANDIDATE";
}
function promotionCandidateEvidenceComplete(outcomes, drift) {
  return drift.status === "MEASURED" && (drift.classification === "HEALTHY" || drift.classification === "WATCH") && outcomes.metrics?.riskGatePassed === true && outcomes.metrics?.dataQualityGatePassed === true && outcomes.metrics?.costStressMaintained === true;
}
function classifyPromotionDrift(stages) {
  const byStage = stageMap(stages);
  const baseline = byStage.get("HISTORICAL_BACKTEST");
  const observed = byStage.get("RECOMMENDATION_OUTCOMES");
  const baselineSamples = baseline?.sampleCount ?? baseline?.sampleSize ?? baseline?.tradeCount ?? null;
  const observedSamples = observed?.sampleCount ?? observed?.sampleSize ?? observed?.tradeCount ?? null;
  const upstreamClassification = observed?.metrics?.driftClassification;
  const driftPolicyVersion = observed?.metrics?.driftPolicyVersion;
  const classification = typeof upstreamClassification === "string" && ["HEALTHY", "WATCH", "DEGRADED", "CRITICAL"].includes(upstreamClassification) ? upstreamClassification : null;
  if (baselineSamples == null || observedSamples == null || observedSamples < STRATEGY_PROMOTION_POLICY.minimumObservedOutcomeSamples || !classification || typeof driftPolicyVersion !== "string" || !driftPolicyVersion.trim()) {
    return {
      classification: null,
      status: "INSUFFICIENT_SAMPLE",
      reason: "LINKED_BASELINE_AND_AT_LEAST_30_OBSERVED_OUTCOMES_REQUIRED",
      baselineSampleSize: baselineSamples,
      observedSampleSize: observedSamples,
      hitRateGap: null,
      expectedValueGap: null,
      autoPromotionAllowed: false
    };
  }
  const baselineHitRate = typeof baseline?.metrics?.hitRate === "number" ? baseline.metrics.hitRate : null;
  const observedHitRate = typeof observed?.metrics?.hitRate === "number" ? observed.metrics.hitRate : null;
  const baselineEv = typeof baseline?.metrics?.expectedValue === "number" ? baseline.metrics.expectedValue : null;
  const observedEv = typeof observed?.metrics?.expectedValue === "number" ? observed.metrics.expectedValue : null;
  const hitRateGap = baselineHitRate == null || observedHitRate == null ? null : observedHitRate - baselineHitRate;
  const expectedValueGap = baselineEv == null || observedEv == null ? null : observedEv - baselineEv;
  return {
    classification,
    status: "MEASURED",
    reason: `UPSTREAM_VERSIONED_DRIFT_POLICY:${driftPolicyVersion}`,
    baselineSampleSize: baselineSamples,
    observedSampleSize: observedSamples,
    hitRateGap,
    expectedValueGap,
    autoPromotionAllowed: false
  };
}
function sourceRegistry() {
  return Object.freeze([
    { id: "CANONICAL_SCANNER_PROFILE", owner: "scanner-strategy-profile.service.ts", status: "AVAILABLE", use: "immutable strategy identity and research design", executionAuthority: "NONE" },
    { id: "BACKTEST_ENGINE", owner: "backtest-engine.service.ts", status: "AVAILABLE", use: "historical, cost-aware and regime evidence after exact identity linkage", executionAuthority: "NONE" },
    { id: "PREDICTION_LAB", owner: "market-prediction-lab", status: "UNLINKED", use: "purged walk-forward and final-holdout artifacts require parameter-hash linkage", executionAuthority: "NONE" },
    { id: "PAPER_JOURNAL", owner: "paper-journal", status: "AVAILABLE", use: "paper evidence after strategy identity linkage", executionAuthority: "NONE" },
    { id: "SIGNAL_PERFORMANCE", owner: "signal-performance-learning.service.ts", status: "AVAILABLE", use: "shadow and recommendation outcomes after strategy identity linkage", executionAuthority: "NONE" },
    { id: "PROFIT_FIRST_SCANNER", owner: "PR #210 clean-port candidate", status: "NOT_ON_MAIN", use: "future scanner evidence source; no evidence accepted until clean-port and exact-head gates pass", executionAuthority: "NONE" }
  ]);
}
function stateCounts(items) {
  const counts = {
    RESEARCH: 0,
    BLOCKED_DATA: 0,
    RESEARCH_HOLD: 0,
    PAPER_CANDIDATE: 0,
    PAPER_VALIDATED: 0,
    SHADOW_CANDIDATE: 0,
    SHADOW_VALIDATED: 0,
    PROMOTION_CANDIDATE: 0,
    SUSPENDED: 0,
    KILLED: 0
  };
  for (const item of items) counts[item.promotionState] += 1;
  return counts;
}
var StrategyPromotionService = class {
  sourceSha;
  now;
  evidence;
  killStates;
  constructor(options = {}) {
    this.sourceSha = String(options.sourceSha ?? process.env.DEPLOY_SHA ?? process.env.GITHUB_SHA ?? "").trim();
    this.now = options.now ?? (() => /* @__PURE__ */ new Date());
    this.evidence = options.evidence ?? {};
    this.killStates = options.killStates ?? {};
  }
  list(filters = {}) {
    const generatedAt = this.now().toISOString();
    const items = listScannerStrategyProfiles().flatMap((profile) => directions(profile.market).map((direction) => {
      const itemIdentity = identity(profile, direction, this.sourceSha || "UNAVAILABLE");
      const overrides = new Map((this.evidence?.[itemIdentity.strategyId] ?? []).map((item) => [item.stage, item]));
      const stages = STAGE_ORDER.map((stage) => mergeEvidence(
        stage === "RESEARCH_DESIGN" ? researchStage(profile, this.sourceSha, generatedAt) : emptyStage(stage, generatedAt),
        overrides.get(stage),
        generatedAt,
        this.sourceSha
      ));
      const drift = classifyPromotionDrift(stages);
      const killState = this.killStates?.[itemIdentity.strategyId] ?? "NONE";
      const currentState = promotionState(stages, drift, killState);
      const blockers = stages.map(blockingReason).filter((item) => Boolean(item));
      if (byCostStressNeedsDetails(stages)) blockers.push("COST_STRESS_1X_1_25X_1_5X_2X_REQUIRED");
      return Object.freeze({
        identity: itemIdentity,
        promotionState: currentState,
        stages: Object.freeze(stages),
        drift,
        killState,
        blockers: Object.freeze(blockers),
        promotionEligible: currentState === "PROMOTION_CANDIDATE",
        evidenceLinked: overrides.size > 0,
        executionAuthority: STRATEGY_PROMOTION_EXECUTION_AUTHORITY,
        liveTradingAuthority: false,
        privateTradingApiCount: 0
      });
    })).filter((item) => (!filters.market || item.identity.market === filters.market) && (!filters.strategyHorizon || item.identity.strategyHorizon === filters.strategyHorizon) && (!filters.direction || item.identity.direction === filters.direction) && (!filters.status || item.promotionState === filters.status));
    const counts = stateCounts(items);
    return {
      generatedAt,
      sourceSha: this.sourceSha || "UNAVAILABLE",
      policyVersion: STRATEGY_PROMOTION_POLICY.version,
      items,
      counts,
      evidenceSources: sourceRegistry(),
      evidenceLinkage: evidenceLinkage(items),
      promotionCandidates: counts.PROMOTION_CANDIDATE,
      executionAuthority: STRATEGY_PROMOTION_EXECUTION_AUTHORITY,
      liveTradingAuthority: false,
      privateTradingApiCount: 0
    };
  }
  get(strategyId) {
    return this.list().items.find((item) => item.identity.strategyId === strategyId) ?? null;
  }
  history(strategyId) {
    const record7 = this.get(strategyId);
    if (!record7) return null;
    const events = record7.stages.filter((stage) => stage.status !== "NOT_STARTED").map((stage) => ({ at: stage.validatedAt ?? stage.observedAt, type: "STAGE_EVALUATED", stage: stage.stage, status: stage.status, source: stage.source, sourceSha: stage.sourceSha }));
    events.push({ at: this.now().toISOString(), type: "PROMOTION_STATE_EVALUATED", stage: "PROMOTION", status: record7.promotionState, source: "strategy-promotion.service.ts", sourceSha: VALID_SHA.test(this.sourceSha) ? this.sourceSha : null });
    return { strategyId, events, executionAuthority: STRATEGY_PROMOTION_EXECUTION_AUTHORITY };
  }
  evidenceFor(strategyId) {
    const record7 = this.get(strategyId);
    if (!record7) return null;
    return {
      strategyId,
      parameterHash: record7.identity.parameterHash,
      stages: record7.stages,
      sources: sourceRegistry(),
      exactIdentityRequired: true,
      inventedMetricsAllowed: false,
      executionAuthority: STRATEGY_PROMOTION_EXECUTION_AUTHORITY
    };
  }
};
function evidenceLinkage(items) {
  const totalStrategyCount = items.length;
  const linkedStrategyCount = items.filter((item) => item.evidenceLinked).length;
  if (totalStrategyCount > 0 && linkedStrategyCount === 0) {
    return {
      status: "MISSING",
      linkedStrategyCount,
      totalStrategyCount,
      message: '연구 검증 증거가 아직 승격센터에 연결되지 않았습니다. 단계별 "시작 전"은 연구 미진행이 아니라 증거 미연결 상태입니다.'
    };
  }
  if (linkedStrategyCount < totalStrategyCount) {
    return {
      status: "PARTIAL",
      linkedStrategyCount,
      totalStrategyCount,
      message: `전략 ${totalStrategyCount}개 중 ${linkedStrategyCount}개만 연구 검증 증거가 연결되어 있습니다.`
    };
  }
  return {
    status: "LINKED",
    linkedStrategyCount,
    totalStrategyCount,
    message: totalStrategyCount === 0 ? "조건에 맞는 전략이 없습니다." : "모든 전략에 연구 검증 증거가 연결되어 있습니다."
  };
}
function byCostStressNeedsDetails(stages) {
  const cost = stages.find((stage) => stage.stage === "COST_STRESS");
  return cost?.status === "PASS" && !costStressComplete(cost);
}

// src/services/scanner-canonical-paper-identity.service.ts
var MARKET_ALIASES = Object.freeze({
  KR_STOCK: Object.freeze(["KR", "KR_STOCK"]),
  US_STOCK: Object.freeze(["US", "US_STOCK"]),
  CRYPTO_SPOT: Object.freeze(["SPOT", "CRYPTO_SPOT", "UPBIT_KRW"]),
  CRYPTO_FUTURES: Object.freeze(["FUTURES", "CRYPTO_FUTURES", "BITGET_USDT_FUTURES"])
});
var ASSET_CLASSES = Object.freeze({
  KR_STOCK: "stock",
  US_STOCK: "stock",
  CRYPTO_SPOT: "coin_spot",
  CRYPTO_FUTURES: "coin_futures"
});
var STYLE_BY_MODE = Object.freeze({
  scalping: "SCALPING",
  swing: "SWING",
  position: "MID_LONG"
});
function exactSha3(value) {
  return /^[0-9a-f]{40}$/u.test(value);
}
function nonEmpty4(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function explicitDirection(action, market) {
  if (market === "CRYPTO_FUTURES") return action === "LONG" || action === "SHORT" ? action : null;
  return action === "BUY" || action === "SELL" ? action : null;
}
function canonicalMode(card) {
  const mode = card.strategyMode;
  if (mode !== "scalping" && mode !== "swing" && mode !== "position") return null;
  return Object.freeze({ mode, horizon: scannerModeToHorizon(mode), style: STYLE_BY_MODE[mode] });
}
function timeframeMs2(timeframe) {
  const match = /^(\d+)(m|H|D)$/u.exec(timeframe);
  if (!match) return null;
  const count = Number(match[1]);
  if (!Number.isInteger(count) || count <= 0) return null;
  const unitMs = match[2] === "m" ? 6e4 : match[2] === "H" ? 60 * 6e4 : 24 * 60 * 6e4;
  return count * unitMs;
}
function canonicalHorizonBars(card, timeframe) {
  const timestampMs = Date.parse(card.observedAt);
  const expiresAtMs = Date.parse(card.expiresAt);
  const barMs = timeframeMs2(timeframe);
  if (!Number.isFinite(timestampMs) || !Number.isFinite(expiresAtMs) || !barMs || expiresAtMs <= timestampMs) return null;
  const ttlMs = expiresAtMs - timestampMs;
  if (ttlMs % barMs !== 0) return null;
  const bars = ttlMs / barMs;
  if (!Number.isInteger(bars) || bars <= 0) return null;
  return Object.freeze({ timestampMs, expiresAtMs, ttlMs, bars });
}
function exactPromotionIdentity(input) {
  const profile = getScannerStrategyProfile(input.market, input.profileHorizon);
  const matches = input.records.filter((record8) => record8.identity.market === input.market && record8.identity.strategyHorizon === input.profileHorizon && record8.identity.direction === input.direction);
  const blockers = [];
  if (matches.length !== 1) {
    blockers.push(matches.length === 0 ? "CANONICAL_PROMOTION_IDENTITY_REQUIRED" : "CANONICAL_PROMOTION_IDENTITY_AMBIGUOUS");
    return { record: null, blockers };
  }
  const record7 = matches[0];
  const identity2 = record7.identity;
  if (record7.executionAuthority !== "NONE" || record7.liveTradingAuthority !== false || record7.privateTradingApiCount !== 0) {
    blockers.push("CANONICAL_PROMOTION_SAFETY_ENVELOPE_INVALID");
  }
  if (identity2.strategyFamily !== "CANONICAL_SCANNER_PROFILE") blockers.push("PROMOTION_STRATEGY_FAMILY_MISMATCH");
  if (identity2.strategyId !== `${profile.id}_${input.direction}`) blockers.push("PROMOTION_STRATEGY_ID_MISMATCH");
  if (identity2.strategyVersion !== profile.version) blockers.push("PROMOTION_STRATEGY_VERSION_MISMATCH");
  if (identity2.parameterHash !== strategyParameterHash(profile)) blockers.push("PROMOTION_PARAMETER_HASH_MISMATCH");
  if (identity2.timeframe !== profile.primaryTimeframe) blockers.push("PROMOTION_TIMEFRAME_MISMATCH");
  if (!exactSha3(identity2.researchCodeSha) || identity2.researchCodeSha !== input.researchCodeSha) {
    blockers.push("PROMOTION_RESEARCH_SHA_MISMATCH");
  }
  if (!nonEmpty4(identity2.costPolicyVersion)) blockers.push("PROMOTION_COST_POLICY_VERSION_REQUIRED");
  return { record: blockers.length === 0 ? record7 : null, blockers };
}
function resolveScannerCanonicalPaperIdentity(input) {
  const researchCodeSha = input.researchCodeSha.trim().toLowerCase();
  if (!exactSha3(researchCodeSha)) {
    return Object.freeze({ paperCandidate: null, blockers: Object.freeze(["IMMUTABLE_RESEARCH_SHA_REQUIRED"]) });
  }
  const blockers = [];
  const marketToken = String(input.card.market ?? "").trim().toUpperCase();
  if (!MARKET_ALIASES[input.market].includes(marketToken)) blockers.push("SCANNER_MARKET_MISMATCH");
  if (input.card.assetClass !== ASSET_CLASSES[input.market]) blockers.push("SCANNER_ASSET_CLASS_MISMATCH");
  if (!nonEmpty4(input.card.signalId) || !nonEmpty4(input.card.symbol)) blockers.push("SCANNER_SIGNAL_IDENTITY_REQUIRED");
  const mode = canonicalMode(input.card);
  if (!mode) blockers.push("SCANNER_STRATEGY_MODE_REQUIRED");
  const direction = explicitDirection(input.card.action, input.market);
  if (!direction) blockers.push("SCANNER_EXPLICIT_ACTION_REQUIRED");
  if (!mode || !direction || blockers.length > 0) {
    return Object.freeze({ paperCandidate: null, blockers: Object.freeze([...new Set(blockers)]) });
  }
  const profile = getScannerStrategyProfile(input.market, mode.horizon);
  const horizon = canonicalHorizonBars(input.card, profile.primaryTimeframe);
  if (!horizon) blockers.push("SCANNER_CANONICAL_HORIZON_REQUIRED");
  const records2 = input.promotionRecords ?? new StrategyPromotionService({ sourceSha: researchCodeSha }).list({ market: input.market, strategyHorizon: mode.horizon, direction }).items;
  const promotion = exactPromotionIdentity({
    records: records2,
    market: input.market,
    profileHorizon: mode.horizon,
    direction,
    researchCodeSha
  });
  blockers.push(...promotion.blockers);
  if (!horizon || !promotion.record || blockers.length > 0) {
    return Object.freeze({ paperCandidate: null, blockers: Object.freeze([...new Set(blockers)]) });
  }
  const identity2 = promotion.record.identity;
  const candidateId = strategyCandidateId(identity2);
  const paperCandidate = Object.freeze({
    candidateId,
    signal: Object.freeze({
      signalId: input.card.signalId,
      market: input.market,
      symbol: input.card.symbol,
      timestampMs: horizon.timestampMs,
      ttlMs: horizon.ttlMs,
      expiresAtMs: horizon.expiresAtMs,
      style: mode.style,
      timeframe: identity2.timeframe,
      horizon: horizon.bars,
      direction,
      signalDirection: direction,
      strategyIdentity: Object.freeze({
        candidateId,
        strategyFamily: identity2.strategyFamily,
        strategyId: identity2.strategyId,
        strategyVersion: identity2.strategyVersion,
        parameterHash: identity2.parameterHash,
        parameterDigest: identity2.parameterHash,
        researchCodeSha: identity2.researchCodeSha,
        costPolicyVersion: identity2.costPolicyVersion,
        accountMode: "PAPER"
      })
    }),
    executionAuthority: "NONE",
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    orderSubmitted: false,
    exchangeRequestSent: false
  });
  return Object.freeze({ paperCandidate, blockers: Object.freeze([]) });
}
function attachScannerCanonicalPaperIdentity(input) {
  const researchCodeSha = input.researchCodeSha.trim().toLowerCase();
  if (!exactSha3(researchCodeSha)) return input.response;
  const service = new StrategyPromotionService({ sourceSha: researchCodeSha });
  const promotionRecords = service.list({ market: input.market }).items;
  const cards = input.response.cards.map((card) => {
    const resolution = resolveScannerCanonicalPaperIdentity({
      card,
      market: input.market,
      researchCodeSha,
      promotionRecords
    });
    if (!resolution.paperCandidate) return card;
    const enriched = { ...card, paperCandidate: resolution.paperCandidate };
    return enriched;
  });
  return { ...input.response, cards };
}

// src/services/forward-recommendation-observer.service.ts
import { createHash as createHash6 } from "node:crypto";
var FORWARD_OBSERVATION_SOURCE = "LIVE_RECOMMENDATION";
var TERMINAL_SIGNAL_STATES = /* @__PURE__ */ new Set([
  "CLOSED",
  "INVALIDATED",
  "EXPIRED",
  "REJECTED",
  "CANCELLED"
]);
function nonEmpty5(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function positive5(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
function positiveInteger2(value) {
  return Number.isInteger(value) && Number(value) > 0;
}
function immutableSha2(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/iu.test(value);
}
function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function parseTimeOrNull(value) {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function marketFromCard(card) {
  const market = String(card.market ?? "").toUpperCase();
  if (card.assetClass === "coin_spot") return "CRYPTO_SPOT";
  if (card.assetClass === "coin_futures") return "CRYPTO_FUTURES";
  if (card.assetClass !== "stock") return null;
  if (market === "KR" || market === "KR_STOCK") return "KR_STOCK";
  if (market === "US" || market === "US_STOCK") return "US_STOCK";
  return null;
}
function directionFromCard(card, market) {
  const action = card.action;
  if (market === "CRYPTO_FUTURES") return action === "LONG" || action === "SHORT" ? action : null;
  return action === "BUY" || action === "SELL" ? action : null;
}
function horizonFromMode(mode) {
  if (mode === "scalping") return "SCALP";
  if (mode === "swing") return "SWING";
  if (mode === "position") return "POSITION";
  return null;
}
function regimeFromCard(card) {
  switch (card.backtestQuality?.regime) {
    case "Strong Bull":
    case "Bull":
      return "UPTREND";
    case "Bear":
      return "DOWNTREND";
    case "Sideways":
      return "SIDEWAYS";
    case "High Volatility":
      return "HIGH_VOL";
    case "Low Volatility":
      return "LOW_VOL";
    default:
      return "UNKNOWN";
  }
}
function directionSign(direction) {
  return direction === "BUY" || direction === "LONG" ? 1 : -1;
}
function priceStructureValid(entry, stop, target1, target2, direction) {
  const sign = directionSign(direction);
  if ((target1 - entry) * sign <= 0 || (stop - entry) * sign >= 0) return false;
  if (target2 != null && (target2 - target1) * sign <= 0) return false;
  return true;
}
function decision(status, blockers, observation = null) {
  return Object.freeze({
    schemaVersion: "forward-recommendation-observer-decision-v2",
    status,
    blockers: Object.freeze([...new Set(blockers)]),
    observation,
    executionAuthority: "NONE",
    financialMutationAllowed: false,
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    orderSubmitted: false,
    exchangeRequestSent: false,
    profitabilityClaimAllowed: false
  });
}
function forwardObservationIdentityKey(identity2) {
  return [
    identity2.strategyId,
    identity2.strategyVersion,
    identity2.parameterHash,
    identity2.researchCodeSha.toLowerCase(),
    identity2.market,
    identity2.symbol,
    identity2.timeframe,
    String(identity2.horizon),
    identity2.direction
  ].join("|");
}
function observationId2(snapshot, identity2) {
  return createHash6("sha256").update([
    FORWARD_OBSERVATION_SOURCE,
    snapshot.signalId,
    snapshot.timestamp,
    forwardObservationIdentityKey(identity2)
  ].join("|")).digest("hex");
}
function prepareForwardRecommendationObservation(input) {
  const { card } = input;
  if (card.signalGrade !== "S" && card.signalGrade !== "A") {
    return decision("NO_TRADE", ["SCANNER_GRADE_NOT_FORWARD_OBSERVABLE"]);
  }
  if (card.strongSignalEligible !== true || TERMINAL_SIGNAL_STATES.has(card.signalState)) {
    return decision("NO_TRADE", ["SCANNER_SIGNAL_NOT_ACTIVE_STRONG"]);
  }
  const blockers = [];
  const market = marketFromCard(card);
  if (!market) blockers.push("MARKET_UNSUPPORTED");
  const direction = market ? directionFromCard(card, market) : null;
  if (!direction) blockers.push("EXPLICIT_ACTION_REQUIRED");
  const performanceHorizon = horizonFromMode(card.strategyMode);
  if (!performanceHorizon) blockers.push("STRATEGY_HORIZON_REQUIRED");
  const identity2 = input.strategyIdentity;
  if (!identity2 || typeof identity2 !== "object") blockers.push("CANONICAL_STRATEGY_IDENTITY_REQUIRED");
  if (!nonEmpty5(identity2?.strategyId)) blockers.push("STRATEGY_ID_REQUIRED");
  if (!nonEmpty5(identity2?.strategyVersion)) blockers.push("STRATEGY_VERSION_REQUIRED");
  if (!nonEmpty5(identity2?.parameterHash)) blockers.push("PARAMETER_HASH_REQUIRED");
  if (!immutableSha2(identity2?.researchCodeSha)) blockers.push("IMMUTABLE_RESEARCH_SHA_REQUIRED");
  if (!nonEmpty5(identity2?.symbol)) blockers.push("IDENTITY_SYMBOL_REQUIRED");
  if (!nonEmpty5(identity2?.timeframe)) blockers.push("TIMEFRAME_REQUIRED");
  if (!positiveInteger2(identity2?.horizon)) blockers.push("CANONICAL_HORIZON_REQUIRED");
  if (market && identity2?.market !== market) blockers.push("MARKET_MISMATCH");
  if (nonEmpty5(card.symbol) && identity2?.symbol !== card.symbol) blockers.push("SYMBOL_MISMATCH");
  if (direction && identity2?.direction !== direction) blockers.push("DIRECTION_MISMATCH");
  if (!positiveInteger2(input.dataMaxAgeMs)) blockers.push("DATA_MAX_AGE_REQUIRED");
  if (input.publicDataOnly !== true) blockers.push("PUBLIC_DATA_AUTHORITY_REQUIRED");
  if (!nonEmpty5(card.signalId) || !nonEmpty5(card.symbol)) blockers.push("SIGNAL_IDENTITY_REQUIRED");
  if (!Array.isArray(card.dataSources) || card.dataSources.length === 0 || card.dataSources.some((source) => !nonEmpty5(source))) blockers.push("DATA_PROVENANCE_REQUIRED");
  if (card.dataState !== "complete") blockers.push("DATA_STATE_NOT_COMPLETE");
  if (card.dataQuality?.state === "DATA_UNTRUSTED" || card.dataQuality?.strongSignalAllowed === false) blockers.push("DATA_QUALITY_BLOCKED");
  const observedAtMs = parseTimeOrNull(card.observedAt);
  const dataTimestampMs = parseTimeOrNull(input.dataTimestamp);
  const expiresAtMs = parseTimeOrNull(card.expiresAt);
  if (observedAtMs == null) blockers.push("SIGNAL_OBSERVED_AT_REQUIRED");
  if (dataTimestampMs == null) blockers.push("DATA_TIMESTAMP_REQUIRED");
  if (expiresAtMs == null) blockers.push("SIGNAL_EXPIRY_REQUIRED");
  if (observedAtMs != null && dataTimestampMs != null) {
    if (dataTimestampMs > observedAtMs) blockers.push("LOOKAHEAD_DATA_TIMESTAMP");
    else if (positiveInteger2(input.dataMaxAgeMs) && observedAtMs - dataTimestampMs > input.dataMaxAgeMs) blockers.push("DATA_EVIDENCE_STALE");
  }
  if (observedAtMs != null && expiresAtMs != null && expiresAtMs <= observedAtMs) blockers.push("INVALID_SIGNAL_EXPIRY");
  const entry = card.price;
  const stop = card.pricePlan?.stopLoss;
  const target1 = card.pricePlan?.targets?.[0];
  const target2 = card.pricePlan?.targets?.[1] ?? null;
  if (!positive5(entry)) blockers.push("REFERENCE_PRICE_REQUIRED");
  if (!positive5(stop)) blockers.push("STOP_LOSS_REQUIRED");
  if (!positive5(target1)) blockers.push("TARGET1_REQUIRED");
  if (target2 != null && !positive5(target2)) blockers.push("TARGET2_INVALID");
  if (positive5(entry) && positive5(stop) && positive5(target1) && direction && !priceStructureValid(entry, stop, target1, positive5(target2) ? target2 : null, direction)) {
    blockers.push("PRICE_PLAN_DIRECTION_MISMATCH");
  }
  if (blockers.length > 0 || !market || !direction || !performanceHorizon || !positive5(entry) || !positive5(stop) || !positive5(target1)) {
    return decision("BLOCKED", blockers);
  }
  const canonicalIdentity = Object.freeze({
    strategyId: identity2.strategyId,
    strategyVersion: identity2.strategyVersion,
    parameterHash: identity2.parameterHash,
    researchCodeSha: identity2.researchCodeSha.toLowerCase(),
    market: identity2.market,
    symbol: identity2.symbol,
    timeframe: identity2.timeframe,
    horizon: identity2.horizon,
    direction: identity2.direction
  });
  const snapshot = createImmutableSignalSnapshot({
    signalId: card.signalId,
    timestamp: card.observedAt,
    market,
    symbol: card.symbol,
    symbolName: nonEmpty5(card.name) ? card.name : null,
    strategyHorizon: performanceHorizon,
    direction,
    signalScore: card.score,
    displayConfidence: finiteOrNull(card.confidence),
    referencePrice: entry,
    entryPrice: entry,
    stopLoss: stop,
    target1,
    target2: positive5(target2) ? target2 : null,
    riskReward: finiteOrNull(card.pricePlan.riskReward),
    timeframes: [canonicalIdentity.timeframe],
    strategyProfileVersion: canonicalIdentity.strategyVersion,
    indicatorSnapshot: {
      matched: [...card.matched],
      notMatched: [...card.notMatched],
      unverified: [...card.unverified]
    },
    indicatorScores: card.quantScore ? { ...card.quantScore } : {},
    patternSnapshot: {},
    volumeContext: { volume: finiteOrNull(card.volume), tradingValue: finiteOrNull(card.tradingValue) },
    volatilityContext: { volatilityPercent: finiteOrNull(card.volatilityPercent) },
    trendContext: { direction: card.direction, action: card.action ?? null },
    marketRegime: regimeFromCard(card),
    liquidityContext: { liquidity: finiteOrNull(card.liquidity), spreadPercent: finiteOrNull(card.spreadPercent) },
    aiValidatorResult: card.aiValidation ? { ...card.aiValidation } : null,
    riskEngineResult: { riskScore: finiteOrNull(card.riskScore), riskLevel: card.riskLevel },
    dataProvenance: [...card.dataSources],
    dataTimestamp: input.dataTimestamp
  });
  const observation = Object.freeze({
    schemaVersion: "forward-recommendation-observation-v2",
    observationId: observationId2(snapshot, canonicalIdentity),
    source: FORWARD_OBSERVATION_SOURCE,
    status: "PENDING",
    identity: canonicalIdentity,
    signalGrade: card.signalGrade,
    expiresAt: card.expiresAt,
    dataTimestamp: input.dataTimestamp,
    dataMaxAgeMs: input.dataMaxAgeMs,
    publicDataOnly: true,
    snapshot,
    outcome: null,
    settledAt: null,
    executionAuthority: "NONE",
    simulatedOnly: true,
    financialMutationAllowed: false,
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    orderSubmitted: false,
    exchangeRequestSent: false,
    profitabilityClaimAllowed: false
  });
  return decision("OBSERVATION_READY", [], observation);
}

// src/services/forward-recommendation-observer-runtime.service.ts
var FORWARD_OBSERVER_DEFAULT_TIMEFRAME = "60m";
var FORWARD_OBSERVER_SPOT_TIMEFRAME = "4H";
var FORWARD_OBSERVER_DATA_MAX_AGE_MS = 90 * 60 * 1e3;
var FORWARD_OBSERVER_EVIDENCE_GRACE_MS = 15 * 60 * 1e3;
var FORWARD_OBSERVER_TIMEFRAME_INTERVAL_MS = Object.freeze({
  "1m": 6e4,
  "3m": 3 * 6e4,
  "5m": 5 * 6e4,
  "15m": 15 * 6e4,
  "30m": 30 * 6e4,
  "60m": 60 * 6e4,
  "1H": 60 * 6e4,
  "4H": 4 * 60 * 6e4,
  "1D": 24 * 60 * 6e4,
  "1W": 7 * 24 * 60 * 6e4
});
function forwardObserverDataMaxAgeMs(timeframe) {
  const key = typeof timeframe === "string" ? timeframe.trim() : "";
  const interval = Object.prototype.hasOwnProperty.call(FORWARD_OBSERVER_TIMEFRAME_INTERVAL_MS, key) ? FORWARD_OBSERVER_TIMEFRAME_INTERVAL_MS[key] : null;
  if (interval == null) return FORWARD_OBSERVER_DATA_MAX_AGE_MS;
  return Math.max(FORWARD_OBSERVER_DATA_MAX_AGE_MS, interval * 2 + FORWARD_OBSERVER_EVIDENCE_GRACE_MS);
}
var FORWARD_OBSERVER_LANES = Object.freeze([
  { id: "KR_SWING_60M", market: "KR_STOCK", scannerMarket: "KR", batchSize: 20, timeframe: FORWARD_OBSERVER_DEFAULT_TIMEFRAME },
  { id: "US_SWING_60M", market: "US_STOCK", scannerMarket: "US", batchSize: 20, timeframe: FORWARD_OBSERVER_DEFAULT_TIMEFRAME },
  { id: "SPOT_SWING_4H", market: "CRYPTO_SPOT", scannerMarket: "spot", batchSize: 20, timeframe: FORWARD_OBSERVER_SPOT_TIMEFRAME },
  { id: "FUTURES_SWING_60M", market: "CRYPTO_FUTURES", scannerMarket: "futures", batchSize: 20, timeframe: FORWARD_OBSERVER_DEFAULT_TIMEFRAME }
]);
var SAFETY = Object.freeze({
  publicDataOnly: true,
  artifactOnly: true,
  executionAuthority: "NONE",
  financialMutationAllowed: false,
  liveOrderAllowed: false,
  privateTradingApiAllowed: false,
  profitabilityClaimAllowed: false
});
function iso(value) {
  if (typeof value !== "string") return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}
function latestCardEvidenceTimestamp(card) {
  const signalAt = Date.parse(card.observedAt);
  if (!Number.isFinite(signalAt)) return null;
  const matched = card.evidence.filter((item) => item.status === "matched");
  if (matched.length === 0) return null;
  const values = matched.map((item) => iso(item.observedAt));
  if (values.some((value) => value == null)) return null;
  const timestamps = values;
  if (timestamps.some((value) => Date.parse(value) > signalAt)) return null;
  timestamps.sort((left, right) => Date.parse(left) - Date.parse(right));
  return timestamps[0] ?? null;
}

// src/services/bitget-futures-public-evidence.service.ts
var PRODUCT_TYPE = "USDT-FUTURES";
var GRANULARITY_MS = {
  "5m": 5 * 6e4,
  "1H": 60 * 6e4,
  "1D": 24 * 60 * 6e4
};
function finiteNumber(value, code) {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) throw new Error(code);
  return parsed;
}
function positiveNumber(value, code) {
  const parsed = finiteNumber(value, code);
  if (parsed <= 0) throw new Error(code);
  return parsed;
}
function objectValue(value, code) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(code);
  return value;
}
function successData(envelope, code) {
  const value = objectValue(envelope, code);
  if (value.code !== "00000") throw new Error(`${code}_PROVIDER_ERROR`);
  return value.data;
}
function singleDataObject(envelope, code) {
  const data = successData(envelope, code);
  if (!Array.isArray(data) || data.length !== 1) throw new Error(`${code}_DATA`);
  return objectValue(data[0], `${code}_DATA`);
}
function normalizeBitgetFuturesSymbol(symbol) {
  const normalized = symbol.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!normalized || !normalized.endsWith("USDT")) throw new Error("BITGET_SYMBOL_INVALID");
  return normalized;
}
function query(params) {
  return new URLSearchParams(params).toString();
}
function buildBitgetFuturesPublicRequests(symbol) {
  const normalized = normalizeBitgetFuturesSymbol(symbol);
  const candle = (target, granularity, limit) => ({
    method: "GET",
    path: "/api/v2/mix/market/candles",
    query: query({ symbol: target, productType: PRODUCT_TYPE, granularity, limit })
  });
  return {
    symbol5m: candle(normalized, "5m", "300"),
    symbol1h: candle(normalized, "1H", "240"),
    benchmarkBtc1h: candle("BTCUSDT", "1H", "240"),
    benchmarkBtc1d: candle("BTCUSDT", "1D", "120"),
    ticker: { method: "GET", path: "/api/v2/mix/market/ticker", query: query({ symbol: normalized, productType: PRODUCT_TYPE }) },
    funding: { method: "GET", path: "/api/v2/mix/market/current-fund-rate", query: query({ symbol: normalized, productType: PRODUCT_TYPE }) },
    openInterest: { method: "GET", path: "/api/v2/mix/market/open-interest", query: query({ symbol: normalized, productType: PRODUCT_TYPE }) },
    contract: { method: "GET", path: "/api/v2/mix/market/contracts", query: query({ symbol: normalized, productType: PRODUCT_TYPE }) }
  };
}
function normalizeBitgetCandles(envelope, granularity, nowMs) {
  const data = successData(envelope, "BITGET_CANDLES");
  if (!Array.isArray(data)) throw new Error("BITGET_CANDLES_DATA");
  const unique3 = /* @__PURE__ */ new Map();
  for (const row of data) {
    if (!Array.isArray(row) || row.length < 7) throw new Error("BITGET_CANDLE_ROW");
    const candle = {
      timestampMs: positiveNumber(row[0], "BITGET_CANDLE_TIMESTAMP"),
      open: positiveNumber(row[1], "BITGET_CANDLE_OPEN"),
      high: positiveNumber(row[2], "BITGET_CANDLE_HIGH"),
      low: positiveNumber(row[3], "BITGET_CANDLE_LOW"),
      close: positiveNumber(row[4], "BITGET_CANDLE_CLOSE"),
      baseVolume: finiteNumber(row[5], "BITGET_CANDLE_BASE_VOLUME"),
      quoteVolume: finiteNumber(row[6], "BITGET_CANDLE_QUOTE_VOLUME")
    };
    if (candle.baseVolume < 0 || candle.quoteVolume < 0) throw new Error("BITGET_CANDLE_VOLUME_NEGATIVE");
    if (candle.low > Math.min(candle.open, candle.close) || candle.high < Math.max(candle.open, candle.close) || candle.high < candle.low) {
      throw new Error("BITGET_CANDLE_OHLC_INVALID");
    }
    if (unique3.has(candle.timestampMs)) throw new Error("BITGET_CANDLE_DUPLICATE_TIMESTAMP");
    unique3.set(candle.timestampMs, candle);
  }
  const durationMs = GRANULARITY_MS[granularity];
  return [...unique3.values()].filter((candle) => candle.timestampMs + durationMs <= nowMs).sort((a, b) => a.timestampMs - b.timestampMs);
}
function buildBitgetFuturesPublicEvidence(input) {
  const symbol = normalizeBitgetFuturesSymbol(input.symbol);
  const ticker = singleDataObject(input.ticker, "BITGET_TICKER");
  if (normalizeBitgetFuturesSymbol(String(ticker.symbol ?? "")) !== symbol) throw new Error("BITGET_TICKER_SYMBOL_MISMATCH");
  const lastPrice = positiveNumber(ticker.lastPr, "BITGET_TICKER_LAST");
  const bidPrice = positiveNumber(ticker.bidPr, "BITGET_TICKER_BID");
  const askPrice = positiveNumber(ticker.askPr, "BITGET_TICKER_ASK");
  if (bidPrice > askPrice) throw new Error("BITGET_TICKER_CROSSED");
  const tickerTimestampMs = positiveNumber(ticker.ts, "BITGET_TICKER_TIMESTAMP");
  const funding = singleDataObject(input.funding, "BITGET_FUNDING");
  if (normalizeBitgetFuturesSymbol(String(funding.symbol ?? "")) !== symbol) throw new Error("BITGET_FUNDING_SYMBOL_MISMATCH");
  const oiData = objectValue(successData(input.openInterest, "BITGET_OPEN_INTEREST"), "BITGET_OPEN_INTEREST_DATA");
  if (!Array.isArray(oiData.openInterestList) || oiData.openInterestList.length !== 1) throw new Error("BITGET_OPEN_INTEREST_LIST");
  const oi = objectValue(oiData.openInterestList[0], "BITGET_OPEN_INTEREST_ROW");
  if (normalizeBitgetFuturesSymbol(String(oi.symbol ?? "")) !== symbol) throw new Error("BITGET_OPEN_INTEREST_SYMBOL_MISMATCH");
  const openInterest = finiteNumber(oi.size, "BITGET_OPEN_INTEREST_SIZE");
  if (openInterest < 0) throw new Error("BITGET_OPEN_INTEREST_SIZE");
  const openInterestTimestampMs = positiveNumber(oiData.ts, "BITGET_OPEN_INTEREST_TIMESTAMP");
  const contract = singleDataObject(input.contract, "BITGET_CONTRACT");
  if (normalizeBitgetFuturesSymbol(String(contract.symbol ?? "")) !== symbol) throw new Error("BITGET_CONTRACT_SYMBOL_MISMATCH");
  if (String(contract.symbolStatus ?? "") !== "normal") throw new Error("BITGET_CONTRACT_NOT_TRADABLE");
  const pricePlace = finiteNumber(contract.pricePlace, "BITGET_CONTRACT_PRICE_PLACE");
  const priceEndStep = positiveNumber(contract.priceEndStep, "BITGET_CONTRACT_PRICE_END_STEP");
  const minLeverage = positiveNumber(contract.minLever, "BITGET_CONTRACT_MIN_LEVERAGE");
  const maxLeverage = positiveNumber(contract.maxLever, "BITGET_CONTRACT_MAX_LEVERAGE");
  if (maxLeverage < minLeverage) throw new Error("BITGET_CONTRACT_LEVERAGE_RANGE");
  const maxRealtimeAgeMs = input.maxRealtimeAgeMs ?? 3e4;
  if (input.nowMs < tickerTimestampMs || input.nowMs - tickerTimestampMs > maxRealtimeAgeMs) throw new Error("BITGET_TICKER_STALE");
  if (input.nowMs < openInterestTimestampMs || input.nowMs - openInterestTimestampMs > maxRealtimeAgeMs) throw new Error("BITGET_OPEN_INTEREST_STALE");
  const candles5m = normalizeBitgetCandles(input.candles5m, "5m", input.nowMs);
  const candles1h = normalizeBitgetCandles(input.candles1h, "1H", input.nowMs);
  const benchmarkBtc1h = normalizeBitgetCandles(input.benchmarkBtc1h, "1H", input.nowMs);
  const benchmarkBtc1d = normalizeBitgetCandles(input.benchmarkBtc1d, "1D", input.nowMs);
  if (!candles5m.length || !candles1h.length || !benchmarkBtc1h.length || !benchmarkBtc1d.length) throw new Error("BITGET_CLOSED_CANDLE_EVIDENCE_MISSING");
  return {
    provider: "bitget",
    productType: PRODUCT_TYPE,
    symbol,
    lastPrice,
    bidPrice,
    askPrice,
    markPrice: positiveNumber(ticker.markPrice, "BITGET_TICKER_MARK"),
    indexPrice: positiveNumber(ticker.indexPrice, "BITGET_TICKER_INDEX"),
    tickerTimestampMs,
    fundingRate: finiteNumber(funding.fundingRate, "BITGET_FUNDING_RATE"),
    fundingIntervalHours: positiveNumber(funding.fundingRateInterval, "BITGET_FUNDING_INTERVAL"),
    nextFundingUpdateMs: positiveNumber(funding.nextUpdate, "BITGET_FUNDING_NEXT_UPDATE"),
    openInterest,
    openInterestTimestampMs,
    minTradeNum: positiveNumber(contract.minTradeNum, "BITGET_CONTRACT_MIN_TRADE_NUM"),
    sizeMultiplier: positiveNumber(contract.sizeMultiplier, "BITGET_CONTRACT_SIZE_MULTIPLIER"),
    minTradeUsdt: positiveNumber(contract.minTradeUSDT, "BITGET_CONTRACT_MIN_TRADE_USDT"),
    priceStep: priceEndStep * 10 ** -pricePlace,
    makerFeeRate: finiteNumber(contract.makerFeeRate, "BITGET_CONTRACT_MAKER_FEE"),
    takerFeeRate: finiteNumber(contract.takerFeeRate, "BITGET_CONTRACT_TAKER_FEE"),
    minLeverage,
    maxLeverage,
    candles5m,
    candles1h,
    benchmarkBtc1h,
    benchmarkBtc1d,
    observedAtMs: input.nowMs,
    dataQuality: "ready"
  };
}

// src/services/public-market-http.ts
var UPBIT_BASE3 = "https://api.upbit.com";
var BITGET_BASE3 = "https://api.bitget.com";
var MarketInformationError = class extends Error {
  constructor(code, statusCode, retryable, message) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
    this.retryable = retryable;
    this.name = "MarketInformationError";
  }
};
function abortError() {
  const error = new Error("Request aborted");
  error.name = "AbortError";
  return error;
}
var defaultSleep = (milliseconds, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(abortError());
    return;
  }
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", onAbort);
    resolve();
  }, milliseconds);
  const onAbort = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    reject(abortError());
  };
  signal?.addEventListener("abort", onAbort, { once: true });
});
function validatePublicMarketUrl(value) {
  const url = value instanceof URL ? value : new URL(value);
  const upbitAllowed = url.origin === UPBIT_BASE3 && (url.pathname === "/v1/market/all" || url.pathname === "/v1/ticker");
  const bitgetAllowed = url.origin === BITGET_BASE3 && (url.pathname.startsWith("/api/v2/mix/market/") || url.pathname.startsWith("/api/v3/market/"));
  if (!upbitAllowed && !bitgetAllowed) {
    throw new MarketInformationError(
      "PUBLIC_MARKET_URL_BLOCKED",
      500,
      false,
      "허용되지 않은 외부 시장정보 URL입니다."
    );
  }
  return url;
}
function retryDelay(response, attempt) {
  const retryAfter = response?.headers.get("retry-after")?.trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(5e3, seconds * 1e3);
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.min(5e3, Math.max(0, date - Date.now()));
  }
  return Math.min(2e3, 250 * 2 ** attempt + Math.floor(Math.random() * 150));
}
async function fetchPublicMarketJson(value, options) {
  const url = validatePublicMarketUrl(value);
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? defaultSleep;
  const timeoutMs = options.timeoutMs ?? 8e3;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (options.signal?.aborted) throw abortError();
    const controller = new AbortController();
    const onAbort = () => controller.abort(options.signal?.reason ?? abortError());
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    let response = null;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "seungjae-market-information/1.0"
        },
        signal: controller.signal
      });
      const retryableStatus = response.status === 429 || response.status === 500 || response.status === 502 || response.status === 503 || response.status === 504;
      if (!response.ok) {
        if (retryableStatus && attempt === 0) {
          await sleepImpl(retryDelay(response, attempt), options.signal);
          continue;
        }
        throw new MarketInformationError(
          response.status === 429 ? "UPSTREAM_RATE_LIMITED" : `UPSTREAM_HTTP_${response.status}`,
          response.status,
          retryableStatus,
          response.status === 429 ? `${options.provider} 호출 한도에 도달했습니다.` : `${options.provider} 응답 오류입니다.`
        );
      }
      const text3 = await response.text();
      if (!text3.trim()) {
        throw new MarketInformationError("UPSTREAM_EMPTY_BODY", 502, true, `${options.provider} 응답 본문이 비어 있습니다.`);
      }
      let payload;
      try {
        payload = JSON.parse(text3);
      } catch {
        throw new MarketInformationError("UPSTREAM_INVALID_JSON", 502, true, `${options.provider} JSON 응답을 해석할 수 없습니다.`);
      }
      const objectPayload = payload && typeof payload === "object";
      if (!objectPayload) {
        throw new MarketInformationError("UPSTREAM_PRIMITIVE_PAYLOAD", 502, false, `${options.provider} 응답 형식이 객체 또는 배열이 아닙니다.`);
      }
      if (!Array.isArray(payload) && Object.keys(payload).length === 0) {
        throw new MarketInformationError("UPSTREAM_EMPTY_OBJECT", 502, false, `${options.provider} 응답 객체가 비어 있습니다.`);
      }
      return payload;
    } catch (error) {
      if (options.signal?.aborted) throw abortError();
      if (error instanceof MarketInformationError) {
        if (error.retryable && attempt === 0) {
          await sleepImpl(retryDelay(response, attempt), options.signal);
          continue;
        }
        throw error;
      }
      const timedOut = controller.signal.aborted;
      if (attempt === 0) {
        await sleepImpl(retryDelay(response, attempt), options.signal);
        continue;
      }
      throw new MarketInformationError(
        timedOut ? "UPSTREAM_TIMEOUT" : "UPSTREAM_NETWORK_ERROR",
        timedOut ? 504 : 502,
        true,
        timedOut ? `${options.provider} 응답 시간이 초과되었습니다.` : `${options.provider} 네트워크 연결에 실패했습니다.`
      );
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }
  throw new MarketInformationError(
    "UPSTREAM_RETRY_EXHAUSTED",
    502,
    true,
    `${options.provider} 재시도 후에도 응답하지 않았습니다.`
  );
}

// src/services/authoritative-paper-execution-cost-sources.service.ts
var AUTHORITATIVE_PAPER_EXECUTION_COST_SOURCES_VERSION = "authoritative-paper-execution-cost-sources-v1";
var AUTHORITATIVE_PAPER_EXECUTION_SIZING_EVIDENCE_VERSION = "authoritative-paper-execution-sizing-evidence-v1";
var AUTHORITATIVE_PAPER_FUNDING_HORIZON_COST_VERSION = "authoritative-paper-funding-horizon-cost-v1";
var BITGET_BASE_URL = "https://api.bitget.com";
var PUBLIC_L2_MAXIMUM_AGE_MS = 3e4;
var PUBLIC_L2_LIMIT = "50";
var COST_EVIDENCE_QUALITIES = /* @__PURE__ */ new Set([
  "OBSERVED",
  "DOCUMENTED",
  "ESTIMATED",
  "NOT_APPLICABLE"
]);
function record2(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function finiteScalar(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function finiteNumber2(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function positive6(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
function nonNegative5(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function nonEmpty6(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function fresh2(observedAtMs, maximumAgeMs, nowMs) {
  return positive6(observedAtMs) && positive6(maximumAgeMs) && observedAtMs <= nowMs && nowMs - observedAtMs <= maximumAgeMs;
}
function abortSignal(value) {
  return value instanceof AbortSignal ? value : void 0;
}
function freeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}
function exactSha4(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
}
function nonEmptyStrings(value) {
  return Array.isArray(value) && value.length > 0 && value.every(nonEmpty6);
}
function normalizedFundingSymbol(value) {
  if (!nonEmpty6(value)) return null;
  try {
    return normalizeBitgetFuturesSymbol(value);
  } catch {
    return null;
  }
}
function blockedFundingHorizonResult(blockers, partial = {}) {
  return freeze({
    schemaVersion: AUTHORITATIVE_PAPER_FUNDING_HORIZON_COST_VERSION,
    status: "BLOCKED_DATA",
    blockers: [...new Set(blockers)],
    evidenceId: null,
    market: null,
    symbol: null,
    direction: null,
    signalId: null,
    strategyId: null,
    researchCodeSha: null,
    riskPolicyId: null,
    riskPolicyVersion: null,
    costPolicyId: null,
    entryTimestampMs: null,
    exitTimestampMs: null,
    holdingHorizonMs: null,
    positionNotional: null,
    fundingRateDecimal: null,
    fundingIntervalHours: null,
    nextFundingTimestampMs: null,
    observedAtMs: null,
    maximumAgeMs: null,
    ageMs: null,
    freshness: null,
    source: null,
    provenance: [],
    scheduledSettlementCount: null,
    knownComponentCount: 0,
    projectedComponentCount: 0,
    unknownComponentCount: 0,
    components: [],
    fundingCostEvidence: null,
    realizedFundingCostPercent: null,
    reconciliation: null,
    unknownIsZero: false,
    currentRateReplicatedAcrossFutureIntervals: false,
    projectedIsRealized: false,
    executionAuthority: "NONE",
    privateApiAllowed: false,
    liveTrading: false,
    realOrderCount: 0,
    ...partial
  });
}
function buildAuthoritativePaperFundingHoldingHorizonCost(input) {
  const nowMs = positive6(input?.nowMs) ? input.nowMs : Date.now();
  const maximumAgeMs = positive6(input?.maximumAgeMs) ? input.maximumAgeMs : PUBLIC_L2_MAXIMUM_AGE_MS;
  const candidate = record2(input?.candidate);
  const signal = record2(candidate?.signal);
  const strategyIdentity = record2(signal?.strategyIdentity);
  const riskPolicy2 = record2(input?.riskPolicy);
  const publicEvidence = record2(input?.publicEvidence);
  const blockers = [];
  const market = signal?.market === "CRYPTO_FUTURES" ? "CRYPTO_FUTURES" : null;
  const symbol = normalizedFundingSymbol(signal?.symbol);
  const direction = signal?.direction === "LONG" || signal?.direction === "SHORT" ? signal.direction : null;
  const signalId2 = nonEmpty6(signal?.signalId) ? signal.signalId.trim() : null;
  const strategyId = nonEmpty6(strategyIdentity?.strategyId) ? strategyIdentity.strategyId.trim() : null;
  const candidateResearchSha = exactSha4(strategyIdentity?.researchCodeSha) ? strategyIdentity.researchCodeSha : null;
  const candidateCostPolicyId = nonEmpty6(strategyIdentity?.costPolicyVersion) ? strategyIdentity.costPolicyVersion.trim() : null;
  const riskPolicyId = nonEmpty6(riskPolicy2?.policyId) ? riskPolicy2.policyId.trim() : null;
  const riskPolicyVersion = nonEmpty6(riskPolicy2?.policyVersion) ? riskPolicy2.policyVersion.trim() : null;
  const riskPolicySource = nonEmpty6(riskPolicy2?.source) ? riskPolicy2.source.trim() : null;
  const riskPolicyProvenance = nonEmptyStrings(riskPolicy2?.provenance) ? Object.freeze(riskPolicy2.provenance.map((value) => value.trim())) : null;
  const costPolicyId = nonEmpty6(input?.costPolicyId) ? input.costPolicyId.trim() : null;
  const researchCodeSha = exactSha4(input?.researchCodeSha) ? input.researchCodeSha : null;
  const entryTimestampMs = finiteNumber2(input?.entryTimestampMs);
  const exitTimestampMs = finiteNumber2(input?.expectedExitTimestampMs);
  const positionNotional = finiteNumber2(input?.positionNotional);
  if (!positive6(nowMs) || !positive6(maximumAgeMs)) blockers.push("FUNDING_COST_CLOCK_INVALID");
  if (!candidate || !signal || !strategyIdentity || !signalId2 || !strategyId) {
    blockers.push("CANONICAL_FUNDING_CANDIDATE_IDENTITY_REQUIRED");
  }
  if (!market) blockers.push("NON_FUNDING_MARKET");
  if (!symbol) blockers.push("CANONICAL_FUNDING_SYMBOL_REQUIRED");
  if (!direction) blockers.push("CANONICAL_FUNDING_DIRECTION_REQUIRED");
  if (candidate?.executionAuthority !== "NONE" || candidate?.liveOrderAllowed !== false || candidate?.privateTradingApiAllowed !== false || candidate?.orderSubmitted !== false || candidate?.exchangeRequestSent !== false) {
    blockers.push("CANONICAL_FUNDING_CANDIDATE_SAFETY_INVALID");
  }
  if (!researchCodeSha || !candidateResearchSha || researchCodeSha !== candidateResearchSha) {
    blockers.push("FUNDING_RESEARCH_SHA_MISMATCH");
  }
  if (!costPolicyId || !candidateCostPolicyId || costPolicyId !== candidateCostPolicyId) {
    blockers.push("FUNDING_COST_POLICY_ID_MISMATCH");
  }
  const signalTimestampMs = finiteNumber2(signal?.timestampMs);
  const signalTtlMs = finiteNumber2(signal?.ttlMs);
  const candidateExitTimestampMs = finiteNumber2(signal?.expiresAtMs);
  if (!positive6(signalTimestampMs) || !positive6(signalTtlMs) || !positive6(candidateExitTimestampMs) || candidateExitTimestampMs - signalTimestampMs !== signalTtlMs) {
    blockers.push("FUNDING_HOLDING_HORIZON_MISSING_OR_INVALID");
  }
  if (!positive6(entryTimestampMs) || !positive6(exitTimestampMs) || exitTimestampMs <= entryTimestampMs) {
    blockers.push("FUNDING_HOLDING_INTERVAL_MISSING_OR_INVALID");
  }
  if (positive6(signalTimestampMs) && positive6(entryTimestampMs) && entryTimestampMs < signalTimestampMs) {
    blockers.push("FUNDING_ENTRY_PRECEDES_CANDIDATE");
  }
  if (positive6(candidateExitTimestampMs) && exitTimestampMs !== candidateExitTimestampMs) {
    blockers.push("FUNDING_EXIT_HORIZON_NOT_CANONICAL");
  }
  if (!positive6(positionNotional)) blockers.push("FUNDING_POSITION_NOTIONAL_REQUIRED");
  if (!riskPolicy2 || riskPolicy2.schemaVersion !== "authoritative-paper-generic-risk-policy-evidence-v1") {
    blockers.push("FUNDING_RISK_POLICY_IDENTITY_REQUIRED");
  }
  if (!riskPolicyId || !riskPolicyVersion || !riskPolicySource || !riskPolicyProvenance) {
    blockers.push("FUNDING_RISK_POLICY_PROVENANCE_REQUIRED");
  }
  if (!fresh2(Number(riskPolicy2?.observedAtMs), Number(riskPolicy2?.maximumAgeMs), nowMs)) {
    blockers.push("FUNDING_RISK_POLICY_STALE_OR_INVALID");
  }
  if (!researchCodeSha || riskPolicy2?.researchCodeSha !== researchCodeSha) {
    blockers.push("FUNDING_RISK_POLICY_RESEARCH_SHA_MISMATCH");
  }
  if (!Array.isArray(riskPolicy2?.marketScopes) || !riskPolicy2.marketScopes.includes("CRYPTO_FUTURES")) {
    blockers.push("FUNDING_RISK_POLICY_MARKET_SCOPE_MISMATCH");
  }
  if (!strategyId || !Array.isArray(riskPolicy2?.strategyScopes) || !riskPolicy2.strategyScopes.includes(strategyId)) {
    blockers.push("FUNDING_RISK_POLICY_STRATEGY_SCOPE_MISMATCH");
  }
  const riskSymbolScopes = riskPolicy2?.symbolScopes;
  if (symbol && riskSymbolScopes !== "*" && (!Array.isArray(riskSymbolScopes) || !riskSymbolScopes.map(normalizedFundingSymbol).includes(symbol))) {
    blockers.push("FUNDING_RISK_POLICY_SYMBOL_SCOPE_MISMATCH");
  }
  if (!publicEvidence || publicEvidence.provider !== "bitget" || publicEvidence.productType !== "USDT-FUTURES" || publicEvidence.dataQuality !== "ready") {
    blockers.push("AUTHORITATIVE_PUBLIC_FUNDING_SOURCE_REQUIRED");
  }
  const publicSymbol = normalizedFundingSymbol(publicEvidence?.symbol);
  if (!symbol || !publicSymbol || publicSymbol !== symbol) blockers.push("FUNDING_PUBLIC_SYMBOL_MISMATCH");
  const fundingRateDecimal = finiteNumber2(publicEvidence?.fundingRate);
  const fundingIntervalHours = finiteNumber2(publicEvidence?.fundingIntervalHours);
  const nextFundingTimestampMs = finiteNumber2(publicEvidence?.nextFundingUpdateMs);
  const observedAtMs = finiteNumber2(publicEvidence?.observedAtMs);
  if (fundingRateDecimal == null) blockers.push("FUNDING_RATE_MISSING");
  if (!positive6(fundingIntervalHours)) blockers.push("FUNDING_INTERVAL_MISSING_OR_INVALID");
  if (!positive6(nextFundingTimestampMs)) blockers.push("FUNDING_NEXT_TIMESTAMP_MISSING_OR_INVALID");
  if (!positive6(observedAtMs) || !fresh2(observedAtMs, maximumAgeMs, nowMs)) {
    blockers.push("FUNDING_SOURCE_STALE_OR_INVALID");
  }
  if (positive6(observedAtMs) && positive6(entryTimestampMs) && entryTimestampMs < observedAtMs) {
    blockers.push("FUNDING_ENTRY_PRECEDES_SNAPSHOT");
  }
  if (positive6(observedAtMs) && positive6(nextFundingTimestampMs) && nextFundingTimestampMs < observedAtMs) {
    blockers.push("FUNDING_NEXT_TIMESTAMP_PRECEDES_SNAPSHOT");
  }
  if (positive6(entryTimestampMs) && positive6(nextFundingTimestampMs) && nextFundingTimestampMs < entryTimestampMs) {
    blockers.push("FUNDING_NEXT_TIMESTAMP_PRECEDES_ENTRY");
  }
  const partial = {
    market,
    symbol,
    direction,
    signalId: signalId2,
    strategyId,
    researchCodeSha,
    riskPolicyId,
    riskPolicyVersion,
    costPolicyId,
    entryTimestampMs,
    exitTimestampMs,
    holdingHorizonMs: positive6(entryTimestampMs) && positive6(exitTimestampMs) ? exitTimestampMs - entryTimestampMs : null,
    positionNotional: positive6(positionNotional) ? positionNotional : null,
    fundingRateDecimal,
    fundingIntervalHours: positive6(fundingIntervalHours) ? fundingIntervalHours : null,
    nextFundingTimestampMs: positive6(nextFundingTimestampMs) ? nextFundingTimestampMs : null,
    observedAtMs: positive6(observedAtMs) ? observedAtMs : null,
    maximumAgeMs,
    ageMs: positive6(observedAtMs) && nowMs >= observedAtMs ? nowMs - observedAtMs : null,
    freshness: positive6(observedAtMs) && fresh2(observedAtMs, maximumAgeMs, nowMs) ? "FRESH" : null
  };
  if (blockers.length > 0 || !market || !symbol || !direction || !signalId2 || !strategyId || !researchCodeSha || !riskPolicyId || !riskPolicyVersion || !riskPolicySource || !riskPolicyProvenance || !costPolicyId || !positive6(entryTimestampMs) || !positive6(exitTimestampMs) || !positive6(positionNotional) || fundingRateDecimal == null || !positive6(fundingIntervalHours) || !positive6(nextFundingTimestampMs) || !positive6(observedAtMs)) {
    return blockedFundingHorizonResult(blockers, partial);
  }
  const intervalMs = fundingIntervalHours * 60 * 6e4;
  const scheduledSettlementCount = nextFundingTimestampMs > exitTimestampMs ? 0 : 1 + Math.floor((exitTimestampMs - nextFundingTimestampMs) / intervalMs);
  if (!Number.isSafeInteger(scheduledSettlementCount) || scheduledSettlementCount < 0 || scheduledSettlementCount > 1e3) {
    return blockedFundingHorizonResult(["FUNDING_SETTLEMENT_COUNT_INVALID"], partial);
  }
  const fundingTimestamps = Object.freeze(Array.from(
    { length: scheduledSettlementCount },
    (_, index) => nextFundingTimestampMs + index * intervalMs
  ));
  const ratePercent = fundingRateDecimal * 100;
  const signedCostPercent = scheduledSettlementCount === 0 ? 0 : direction === "LONG" ? ratePercent : -ratePercent;
  const executionCostPercent = Math.max(0, signedCostPercent);
  const creditPercent = Math.max(0, -signedCostPercent);
  const signedCostAmount = positionNotional * signedCostPercent / 100;
  const executionCostAmount = positionNotional * executionCostPercent / 100;
  const creditAmount = positionNotional * creditPercent / 100;
  const source = "BITGET_PUBLIC_V2_CURRENT_FUNDING_RATE_HOLDING_HORIZON_V1";
  const provenance = Object.freeze([
    "BITGET_PUBLIC_API_V2_MIX_MARKET_CURRENT_FUND_RATE",
    "BITGET_PUBLIC_CURRENT_FUNDING_RATE_SNAPSHOT",
    "BITGET_PUBLIC_CURRENT_FUNDING_RATE_INTERVAL",
    "BITGET_PUBLIC_CURRENT_FUNDING_NEXT_UPDATE",
    "CANONICAL_CANDIDATE_EXIT_HORIZON",
    `STRATEGY:${strategyId}`,
    `RISK_POLICY:${riskPolicyId}:${riskPolicyVersion}`,
    `COST_POLICY:${costPolicyId}`,
    riskPolicySource,
    ...riskPolicyProvenance
  ]);
  const evidenceId = [
    AUTHORITATIVE_PAPER_FUNDING_HORIZON_COST_VERSION,
    signalId2,
    strategyId,
    symbol,
    direction,
    entryTimestampMs,
    exitTimestampMs,
    nextFundingTimestampMs,
    positionNotional,
    researchCodeSha,
    riskPolicyId,
    costPolicyId
  ].join(":");
  const laterUnknownSettlementCount = Math.max(0, scheduledSettlementCount - 1);
  const components = [];
  if (scheduledSettlementCount === 0) {
    components.push({
      componentClass: "KNOWN_COMPONENT",
      settlementCount: 0,
      firstFundingTimestampMs: null,
      lastFundingTimestampMs: null,
      fundingRateDecimal: 0,
      signedCostPercent: 0,
      executionCostPercent: 0,
      creditPercent: 0,
      signedCostAmount: 0,
      executionCostAmount: 0,
      creditAmount: 0,
      realized: false,
      source: "NO_FUNDING_SETTLEMENT_WITHIN_CANONICAL_HOLDING_HORIZON"
    });
  } else {
    components.push({
      componentClass: "PROJECTED_COMPONENT",
      settlementCount: 1,
      firstFundingTimestampMs: nextFundingTimestampMs,
      lastFundingTimestampMs: nextFundingTimestampMs,
      fundingRateDecimal,
      signedCostPercent,
      executionCostPercent,
      creditPercent,
      signedCostAmount,
      executionCostAmount,
      creditAmount,
      realized: false,
      source: "BITGET_PUBLIC_V2_CURRENT_RATE_FOR_NEXT_FUNDING_TIMESTAMP_ONLY"
    });
  }
  if (laterUnknownSettlementCount > 0) {
    components.push({
      componentClass: "UNKNOWN_COMPONENT",
      settlementCount: laterUnknownSettlementCount,
      firstFundingTimestampMs: fundingTimestamps[1] ?? null,
      lastFundingTimestampMs: fundingTimestamps.at(-1) ?? null,
      fundingRateDecimal: null,
      signedCostPercent: null,
      executionCostPercent: null,
      creditPercent: null,
      signedCostAmount: null,
      executionCostAmount: null,
      creditAmount: null,
      realized: false,
      source: "FUTURE_FUNDING_RATE_NOT_YET_OBSERVED"
    });
  }
  const present = laterUnknownSettlementCount === 0;
  const fundingCostEvidence = present ? freeze({
    valuePercent: executionCostPercent,
    quality: "ESTIMATED",
    source,
    observedAtMs,
    evidenceId,
    evidenceClass: scheduledSettlementCount === 0 ? "KNOWN_COMPONENT" : "PROJECTED_COMPONENT",
    modelId: AUTHORITATIVE_PAPER_FUNDING_HORIZON_COST_VERSION,
    modelVersion: AUTHORITATIVE_PAPER_FUNDING_HORIZON_COST_VERSION,
    provenance,
    maximumAgeMs,
    scheduledSettlementCount,
    signedCostPercent,
    creditPercent,
    projectedIsRealized: false,
    riskPolicyIdentity: freeze({
      policyId: riskPolicyId,
      policyVersion: riskPolicyVersion,
      source: riskPolicySource,
      researchCodeSha
    })
  }) : null;
  const referenceBlockers = present ? [] : ["FUTURE_FUNDING_RATE_UNKNOWN_FOR_LATER_BOUNDARIES"];
  return freeze({
    schemaVersion: AUTHORITATIVE_PAPER_FUNDING_HORIZON_COST_VERSION,
    status: present ? "PRESENT" : "REFERENCE_ONLY",
    blockers: referenceBlockers,
    evidenceId,
    ...partial,
    source,
    provenance,
    scheduledSettlementCount,
    knownComponentCount: scheduledSettlementCount === 0 ? 1 : 0,
    projectedComponentCount: scheduledSettlementCount > 0 ? 1 : 0,
    unknownComponentCount: laterUnknownSettlementCount,
    components: Object.freeze(components.map((component) => freeze(component))),
    fundingCostEvidence,
    realizedFundingCostPercent: null,
    reconciliation: freeze({
      evidenceId,
      signalId: signalId2,
      strategyId,
      researchCodeSha,
      riskPolicyId,
      costPolicyId,
      entryTimestampMs,
      exitTimestampMs,
      fundingTimestamps,
      laterUnknownSettlementCount
    }),
    unknownIsZero: false,
    currentRateReplicatedAcrossFutureIntervals: false,
    projectedIsRealized: false,
    executionAuthority: "NONE",
    privateApiAllowed: false,
    liveTrading: false,
    realOrderCount: 0
  });
}
function scannerExecutionIdentity(context) {
  const card = record2(context?.card);
  if (!card || context?.market !== "CRYPTO_FUTURES") return null;
  const signalId2 = nonEmpty6(card.signalId) ? card.signalId.trim() : null;
  const direction = card.action === "LONG" || card.action === "SHORT" ? card.action : null;
  if (!signalId2 || !nonEmpty6(card.symbol) || !direction) return null;
  try {
    return freeze({ signalId: signalId2, symbol: normalizeBitgetFuturesSymbol(card.symbol), direction });
  } catch {
    return null;
  }
}
function validDepthLevel(value) {
  if (!Array.isArray(value) || value.length < 2) return false;
  const price = finiteScalar(value[0]);
  const size = finiteScalar(value[1]);
  return positive6(price) && positive6(size);
}
function normalizedLevels(value) {
  return Array.isArray(value) ? Object.freeze(value.filter(validDepthLevel).map((level) => Object.freeze([level[0], level[1]]))) : Object.freeze([]);
}
function bitgetPublicL2Url(symbol) {
  const url = new URL("/api/v3/market/orderbook", BITGET_BASE_URL);
  url.search = new URLSearchParams({
    category: "USDT-FUTURES",
    symbol: normalizeBitgetFuturesSymbol(symbol),
    limit: PUBLIC_L2_LIMIT
  }).toString();
  return url;
}
function validatedSizingSnapshot(sizing, identity2, nowMs) {
  const policy = sizing?.riskPolicy;
  const valid = sizing?.schemaVersion === AUTHORITATIVE_PAPER_EXECUTION_SIZING_EVIDENCE_VERSION && sizing.signalId === identity2.signalId && sizing.symbol === identity2.symbol && sizing.direction === identity2.direction && positive6(sizing.targetQuantity) && nonEmpty6(sizing.source) && fresh2(sizing.observedAtMs, sizing.maximumAgeMs, nowMs) && policy?.schemaVersion === "authoritative-paper-risk-policy-evidence-v1" && positive6(policy.leverage) && positive6(policy.riskPercent) && policy.riskPercent <= 1 && (policy.marginMode === "isolated" || policy.marginMode === "cross") && nonEmpty6(policy.source) && fresh2(policy.observedAtMs, policy.maximumAgeMs, nowMs);
  if (!valid) return null;
  return freeze({
    schemaVersion: sizing.schemaVersion,
    signalId: sizing.signalId,
    symbol: sizing.symbol,
    direction: sizing.direction,
    targetQuantity: sizing.targetQuantity,
    riskPolicy: {
      schemaVersion: policy.schemaVersion,
      leverage: policy.leverage,
      riskPercent: policy.riskPercent,
      marginMode: policy.marginMode,
      source: policy.source.trim(),
      observedAtMs: policy.observedAtMs,
      maximumAgeMs: policy.maximumAgeMs
    },
    source: sizing.source.trim(),
    observedAtMs: sizing.observedAtMs,
    maximumAgeMs: sizing.maximumAgeMs
  });
}
async function collectAuthoritativePaperExecutionObservationInput(input) {
  if (typeof input?.fetchPublicJson !== "function") throw new TypeError("PUBLIC_L2_FETCH_REQUIRED");
  const now = input.now ?? Date.now;
  if (typeof now !== "function") throw new TypeError("PUBLIC_L2_CLOCK_REQUIRED");
  const identity2 = scannerExecutionIdentity(input.context);
  const requestStartedAtMs = now();
  if (!identity2 || !positive6(requestStartedAtMs)) return null;
  const sizing = validatedSizingSnapshot(input.sizingEvidence, identity2, requestStartedAtMs);
  if (!sizing) return null;
  const payload = record2(await input.fetchPublicJson(bitgetPublicL2Url(identity2.symbol), {
    provider: "bitget",
    signal: abortSignal(input.context.signal)
  }));
  const requestCompletedAtMs = now();
  if (!positive6(requestCompletedAtMs) || requestCompletedAtMs < requestStartedAtMs) return null;
  if (!payload || payload.code !== "00000") return null;
  const data = record2(payload.data);
  const observedAtMs = finiteScalar(data?.ts);
  const bids = normalizedLevels(data?.b);
  const asks = normalizedLevels(data?.a);
  if (!observedAtMs || observedAtMs > requestCompletedAtMs || requestCompletedAtMs - observedAtMs > PUBLIC_L2_MAXIMUM_AGE_MS || bids.length === 0 || asks.length === 0) return null;
  return freeze({
    executionEvidenceInput: {
      source: "BITGET_PUBLIC_UTA_V3_ORDERBOOK",
      market: "CRYPTO_FUTURES",
      symbol: identity2.symbol,
      direction: identity2.direction,
      targetQuantity: sizing.targetQuantity,
      bids,
      asks,
      observedAtMs,
      requestStartedAtMs,
      requestCompletedAtMs,
      maximumAgeMs: PUBLIC_L2_MAXIMUM_AGE_MS,
      provenance: Object.freeze(["SIMULATED", "public-L2", "bitget-public-uta-v3-orderbook"]),
      calibratedFillModel: null
    },
    riskPolicy: sizing.riskPolicy,
    nowMs: requestCompletedAtMs
  });
}
function unavailable(unit = "PERCENT") {
  return freeze({
    state: "UNAVAILABLE",
    value: null,
    unit,
    quality: null,
    source: null,
    observedAtMs: null,
    countsAsExecutionCost: false,
    unavailableIsZero: false
  });
}
function componentFromPercentEvidence(value, nowMs, maximumAgeMs) {
  if (!value || !nonNegative5(value.valuePercent) || !nonEmpty6(value.source) || !COST_EVIDENCE_QUALITIES.has(value.quality) || !fresh2(value.observedAtMs, maximumAgeMs, nowMs) || value.quality === "NOT_APPLICABLE") return null;
  return freeze({
    state: "PRESENT",
    value: value.valuePercent,
    unit: "PERCENT",
    quality: value.quality,
    source: value.source.trim(),
    observedAtMs: value.observedAtMs,
    countsAsExecutionCost: true,
    unavailableIsZero: false
  });
}
function publicPercent(value, quality, source, observedAtMs, nowMs, maximumAgeMs) {
  return value != null && value >= 0 && observedAtMs != null && fresh2(observedAtMs, maximumAgeMs, nowMs) ? freeze({
    state: "PRESENT",
    value,
    unit: "PERCENT",
    quality,
    source,
    observedAtMs,
    countsAsExecutionCost: true,
    unavailableIsZero: false
  }) : unavailable();
}
function referenceOnly(value, unit, quality, source, observedAtMs, nowMs, maximumAgeMs) {
  return (value == null || Number.isFinite(value)) && source && observedAtMs != null && fresh2(observedAtMs, maximumAgeMs, nowMs) ? freeze({
    state: "REFERENCE_ONLY",
    value,
    unit,
    quality,
    source,
    observedAtMs,
    countsAsExecutionCost: false,
    unavailableIsZero: false
  }) : unavailable(unit);
}
function spreadPercent2(publicEvidence) {
  const bid = publicEvidence?.bidPrice;
  const ask = publicEvidence?.askPrice;
  if (!positive6(bid) || !positive6(ask) || ask < bid) return null;
  const midpoint = (bid + ask) / 2;
  return midpoint > 0 ? (ask - bid) / midpoint * 100 : null;
}
function observationRecord(observation) {
  return record2(observation);
}
function resolvedSupplementalCostInput(input, nowMs, maximumAgeMs) {
  if (!input || !nonEmpty6(input.costPolicyId) || !positive6(input.observedAtMs) || !fresh2(input.observedAtMs, maximumAgeMs, nowMs)) return null;
  const latency = componentFromPercentEvidence(input.latency, nowMs, maximumAgeMs);
  const liquidityImpact = componentFromPercentEvidence(input.liquidityImpact, nowMs, maximumAgeMs);
  const partialFillImpact = componentFromPercentEvidence(input.partialFillImpact, nowMs, maximumAgeMs);
  const funding = componentFromPercentEvidence(input.funding, nowMs, maximumAgeMs);
  if (!latency || !liquidityImpact || !partialFillImpact || !funding) return null;
  return freeze({
    costPolicyId: input.costPolicyId.trim(),
    observedAtMs: input.observedAtMs,
    latency: input.latency,
    liquidityImpact: input.liquidityImpact,
    partialFillImpact: input.partialFillImpact,
    funding: input.funding,
    nowMs,
    maximumAgeMs
  });
}
function auditAuthoritativeSupplementalCostSources(input = {}) {
  const nowMs = positive6(input.nowMs) ? input.nowMs : Date.now();
  const maximumAgeMs = positive6(input.maximumAgeMs) ? input.maximumAgeMs : PUBLIC_L2_MAXIMUM_AGE_MS;
  const publicEvidence = input.publicEvidence;
  const execution = observationRecord(input.executionObservation);
  const slippage = record2(execution?.slippage);
  const latency = record2(execution?.latency);
  const liquidity = record2(execution?.liquidity);
  const partialFill = record2(execution?.partialFill);
  const supplemental = input.supplemental;
  const resolved = resolvedSupplementalCostInput(supplemental, nowMs, maximumAgeMs);
  const latencyCost = componentFromPercentEvidence(supplemental?.latency, nowMs, maximumAgeMs);
  const liquidityImpactCost = componentFromPercentEvidence(supplemental?.liquidityImpact, nowMs, maximumAgeMs);
  const partialFillImpactCost = componentFromPercentEvidence(supplemental?.partialFillImpact, nowMs, maximumAgeMs);
  const fundingCost = supplemental?.funding?.quality === "NOT_APPLICABLE" ? null : componentFromPercentEvidence(supplemental?.funding, nowMs, maximumAgeMs);
  const blockers = [];
  if (!supplemental || !nonEmpty6(supplemental.costPolicyId)) {
    blockers.push("SUPPLEMENTAL_COST_POLICY_EVIDENCE_UNAVAILABLE");
  }
  if (!supplemental || !positive6(supplemental.observedAtMs) || !fresh2(supplemental.observedAtMs, maximumAgeMs, nowMs)) {
    blockers.push("SUPPLEMENTAL_COST_OBSERVATION_UNAVAILABLE");
  }
  if (!latencyCost) blockers.push("LATENCY_COST_EVIDENCE_UNAVAILABLE");
  if (!liquidityImpactCost) blockers.push("LIQUIDITY_IMPACT_COST_EVIDENCE_UNAVAILABLE");
  if (!partialFillImpactCost) blockers.push("PARTIAL_FILL_COST_EVIDENCE_UNAVAILABLE");
  if (!fundingCost) blockers.push("FUNDING_EXECUTION_COST_EVIDENCE_UNAVAILABLE");
  const observedAtMs = positive6(publicEvidence?.observedAtMs) ? publicEvidence.observedAtMs : null;
  const slippagePercent = finiteNumber2(slippage?.valuePercent);
  const slippageAtMs = finiteNumber2(slippage?.observedAtMs);
  const slippageQuality = slippage?.quality !== "NOT_APPLICABLE" && COST_EVIDENCE_QUALITIES.has(slippage?.quality) ? slippage?.quality : null;
  const observedRoundTripMs = finiteNumber2(latency?.observedRoundTripMs);
  const latencyAtMs = finiteNumber2(latency?.observedAtMs);
  const visibleLiquidity = finiteNumber2(liquidity?.value);
  const liquidityAtMs = finiteNumber2(liquidity?.observedAtMs);
  const partialFillAtMs = finiteNumber2(partialFill?.observedAtMs);
  const fundingRate = finiteNumber2(publicEvidence?.fundingRate);
  const takerFeeRate = finiteNumber2(publicEvidence?.takerFeeRate);
  const fundingRatePercent = fundingRate == null ? null : fundingRate * 100;
  const components = freeze({
    fees: publicPercent(
      takerFeeRate == null ? null : takerFeeRate * 100,
      "DOCUMENTED",
      "BITGET_PUBLIC_CONTRACT_TAKER_FEE_RATE",
      observedAtMs,
      nowMs,
      maximumAgeMs
    ),
    spread: publicPercent(
      spreadPercent2(publicEvidence),
      "OBSERVED",
      "BITGET_PUBLIC_BEST_BID_ASK",
      positive6(publicEvidence?.tickerTimestampMs) ? publicEvidence.tickerTimestampMs : null,
      nowMs,
      maximumAgeMs
    ),
    slippage: slippagePercent != null && slippagePercent >= 0 && slippageQuality != null && nonEmpty6(slippage?.source) && slippageAtMs != null && fresh2(slippageAtMs, maximumAgeMs, nowMs) ? freeze({
      state: "PRESENT",
      value: slippagePercent,
      unit: "PERCENT",
      quality: slippageQuality,
      source: String(slippage.source),
      observedAtMs: slippageAtMs,
      countsAsExecutionCost: true,
      unavailableIsZero: false
    }) : unavailable(),
    latency: latencyCost ?? referenceOnly(
      observedRoundTripMs,
      "MILLISECONDS",
      "OBSERVED_DURATION_ONLY",
      nonEmpty6(latency?.source) ? latency.source : null,
      latencyAtMs,
      nowMs,
      maximumAgeMs
    ),
    liquidityImpact: liquidityImpactCost ?? referenceOnly(
      visibleLiquidity,
      "QUANTITY",
      "OBSERVED_PUBLIC_DEPTH",
      nonEmpty6(liquidity?.source) ? liquidity.source : null,
      liquidityAtMs,
      nowMs,
      maximumAgeMs
    ),
    partialFillImpact: partialFillImpactCost ?? referenceOnly(
      null,
      "RATIO",
      "OBSERVED_PUBLIC_DEPTH",
      nonEmpty6(partialFill?.source) ? partialFill.source : null,
      partialFillAtMs,
      nowMs,
      maximumAgeMs
    ),
    funding: fundingCost ?? referenceOnly(
      fundingRatePercent,
      "PERCENT",
      "OBSERVED",
      fundingRatePercent == null ? null : "BITGET_PUBLIC_CURRENT_FUNDING_RATE_SNAPSHOT",
      observedAtMs,
      nowMs,
      maximumAgeMs
    )
  });
  if (components.fees.state !== "PRESENT") blockers.push("FEE_COST_EVIDENCE_UNAVAILABLE");
  if (components.spread.state !== "PRESENT") blockers.push("SPREAD_COST_EVIDENCE_UNAVAILABLE");
  if (components.slippage.state !== "PRESENT") blockers.push("SLIPPAGE_COST_EVIDENCE_UNAVAILABLE");
  const fullCostReady = resolved != null && Object.values(components).every((component) => component.state === "PRESENT" && component.countsAsExecutionCost);
  return freeze({
    schemaVersion: AUTHORITATIVE_PAPER_EXECUTION_COST_SOURCES_VERSION,
    status: fullCostReady ? "PRESENT" : "MISSING",
    fullCostReady,
    components,
    supplementalCostInput: resolved,
    blockers: Object.freeze(blockers),
    unknownIsZero: false,
    unavailableCostConvertedToZero: false
  });
}
var AUTHORITATIVE_PAPER_EXECUTION_COST_SOURCES_SAFETY = Object.freeze({
  schemaVersion: AUTHORITATIVE_PAPER_EXECUTION_COST_SOURCES_VERSION,
  executionMode: "SIMULATED_EXECUTION_ONLY",
  executionAuthority: "NONE",
  publicL2Only: true,
  publicDepthIsFillProof: false,
  realFillObserved: false,
  realFillClaimAllowed: false,
  liveSubmittedExecutionSampleCredit: 0,
  unavailableCostConvertedToZero: false,
  privateApiAllowed: false,
  liveTrading: false,
  orderSubmissionAllowed: false,
  financialMutationAllowed: false
});

// src/services/authoritative-paper-latency-cost-evidence.service.ts
var AUTHORITATIVE_PAPER_LATENCY_COST_EVIDENCE_VERSION = "authoritative-paper-latency-cost-evidence-v1";
var DEFAULT_MAXIMUM_AGE_MS = 3e4;
var DEFAULT_MAXIMUM_REQUEST_DURATION_MS = 3e4;
var DEFAULT_MAXIMUM_POST_OBSERVATION_ATTEMPTS = 3;
var EXACT_SHA = /^[0-9a-f]{40}$/u;
var BITGET_PUBLIC_BASE_URL = "https://api.bitget.com";
function finite11(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function positive7(value) {
  return finite11(value) && value > 0;
}
function nonEmpty7(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function canonicalSymbol(value) {
  if (!nonEmpty7(value)) return null;
  const symbol = value.trim().toUpperCase().replace(/[^A-Z0-9]/gu, "");
  return symbol.length > 4 && symbol.endsWith("USDT") ? symbol : null;
}
function exactSha5(value) {
  return typeof value === "string" && EXACT_SHA.test(value.trim().toLowerCase());
}
function record3(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function scalar(value) {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function topPrice(value) {
  if (!Array.isArray(value) || !Array.isArray(value[0])) return null;
  const price = scalar(value[0][0]);
  return positive7(price) ? price : null;
}
async function readBitgetPublicLatencyMidpointQuote(input) {
  if (typeof input?.fetchPublicJson !== "function") throw new TypeError("PUBLIC_MIDPOINT_FETCH_REQUIRED");
  const symbol = canonicalSymbol(input?.symbol);
  const researchCodeSha = String(input?.researchCodeSha ?? "").trim().toLowerCase();
  if (input?.market !== "CRYPTO_FUTURES" || !symbol || !exactSha5(researchCodeSha) || input?.phase !== "PRE" && input?.phase !== "POST" || !Number.isInteger(input?.attempt) || input.attempt < 1 || input.attempt > 5) return null;
  const url = new URL("/api/v3/market/orderbook", BITGET_PUBLIC_BASE_URL);
  url.search = new URLSearchParams({
    category: "USDT-FUTURES",
    symbol,
    limit: "1"
  }).toString();
  const payload = record3(await input.fetchPublicJson(url, {
    provider: "bitget",
    signal: input.signal
  }));
  const data = record3(payload?.data);
  const observedAtMs = scalar(data?.ts);
  const bidPrice = topPrice(data?.b);
  const askPrice = topPrice(data?.a);
  if (payload?.code !== "00000" || !positive7(observedAtMs) || !positive7(bidPrice) || !positive7(askPrice) || askPrice < bidPrice) return null;
  return Object.freeze({
    market: "CRYPTO_FUTURES",
    symbol,
    researchCodeSha,
    observationId: [
      "bitget-public-uta-v3-orderbook-bbo",
      input.phase.toLowerCase(),
      String(input.attempt),
      symbol,
      String(observedAtMs),
      String(bidPrice),
      String(askPrice)
    ].join(":"),
    bidPrice,
    askPrice,
    observedAtMs,
    source: `BITGET_PUBLIC_UTA_V3_ORDERBOOK_BBO_${input.phase}`,
    endpointClass: "PUBLIC_MARKET",
    privateApiUsed: false
  });
}
function blocked4(blockers) {
  return Object.freeze({
    schemaVersion: AUTHORITATIVE_PAPER_LATENCY_COST_EVIDENCE_VERSION,
    status: "BLOCKED_DATA",
    evidence: null,
    observedRoundTripMs: null,
    signedMidpointMovePercent: null,
    adverseMovePercent: null,
    blockers: Object.freeze([...new Set(blockers)]),
    executionAuthority: "NONE",
    privateApiUsed: false,
    liveTrading: false,
    realFillObserved: false,
    unknownCostIsZero: false
  });
}
function observationBlockers(phase, value, identity2) {
  const prefix = `LATENCY_${phase}_REQUEST`;
  if (!value) return [`${prefix}_MIDPOINT_UNAVAILABLE`];
  const blockers = [];
  if (!positive7(value.midpoint) || !positive7(value.observedAtMs) || !nonEmpty7(value.source) || !nonEmpty7(value.observationId)) blockers.push(`${prefix}_MIDPOINT_UNAVAILABLE`);
  if (value.evidenceClass !== "PUBLIC_MIDPOINT") blockers.push(`${prefix}_EVIDENCE_CLASS_INVALID`);
  if (value.endpointClass !== "PUBLIC_MARKET" || value.privateApiUsed !== false) {
    blockers.push(`${prefix}_PUBLIC_MARKET_EVIDENCE_REQUIRED`);
  }
  if (value.market !== identity2.market) blockers.push(`${prefix}_MARKET_MISMATCH`);
  if (canonicalSymbol(value.symbol) !== canonicalSymbol(identity2.symbol)) blockers.push(`${prefix}_SYMBOL_MISMATCH`);
  if (!exactSha5(value.researchCodeSha) || value.researchCodeSha.trim().toLowerCase() !== identity2.researchCodeSha.trim().toLowerCase()) {
    blockers.push(`${prefix}_RESEARCH_SHA_MISMATCH`);
  }
  return blockers;
}
function buildAuthoritativePaperLatencyCostEvidence(input) {
  const nowMs = positive7(input?.nowMs) ? input.nowMs : Date.now();
  const maximumAgeMs = positive7(input?.maximumAgeMs) ? input.maximumAgeMs : DEFAULT_MAXIMUM_AGE_MS;
  const maximumRequestDurationMs = positive7(input?.maximumRequestDurationMs) ? input.maximumRequestDurationMs : DEFAULT_MAXIMUM_REQUEST_DURATION_MS;
  const blockers = [];
  const symbol = canonicalSymbol(input?.symbol);
  const identity2 = Object.freeze({
    market: input?.market,
    symbol: symbol ?? "",
    researchCodeSha: String(input?.researchCodeSha ?? "").trim().toLowerCase()
  });
  if (input?.direction !== "LONG" && input?.direction !== "SHORT") blockers.push("LATENCY_DIRECTION_INVALID");
  if (input?.market !== "CRYPTO_FUTURES") blockers.push("LATENCY_MARKET_INVALID");
  if (!symbol) blockers.push("LATENCY_SYMBOL_INVALID");
  if (!exactSha5(input?.researchCodeSha)) blockers.push("LATENCY_RESEARCH_SHA_INVALID");
  if (!positive7(nowMs)) blockers.push("LATENCY_CLOCK_INVALID");
  if (!positive7(input?.requestStartedAtMs) || !positive7(input?.requestCompletedAtMs) || input.requestCompletedAtMs <= input.requestStartedAtMs) {
    blockers.push("LATENCY_REQUEST_TIMING_INVALID");
  }
  if (positive7(input?.requestStartedAtMs) && input.requestStartedAtMs > nowMs || positive7(input?.requestCompletedAtMs) && input.requestCompletedAtMs > nowMs) {
    blockers.push("LATENCY_REQUEST_TIMING_FROM_FUTURE");
  }
  const roundTripMs = positive7(input?.requestStartedAtMs) && positive7(input?.requestCompletedAtMs) && input.requestCompletedAtMs > input.requestStartedAtMs ? input.requestCompletedAtMs - input.requestStartedAtMs : null;
  if (roundTripMs != null && roundTripMs > maximumRequestDurationMs) {
    blockers.push("LATENCY_REQUEST_DURATION_EXCEEDS_POLICY");
  }
  const pre = input?.preRequest;
  const post = input?.postRequest;
  blockers.push(...observationBlockers("PRE", pre, identity2));
  blockers.push(...observationBlockers("POST", post, identity2));
  if (positive7(pre?.observedAtMs) && pre.observedAtMs > nowMs) {
    blockers.push("LATENCY_PRE_REQUEST_EVIDENCE_FROM_FUTURE");
  } else if (positive7(pre?.observedAtMs) && nowMs - pre.observedAtMs > maximumAgeMs) {
    blockers.push("LATENCY_PRE_REQUEST_EVIDENCE_STALE");
  }
  if (positive7(post?.observedAtMs) && post.observedAtMs > nowMs) {
    blockers.push("LATENCY_POST_REQUEST_EVIDENCE_FROM_FUTURE");
  } else if (positive7(post?.observedAtMs) && nowMs - post.observedAtMs > maximumAgeMs) {
    blockers.push("LATENCY_POST_REQUEST_EVIDENCE_STALE");
  }
  if (positive7(pre?.observedAtMs) && positive7(input?.requestStartedAtMs) && pre.observedAtMs > input.requestStartedAtMs) {
    blockers.push("LATENCY_PRE_REQUEST_TIMESTAMP_NOT_BRACKETING_REQUEST");
  }
  if (positive7(post?.observedAtMs) && positive7(input?.requestCompletedAtMs) && post.observedAtMs < input.requestCompletedAtMs) {
    blockers.push("LATENCY_POST_REQUEST_TIMESTAMP_NOT_BRACKETING_REQUEST");
  }
  if (positive7(pre?.observedAtMs) && positive7(post?.observedAtMs) && post.observedAtMs <= pre.observedAtMs) {
    blockers.push("LATENCY_MIDPOINT_OBSERVATION_ORDER_INVALID");
  }
  if (pre && post && (pre.observationId === post.observationId || pre.observedAtMs === post.observedAtMs)) {
    blockers.push("LATENCY_REUSED_MIDPOINT_OBSERVATION");
  }
  if (blockers.length > 0 || !pre || !post) return blocked4(blockers);
  const signedMovePercent = input.direction === "LONG" ? (post.midpoint - pre.midpoint) / pre.midpoint * 100 : (pre.midpoint - post.midpoint) / pre.midpoint * 100;
  const adverseMovePercent = Math.max(0, signedMovePercent);
  const evidence = Object.freeze({
    valuePercent: adverseMovePercent,
    quality: "ESTIMATED",
    source: `PUBLIC_MIDPOINT_ADVERSE_MOVE_OVER_OBSERVED_REQUEST_LATENCY:${pre.source.trim()}->${post.source.trim()}`,
    observedAtMs: post.observedAtMs
  });
  return Object.freeze({
    schemaVersion: AUTHORITATIVE_PAPER_LATENCY_COST_EVIDENCE_VERSION,
    status: "PRESENT",
    evidence,
    observedRoundTripMs: roundTripMs,
    signedMidpointMovePercent: signedMovePercent,
    adverseMovePercent,
    blockers: Object.freeze([]),
    executionAuthority: "NONE",
    privateApiUsed: false,
    liveTrading: false,
    realFillObserved: false,
    unknownCostIsZero: false
  });
}
function quoteObservation(value) {
  if (!value || !positive7(value.bidPrice) || !positive7(value.askPrice) || value.askPrice < value.bidPrice) return null;
  return Object.freeze({
    market: value.market,
    symbol: value.symbol,
    researchCodeSha: value.researchCodeSha,
    observationId: value.observationId,
    midpoint: (value.bidPrice + value.askPrice) / 2,
    observedAtMs: value.observedAtMs,
    source: value.source,
    evidenceClass: "PUBLIC_MIDPOINT",
    endpointClass: value.endpointClass,
    privateApiUsed: value.privateApiUsed
  });
}
async function collectAuthoritativePaperLatencyCostEvidence(input) {
  if (typeof input?.readPublicMidpointQuote !== "function") throw new TypeError("PUBLIC_MIDPOINT_READER_REQUIRED");
  if (typeof input?.executeMeasuredPublicRequest !== "function") throw new TypeError("MEASURED_PUBLIC_REQUEST_REQUIRED");
  const now = input.now ?? Date.now;
  if (typeof now !== "function") throw new TypeError("LATENCY_CLOCK_REQUIRED");
  const attempts = Number.isInteger(input.maximumPostObservationAttempts) && Number(input.maximumPostObservationAttempts) > 0 && Number(input.maximumPostObservationAttempts) <= 5 ? Number(input.maximumPostObservationAttempts) : DEFAULT_MAXIMUM_POST_OBSERVATION_ATTEMPTS;
  const preRequest = quoteObservation(await input.readPublicMidpointQuote("PRE", 1));
  const requestStartedAtMs = now();
  const requestResult = await input.executeMeasuredPublicRequest();
  const requestCompletedAtMs = now();
  let postRequest = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    postRequest = quoteObservation(await input.readPublicMidpointQuote("POST", attempt));
    if (postRequest && positive7(requestCompletedAtMs) && postRequest.observedAtMs >= requestCompletedAtMs && (!preRequest || postRequest.observedAtMs > preRequest.observedAtMs && postRequest.observationId !== preRequest.observationId)) break;
  }
  const nowMs = now();
  const latency = buildAuthoritativePaperLatencyCostEvidence({
    market: input.market,
    symbol: input.symbol,
    researchCodeSha: input.researchCodeSha,
    direction: input.direction,
    requestStartedAtMs,
    requestCompletedAtMs,
    preRequest,
    postRequest,
    nowMs,
    maximumAgeMs: input.maximumAgeMs,
    maximumRequestDurationMs: input.maximumRequestDurationMs
  });
  return Object.freeze({
    requestResult,
    latency,
    preRequest,
    postRequest,
    requestStartedAtMs,
    requestCompletedAtMs,
    evaluatedAtMs: nowMs,
    realMeasuredRequestTiming: true,
    executionAuthority: "NONE",
    privateApiUsed: false,
    realFillObserved: false
  });
}
function bindAuthoritativePaperLatencyToSupplementalCostInput(input) {
  const source = input?.sourceSupplementalCostInput;
  const blockers = [...input?.latency?.blockers ?? []];
  if (!source || !nonEmpty7(source.costPolicyId) || !positive7(source.observedAtMs)) {
    blockers.push("SUPPLEMENTAL_COST_INPUT_UNAVAILABLE");
  }
  const latencyEvidence = input?.latency?.status === "PRESENT" ? input.latency.evidence : null;
  if (!latencyEvidence) blockers.push("LATENCY_COST_EVIDENCE_UNAVAILABLE");
  const supplementalCostInput = source == null ? null : Object.freeze({
    ...source,
    latency: latencyEvidence
  });
  return Object.freeze({
    schemaVersion: AUTHORITATIVE_PAPER_LATENCY_COST_EVIDENCE_VERSION,
    status: blockers.length === 0 ? "PRESENT" : "BLOCKED_DATA",
    latencyStatus: latencyEvidence ? "PRESENT" : "BLOCKED_DATA",
    supplementalCostInput,
    blockers: Object.freeze([...new Set(blockers)]),
    otherCostComponentsChanged: false,
    fullCostReadyEvaluated: false,
    executionAuthority: "NONE",
    privateApiUsed: false,
    realFillObserved: false,
    unknownCostIsZero: false
  });
}
var AUTHORITATIVE_PAPER_LATENCY_COST_EVIDENCE_SAFETY = Object.freeze({
  schemaVersion: AUTHORITATIVE_PAPER_LATENCY_COST_EVIDENCE_VERSION,
  publicMarketDataOnly: true,
  observedRequestDurationRequired: true,
  temporalBracketingRequired: true,
  distinctPrePostObservationRequired: true,
  exactMarketSymbolResearchShaBindingRequired: true,
  favorableMoveMayProduceObservedZeroAdverseCost: true,
  missingDataMayProduceZeroCost: false,
  requestDurationMayBeUsedAsPercentCost: false,
  spreadMayBeUsedAsLatencyCost: false,
  bookWalkMayBeUsedAsLatencyCost: false,
  liquidityImpactMayBeUsedAsLatencyCost: false,
  partialFillMayBeUsedAsLatencyCost: false,
  otherCostComponentsMutable: false,
  riskSizingPolicyMutable: false,
  causalExecutionClaimAllowed: false,
  realFillObserved: false,
  executionAuthority: "NONE",
  privateApiAllowed: false,
  liveTrading: false,
  orderSubmissionAllowed: false,
  financialMutationAllowed: false
});

// ../market-prediction-lab/src/bitget-position-tier-v1.js
var BITGET_POSITION_TIER_CONTRACT = Object.freeze({
  schemaVersion: "bitget-position-tier-v1",
  source: "bitget-public-v2-query-position-lever",
  sizedNotionalRequired: true,
  scalarDefaultAllowed: false,
  unknownIsZero: false
});
function finite12(value, code) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(code);
  return parsed;
}
function selectBitgetPositionTier(tiers, sizedNotional) {
  if (!Number.isFinite(sizedNotional) || sizedNotional <= 0) {
    throw new Error("BITGET_POSITION_TIER_SIZED_NOTIONAL_REQUIRED");
  }
  if (!Array.isArray(tiers) || tiers.length === 0) {
    throw new Error("BITGET_POSITION_TIER_SCHEDULE_REQUIRED");
  }
  const normalized = tiers.map((tier, index) => {
    const startUnit = finite12(tier?.startUnit ?? 0, "BITGET_POSITION_TIER_START_INVALID");
    const maintenanceMarginRate = finite12(tier?.keepMarginRate, "BITGET_POSITION_TIER_MMR_INVALID");
    if (startUnit < 0 || maintenanceMarginRate < 0 || maintenanceMarginRate >= 1) {
      throw new Error("BITGET_POSITION_TIER_INVALID");
    }
    return Object.freeze({ index, startUnit, maintenanceMarginRate });
  }).sort((left, right) => left.startUnit - right.startUnit);
  for (let index = 1; index < normalized.length; index += 1) {
    if (normalized[index - 1].startUnit === normalized[index].startUnit) {
      throw new Error("BITGET_POSITION_TIER_DUPLICATE_START");
    }
  }
  const selected = normalized.filter((tier) => tier.startUnit <= sizedNotional).at(-1);
  if (!selected) throw new Error("BITGET_POSITION_TIER_NOT_FOUND_FOR_NOTIONAL");
  return Object.freeze({
    ...selected,
    sizedNotional,
    source: BITGET_POSITION_TIER_CONTRACT.source,
    schemaVersion: BITGET_POSITION_TIER_CONTRACT.schemaVersion
  });
}

// ../market-intelligence-sidecar/src/execution-quality.mjs
var ENFORCEMENT_MODES = /* @__PURE__ */ new Set(["OBSERVE_ONLY", "REQUIRED_FOR_PARENT_GATE"]);
var BUY_DIRECTIONS = /* @__PURE__ */ new Set(["BUY", "LONG"]);
var SELL_DIRECTIONS = /* @__PURE__ */ new Set(["SELL", "SHORT"]);
var DEFAULT_EXECUTION_QUALITY_POLICY = Object.freeze({
  version: "MIS_EXECUTION_QUALITY_V1",
  enforcement: "OBSERVE_ONLY",
  minBookCoverageRatio: 1,
  maxBookWalkSlippageBps: 30,
  minFillModelSamples: 500,
  minFillProbability: 0.65,
  maxFillModelBrierScore: 0.25,
  maxFillModelCalibrationError: 0.1,
  maxFillModelAgeMs: 7 * 24 * 60 * 60 * 1e3,
  maxObservedImplementationShortfallBps: 50
});
function finite13(value, fallback = null) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
function clamp7(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
function resolvePolicy(policy = {}) {
  const merged = { ...DEFAULT_EXECUTION_QUALITY_POLICY, ...policy ?? {} };
  if (typeof merged.version !== "string" || !merged.version.trim()) throw new Error("EXECUTION_POLICY_VERSION_REQUIRED");
  merged.enforcement = String(merged.enforcement ?? "").toUpperCase();
  if (!ENFORCEMENT_MODES.has(merged.enforcement)) throw new Error("EXECUTION_POLICY_ENFORCEMENT_INVALID");
  for (const key of Object.keys(DEFAULT_EXECUTION_QUALITY_POLICY).filter((key2) => key2 !== "version" && key2 !== "enforcement")) {
    const value = Number(merged[key]);
    if (!Number.isFinite(value)) throw new Error(`EXECUTION_POLICY_FIELD_INVALID:${key}`);
    merged[key] = value;
  }
  if (!(merged.minBookCoverageRatio > 0 && merged.minBookCoverageRatio <= 1)) throw new Error("BOOK_COVERAGE_POLICY_INVALID");
  if (!(merged.minFillProbability >= 0 && merged.minFillProbability <= 1)) throw new Error("FILL_PROBABILITY_POLICY_INVALID");
  return merged;
}
function normalizeDirection(direction) {
  const normalized = String(direction ?? "").toUpperCase();
  if (BUY_DIRECTIONS.has(normalized)) return "BUY";
  if (SELL_DIRECTIONS.has(normalized)) return "SELL";
  throw new Error("EXECUTION_DIRECTION_INVALID");
}
function normalizeLevels(levels, ascending) {
  return (Array.isArray(levels) ? levels : []).map((level) => Array.isArray(level) ? { price: finite13(level[0]), size: finite13(level[1]) } : { price: finite13(level?.price), size: finite13(level?.size ?? level?.qty ?? level?.quantity) }).filter((level) => level.price > 0 && level.size > 0).sort((a, b) => ascending ? a.price - b.price : b.price - a.price);
}
function walkOrderBook(raw = {}, policyInput = {}) {
  const policy = resolvePolicy(policyInput);
  const direction = String(raw.direction ?? "").trim();
  if (!direction) return { status: "NOT_AVAILABLE", reason: "EXECUTION_DIRECTION_REQUIRED" };
  const side = normalizeDirection(direction);
  const targetQty = finite13(raw.targetQty);
  if (!(targetQty > 0)) return { status: "NOT_AVAILABLE", reason: "TARGET_QTY_REQUIRED" };
  const levels = side === "BUY" ? normalizeLevels(raw.asks, true) : normalizeLevels(raw.bids, false);
  if (!levels.length) return { status: "NOT_AVAILABLE", reason: "EXECUTABLE_BOOK_NOT_AVAILABLE" };
  const arrivalPrice = finite13(raw.arrivalPrice, levels[0].price);
  if (!(arrivalPrice > 0)) return { status: "NOT_AVAILABLE", reason: "ARRIVAL_PRICE_INVALID" };
  let remaining = targetQty;
  let filledQty = 0;
  let notional = 0;
  let levelsConsumed = 0;
  for (const level of levels) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, level.size);
    if (take <= 0) continue;
    remaining -= take;
    filledQty += take;
    notional += take * level.price;
    levelsConsumed += 1;
  }
  const coverageRatio = clamp7(filledQty / targetQty, 0, 1);
  const vwap = filledQty > 0 ? notional / filledQty : null;
  const rawSlippageBps = vwap == null ? null : side === "BUY" ? (vwap - arrivalPrice) / arrivalPrice * 1e4 : (arrivalPrice - vwap) / arrivalPrice * 1e4;
  const slippageBps = rawSlippageBps == null ? null : Math.max(0, rawSlippageBps);
  const reasons = [];
  if (coverageRatio < policy.minBookCoverageRatio) reasons.push("INSUFFICIENT_VISIBLE_DEPTH");
  if (slippageBps != null && slippageBps > policy.maxBookWalkSlippageBps) reasons.push("BOOK_WALK_SLIPPAGE_TOO_HIGH");
  return {
    status: reasons.length ? "VETO" : "PASS",
    reasons,
    side,
    targetQty,
    filledQty,
    unfilledQty: Math.max(0, remaining),
    coverageRatio,
    vwap,
    arrivalPrice,
    slippageBps,
    levelsConsumed,
    model: "VISIBLE_L2_BOOK_WALK_ONLY",
    permanentMarketImpactEstimated: false
  };
}
function evaluateCalibratedFillModel(raw = {}, policyInput = {}, nowInput = Date.now()) {
  const policy = resolvePolicy(policyInput);
  const modelId = String(raw.modelId ?? "").trim();
  const fillProbability = finite13(raw.fillProbability);
  const evaluationSamples = Math.max(0, finite13(raw.evaluationSamples, 0));
  const brierScore = finite13(raw.brierScore);
  const calibrationError = finite13(raw.calibrationError);
  const evaluatedAt = finite13(raw.evaluatedAt);
  const now = finite13(nowInput, Date.now());
  const ageMs = evaluatedAt == null ? null : Math.max(0, now - evaluatedAt);
  const minimumSamples = policy.minFillModelSamples;
  if (!modelId || fillProbability == null || brierScore == null || calibrationError == null || evaluatedAt == null) return { status: "NOT_AVAILABLE", reason: "CALIBRATED_FILL_MODEL_EVIDENCE_MISSING", minimumSamples };
  if (!(fillProbability >= 0 && fillProbability <= 1)) return { status: "NOT_AVAILABLE", reason: "FILL_PROBABILITY_INVALID", minimumSamples };
  if (evaluationSamples < policy.minFillModelSamples) return { status: "NOT_AVAILABLE", reason: "FILL_MODEL_SAMPLE_INSUFFICIENT", evaluationSamples, minimumSamples: policy.minFillModelSamples };
  if (ageMs > policy.maxFillModelAgeMs) return { status: "NOT_AVAILABLE", reason: "FILL_MODEL_EVIDENCE_STALE", ageMs, minimumSamples };
  if (brierScore > policy.maxFillModelBrierScore || calibrationError > policy.maxFillModelCalibrationError) return { status: "NOT_AVAILABLE", reason: "FILL_MODEL_CALIBRATION_QUALITY_INSUFFICIENT", brierScore, calibrationError, minimumSamples };
  return {
    status: fillProbability >= policy.minFillProbability ? "PASS" : "VETO",
    reason: fillProbability >= policy.minFillProbability ? null : "FILL_PROBABILITY_TOO_LOW",
    modelId,
    fillProbability,
    threshold: policy.minFillProbability,
    evaluationSamples,
    minimumSamples,
    brierScore,
    calibrationError,
    evaluatedAt,
    ageMs
  };
}

// src/services/paper-simulated-execution-evidence.service.ts
var PAPER_SIMULATED_EXECUTION_EVIDENCE_VERSION = "paper-simulated-execution-evidence-v1";
var PAPER_SIMULATED_EXECUTION_EVIDENCE_SAFETY = Object.freeze({
  schemaVersion: "paper-simulated-execution-evidence-safety-v1",
  executionMode: "SIMULATED_EXECUTION_ONLY",
  executionAuthority: "NONE",
  privateApiAllowed: false,
  liveTrading: false,
  realFillClaimAllowed: false,
  currentPriceFillAssumptionAllowed: false,
  liveFillCalibrationRequiredForPaperObservation: false,
  liveFillCalibrationRequiredForRealFillClaim: true,
  realFillObserved: false,
  liveSubmittedExecutionSampleCredit: 0,
  supplementalFullCostEvidenceRequiredForAdmission: true,
  financialMutationAllowed: false
});
var PAPER_SIMULATED_PROVENANCE = Object.freeze(["SIMULATED", "public-L2"]);
var LIVE_SUBMITTED_EXECUTION_PROVENANCE = "LIVE_SUBMITTED_EXECUTION";
function finite14(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function nonEmpty8(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function levelPrice(level) {
  if (Array.isArray(level)) return finite14(level[0]);
  return finite14(level.price);
}
function bestPrice(levels, side) {
  const prices = levels.map(levelPrice).filter((value) => value != null && value > 0);
  if (prices.length === 0) return null;
  return side === "BID" ? Math.max(...prices) : Math.min(...prices);
}
function cloneLevel(level) {
  if (Array.isArray(level)) return [level[0], level[1]];
  return { ...level };
}
function unique2(values) {
  return Object.freeze([...new Set(values)]);
}
function record4(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : Object.freeze({});
}
function freeze2(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freeze2(child);
  return Object.freeze(value);
}
function buildPaperSimulatedExecutionEvidence(input) {
  const nowMs = finite14(input?.nowMs) ?? Date.now();
  const observedAtMs = finite14(input?.observedAtMs);
  const maximumAgeMs = finite14(input?.maximumAgeMs);
  const targetQuantity = finite14(input?.targetQuantity);
  const blockers = [];
  const paperSimulationBlockers = [];
  const blockPaperSimulation = (code) => {
    paperSimulationBlockers.push(code);
    blockers.push(code);
  };
  if (!nonEmpty8(input?.source)) blockPaperSimulation("PUBLIC_DEPTH_SOURCE_REQUIRED");
  if (!nonEmpty8(input?.market)) blockPaperSimulation("MARKET_REQUIRED");
  if (!nonEmpty8(input?.symbol)) blockPaperSimulation("SYMBOL_REQUIRED");
  if (!nonEmpty8(input?.direction)) blockPaperSimulation("EXECUTION_DIRECTION_REQUIRED");
  if (!(targetQuantity != null && targetQuantity > 0)) blockPaperSimulation("TARGET_QUANTITY_REQUIRED");
  if (!(observedAtMs != null && observedAtMs > 0)) blockPaperSimulation("PUBLIC_DEPTH_TIMESTAMP_REQUIRED");
  if (!(maximumAgeMs != null && maximumAgeMs > 0)) blockPaperSimulation("PUBLIC_DEPTH_FRESHNESS_CONTRACT_REQUIRED");
  if (observedAtMs != null && observedAtMs > nowMs) {
    blockPaperSimulation("PUBLIC_DEPTH_FROM_FUTURE");
  }
  if (observedAtMs != null && maximumAgeMs != null && nowMs - observedAtMs > maximumAgeMs) {
    blockPaperSimulation("PUBLIC_DEPTH_STALE");
  }
  if (!Array.isArray(input?.provenance) || input.provenance.length === 0 || !input.provenance.every(nonEmpty8)) {
    blockPaperSimulation("PUBLIC_DEPTH_PROVENANCE_REQUIRED");
  }
  const bids = Array.isArray(input?.bids) ? input.bids.map(cloneLevel) : [];
  const asks = Array.isArray(input?.asks) ? input.asks.map(cloneLevel) : [];
  const bid = bestPrice(bids, "BID");
  const ask = bestPrice(asks, "ASK");
  if (bid == null || ask == null || ask < bid) blockPaperSimulation("PUBLIC_DEPTH_BOOK_INVALID");
  const bookWalk = walkOrderBook({
    direction: input?.direction,
    targetQty: input?.targetQuantity,
    bids,
    asks
  }, input?.policy ?? {});
  if (bookWalk?.status === "NOT_AVAILABLE") {
    blockPaperSimulation(String(bookWalk.reason ?? "BOOK_WALK_NOT_AVAILABLE"));
  }
  const calibratedFillModel = record4(input?.calibratedFillModel);
  const fillModel = evaluateCalibratedFillModel(
    calibratedFillModel,
    input?.policy ?? {},
    nowMs
  );
  const sampleProvenance = nonEmpty8(calibratedFillModel.sampleProvenance) ? calibratedFillModel.sampleProvenance.trim() : null;
  const liveFillCalibrationBlockers = [];
  if (sampleProvenance !== LIVE_SUBMITTED_EXECUTION_PROVENANCE) {
    liveFillCalibrationBlockers.push("LIVE_SUBMITTED_EXECUTION_PROVENANCE_REQUIRED");
  }
  if (fillModel?.status === "NOT_AVAILABLE") {
    liveFillCalibrationBlockers.push(String(fillModel.reason ?? "CALIBRATED_FILL_MODEL_EVIDENCE_MISSING"));
  }
  const minimumSubmittedExecutionSamples = finite14(fillModel?.minimumSamples);
  if (!(minimumSubmittedExecutionSamples != null && minimumSubmittedExecutionSamples > 0)) {
    throw new Error("LIVE_FILL_MINIMUM_SAMPLE_POLICY_UNAVAILABLE");
  }
  const paperSimulationStatus = paperSimulationBlockers.length > 0 || bookWalk?.status === "NOT_AVAILABLE" ? "BLOCKED_DATA" : bookWalk?.status === "VETO" ? "VETO" : "READY";
  const liveFillCalibrationStatus = liveFillCalibrationBlockers.length > 0 ? "BLOCKED_DATA" : fillModel?.status === "VETO" ? "VETO" : "READY";
  const liveFillCalibrationVerified = sampleProvenance === LIVE_SUBMITTED_EXECUTION_PROVENANCE && fillModel?.status !== "NOT_AVAILABLE";
  const enforcedProvenance = unique2([
    ...PAPER_SIMULATED_PROVENANCE,
    ...Array.isArray(input?.provenance) ? input.provenance.filter(nonEmpty8) : []
  ]);
  const requestStartedAtMs = finite14(input?.requestStartedAtMs);
  const requestCompletedAtMs = finite14(input?.requestCompletedAtMs);
  const observedRoundTripMs = requestStartedAtMs != null && requestCompletedAtMs != null && requestCompletedAtMs >= requestStartedAtMs ? requestCompletedAtMs - requestStartedAtMs : null;
  if (observedRoundTripMs == null) blockers.push("OBSERVED_LATENCY_DURATION_MISSING");
  blockers.push(
    "LATENCY_COST_EVIDENCE_UNAVAILABLE",
    "LIQUIDITY_IMPACT_COST_EVIDENCE_UNAVAILABLE",
    "PARTIAL_FILL_COST_EVIDENCE_UNAVAILABLE"
  );
  const spreadAbsolute = bid != null && ask != null && ask >= bid ? ask - bid : null;
  const spreadPercent3 = spreadAbsolute != null && bid != null && ask != null ? spreadAbsolute / ((bid + ask) / 2) * 100 : null;
  return freeze2({
    schemaVersion: PAPER_SIMULATED_EXECUTION_EVIDENCE_VERSION,
    status: "BLOCKED_DATA",
    modelStatus: bookWalk?.status === "NOT_AVAILABLE" ? "BLOCKED_DATA" : "SIMULATION_AVAILABLE",
    blockers: unique2(blockers),
    source: nonEmpty8(input?.source) ? input.source.trim() : null,
    timestamp: observedAtMs,
    market: nonEmpty8(input?.market) ? input.market.trim() : null,
    symbol: nonEmpty8(input?.symbol) ? input.symbol.trim() : null,
    observed: {
      bid,
      ask,
      spread: { absolute: spreadAbsolute, percent: spreadPercent3, quality: "OBSERVED_PUBLIC_DEPTH" },
      depth: { bids, asks, quality: "OBSERVED_PUBLIC_DEPTH" },
      latencyEvidence: {
        observedRoundTripMs,
        costPercent: null,
        quality: observedRoundTripMs == null ? "NOT_AVAILABLE" : "OBSERVED_DURATION_ONLY"
      }
    },
    estimated: {
      slippageEstimate: {
        percent: finite14(bookWalk?.slippageBps) == null ? null : Number(bookWalk.slippageBps) / 100,
        quality: bookWalk?.status === "NOT_AVAILABLE" ? "NOT_AVAILABLE" : "ESTIMATED",
        model: bookWalk?.model ?? null
      },
      liquidityEvidence: {
        targetQuantity: targetQuantity != null && targetQuantity > 0 ? targetQuantity : null,
        visibleExecutableQuantity: finite14(bookWalk?.filledQty),
        visibleCoverageRatio: finite14(bookWalk?.coverageRatio),
        permanentMarketImpactEstimated: false
      },
      partialFillEstimate: {
        visibleDepthFillFraction: finite14(bookWalk?.coverageRatio),
        calibratedFillProbability: liveFillCalibrationVerified ? finite14(fillModel?.fillProbability) : null,
        quality: liveFillCalibrationVerified ? "CALIBRATED_ESTIMATE" : "UNCALIBRATED_MODEL_ONLY"
      }
    },
    confidence: {
      classification: liveFillCalibrationVerified ? "LIVE_GRADE_CALIBRATED" : "UNCALIBRATED",
      numericConfidence: null,
      fillModel
    },
    paperSimulation: {
      schemaVersion: "paper-public-l2-simulated-execution-observation-v1",
      status: paperSimulationStatus,
      blockers: unique2(paperSimulationBlockers),
      evidenceClass: "SIMULATED",
      marketDataClass: "public-L2",
      provenance: enforcedProvenance,
      bookWalkStatus: bookWalk?.status ?? "NOT_AVAILABLE",
      publicDepthIsFillProof: false,
      realFillObserved: false,
      realFillClaim: false,
      liveFillCalibrationRequired: false
    },
    liveGradeFillReadiness: {
      schemaVersion: "live-grade-fill-calibration-readiness-v1",
      status: liveFillCalibrationStatus,
      blockers: unique2(liveFillCalibrationBlockers),
      requiredSampleProvenance: LIVE_SUBMITTED_EXECUTION_PROVENANCE,
      sampleProvenance: sampleProvenance === LIVE_SUBMITTED_EXECUTION_PROVENANCE ? sampleProvenance : null,
      submittedExecutionSamples: sampleProvenance === LIVE_SUBMITTED_EXECUTION_PROVENANCE ? finite14(fillModel?.evaluationSamples) : null,
      submittedExecutionSampleCredit: sampleProvenance === LIVE_SUBMITTED_EXECUTION_PROVENANCE ? finite14(fillModel?.evaluationSamples) ?? 0 : 0,
      minimumSubmittedExecutionSamples,
      fillModel,
      promotedToRealFill: false,
      realFillClaim: false
    },
    provenance: enforcedProvenance,
    executionMode: "SIMULATED_EXECUTION_ONLY",
    publicDepthIsFillProof: false,
    realFillObserved: false,
    realFillClaim: false,
    currentPriceIsFillPrice: false,
    costEvidenceReady: false,
    safety: PAPER_SIMULATED_EXECUTION_EVIDENCE_SAFETY
  });
}

// src/services/authoritative-paper-callback-owners.service.ts
var AUTHORITATIVE_PAPER_CALLBACK_OWNERS_VERSION = "authoritative-paper-callback-owners-v1";
var QUALITIES2 = /* @__PURE__ */ new Set(["OBSERVED", "DOCUMENTED", "ESTIMATED", "NOT_APPLICABLE"]);
function finite15(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function positive8(value) {
  return finite15(value) && value > 0;
}
function nonNegative6(value) {
  return finite15(value) && value >= 0;
}
function nonEmpty9(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function fresh3(observedAtMs, maximumAgeMs, nowMs) {
  return positive8(observedAtMs) && positive8(maximumAgeMs) && observedAtMs <= nowMs && nowMs - observedAtMs <= maximumAgeMs;
}
function freeze3(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freeze3(child);
  return Object.freeze(value);
}
function riskPolicy(value, nowMs) {
  if (value?.schemaVersion !== "authoritative-paper-risk-policy-evidence-v1" || !positive8(value.leverage) || !positive8(value.riskPercent) || value.riskPercent > 1 || value.marginMode !== "isolated" && value.marginMode !== "cross" || !nonEmpty9(value.source) || !fresh3(value.observedAtMs, value.maximumAgeMs, nowMs)) {
    throw new Error("AUTHORITATIVE_PAPER_RISK_POLICY_EVIDENCE_INVALID");
  }
  return freeze3({ ...value, source: value.source.trim() });
}
function paperStateFromAuthoritativeSnapshot(snapshot, nowMs = Date.now()) {
  return validateImmutablePaperTradingStateSnapshot(snapshot, nowMs).state;
}
function buildAuthoritativeSizedContractRules(input) {
  const nowMs = input.nowMs ?? Date.now();
  const maximumAgeMs = input.maximumAgeMs ?? 3e4;
  const evidence = input.publicEvidence;
  if (evidence?.provider !== "bitget" || evidence.dataQuality !== "ready" || !positive8(input.sizedNotional) || !fresh3(input.observedAtMs, maximumAgeMs, nowMs) || !positive8(evidence.sizeMultiplier) || !Number.isInteger(input.quantityPrecision) || input.quantityPrecision < 0 || !positive8(evidence.minTradeNum) || !positive8(evidence.minTradeUsdt) || !positive8(evidence.maxLeverage)) {
    throw new Error("AUTHORITATIVE_SIZED_CONTRACT_INPUT_INVALID");
  }
  const policy = riskPolicy(input.riskPolicy, nowMs);
  if (policy.leverage > evidence.maxLeverage) throw new Error("AUTHORITATIVE_RISK_POLICY_LEVERAGE_EXCEEDS_CONTRACT");
  const selectedTier = selectBitgetPositionTier(input.positionTiers, input.sizedNotional);
  const contractRules = freeze3({
    symbol: evidence.symbol,
    quantityStep: evidence.sizeMultiplier,
    quantityPrecision: input.quantityPrecision,
    minimumQuantity: evidence.minTradeNum,
    minimumNotional: evidence.minTradeUsdt,
    maximumLeverage: evidence.maxLeverage,
    maintenanceMarginRate: selectedTier.maintenanceMarginRate,
    status: "live",
    updatedAt: new Date(input.observedAtMs).toISOString(),
    warnings: []
  });
  return freeze3({
    schemaVersion: "sized-bitget-paper-contract-rules-v1",
    contractRules,
    riskPolicy: policy,
    sizedNotional: input.sizedNotional,
    selectedTier,
    provenance: [
      "bitget-public-v2-contracts",
      "bitget-public-v2-query-position-lever",
      policy.source
    ],
    executionAuthority: "NONE",
    privateApiAllowed: false,
    liveTrading: false,
    financialMutationAllowed: false
  });
}
function buildAuthoritativePaperExecutionObservation(input) {
  const nowMs = input.nowMs ?? Date.now();
  const policy = riskPolicy(input.riskPolicy, nowMs);
  const evidence = buildPaperSimulatedExecutionEvidence({
    ...input.executionEvidenceInput,
    nowMs
  });
  const observed = evidence.observed;
  const latency = observed?.latencyEvidence;
  const estimated = evidence.estimated;
  const slippage = estimated?.slippageEstimate;
  const liquidity = estimated?.liquidityEvidence;
  const paperSimulation = evidence.paperSimulation;
  const liveGradeFillReadiness = evidence.liveGradeFillReadiness;
  if (paperSimulation?.status !== "READY" || paperSimulation?.evidenceClass !== "SIMULATED" || paperSimulation?.marketDataClass !== "public-L2" || paperSimulation?.realFillClaim !== false || paperSimulation?.publicDepthIsFillProof !== false || slippage?.quality !== "ESTIMATED" || !nonNegative6(slippage.percent) || !positive8(liquidity?.visibleExecutableQuantity) || !positive8(liquidity?.visibleCoverageRatio) || Number(liquidity.visibleCoverageRatio) < 1) {
    throw new Error("AUTHORITATIVE_EXECUTION_OBSERVATION_DATA_UNAVAILABLE");
  }
  const observedAtMs = input.executionEvidenceInput.observedAtMs;
  const provenance = Array.isArray(evidence.provenance) ? evidence.provenance.filter(nonEmpty9) : [];
  if (!provenance.includes("SIMULATED") || !provenance.includes("public-L2")) {
    throw new Error("AUTHORITATIVE_EXECUTION_OBSERVATION_PROVENANCE_INVALID");
  }
  return freeze3({
    providerProvenance: provenance.join("+"),
    slippage: {
      valuePercent: Number(slippage.percent),
      quality: "ESTIMATED",
      source: String(slippage.model ?? "VISIBLE_L2_BOOK_WALK_ONLY"),
      observedAtMs
    },
    liquidity: {
      value: Number(liquidity.visibleExecutableQuantity),
      source: "BITGET_PUBLIC_VISIBLE_L2_EXECUTABLE_QUANTITY",
      observedAtMs
    },
    partialFill: {
      model: "ORDER_BOOK",
      source: "SIMULATED/public-L2:VISIBLE_L2_BOOK_WALK_ONLY",
      observedAtMs
    },
    latency: {
      observedRoundTripMs: nonNegative6(latency?.observedRoundTripMs) ? Number(latency.observedRoundTripMs) : null,
      costValuePercent: null,
      source: "BITGET_PUBLIC_L2_REQUEST_TIMING",
      observedAtMs
    },
    executionProvenance: {
      evidenceClass: "SIMULATED",
      marketDataClass: "public-L2",
      executionMode: "SIMULATED_EXECUTION_ONLY",
      realFillObserved: false,
      realFillClaim: false,
      publicDepthIsFillProof: false,
      liveSubmittedExecutionSampleCredit: 0,
      liveFillCalibrationStatus: liveGradeFillReadiness?.status === "READY" || liveGradeFillReadiness?.status === "VETO" ? liveGradeFillReadiness.status : "BLOCKED_DATA"
    },
    leverage: policy.leverage,
    riskPercent: policy.riskPercent,
    marginMode: policy.marginMode
  });
}
function validatedComponent(value, nowMs, maximumAgeMs, code) {
  if (!value || !nonNegative6(value.valuePercent) || !QUALITIES2.has(value.quality) || !nonEmpty9(value.source) || !fresh3(value.observedAtMs, maximumAgeMs, nowMs) || value.quality === "NOT_APPLICABLE" && value.valuePercent !== 0) {
    throw new Error(code);
  }
  return freeze3({ ...value, source: value.source.trim() });
}
function buildAuthoritativeSupplementalCostEvidence(input) {
  const nowMs = input.nowMs ?? Date.now();
  const maximumAgeMs = input.maximumAgeMs ?? 3e4;
  if (!nonEmpty9(input.costPolicyId) || !fresh3(input.observedAtMs, maximumAgeMs, nowMs)) {
    throw new Error("AUTHORITATIVE_COST_POLICY_EVIDENCE_INVALID");
  }
  return freeze3({
    costPolicyId: input.costPolicyId.trim(),
    observedAtMs: input.observedAtMs,
    latency: validatedComponent(input.latency, nowMs, maximumAgeMs, "AUTHORITATIVE_LATENCY_COST_EVIDENCE_REQUIRED"),
    liquidityImpact: validatedComponent(input.liquidityImpact, nowMs, maximumAgeMs, "AUTHORITATIVE_LIQUIDITY_COST_EVIDENCE_REQUIRED"),
    partialFillImpact: validatedComponent(input.partialFillImpact, nowMs, maximumAgeMs, "AUTHORITATIVE_PARTIAL_FILL_COST_EVIDENCE_REQUIRED"),
    funding: validatedComponent(input.funding, nowMs, maximumAgeMs, "AUTHORITATIVE_FUNDING_COST_EVIDENCE_REQUIRED")
  });
}
var AUTHORITATIVE_PAPER_CALLBACK_OWNERS_SAFETY = Object.freeze({
  schemaVersion: AUTHORITATIVE_PAPER_CALLBACK_OWNERS_VERSION,
  owners: Object.freeze([
    "paperStateForCard",
    "contractRulesForCard",
    "executionObservationForCard",
    "supplementalCostEvidenceForCard"
  ]),
  ownerMissingCount: 0,
  dataReadiness: "RUNTIME_VALIDATED_BLOCKED_DATA",
  recurringLedgerDerivationAllowed: false,
  scalarMaintenanceMarginDefaultAllowed: false,
  uncalibratedFillClaimAllowed: false,
  paperPublicL2SimulationAllowed: true,
  liveFillCalibrationRequiredForPaperObservation: false,
  liveFillCalibrationRequiredForRealFillClaim: true,
  supplementalFullCostEvidenceRequiredForAdmission: true,
  unknownCostIsZero: false,
  executionAuthority: "NONE",
  privateApiAllowed: false,
  liveTrading: false,
  scheduleActivationAuthority: false,
  financialMutationAllowed: false
});

// src/services/authoritative-paper-risk-sizing-source.service.ts
var AUTHORITATIVE_PAPER_RISK_SIZING_SOURCE_VERSION = "authoritative-paper-risk-sizing-source-v1";
function record5(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function finite16(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function positive9(value) {
  return finite16(value) && value > 0;
}
function nonNegative7(value) {
  return finite16(value) && value >= 0;
}
function nonEmpty10(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function exactSha6(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
}
function normalizeSymbol(value) {
  if (!nonEmpty10(value)) return null;
  const symbol = value.trim().toUpperCase();
  return /^[A-Z0-9._:-]{1,40}$/u.test(symbol) ? symbol : null;
}
function fresh4(observedAtMs, maximumAgeMs, nowMs) {
  return positive9(observedAtMs) && positive9(maximumAgeMs) && observedAtMs <= nowMs && nowMs - observedAtMs <= maximumAgeMs;
}
function nonEmptyStrings2(value) {
  return Array.isArray(value) && value.length > 0 && value.every(nonEmpty10);
}
function deepFreeze4(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze4(child);
  }
  return value;
}
function marketSupported(value) {
  return value === "KR_STOCK" || value === "US_STOCK" || value === "CRYPTO_SPOT" || value === "CRYPTO_FUTURES";
}
function sideSupported(market, side) {
  if (side !== "LONG" && side !== "SHORT") return false;
  return market === "CRYPTO_FUTURES" || side === "LONG";
}
function tradingRiskMarket(market) {
  if (market === "CRYPTO_FUTURES") return "crypto-futures";
  if (market === "CRYPTO_SPOT") return "crypto-spot";
  return "stock";
}
function toPaperSide(side) {
  return side === "LONG" ? "long" : "short";
}
function blankEvidence(input, nowMs, status, blockers, partial = {}) {
  const market = marketSupported(input.market) ? input.market : null;
  const symbol = normalizeSymbol(input.symbol);
  const side = input.side === "LONG" || input.side === "SHORT" ? input.side : null;
  return deepFreeze4({
    schemaVersion: AUTHORITATIVE_PAPER_RISK_SIZING_SOURCE_VERSION,
    status,
    source: "GENERIC_AUTHORITATIVE_PAPER_RISK_SIZING",
    provenance: [],
    generatedAt: new Date(nowMs).toISOString(),
    observedAtMs: null,
    market,
    symbol,
    strategyScope: nonEmpty10(input.strategyScope) ? input.strategyScope.trim() : null,
    side,
    researchCodeSha: exactSha6(input.researchCodeSha) ? input.researchCodeSha : null,
    paperStateSourceSha: exactSha6(input.paperStateSourceSha) ? input.paperStateSourceSha : null,
    paperAccountId: nonEmpty10(input.paperAccountId) ? input.paperAccountId.trim() : null,
    equity: null,
    riskPercent: null,
    requestedLeverage: null,
    effectiveLeverage: null,
    marginMode: null,
    policyId: null,
    policyVersion: null,
    contractRuleVersion: null,
    entryPrice: null,
    stopLossPrice: null,
    rawQuantity: null,
    roundedQuantity: null,
    targetQuantity: null,
    estimatedNotional: null,
    riskAmount: null,
    valid: false,
    eligible: false,
    blockers: [...new Set(blockers)],
    blockedReason: blockers[0] ?? null,
    riskEngineResult: null,
    executionAuthority: "NONE",
    privateApiAllowed: false,
    liveTrading: false,
    financialMutationAllowed: false,
    privateProviderCallCount: 0,
    realOrderSideEffectCount: 0,
    ...partial
  });
}
function validatePolicy(value, input, nowMs) {
  const blockers = [];
  const object = record5(value);
  if (!object) return { policy: null, blockers: ["RISK_POLICY_MISSING"] };
  if (object.schemaVersion !== "authoritative-paper-generic-risk-policy-evidence-v1") blockers.push("RISK_POLICY_SCHEMA_INVALID");
  if (!nonEmpty10(object.policyId)) blockers.push("RISK_POLICY_ID_MISSING");
  if (!nonEmpty10(object.policyVersion)) blockers.push("RISK_POLICY_VERSION_MISSING");
  if (!nonEmpty10(object.source)) blockers.push("RISK_POLICY_SOURCE_MISSING");
  if (!nonEmptyStrings2(object.provenance)) blockers.push("RISK_POLICY_PROVENANCE_MISSING");
  if (!fresh4(Number(object.observedAtMs), Number(object.maximumAgeMs), nowMs)) blockers.push("RISK_POLICY_STALE_OR_INVALID");
  if (!exactSha6(object.researchCodeSha) || object.researchCodeSha !== input.researchCodeSha) blockers.push("RISK_POLICY_RESEARCH_SHA_MISMATCH");
  if (!Array.isArray(object.marketScopes) || !object.marketScopes.includes(input.market)) blockers.push("RISK_POLICY_WRONG_MARKET_SCOPE");
  if (!Array.isArray(object.strategyScopes) || !object.strategyScopes.includes(input.strategyScope)) blockers.push("RISK_POLICY_WRONG_STRATEGY_SCOPE");
  const symbolScopes = object.symbolScopes;
  if (symbolScopes !== "*" && (!Array.isArray(symbolScopes) || !symbolScopes.map(normalizeSymbol).includes(input.symbol))) {
    blockers.push("RISK_POLICY_WRONG_SYMBOL_SCOPE");
  }
  if (!positive9(object.riskPercent) || object.riskPercent > TRADING_RISK_POLICY.maximumRiskPercent) blockers.push("RISK_POLICY_RISK_PERCENT_INVALID");
  if (!positive9(object.requestedLeverage)) blockers.push("RISK_POLICY_REQUESTED_LEVERAGE_MISSING_OR_INVALID");
  if (object.maximumLeverage != null && !positive9(object.maximumLeverage)) blockers.push("RISK_POLICY_MAXIMUM_LEVERAGE_INVALID");
  if (positive9(object.requestedLeverage) && positive9(object.maximumLeverage) && object.requestedLeverage > object.maximumLeverage) blockers.push("RISK_POLICY_REQUESTED_LEVERAGE_EXCEEDS_POLICY");
  if (input.market === "CRYPTO_FUTURES") {
    if (!positive9(object.maximumLeverage)) blockers.push("RISK_POLICY_MAXIMUM_LEVERAGE_REQUIRED");
    if (object.marginMode !== "isolated" && object.marginMode !== "cross") blockers.push("RISK_POLICY_MARGIN_MODE_INVALID");
  } else {
    if (object.marginMode !== "cash") blockers.push("RISK_POLICY_CASH_MARGIN_MODE_REQUIRED");
    if (object.requestedLeverage !== 1) blockers.push("RISK_POLICY_CASH_LEVERAGE_MUST_BE_EXPLICIT_ONE");
  }
  return blockers.length > 0 ? { policy: null, blockers } : { policy: value, blockers };
}
function validateContractRulesEvidence(value, market, symbol, nowMs) {
  const blockers = [];
  const object = record5(value);
  if (!object) return { evidence: null, blockers: ["CONTRACT_RULES_MISSING"] };
  if (object.schemaVersion !== "authoritative-paper-contract-rules-evidence-v1") blockers.push("CONTRACT_RULES_SCHEMA_INVALID");
  if (object.market !== market) blockers.push("CONTRACT_RULES_WRONG_MARKET");
  if (normalizeSymbol(object.symbol) !== symbol) blockers.push("CONTRACT_RULES_WRONG_SYMBOL");
  if (!nonEmpty10(object.ruleVersion)) blockers.push("CONTRACT_RULE_VERSION_MISSING");
  if (!nonEmpty10(object.source)) blockers.push("CONTRACT_RULES_SOURCE_MISSING");
  if (!nonEmptyStrings2(object.provenance)) blockers.push("CONTRACT_RULES_PROVENANCE_MISSING");
  if (!fresh4(Number(object.observedAtMs), Number(object.maximumAgeMs), nowMs)) blockers.push("CONTRACT_RULES_STALE_OR_INVALID");
  const rules = record5(object.rules);
  if (!rules) return { evidence: null, blockers: [...blockers, "CONTRACT_RULES_INVALID"] };
  if (normalizeSymbol(rules.symbol) !== symbol) blockers.push("CONTRACT_RULES_PAYLOAD_SYMBOL_MISMATCH");
  if (rules.status !== "live") blockers.push("CONTRACT_RULES_NOT_LIVE");
  const updatedAtMs = typeof rules.updatedAt === "string" ? Date.parse(rules.updatedAt) : Number.NaN;
  if (!Number.isFinite(updatedAtMs) || !fresh4(updatedAtMs, Number(object.maximumAgeMs), nowMs)) blockers.push("CONTRACT_RULES_PAYLOAD_STALE");
  if (!positive9(rules.quantityStep)) blockers.push("CONTRACT_RULES_QUANTITY_STEP_REQUIRED");
  if (!finite16(rules.quantityPrecision) || !Number.isInteger(rules.quantityPrecision) || rules.quantityPrecision < 0 || rules.quantityPrecision > 12) blockers.push("CONTRACT_RULES_QUANTITY_PRECISION_REQUIRED");
  if (!positive9(rules.minimumQuantity)) blockers.push("CONTRACT_RULES_MINIMUM_QUANTITY_REQUIRED");
  if (!positive9(rules.minimumNotional)) blockers.push("CONTRACT_RULES_MINIMUM_NOTIONAL_REQUIRED");
  if (market === "CRYPTO_FUTURES") {
    if (!positive9(rules.maximumLeverage)) blockers.push("CONTRACT_RULES_MAXIMUM_LEVERAGE_REQUIRED");
    if (!nonNegative7(rules.maintenanceMarginRate) || Number(rules.maintenanceMarginRate) >= 1) {
      blockers.push("CONTRACT_RULES_MAINTENANCE_MARGIN_REQUIRED");
    }
  } else if (rules.maximumLeverage != null && !positive9(rules.maximumLeverage)) {
    blockers.push("CONTRACT_RULES_MAXIMUM_LEVERAGE_INVALID");
  }
  return blockers.length > 0 ? { evidence: null, blockers } : { evidence: value, blockers };
}
function validateMarketEvidence(value, market, symbol, side, nowMs) {
  const blockers = [];
  const object = record5(value);
  if (!object) return { evidence: null, blockers: ["MARKET_EVIDENCE_MISSING"] };
  if (object.schemaVersion !== "authoritative-paper-market-risk-evidence-v1") blockers.push("MARKET_EVIDENCE_SCHEMA_INVALID");
  if (object.market !== market) blockers.push("MARKET_EVIDENCE_WRONG_MARKET");
  if (normalizeSymbol(object.symbol) !== symbol) blockers.push("MARKET_EVIDENCE_WRONG_SYMBOL");
  if (!nonEmpty10(object.source)) blockers.push("MARKET_EVIDENCE_SOURCE_MISSING");
  if (!nonEmptyStrings2(object.provenance)) blockers.push("MARKET_EVIDENCE_PROVENANCE_MISSING");
  if (!fresh4(Number(object.observedAtMs), Number(object.maximumAgeMs), nowMs)) blockers.push("MARKET_EVIDENCE_STALE_OR_INVALID");
  if (object.status !== "live") blockers.push("MARKET_EVIDENCE_NOT_LIVE");
  if (!positive9(object.entryPrice)) blockers.push("MARKET_ENTRY_PRICE_INVALID");
  if (!positive9(object.stopLossPrice)) blockers.push("MARKET_STOP_PRICE_INVALID");
  if (positive9(object.entryPrice) && positive9(object.stopLossPrice)) {
    if (side === "LONG" && object.stopLossPrice >= object.entryPrice) blockers.push("MARKET_STOP_DIRECTION_INVALID");
    if (side === "SHORT" && object.stopLossPrice <= object.entryPrice) blockers.push("MARKET_STOP_DIRECTION_INVALID");
  }
  return blockers.length > 0 ? { evidence: null, blockers } : { evidence: value, blockers };
}
function validateCostEvidence(value, market, symbol, nowMs) {
  const blockers = [];
  const object = record5(value);
  if (!object) return { evidence: null, blockers: ["RISK_COST_EVIDENCE_MISSING"] };
  if (object.schemaVersion !== "authoritative-paper-risk-cost-evidence-v1") blockers.push("RISK_COST_EVIDENCE_SCHEMA_INVALID");
  if (object.market !== market) blockers.push("RISK_COST_EVIDENCE_WRONG_MARKET");
  if (normalizeSymbol(object.symbol) !== symbol) blockers.push("RISK_COST_EVIDENCE_WRONG_SYMBOL");
  if (!nonEmpty10(object.source)) blockers.push("RISK_COST_EVIDENCE_SOURCE_MISSING");
  if (!nonEmptyStrings2(object.provenance)) blockers.push("RISK_COST_EVIDENCE_PROVENANCE_MISSING");
  if (!fresh4(Number(object.observedAtMs), Number(object.maximumAgeMs), nowMs)) blockers.push("RISK_COST_EVIDENCE_STALE_OR_INVALID");
  if (!nonNegative7(object.entryFeeRate) || !nonNegative7(object.exitFeeRate) || !nonNegative7(object.slippageRate)) {
    blockers.push("RISK_COST_RATE_INVALID");
  }
  if (!finite16(object.estimatedFundingRate)) blockers.push("RISK_FUNDING_RATE_INVALID");
  if (market !== "CRYPTO_FUTURES" && object.estimatedFundingRate !== 0) {
    blockers.push("RISK_FUNDING_MUST_BE_EXPLICIT_ZERO_WHEN_NOT_APPLICABLE");
  }
  return blockers.length > 0 ? { evidence: null, blockers } : { evidence: value, blockers };
}
function buildAuthoritativePaperRiskSizingEvidence(input, nowMs = Date.now()) {
  if (!finite16(nowMs) || nowMs <= 0) {
    throw new TypeError("AUTHORITATIVE_PAPER_RISK_SIZING_CLOCK_INVALID");
  }
  if (!marketSupported(input?.market)) {
    return blankEvidence(input ?? {}, nowMs, "BLOCKED_DATA", ["UNSUPPORTED_MARKET"]);
  }
  const market = input.market;
  const symbol = normalizeSymbol(input.symbol);
  if (!symbol) return blankEvidence(input, nowMs, "BLOCKED_DATA", ["SYMBOL_INVALID"]);
  if (!nonEmpty10(input.strategyScope)) return blankEvidence(input, nowMs, "BLOCKED_DATA", ["STRATEGY_SCOPE_REQUIRED"]);
  if (!sideSupported(market, input.side)) return blankEvidence(input, nowMs, "BLOCKED_DATA", ["UNSUPPORTED_SIDE"]);
  if (!exactSha6(input.researchCodeSha)) return blankEvidence(input, nowMs, "BLOCKED_DATA", ["RESEARCH_SHA_INVALID"]);
  if (!exactSha6(input.paperStateSourceSha)) return blankEvidence(input, nowMs, "BLOCKED_DATA", ["PAPER_STATE_SOURCE_SHA_INVALID"]);
  if (!nonEmpty10(input.paperAccountId)) return blankEvidence(input, nowMs, "BLOCKED_DATA", ["PAPER_ACCOUNT_ID_REQUIRED"]);
  const strategyScope = input.strategyScope.trim();
  const policyCheck = validatePolicy(input.riskPolicy, {
    market,
    symbol,
    strategyScope,
    researchCodeSha: input.researchCodeSha
  }, nowMs);
  if (!policyCheck.policy) return blankEvidence(input, nowMs, "BLOCKED_DATA", policyCheck.blockers);
  const policy = policyCheck.policy;
  let snapshot;
  try {
    snapshot = validateImmutablePaperTradingStateSnapshot(input.paperStateSnapshot, nowMs);
  } catch (error) {
    return blankEvidence(input, nowMs, "BLOCKED_DATA", [
      error instanceof Error && error.message.includes("STALE") ? "PAPER_STATE_STALE" : "PAPER_STATE_MISSING_OR_INVALID"
    ], {
      riskPercent: policy.riskPercent,
      requestedLeverage: policy.requestedLeverage,
      marginMode: policy.marginMode,
      policyId: policy.policyId,
      policyVersion: policy.policyVersion
    });
  }
  const snapshotBlockers = [];
  if (snapshot.accountId !== input.paperAccountId.trim()) snapshotBlockers.push("PAPER_STATE_WRONG_ACCOUNT");
  if (snapshot.market !== market) snapshotBlockers.push("PAPER_STATE_WRONG_MARKET");
  if (snapshot.sourceSha !== input.paperStateSourceSha) snapshotBlockers.push("PAPER_STATE_WRONG_SOURCE_SHA");
  if (!positive9(snapshot.equity) || snapshot.equity !== snapshot.state.account.equity) snapshotBlockers.push("PAPER_STATE_EQUITY_INVALID");
  if (snapshotBlockers.length > 0) {
    return blankEvidence(input, nowMs, "BLOCKED_DATA", snapshotBlockers, {
      equity: positive9(snapshot.equity) ? snapshot.equity : null,
      riskPercent: policy.riskPercent,
      requestedLeverage: policy.requestedLeverage,
      marginMode: policy.marginMode,
      policyId: policy.policyId,
      policyVersion: policy.policyVersion
    });
  }
  const contractCheck = validateContractRulesEvidence(input.contractRulesEvidence, market, symbol, nowMs);
  if (!contractCheck.evidence) {
    return blankEvidence(input, nowMs, "BLOCKED_DATA", contractCheck.blockers, {
      equity: snapshot.equity,
      riskPercent: policy.riskPercent,
      requestedLeverage: policy.requestedLeverage,
      marginMode: policy.marginMode,
      policyId: policy.policyId,
      policyVersion: policy.policyVersion
    });
  }
  const contractEvidence = contractCheck.evidence;
  const rules = contractEvidence.rules;
  if (positive9(rules.maximumLeverage) && policy.requestedLeverage > rules.maximumLeverage) {
    return blankEvidence(input, nowMs, "BLOCKED_DATA", ["REQUESTED_LEVERAGE_EXCEEDS_CONTRACT"], {
      equity: snapshot.equity,
      riskPercent: policy.riskPercent,
      requestedLeverage: policy.requestedLeverage,
      marginMode: policy.marginMode,
      policyId: policy.policyId,
      policyVersion: policy.policyVersion,
      contractRuleVersion: contractEvidence.ruleVersion
    });
  }
  const marketCheck = validateMarketEvidence(input.marketEvidence, market, symbol, input.side, nowMs);
  if (!marketCheck.evidence) return blankEvidence(input, nowMs, "BLOCKED_DATA", marketCheck.blockers, {
    equity: snapshot.equity,
    riskPercent: policy.riskPercent,
    requestedLeverage: policy.requestedLeverage,
    marginMode: policy.marginMode,
    policyId: policy.policyId,
    policyVersion: policy.policyVersion,
    contractRuleVersion: contractEvidence.ruleVersion
  });
  const marketEvidence = marketCheck.evidence;
  const costCheck = validateCostEvidence(input.costEvidence, market, symbol, nowMs);
  if (!costCheck.evidence) return blankEvidence(input, nowMs, "BLOCKED_DATA", costCheck.blockers, {
    equity: snapshot.equity,
    riskPercent: policy.riskPercent,
    requestedLeverage: policy.requestedLeverage,
    marginMode: policy.marginMode,
    policyId: policy.policyId,
    policyVersion: policy.policyVersion,
    contractRuleVersion: contractEvidence.ruleVersion,
    entryPrice: marketEvidence.entryPrice,
    stopLossPrice: marketEvidence.stopLossPrice
  });
  const costEvidence = costCheck.evidence;
  const paperSide = toPaperSide(input.side);
  const openPositions = snapshot.state.positions.filter((position) => position.status !== "closed");
  const openExposure2 = openPositions.reduce((sum, position) => sum + position.notionalValue, 0);
  const sameDirectionExposure2 = openPositions.filter((position) => position.side === paperSide).reduce((sum, position) => sum + position.notionalValue, 0);
  const riskEngineResult = calculateTradingRisk({
    market: tradingRiskMarket(market),
    symbol,
    side: paperSide,
    accountBalance: snapshot.equity,
    entryPrice: marketEvidence.entryPrice,
    stopLossPrice: marketEvidence.stopLossPrice,
    targetPrice1: null,
    targetPrice2: null,
    leverage: policy.requestedLeverage,
    riskPercent: policy.riskPercent,
    entryFeeRate: costEvidence.entryFeeRate,
    exitFeeRate: costEvidence.exitFeeRate,
    slippageRate: costEvidence.slippageRate,
    estimatedFundingRate: costEvidence.estimatedFundingRate,
    quantityStep: rules.quantityStep,
    quantityPrecision: rules.quantityPrecision,
    minimumQuantity: rules.minimumQuantity,
    minimumNotional: rules.minimumNotional,
    maintenanceMarginRate: market === "CRYPTO_FUTURES" ? rules.maintenanceMarginRate : null,
    maximumLeverage: rules.maximumLeverage,
    appMaximumLeverage: market === "CRYPTO_FUTURES" ? policy.maximumLeverage : null,
    contractRulesStatus: rules.status,
    dailyRealizedPnl: snapshot.state.riskState.dailyRealizedPnl,
    weeklyRealizedPnl: snapshot.state.riskState.weeklyRealizedPnl,
    consecutiveLosses: snapshot.state.riskState.consecutiveLosses,
    openExposure: openExposure2,
    sameDirectionExposure: sameDirectionExposure2,
    dataStatus: marketEvidence.status
  }, new Date(nowMs));
  const provenance = [
    ...policy.provenance,
    ...snapshot.provenance,
    ...contractEvidence.provenance,
    ...marketEvidence.provenance,
    ...costEvidence.provenance,
    policy.source,
    contractEvidence.source,
    marketEvidence.source,
    costEvidence.source,
    "trading-risk-engine.service.ts"
  ].filter(nonEmpty10);
  const observedAtMs = Math.min(
    policy.observedAtMs,
    snapshot.observedAtMs,
    contractEvidence.observedAtMs,
    marketEvidence.observedAtMs,
    costEvidence.observedAtMs
  );
  const common = {
    provenance,
    observedAtMs,
    market,
    symbol,
    strategyScope,
    side: input.side,
    researchCodeSha: input.researchCodeSha,
    paperStateSourceSha: input.paperStateSourceSha,
    paperAccountId: snapshot.accountId,
    equity: snapshot.equity,
    riskPercent: policy.riskPercent,
    requestedLeverage: policy.requestedLeverage,
    effectiveLeverage: policy.requestedLeverage,
    marginMode: policy.marginMode,
    policyId: policy.policyId,
    policyVersion: policy.policyVersion,
    contractRuleVersion: contractEvidence.ruleVersion,
    entryPrice: marketEvidence.entryPrice,
    stopLossPrice: marketEvidence.stopLossPrice,
    rawQuantity: riskEngineResult.rawQuantity,
    roundedQuantity: riskEngineResult.recommendedQuantity,
    estimatedNotional: riskEngineResult.notionalValue,
    riskAmount: riskEngineResult.maximumRiskAmount,
    riskEngineResult
  };
  if (!riskEngineResult.allowed || !positive9(riskEngineResult.recommendedQuantity) || !positive9(riskEngineResult.notionalValue) || !positive9(riskEngineResult.maximumRiskAmount)) {
    const blockers = riskEngineResult.blockCodes.length > 0 ? riskEngineResult.blockCodes.map((code) => `RISK_ENGINE_${code}`) : ["RISK_ENGINE_NO_ELIGIBLE_QUANTITY"];
    return blankEvidence(input, nowMs, "NO_TRADE", blockers, {
      ...common,
      targetQuantity: null,
      valid: true,
      eligible: false
    });
  }
  return deepFreeze4({
    schemaVersion: AUTHORITATIVE_PAPER_RISK_SIZING_SOURCE_VERSION,
    status: "PRESENT",
    source: "GENERIC_AUTHORITATIVE_PAPER_RISK_SIZING",
    ...common,
    generatedAt: new Date(nowMs).toISOString(),
    targetQuantity: riskEngineResult.recommendedQuantity,
    valid: true,
    eligible: true,
    blockers: [],
    blockedReason: null,
    executionAuthority: "NONE",
    privateApiAllowed: false,
    liveTrading: false,
    financialMutationAllowed: false,
    privateProviderCallCount: 0,
    realOrderSideEffectCount: 0
  });
}
var AUTHORITATIVE_PAPER_RISK_SIZING_SOURCE_SAFETY = Object.freeze({
  schemaVersion: AUTHORITATIVE_PAPER_RISK_SIZING_SOURCE_VERSION,
  riskPolicyDecisionAuthority: "NONE",
  riskPercentDefaultAllowed: false,
  leverageDefaultAllowed: false,
  equityDefaultAllowed: false,
  minimumQuantityFabricationAllowed: false,
  unknownEvidenceIsZero: false,
  existingTradingRiskEngineRequired: true,
  executionAuthority: "NONE",
  privateApiAllowed: false,
  liveTrading: false,
  financialMutationAllowed: false,
  privateProviderCallCount: 0,
  realOrderSideEffectCount: 0
});

// src/services/authoritative-paper-generic-risk-policy-producer.service.ts
var AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_PRODUCER_VERSION = "authoritative-paper-generic-risk-policy-producer-v1";
var AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_RECORD_VERSION = "authoritative-paper-generic-risk-policy-record-v1";
var AUTHORITATIVE_PAPER_GENERIC_RISK_SIZING_BRIDGE_VERSION = "authoritative-paper-generic-risk-sizing-bridge-v1";
var SUPPORTED_MARKETS = /* @__PURE__ */ new Set([
  "KR_STOCK",
  "US_STOCK",
  "CRYPTO_SPOT",
  "CRYPTO_FUTURES"
]);
function record6(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function nonEmpty11(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function exactSha7(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
}
function positive10(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
function fresh5(observedAtMs, maximumAgeMs, nowMs) {
  return positive10(observedAtMs) && positive10(maximumAgeMs) && observedAtMs <= nowMs && nowMs - observedAtMs <= maximumAgeMs;
}
function nonEmptyStrings3(value) {
  return Array.isArray(value) && value.length > 0 && value.every(nonEmpty11);
}
function supportedMarketScopes(value) {
  return Array.isArray(value) && value.length > 0 && value.every((market) => SUPPORTED_MARKETS.has(market));
}
function normalizedSymbolScopes(value) {
  if (value === "*") return "*";
  if (!Array.isArray(value) || value.length === 0) return null;
  const scopes = value.map(normalizeSymbol2);
  return scopes.every((symbol) => symbol != null) ? Object.freeze(scopes) : null;
}
function normalizeSymbol2(value) {
  if (!nonEmpty11(value)) return null;
  const symbol = value.trim().toUpperCase();
  return /^[A-Z0-9._:-]{1,40}$/u.test(symbol) ? symbol : null;
}
function blocked5(request, blockers) {
  return Object.freeze({
    schemaVersion: AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_PRODUCER_VERSION,
    status: "BLOCKED_DATA",
    recordId: null,
    recordVersion: null,
    source: null,
    provenance: Object.freeze([]),
    observedAtMs: null,
    maximumAgeMs: null,
    researchCodeSha: exactSha7(request.researchCodeSha) ? request.researchCodeSha : null,
    policyEvidence: null,
    blockers: Object.freeze([...new Set(blockers)]),
    executionAuthority: "NONE",
    privateApiAllowed: false,
    liveTrading: false,
    realOrderAllowed: false,
    financialMutationAllowed: false
  });
}
function validateRequest(request) {
  const blockers = [];
  if (!SUPPORTED_MARKETS.has(request?.market)) blockers.push("RISK_POLICY_SOURCE_MARKET_UNSUPPORTED");
  if (!normalizeSymbol2(request?.symbol)) blockers.push("RISK_POLICY_SOURCE_SYMBOL_INVALID");
  if (!nonEmpty11(request?.strategyScope)) blockers.push("RISK_POLICY_SOURCE_STRATEGY_SCOPE_REQUIRED");
  if (!exactSha7(request?.researchCodeSha)) blockers.push("RISK_POLICY_SOURCE_EXACT_RESEARCH_SHA_REQUIRED");
  return blockers;
}
function validateRecordEnvelope(value, request, nowMs) {
  const blockers = [];
  const object = record6(value);
  if (!object) return { record: null, blockers: ["RISK_POLICY_CANONICAL_RECORD_MISSING"] };
  if (object.schemaVersion !== AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_RECORD_VERSION) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_SCHEMA_INVALID");
  }
  if (!nonEmpty11(object.recordId)) blockers.push("RISK_POLICY_CANONICAL_RECORD_ID_MISSING");
  if (!nonEmpty11(object.recordVersion)) blockers.push("RISK_POLICY_CANONICAL_RECORD_VERSION_MISSING");
  if (!nonEmpty11(object.policyId)) blockers.push("RISK_POLICY_CANONICAL_RECORD_POLICY_ID_MISSING");
  if (!nonEmpty11(object.policyVersion)) blockers.push("RISK_POLICY_CANONICAL_RECORD_POLICY_VERSION_MISSING");
  if (!nonEmpty11(object.source)) blockers.push("RISK_POLICY_CANONICAL_RECORD_SOURCE_MISSING");
  if (!nonEmptyStrings3(object.provenance)) blockers.push("RISK_POLICY_CANONICAL_RECORD_PROVENANCE_MISSING");
  if (!fresh5(object.observedAtMs, object.maximumAgeMs, nowMs)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_STALE_OR_INVALID");
  }
  if (!exactSha7(object.researchCodeSha) || object.researchCodeSha !== request.researchCodeSha) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_RESEARCH_SHA_MISMATCH");
  }
  if (!supportedMarketScopes(object.marketScopes)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_MARKET_SCOPES_INVALID");
  } else if (!object.marketScopes.includes(request.market)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_WRONG_MARKET_SCOPE");
  }
  if (!nonEmptyStrings3(object.strategyScopes)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_STRATEGY_SCOPES_INVALID");
  } else if (!object.strategyScopes.map((scope) => scope.trim()).includes(request.strategyScope.trim())) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_WRONG_STRATEGY_SCOPE");
  }
  const symbolScopes = normalizedSymbolScopes(object.symbolScopes);
  if (!symbolScopes) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_SYMBOL_SCOPES_INVALID");
  } else if (symbolScopes !== "*" && !symbolScopes.includes(normalizeSymbol2(request.symbol))) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_WRONG_SYMBOL_SCOPE");
  }
  if (!positive10(object.riskPercent)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_RISK_PERCENT_INVALID");
  }
  if (!positive10(object.requestedLeverage)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_REQUESTED_LEVERAGE_INVALID");
  }
  if (object.maximumLeverage != null && !positive10(object.maximumLeverage)) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_MAXIMUM_LEVERAGE_INVALID");
  }
  if (positive10(object.requestedLeverage) && positive10(object.maximumLeverage) && object.requestedLeverage > object.maximumLeverage) {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_REQUESTED_LEVERAGE_EXCEEDS_MAXIMUM");
  }
  if (object.marginMode !== "cash" && object.marginMode !== "isolated" && object.marginMode !== "cross") {
    blockers.push("RISK_POLICY_CANONICAL_RECORD_MARGIN_MODE_INVALID");
  }
  return blockers.length > 0 ? { record: null, blockers: Object.freeze(blockers) } : { record: value, blockers: Object.freeze([]) };
}
function createAuthoritativePaperGenericRiskPolicyProducer(input) {
  if (typeof input?.readCanonicalRecord !== "function") {
    throw new TypeError("AUTHORITATIVE_GENERIC_RISK_POLICY_CANONICAL_RECORD_SOURCE_REQUIRED");
  }
  const now = input.now ?? Date.now;
  if (typeof now !== "function") {
    throw new TypeError("AUTHORITATIVE_GENERIC_RISK_POLICY_CLOCK_REQUIRED");
  }
  return async function produceAuthoritativePaperGenericRiskPolicy(request) {
    const requestBlockers = validateRequest(request);
    if (requestBlockers.length > 0) return blocked5(request ?? {}, requestBlockers);
    const sourceReadStartedAtMs = now();
    if (!positive10(sourceReadStartedAtMs)) return blocked5(request, ["RISK_POLICY_SOURCE_CLOCK_INVALID"]);
    let rawRecord;
    try {
      rawRecord = await input.readCanonicalRecord(Object.freeze({
        market: request.market,
        symbol: normalizeSymbol2(request.symbol),
        strategyScope: request.strategyScope.trim(),
        researchCodeSha: request.researchCodeSha
      }));
    } catch {
      return blocked5(request, ["RISK_POLICY_CANONICAL_RECORD_SOURCE_ERROR"]);
    }
    const nowMs = now();
    if (!positive10(nowMs) || nowMs < sourceReadStartedAtMs) {
      return blocked5(request, ["RISK_POLICY_SOURCE_CLOCK_INVALID"]);
    }
    const checked = validateRecordEnvelope(rawRecord, request, nowMs);
    if (!checked.record) return blocked5(request, checked.blockers);
    const canonicalRecord = checked.record;
    const symbolScopes = normalizedSymbolScopes(canonicalRecord.symbolScopes);
    const policyEvidence = Object.freeze({
      schemaVersion: "authoritative-paper-generic-risk-policy-evidence-v1",
      policyId: canonicalRecord.policyId.trim(),
      policyVersion: canonicalRecord.policyVersion.trim(),
      source: canonicalRecord.source.trim(),
      provenance: Object.freeze(canonicalRecord.provenance.map((item) => item.trim())),
      observedAtMs: canonicalRecord.observedAtMs,
      maximumAgeMs: canonicalRecord.maximumAgeMs,
      researchCodeSha: canonicalRecord.researchCodeSha,
      marketScopes: Object.freeze([...canonicalRecord.marketScopes]),
      strategyScopes: Object.freeze(canonicalRecord.strategyScopes.map((scope) => scope.trim())),
      symbolScopes,
      riskPercent: canonicalRecord.riskPercent,
      requestedLeverage: canonicalRecord.requestedLeverage,
      maximumLeverage: canonicalRecord.maximumLeverage,
      marginMode: canonicalRecord.marginMode
    });
    return Object.freeze({
      schemaVersion: AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_PRODUCER_VERSION,
      status: "PRESENT",
      recordId: canonicalRecord.recordId.trim(),
      recordVersion: canonicalRecord.recordVersion.trim(),
      source: canonicalRecord.source.trim(),
      provenance: Object.freeze([
        ...canonicalRecord.provenance.map((item) => item.trim()),
        `canonicalRecord:${canonicalRecord.recordId.trim()}`,
        `recordVersion:${canonicalRecord.recordVersion.trim()}`
      ]),
      observedAtMs: canonicalRecord.observedAtMs,
      maximumAgeMs: canonicalRecord.maximumAgeMs,
      researchCodeSha: canonicalRecord.researchCodeSha,
      // Every policy value comes from the explicit canonical record. Merged #769
      // remains the final validator and the sole quantity calculator.
      policyEvidence,
      blockers: Object.freeze([]),
      executionAuthority: "NONE",
      privateApiAllowed: false,
      liveTrading: false,
      realOrderAllowed: false,
      financialMutationAllowed: false
    });
  };
}
async function buildAuthoritativePaperRiskSizingFromGenericRiskPolicySource(input, producer, nowMs = Date.now()) {
  if (typeof producer !== "function") {
    throw new TypeError("AUTHORITATIVE_GENERIC_RISK_POLICY_PRODUCER_REQUIRED");
  }
  const policySource = await producer({
    market: input.market,
    symbol: input.symbol,
    strategyScope: input.strategyScope,
    researchCodeSha: input.researchCodeSha
  });
  const sizingEvidence = buildAuthoritativePaperRiskSizingEvidence({
    ...input,
    riskPolicy: policySource.policyEvidence
  }, nowMs);
  return Object.freeze({
    schemaVersion: AUTHORITATIVE_PAPER_GENERIC_RISK_SIZING_BRIDGE_VERSION,
    policySource,
    sizingEvidence,
    executionAuthority: "NONE",
    privateApiAllowed: false,
    liveTrading: false,
    realOrderAllowed: false,
    financialMutationAllowed: false
  });
}
var AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_PRODUCER_SAFETY = Object.freeze({
  schemaVersion: AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_PRODUCER_VERSION,
  explicitCanonicalRecordRequired: true,
  asyncCanonicalRecordSourceSupported: true,
  engineGuardrailsArePolicyEvidence: false,
  riskPercentDefaultAllowed: false,
  requestedLeverageDefaultAllowed: false,
  marginModeDefaultAllowed: false,
  maximumLeverageDefaultAllowed: false,
  wildcardSymbolDefaultAllowed: false,
  canonicalConsumerValidationRequired: true,
  riskSizingConsumer: "authoritative-paper-risk-sizing-source.service.ts",
  executionAuthority: "NONE",
  privateApiAllowed: false,
  liveTrading: false,
  realOrderAllowed: false,
  financialMutationAllowed: false
});

// src/services/authoritative-paper-evidence-sources.service.ts
var AUTHORITATIVE_PAPER_EVIDENCE_SOURCES_VERSION = "authoritative-paper-evidence-sources-v1";
var AUTHORITATIVE_PAPER_BLOCKED_DATA_SOURCE_CONTRACT_VERSION = "authoritative-paper-blocked-data-source-contract-v1";
var AUTHORITATIVE_PAPER_CALLBACK_OWNER_CONTRACT_VERSION = "authoritative-paper-callback-owner-contract-v1";
var BITGET_BASE_URL2 = "https://api.bitget.com";
var FUTURES_LANE = FORWARD_OBSERVER_LANES.find((lane) => lane.market === "CRYPTO_FUTURES");
var NATURAL_CYCLE_MAX_SIZING_ITERATIONS = 8;
var NATURAL_CYCLE_EVIDENCE_MAXIMUM_AGE_MS = 3e4;
var NATURAL_CYCLE_EXECUTION_OBSERVATION_ATTEMPTS = 3;
var NATURAL_CYCLE_EXECUTION_OBSERVATION_RETRY_DELAY_MS = 400;
function exactSha8(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
}
function scannerCard(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const card = value;
  return typeof card.signalId === "string" && typeof card.symbol === "string" ? value : null;
}
function abortSignal2(value) {
  return value instanceof AbortSignal ? value : void 0;
}
function publicUrl(request) {
  if (request.method !== "GET") throw new Error("AUTHORITATIVE_PUBLIC_MARKET_GET_REQUIRED");
  const url = new URL(request.path, BITGET_BASE_URL2);
  url.search = request.query;
  return url;
}
function ownedSource({
  callback,
  implementation,
  requiredData,
  source
}) {
  return Object.freeze(Object.assign(source, {
    authoritativeOwner: Object.freeze({
      schemaVersion: AUTHORITATIVE_PAPER_CALLBACK_OWNER_CONTRACT_VERSION,
      callback,
      ownerStatus: "OWNER_EXISTS",
      dataReadiness: "RUNTIME_VALIDATED_BLOCKED_DATA",
      implementation,
      requiredData: Object.freeze([...requiredData]),
      missingDataBehavior: "BLOCKED_DATA",
      unknownIsZero: false
    })
  }));
}
function defaultDependencies() {
  return Object.freeze({
    scan: CryptoSignalScannerService.scan.bind(CryptoSignalScannerService),
    align: CryptoPricePrecisionService.align.bind(CryptoPricePrecisionService),
    rank: rankScannerCandidates,
    withCanonicalActions: withScannerCanonicalActions,
    attachCanonicalIdentity: attachScannerCanonicalPaperIdentity,
    resolveCanonicalIdentity: resolveScannerCanonicalPaperIdentity,
    prepareObservation: prepareForwardRecommendationObservation,
    latestEvidenceTimestamp: latestCardEvidenceTimestamp,
    buildPublicRequests: buildBitgetFuturesPublicRequests,
    buildPublicEvidence: buildBitgetFuturesPublicEvidence,
    fetchPublicJson: (url, input) => fetchPublicMarketJson(url, input),
    paperStateSnapshotForCard: async () => null,
    sizedContractInputForCard: async () => null,
    executionObservationInputForCard: async () => null,
    executionSizingEvidenceForCard: async () => null,
    supplementalCostInputForCard: async () => null,
    publicEvidenceForSupplementalCostForCard: async () => null,
    executionObservationForSupplementalCostForCard: async () => null,
    now: Date.now
  });
}
function normalizeRankedScannerResponse(response, researchCodeSha, dependencies) {
  const scannerGrades = /* @__PURE__ */ new Map();
  for (const card of response.cards) {
    if (card.signalId && (card.signalGrade === "S" || card.signalGrade === "A")) {
      scannerGrades.set(card.signalId, card.signalGrade);
    }
  }
  const ranking = dependencies.rank({
    cards: response.cards,
    market: response.market,
    strategy: "swing",
    limit: 10
  });
  const directionalCards = ranking.cards.filter((card) => card.direction === "LONG" || card.direction === "SHORT").map((card) => {
    const scannerGrade = card.signalId ? scannerGrades.get(card.signalId) : null;
    return scannerGrade != null && card.signalGrade !== scannerGrade ? { ...card, signalGrade: scannerGrade } : card;
  });
  const actioned = dependencies.withCanonicalActions({
    ...response,
    cards: directionalCards,
    execution: {
      ...response.execution,
      hardFilterPassCount: ranking.diagnostics.hardFilterPassCount,
      hardFilterRejectedCount: ranking.diagnostics.hardFilterRejectedCount,
      softCandidateCount: ranking.diagnostics.softCandidateCount,
      finalDisplayedCount: directionalCards.length,
      sGradeCount: directionalCards.filter((card) => card.signalGrade === "S").length,
      aGradeCount: directionalCards.filter((card) => card.signalGrade === "A").length,
      bGradeCount: directionalCards.filter((card) => card.signalGrade === "B").length,
      backtestMissingCount: ranking.diagnostics.backtestMissingCount
    }
  });
  return dependencies.attachCanonicalIdentity({
    response: actioned,
    market: "CRYPTO_FUTURES",
    researchCodeSha
  });
}
function createAuthoritativePaperEvidenceSourceWiring({
  researchCodeSha,
  dependencies: overrides = {}
}) {
  const normalizedSha = String(researchCodeSha ?? "").trim().toLowerCase();
  if (!exactSha8(normalizedSha)) throw new TypeError("authoritative Paper evidence sources require an exact research SHA");
  if (!FUTURES_LANE) throw new Error("FORWARD_OBSERVER_FUTURES_LANE_REQUIRED");
  const dependencies = Object.freeze({ ...defaultDependencies(), ...overrides });
  const callbackOwnerSources = Object.freeze({
    paperStateForCard: ownedSource({
      callback: "paperStateForCard",
      implementation: "paperStateFromAuthoritativeSnapshot/validateImmutablePaperTradingStateSnapshot",
      requiredData: ["lossless immutable PaperTradingState snapshot from the canonical Paper state writer"],
      source: async (context) => {
        const snapshot = await dependencies.paperStateSnapshotForCard(context);
        return snapshot == null ? null : paperStateFromAuthoritativeSnapshot(snapshot, dependencies.now());
      }
    }),
    contractRulesForCard: ownedSource({
      callback: "contractRulesForCard",
      implementation: "buildAuthoritativeSizedContractRules/selectBitgetPositionTier",
      requiredData: ["public contracts", "public position tier schedule", "sized notional", "immutable risk policy evidence"],
      source: async (context) => {
        const input = await dependencies.sizedContractInputForCard(context);
        return input == null ? null : buildAuthoritativeSizedContractRules(input).contractRules;
      }
    }),
    executionObservationForCard: ownedSource({
      callback: "executionObservationForCard",
      implementation: "buildAuthoritativePaperExecutionObservation/buildPaperSimulatedExecutionEvidence",
      requiredData: [
        "public L2 depth",
        "target quantity",
        "request timing",
        "immutable risk policy evidence",
        "optional LIVE_SUBMITTED_EXECUTION calibration reported separately from Paper simulation readiness"
      ],
      source: async (context) => {
        let input = await dependencies.executionObservationInputForCard(context);
        if (input == null) {
          const sizingEvidence = await dependencies.executionSizingEvidenceForCard(context);
          if (sizingEvidence == null) return null;
          input = await collectAuthoritativePaperExecutionObservationInput({
            context,
            sizingEvidence,
            fetchPublicJson: dependencies.fetchPublicJson,
            now: dependencies.now
          });
        }
        return input == null ? null : buildAuthoritativePaperExecutionObservation(input);
      }
    }),
    supplementalCostEvidenceForCard: ownedSource({
      callback: "supplementalCostEvidenceForCard",
      implementation: "collectAuthoritativePaperLatencyCostEvidence/bindAuthoritativePaperLatencyToSupplementalCostInput/buildAuthoritativeSupplementalCostEvidence",
      requiredData: ["latency cost evidence", "liquidity impact cost evidence", "partial-fill cost evidence", "funding evidence"],
      source: async (context) => {
        const [input, publicEvidence, executionObservation] = await Promise.all([
          dependencies.supplementalCostInputForCard(context),
          dependencies.publicEvidenceForSupplementalCostForCard(context),
          dependencies.executionObservationForSupplementalCostForCard(context)
        ]);
        const audit = auditAuthoritativeSupplementalCostSources({
          publicEvidence,
          executionObservation,
          supplemental: input,
          nowMs: dependencies.now()
        });
        return audit.supplementalCostInput == null ? null : buildAuthoritativeSupplementalCostEvidence(audit.supplementalCostInput);
      }
    })
  });
  return Object.freeze({
    async scanBatchForMarket({ market, signal }) {
      if (market !== "CRYPTO_FUTURES") throw new Error("AUTHORITATIVE_SCANNER_MARKET_NOT_OWNED");
      const outerSignal = abortSignal2(signal);
      let lastUniverse = { totalCount: 0 };
      return async function scanBatch({ market: selectedMarket, cursor }) {
        if (selectedMarket !== "CRYPTO_FUTURES") throw new Error("AUTHORITATIVE_SCANNER_MARKET_MISMATCH");
        const request = {
          memberId: "forward-observer-public-only",
          market: "futures",
          strategyMode: "swing",
          timeframe: FUTURES_LANE.timeframe,
          condition: "trend",
          cursor,
          batchSize: FUTURES_LANE.batchSize,
          signal: outerSignal
        };
        let normalized = null;
        let pageFailures = 0;
        let pageErrorCode = "SCANNER_PAGE_RETRY_EXHAUSTED_CONTINUED";
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const scanned = await dependencies.scan(request);
            const totalCount = Number(scanned?.universe?.totalCount);
            if (Number.isFinite(totalCount) && totalCount > 0) {
              lastUniverse = {
                totalCount,
                ...typeof scanned?.universe?.source === "string" ? { source: scanned.universe.source } : {}
              };
            }
            const aligned = await dependencies.align("futures", scanned, outerSignal);
            normalized = normalizeRankedScannerResponse(aligned, normalizedSha, dependencies);
            break;
          } catch (error) {
            pageFailures += 1;
            const message = error instanceof Error ? error.message : String(error);
            pageErrorCode = `SCANNER_PAGE_FAILED_CONTINUED:${message.slice(0, 80)}`;
            console.error("[authoritative-scan] page failure", JSON.stringify({
              cursor,
              attempt: attempt + 1,
              message: message.slice(0, 200)
            }));
            if (outerSignal?.aborted) throw error;
            if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 400));
          }
        }
        if (normalized == null) {
          const nextCursor = cursor + FUTURES_LANE.batchSize;
          return {
            requestId: `skip-${cursor}`,
            market: "futures",
            cards: [],
            alerts: [],
            failures: [{
              symbol: "*",
              reason: "provider_error",
              message: pageErrorCode
            }],
            execution: {
              requestedCount: FUTURES_LANE.batchSize,
              startedCount: 0,
              completedCount: 0,
              providerErrorCount: FUTURES_LANE.batchSize,
              partial: true,
              timedOut: false,
              cancelled: false,
              hardFilterPassCount: 0,
              hardFilterRejectedCount: 0,
              softCandidateCount: 0,
              finalDisplayedCount: 0
            },
            universe: {
              totalCount: lastUniverse.totalCount,
              cursor,
              nextCursor,
              ...lastUniverse.source ? { source: lastUniverse.source } : {},
              partial: true,
              stale: false
            },
            dataState: "partial",
            message: "페이지 조회 실패로 건너뛰고 다음 페이지를 계속 평가합니다.",
            generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
            orderSubmitted: false,
            exchangeRequestSent: false
          };
        }
        return pageFailures > 0 ? { ...normalized, execution: { ...normalized.execution, partial: true } } : normalized;
      };
    },
    paperCandidateForCard({ card, market }) {
      const value = scannerCard(card);
      if (!value || market !== "CRYPTO_FUTURES") return null;
      return dependencies.resolveCanonicalIdentity({
        card: value,
        market,
        researchCodeSha: normalizedSha
      }).paperCandidate;
    },
    learningSnapshotForCard({ card, market }) {
      const value = scannerCard(card);
      if (!value || market !== "CRYPTO_FUTURES") return null;
      const candidate = dependencies.resolveCanonicalIdentity({
        card: value,
        market,
        researchCodeSha: normalizedSha
      }).paperCandidate;
      const dataTimestamp = dependencies.latestEvidenceTimestamp(value);
      if (!candidate || !dataTimestamp) return null;
      const decision2 = dependencies.prepareObservation({
        card: value,
        strategyIdentity: {
          strategyId: candidate.signal.strategyIdentity.strategyId,
          strategyVersion: candidate.signal.strategyIdentity.strategyVersion,
          parameterHash: candidate.signal.strategyIdentity.parameterHash,
          researchCodeSha: candidate.signal.strategyIdentity.researchCodeSha,
          market: candidate.signal.market,
          symbol: candidate.signal.symbol,
          timeframe: candidate.signal.timeframe,
          horizon: candidate.signal.horizon,
          direction: candidate.signal.direction
        },
        dataTimestamp,
        dataMaxAgeMs: forwardObserverDataMaxAgeMs(candidate.signal.timeframe),
        publicDataOnly: true
      });
      return decision2.status === "OBSERVATION_READY" ? decision2.observation?.snapshot ?? null : null;
    },
    ...callbackOwnerSources,
    async publicEvidenceForCard({ card, market, signal }) {
      const value = scannerCard(card);
      if (!value || market !== "CRYPTO_FUTURES") return null;
      const requests = dependencies.buildPublicRequests(value.symbol);
      const requestSignal = abortSignal2(signal);
      const entries = await Promise.all(Object.entries(requests).map(async ([key, request]) => [
        key,
        await dependencies.fetchPublicJson(publicUrl(request), { provider: "bitget", signal: requestSignal })
      ]));
      const payloads = Object.fromEntries(entries);
      const nowMs = dependencies.now();
      if (!Number.isFinite(nowMs) || nowMs <= 0) throw new Error("AUTHORITATIVE_PUBLIC_EVIDENCE_CLOCK_INVALID");
      return dependencies.buildPublicEvidence({
        symbol: value.symbol,
        nowMs,
        ticker: payloads.ticker,
        funding: payloads.funding,
        openInterest: payloads.openInterest,
        contract: payloads.contract,
        candles5m: payloads.symbol5m,
        candles1h: payloads.symbol1h,
        benchmarkBtc1h: payloads.benchmarkBtc1h,
        benchmarkBtc1d: payloads.benchmarkBtc1d
      });
    }
  });
}
function naturalRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function naturalNonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function naturalPositive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
function naturalFresh(observedAtMs, maximumAgeMs, nowMs) {
  return naturalPositive(observedAtMs) && naturalPositive(maximumAgeMs) && observedAtMs <= nowMs && nowMs - observedAtMs <= maximumAgeMs;
}
function naturalFundingBoundSupplementalCostInput(input) {
  const candidateCostPolicyId = naturalNonEmpty(input.candidate.signal.strategyIdentity.costPolicyVersion) ? input.candidate.signal.strategyIdentity.costPolicyVersion.trim() : null;
  const costPolicyId = candidateCostPolicyId ?? (naturalNonEmpty(input.sourceSupplementalCostInput?.costPolicyId) ? input.sourceSupplementalCostInput.costPolicyId.trim() : "");
  const fundingCost = buildAuthoritativePaperFundingHoldingHorizonCost({
    candidate: input.candidate,
    riskPolicy: input.riskPolicy,
    publicEvidence: input.publicEvidence,
    researchCodeSha: input.researchCodeSha,
    costPolicyId,
    entryTimestampMs: input.entryTimestampMs,
    expectedExitTimestampMs: input.candidate.signal.expiresAtMs,
    positionNotional: input.positionNotional,
    nowMs: input.nowMs,
    maximumAgeMs: NATURAL_CYCLE_EVIDENCE_MAXIMUM_AGE_MS
  });
  if (fundingCost.status !== "PRESENT" || fundingCost.fundingCostEvidence == null) return null;
  return Object.freeze({
    ...input.sourceSupplementalCostInput == null ? {} : {
      latency: input.sourceSupplementalCostInput.latency,
      liquidityImpact: input.sourceSupplementalCostInput.liquidityImpact,
      partialFillImpact: input.sourceSupplementalCostInput.partialFillImpact,
      nowMs: input.sourceSupplementalCostInput.nowMs,
      maximumAgeMs: input.sourceSupplementalCostInput.maximumAgeMs
    },
    costPolicyId,
    observedAtMs: naturalPositive(input.sourceSupplementalCostInput?.observedAtMs) ? input.sourceSupplementalCostInput.observedAtMs : input.publicEvidence.observedAtMs,
    // Natural Paper funding is owned by the candidate-bound holding-horizon
    // producer. A file-carried scalar cannot bypass this binding.
    funding: fundingCost.fundingCostEvidence
  });
}
function naturalSymbol(value) {
  if (!naturalNonEmpty(value)) return null;
  const symbol = value.trim().toUpperCase().replace(/[^A-Z0-9]/gu, "");
  return symbol.length > 0 && symbol.endsWith("USDT") ? symbol : null;
}
function naturalQuantityPrecision(step) {
  if (!naturalPositive(step)) return null;
  for (let precision = 0; precision <= 12; precision += 1) {
    const scaled = step * 10 ** precision;
    if (Math.abs(scaled - Math.round(scaled)) <= Number.EPSILON * Math.max(1, Math.abs(scaled)) * 8) {
      return precision;
    }
  }
  return null;
}
function naturalExecutionRiskPolicy(sourceResult, request, nowMs) {
  if (sourceResult.status !== "PRESENT") return null;
  const value = naturalRecord(sourceResult.policyEvidence);
  if (!value || value.schemaVersion !== "authoritative-paper-generic-risk-policy-evidence-v1" || !naturalNonEmpty(value.policyId) || !naturalNonEmpty(value.policyVersion) || !naturalNonEmpty(value.source) || !Array.isArray(value.provenance) || value.provenance.length === 0 || !value.provenance.every(naturalNonEmpty) || value.researchCodeSha !== request.researchCodeSha || !Array.isArray(value.marketScopes) || !value.marketScopes.includes(request.market) || !Array.isArray(value.strategyScopes) || !value.strategyScopes.includes(request.strategyScope) || value.symbolScopes !== "*" && (!Array.isArray(value.symbolScopes) || !value.symbolScopes.map(naturalSymbol).includes(naturalSymbol(request.symbol))) || !naturalPositive(value.riskPercent) || value.riskPercent > 1 || !naturalPositive(value.requestedLeverage) || !naturalPositive(value.maximumLeverage) || value.requestedLeverage > value.maximumLeverage || value.marginMode !== "isolated" && value.marginMode !== "cross" || !naturalFresh(Number(value.observedAtMs), Number(value.maximumAgeMs), nowMs)) {
    return null;
  }
  return Object.freeze({
    schemaVersion: "authoritative-paper-risk-policy-evidence-v1",
    leverage: value.requestedLeverage,
    riskPercent: value.riskPercent,
    marginMode: value.marginMode,
    source: `${value.source.trim()}:${value.policyId.trim()}:${value.policyVersion.trim()}`,
    observedAtMs: Number(value.observedAtMs),
    maximumAgeMs: Number(value.maximumAgeMs)
  });
}
function naturalPositionTierUrl(symbol) {
  const url = new URL("/api/v2/mix/market/query-position-lever", BITGET_BASE_URL2);
  url.search = new URLSearchParams({
    productType: "usdt-futures",
    symbol
  }).toString();
  return url;
}
function naturalPositionTierRows(value) {
  if (Array.isArray(value)) return value.length > 0 ? Object.freeze([...value]) : null;
  const envelope = naturalRecord(value);
  if (!envelope || envelope.code !== "00000" || !Array.isArray(envelope.data) || envelope.data.length === 0) {
    return null;
  }
  return Object.freeze([...envelope.data]);
}
function naturalEmptyResolution(partial = {}) {
  return Object.freeze({
    paperStateSnapshot: null,
    paperState: null,
    publicEvidence: null,
    sizedContractInput: null,
    executionObservationInput: null,
    executionObservation: null,
    supplementalCostInput: null,
    ...partial
  });
}
function createAuthoritativePaperNaturalCycleEvidenceSourceWiring({
  researchCodeSha,
  sources,
  dependencies: overrides = {}
}) {
  if (typeof sources?.paperStateSnapshotForCard !== "function" || typeof sources?.riskPolicyRecordForCard !== "function" || typeof sources?.supplementalCostInputForCard !== "function") {
    throw new TypeError("AUTHORITATIVE_NATURAL_CYCLE_SOURCE_CALLBACKS_REQUIRED");
  }
  const normalizedSha = String(researchCodeSha ?? "").trim().toLowerCase();
  if (!exactSha8(normalizedSha)) throw new TypeError("authoritative Natural cycle requires an exact research SHA");
  const dependencies = Object.freeze({ ...defaultDependencies(), ...overrides });
  const snapshotCache = /* @__PURE__ */ new WeakMap();
  const publicEvidenceCache = /* @__PURE__ */ new WeakMap();
  const resolutionCache = /* @__PURE__ */ new WeakMap();
  const defaultEvidenceContext = Object.freeze({ card: null, market: "CRYPTO_FUTURES" });
  let baseWiring;
  function cacheKey2(context) {
    return context && typeof context === "object" ? context : defaultEvidenceContext;
  }
  function paperStateSnapshot(context) {
    const key = cacheKey2(context);
    const cached = snapshotCache.get(key);
    if (cached) return cached;
    const pending = Promise.resolve(sources.paperStateSnapshotForCard(context));
    snapshotCache.set(key, pending);
    return pending;
  }
  function publicEvidence(context) {
    const key = cacheKey2(context);
    const cached = publicEvidenceCache.get(key);
    if (cached) return cached;
    const pending = Promise.resolve(baseWiring.publicEvidenceForCard(context)).catch(() => null);
    publicEvidenceCache.set(key, pending);
    return pending;
  }
  async function resolveNaturalCycle(context) {
    const key = cacheKey2(context);
    const cached = resolutionCache.get(key);
    if (cached) return cached;
    const pending = (async () => {
      let partial = naturalEmptyResolution();
      const cycleState = { iteration: null, probeQuantity: null, targetQuantity: null, sizedNotional: null };
      const traceNatural = (stage, detail = {}) => {
        const trace = dependencies.trace;
        if (typeof trace !== "function") return;
        const rawSymbol = context?.card?.symbol;
        try {
          trace(Object.freeze({
            stage,
            symbol: typeof rawSymbol === "string" ? rawSymbol : null,
            iteration: cycleState.iteration,
            probeQuantity: cycleState.probeQuantity,
            targetQuantity: cycleState.targetQuantity,
            sizedNotional: cycleState.sizedNotional,
            ...detail
          }));
        } catch {
        }
      };
      try {
        const candidate = baseWiring.paperCandidateForCard(context);
        const learning = baseWiring.learningSnapshotForCard(context);
        if (!candidate || !learning) {
          traceNatural("CANDIDATE_OR_LEARNING_MISSING", {
            hasCandidate: Boolean(candidate),
            hasLearning: Boolean(learning)
          });
          return partial;
        }
        const snapshotValue = await paperStateSnapshot(context);
        if (snapshotValue == null) {
          traceNatural("PAPER_STATE_SNAPSHOT_MISSING");
          return partial;
        }
        let nowMs = dependencies.now();
        const snapshot = validateImmutablePaperTradingStateSnapshot(snapshotValue, nowMs);
        const state = snapshot.state;
        partial = naturalEmptyResolution({ paperStateSnapshot: snapshot, paperState: state });
        const marketEvidence = await publicEvidence(context);
        if (!marketEvidence || marketEvidence.dataQuality !== "ready") {
          traceNatural("PUBLIC_EVIDENCE_NOT_READY", { dataQuality: marketEvidence?.dataQuality ?? null });
          return partial;
        }
        const symbol = naturalSymbol(candidate.signal.symbol);
        if (!symbol || naturalSymbol(marketEvidence.symbol) !== symbol) {
          traceNatural("SYMBOL_MISMATCH", { candidateSymbol: symbol, evidenceSymbol: marketEvidence.symbol ?? null });
          return partial;
        }
        partial = naturalEmptyResolution({ ...partial, publicEvidence: marketEvidence });
        nowMs = dependencies.now();
        const strategyScope = candidate.signal.strategyIdentity.strategyId;
        const direction = candidate.signal.direction;
        if (direction !== "LONG" && direction !== "SHORT") {
          traceNatural("DIRECTION_INVALID", { direction: String(direction) });
          return partial;
        }
        const request = Object.freeze({
          market: "CRYPTO_FUTURES",
          symbol,
          strategyScope,
          researchCodeSha: normalizedSha
        });
        const policyProducer = createAuthoritativePaperGenericRiskPolicyProducer({
          readCanonicalRecord: (policyRequest) => sources.riskPolicyRecordForCard(context, policyRequest),
          now: dependencies.now
        });
        const policySource = await policyProducer(request);
        const executionRiskPolicy = naturalExecutionRiskPolicy(policySource, request, dependencies.now());
        if (!executionRiskPolicy) {
          traceNatural("RISK_POLICY_INVALID", {
            policyStatus: policySource?.status ?? null,
            blockers: Array.isArray(policySource?.blockers) ? policySource.blockers : []
          });
          return partial;
        }
        nowMs = dependencies.now();
        const sourceSupplementalCostInput = await sources.supplementalCostInputForCard(context).catch(() => null);
        const tierPayload = typeof sources.positionTiersForCard === "function" ? await sources.positionTiersForCard(context) : await dependencies.fetchPublicJson(naturalPositionTierUrl(symbol), {
          provider: "bitget",
          signal: abortSignal2(context.signal)
        });
        const positionTiers = naturalPositionTierRows(tierPayload);
        const quantityPrecision = naturalQuantityPrecision(marketEvidence.sizeMultiplier);
        if (!positionTiers || quantityPrecision == null) {
          traceNatural("POSITION_TIERS_INVALID", {
            hasTiers: Boolean(positionTiers),
            quantityPrecision: quantityPrecision ?? null,
            sizeMultiplier: marketEvidence.sizeMultiplier ?? null
          });
          return partial;
        }
        const dataMaxAgeMs = forwardObserverDataMaxAgeMs(candidate.signal.timeframe);
        const dataObservedAtMs = Date.parse(learning.dataTimestamp);
        if (!naturalFresh(dataObservedAtMs, dataMaxAgeMs, nowMs) || !naturalPositive(learning.entryPrice) || !naturalPositive(learning.stopLoss)) {
          traceNatural("LEARNING_FRESHNESS_OR_PRICE_INVALID", {
            dataObservedAtMs: Number.isFinite(dataObservedAtMs) ? dataObservedAtMs : null,
            dataMaxAgeMs,
            nowMs,
            fresh: naturalFresh(dataObservedAtMs, dataMaxAgeMs, nowMs),
            entryPrice: learning.entryPrice ?? null,
            stopLoss: learning.stopLoss ?? null
          });
          return partial;
        }
        const stablePolicyProducer = async () => policySource;
        const seenQuantities = /* @__PURE__ */ new Set();
        let probeQuantity = marketEvidence.minTradeNum;
        for (let iteration = 0; iteration < NATURAL_CYCLE_MAX_SIZING_ITERATIONS; iteration += 1) {
          cycleState.iteration = iteration;
          cycleState.probeQuantity = probeQuantity;
          cycleState.sizedNotional = probeQuantity * learning.entryPrice;
          if (!naturalPositive(probeQuantity)) {
            traceNatural("PROBE_QUANTITY_INVALID", { iteration, probeQuantity: String(probeQuantity) });
            return partial;
          }
          const quantityIdentity = probeQuantity.toPrecision(15);
          if (seenQuantities.has(quantityIdentity)) {
            traceNatural("SIZING_REPEATED_QUANTITY", { iteration, probeQuantity });
            return partial;
          }
          seenQuantities.add(quantityIdentity);
          const sizedNotional = probeQuantity * learning.entryPrice;
          const sizedContractInput = Object.freeze({
            publicEvidence: marketEvidence,
            positionTiers,
            sizedNotional,
            quantityPrecision,
            riskPolicy: executionRiskPolicy,
            observedAtMs: marketEvidence.observedAtMs,
            nowMs,
            maximumAgeMs: NATURAL_CYCLE_EVIDENCE_MAXIMUM_AGE_MS
          });
          const sizedContract = buildAuthoritativeSizedContractRules(sizedContractInput);
          const executionSizing = Object.freeze({
            schemaVersion: AUTHORITATIVE_PAPER_EXECUTION_SIZING_EVIDENCE_VERSION,
            signalId: candidate.signal.signalId,
            symbol,
            direction,
            targetQuantity: probeQuantity,
            riskPolicy: executionRiskPolicy,
            source: "GENERIC_AUTHORITATIVE_PAPER_RISK_SIZING_FIXED_POINT",
            observedAtMs: nowMs,
            maximumAgeMs: NATURAL_CYCLE_EVIDENCE_MAXIMUM_AGE_MS
          });
          const collectLatencyEvidence = () => collectAuthoritativePaperLatencyCostEvidence({
            market: "CRYPTO_FUTURES",
            symbol,
            researchCodeSha: normalizedSha,
            direction,
            readPublicMidpointQuote: (phase, attempt) => readBitgetPublicLatencyMidpointQuote({
              market: "CRYPTO_FUTURES",
              symbol,
              researchCodeSha: normalizedSha,
              phase,
              attempt,
              fetchPublicJson: dependencies.fetchPublicJson,
              signal: abortSignal2(context.signal)
            }),
            executeMeasuredPublicRequest: () => collectAuthoritativePaperExecutionObservationInput({
              context,
              sizingEvidence: executionSizing,
              fetchPublicJson: dependencies.fetchPublicJson,
              now: dependencies.now
            }),
            now: dependencies.now,
            maximumAgeMs: NATURAL_CYCLE_EVIDENCE_MAXIMUM_AGE_MS,
            maximumRequestDurationMs: NATURAL_CYCLE_EVIDENCE_MAXIMUM_AGE_MS,
            maximumPostObservationAttempts: 3
          });
          let latencyCollection = null;
          let executionInput = null;
          let executionObservation = null;
          let observationError = null;
          for (let attempt = 0; attempt < NATURAL_CYCLE_EXECUTION_OBSERVATION_ATTEMPTS; attempt += 1) {
            try {
              latencyCollection = await collectLatencyEvidence();
              observationError = null;
              executionInput = latencyCollection?.requestResult ?? null;
              executionObservation = executionInput == null ? null : buildAuthoritativePaperExecutionObservation(executionInput);
              if (executionObservation != null) break;
            } catch (error) {
              observationError = error;
              latencyCollection = null;
              executionInput = null;
              executionObservation = null;
            }
            const exhausted = attempt === NATURAL_CYCLE_EXECUTION_OBSERVATION_ATTEMPTS - 1;
            traceNatural(exhausted ? "EXECUTION_OBSERVATION_RETRY_EXHAUSTED" : "EXECUTION_OBSERVATION_RETRY", {
              iteration,
              attempt,
              probeQuantity,
              latencyStatus: latencyCollection?.latency?.status ?? null,
              message: observationError instanceof Error ? observationError.message.slice(0, 200) : observationError == null ? null : String(observationError).slice(0, 200)
            });
            if (exhausted) break;
            await new Promise((resolve) => setTimeout(resolve, NATURAL_CYCLE_EXECUTION_OBSERVATION_RETRY_DELAY_MS));
          }
          if (observationError != null) throw observationError;
          nowMs = dependencies.now();
          if (!latencyCollection || !executionInput || !executionObservation) {
            traceNatural("EXECUTION_INPUT_MISSING", {
              iteration,
              probeQuantity,
              latencyStatus: latencyCollection?.latency?.status ?? null,
              requestResultPresent: executionInput != null
            });
            return partial;
          }
          const slippagePercent = executionObservation.slippage.valuePercent;
          if (!Number.isFinite(slippagePercent) || slippagePercent < 0) {
            traceNatural("SLIPPAGE_INVALID", { iteration, slippagePercent: String(slippagePercent) });
            return partial;
          }
          const fundingBoundSupplementalCostInput = naturalFundingBoundSupplementalCostInput({
            candidate,
            riskPolicy: policySource.policyEvidence,
            publicEvidence: marketEvidence,
            sourceSupplementalCostInput,
            researchCodeSha: normalizedSha,
            entryTimestampMs: nowMs,
            positionNotional: probeQuantity * learning.entryPrice,
            nowMs: latencyCollection.evaluatedAtMs
          });
          const latencyBinding = bindAuthoritativePaperLatencyToSupplementalCostInput({
            sourceSupplementalCostInput: fundingBoundSupplementalCostInput,
            latency: latencyCollection.latency
          });
          const supplementalCostInput = latencyBinding.supplementalCostInput;
          if (!supplementalCostInput || !supplementalCostInput.funding) {
            traceNatural("SUPPLEMENTAL_COST_INPUT_MISSING", {
              iteration,
              hasInput: Boolean(supplementalCostInput),
              hasFunding: Boolean(supplementalCostInput?.funding),
              fundingStatus: fundingBoundSupplementalCostInput == null ? "FUNDING_BOUND_NULL" : "FUNDING_BOUND_PRESENT",
              sourceSupplementalCostPresent: sourceSupplementalCostInput != null,
              sourceSymbolScopes: Array.isArray(sourceSupplementalCostInput?.symbolScopes) ? (sourceSupplementalCostInput.symbolScopes ?? []).length : null
            });
            return partial;
          }
          const supplementalAudit = auditAuthoritativeSupplementalCostSources({
            publicEvidence: marketEvidence,
            executionObservation,
            supplemental: supplementalCostInput,
            nowMs: latencyCollection.evaluatedAtMs,
            maximumAgeMs: NATURAL_CYCLE_EVIDENCE_MAXIMUM_AGE_MS
          });
          const executionCostComponentNames = [
            "spread",
            "slippage",
            "latency",
            "liquidityImpact",
            "partialFillImpact"
          ];
          const executionCostPercentValues = executionCostComponentNames.map(
            (name) => supplementalAudit.components[name].value
          );
          const completeExecutionCostPercent = supplementalAudit.fullCostReady && executionCostPercentValues.every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0) ? executionCostPercentValues.reduce((sum, value) => sum + value, 0) : null;
          const sizingExecutionCostRate = completeExecutionCostPercent == null ? slippagePercent / 100 : completeExecutionCostPercent / 100;
          const fundingExecutionCostRate = supplementalCostInput.funding.valuePercent / 100;
          const bridge = await buildAuthoritativePaperRiskSizingFromGenericRiskPolicySource({
            market: "CRYPTO_FUTURES",
            symbol,
            strategyScope,
            side: direction,
            researchCodeSha: normalizedSha,
            paperStateSourceSha: snapshot.sourceSha,
            paperAccountId: snapshot.accountId,
            paperStateSnapshot: snapshot,
            contractRulesEvidence: Object.freeze({
              schemaVersion: "authoritative-paper-contract-rules-evidence-v1",
              ruleVersion: `bitget-sized-contract-tier-${String(sizedContract.selectedTier.index)}`,
              market: "CRYPTO_FUTURES",
              symbol,
              source: "AUTHORITATIVE_SIZED_BITGET_PUBLIC_CONTRACT_RULES",
              provenance: sizedContract.provenance,
              observedAtMs: marketEvidence.observedAtMs,
              maximumAgeMs: NATURAL_CYCLE_EVIDENCE_MAXIMUM_AGE_MS,
              rules: sizedContract.contractRules
            }),
            marketEvidence: Object.freeze({
              schemaVersion: "authoritative-paper-market-risk-evidence-v1",
              market: "CRYPTO_FUTURES",
              symbol,
              entryPrice: learning.entryPrice,
              stopLossPrice: learning.stopLoss,
              source: "FORWARD_OBSERVATION_IMMUTABLE_SIGNAL_SNAPSHOT",
              provenance: learning.dataProvenance,
              observedAtMs: dataObservedAtMs,
              maximumAgeMs: dataMaxAgeMs,
              status: "live"
            }),
            costEvidence: Object.freeze({
              schemaVersion: "authoritative-paper-risk-cost-evidence-v1",
              market: "CRYPTO_FUTURES",
              symbol,
              source: completeExecutionCostPercent == null ? "BITGET_PUBLIC_FEES_HORIZON_FUNDING_PLUS_PUBLIC_L2_BOOK_WALK" : "AUTHORITATIVE_FULL_EXECUTION_COST_FIXED_POINT",
              provenance: Object.freeze([
                "bitget-public-v2-contracts",
                supplementalCostInput.funding.source,
                executionObservation.providerProvenance,
                ...completeExecutionCostPercent == null ? [] : executionCostComponentNames.map(
                  (name) => supplementalAudit.components[name].source
                )
              ]),
              observedAtMs: Math.min(marketEvidence.observedAtMs, executionObservation.slippage.observedAtMs),
              maximumAgeMs: NATURAL_CYCLE_EVIDENCE_MAXIMUM_AGE_MS,
              entryFeeRate: marketEvidence.takerFeeRate,
              exitFeeRate: marketEvidence.takerFeeRate,
              slippageRate: sizingExecutionCostRate,
              estimatedFundingRate: fundingExecutionCostRate
            })
          }, stablePolicyProducer, nowMs);
          const targetQuantity = bridge.sizingEvidence.targetQuantity;
          cycleState.targetQuantity = typeof targetQuantity === "number" ? targetQuantity : null;
          traceNatural("SIZING_ITERATION", {
            bridgeStatus: bridge.sizingEvidence.status,
            bridgeTargetQuantity: typeof targetQuantity === "number" ? targetQuantity : null,
            probeToPrecision15: probeQuantity.toPrecision(15),
            targetToPrecision15: typeof targetQuantity === "number" ? targetQuantity.toPrecision(15) : null,
            quantityPrecision,
            quantityStep: marketEvidence.sizeMultiplier
          });
          if (bridge.policySource !== policySource || bridge.sizingEvidence.status !== "PRESENT" || !naturalPositive(targetQuantity)) {
            traceNatural("RISK_SIZING_BRIDGE_INVALID", {
              iteration,
              probeQuantity,
              targetQuantity: targetQuantity == null ? null : String(targetQuantity),
              policySame: bridge?.policySource === policySource,
              sizingStatus: bridge?.sizingEvidence?.status ?? null,
              sizingBlockers: Array.isArray(bridge?.sizingEvidence?.blockers) ? (bridge?.sizingEvidence).blockers : [],
              sizingEvidenceKeys: bridge?.sizingEvidence && typeof bridge.sizingEvidence === "object" ? Object.keys(bridge.sizingEvidence).slice(0, 12) : []
            });
            return partial;
          }
          const converged = Math.abs(targetQuantity - probeQuantity) <= Number.EPSILON * Math.max(1, Math.abs(targetQuantity), Math.abs(probeQuantity)) * 8;
          const quantityStepValue = naturalPositive(marketEvidence.sizeMultiplier) ? marketEvidence.sizeMultiplier : null;
          const stepConverged = !converged && quantityStepValue != null && targetQuantity > probeQuantity && targetQuantity - probeQuantity <= quantityStepValue + 1e-12;
          const settledQuantity = converged ? targetQuantity : stepConverged ? probeQuantity : null;
          if (settledQuantity == null) {
            probeQuantity = targetQuantity;
            continue;
          }
          if (stepConverged) {
            traceNatural("SIZING_STEP_CONVERGED", {
              iteration,
              probeQuantity,
              bridgeTargetQuantity: targetQuantity,
              quantityStep: quantityStepValue
            });
          }
          const finalFundingBoundSupplementalCostInput = naturalFundingBoundSupplementalCostInput({
            candidate,
            riskPolicy: policySource.policyEvidence,
            publicEvidence: marketEvidence,
            sourceSupplementalCostInput,
            researchCodeSha: normalizedSha,
            entryTimestampMs: nowMs,
            positionNotional: settledQuantity * learning.entryPrice,
            nowMs: latencyCollection.evaluatedAtMs
          });
          const finalLatencyBinding = bindAuthoritativePaperLatencyToSupplementalCostInput({
            sourceSupplementalCostInput: finalFundingBoundSupplementalCostInput,
            latency: latencyCollection.latency
          });
          const finalSupplementalCostInput = finalLatencyBinding.supplementalCostInput;
          if (!finalSupplementalCostInput) {
            traceNatural("FINAL_SUPPLEMENTAL_COST_INPUT_MISSING");
            return partial;
          }
          traceNatural("NATURAL_CYCLE_COMPLETE", { ok: true });
          return naturalEmptyResolution({
            paperStateSnapshot: snapshot,
            paperState: state,
            publicEvidence: marketEvidence,
            sizedContractInput,
            executionObservationInput: executionInput,
            executionObservation,
            supplementalCostInput: finalSupplementalCostInput
          });
        }
        traceNatural("SIZING_ITERATIONS_EXHAUSTED", { iterations: NATURAL_CYCLE_MAX_SIZING_ITERATIONS });
        return partial;
      } catch (error) {
        traceNatural("NATURAL_CYCLE_EXCEPTION", {
          name: error instanceof Error ? error.name : null,
          code: error?.code ?? null,
          message: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)
        });
        return partial;
      }
    })();
    resolutionCache.set(key, pending);
    return pending;
  }
  baseWiring = createAuthoritativePaperEvidenceSourceWiring({
    researchCodeSha: normalizedSha,
    dependencies: {
      ...dependencies,
      paperStateSnapshotForCard: paperStateSnapshot,
      sizedContractInputForCard: async (context) => (await resolveNaturalCycle(context)).sizedContractInput,
      executionObservationInputForCard: async (context) => (await resolveNaturalCycle(context)).executionObservationInput,
      executionSizingEvidenceForCard: async () => null,
      supplementalCostInputForCard: async (context) => (await resolveNaturalCycle(context)).supplementalCostInput,
      publicEvidenceForSupplementalCostForCard: async (context) => (await resolveNaturalCycle(context)).publicEvidence,
      executionObservationForSupplementalCostForCard: async (context) => (await resolveNaturalCycle(context)).executionObservation
    }
  });
  return Object.freeze({
    ...baseWiring,
    publicEvidenceForCard: publicEvidence,
    naturalCycleSourceGraph: Object.freeze({
      schemaVersion: "authoritative-paper-natural-cycle-source-graph-v1",
      sizingIterationLimit: NATURAL_CYCLE_MAX_SIZING_ITERATIONS,
      policyDefaultsAllowed: false,
      unknownCostIsZero: false,
      publicDepthIsRealFill: false,
      realFillObserved: false,
      latencyEvidenceOwner: "AUTHORITATIVE_PUBLIC_BBO_REQUEST_BRACKET",
      latencyEvidenceQuality: "ESTIMATED",
      latencyMissingIsZero: false,
      executionAuthority: "NONE"
    })
  });
}
var AUTHORITATIVE_PAPER_EVIDENCE_SOURCES_SAFETY = Object.freeze({
  schemaVersion: AUTHORITATIVE_PAPER_EVIDENCE_SOURCES_VERSION,
  ownersConnected: Object.freeze([
    "scanBatchForMarket",
    "paperCandidateForCard",
    "learningSnapshotForCard",
    "paperStateForCard",
    "contractRulesForCard",
    "publicEvidenceForCard",
    "executionObservationForCard",
    "supplementalCostEvidenceForCard"
  ]),
  callbackContractsConnected: Object.freeze([
    "scanBatchForMarket",
    "paperCandidateForCard",
    "learningSnapshotForCard",
    "paperStateForCard",
    "contractRulesForCard",
    "publicEvidenceForCard",
    "executionObservationForCard",
    "supplementalCostEvidenceForCard"
  ]),
  ownerMissingCallbacks: Object.freeze([]),
  ownerMissingCount: 0,
  ownerDataReadiness: AUTHORITATIVE_PAPER_CALLBACK_OWNERS_SAFETY.dataReadiness,
  latencyEvidenceOwnerConnected: true,
  latencyPublicRequestBracketingRequired: true,
  latencyMissingIsZero: false,
  executionAuthority: "NONE",
  privateApiAllowed: false,
  liveTrading: false,
  scheduleActivationAuthority: false,
  financialMutationAllowed: false
});

// src/services/authoritative-paper-runtime-package.entry.ts
var AUTHORITATIVE_PAPER_RUNTIME_PACKAGE_SAFETY = Object.freeze({
  schemaVersion: "authoritative-paper-runtime-package-safety-v1",
  executionAuthority: "NONE",
  privateApiAllowed: false,
  liveTrading: false,
  scheduleActivationAuthority: false,
  financialMutationAllowed: false
});
export {
  AUTHORITATIVE_PAPER_BLOCKED_DATA_SOURCE_CONTRACT_VERSION,
  AUTHORITATIVE_PAPER_CALLBACK_OWNERS_SAFETY,
  AUTHORITATIVE_PAPER_CALLBACK_OWNERS_VERSION,
  AUTHORITATIVE_PAPER_CALLBACK_OWNER_CONTRACT_VERSION,
  AUTHORITATIVE_PAPER_EVIDENCE_SOURCES_SAFETY,
  AUTHORITATIVE_PAPER_EVIDENCE_SOURCES_VERSION,
  AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_PRODUCER_SAFETY,
  AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_PRODUCER_VERSION,
  AUTHORITATIVE_PAPER_GENERIC_RISK_POLICY_RECORD_VERSION,
  AUTHORITATIVE_PAPER_GENERIC_RISK_SIZING_BRIDGE_VERSION,
  AUTHORITATIVE_PAPER_LATENCY_COST_EVIDENCE_SAFETY,
  AUTHORITATIVE_PAPER_LATENCY_COST_EVIDENCE_VERSION,
  AUTHORITATIVE_PAPER_RISK_SIZING_SOURCE_SAFETY,
  AUTHORITATIVE_PAPER_RISK_SIZING_SOURCE_VERSION,
  AUTHORITATIVE_PAPER_RUNTIME_PACKAGE_SAFETY,
  PAPER_SIMULATED_EXECUTION_EVIDENCE_SAFETY,
  PAPER_SIMULATED_EXECUTION_EVIDENCE_VERSION,
  PAPER_TRADING_STATE_SNAPSHOT_VERSION,
  SCANNER_CRYPTO_FUTURES_PAPER_ADMISSION_EVIDENCE_PRODUCER_VERSION,
  bindAuthoritativePaperLatencyToSupplementalCostInput,
  buildAuthoritativePaperExecutionObservation,
  buildAuthoritativePaperLatencyCostEvidence,
  buildAuthoritativePaperRiskSizingEvidence,
  buildAuthoritativePaperRiskSizingFromGenericRiskPolicySource,
  buildAuthoritativeSizedContractRules,
  buildAuthoritativeSupplementalCostEvidence,
  buildPaperSimulatedExecutionEvidence,
  collectAuthoritativePaperLatencyCostEvidence,
  createAuthoritativePaperEvidenceSourceWiring,
  createAuthoritativePaperGenericRiskPolicyProducer,
  createAuthoritativePaperNaturalCycleEvidenceSourceWiring,
  createImmutablePaperTradingStateSnapshot,
  createScannerCryptoFuturesPaperAdmissionEvidenceProducer,
  paperStateFromAuthoritativeSnapshot,
  readBitgetPublicLatencyMidpointQuote,
  validateImmutablePaperTradingStateSnapshot
};

/**
 * PBO(Probability of Backtest Overfitting) — CSCV(조합 대칭 교차검증).
 *
 * 왜 필요한가:
 *  - 전략 변형을 여러 개 돌려 '제일 좋은 것'을 고르면, 그 최고 성과는 대개 운이다.
 *  - PBO 는 "학습 구간에서 최고였던 변형이 평가 구간에서 중위 이하로 떨어질 확률"이다.
 *
 * 방법:
 *  - 수익 시계열을 S개 블록으로 나눈다.
 *  - C(S, S/2) 조합마다 절반을 학습(IS), 나머지 절반을 평가(OOS)로 쓴다.
 *  - IS 평균 1위 변형의 OOS 순위 백분위(ω)를 구하고, ω <= 0.5 인 비율이 PBO 다.
 *
 * 정직성: 표본이 부족하거나 변형이 2개 미만이면 판정하지 않는다(INSUFFICIENT).
 */

export interface PboStrategySeries {
  name: string;
  /** 공통 시점에 정렬된 수익률(%). */
  returns: readonly number[];
}

export interface PboResult {
  pbo: number | null;
  combinations: number;
  medianOosRank: number | null;
  blocks: number;
  strategies: number;
  samples: number;
  verdict: 'INSUFFICIENT' | 'ROBUST' | 'CAUTION' | 'OVERFIT_RISK';
  reasons: string[];
  note: string;
}

function combinations(n: number, k: number): number[][] {
  const out: number[][] = [];
  const pick = (start: number, current: number[]): void => {
    if (current.length === k) {
      out.push([...current]);
      return;
    }
    for (let index = start; index < n; index += 1) {
      current.push(index);
      pick(index + 1, current);
      current.pop();
    }
  };
  pick(0, []);
  return out;
}

const mean = (values: readonly number[]): number => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

export function computePbo(
  strategies: readonly PboStrategySeries[],
  options: { blocks?: number; maxCombinations?: number } = {},
): PboResult {
  const blocks = Math.max(2, Math.trunc(options.blocks ?? 8));
  const maxCombinations = options.maxCombinations ?? 2000;
  const samples = strategies[0]?.returns.length ?? 0;
  const usable = strategies.filter((item) => item.returns.length === samples && samples > 0);

  if (usable.length < 2 || samples < blocks * 2) {
    return {
      pbo: null, combinations: 0, medianOosRank: null,
      blocks, strategies: usable.length, samples,
      verdict: 'INSUFFICIENT',
      reasons: [`변형 ${usable.length}개 · 표본 ${samples}개 — PBO 를 계산할 수 없습니다`],
      note: '표본이 부족해 과최적화 확률을 판정하지 않습니다.',
    };
  }

  const half = Math.floor(blocks / 2);
  const blockSize = Math.floor(samples / blocks);
  if (blockSize < 2) {
    return {
      pbo: null, combinations: 0, medianOosRank: null,
      blocks, strategies: usable.length, samples,
      verdict: 'INSUFFICIENT',
      reasons: [`블록당 표본 ${blockSize}개 — 너무 작습니다`],
      note: '블록이 너무 작아 PBO 를 계산하지 않습니다.',
    };
  }

  // 블록별 전략 평균 수익
  const blockMeans: number[][] = []; // [block][strategy]
  for (let block = 0; block < blocks; block += 1) {
    const from = block * blockSize;
    const to = block === blocks - 1 ? samples : from + blockSize;
    blockMeans.push(usable.map((item) => mean(item.returns.slice(from, to))));
  }

  const allCombos = combinations(blocks, half);
  const step = Math.max(1, Math.ceil(allCombos.length / maxCombinations));
  const combos = allCombos.filter((_, index) => index % step === 0);

  const oosRanks: number[] = [];
  let overfit = 0;
  for (const isBlocks of combos) {
    const isSet = new Set(isBlocks);
    const oosBlocks = [...Array(blocks).keys()].filter((block) => !isSet.has(block));
    if (!oosBlocks.length) continue;
    const isScore = usable.map((_, strategyIndex) => mean(isBlocks.map((block) => blockMeans[block][strategyIndex])));
    let bestIndex = 0;
    for (let index = 1; index < isScore.length; index += 1) {
      if (isScore[index] > isScore[bestIndex]) bestIndex = index;
    }
    const oosScore = usable.map((_, strategyIndex) => mean(oosBlocks.map((block) => blockMeans[block][strategyIndex])));
    // OOS 순위 백분위(1 = 최고)
    const better = oosScore.filter((value) => value > oosScore[bestIndex]).length;
    const equal = oosScore.filter((value) => value === oosScore[bestIndex]).length;
    // 1 = OOS 최고, 0 = OOS 최하 (동점은 절반만 인정)
    const rank = 1 - (better + Math.max(0, equal - 1) / 2) / Math.max(1, oosScore.length - 1);
    const percentile = Math.max(0, Math.min(1, rank));
    oosRanks.push(percentile);
    if (percentile <= 0.5) overfit += 1;
  }

  const pbo = oosRanks.length ? overfit / oosRanks.length : null;
  const medianOosRank = oosRanks.length
    ? [...oosRanks].sort((a, b) => a - b)[Math.floor(oosRanks.length / 2)]
    : null;

  const reasons: string[] = [];
  let verdict: PboResult['verdict'];
  if (pbo == null) {
    verdict = 'INSUFFICIENT';
    reasons.push('조합 평가 실패');
  } else if (pbo >= 0.5) {
    verdict = 'OVERFIT_RISK';
    reasons.push(`PBO ${(pbo * 100).toFixed(0)}% — 최고 성과가 평가 구간에서 중위 이하로 떨어질 확률이 절반 이상`);
  } else if (pbo >= 0.3) {
    verdict = 'CAUTION';
    reasons.push(`PBO ${(pbo * 100).toFixed(0)}% — 과최적화 주의 구간(30~50%)`);
  } else {
    verdict = 'ROBUST';
    reasons.push(`PBO ${(pbo * 100).toFixed(0)}% — 변형 선택이 평가 구간에서도 유지될 확률이 높음`);
  }

  return {
    pbo: pbo == null ? null : Math.round(pbo * 1000) / 1000,
    combinations: oosRanks.length,
    medianOosRank: medianOosRank == null ? null : Math.round(medianOosRank * 1000) / 1000,
    blocks,
    strategies: usable.length,
    samples,
    verdict,
    reasons,
    note: 'PBO는 "최고 변형을 고르는 행위"의 위험을 재는 값입니다. 실주문 근거가 아닙니다.',
  };
}

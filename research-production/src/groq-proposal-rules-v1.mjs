// 그록(무료 AI) 지표 제안 → 우리 규칙 코드 자동 변환 v1.
// 제안 문장에서 이미 우리가 계산하는 지표(RSI·MACD·볼린저·VWAP·ADX·OBV·돈치안·거래량·EMA/SMA 등)와
// 숫자 기준을 규칙적으로 읽어 test 함수로 바꾼다. 알아볼 수 없는 조건은 지어내지 않고 사유와 함께 건너뛴다.
// 이 파일은 규칙을 '제안'할 뿐이며 평가·비용 차감·통과 판정은 지표 연구소가 한다.
import { createHash } from 'node:crypto';

export const GROQ_RULE_ORIGIN_V1 = 'GROQ_AUTO';

const SUPPORTED_EMA = new Set(['ema5', 'ema9', 'ema20', 'ema21', 'ema50']);
const SUPPORTED_SMA = new Set(['ma5', 'ma10', 'ma20', 'ma50', 'ma200']);

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[−–—]/gu, '-')
    .replace(/[％]/gu, '%')
    .replace(/[×]/gu, '*')
    .replace(/`/gu, ' ')
    .replace(/\*\*/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function stripWrapping(s) {
  let out = s.trim();
  while (out.startsWith('(') && out.endsWith(')')) {
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < out.length; i += 1) {
      if (out[i] === '(') depth += 1;
      else if (out[i] === ')') {
        depth -= 1;
        if (depth === 0 && i < out.length - 1) { wraps = false; break; }
      }
    }
    if (!wraps) break;
    out = out.slice(1, -1).trim();
  }
  return out;
}

/** 규칙 문장을 조건 조각들로 나눈다. then 이후(주문 지시문)는 버린다. */
export function splitGroqConditionsV1(entryRule) {
  let text = normalize(entryRule);
  text = text.replace(/\bthen\b[\s\S]*$/u, ' ');
  text = text.replace(/^(?:if|when|enter(?: a)? (?:long|short)? ?(?:position)? when|go long when|go short when|buy when|sell when)\b/u, ' ');
  text = stripWrapping(text);
  const parts = text
    .split(/\s*(?:&&|;|\band\b)\s*/u)
    .map((part) => stripWrapping(part.replace(/^[,\s]+|[,\s]+$/gu, '')))
    .filter((part) => part.length > 0);
  // 'place a long order', 'buy', 'sell' 같은 실행 지시 조각은 조건이 아니므로 버린다.
  return parts.filter((part) => !/^(?:place|enter|open|buy|sell|go)\b/u.test(part) && !/^(?:long|short|buy|sell)$/u.test(part));
}

function seriesValue(series, f, i, prev = 0) {
  const arr = f[series];
  if (!arr) return NaN;
  return arr[i - prev];
}

/** 가격·이동평균·밴드 이름을 실제 특징 배열 이름으로 바꾼다. 모르는 이름이면 null. */
export function resolveIndicatorTokenV1(raw) {
  const token = normalize(raw).replace(/\s+/gu, '');
  if (/^(?:close|price|candleclose|close\[0\])?$/u.test(token) || token === 'close' || token === 'price') return 'close';
  if (token === 'open') return 'open';
  if (token === 'high') return 'high';
  if (token === 'low') return 'low';
  if (token === 'vwap' || token === 'vwap20' || token === 'vwap(20)') return 'vwap20';
  const mm = token.match(/^(ema|sma|ma)(\d+)$/u);
  if (mm) {
    const kind = mm[1];
    const n = mm[2];
    if (kind === 'ema') return SUPPORTED_EMA.has(`ema${n}`) ? `ema${n}` : null;
    const key = `ma${n}`;
    return SUPPORTED_SMA.has(key) ? key : null;
  }
  if (/^(?:upperband|upperband\(20,2\)|bbupper|bollingerupper)$/u.test(token)) return 'bbUpper';
  if (/^(?:lowerband|lowerband\(20,2\)|bblower|bollingerlower)$/u.test(token)) return 'bbLower';
  if (/^(?:keltnerupper|kcupper|upperkeltner)$/u.test(token)) return 'kcUpper';
  if (/^(?:keltnerlower|kclower|lowerkeltner)$/u.test(token)) return 'kcLower';
  if (/^(?:donchianhigh|donchianupper|donchianupper\(20\)|upperdonchian|20dayhigh)$/u.test(token)) return 'donchianHigh';
  if (/^(?:donchianlow|donchianlower|donchianlower\(20\)|lowerdonchian|20daylow)$/u.test(token)) return 'donchianLow';
  return null;
}

function compareOp(op, a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  switch (op) {
    case '>': return a > b;
    case '>=': return a >= b;
    case '<': return a < b;
    case '<=': return a <= b;
    default: return false;
  }
}

function pickPrev(condition, side) {
  // 예: close[1] / close[1일전] 같은 표현에서 1봉 전을 고른다.
  const m = condition.match(new RegExp(`(?:${side}|close)\\s*\\[\\s*(\\d+)\\s*\\]`, 'u'));
  if (m) return Number(m[1]);
  const k = condition.match(/(?:previous|prior|prev|전)\s*(?:candle|bar|봉)?/u);
  if (k) return 1;
  return 0;
}

function parseConsecutive(condition) {
  let count = 1;
  let rest = condition;
  const patterns = [
    /\s+(?:for|over|on|during)\s+(\d+)\s*\+?\s*(?:consecutive\s+|straight\s+)?(?:candles?|bars?|periods?|days?)\b\.?/u,
    /\s+(?:at\s+least\s+|최소\s*)?(\d+)\s*\+?\s*(?:consecutive\s+|straight\s+)?(?:candles?|bars?|periods?|days?)\s+(?:in\s+a\s+row|straight|consecutive|연속)\b\.?/u,
    /\s+(\d+)\+?\s*(?:consecutive|연속)\s*(?:candles?|bars?|periods?|days?)\b\.?/u,
  ];
  for (const re of patterns) {
    const m = rest.match(re);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 1 && n <= 10) count = n;
      rest = rest.replace(m[0], ' ').replace(/\s+/gu, ' ').trim();
      break;
    }
  }
  return { count, rest };
}

/** 조건 조각 하나를 (f, i) => boolean 함수로 바꾼다. 실패하면 null. */
export function compileGroqConditionV1(rawCondition) {
  let s = stripWrapping(normalize(rawCondition));
  if (!s) return null;
  const { count, rest } = parseConsecutive(s);
  s = rest;
  // 남은 꼬리 지시문 제거
  s = s.replace(/\b(?:place|enter|open)\s+(?:a\s+)?(?:long|short|buy|sell)?\s*(?:order|position|trade)?\b\.?$/u, '').trim();
  s = s.replace(/\s*(?:=>|→)\s*(?:buy|sell|long|short).*$/u, '').trim();
  s = s.replace(/\s+(?:buy|sell)$/u, '').trim();
  if (!s) return null;

  let base = null;

  // 1) Bollinger bandwidth 수축/확장 (숫자 기준만 인정: % 또는 SMA20 대비 배수)
  let m = s.match(/^(?:bb\s*width|band\s*width|bollinger\s*(?:band\s*)?width)\s*(<=|>=|<|>)\s*([\d.]+)\s*(%?)(?:\s*(?:\*|x)\s*(?:sma|ma)\s*20)?$/u);
  if (m) {
    const threshold = num(m[2]);
    const op = m[1];
    if (threshold !== null) {
      const isPercent = m[3] === '%';
      const isRelative = /\*|x/u.test(s);
      const value = isPercent || isRelative ? (isPercent ? threshold / 100 : threshold) : (threshold > 1 ? threshold / 100 : threshold);
      base = (f, i) => compareOp(op, f.bbWidthPct[i], value);
    }
  }

  // 2) MACD
  if (!base) {
    const macdNum = s.match(/macd\s*(?:histogram|hist)\s*(?:is\s*)?(<=|>=|<|>)\s*(-?[\d.]+)\b/u);
    if (macdNum) {
      const level = num(macdNum[2]);
      if (level !== null) base = (f, i) => compareOp(macdNum[1], f.macdHist[i], level);
    }
  }
  if (!base) {
    if (/macd\s*(?:histogram|hist)\s*(?:is\s*)?(?:>|above)\s*0\b/u.test(s) || /macd\s*(?:line\s*)?(?:>|above)\s*(?:its\s+|the\s+)?signal/u.test(s)) {
      base = (f, i) => compareOp('>', f.macdHist[i], 0);
    } else if (/macd\s*(?:histogram|hist)\s*(?:is\s*)?(?:<|below)\s*0\b/u.test(s) || /macd\s*(?:line\s*)?(?:<|below)\s*(?:its\s+|the\s+)?signal/u.test(s)) {
      base = (f, i) => compareOp('<', f.macdHist[i], 0);
    } else if (/macd\s*(?:bullish|cross(?:es)?\s*above|상향)/u.test(s)) {
      base = (f, i) => f.macdHist[i - 1] <= 0 && f.macdHist[i] > 0;
    } else if (/macd\s*(?:bearish|cross(?:es)?\s*below|하향)/u.test(s)) {
      base = (f, i) => f.macdHist[i - 1] >= 0 && f.macdHist[i] < 0;
    }
  }

  // 3) RSI (숫자·크로스·과매수/과매도)
  if (!base) {
    const cross = s.match(/rsi\s*\(?\s*(\d+)?\s*\)?\s*cross(?:es|ed)?\s*(above|over|up|below|under|down)\s*(\d+(?:\.\d+)?)/u);
    const cmp = s.match(/rsi\s*\(?\s*(\d+)?\s*\)?\s*(<=|>=|<|>)\s*(\d+(?:\.\d+)?)/u);
    if (cross) {
      const series = cross[1] === '2' ? 'rsi2' : 'rsi14';
      const level = num(cross[3]);
      const up = /above|over|up/u.test(cross[2]);
      if (level !== null) {
        base = up
          ? (f, i) => f[series][i - 1] <= level && f[series][i] > level
          : (f, i) => f[series][i - 1] >= level && f[series][i] < level;
      }
    } else if (cmp) {
      const series = cmp[1] === '2' ? 'rsi2' : 'rsi14';
      const level = num(cmp[3]);
      if (level !== null && (cmp[1] === undefined || cmp[1] === '2' || cmp[1] === '14')) {
        base = (f, i) => compareOp(cmp[2], f[series][i], level);
      }
    } else if (/rsi/u.test(s) && /(overbought|과매수)/u.test(s)) {
      base = (f, i) => compareOp('>', f.rsi14[i], 70);
    } else if (/rsi/u.test(s) && /(oversold|과매도)/u.test(s)) {
      base = (f, i) => compareOp('<', f.rsi14[i], 30);
    }
  }

  // 4) ADX / 방향지수
  if (!base) {
    const adx = s.match(/adx\s*\(?\s*\d*\s*\)?\s*(<=|>=|<|>)\s*(\d+(?:\.\d+)?)/u);
    if (adx) {
      const level = num(adx[2]);
      if (level !== null) base = (f, i) => compareOp(adx[1], f.adx[i], level);
    } else if (/\+?\s*di\s*>\s*(?:-|minus)\s*di|plus\s*di\s*>\s*minus\s*di|\+di\s*>\s*-di/u.test(s)) {
      base = (f, i) => f.plusDi[i] > f.minusDi[i];
    } else if (/(?:-|minus)\s*di\s*>\s*\+?\s*di|minus\s*di\s*>\s*plus\s*di|-di\s*>\s*\+di/u.test(s)) {
      base = (f, i) => f.minusDi[i] > f.plusDi[i];
    }
  }

  // 5) 볼린저 밴드 돌파/이탈/크로스
  if (!base) {
    const band = s.match(/(?:close|price)\s*(?:\[\s*1\s*\])?\s*(cross(?:es)?\s*(?:above|over|below|under)|<=|>=|<|>)\s*(upper\s*band|lower\s*band|upperband|lowerband|bb\s*upper|bb\s*lower)/u);
    if (band) {
      const target = /upper/u.test(band[2]) ? 'bbUpper' : 'bbLower';
      const prev = /\[\s*1\s*\]/u.test(band[0]) ? 1 : 0;
      const opText = band[1];
      if (opText.startsWith('cross')) {
        const up = /above|over/u.test(opText);
        base = up
          ? (f, i) => f.close[i - prev - 1] <= f[target][i - prev - 1] && f.close[i - prev] > f[target][i - prev]
          : (f, i) => f.close[i - prev - 1] >= f[target][i - prev - 1] && f.close[i - prev] < f[target][i - prev];
      } else {
        base = (f, i) => compareOp(opText, f.close[i - prev], f[target][i - prev]);
      }
    }
  }

  // 6) 켈트너 채널
  if (!base) {
    const kc = s.match(/(?:close|price)\s*(?:\[\s*1\s*\])?\s*(cross(?:es)?\s*(?:above|over|below|under)|<=|>=|<|>)\s*(?:keltner\s*(?:band|channel)?\s*(upper|lower)|(?:kc|keltner)\s*(upper|lower))/u);
    if (kc) {
      const target = (kc[2] ?? kc[3]) === 'upper' ? 'kcUpper' : 'kcLower';
      const prev = /\[\s*1\s*\]/u.test(kc[0]) ? 1 : 0;
      const opText = kc[1];
      if (opText.startsWith('cross')) {
        const up = /above|over/u.test(opText);
        base = up
          ? (f, i) => f.close[i - prev - 1] <= f[target][i - prev - 1] && f.close[i - prev] > f[target][i - prev]
          : (f, i) => f.close[i - prev - 1] >= f[target][i - prev - 1] && f.close[i - prev] < f[target][i - prev];
      } else {
        base = (f, i) => compareOp(opText, f.close[i - prev], f[target][i - prev]);
      }
    }
  }

  // 7) 돈치안 채널 (20봉 기본)
  if (!base) {
    const don = s.match(/(?:close|price)\s*(?:\[\s*1\s*\])?\s*(cross(?:es)?\s*(?:above|over|below|under)|<=|>=|<|>)\s*(?:donchian\s*)?(upper|high|lower|low)(?:\s*\(?\s*(?:20|20\s*day|20day)\s*\)?|20)?/u);
    if (don) {
      const target = /upper|high/u.test(don[2]) ? 'donchianHigh' : 'donchianLow';
      const prev = /\[\s*1\s*\]/u.test(don[0]) ? 1 : 0;
      const opText = don[1];
      if (opText.startsWith('cross')) {
        const up = /above|over/u.test(opText);
        base = up
          ? (f, i) => f.close[i - prev - 1] <= f[target][i - prev - 1] && f.close[i - prev] > f[target][i - prev]
          : (f, i) => f.close[i - prev - 1] >= f[target][i - prev - 1] && f.close[i - prev] < f[target][i - prev];
      } else {
        base = (f, i) => compareOp(opText, f.close[i - prev], f[target][i - prev]);
      }
    } else if (/(?:20[- ]?day|20봉)\s*(?:high|최고가)\s*(?:break|돌파)/u.test(s) || /break(?:out)?\s+above\s+(?:the\s+)?(?:previous\s+)?20[- ]?(?:day|bar)\s+high/u.test(s)) {
      base = (f, i) => compareOp('>', f.close[i], f.donchianHigh[i]);
    }
  }

  // 8) 거래량 급증 (평균 대비 배수)
  if (!base) {
    const vol = s.match(/volume\s*(?:is\s*)?(<=|>=|<|>)\s*([\d.]+)\s*(?:\*|x|times)?\s*(?:avg|average|sma|ma)?\s*(?:volume|vol)?\s*\(?\s*\d*\s*\)?/u);
    if (vol) {
      const mult = num(vol[2]);
      if (mult !== null && mult > 0) base = (f, i) => compareOp(vol[1], f.volumeRatio[i], mult);
    }
  }

  // 9) OBV
  if (!base) {
    const obv = s.match(/obv\s*(>|<)\s*obv\s*\[\s*(\d+)\s*\]/u);
    if (obv) {
      const prev = Number(obv[2]);
      if (prev >= 1 && prev <= 10) base = (f, i) => compareOp(obv[1], f.obv[i], f.obv[i - prev]);
    } else if (/obv\s*(?:\(\s*5\s*\))?\s*slope\s*(>|<)\s*0\b/u.test(s)) {
      const op = s.match(/obv\s*(?:\(\s*5\s*\))?\s*slope\s*(>|<)\s*0\b/u)[1];
      base = (f, i) => compareOp(op, f.obvSlope5[i], 0);
    } else if (/obv\s*(?:is\s*)?(?:rising|increasing|upward|higher|상승)/u.test(s)) {
      base = (f, i) => f.obvSlope10[i] > 0;
    } else if (/obv\s*(?:is\s*)?(?:falling|decreasing|downward|lower|하락)/u.test(s)) {
      base = (f, i) => f.obvSlope10[i] < 0;
    }
  }

  // 10) CMF / MFI / 스토캐스틱 / 아룬
  if (!base) {
    const cmf = s.match(/(?:cmf|chaikin\s*money\s*flow)\s*(?:\(?\s*20\s*\)?|20)?\s*(<=|>=|<|>)\s*(-?[\d.]+)/u);
    if (cmf) {
      const level = num(cmf[2]);
      if (level !== null) base = (f, i) => compareOp(cmf[1], f.cmf[i], level);
    }
  }
  if (!base) {
    const mfi = s.match(/mfi\s*(?:\(?\s*14\s*\)?|14)?\s*(<=|>=|<|>)\s*(\d+(?:\.\d+)?)/u);
    if (mfi) {
      const level = num(mfi[2]);
      if (level !== null) base = (f, i) => compareOp(mfi[1], f.mfi[i], level);
    }
  }
  if (!base) {
    const stochCross = s.match(/(?:stoch(?:astic)?\s*)?(?:%?k)\s*cross(?:es|ed)?\s*(above|over|below|under)\s*(?:%?d|stoch\s*d|signal|d)\b/u);
    const stoch = s.match(/(?:stoch(?:astic)?\s*%?k|%k)\s*(<=|>=|<|>)\s*(\d+(?:\.\d+)?)/u);
    if (stochCross) {
      const up = /above|over/u.test(stochCross[1]);
      base = up
        ? (f, i) => f.stochK[i - 1] <= f.stochD[i - 1] && f.stochK[i] > f.stochD[i]
        : (f, i) => f.stochK[i - 1] >= f.stochD[i - 1] && f.stochK[i] < f.stochD[i];
    } else if (stoch) {
      const level = num(stoch[2]);
      if (level !== null) base = (f, i) => compareOp(stoch[1], f.stochK[i], level);
    } else if (/stoch/u.test(s) && /(oversold|과매도)/u.test(s)) {
      base = (f, i) => f.stochK[i] < 20;
    } else if (/stoch/u.test(s) && /(overbought|과매수)/u.test(s)) {
      base = (f, i) => f.stochK[i] > 80;
    }
  }
  if (!base) {
    const aroonUp = s.match(/aroon\s*up\s*(<=|>=|<|>)\s*(\d+(?:\.\d+)?)/u);
    const aroonDown = s.match(/aroon\s*down\s*(<=|>=|<|>)\s*(\d+(?:\.\d+)?)/u);
    if (aroonUp) {
      const level = num(aroonUp[2]);
      if (level !== null) base = (f, i) => compareOp(aroonUp[1], f.aroonUp[i], level);
    } else if (aroonDown) {
      const level = num(aroonDown[2]);
      if (level !== null) base = (f, i) => compareOp(aroonDown[1], f.aroonDown[i], level);
    }
  }

  // 11) 슈퍼트렌드
  if (!base) {
    if (/supertrend\s*(?:is\s*)?(?:bullish|green|up|long|buy|상승)/u.test(s)) base = (f, i) => f.superTrendDir[i] === 1;
    else if (/supertrend\s*(?:is\s*)?(?:bearish|red|down|short|sell|하락)/u.test(s)) base = (f, i) => f.superTrendDir[i] === -1;
    else if (/supertrend\s*(?:flip|turn(?:s)?)\s*(?:up|bullish)/u.test(s)) base = (f, i) => f.superTrendDir[i] === 1 && f.superTrendDir[i - 1] === -1;
    else if (/supertrend\s*(?:flip|turn(?:s)?)\s*(?:down|bearish)/u.test(s)) base = (f, i) => f.superTrendDir[i] === -1 && f.superTrendDir[i - 1] === 1;
    else if (/(?:close|price)\s*(?:>|above)\s*supertrend/u.test(s)) base = (f, i) => f.superTrendDir[i] === 1;
    else if (/(?:close|price)\s*(?:<|below)\s*supertrend/u.test(s)) base = (f, i) => f.superTrendDir[i] === -1;
  }

  // 12) 양봉/음봉, 전봉 고저 돌파, 전봉 대비 상승/하락
  if (!base) {
    const candle = s.match(/(?:close|price)\s*(>|<|>=|<=)\s*open\b/u);
    if (candle) base = (f, i) => compareOp(candle[1], f.close[i], f.open[i]);
  }
  if (!base) {
    const prevHL = s.match(/(?:close|price)\s*(>|<|>=|<=)\s*(?:(?:previous|prior|prev)\s*(?:candle|bar)?\s*(high|low)|(high|low)\s*\[\s*1\s*\])/u);
    if (prevHL) {
      const target = (prevHL[2] ?? prevHL[3]) === 'high' ? 'high' : 'low';
      base = (f, i) => compareOp(prevHL[1], f.close[i], f[target][i - 1]);
    }
  }
  if (!base) {
    const atrBreak = s.match(/(?:close|price)\s*(<=|>=|<|>)\s*(?:prevclose|previousclose|previous\s+close|close\s*\[\s*1\s*\])\s*\+\s*([\d.]+)\s*\*?\s*atr\b/u);
    if (atrBreak) {
      const mult = num(atrBreak[2]);
      if (mult !== null) base = (f, i) => compareOp(atrBreak[1], f.close[i], f.close[i - 1] + mult * f.atr[i]);
    }
  }
  if (!base) {
    const rising = s.match(/(?:close|price)\s*(>|<|>=|<=)\s*(?:close|price|prevclose|previousclose)\s*(?:\[\s*1\s*\])?/u);
    if (rising) base = (f, i) => compareOp(rising[1], f.close[i], f.close[i - 1]);
  }

  // 13) 이동평균 크로스 (ema9 > ema21, ema9 crosses above ema21)
  if (!base) {
    const maCross = s.match(/(ema|sma|ma)\s*(\d+)\s*cross(?:es|ed)?\s*(above|over|below|under)\s*(ema|sma|ma)\s*(\d+)/u);
    const maCmp = s.match(/(ema|sma|ma)\s*(\d+)\s*(<=|>=|<|>)\s*(ema|sma|ma)\s*(\d+)/u);
    if (maCross) {
      const left = resolveIndicatorTokenV1(`${maCross[1]}${maCross[2]}`);
      const right = resolveIndicatorTokenV1(`${maCross[4]}${maCross[5]}`);
      if (left && right) {
        const up = /above|over/u.test(maCross[3]);
        base = up
          ? (f, i) => seriesValue(left, f, i - 1) <= seriesValue(right, f, i - 1) && seriesValue(left, f, i) > seriesValue(right, f, i)
          : (f, i) => seriesValue(left, f, i - 1) >= seriesValue(right, f, i - 1) && seriesValue(left, f, i) < seriesValue(right, f, i);
      }
    } else if (maCmp) {
      const left = resolveIndicatorTokenV1(`${maCmp[1]}${maCmp[2]}`);
      const right = resolveIndicatorTokenV1(`${maCmp[4]}${maCmp[5]}`);
      if (left && right) base = (f, i) => compareOp(maCmp[3], seriesValue(left, f, i), seriesValue(right, f, i));
    }
  }

  // 14) 가격 vs 이동평균/VWAP/밴드 (크로스 포함, [1] 인덱스 지원)
  if (!base) {
    const cross = s.match(/(?:close|price)\s*(?:\[\s*1\s*\])?\s*cross(?:es|ed)?\s*(above|over|up|below|under|down)\s*(.+)$/u);
    if (cross) {
      const prev = /\[\s*1\s*\]/u.test(cross[0].split('cross')[0]) ? 1 : 0;
      const target = resolveIndicatorTokenV1(String(cross[2]).replace(/[).,;]+$/gu, '').trim());
      if (target) {
        const up = /above|over|up/u.test(cross[1]);
        base = up
          ? (f, i) => compareOp('<=', f.close[i - prev - 1], seriesValue(target, f, i - prev - 1)) && compareOp('>', f.close[i - prev], seriesValue(target, f, i - prev))
          : (f, i) => compareOp('>=', f.close[i - prev - 1], seriesValue(target, f, i - prev - 1)) && compareOp('<', f.close[i - prev], seriesValue(target, f, i - prev));
      }
    }
  }
  if (!base) {
    const cmp = s.match(/^(?:close|price)\s*(\[\s*1\s*\])?\s*(<=|>=|<|>)\s*([a-z]+\s*\d*|vwap)\s*(\[\s*1\s*\])?$/u);
    if (cmp) {
      const target = resolveIndicatorTokenV1(cmp[3]);
      if (target) {
        const prevLeft = cmp[1] ? 1 : 0;
        const prevRight = cmp[4] ? 1 : 0;
        base = (f, i) => compareOp(cmp[2], f.close[i - prevLeft], seriesValue(target, f, i - prevRight));
      }
    }
  }
  if (!base) {
    const reverse = s.match(/^(ema|sma|ma|vwap)\s*\(?\s*(\d+)?\s*\)?\s*(<=|>=|<|>)\s*(?:close|price)$/u);
    if (reverse) {
      const target = resolveIndicatorTokenV1(reverse[1] === 'vwap' ? 'vwap' : `${reverse[1]}${reverse[2] ?? ''}`);
      if (target) base = (f, i) => compareOp(reverse[3], seriesValue(target, f, i), f.close[i]);
    }
  }

  if (!base) return null;

  let fn = base;
  if (count > 1) {
    fn = (f, i) => {
      for (let k = 0; k < count; k += 1) {
        if (!base(f, i - k)) return false;
      }
      return true;
    };
  }
  return { fn, consecutive: count, text: s };
}

function slug(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 36) || 'rule';
}

function shortHash(value) {
  return createHash('sha1').update(String(value)).digest('hex').slice(0, 6);
}

/** 그록 제안 하나를 지표 연구소 규칙으로 바꾼다. 못 알아보면 지어내지 않고 사유를 남긴다. */
export function compileGroqProposalV1(proposal) {
  const name = String(proposal?.name ?? '').trim();
  const entryRule = String(proposal?.entryRule ?? '').trim();
  if (!name && !entryRule) return { ok: false, reason: 'EMPTY_PROPOSAL', name, entryRule };
  const parts = splitGroqConditionsV1(entryRule);
  if (parts.length === 0) return { ok: false, reason: 'NO_CONDITIONS', name, entryRule };
  const atoms = [];
  for (const part of parts) {
    const compiled = compileGroqConditionV1(part);
    if (!compiled) return { ok: false, reason: `UNRECOGNIZED_CONDITION:${part.slice(0, 70)}`, name, entryRule };
    atoms.push(compiled);
  }
  const side = String(proposal?.side ?? '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
  const id = `groq_${slug(name)}_${shortHash(`${name}|${entryRule}|${side}`)}`;
  const label = `그록: ${name.slice(0, 56)}`;
  const test = (f, i) => {
    for (const atom of atoms) {
      if (!atom.fn(f, i)) return false;
    }
    return true;
  };
  return {
    ok: true,
    rule: {
      id, label, origin: GROQ_RULE_ORIGIN_V1, side, test,
      source: { name, entryRule, side, validated: false },
      conditions: atoms.map((atom) => ({ text: atom.text, consecutive: atom.consecutive })),
    },
  };
}

/** 제안 목록 전체를 컴파일한다. 같은 (이름+규칙+방향)은 한 번만. */
export function compileGroqProposalsV1(proposals) {
  const rules = [];
  const skipped = [];
  const seen = new Set();
  const stats = { proposals: 0, compiled: 0, skipped: 0 };
  for (const proposal of Array.isArray(proposals) ? proposals : []) {
    const name = String(proposal?.name ?? '').trim();
    const entryRule = String(proposal?.entryRule ?? '').trim();
    const side = String(proposal?.side ?? '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
    const key = `${name.toLowerCase()}|${entryRule.toLowerCase()}|${side}`;
    if (seen.has(key)) continue;
    seen.add(key);
    stats.proposals += 1;
    const result = compileGroqProposalV1(proposal);
    if (result.ok) {
      rules.push(result.rule);
      stats.compiled += 1;
    } else {
      skipped.push({ name, reason: result.reason });
      stats.skipped += 1;
    }
  }
  return { rules, skipped, stats };
}

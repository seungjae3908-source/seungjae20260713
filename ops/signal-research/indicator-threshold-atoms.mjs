// 시장별 임계값(문턱값) 스윕용 원자 카탈로그.
// 기간·설정은 고정하고, 과매도/과매수·변동성·거래량·추세 필터의 문턱값을 여러 값으로 바꾼다.
// LONG = 약세(눌림) 매수, SHORT = 강세(과열) 매도 방향으로 문턱값을 각각 스윕한다.
// 레인·방향별로 각자 train에서 선택하고 시도 수·Bonferroni를 따로 계산한다(레인 분리는 study 파이프라인 담당).
const finite = Number.isFinite;
const g = (v, t) => finite(v) && v > t;
const l = (v, t) => finite(v) && v < t;
const tok = (v) => String(v).replace('.', 'p').replace('-', 'm');

export function buildThresholdAtoms() {
  const atoms = [];
  const A = (id, family, side, setting, desc, test) => atoms.push({ id, family, side, setting, desc, test });

  for (const side of ['LONG', 'SHORT']) {
    const L = side === 'LONG';

    // 볼린저 %B (기간 고정 20·30)
    for (const p of [20, 30]) {
      const thr = L ? [0.02, 0.05, 0.1, 0.15, 0.25] : [0.9, 0.95, 1.0, 1.05];
      for (const t of thr) {
        A(`bbL_${p}_${L ? 'lt' : 'gt'}${tok(t)}`, 'bbLevel', side, `p=${p}·thr=${t}`, `볼린저(${p}) %B ${L ? '<' : '>'} ${t}`, (f, i) => (L ? l(f.bbCfg[p].pctB[i], t) : g(f.bbCfg[p].pctB[i], t)));
      }
    }
    // 켈트너 위치
    for (const cfg of ['20_2', '10_1_5']) {
      const thr = L ? [-1.5, -1.25, -1, -0.75] : [1, 1.25, 1.5];
      for (const t of thr) {
        A(`kcL_${cfg}_${L ? 'lt' : 'gt'}${tok(t)}`, 'keltnerLevel', side, `kc=${cfg}·thr=${t}`, `켈트너(${cfg.replace(/_/g, '/')}) 위치 ${L ? '<' : '>'} ${t}`, (f, i) => (L ? l(f.kcCfg[cfg].pos[i], t) : g(f.kcCfg[cfg].pos[i], t)));
      }
    }
    // RSI
    for (const p of [14, 21]) {
      const thr = L ? [25, 30, 35, 40] : [65, 70, 75, 80];
      for (const t of thr) {
        A(`rsiL_${p}_${L ? 'lt' : 'gt'}${t}`, 'rsiLevel', side, `p=${p}·thr=${t}`, `RSI(${p}) ${L ? '<' : '>'} ${t}`, (f, i) => (L ? l(f[`rsi${p}`][i], t) : g(f[`rsi${p}`][i], t)));
      }
    }
    // MFI
    for (const p of [14, 30]) {
      const thr = L ? [15, 20, 25, 30, 35, 40] : [60, 65, 70, 80];
      for (const t of thr) {
        A(`mfiL_${p}_${L ? 'lt' : 'gt'}${t}`, 'mfiLevel', side, `p=${p}·thr=${t}`, `MFI(${p}) ${L ? '<' : '>'} ${t}`, (f, i) => (L ? l(f[`mfi${p}`][i], t) : g(f[`mfi${p}`][i], t)));
      }
    }
    // CCI
    for (const p of [20, 40]) {
      const thr = L ? [-200, -150, -100, -75, -50] : [75, 100, 150, 200];
      for (const t of thr) {
        A(`cciL_${p}_${L ? 'lt' : 'gt'}${tok(t)}`, 'cciLevel', side, `p=${p}·thr=${t}`, `CCI(${p}) ${L ? '<' : '>'} ${t}`, (f, i) => (L ? l(f[`cci${p}`][i], t) : g(f[`cci${p}`][i], t)));
      }
    }
    // Williams %R
    for (const p of [14, 21]) {
      const thr = L ? [-50, -60, -70, -80] : [-40, -30, -20, -10];
      for (const t of thr) {
        A(`willrL_${p}_${L ? 'lt' : 'gt'}${tok(t)}`, 'willrLevel', side, `p=${p}·thr=${t}`, `%R(${p}) ${L ? '<' : '>'} ${t}`, (f, i) => (L ? l(f[`willr${p}`][i], t) : g(f[`willr${p}`][i], t)));
      }
    }
    // ATR 상대
    for (const p of [14, 21]) {
      for (const t of [1.0, 1.2, 1.5, 2.0]) {
        A(`atrL_${p}_gt${tok(t)}`, 'atrLevel', side, `p=${p}·thr=${t}`, `ATR(${p}) 50봉평균 대비 ${t}배+`, (f, i) => g(f[`atrRel${p}`][i], t));
      }
    }
    // 거래량 배수
    for (const p of [20, 50]) {
      for (const t of [1.2, 1.5, 2, 2.5, 3]) {
        A(`volRatioL_${p}_gt${tok(t)}`, 'volRatioLevel', side, `p=${p}·thr=${t}`, `거래량/${p}봉평균 ${t}배+`, (f, i) => g(f[`volRatio${p}`][i], t));
      }
    }
    // 거래량 RSI
    for (const p of [14, 21]) {
      const thr = L ? [20, 30, 40] : [60, 70, 80, 90];
      for (const t of thr) {
        A(`volRsiL_${p}_${L ? 'lt' : 'gt'}${t}`, 'volRsiLevel', side, `p=${p}·thr=${t}`, `거래량 RSI(${p}) ${L ? '<' : '>'} ${t}`, (f, i) => (L ? l(f[`volRsi${p}`][i], t) : g(f[`volRsi${p}`][i], t)));
      }
      if (L) for (const t of [70, 80]) A(`volRsiL_${p}_gt${t}`, 'volRsiLevel', side, `p=${p}·thr=${t}`, `거래량 RSI(${p}) > ${t}`, (f, i) => g(f[`volRsi${p}`][i], t));
    }
    // VWAP 이격
    for (const p of [20, 50]) {
      const thr = L ? [-1, -2, -3] : [1, 2, 3];
      for (const t of thr) {
        A(`vwapL_${p}_${L ? 'lt' : 'gt'}${tok(t)}`, 'vwapLevel', side, `p=${p}·thr=${t}`, `VWAP(${p}) 대비 ${t}% ${L ? '아래' : '위'}`, (f, i) => (L ? l(f[`vwap${p}Dev`][i], t) : g(f[`vwap${p}Dev`][i], t)));
      }
    }
    // EMA20 이격(ATR 배수)
    {
      const thr = L ? [-0.5, -1, -1.5, -2, -3] : [0.5, 1, 1.5, 2, 3];
      for (const t of thr) {
        A(`stretchL_${L ? 'lt' : 'gt'}${tok(t)}`, 'emaStretchLevel', side, `thr=${t}`, `EMA20 대비 ${t}ATR ${L ? '아래' : '위'}`, (f, i) => (L ? l(f.distEma20Atr[i], t) : g(f.distEma20Atr[i], t)));
      }
    }
    // 효율지수(추세 필터)
    for (const t of [0.2, 0.3, 0.4, 0.5]) A(`effL_gt${tok(t)}`, 'effLevel', side, `thr=${t}`, `효율지수 > ${t}`, (f, i) => g(f.effRatio20[i], t));
    // 봉 내 종가 위치
    {
      const thr = L ? [0.1, 0.2, 0.3] : [0.7, 0.8, 0.9];
      for (const t of thr) A(`closePosL_${L ? 'lt' : 'gt'}${tok(t)}`, 'closePosLevel', side, `thr=${t}`, `봉 내 종가 위치 ${L ? '<' : '>'} ${t}`, (f, i) => (L ? l(f.closePos[i], t) : g(f.closePos[i], t)));
    }
    // 회귀 R²
    for (const t of [0.3, 0.5, 0.7]) A(`regL_gt${tok(t)}`, 'regLevel', side, `thr=${t}`, `회귀 R² > ${t}`, (f, i) => g(f.regR2[i], t));
    // ROC20
    {
      const thr = L ? [-3, -5, -8, -12] : [3, 5, 8, 12];
      for (const t of thr) A(`rocL_${L ? 'lt' : 'gt'}${tok(t)}`, 'rocLevel', side, `thr=${t}`, `ROC(20) ${L ? '<' : '>'} ${t}%`, (f, i) => (L ? l(f.roc20[i], t) : g(f.roc20[i], t)));
    }
    // CMF20
    {
      const thr = L ? [-0.05, -0.1, -0.2] : [0.05, 0.1, 0.2];
      for (const t of thr) A(`cmfL_${L ? 'lt' : 'gt'}${tok(t)}`, 'cmfLevel', side, `thr=${t}`, `CMF(20) ${L ? '<' : '>'} ${t}`, (f, i) => (L ? l(f.cmf20[i], t) : g(f.cmf20[i], t)));
    }
    // 상승/하락 거래량비
    for (const p of [10, 20]) {
      const thr = L ? [1.2, 1.5, 2] : [0.8, 0.67, 0.5];
      for (const t of thr) {
        A(`updownL_${p}_${L ? 'gt' : 'lt'}${tok(t)}`, 'updownLevel', side, `p=${p}·thr=${t}`, `상승/하락 거래량비(${p}) ${L ? '>' : '<'} ${t}`, (f, i) => (L ? g(f[`updownVol${p}`][i], t) : l(f[`updownVol${p}`][i], t)));
      }
    }
    // 갭
    {
      const thr = L ? [-1, -2, -3] : [1, 2, 3];
      for (const t of thr) A(`gapL_${L ? 'lt' : 'gt'}${tok(t)}`, 'gapLevel', side, `thr=${t}`, `갭 ${t}% ${L ? '하락' : '상승'}`, (f, i) => (L ? l(f.gapPct[i], t) : g(f.gapPct[i], t)));
    }
    // 연속 상승/하락
    for (const n of [2, 3, 4]) A(`streakL_${L ? 'dn' : 'up'}${n}`, 'streakLevel', side, `${n}봉`, `${n}봉 연속 ${L ? '하락' : '상승'}`, (f, i) => (L ? f.streak[i] <= -n : f.streak[i] >= n));
    // ADX 추세 필터
    for (const p of [14, 21]) {
      for (const t of [20, 25, 30]) {
        A(`adxL_${p}_gt${t}`, 'adxLevel', side, `p=${p}·thr=${t}`, `ADX(${p})>${t} & ${L ? '+DI>-DI' : '-DI>+DI'}`, (f, i) => g(f[`adx${p}`][i], t) && (L ? g(f[`plusDi${p}`][i], f[`minusDi${p}`][i]) : g(f[`minusDi${p}`][i], f[`plusDi${p}`][i])));
      }
    }
    // 봉 변동폭
    for (const t of [2, 3, 5]) A(`rangeL_gt${t}`, 'rangeLevel', side, `thr=${t}%`, `봉 변동폭 > ${t}%`, (f, i) => g(f.rangePct[i], t));
  }
  return atoms;
}

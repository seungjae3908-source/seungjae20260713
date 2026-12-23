#!/usr/bin/env node
/**
 * 승격 보고서 — "지금 실거래로 넘어가도 되는가"를 한 장으로 판정한다.
 *
 * 왜 필요한가:
 *  - 원장 요약(ledger-summary)은 성과만 보여준다. 넘어갈 조건이 무엇이고 무엇이 빠졌는지는
 *    말해주지 않는다. 이 스크립트가 그 '체크리스트'를 만든다.
 *  - 전략 후보 정의서(paper-strategy-candidate-1.json)도 함께 만든다. 다만 상태는
 *    PAPER_PENDING(모의 대기)이며 **실거래를 켜는 파일이 아니다**. 실거래 게이트는
 *    별도 승인 절차(대표 승인 + 모의 100건)로만 열린다.
 *
 * 경계:
 *  - 주문 없음. 브로커 API 호출 없음. 게이트를 바꾸지 않는다(파일만 쓴다).
 *  - 조건이 하나라도 빠지면 verdict 는 NOT_READY 이고 nextAction 에 그 이유를 쓴다.
 *  - 표본 0건이면 '0건'이라고 쓴다.
 *
 * 실행: node ops/ml/promotion-report.mjs [--data-dir /opt/stock-app/data/ml]
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

function readArg(name, fallback) {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return fallback;
}

const DATA_DIR = readArg('data-dir', '/opt/stock-app/data/ml');
const REQUIRED_CLOSED = 100;
const REQUIRED_DAYS = 14;
const REQUIRED_PAPER_TRADES = 100;

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(path.join(DATA_DIR, file), 'utf8'));
  } catch {
    return fallback;
  }
}

async function readLedgerEntries() {
  try {
    const text = await readFile(path.join(DATA_DIR, 'ledger.jsonl'), 'utf8');
    return text.split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * 모델 드리프트 감시 — '같은 코호트(시장:타임프레임:라벨)' 안에서 최근 AUC 가 기준선보다 떨어졌는지 본다.
 * 왜: 코인 4H 모델과 주식 1D 모델을 섞어 비교하면 AUC 차이가 드리프트처럼 보인다(실제로 오탐이 났다).
 * 코호트 표본이 8건 미만이면 판정하지 않는다(없는 추세를 만들지 않는다).
 */
async function modelDrift() {
  let rows = [];
  try {
    const text = await readFile(path.join(DATA_DIR, 'ml-models.jsonl'), 'utf8');
    rows = text.split('\n').filter(Boolean).slice(-1200).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return { verdict: 'NO_DATA', cohorts: [], note: '모델 기록 없음' };
  }
  const groups = new Map();
  for (const row of rows) {
    const auc = Number(row.pooledAuc ?? row.auc ?? NaN);
    if (!Number.isFinite(auc)) continue;
    const key = `${row.market ?? '?'}:${row.timeframe ?? '?'}:${row.labelMode ?? '?'}`;
    groups.get(key)?.push(auc) ?? groups.set(key, [auc]);
  }
  const cohorts = [...groups.entries()]
    .filter(([, values]) => values.length >= 8)
    .map(([key, values]) => {
      const baseline = median(values);
      const recent = median(values.slice(-5));
      const ratio = baseline > 0 ? Math.round((recent / baseline) * 1000) / 1000 : null;
      return {
        cohort: key, samples: values.length,
        baselineAuc: Math.round(baseline * 1000) / 1000,
        recentAuc: Math.round(recent * 1000) / 1000,
        ratio,
      };
    })
    .sort((a, b) => (a.ratio ?? 1) - (b.ratio ?? 1));
  if (!cohorts.length) {
    return { verdict: 'INSUFFICIENT', cohorts: [], note: '코호트 표본 8건 미만 — 판정 불가' };
  }
  const worst = cohorts[0];
  const verdict = worst.ratio == null ? 'INSUFFICIENT'
    : worst.ratio < 0.9 ? 'MODEL_DRIFT'
      : worst.ratio < 0.97 ? 'WATCH' : 'STABLE';
  return {
    verdict,
    worstCohort: worst.cohort,
    cohorts: cohorts.slice(0, 3),
    note: verdict === 'MODEL_DRIFT'
      ? `${worst.cohort} AUC ${worst.baselineAuc}→${worst.recentAuc} — 재학습·피처 점검`
      : verdict === 'WATCH' ? `${worst.cohort} 소폭 하락 — 관찰` : '코호트별 기준선 근처 유지',
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

async function main() {
  const summary = await readJson('ledger-summary.json', null);
  const entries = await readLedgerEntries();
  const costs = await readJson('cost-approval-state.json', null);
  const paper = await readJson('paper-summary.json', null);

  const paperTrades = Number(paper?.trades ?? 0);
  const drift = await modelDrift();

  const closed = Number(summary?.closed ?? 0);
  const gate = summary?.gate ?? null;
  const blocked = Number(summary?.blocked ?? 0);
  const disclosure = summary?.disclosure ?? null;

  const closedEntries = entries.filter((entry) => entry.netPct != null
    && ['TAKE', 'STOP', 'EXPIRED'].includes(String(entry.status)));
  const nets = closedEntries.map((entry) => Number(entry.netPct));
  const wins = nets.filter((value) => value > 0).length;
  const avgNet = nets.length ? nets.reduce((a, b) => a + b, 0) / nets.length : null;

  const avoidedClosed = closedEntries.filter((entry) => entry.entryBlocked === true);
  const avoidedAvg = avoidedClosed.length
    ? avoidedClosed.reduce((a, b) => a + Number(b.netPct), 0) / avoidedClosed.length
    : null;
  const cleanClosed = closedEntries.filter((entry) => entry.entryBlocked !== true);
  const cleanAvg = cleanClosed.length
    ? cleanClosed.reduce((a, b) => a + Number(b.netPct), 0) / cleanClosed.length
    : null;

  const elapsedDays = Number(gate?.elapsedDays ?? 0);
  // 표본 도달 예상 — 지금 속도로 100건이 언제 차는지 계산한다. '곧 된다'는 말 대신 숫자로 답하기 위해.
  const firstSignalMs = entries.length
    ? Math.min(...entries.map((entry) => Date.parse(String(entry.signalBarTs ?? ''))).filter((value) => Number.isFinite(value)))
    : null;
  const elapsedExactDays = firstSignalMs ? Math.max(0.01, (Date.now() - firstSignalMs) / 86_400_000) : 0;
  const closedPerDay = elapsedExactDays > 0 ? closed / elapsedExactDays : null;
  const projection = closed >= REQUIRED_CLOSED
    ? { closedPerDay, daysToTarget: 0, estimatedDate: new Date().toISOString().slice(0, 10), met: true }
    : (closedPerDay && closedPerDay > 0)
      ? {
        closedPerDay: Math.round(closedPerDay * 100) / 100,
        daysToTarget: Math.ceil((REQUIRED_CLOSED - closed) / closedPerDay),
        estimatedDate: new Date(Date.now() + ((REQUIRED_CLOSED - closed) / closedPerDay) * 86_400_000).toISOString().slice(0, 10),
        met: false,
      }
      : { closedPerDay: 0, daysToTarget: null, estimatedDate: null, met: false };
  const segmentsStable = !String(gate?.verdict ?? '').includes('UNSTABLE');
  const edgePositive = avgNet != null && avgNet > 0;

  const checklist = [
    {
      id: 'CLOSED_SAMPLE',
      label: `결산 표본 ${REQUIRED_CLOSED}건 이상`,
      met: closed >= REQUIRED_CLOSED,
      current: `${closed}/${REQUIRED_CLOSED}`,
      why: '표본이 적으면 승률·기대값이 우연과 구분되지 않는다.',
    },
    {
      id: 'ELAPSED_DAYS',
      label: `관측 기간 ${REQUIRED_DAYS}일 이상`,
      met: elapsedDays >= REQUIRED_DAYS,
      current: `${elapsedDays}/${REQUIRED_DAYS}일`,
      why: '기간이 짧으면 시장 국면 1개만 본 것이다.',
    },
    {
      id: 'SEGMENT_STABILITY',
      label: '전반/후반 구간 부호 안정',
      met: segmentsStable,
      current: segmentsStable ? '안정' : '불안정',
      why: '구간을 바꾸면 부호가 뒤집히는 성과는 규칙이 아니라 우연이다.',
    },
    {
      id: 'POSITIVE_EDGE',
      label: '비용 후 평균 순손익 > 0',
      met: edgePositive,
      current: avgNet == null ? '결산 없음' : `${avgNet > 0 ? '+' : ''}${avgNet.toFixed(3)}%`,
      why: '비용 차감 후 마이너스면 많이 할수록 손해다.',
    },
    {
      id: 'PAPER_TRADES',
      label: `모의 체결 ${REQUIRED_PAPER_TRADES}건 이상`,
      met: paperTrades >= REQUIRED_PAPER_TRADES,
      current: `${paperTrades}/${REQUIRED_PAPER_TRADES}${paper?.avgNetPct != null ? ` · 건당 ${paper.avgNetPct}%` : ''}${paper?.skipped?.blocked ? ` · 차단 제외 ${paper.skipped.blocked}건` : ''}${paper?.skipped?.noPrice ? ` · 가격없음 제외 ${paper.skipped.noPrice}건` : ''}`,
      why: '모의 없이 실주문은 없다. 슬리피지·부분체결을 실전 전에 확인해야 한다.',
    },
    {
      id: 'OWNER_APPROVAL',
      label: '대표 승인',
      met: false,
      current: '미승인(자동 개방 금지)',
      why: '자동으로 실거래 게이트가 열리면 안 된다.',
    },
  ];

  const blocking = checklist.filter((item) => !item.met);
  const verdict = blocking.length === 0 ? 'READY_FOR_OWNER_REVIEW' : 'NOT_READY';
  const nextAction = (() => {
    const sample = checklist.find((item) => item.id === 'CLOSED_SAMPLE');
    if (sample && !sample.met) {
      return `결산이 ${sample.current} 입니다. 하루 신호가 1~3건이라 시간이 필요합니다. 임계값을 낮춰 표본을 만들지 않습니다(그건 성과를 조작하는 것과 같습니다).`;
    }
    const days = checklist.find((item) => item.id === 'ELAPSED_DAYS');
    if (days && !days.met) return `경과 ${days.current}. 시장 국면을 더 봐야 합니다.`;
    const edge = checklist.find((item) => item.id === 'POSITIVE_EDGE');
    if (edge && !edge.met) return `비용 후 평균이 ${edge.current}. 규칙을 고치거나 접어야 합니다.`;
    const paperItem = checklist.find((item) => item.id === 'PAPER_TRADES');
    if (paperItem && !paperItem.met) return `모의 체결 ${paperItem.current}. 원장 결산이 늘어나면 자동으로 함께 늘어납니다.`;
    return '모의 100건을 채운 뒤 대표 승인을 받으세요.';
  })();

  const report = {
    generatedAt: new Date().toISOString(),
    schemaVersion: 'ml-promotion-report-v1',
    verdict,
    checklist,
    blockingCount: blocking.length,
    nextAction,
    projection,
    performance: {
      closed,
      wins,
      winRate: closedEntries.length ? Math.round((wins / closedEntries.length) * 1000) / 1000 : null,
      avgNetPct: avgNet == null ? null : Math.round(avgNet * 1000) / 1000,
      blockedEntries: blocked,
      avoidedClosed: avoidedClosed.length,
      avoidedAvgNetPct: avoidedAvg == null ? null : Math.round(avoidedAvg * 1000) / 1000,
      cleanClosed: cleanClosed.length,
      cleanAvgNetPct: cleanAvg == null ? null : Math.round(cleanAvg * 1000) / 1000,
      disclosureTagged: disclosure?.tagged ?? 0,
      paper: paper == null ? null : {
        trades: paper.trades,
        winRate: paper.winRate,
        avgNetPct: paper.avgNetPct,
        avgLedgerNetPct: paper.avgLedgerNetPct,
        avgFillRatio: paper.avgFillRatio,
        equityKrw: paper.equityKrw,
        returnPct: paper.returnPct,
        maxDrawdownPct: paper.maxDrawdownPct,
        skipped: paper.skipped,
      },
    },
    modelDrift: drift,
    costApproval: costs?.costApproved ?? null,
    note: '승격 조건 체크리스트입니다. 이 파일은 어떤 게이트도 열지 않습니다. 실주문은 대표 승인으로만 열립니다.',
  };

  await writeFile(path.join(DATA_DIR, 'promotion-report.json'), JSON.stringify(report, null, 2), 'utf8');

  // 전략 후보 정의서 — 모의 대기 상태. 실거래를 켜는 파일이 아니다.
  const candidate = {
    schemaVersion: 'ml-paper-strategy-candidate-v1',
    id: 'disclosure-avoid-ml-top1-v1',
    name: '공시회피 + ML 상위 후보 (관측→모의 대기)',
    status: 'PAPER_PENDING',
    liveEnabled: false,
    ownerApprovalRequired: true,
    markets: ['KR', 'US', 'SPOT', 'FUTURES'],
    entryRules: {
      source: 'candidates-{LANE}.json 의 candidates (avoided 는 진입 금지)',
      blockedWhen: 'disclosure-entry-guard 가 DISCLOSURE_AVOID:* 또는 CANDLES_UNAVAILABLE 을 반환',
      maxOrdersPerDay: 3,
    },
    exitRules: { stopPct: 2, takePct: 4, horizonBars: 12 },
    sizing: {
      targetVolAnnualPct: 12,
      drawdownThrottle: { startPct: 10, minScale: 0.3 },
      maxWeight: 1,
    },
    costKeys: {
      KR: 'kr-stock-1d', US: 'us-stock-1d', SPOT: 'spot-upbit-4h', FUTURES: 'crypto-futures-1h',
      'KR:1H': 'kr-stock-1h', 'US:1H': 'us-stock-1h',
    },
      evidenceBasis: {
      disclosureAvoidanceH1: {
        KR60: 'OTHER -0.535%(t=-9.40) · EARNINGS -0.839%(t=-8.77) · BUYBACK -0.456%(t=-2.26)',
        US60: 'OWNERSHIP -0.072%(t=-2.81) · MATERIAL -0.122%(t=-2.69) · CAPITAL_RAISE -0.196%(t=-3.16)',
      },
      ledger: report.performance,
      paper: paper == null ? null : { trades: paper.trades, avgNetPct: paper.avgNetPct, fillRatio: paper.avgFillRatio },
      modelDrift: drift.verdict,
    },
    note: '모의 단계 정의서입니다. 이 파일만으로는 어떤 주문도 나가지 않습니다.',
  };
  await writeFile(path.join(DATA_DIR, 'paper-strategy-candidate-1.json'), JSON.stringify(candidate, null, 2), 'utf8');

  console.log(JSON.stringify({
    ok: true, verdict,
    blocking: blocking.map((item) => `${item.id}:${item.current}`),
    paperTrades, modelDrift: drift.verdict, nextAction, projection,
  }, null, 2));
}

void main();

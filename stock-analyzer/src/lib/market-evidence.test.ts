import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectRecentMarketEvidence,
  extractFinancialEvidence,
  extractFuturesFlow,
  extractKrFlow,
  kstShortLabel,
  parseEvidenceStamp,
} from './market-evidence.ts';

const NOW = Date.parse('2026-12-15T05:00:00.000Z'); // 2026-12-15 14:00 KST

test('공시·뉴스는 최신 3일 이내 항목만 남긴다', () => {
  const bundle = collectRecentMarketEvidence({
    nowMs: NOW,
    market: 'KR',
    news: [
      { title: '오늘 뉴스', url: 'https://example.com/a', publishedAt: '2026-12-15T01:00:00.000Z', source: '예시' },
      { title: '나흘 전 뉴스', url: 'https://example.com/b', publishedAt: '2026-12-11T01:00:00.000Z' },
      { title: '날짜 없음', url: 'https://example.com/c' },
    ],
    disclosures: [
      { title: '오늘 공시', report_nm: '오늘 공시', date: '20261215', url: 'https://dart.fss.or.kr/x' },
      { title: '아흐레 전 공시', date: '20261206', url: 'https://dart.fss.or.kr/y' },
    ],
  });
  assert.equal(bundle.newsTotal, 1);
  assert.equal(bundle.news[0].title, '오늘 뉴스');
  assert.equal(bundle.disclosureTotal, 1);
  assert.equal(bundle.disclosures[0].title, '오늘 공시');
  assert.equal(bundle.disclosures[0].url, 'https://dart.fss.or.kr/x');
  assert.equal(bundle.windowDays, 3);
});

test('제목에 위험 키워드가 보이면 사실만 기록한다', () => {
  const bundle = collectRecentMarketEvidence({
    nowMs: NOW,
    news: [{ title: '회사 유상증자 결정', publishedAt: '2026-12-14T05:00:00.000Z' }],
    disclosures: [],
  });
  assert.deepEqual(bundle.cautionKeywords, ['유상증자']);
});

test('DART 날짜(YYYYMMDD)·SEC 날짜는 시장 시간대 자정으로 읽는다', () => {
  assert.equal(parseEvidenceStamp('20261215', 'KR'), Date.parse('2026-12-15T00:00:00+09:00'));
  assert.equal(parseEvidenceStamp('2026-12-15', 'US'), Date.parse('2026-12-15T00:00:00-05:00'));
  assert.equal(parseEvidenceStamp('', 'KR'), null);
});

test('KST 라벨은 MM.DD HH:mm 형식이다', () => {
  assert.equal(kstShortLabel(Date.parse('2026-12-15T05:30:00.000Z')), '12.15 14:30');
});

test('재무: 최근 연간 2개가 있으면 전년 대비 증감률을 계산한다', () => {
  const fin = extractFinancialEvidence({
    annual: [
      { period: '2023', revenue: 100, operatingIncome: 10, netIncome: 8 },
      { period: '2025', revenue: 150, operatingIncome: 25, netIncome: 10 },
      { period: '2024', revenue: 120, operatingIncome: 20, netIncome: 12 },
    ],
  }, NOW);
  assert.ok(fin);
  assert.equal(fin?.period, '2025');
  assert.equal(Math.round(fin!.revenueYoY!), 25);
  assert.equal(Math.round(fin!.operatingIncomeYoY!), 25);
  assert.equal(Math.round(fin!.netIncomeYoY!), -17);
});

test('재무: 오래된 연간 자료(2018)는 최신처럼 쓰지 않는다', () => {
  const fin = extractFinancialEvidence({
    annual: [
      { period: '2017', revenue: 100, operatingIncome: 10 },
      { period: '2018', revenue: 120, operatingIncome: 12 },
    ],
  }, NOW);
  assert.equal(fin, null);
});

test('수급: 비트겟 공개 롱/숏 비중과 국내 수급 응답을 읽는다', () => {
  const futures = extractFuturesFlow({ ok: true, data: { longRatio: 0.7126, shortRatio: 0.2874 } });
  assert.ok(futures);
  assert.match(futures!.value, /71\.3%/);
  assert.match(futures!.value, /28\.7%/);

  const kr = extractKrFlow({ available: true, rows: [{ date: '2026.12.15', foreign: 1200, institution: -300 }] });
  assert.ok(kr);
  assert.match(kr!.value, /\+1,200/);
  assert.match(kr!.value, /-300/);

  assert.equal(extractKrFlow({ available: false, rows: [] }), null);
  assert.equal(extractFuturesFlow({}), null);
});

test('요약: 제목을 반복하는 제공처 설명은 버리고, 실제 설명만 남긴다', () => {
  const bundle = collectRecentMarketEvidence({
    nowMs: NOW,
    news: [
      { title: '오늘 뉴스', url: 'https://example.com/a', publishedAt: '2026-12-15T01:00:00.000Z', summary: '오늘 뉴스 - 예시' },
      { title: '두 번째 뉴스', url: 'https://example.com/b', publishedAt: '2026-12-15T02:00:00.000Z', description: '회사가 신규 계약을 수주했다고 밝혔습니다.' },
    ],
    disclosures: [],
  });
  assert.equal(bundle.news.find((item) => item.title === '오늘 뉴스')?.summary, null);
  assert.match(bundle.news.find((item) => item.title === '두 번째 뉴스')?.summary ?? '', /신규 계약/);
});

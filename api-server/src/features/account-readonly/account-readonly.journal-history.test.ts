import assert from 'node:assert/strict';
import test from 'node:test';
import type { AccountReadonlyCredentialRepository } from './account-readonly.repository';
import { createAccountJournalHistoryReader } from './account-readonly.journal-history';

const USER_ID = 'journal-history-user';
const NOW = new Date('2026-09-25T02:30:00.000Z');

function repository(rows: Partial<Record<'upbit' | 'bitget' | 'kiwoom', string>>): AccountReadonlyCredentialRepository {
  return {
    async get(userId, provider) {
      if (userId !== USER_ID) throw new Error('USER_SCOPE_MISMATCH');
      const encrypted = rows[provider as 'upbit' | 'bitget' | 'kiwoom'];
      return encrypted ? {
        userId,
        provider,
        configured: true,
        encryptedCredentials: encrypted,
        lastVerifiedAt: null,
        lastErrorCode: null,
        updatedAt: NOW.toISOString(),
      } : null;
    },
    async save() { throw new Error('READ_ONLY_TEST_REPOSITORY'); },
    async remove() { throw new Error('READ_ONLY_TEST_REPOSITORY'); },
  };
}

test('unconfigured journal-history providers stop at credential metadata and send zero private requests', async () => {
  let fetchCalls = 0;
  const reader = createAccountJournalHistoryReader({
    repositoryFactory: () => repository({}),
    decryptCredentials: () => { throw new Error('must not decrypt'); },
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 500 });
    },
    flags: { upbit: true, bitget: true, kiwoom: true },
  });

  const result = await reader({
    userId: USER_ID,
    range: '30D',
    providers: ['kiwoom', 'upbit', 'bitget'],
    now: NOW,
  });

  assert.equal(fetchCalls, 0);
  assert.equal(result.privateProviderRequests, 0);
  assert.equal(result.payloads.length, 0);
  assert.deepEqual(result.providers.map((row) => [row.provider, row.status, row.privateProviderRequests]), [
    ['kiwoom', 'NOT_CONFIGURED', 0],
    ['upbit', 'NOT_CONFIGURED', 0],
    ['bitget', 'NOT_CONFIGURED', 0],
  ]);
  assert.deepEqual(result.realizedEvidence, []);
});

test('disabled provider never decrypts or sends a private request', async () => {
  let decryptCalls = 0;
  let fetchCalls = 0;
  const reader = createAccountJournalHistoryReader({
    repositoryFactory: () => repository({ upbit: 'UPBIT_ENCRYPTED_FIXTURE' }),
    decryptCredentials: () => {
      decryptCalls += 1;
      return { accessKey: 'A', secretKey: 'S' };
    },
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 500 });
    },
    flags: { upbit: false, bitget: false },
  });
  const result = await reader({ userId: USER_ID, range: '7D', providers: ['upbit'], now: NOW });
  assert.equal(decryptCalls, 0);
  assert.equal(fetchCalls, 0);
  assert.equal(result.providers[0]?.status, 'DISABLED');
});

test('Upbit closed-order history is re-read by UUID and normalized only from proven detail trades', async () => {
  const seen: Array<{ path: string; method: string; query: string }> = [];
  const reader = createAccountJournalHistoryReader({
    repositoryFactory: () => repository({ upbit: 'UPBIT_ENCRYPTED_FIXTURE' }),
    decryptCredentials: () => ({ accessKey: 'UPBIT_ACCESS_TEST_ONLY', secretKey: 'UPBIT_SECRET_TEST_ONLY' }),
    flags: { upbit: true, bitget: false },
    maxUpbitOrders: 10,
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      seen.push({ path: url.pathname, method: String(init?.method), query: url.search });
      if (url.pathname === '/v1/orders/closed') {
        return new Response(JSON.stringify([{
          uuid: 'ORDER-1',
          side: 'bid',
          state: 'done',
          market: 'KRW-BTC',
          created_at: '2026-09-24T10:00:00+09:00',
          volume: '0.01',
          remaining_volume: '0',
          executed_volume: '0.01',
          paid_fee: '700',
          trades_count: 2,
        }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.pathname === '/v1/order') {
        assert.match(url.search, /uuid=ORDER-1/);
        return new Response(JSON.stringify({
          uuid: 'ORDER-1',
          identifier: 'client-1',
          side: 'bid',
          state: 'done',
          market: 'KRW-BTC',
          created_at: '2026-09-24T10:00:00+09:00',
          volume: '0.01',
          remaining_volume: '0',
          executed_volume: '0.01',
          paid_fee: '700',
          trades: [
            { uuid: 'FILL-1', price: '100000000', volume: '0.004', funds: '400000', created_at: '2026-09-24T10:00:01+09:00' },
            { uuid: 'FILL-2', price: '100100000', volume: '0.006', funds: '600600', created_at: '2026-09-24T10:00:02+09:00' },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const result = await reader({ userId: USER_ID, range: '7D', providers: ['upbit'], now: NOW });
  assert.equal(result.providers[0]?.status, 'READY');
  assert.equal(result.payloads.length, 1);
  assert.ok(seen.length >= 2);
  assert.ok(seen.every((row) => row.method === 'GET'));
  const payload = result.payloads[0]!;
  assert.equal(payload.source, 'UPBIT_API');
  assert.equal(payload.broker, 'UPBIT');
  assert.equal(payload.symbol, 'BTC');
  assert.equal(payload.market, 'CRYPTO_SPOT');
  assert.equal(payload.filledQuantity, 0.01);
  assert.equal(payload.remainingQuantity, 0);
  assert.equal(payload.averageFillPrice, 100060000);
  assert.equal(payload.filledAt, '2026-09-24T10:00:02+09:00');
  assert.equal(String(payload.accountIdMasked).includes(USER_ID), false);
  assert.match(String(payload.accountIdMasked), /^UPBIT-\*\*\*\*-/);
  assert.equal(JSON.stringify(payload).includes('UPBIT_SECRET_TEST_ONLY'), false);
});

test('Bitget historical closed positions normalize as provider cycles without promoting provider net PnL into canonical net analytics', async () => {
  const reader = createAccountJournalHistoryReader({
    repositoryFactory: () => repository({ bitget: 'BITGET_ENCRYPTED_FIXTURE' }),
    decryptCredentials: () => ({ apiKey: 'K', secretKey: 'S', passphrase: 'P' }),
    flags: { upbit: false, bitget: true },
    maxBitgetPages: 2,
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://api.bitget.com');
      assert.equal(url.pathname, '/api/v2/mix/position/history-position');
      assert.equal(init?.method, 'GET');
      assert.equal(url.searchParams.get('productType'), 'USDT-FUTURES');
      return new Response(JSON.stringify({
        code: '00000',
        msg: 'success',
        data: {
          list: [{
            positionId: 'POS-1',
            marginCoin: 'USDT',
            symbol: 'BTCUSDT',
            holdSide: 'long',
            openAvgPrice: '60000',
            closeAvgPrice: '61000',
            marginMode: 'isolated',
            openTotalPos: '0.01',
            closeTotalPos: '0.01',
            pnl: '10',
            netProfit: '9.5',
            totalFunding: '-0.1',
            openFee: '-0.2',
            closeFee: '-0.2',
            cashDividend: '0',
            posMode: 'one_way_mode',
            ctime: '1790250000000',
            utime: '1790253600000',
          }],
          endId: null,
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const result = await reader({ userId: USER_ID, range: '30D', providers: ['bitget'], now: NOW });
  assert.equal(result.providers[0]?.status, 'READY');
  assert.equal(result.payloads.length, 1);
  const payload = result.payloads[0]!;
  assert.equal(payload.source, 'BITGET_API');
  assert.equal(payload.positionSide, 'LONG');
  assert.equal(payload.market, 'CRYPTO_FUTURES');
  assert.equal(payload.grossPnl, 10);
  assert.equal(payload.fees, 0.4);
  assert.equal(payload.tax, null);
  assert.equal(payload.providerReportedNetPnl, 9.5);
  assert.equal(payload.providerReportedNetPnlBasis, 'BITGET_HISTORY_POSITION');
  assert.match(String(payload.accountIdMasked), /^BITGET-\*\*\*\*-/);
});

test('Kiwoom empty placeholder daily rows mean no trades, not a normalization failure', async () => {
  const reader = createAccountJournalHistoryReader({
    repositoryFactory: () => repository({ kiwoom: 'KIWOOM_ENCRYPTED_FIXTURE' }),
    decryptCredentials: () => ({ appKey: 'KIWOOM_APP_KEY_TEST_ONLY', appSecret: 'KIWOOM_APP_SECRET_TEST_ONLY' }),
    flags: { upbit: false, bitget: false, kiwoom: true },
    maxKiwoomDomesticDates: 23,
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      const apiId = new Headers(init?.headers).get('api-id');
      if (url.pathname === '/oauth2/token') {
        return new Response(JSON.stringify({ return_code: 0, token: 'T', expires_dt: '20260926120000' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (apiId === 'ka10170') {
        // 거래가 없는 날 키움이 실제로 내려주는 값 그대로(모든 필드 빈 문자열)
        return new Response(JSON.stringify({
          return_code: 0,
          tdy_trde_diary: [{
            stk_nm: '', buy_avg_pric: '', buy_qty: '', sel_avg_pric: '', sell_qty: '',
            cmsn_alm_tax: '', pl_amt: '', sell_amt: '', buy_amt: '', prft_rt: '', stk_cd: '',
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json', 'cont-yn': 'N' } });
      }
      if (apiId === 'ust21180') {
        return new Response(JSON.stringify({ return_code: 0, result_list: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'cont-yn': 'N' } });
      }
      return new Response('{}', { status: 404 });
    },
  });
  const result = await reader({ userId: USER_ID, range: '7D', providers: ['kiwoom'], now: NOW });
  assert.equal(result.providers[0]?.status, 'READY');
  assert.equal(result.providers[0]?.errorCode, null);
  assert.equal(result.providers[0]?.records, 0);
  assert.equal(result.payloads.length, 0);
});

test('Kiwoom history keeps domestic cash realized evidence separate and promotes only time-proven US fills', async () => {
  const seen: Array<{ path: string; method: string; apiId: string | null; body: Record<string, unknown> | null }> = [];
  const reader = createAccountJournalHistoryReader({
    repositoryFactory: () => repository({ kiwoom: 'KIWOOM_ENCRYPTED_FIXTURE' }),
    decryptCredentials: () => ({ appKey: 'KIWOOM_APP_KEY_TEST_ONLY', appSecret: 'KIWOOM_APP_SECRET_TEST_ONLY' }),
    flags: { upbit: false, bitget: false, kiwoom: true },
    maxKiwoomDomesticDates: 23,
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const apiId = headers.get('api-id');
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
      seen.push({ path: url.pathname, method: String(init?.method), apiId, body });

      if (url.pathname === '/oauth2/token') {
        return new Response(JSON.stringify({
          return_code: 0,
          token: 'KIWOOM_TOKEN_TEST_ONLY',
          expires_dt: '20260926120000',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (apiId === 'ka10170') {
        if (body?.base_dt === '20260924') {
          return new Response(JSON.stringify({
            return_code: 0,
            tdy_trde_diary: [{
              stk_nm: '삼성전자',
              buy_avg_pric: '70000',
              buy_qty: '10',
              sel_avg_pric: '71000',
              sell_qty: '10',
              cmsn_alm_tax: '1500',
              pl_amt: '8500',
              sell_amt: '710000',
              buy_amt: '700000',
              prft_rt: '1.2142',
              stk_cd: '005930',
            }],
          }), { status: 200, headers: { 'Content-Type': 'application/json', 'cont-yn': 'N' } });
        }
        return new Response(JSON.stringify({ return_code: 20 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'cont-yn': 'N' },
        });
      }

      if (apiId === 'ust21180') {
        assert.equal(body?.strt_dt, '20260919');
        assert.equal(body?.end_dt, '20260925');
        return new Response(JSON.stringify({
          return_code: 0,
          result_list: [{ ord_dt: '20260924', ord_no: 'US-1', stk_cd: 'AAPL', cntr_qty: '2' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json', 'cont-yn': 'N' } });
      }

      if (apiId === 'ust21150') {
        assert.equal(body?.query_tp, '5');
        assert.equal(body?.ord_dt, '20260924');
        return new Response(JSON.stringify({
          return_code: 0,
          result_list: [{
            ord_no: 'US-1',
            crnc_code: 'USD',
            stk_cd: 'AAPL',
            frgn_trde_tp: '0',
            ord_qty: '2',
            cntr_qty: '2',
            mdfy_qty: '0',
            cncl_qty: '0',
            ord_time: '093000',
            slby_tp_nm: '매수',
            ord_uv: '249',
            cntr_uv: '250',
            ord_remnq: '0',
            cntr_time: '093001',
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json', 'cont-yn': 'N' } });
      }

      return new Response('{}', { status: 404 });
    },
  });

  const result = await reader({ userId: USER_ID, range: '7D', providers: ['kiwoom'], now: NOW });
  assert.equal(result.providers[0]?.status, 'READY');
  assert.equal(result.providers[0]?.records, 2);
  assert.equal(result.payloads.length, 1);
  assert.equal(result.realizedEvidence.length, 1);

  const payload = result.payloads[0]!;
  assert.equal(payload.source, 'KIWOOM_API');
  assert.equal(payload.broker, 'KIWOOM');
  assert.equal(payload.market, 'US_STOCK');
  assert.equal(payload.symbol, 'AAPL');
  assert.equal(payload.side, 'BUY');
  assert.equal(payload.quantity, 2);
  assert.equal(payload.filledQuantity, 2);
  assert.equal(payload.remainingQuantity, 0);
  assert.equal(payload.averageFillPrice, 250);
  assert.equal(payload.orderedAt, '2026-09-24T09:30:00+09:00');
  assert.equal(payload.filledAt, '2026-09-24T09:30:01+09:00');
  assert.equal(payload.fees, null);
  assert.equal(payload.tax, null);
  assert.match(String(payload.accountIdMasked), /^KIWOOM-\*\*\*\*-/);

  const evidence = result.realizedEvidence[0]!;
  assert.equal(evidence.date, '20260924');
  assert.equal(evidence.symbol, '005930');
  assert.equal(evidence.providerReportedPnl, 8500);
  assert.equal(evidence.feesAndTax, 1500);
  assert.equal(evidence.canonicalAnalyticsPromoted, false);

  assert.equal(result.safety.orderRequests, 0);
  assert.equal(result.safety.cancelRequests, 0);
  assert.equal(result.safety.transferRequests, 0);
  assert.equal(result.persisted, false);
  assert.ok(result.privateProviderRequests > 0);
  assert.ok(seen.every((row) => row.method === 'POST'));
  assert.equal(JSON.stringify(result).includes('KIWOOM_APP_SECRET_TEST_ONLY'), false);
  assert.ok(seen.filter((row) => row.apiId === 'ka10170').length >= 5);
  assert.equal(seen.filter((row) => row.apiId === 'ust21180').length, 1);
  assert.equal(seen.filter((row) => row.apiId === 'ust21150').length, 1);
});

test('90D/1Y/ALL requests are explicitly capped to 30 days for private account history', async () => {
  const reader = createAccountJournalHistoryReader({
    repositoryFactory: () => repository({}),
    decryptCredentials: () => ({}),
    fetchImpl: async () => new Response('{}', { status: 500 }),
    flags: { upbit: true, bitget: true, kiwoom: true },
  });
  for (const range of ['90D', '1Y', 'ALL'] as const) {
    const result = await reader({ userId: USER_ID, range, providers: [], now: NOW });
    assert.equal(result.effectiveDays, 30);
    assert.equal(result.rangeCapped, true);
    assert.equal(result.truncated, true);
    assert.equal(result.persisted, false);
  }
});

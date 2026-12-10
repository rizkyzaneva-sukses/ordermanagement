'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TiktokService,
  TikTokApiError,
  TikTokRateLimitError,
  ANALYTICS_SCOPE_KEY,
  extractGrantedScopes,
  resolveAnalyticsScopeStatus,
  isAnalyticsScopeMissingError,
} = require('../src/services/tiktok.js');

const {
  parseDecimalString,
  addDecimalStrings,
  multiplyDecimalByInt,
  toWibDateString,
  parseTikTokDateTime,
  mapShopPerformanceInterval,
  mapVideoPerformanceItem,
  mapLiveSessionItem,
  aggregateOrdersToShopDaily,
  syncStoreAnalytics,
} = require('../src/services/tiktokAnalyticsSync.js');

const { validateScopes } = require('../src/services/apiKeys.js');
const { requireAnyScope } = require('../src/middleware/apiKeyAuth.js');
const { formatPublicStore } = require('../src/services/publicFormat.js');

// ── Exact Decimal & WIB Helpers ───────────────────────────────────────────────

test('parseDecimalString & BigInt arithmetic handle large IDR strings without float drift', () => {
  assert.equal(parseDecimalString('1250000', 2), '1250000.00');
  assert.equal(parseDecimalString({ amount: '999999999999.95', currency: 'IDR' }, 2), '999999999999.95');
  assert.equal(parseDecimalString('-', 2), null);
  assert.equal(parseDecimalString(null, 2), null);
  assert.equal(parseDecimalString('0.0528499', 6), '0.052850');

  assert.equal(addDecimalStrings('999999999999.95', '0.05', 2), '1000000000000.00');
  assert.equal(multiplyDecimalByInt('185000.50', 3, 2), '555001.50');
});

test('WIB date bucketing and TikTok video_post_time parsing convert to UTC accurately', () => {
  // 2026-12-09 18:00:00 UTC == 2026-12-10 01:00:00 WIB
  assert.equal(toWibDateString(new Date('2026-12-09T18:00:00.000Z')), '2026-12-10');
  // Bare shop-local time is interpreted as WIB (+07:00) -> stored as UTC
  const posted = parseTikTokDateTime('2026-12-10 01:00:00');
  assert.equal(posted.toISOString(), '2026-12-09T18:00:00.000Z');
});

// ── Scopes & Error Detection ──────────────────────────────────────────────────

test('extractGrantedScopes & resolveAnalyticsScopeStatus detect granted vs missing analytics scope', () => {
  const scopes = extractGrantedScopes({
    granted_scopes: ['seller.order.info', ANALYTICS_SCOPE_KEY],
  });
  assert.deepEqual(scopes, ['seller.order.info', ANALYTICS_SCOPE_KEY]);
  assert.equal(resolveAnalyticsScopeStatus(scopes), 'GRANTED');
  assert.equal(resolveAnalyticsScopeStatus(['seller.order.info']), 'MISSING');
  // Any analytics-named key counts, since the exact key is not in the OAS.
  assert.equal(resolveAnalyticsScopeStatus(['seller.order.info', 'seller.data_analytics.read']), 'GRANTED');
  assert.equal(resolveAnalyticsScopeStatus([]), 'UNKNOWN');
});

test('isAnalyticsScopeMissingError catches permission/scope errors but never 429 rate limits', () => {
  const scopeErr = new TikTokApiError('TikTok API Error (106002): No permission for scope', {
    code: 106002,
    httpStatus: 403,
  });
  assert.equal(isAnalyticsScopeMissingError(scopeErr), true);

  const rateErr = new TikTokRateLimitError('Rate limit exceeded', {
    code: 36009002,
    httpStatus: 429,
  });
  assert.equal(isAnalyticsScopeMissingError(rateErr), false);
});

// ── TikTok 202509 Analytics Client (No Aggressive 429 Retry) ──────────────────

test('TikTok 202509 analytics endpoints sign properly and do not aggressively retry on 429', async () => {
  let calls = 0;
  const seenUrls = [];
  const svc = new TiktokService({
    appKey: 'app_key_test',
    appSecret: 'app_secret_test',
    fetch: async (url) => {
      calls += 1;
      seenUrls.push(String(url));
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            code: 0,
            message: 'Success',
            data: {
              latest_available_date: '2026-12-09',
              performance: { intervals: [] },
            },
          }),
        };
      }
      return {
        ok: false,
        status: 429,
        headers: { get: () => '10' },
        text: async () => JSON.stringify({ code: 36009002, message: 'Too many requests' }),
      };
    },
  });

  const okResp = await svc.getShopPerformance('tok', 'CIPHER_1', {
    startDateGe: '2026-12-01',
    endDateLt: '2026-12-10',
  });
  assert.equal(okResp.latestAvailableDate, '2026-12-09');
  assert.ok(seenUrls[0].includes('/analytics/202509/shop/performance'));
  assert.ok(seenUrls[0].includes('shop_cipher=CIPHER_1'));
  assert.ok(seenUrls[0].includes('granularity=1D'));
  assert.ok(seenUrls[0].includes('currency=LOCAL'));

  // 429 on analytics MUST fail after 1 attempt (no aggressive retry)
  calls = 1;
  await assert.rejects(
    () => svc.getShopVideoPerformanceList('tok', 'CIPHER_1', {
      startDateGe: '2026-12-09',
      endDateLt: '2026-12-10',
    }),
    TikTokRateLimitError
  );
  assert.equal(calls, 2);
});

// ── Official OAS 202509 Response Mappers ──────────────────────────────────────

test('mapShopPerformanceInterval maps GMV breakdowns, refunds, buyers, and OAS typo avg_conversation_rate', () => {
  const mapped = mapShopPerformanceInterval({
    start_date: '2026-12-08',
    end_date: '2026-12-09',
    sales: {
      gmv: {
        overall: { amount: '2500000', currency: 'IDR' },
        breakdowns: [
          { type: 'VIDEO', gmv: { amount: '1200000', currency: 'IDR' } },
          { type: 'LIVE', gmv: { amount: '800000', currency: 'IDR' } },
          { type: 'PRODUCT_CARD', gmv: { amount: '500000', currency: 'IDR' } },
        ],
      },
      gross_revenue: { overall: { amount: '2400000', currency: 'IDR' } },
      refunds: { amount: '150000', currency: 'IDR' },
      orders_count: 15,
      sku_orders_count: 18,
      items_sold: 22,
      avg_customers_count: 14,
    },
    traffic: {
      avg_page_views: 980,
      avg_visitors: 640,
      avg_conversation_rate: '0.021875',
    },
  });

  assert.equal(mapped.statDate, '2026-12-08');
  assert.equal(mapped.gmv, '2500000.00');
  assert.equal(mapped.gmvVideo, '1200000.00');
  assert.equal(mapped.gmvLive, '800000.00');
  assert.equal(mapped.gmvProductCard, '500000.00');
  assert.equal(mapped.refundAmount, '150000.00');
  assert.equal(mapped.orders, 15);
  assert.equal(mapped.units, 22);
  assert.equal(mapped.buyers, 14);
  assert.equal(mapped.conversionRate, '0.021875');
});

test('mapVideoPerformanceItem & mapLiveSessionItem map official 202509 fields cleanly', () => {
  const vid = mapVideoPerformanceItem({
    id: '7441234567890123456',
    title: 'Review Sport Hijab',
    username: '@zanevaofficial',
    video_post_time: '2026-12-07 19:00:00',
    duration: 42,
    gmv: { amount: '450000', currency: 'IDR' },
    gpm: { amount: '22500', currency: 'IDR' },
    sku_orders: 3,
    items_sold: 4,
    avg_customers: 3,
    views: 20000,
    click_through_rate: '0.045',
    products: [{ id: '172999', name: 'Zaneva Sport Top' }],
  }, '2026-12-08');

  assert.equal(vid.videoId, '7441234567890123456');
  assert.equal(vid.tiktokUsername, 'zanevaofficial');
  assert.equal(vid.postedAt.toISOString(), '2026-12-07T12:00:00.000Z');
  assert.equal(vid.gmv, '450000.00');
  assert.equal(vid.clickThroughRate, '0.045000');

  // Official LIVE with interaction_performance
  const live = mapLiveSessionItem({
    id: '7559999999999999999',
    title: 'Flash Sale Malam',
    username: 'zanevaofficial',
    start_time: '1796731200', // UTC
    end_time: '1796738400',
    sales_performance: {
      gmv: { amount: '1250000', currency: 'IDR' },
      '24h_live_gmv': { amount: '1400000', currency: 'IDR' },
      sku_orders: 9,
      items_sold: 12,
      customers: 8,
      click_to_order_rate: '0.031',
    },
    interaction_performance: {
      viewers: 3400,
      views: 5200,
      acu: 120,
      pcu: 280,
      avg_viewing_duration: '65.5',
      likes: 15000,
      comments: 420,
      shares: 88,
      new_followers: 64,
    },
  });

  assert.equal(live.liveId, '7559999999999999999');
  assert.equal(live.gmv, '1250000.00');
  assert.equal(live.gmv24h, '1400000.00');
  assert.equal(live.viewers, 3400);
  assert.equal(live.pcu, 280);
  assert.equal(live.avgViewingDurationSec, '65.50');

  // Affiliate LIVE omits interaction_performance -> viewers must be null, not 0
  const affLive = mapLiveSessionItem({
    id: '7558888888888888888',
    username: 'affiliate_creator',
    start_time: '1796731200',
    sales_performance: { gmv: { amount: '200000', currency: 'IDR' }, sku_orders: 1, items_sold: 1, customers: 1 },
  });
  assert.equal(affLive.viewers, null);
  assert.equal(affLive.gmv, '200000.00');
});

// ── Fallback Orders Aggregation (Zero PII, WIB Day, Exact Decimal) ────────────

test('aggregateOrdersToShopDaily excludes CANCELLED/UNPAID, deduplicates split packages, groups by WIB, and strips PII', () => {
  const store = { id: 'st_tt', name: 'Zaneva TikTok', platform: 'TIKTOK' };
  const rows = [
    // 2026-12-08 18:30 UTC == 2026-12-09 01:30 WIB (split into 2 packages)
    {
      orderId: 'ORD-1',
      buyerUserId: 'U-100',
      buyerName: 'Rahasia PII',
      buyerPhone: '08123456789',
      status: 'SHIPPED',
      orderDate: new Date('2026-12-08T18:30:00.000Z'),
      updatedAt: new Date('2026-12-09T02:00:00.000Z'),
      items: JSON.stringify([{ name: 'Item A', quantity: 2, price: 150000 }]),
    },
    {
      orderId: 'ORD-1',
      buyerUserId: 'U-100',
      status: 'SHIPPED',
      orderDate: new Date('2026-12-08T18:30:00.000Z'),
      updatedAt: new Date('2026-12-09T02:05:00.000Z'),
      items: JSON.stringify([{ name: 'Item B', quantity: 1, price: 200000 }]),
    },
    // Same day, different buyer
    {
      orderId: 'ORD-2',
      buyerUserId: 'U-200',
      status: 'COMPLETED',
      orderDate: new Date('2026-12-09T05:00:00.000Z'),
      updatedAt: new Date('2026-12-09T06:00:00.000Z'),
      items: JSON.stringify([{ name: 'Item C', quantity: 1, price: 750000 }]),
    },
    // Cancelled order -> must be excluded
    {
      orderId: 'ORD-3',
      buyerUserId: 'U-300',
      status: 'CANCELLED',
      orderDate: new Date('2026-12-09T07:00:00.000Z'),
      updatedAt: new Date('2026-12-09T07:30:00.000Z'),
      items: JSON.stringify([{ name: 'Cancelled', quantity: 5, price: 999999 }]),
    },
  ];

  const daily = aggregateOrdersToShopDaily(store, rows);
  assert.equal(daily.length, 1);
  assert.equal(daily[0].date, '2026-12-09');
  assert.equal(daily[0].source, 'orders');
  assert.equal(daily[0].currency, 'IDR');
  assert.equal(daily[0].gmv, '1250000.00');
  assert.equal(daily[0].orders, 2); // ORD-1 split counted once + ORD-2
  assert.equal(daily[0].units, 4);
  assert.equal(daily[0].buyers, 2);
  assert.equal(daily[0].gmv_video, null);
  assert.equal('buyerName' in daily[0], false);
  assert.equal('buyerPhone' in daily[0], false);
});

// ── Sync Scope Missing & Store Sync Flow ──────────────────────────────────────

test('syncStoreAnalytics flags analyticsScopeStatus=MISSING loudly when TikTok refuses scope', async () => {
  let savedUpdate = null;
  const mockDb = {
    store: {
      findUnique: async () => ({
        id: 'st_1',
        name: 'Zaneva TikTok',
        platform: 'TIKTOK',
        shopId: '74999',
        shopCipher: 'CIPH',
        isActive: true,
        tiktokUsername: null,
      }),
      update: async ({ data }) => { savedUpdate = data; return data; },
    },
    tikTokShopDailyAnalytics: { count: async () => 0 },
  };
  const mockApi = {
    getShopPerformance: async () => {
      throw new TikTokApiError('No permission for analytics scope', { code: 106002, httpStatus: 403 });
    },
  };

  const res = await syncStoreAnalytics('st_1', {
    db: mockDb,
    apiClient: mockApi,
    accessToken: 'tok',
    shopCipher: 'CIPH',
    pacingMs: 0,
    sleepFn: async () => {},
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, 'SCOPE_MISSING');
  assert.equal(res.code, 'analytics_scope_missing');
  assert.equal(savedUpdate.analyticsScopeStatus, 'MISSING');
  assert.equal(savedUpdate.lastAnalyticsSyncStatus, 'SCOPE_MISSING');
});

test('analytics:read scope, requireAnyScope, and formatPublicStore expose TikTok account & scope status', () => {
  assert.deepEqual(validateScopes(['analytics:read']), ['analytics:read']);

  let passed = false;
  requireAnyScope('stores:read', 'analytics:read')(
    { apiKey: { scopes: ['analytics:read'] } },
    { status: () => ({ json: () => assert.fail('should allow analytics:read') }) },
    () => { passed = true; }
  );
  assert.equal(passed, true);

  const formatted = formatPublicStore({
    id: 'st_1',
    name: 'Zaneva TikTok',
    platform: 'TIKTOK',
    shopId: '74999999',
    isActive: true,
    tiktokUsername: 'zanevaofficial',
    tiktokAccountId: null,
    analyticsScopeStatus: 'GRANTED',
    lastAnalyticsSyncStatus: 'OK',
    analyticsLatestDate: '2026-12-09',
    updatedAt: new Date('2026-12-10T01:00:00.000Z'),
  });
  assert.equal(formatted.shop_id, '74999999');
  assert.deepEqual(formatted.tiktok_account, { username: 'zanevaofficial', id: null });
  assert.equal(formatted.analytics_scope_status, 'GRANTED');
  assert.equal(formatted.analytics.has_scope, true);
  assert.equal(formatted.updated_at, '2026-12-10T01:00:00.000Z');
});

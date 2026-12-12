'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const {
  TiktokService,
  TikTokApiError,
  TikTokRateLimitError,
  buildSignature,
  computeTokenExpiry,
  parseNumericAmount,
  detectDocumentFormat,
} = require('../src/services/tiktok.js');
const {
  mapTikTokStatus,
  aggregateTikTokLineItems,
  expandTikTokOrderToPackages,
} = require('../src/services/syncDirect.js');
const { isReconnectError } = require('../src/services/tokens.js');
const {
  savePendingGrant,
  getPendingGrant,
  consumePendingGrant,
} = require('../src/services/tiktokOAuthPending.js');

// ── Signature & helpers ───────────────────────────────────────────────────────

test('buildSignature follows TikTok Shop v202309 HMAC-SHA256 formula for POST with body', () => {
  const appSecret = 'sec_abc123';
  const path = '/order/202309/orders/search';
  const queryParams = {
    timestamp: '1700000000',
    app_key: 'key_xyz',
    shop_cipher: 'TTP_CIPHER_1',
    page_size: '50',
    sign: 'must_be_excluded',
    access_token: 'must_also_be_excluded',
  };
  const rawBody = '{"create_time_ge":1699000000}';

  const actual = buildSignature({ appSecret, path, queryParams, rawBody });

  // Lexicographically sorted: app_key, page_size, shop_cipher, timestamp
  const expectedBase =
    appSecret +
    path +
    'app_keykey_xyzpage_size50shop_cipherTTP_CIPHER_1timestamp1700000000' +
    rawBody +
    appSecret;
  const expected = crypto.createHmac('sha256', appSecret).update(expectedBase).digest('hex');

  assert.equal(actual, expected);
});

test('buildSignature omits body for GET requests and skips null/empty params', () => {
  const appSecret = 'sec_999';
  const path = '/authorization/202309/shops';
  const actual = buildSignature({
    appSecret,
    path,
    queryParams: { app_key: 'k1', timestamp: '1700000001', empty: '', missing: undefined },
    rawBody: '',
  });
  const expected = crypto
    .createHmac('sha256', appSecret)
    .update(`${appSecret}${path}app_keyk1timestamp1700000001${appSecret}`)
    .digest('hex');
  assert.equal(actual, expected);
});

test('parseNumericAmount guards "-", empty strings, and { amount } objects', () => {
  assert.equal(parseNumericAmount('150000'), 150000);
  assert.equal(parseNumericAmount({ amount: '175500.50', currency: 'IDR' }), 175500.5);
  assert.equal(parseNumericAmount('-'), 0);
  assert.equal(parseNumericAmount('--'), 0);
  assert.equal(parseNumericAmount(''), 0);
  assert.equal(parseNumericAmount(null), 0);
  assert.equal(parseNumericAmount(undefined), 0);
  assert.equal(parseNumericAmount(Number.NaN), 0);
});

test('computeTokenExpiry handles Unix timestamp seconds vs relative TTL seconds', () => {
  const nowMs = 1_700_000_000_000;
  // TikTok v2 returns access_token_expire_in as Unix epoch seconds
  const fromEpoch = computeTokenExpiry({ access_token_expire_in: 1_700_604_800 }, 24, nowMs);
  assert.equal(fromEpoch.getTime(), 1_700_604_800 * 1000);

  // Relative TTL duration in seconds
  const fromTtl = computeTokenExpiry({ expire_in: 86400 }, 24, nowMs);
  assert.equal(fromTtl.getTime(), nowMs + 86400 * 1000);

  // Missing falls back cleanly
  const fromFallback = computeTokenExpiry({}, 12, nowMs);
  assert.equal(fromFallback.getTime(), nowMs + 12 * 3600 * 1000);
});

test('detectDocumentFormat recognises PDF, ZIP, HTML, and content-type fallback', () => {
  assert.equal(detectDocumentFormat(Buffer.from('%PDF-1.7\n...')), 'pdf');
  assert.equal(detectDocumentFormat(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00])), 'zip');
  assert.equal(detectDocumentFormat(Buffer.from('<!DOCTYPE html><html></html>')), 'html');
  assert.equal(detectDocumentFormat(Buffer.from('raw'), 'application/pdf'), 'pdf');
  assert.equal(detectDocumentFormat(Buffer.from('raw'), 'application/octet-stream'), 'unknown');
});

// ── TiktokService API v2 client behavior ──────────────────────────────────────

test('getAuthUrl builds official services.tiktokshop.com URL and refuses missing config', () => {
  const svc = new TiktokService({
    appKey: '6m3mjagjki06n',
    appSecret: 'secret_val',
    serviceId: '7714667381123286836',
  });
  assert.equal(
    svc.getAuthUrl('state123'),
    'https://services.tiktokshop.com/open/authorize?service_id=7714667381123286836&state=state123'
  );

  const missingServiceId = new TiktokService({
    appKey: '6m3mjagjki06n',
    appSecret: 'secret_val',
    serviceId: '',
  });
  assert.throws(() => missingServiceId.getAuthUrl(), /TIKTOK_SERVICE_ID/);
});

test('getToken & refreshToken use GET on auth.tiktok-shops.com, never retry, and reject code !== 0', async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('/token/get')) {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => JSON.stringify({
          code: 0,
          message: 'Success',
          data: {
            access_token: 'tok_a',
            access_token_expire_in: 1796800000,
            refresh_token: 'ref_a',
            refresh_token_expire_in: 1799000000,
          },
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify({
        code: 105004,
        message: 'Refresh token has expired',
        request_id: 'req_fail_1',
      }),
    };
  };

  const svc = new TiktokService({ appKey: 'k', appSecret: 's', serviceId: '1', fetch: mockFetch });
  const tok = await svc.getToken('code_123');
  assert.equal(tok.access_token, 'tok_a');
  assert.equal(calls[0].opts.method, 'GET');
  assert.match(calls[0].url, /auth\.tiktok-shops\.com\/api\/v2\/token\/get/);
  assert.match(calls[0].url, /grant_type=authorized_code/);

  await assert.rejects(
    () => svc.refreshToken('expired_ref'),
    (err) => err instanceof TikTokApiError && err.code === 105004 && isReconnectError(err.message)
  );
  // Auth endpoints MUST NOT retry (only 2 total calls: 1 getToken + 1 refreshToken)
  assert.equal(calls.length, 2);
});

test('getAuthorizedShops preserves int64 shop IDs as strings and reads shop_cipher', async () => {
  const calls = [];
  const svc = new TiktokService({
    appKey: 'k',
    appSecret: 's',
    fetch: async (url, opts) => {
      calls.push({ url, opts });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          code: 0,
          message: 'Success',
          data: {
            shops: [
              { id: '7495819203847561923', cipher: 'TTP_ABC_123', name: 'Zaneva Official', region: 'ID', seller_type: 'LOCAL' },
            ],
          },
        }),
      };
    },
  });

  const shops = await svc.getAuthorizedShops('access_123');
  assert.equal(shops.length, 1);
  assert.equal(shops[0].id, '7495819203847561923');
  assert.equal(shops[0].cipher, 'TTP_ABC_123');
  assert.equal(calls[0].opts.headers['x-tts-access-token'], 'access_123');
  assert.match(calls[0].url, /\/authorization\/202309\/shops/);
});

test('searchOrders puts page_size/page_token in query params and filters in JSON body', async () => {
  let capturedUrl = '';
  let capturedBody = '';
  const svc = new TiktokService({
    appKey: 'my_key',
    appSecret: 'my_sec',
    fetch: async (url, opts) => {
      capturedUrl = url;
      capturedBody = opts.body;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          code: 0,
          data: { orders: [{ id: '5770001' }], total_count: 1, next_page_token: '' },
        }),
      };
    },
  });

  const res = await svc.searchOrders('tok_1', 'TTP_CIPHER', {
    createTimeGe: 1700000000,
    createTimeLt: 1700100000,
    pageSize: 50,
    pageToken: 'cursor_abc',
  });

  assert.equal(res.orders.length, 1);
  const parsedUrl = new URL(capturedUrl);
  assert.equal(parsedUrl.pathname, '/order/202309/orders/search');
  assert.equal(parsedUrl.searchParams.get('shop_cipher'), 'TTP_CIPHER');
  assert.equal(parsedUrl.searchParams.get('page_size'), '50');
  assert.equal(parsedUrl.searchParams.get('page_token'), 'cursor_abc');

  const bodyObj = JSON.parse(capturedBody);
  assert.equal(bodyObj.create_time_ge, 1700000000);
  assert.equal(bodyObj.create_time_lt, 1700100000);
  assert.equal(bodyObj.page_size, undefined);

  // Verify the computed signature matches the exact query params + rawBody sent
  const queryObj = Object.fromEntries(parsedUrl.searchParams.entries());
  const expectedSign = buildSignature({
    appSecret: 'my_sec',
    path: '/order/202309/orders/search',
    queryParams: queryObj,
    rawBody: capturedBody,
  });
  assert.equal(parsedUrl.searchParams.get('sign'), expectedSign);
});

test('rate-limit code throws TikTokRateLimitError and retries, while non-transient code fails fast', async () => {
  let rateCalls = 0;
  const svcRate = new TiktokService({
    appKey: 'k',
    appSecret: 's',
    fetch: async () => {
      rateCalls++;
      if (rateCalls === 1) {
        return {
          ok: true,
          status: 200,
          headers: new Map([['retry-after', '0.01']]),
          text: async () => JSON.stringify({ code: 36009002, message: 'Rate limit exceeded' }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ code: 0, data: { orders: [] } }),
      };
    },
  });

  const ok = await svcRate.getOrderDetail('tok', 'CIPHER', ['123']);
  assert.deepEqual(ok.orders, []);
  assert.equal(rateCalls, 2);

  // Persistent rate limit surfaces as TikTokRateLimitError
  const svcAlwaysLimited = new TiktokService({
    appKey: 'k',
    appSecret: 's',
    fetch: async () => ({
      ok: false,
      status: 429,
      headers: new Map([['retry-after', '0.001']]),
      text: async () => JSON.stringify({ code: 36009002, message: 'Too many requests' }),
    }),
  });
  await assert.rejects(() => svcAlwaysLimited.getOrderDetail('tok', 'CIPHER', ['1']), TikTokRateLimitError);

  // Business error does NOT retry
  let bizCalls = 0;
  const svcBizErr = new TiktokService({
    appKey: 'k',
    appSecret: 's',
    fetch: async () => {
      bizCalls++;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ code: 21011001, message: 'Package already shipped' }),
      };
    },
  });
  await assert.rejects(() => svcBizErr.shipPackage('tok', 'CIPHER', 'PKG1'), TikTokApiError);
  assert.equal(bizCalls, 1);
});

test('fetchShippingDocument requests SHIPPING_LABEL_AND_PACKING_SLIP by default and returns verified PDF bytes', async () => {
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF');
  const seenUrls = [];
  const svc = new TiktokService({
    appKey: 'k',
    appSecret: 's',
    fetch: async (url) => {
      if (url.includes('/shipping_documents')) {
        seenUrls.push(url);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            code: 0,
            data: { doc_url: 'https://cdn.tiktok.test/label-1.pdf', tracking_number: 'JX123456789' },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/pdf']]),
        arrayBuffer: async () => pdfBytes,
      };
    },
  });

  const doc = await svc.fetchShippingDocument('tok', 'CIPHER', 'PKG_99');
  assert.equal(doc.format, 'pdf');
  assert.equal(doc.documentType, 'SHIPPING_LABEL_AND_PACKING_SLIP');
  assert.equal(doc.trackingNumber, 'JX123456789');
  assert.equal(doc.buffer.toString('latin1'), pdfBytes.toString('latin1'));
  const defaultParams = new URL(seenUrls[0]).searchParams;
  assert.equal(defaultParams.get('document_type'), 'SHIPPING_LABEL_AND_PACKING_SLIP');
  assert.equal(defaultParams.get('document_size'), 'A6');
  assert.equal(defaultParams.get('document_format'), 'PDF');

  const plainDoc = await svc.fetchShippingDocument('tok', 'CIPHER', 'PKG_99', {
    documentType: 'SHIPPING_LABEL',
  });
  assert.equal(plainDoc.documentType, 'SHIPPING_LABEL');
  assert.equal(new URL(seenUrls[1]).searchParams.get('document_type'), 'SHIPPING_LABEL');
});

// ── Order status & package expansion ──────────────────────────────────────────

test('mapTikTokStatus maps all TikTok v202309 order statuses cleanly', () => {
  assert.deepEqual(mapTikTokStatus('UNPAID'), { status: 'UNPAID', logisticsStatus: null });
  assert.deepEqual(mapTikTokStatus('ON_HOLD'), { status: 'READY_TO_SHIP', logisticsStatus: 'LOGISTICS_NOT_START' });
  assert.deepEqual(mapTikTokStatus('AWAITING_SHIPMENT'), { status: 'READY_TO_SHIP', logisticsStatus: 'LOGISTICS_READY' });
  assert.deepEqual(mapTikTokStatus('AWAITING_COLLECTION'), { status: 'PROCESSED', logisticsStatus: 'LOGISTICS_REQUEST_CREATED' });
  assert.deepEqual(mapTikTokStatus('IN_TRANSIT'), { status: 'SHIPPED', logisticsStatus: 'LOGISTICS_PICKUP_DONE' });
  assert.deepEqual(mapTikTokStatus('DELIVERED'), { status: 'TO_CONFIRM_RECEIVE', logisticsStatus: 'LOGISTICS_DELIVERY_DONE' });
  assert.deepEqual(mapTikTokStatus('COMPLETED'), { status: 'COMPLETED', logisticsStatus: 'LOGISTICS_DELIVERY_DONE' });
  assert.deepEqual(mapTikTokStatus('CANCELLED'), { status: 'CANCELLED', logisticsStatus: 'LOGISTICS_REQUEST_CANCELED' });
  assert.deepEqual(
    mapTikTokStatus('AWAITING_SHIPMENT', 'CANCELLATION_REQUEST_PENDING'),
    { status: 'IN_CANCEL', logisticsStatus: null }
  );
});

test('aggregateTikTokLineItems collapses duplicate per-unit entries into summed quantity', () => {
  const aggregated = aggregateTikTokLineItems([
    { id: '1', product_id: '1729001', sku_id: '88001', product_name: 'Zora Cap', sku_name: 'White', seller_sku: 'ZC-WHT', sale_price: '79000' },
    { id: '2', product_id: '1729001', sku_id: '88001', product_name: 'Zora Cap', sku_name: 'White', seller_sku: 'ZC-WHT', sale_price: { amount: '79000', currency: 'IDR' } },
    { id: '3', product_id: '1729001', sku_id: '88002', product_name: 'Zora Cap', sku_name: 'Black', seller_sku: 'ZC-BLK', sale_price: '-' },
  ]);

  assert.equal(aggregated.length, 2);
  assert.equal(aggregated[0].quantity, 2);
  assert.equal(aggregated[0].price, 79000);
  assert.equal(aggregated[0].itemId, '1729001');
  assert.equal(aggregated[0].modelId, '88001');
  assert.equal(aggregated[1].quantity, 1);
  assert.equal(aggregated[1].price, 0);
});

test('expandTikTokOrderToPackages expands split packages and extracts address, SLA, COD, and string IDs', () => {
  const order = {
    id: '577086512123755100',
    status: 'PARTIALLY_SHIPPING',
    create_time: 1733000000,
    rts_sla_time: 1733100000,
    is_cod: true,
    buyer_message: 'Tolong bubble wrap',
    user_id: '900123456789012345',
    shipping_provider: 'J&T Express',
    delivery_option_name: 'Standard Shipping',
    recipient_address: {
      name: 'Siti A.',
      phone_number: '08123456789',
      full_address: 'Jl. Merdeka No. 10',
      postal_code: '40111',
      district_info: [
        { address_level: 'L0', address_name: 'Indonesia' },
        { address_level: 'L1', address_name: 'Jawa Barat' },
        { address_level: 'L2', address_name: 'Kota Bandung' },
      ],
    },
    packages: [{ id: 'PKG_101' }, { id: 'PKG_102' }],
    line_items: [
      {
        id: 'LI_1',
        package_id: 'PKG_101',
        product_id: 'P1',
        sku_id: 'S1',
        product_name: 'Belva Vest',
        sku_name: 'Black',
        sale_price: '120000',
        tracking_number: 'JT999000111',
        shipping_provider_name: 'J&T Express',
        display_status: 'AWAITING_COLLECTION',
      },
      {
        id: 'LI_2',
        package_id: 'PKG_102',
        product_id: 'P2',
        sku_id: 'S2',
        product_name: 'Zora Cap',
        sku_name: 'Cream',
        sale_price: '65000',
        display_status: 'AWAITING_SHIPMENT',
      },
    ],
  };

  const rows = expandTikTokOrderToPackages(order);
  assert.equal(rows.length, 2);

  assert.equal(rows[0].orderId, '577086512123755100');
  assert.equal(rows[0].packageNumber, 'PKG_101');
  assert.equal(rows[0].status, 'PROCESSED');
  assert.equal(rows[0].logisticsStatus, 'LOGISTICS_REQUEST_CREATED');
  assert.equal(rows[0].trackingNumber, 'JT999000111');
  assert.equal(rows[0].buyerProvince, 'Jawa Barat');
  assert.equal(rows[0].buyerCity, 'Kota Bandung');
  assert.equal(rows[0].paymentMethod, 'COD');
  assert.equal(rows[0].buyerNote, 'Tolong bubble wrap');
  assert.equal(rows[0].shipByDate.getTime(), 1733100000 * 1000);

  assert.equal(rows[1].packageNumber, 'PKG_102');
  assert.equal(rows[1].status, 'READY_TO_SHIP');
  assert.equal(rows[1].logisticsStatus, 'LOGISTICS_READY');
  assert.equal(rows[1].trackingNumber, null);
});

// ── Multi-shop pending OAuth store ────────────────────────────────────────────

test('tiktokOAuthPending stores, reads, and consumes grants once', () => {
  const token = savePendingGrant({
    accessToken: 'acc',
    refreshToken: 'ref',
    tokenExpiry: new Date(Date.now() + 60_000),
    shops: [{ id: '1', cipher: 'C1', name: 'Shop 1' }, { id: '2', cipher: 'C2', name: 'Shop 2' }],
  });

  assert.equal(getPendingGrant(token).shops.length, 2);
  const consumed = consumePendingGrant(token);
  assert.equal(consumed.accessToken, 'acc');
  assert.equal(getPendingGrant(token), null);
});

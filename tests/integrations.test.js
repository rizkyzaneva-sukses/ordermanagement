'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  API_KEY_PREFIX,
  generateApiKey,
  hashApiKey,
  validateScopes,
  canAccessStore,
  resolveAllowedStoreIds,
  verifyApiKey,
} = require('../src/services/apiKeys.js');

const {
  extractApiKey,
  createRateLimiter,
  createApiKeyAuthMiddleware,
  requireScope,
} = require('../src/middleware/apiKeyAuth.js');

const {
  channelFromPlatform,
  formatPublicOrder,
} = require('../src/services/publicFormat.js');

const {
  validateWebhookUrl,
  validateWebhookEvents,
  signWebhookPayload,
  verifyWebhookSignature,
  classifyOrderChange,
  endpointMatches,
  deliverById,
} = require('../src/services/outboundWebhooks.js');

const { expandShopeeOrderToPackages } = require('../src/services/syncDirect.js');

// ── API Keys ──────────────────────────────────────────────────────────────────

test('generateApiKey produces op_live_ prefix, deterministic SHA-256 hash, and unique tokens', () => {
  const a = generateApiKey();
  const b = generateApiKey();

  assert.ok(a.rawKey.startsWith(API_KEY_PREFIX));
  assert.equal(a.rawKey.length, API_KEY_PREFIX.length + 48);
  assert.equal(a.keyPrefix, a.rawKey.slice(0, 16));
  assert.equal(a.keyHash, hashApiKey(a.rawKey));
  assert.notEqual(a.rawKey, b.rawKey);
});

test('validateScopes deduplicates valid scopes and rejects empty or unknown scopes', () => {
  assert.deepEqual(
    validateScopes(['orders:read', 'orders:read', 'stores:read']),
    ['orders:read', 'stores:read']
  );
  assert.throws(() => validateScopes([]), /minimal satu/i);
  assert.throws(() => validateScopes(['orders:read', 'admin:godmode']), /tidak dikenali/i);
});

test('store scoping restricts store-bound keys and allows unrestricted keys', () => {
  const scoped = { storeIds: ['store_jyf_1', 'store_jyf_2'] };
  const unrestricted = { storeIds: [] };

  assert.equal(canAccessStore(scoped, 'store_jyf_1'), true);
  assert.equal(canAccessStore(scoped, 'store_zaneva'), false);
  assert.equal(canAccessStore(unrestricted, 'store_zaneva'), true);

  assert.deepEqual(resolveAllowedStoreIds(scoped, null), {
    forbidden: false,
    storeIds: ['store_jyf_1', 'store_jyf_2'],
  });
  assert.deepEqual(resolveAllowedStoreIds(scoped, 'store_jyf_2'), {
    forbidden: false,
    storeIds: ['store_jyf_2'],
  });
  assert.deepEqual(resolveAllowedStoreIds(scoped, 'store_zaneva'), {
    forbidden: true,
    storeIds: [],
  });
  assert.deepEqual(resolveAllowedStoreIds(unrestricted, null), {
    forbidden: false,
    storeIds: null,
  });
});

test('verifyApiKey checks prefix, existence, active flag, and expiry', async () => {
  const { rawKey, keyHash } = generateApiKey();
  let mockRecord = {
    id: 'k1',
    name: 'JYF Key',
    keyPrefix: rawKey.slice(0, 16),
    keyHash,
    scopes: ['orders:read'],
    storeIds: ['s1'],
    isActive: true,
    expiresAt: new Date('2027-01-01T00:00:00Z'),
  };
  const mockDb = {
    apiKey: {
      findUnique: async ({ where }) => (where.keyHash === mockRecord?.keyHash ? mockRecord : null),
    },
  };

  assert.equal((await verifyApiKey('bad_prefix', { prismaClient: mockDb })).ok, false);

  const okRes = await verifyApiKey(rawKey, {
    prismaClient: mockDb,
    now: new Date('2026-12-07T00:00:00Z'),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.apiKey.id, 'k1');

  const expiredRes = await verifyApiKey(rawKey, {
    prismaClient: mockDb,
    now: new Date('2027-02-01T00:00:00Z'),
  });
  assert.equal(expiredRes.ok, false);
  assert.match(expiredRes.error, /expired/i);

  mockRecord = { ...mockRecord, isActive: false };
  const revokedRes = await verifyApiKey(rawKey, {
    prismaClient: mockDb,
    now: new Date('2026-12-07T00:00:00Z'),
  });
  assert.equal(revokedRes.ok, false);
  assert.match(revokedRes.error, /revoked|disabled/i);
});

// ── Middleware & Rate Limiter ─────────────────────────────────────────────────

test('extractApiKey supports X-API-Key and Bearer op_live_, ignoring JWT Bearer tokens', () => {
  assert.equal(extractApiKey({ headers: { 'x-api-key': 'op_live_abc' } }), 'op_live_abc');
  assert.equal(extractApiKey({ headers: { authorization: 'Bearer op_live_xyz' } }), 'op_live_xyz');
  assert.equal(extractApiKey({ headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.foo.bar' } }), null);
});

test('sliding-window rate limiter enforces ceiling and recovers after window expires', () => {
  const limiter = createRateLimiter({ limit: 2, windowMs: 1000 });
  assert.equal(limiter.check('k1', 1000).allowed, true);
  assert.equal(limiter.check('k1', 1100).allowed, true);
  const blocked = limiter.check('k1', 1200);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.ok(blocked.retryAfterSec >= 1);

  assert.equal(limiter.check('k1', 2100).allowed, true);
});

test('apiKeyAuth middleware + requireScope enforces auth, rate limit, and scope', async () => {
  const { rawKey } = generateApiKey();
  const limiter = createRateLimiter({ limit: 2, windowMs: 60_000 });
  const mw = createApiKeyAuthMiddleware({
    limiter,
    onUsage: () => {},
    verify: async (k) => (k === rawKey
      ? { ok: true, apiKey: { id: 'k1', name: 'JYF', scopes: ['orders:read'], storeIds: [] } }
      : { ok: false, status: 401, error: 'Invalid API key' }),
  });

  function mockRes() {
    const res = {
      statusCode: 200,
      headers: {},
      body: null,
      setHeader(k, v) { this.headers[k] = v; },
      status(code) { this.statusCode = code; return this; },
      json(b) { this.body = b; return this; },
    };
    return res;
  }

  // Missing header -> 401
  const r1 = mockRes();
  await mw({ headers: {} }, r1, () => assert.fail('should not call next'));
  assert.equal(r1.statusCode, 401);

  // Valid key + allowed scope -> passes
  const req2 = { headers: { 'x-api-key': rawKey } };
  const r2 = mockRes();
  let passed = false;
  await mw(req2, r2, () => { passed = true; });
  assert.equal(passed, true);
  assert.equal(req2.apiKey.id, 'k1');
  assert.equal(req2.user.email, 'apikey:JYF');

  let scopeOk = false;
  requireScope('orders:read')(req2, r2, () => { scopeOk = true; });
  assert.equal(scopeOk, true);

  const rScopeFail = mockRes();
  requireScope('stock:write')(req2, rScopeFail, () => assert.fail('should fail scope'));
  assert.equal(rScopeFail.statusCode, 403);

  // 2nd valid call passes, 3rd triggers 429
  await mw({ headers: { 'x-api-key': rawKey } }, mockRes(), () => {});
  const r429 = mockRes();
  await mw({ headers: { 'x-api-key': rawKey } }, r429, () => assert.fail('should rate limit'));
  assert.equal(r429.statusCode, 429);
});

// ── Shopee Enrichment & Public Order Formatting ───────────────────────────────

test('expandShopeeOrderToPackages preserves model_sku, model_name, and buyer_username', () => {
  const rows = expandShopeeOrderToPackages({
    order_sn: '261207SHP001',
    order_status: 'READY_TO_SHIP',
    buyer_username: 'rina_shoelover',
    buyer_user_id: 123456,
    create_time: 1796600000,
    shipping_carrier: 'SPX Standard',
    recipient_address: { name: 'Rina', city: 'Bandung', state: 'Jawa Barat', phone: '081234' },
    item_list: [
      {
        item_id: 9001,
        model_id: 4001,
        item_name: 'JYF Ardea Sneakers',
        model_name: 'Hitam, 39',
        model_sku: 'JYF-ARD-BLK-39',
        item_sku: 'JYF-ARD',
        model_quantity_purchased: 2,
        model_discounted_price: 185000,
      },
    ],
    package_list: [],
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].buyerUsername, 'rina_shoelover');
  assert.equal(rows[0].items[0].sku, 'JYF-ARD-BLK-39');
  assert.equal(rows[0].items[0].variant, 'Hitam, 39');
});

test('formatPublicOrder normalizes fields and resolves fallback SKU/masterSku from listing lookup', () => {
  const lookup = new Map([
    ['store_1::9001::4001', { sku: 'JYF-ARD-BLK-39', masterSku: 'M-JYF-ARD-39', modelName: 'Hitam, 39' }],
  ]);

  const formatted = formatPublicOrder(
    {
      id: 'ord_row_1',
      orderId: '261207SHP001',
      storeId: 'store_1',
      packageNumber: 'PKG-1',
      buyerName: 'Rina',
      buyerUsername: 'rina_shoelover',
      buyerAddress: 'Jl. Dago 1',
      buyerCity: 'Bandung',
      buyerProvince: 'Jawa Barat',
      shippingCourier: 'SPX Standard',
      shippingService: 'REG',
      trackingNumber: 'SPXID999',
      status: 'CANCELLED',
      cancelReason: 'BUYER_REQUEST',
      orderDate: new Date('2026-12-07T04:00:00Z'),
      createdAt: new Date('2026-12-07T04:01:00Z'),
      updatedAt: new Date('2026-12-07T05:00:00Z'),
      // Older Shopee order without inline sku/variant
      items: JSON.stringify([{ name: 'JYF Ardea', quantity: 2, price: 185000, itemId: 9001, modelId: 4001 }]),
    },
    { id: 'store_1', name: 'JYF Shopee', platform: 'SHOPEE', shopId: '777' },
    lookup
  );

  assert.equal(channelFromPlatform('SHOPEE'), 'Shopee');
  assert.equal(channelFromPlatform('TIKTOK'), 'TikTok');
  assert.equal(formatted.channel, 'Shopee');
  assert.equal(formatted.isCancelled, true);
  assert.equal(formatted.buyer.username, 'rina_shoelover');
  assert.equal(formatted.items[0].sku, 'JYF-ARD-BLK-39');
  assert.equal(formatted.items[0].masterSku, 'M-JYF-ARD-39');
  assert.equal(formatted.items[0].variant, 'Hitam, 39');
  assert.equal(formatted.items[0].subtotal, 370000);
  assert.equal(formatted.totalQty, 2);
  assert.equal(formatted.totalAmount, 370000);
});

// ── Outbound Webhooks ─────────────────────────────────────────────────────────

test('validateWebhookUrl allows https/http and blocks unsafe schemes and metadata hosts', () => {
  assert.equal(
    validateWebhookUrl('https://jyf.example.com/api/integrations/orderpro/webhook'),
    'https://jyf.example.com/api/integrations/orderpro/webhook'
  );
  assert.equal(
    validateWebhookUrl('http://jyf-ops:3000/api/integrations/orderpro/webhook'),
    'http://jyf-ops:3000/api/integrations/orderpro/webhook'
  );
  assert.throws(() => validateWebhookUrl('file:///etc/passwd'), /http/i);
  assert.throws(() => validateWebhookUrl('http://169.254.169.254/latest/meta-data/'), /keamanan/i);
  assert.throws(() => validateWebhookUrl('http://metadata.google.internal/computeMetadata'), /keamanan/i);
  assert.throws(() => validateWebhookEvents([]), /minimal satu/i);
  assert.throws(() => validateWebhookEvents(['order.unknown']), /tidak dikenali/i);
});

test('HMAC-SHA256 webhook signature verifies valid payloads and rejects tampering or replay', () => {
  const secret = 'whsec_test_secret_123456';
  const rawBody = JSON.stringify({ id: 'evt_1', event: 'order.created' });
  const ts = '1796600000';
  const sig = signWebhookPayload(secret, ts, rawBody);

  assert.ok(sig.startsWith('sha256='));
  assert.deepEqual(
    verifyWebhookSignature(secret, ts, rawBody, sig, { nowSec: 1796600050 }),
    { ok: true }
  );

  // Tampered body
  assert.equal(
    verifyWebhookSignature(secret, ts, rawBody + ' ', sig, { nowSec: 1796600050 }).ok,
    false
  );
  // Wrong secret
  assert.equal(
    verifyWebhookSignature('whsec_wrong', ts, rawBody, sig, { nowSec: 1796600050 }).ok,
    false
  );
  // Replay outside 5-minute window
  assert.equal(
    verifyWebhookSignature(secret, ts, rawBody, sig, { nowSec: 1796601000, maxAgeSec: 300 }).ok,
    false
  );
});

test('classifyOrderChange distinguishes created, cancelled, shipped, updated, and no-op', () => {
  const base = {
    status: 'READY_TO_SHIP',
    logisticsStatus: 'LOGISTICS_READY',
    trackingNumber: null,
    shippingCourier: 'SPX',
    buyerName: 'Budi',
    buyerUsername: 'budi1',
    cancelReason: null,
    shipByDate: new Date('2026-12-09T00:00:00Z'),
    items: '[]',
  };

  assert.equal(classifyOrderChange(null, base), 'order.created');
  assert.equal(classifyOrderChange(base, { ...base }), null);
  assert.equal(classifyOrderChange(base, { ...base, trackingNumber: 'SPX123' }), 'order.updated');
  assert.equal(classifyOrderChange(base, { ...base, status: 'SHIPPED' }), 'order.shipped');
  assert.equal(classifyOrderChange(base, { ...base, status: 'CANCELLED' }), 'order.cancelled');
});

test('endpointMatches filters by active flag, event list, and store scope', () => {
  const ep = {
    isActive: true,
    events: ['order.created', 'order.cancelled'],
    storeIds: ['store_jyf'],
  };
  assert.equal(endpointMatches(ep, 'order.created', 'store_jyf'), true);
  assert.equal(endpointMatches(ep, 'order.created', 'store_zaneva'), false);
  assert.equal(endpointMatches(ep, 'order.shipped', 'store_jyf'), false);
  assert.equal(endpointMatches({ ...ep, isActive: false }, 'order.created', 'store_jyf'), false);
  assert.equal(endpointMatches({ ...ep, storeIds: [] }, 'order.created', 'store_zaneva'), true);
});

test('deliverById sends signed headers and records SUCCESS / FAILED outcomes', async () => {
  const captured = [];
  let updatedDelivery = null;
  let updatedEndpoint = null;

  const mockDb = {
    webhookDelivery: {
      findUnique: async () => ({
        id: 'del_1',
        event: 'order.created',
        eventId: 'evt_abc',
        payload: { id: 'evt_abc', event: 'order.created', data: { orderId: 'ORD-1' } },
        attempts: 0,
        deliveredAt: null,
        endpoint: {
          id: 'ep_1',
          url: 'https://jyf.example.com/api/integrations/orderpro/webhook',
          secret: 'whsec_plain_test_secret',
          isActive: true,
        },
      }),
      update: async ({ data }) => { updatedDelivery = data; return data; },
    },
    webhookEndpoint: {
      update: async ({ data }) => { updatedEndpoint = data; return data; },
    },
  };

  const okRes = await deliverById('del_1', {
    db: mockDb,
    fetchFn: async (url, init) => {
      captured.push({ url, init });
      return { status: 200, text: async () => '{"ok":true}' };
    },
  });

  assert.equal(okRes.ok, true);
  assert.equal(okRes.httpStatus, 200);
  assert.equal(updatedDelivery.status, 'SUCCESS');
  assert.equal(updatedEndpoint.consecutiveFailures, 0);

  const reqHeaders = captured[0].init.headers;
  assert.equal(reqHeaders['X-OrderPro-Event'], 'order.created');
  assert.equal(reqHeaders['X-OrderPro-Delivery'], 'evt_abc');
  const verified = verifyWebhookSignature(
    'whsec_plain_test_secret',
    reqHeaders['X-OrderPro-Timestamp'],
    captured[0].init.body,
    reqHeaders['X-OrderPro-Signature']
  );
  assert.deepEqual(verified, { ok: true });

  // Non-2xx with throwOnFail=true throws for BullMQ retry
  await assert.rejects(
    () => deliverById('del_1', {
      db: mockDb,
      throwOnFail: true,
      fetchFn: async () => ({ status: 503, text: async () => 'Service unavailable' }),
    }),
    /503/
  );
  assert.equal(updatedDelivery.status, 'FAILED');
});

'use strict';

/**
 * publicV1.js — External Public REST API (`/api/v1/*`) authenticated via API Key.
 *
 * Designed for downstream systems (e.g. JYF Operational App) to pull stores,
 * orders (with SKU, variation, tracking number, buyer, and status), products,
 * and optionally send write commands (trigger sync, arrange shipment, refresh
 * tracking, update & push master stock) — strictly enforced by per-key scopes
 * and per-key store restrictions (`storeIds`).
 */

const express = require('express');
const router = express.Router();
const prisma = require('../prisma/client.js');
const { authenticateApiKey, requireScope, requireAnyScope } = require('../middleware/apiKeyAuth.js');
const {
  API_SCOPES,
  canAccessStore,
  resolveAllowedStoreIds,
} = require('../services/apiKeys.js');
const {
  API_VERSION,
  formatPublicStore,
  formatPublicOrder,
  buildListingSkuLookup,
} = require('../services/publicFormat.js');
const {
  WEBHOOK_EVENTS,
  emitStockUpdated,
} = require('../services/outboundWebhooks.js');
const fulfillmentService = require('../services/fulfillment.js');
const { syncStore } = require('../services/syncDirect.js');
const { pushMasterStock } = require('../services/stockPush.js');
const { syncQueue, hasQueueWorkers } = require('../services/queue.js');
const tiktokService = require('../services/tiktok.js');
const {
  parseDecimalString,
  decimalToScaledBigInt,
  scaledBigIntToDecimal,
  toWibDateString,
  isValidYmd,
  addDaysYmd,
  diffDaysYmd,
  wibDateRangeToUtc,
  aggregateOrdersToShopDaily,
} = require('../services/tiktokAnalyticsSync.js');

const MAX_LIMIT = 200;
const ANALYTICS_MAX_RANGE_DAYS = 366;
const ANALYTICS_DEFAULT_LIMIT = 50;
const ANALYTICS_MAX_LIMIT = 100;

/** Encode/decode opaque base64 cursor for analytics list pagination. */
function encodeCursor(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function decodeCursor(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Parse and validate `from` / `to` (`YYYY-MM-DD` WIB) query parameters. */
function parseAnalyticsDateRange(query = {}) {
  const todayWib = toWibDateString(new Date());
  const to = query.to ? String(query.to).trim() : todayWib;
  const from = query.from ? String(query.from).trim() : addDaysYmd(to, -29);

  if (!isValidYmd(from) || !isValidYmd(to)) {
    return { error: 'Parameter "from" dan "to" harus berformat YYYY-MM-DD (tanggal kalender WIB)' };
  }
  if (from > to) {
    return { error: 'Parameter "from" tidak boleh lebih besar dari "to"' };
  }
  const span = diffDaysYmd(from, to) + 1;
  if (span > ANALYTICS_MAX_RANGE_DAYS) {
    return { error: `Rentang tanggal maksimal ${ANALYTICS_MAX_RANGE_DAYS} hari` };
  }
  return { from, to, span };
}

/** Format Decimal or nullable Decimal from Prisma to string with fixed decimals. */
function fmtMoney(val) {
  return parseDecimalString(val, 2);
}

function fmtRate(val) {
  return parseDecimalString(val, 6);
}

/**
 * Build a minimal OpenAPI 3.0 document describing `/api/v1/*`.
 * Accessible without an API key so developers/tools can inspect the schema.
 */
router.get('/openapi.json', (req, res) => {
  const baseUrl = `${req.protocol}://${req.get('host')}/api/v1`;
  res.json({
    openapi: '3.0.3',
    info: {
      title: 'OrderPro Public API',
      version: API_VERSION,
      description: 'Public REST API & signed outbound webhooks for integrating OrderPro (Shopee & TikTok Shop) with external ERP/warehouse apps.',
    },
    servers: [{ url: baseUrl }],
    components: {
      securitySchemes: {
        ApiKeyHeader: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
        BearerApiKey: { type: 'http', scheme: 'bearer' },
      },
    },
    security: [{ ApiKeyHeader: [] }, { BearerApiKey: [] }],
    paths: {
      '/meta': { get: { summary: 'Test API key, inspect scopes and allowed stores' } },
      '/stores': { get: { summary: 'List authorized stores with TikTok account & analytics scope status (scope: stores:read or analytics:read)' } },
      '/analytics/shop-daily': {
        get: {
          summary: 'Daily shop sales & GMV breakdown in WIB calendar days (scope: analytics:read). Falls back to orders table with source="orders" when Analytics scope is missing.',
          parameters: [
            { name: 'store_id', in: 'query', schema: { type: 'string' } },
            { name: 'from', in: 'query', schema: { type: 'string', format: 'date', description: 'YYYY-MM-DD (WIB, inclusive)' } },
            { name: 'to', in: 'query', schema: { type: 'string', format: 'date', description: 'YYYY-MM-DD (WIB, inclusive)' } },
          ],
        },
      },
      '/analytics/videos': {
        get: {
          summary: 'Per-video TikTok Shop GMV, orders, units, views, and CTR with cursor pagination (scope: analytics:read). Returns 409 analytics_scope_missing if shop has not granted Analytics scope.',
          parameters: [
            { name: 'store_id', in: 'query', schema: { type: 'string' } },
            { name: 'from', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'granularity', in: 'query', schema: { type: 'string', enum: ['range', 'daily'], default: 'range' } },
            { name: 'cursor', in: 'query', schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 50, maximum: 100 } },
          ],
        },
      },
      '/analytics/lives': {
        get: {
          summary: 'Per-LIVE TikTok Shop session GMV, orders, units, and viewers with cursor pagination (scope: analytics:read). Returns 409 analytics_scope_missing if shop has not granted Analytics scope.',
          parameters: [
            { name: 'store_id', in: 'query', schema: { type: 'string' } },
            { name: 'from', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'cursor', in: 'query', schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 50, maximum: 100 } },
          ],
        },
      },
      '/orders': {
        get: {
          summary: 'List orders with pagination and incremental updatedSince filter (scope: orders:read)',
          parameters: [
            { name: 'storeId', in: 'query', schema: { type: 'string' } },
            { name: 'platform', in: 'query', schema: { type: 'string', enum: ['SHOPEE', 'TIKTOK'] } },
            { name: 'status', in: 'query', schema: { type: 'string', description: 'Comma-separated statuses' } },
            { name: 'orderId', in: 'query', schema: { type: 'string' } },
            { name: 'search', in: 'query', schema: { type: 'string' } },
            { name: 'dateFrom', in: 'query', schema: { type: 'string', format: 'date-time' } },
            { name: 'dateTo', in: 'query', schema: { type: 'string', format: 'date-time' } },
            { name: 'updatedSince', in: 'query', schema: { type: 'string', format: 'date-time' } },
            { name: 'sort', in: 'query', schema: { type: 'string', enum: ['newest', 'oldest', 'updated_asc', 'updated_desc'] } },
            { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 50, maximum: MAX_LIMIT } },
          ],
        },
      },
      '/orders/{id}': { get: { summary: 'Get order by internal id or marketplace orderId (scope: orders:read)' } },
      '/orders/{id}/sync': { post: { summary: 'Re-sync one order live from Shopee/TikTok (scope: orders:write)' } },
      '/orders/{id}/ship': { post: { summary: 'Arrange shipment for one order (scope: orders:write)' } },
      '/orders/{id}/refresh-tracking': { post: { summary: 'Fetch latest tracking number from marketplace (scope: orders:write)' } },
      '/sync': { post: { summary: 'Trigger store order sync (scope: sync:write)' } },
      '/products': { get: { summary: 'List master products, stock, and bound listings (scope: products:read)' } },
      '/products/{sku}/stock': { patch: { summary: 'Update master stock and optionally push to marketplace (scope: stock:write)' } },
    },
    'x-scopes': API_SCOPES,
    'x-webhook-events': WEBHOOK_EVENTS,
  });
});

// All remaining `/api/v1/*` endpoints require a valid API key.
router.use(authenticateApiKey);

/**
 * Helper: look up an order row by internal `id` OR marketplace `orderId`,
 * enforcing the API key's store restriction.
 */
async function findAuthorizedOrderRow(apiKey, idOrOrderId, storeIdHint = null) {
  const key = String(idOrOrderId || '').trim();
  if (!key) return { row: null, forbidden: false };

  let row = await prisma.order.findUnique({
    where: { id: key },
    include: { store: true },
  });

  if (!row) {
    const allowed = resolveAllowedStoreIds(apiKey, storeIdHint);
    if (allowed.forbidden) return { row: null, forbidden: true };
    const where = { orderId: key };
    if (allowed.storeIds) where.storeId = { in: allowed.storeIds };
    row = await prisma.order.findFirst({
      where,
      include: { store: true },
      orderBy: { updatedAt: 'desc' },
    });
  }

  if (!row) return { row: null, forbidden: false };
  if (!canAccessStore(apiKey, row.storeId)) return { row: null, forbidden: true };
  return { row, forbidden: false };
}

/**
 * GET /api/v1/meta
 * Handshake / "Test Connection" endpoint for downstream apps (e.g. JYF Settings).
 */
router.get('/meta', async (req, res) => {
  try {
    const allowed = resolveAllowedStoreIds(req.apiKey, null);
    const where = { isActive: true };
    if (allowed.storeIds) where.id = { in: allowed.storeIds };

    const stores = await prisma.store.findMany({
      where,
      orderBy: { name: 'asc' },
    });

    res.json({
      success: true,
      data: {
        apiVersion: API_VERSION,
        serverTime: new Date().toISOString(),
        key: {
          id: req.apiKey.id,
          name: req.apiKey.name,
          prefix: req.apiKey.keyPrefix,
          scopes: req.apiKey.scopes,
          restrictedToStores: req.apiKey.storeIds.length > 0,
        },
        stores: stores.map(formatPublicStore),
      },
    });
  } catch (err) {
    console.error('[publicV1] GET /meta error:', err);
    res.status(500).json({ success: false, error: 'Failed to load API metadata' });
  }
});

/**
 * GET /api/v1/stores
 * Accessible with either `stores:read` or `analytics:read`.
 */
router.get('/stores', requireAnyScope('stores:read', 'analytics:read'), async (req, res) => {
  try {
    const requestedStoreId = req.query.store_id || req.query.storeId;
    const allowed = resolveAllowedStoreIds(req.apiKey, requestedStoreId);
    if (allowed.forbidden) {
      return res.status(403).json({ success: false, error: 'API key does not have access to this store' });
    }

    const where = {};
    if (allowed.storeIds) where.id = { in: allowed.storeIds };
    if (req.query.platform) where.platform = String(req.query.platform).toUpperCase();
    if (req.query.includeInactive !== 'true') where.isActive = true;

    const stores = await prisma.store.findMany({
      where,
      orderBy: { name: 'asc' },
    });

    res.json({
      success: true,
      data: {
        stores: stores.map(formatPublicStore),
        total: stores.length,
        serverTime: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('[publicV1] GET /stores error:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch stores' });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// Analytics Read-Only Endpoints (scope: analytics:read, ZERO buyer PII)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/analytics/shop-daily?store_id=&from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Returns daily shop sales per WIB calendar date.
 * - Uses TikTok Shop Analytics (`source: "analytics"`) when the store is TikTok
 *   and has granted `data.shop_analytics.public.read` (with synced rows).
 * - Falls back automatically to OrderPro's `orders` table (`source: "orders"`)
 *   when Analytics scope is missing or for Shopee stores.
 */
router.get('/analytics/shop-daily', requireScope('analytics:read'), async (req, res) => {
  try {
    const requestedStoreId = req.query.store_id || req.query.storeId;
    const allowed = resolveAllowedStoreIds(req.apiKey, requestedStoreId);
    if (allowed.forbidden) {
      return res.status(403).json({ success: false, error: 'API key does not have access to this store' });
    }

    const range = parseAnalyticsDateRange(req.query);
    if (range.error) {
      return res.status(400).json({ success: false, error: range.error });
    }

    const storeWhere = { isActive: true };
    if (allowed.storeIds) storeWhere.id = { in: allowed.storeIds };
    const stores = await prisma.store.findMany({ where: storeWhere, orderBy: { name: 'asc' } });

    if (requestedStoreId && stores.length === 0) {
      return res.status(404).json({ success: false, error: 'Store not found' });
    }

    const utcBounds = wibDateRangeToUtc(range.from, range.to);
    const allRows = [];
    const storesMeta = [];
    let latestUpdatedAt = null;

    for (const store of stores) {
      const canUseTikTokAnalytics =
        store.platform === 'TIKTOK' && store.analyticsScopeStatus === 'GRANTED';

      let analyticsRows = [];
      if (canUseTikTokAnalytics) {
        analyticsRows = await prisma.tikTokShopDailyAnalytics.findMany({
          where: {
            storeId: store.id,
            statDate: { gte: range.from, lte: range.to },
          },
          orderBy: { statDate: 'asc' },
        });
      }

      if (analyticsRows.length > 0) {
        for (const r of analyticsRows) {
          const updIso = (r.updatedAt || r.syncedAt).toISOString();
          if (!latestUpdatedAt || updIso > latestUpdatedAt) latestUpdatedAt = updIso;
          allRows.push({
            store_id: store.id,
            store_name: store.name,
            platform: store.platform,
            date: r.statDate,
            source: 'analytics',
            currency: r.currency || 'IDR',
            gmv: fmtMoney(r.gmv) || '0.00',
            orders: r.orders,
            sku_orders: r.skuOrders,
            units: r.units,
            buyers: r.buyers,
            gmv_video: fmtMoney(r.gmvVideo),
            gmv_live: fmtMoney(r.gmvLive),
            gmv_product_card: fmtMoney(r.gmvProductCard),
            gross_revenue: fmtMoney(r.grossRevenue),
            refund_amount: fmtMoney(r.refundAmount),
            page_views: r.pageViews,
            visitors: r.visitors,
            conversion_rate: fmtRate(r.conversionRate),
            updated_at: updIso,
          });
        }
        storesMeta.push({
          store_id: store.id,
          store_name: store.name,
          platform: store.platform,
          source: 'analytics',
          analytics_scope_status: store.analyticsScopeStatus,
          latest_available_date: store.analyticsLatestDate || null,
        });
      } else {
        // Fallback: compute from OrderPro's orders table (zero buyer PII selected)
        const orderRows = await prisma.order.findMany({
          where: {
            storeId: store.id,
            orderDate: utcBounds,
            status: { notIn: ['CANCELLED', 'UNPAID'] },
          },
          select: {
            orderId: true,
            buyerUserId: true,
            status: true,
            items: true,
            orderDate: true,
            updatedAt: true,
          },
        });

        const fallbackDays = aggregateOrdersToShopDaily(store, orderRows);
        for (const d of fallbackDays) {
          if (!latestUpdatedAt || d.updated_at > latestUpdatedAt) latestUpdatedAt = d.updated_at;
          allRows.push(d);
        }

        storesMeta.push({
          store_id: store.id,
          store_name: store.name,
          platform: store.platform,
          source: 'orders',
          analytics_scope_status: store.platform === 'TIKTOK' ? (store.analyticsScopeStatus || 'UNKNOWN') : 'NOT_APPLICABLE',
          fallback_reason: store.platform === 'TIKTOK'
            ? (store.analyticsScopeStatus === 'GRANTED'
                ? 'Belum ada data analitik tersinkron untuk rentang ini'
                : `Cakupan ${tiktokService.ANALYTICS_SCOPE_KEY} belum diberikan oleh toko ini`)
            : 'Toko Shopee memakai agregasi tabel orders',
        });
      }
    }

    res.json({
      success: true,
      data: {
        range: { from: range.from, to: range.to, timezone: 'Asia/Jakarta' },
        currency: 'IDR',
        rows: allRows,
        stores: storesMeta,
        metric_definitions: {
          analytics_gmv: 'TikTok Shop Analytics GMV: total nilai bayar order pada tanggal WIB tersebut, TERMASUK order yang dibatalkan & direfund (definisi resmi TikTok Shop API 202509).',
          orders_gmv: 'Fallback OrderPro (`source: "orders"`): total `sum(price * quantity)` item dari order terbayar yang TIDAK berstatus CANCELLED atau UNPAID (IN_CANCEL masih ikut). price = harga item setelah diskon penjual; ongkir & voucher platform tidak termasuk. Tanggal = waktu order dibuat (WIB).',
        },
        updated_at: latestUpdatedAt || new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('[publicV1] GET /analytics/shop-daily error:', err);
    res.status(500).json({ success: false, error: 'Failed to load shop daily analytics' });
  }
});

/**
 * Helper for `/analytics/videos` and `/analytics/lives`: resolve target TikTok stores
 * and fail loudly with HTTP 409 `analytics_scope_missing` if Analytics scope was not granted.
 */
async function resolveTikTokAnalyticsStores(apiKey, requestedStoreId, checkHasRowsFn) {
  const allowed = resolveAllowedStoreIds(apiKey, requestedStoreId);
  if (allowed.forbidden) {
    return { status: 403, body: { success: false, error: 'API key does not have access to this store' } };
  }

  const where = { isActive: true, platform: 'TIKTOK' };
  if (allowed.storeIds) where.id = { in: allowed.storeIds };

  const stores = await prisma.store.findMany({ where, orderBy: { name: 'asc' } });
  if (requestedStoreId) {
    if (stores.length === 0) {
      const anyStore = await prisma.store.findUnique({ where: { id: String(requestedStoreId) }, select: { platform: true } });
      if (anyStore && anyStore.platform !== 'TIKTOK') {
        return {
          status: 400,
          body: {
            success: false,
            code: 'unsupported_platform',
            error: 'Endpoint analitik video/LIVE hanya tersedia untuk toko TikTok Shop',
          },
        };
      }
      return { status: 404, body: { success: false, error: 'TikTok store not found' } };
    }
  } else if (stores.length === 0) {
    return { status: 200, stores: [] };
  }

  const missingStores = [];
  for (const s of stores) {
    if (s.analyticsScopeStatus !== 'GRANTED') {
      const hasData = await checkHasRowsFn(s.id);
      if (!hasData) missingStores.push(s);
    }
  }

  if (missingStores.length > 0 && (requestedStoreId || missingStores.length === stores.length)) {
    return {
      status: 409,
      body: {
        success: false,
        code: 'analytics_scope_missing',
        error: `Cakupan TikTok Shop Analytics (${tiktokService.ANALYTICS_SCOPE_KEY}) belum diberikan oleh toko: ${missingStores.map((s) => s.name).join(', ')}. Aktifkan cakupan di Partner Center lalu otorisasi ulang toko di Kelola Toko.`,
        required_scope: tiktokService.ANALYTICS_SCOPE_KEY,
        missing_store_ids: missingStores.map((s) => s.id),
      },
    };
  }

  const eligible = stores.filter((s) => !missingStores.some((m) => m.id === s.id));
  return { status: 200, stores: eligible, missingStores };
}

/**
 * GET /api/v1/analytics/videos?store_id=&from=YYYY-MM-DD&to=YYYY-MM-DD&cursor=&limit=&granularity=
 */
router.get('/analytics/videos', requireScope('analytics:read'), async (req, res) => {
  try {
    const requestedStoreId = req.query.store_id || req.query.storeId;
    const range = parseAnalyticsDateRange(req.query);
    if (range.error) {
      return res.status(400).json({ success: false, error: range.error });
    }

    const limit = Math.min(ANALYTICS_MAX_LIMIT, Math.max(1, parseInt(req.query.limit, 10) || ANALYTICS_DEFAULT_LIMIT));
    const granularity = req.query.granularity === 'daily' ? 'daily' : 'range';
    const cursorObj = decodeCursor(req.query.cursor);
    const offset = cursorObj && Number.isInteger(cursorObj.offset) && cursorObj.offset >= 0 ? cursorObj.offset : 0;

    const resolved = await resolveTikTokAnalyticsStores(
      req.apiKey,
      requestedStoreId,
      async (storeId) => (await prisma.tikTokVideoDailyAnalytics.count({ where: { storeId } })) > 0
    );
    if (resolved.status !== 200) {
      return res.status(resolved.status).json(resolved.body);
    }

    const stores = resolved.stores;
    if (stores.length === 0) {
      return res.json({
        success: true,
        data: {
          range: { from: range.from, to: range.to, timezone: 'Asia/Jakarta' },
          granularity,
          currency: 'IDR',
          videos: [],
          pagination: { limit, next_cursor: null, has_more: false, total: 0 },
          updated_at: new Date().toISOString(),
        },
      });
    }

    const storeById = new Map(stores.map((s) => [s.id, s]));
    const storeIds = stores.map((s) => s.id);

    if (granularity === 'daily') {
      const where = {
        storeId: { in: storeIds },
        statDate: { gte: range.from, lte: range.to },
      };
      const [rows, total] = await Promise.all([
        prisma.tikTokVideoDailyAnalytics.findMany({
          where,
          orderBy: [{ statDate: 'desc' }, { gmv: 'desc' }, { videoId: 'asc' }],
          skip: offset,
          take: limit + 1,
        }),
        prisma.tikTokVideoDailyAnalytics.count({ where }),
      ]);

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      let latestUpdatedAt = null;

      const videos = pageRows.map((r) => {
        const updIso = (r.updatedAt || r.syncedAt).toISOString();
        if (!latestUpdatedAt || updIso > latestUpdatedAt) latestUpdatedAt = updIso;
        return {
          store_id: r.storeId,
          store_name: storeById.get(r.storeId)?.name || null,
          date: r.statDate,
          video_id: r.videoId,
          tiktok_username: r.tiktokUsername || null,
          tiktok_account_id: null,
          account_type: r.accountType || null,
          title: r.title || null,
          posted_at: r.postedAt ? r.postedAt.toISOString() : null,
          duration_sec: r.durationSec,
          currency: r.currency || 'IDR',
          gmv: fmtMoney(r.gmv) || '0.00',
          gpm: fmtMoney(r.gpm),
          orders: r.orders,
          units: r.units,
          buyers: r.buyers,
          views: r.views,
          click_through_rate: fmtRate(r.clickThroughRate),
          products: Array.isArray(r.productsJson) ? r.productsJson : [],
          updated_at: updIso,
        };
      });

      return res.json({
        success: true,
        data: {
          range: { from: range.from, to: range.to, timezone: 'Asia/Jakarta' },
          granularity: 'daily',
          currency: 'IDR',
          videos,
          pagination: {
            limit,
            next_cursor: hasMore ? encodeCursor({ offset: offset + limit }) : null,
            has_more: hasMore,
            total,
          },
          updated_at: latestUpdatedAt || new Date().toISOString(),
        },
      });
    }

    // Default `granularity=range`: aggregate daily slices per (storeId, videoId)
    const rawRows = await prisma.tikTokVideoDailyAnalytics.findMany({
      where: {
        storeId: { in: storeIds },
        statDate: { gte: range.from, lte: range.to },
      },
      orderBy: [{ statDate: 'asc' }, { videoId: 'asc' }],
    });

    const grouped = new Map();
    let latestUpdatedAt = null;

    for (const r of rawRows) {
      const key = `${r.storeId}::${r.videoId}`;
      const updIso = (r.updatedAt || r.syncedAt).toISOString();
      if (!latestUpdatedAt || updIso > latestUpdatedAt) latestUpdatedAt = updIso;

      if (!grouped.has(key)) {
        grouped.set(key, {
          store_id: r.storeId,
          store_name: storeById.get(r.storeId)?.name || null,
          video_id: r.videoId,
          tiktok_username: r.tiktokUsername || null,
          tiktok_account_id: null,
          account_type: r.accountType || null,
          title: r.title || null,
          posted_at: r.postedAt ? r.postedAt.toISOString() : null,
          duration_sec: r.durationSec,
          currency: r.currency || 'IDR',
          gmvCents: 0n,
          orders: 0,
          units: 0,
          buyersSum: 0,
          views: 0,
          ctrWeightedSum: 0,
          ctrWeightViews: 0,
          latestCtr: null,
          products: Array.isArray(r.productsJson) ? r.productsJson : [],
          days_count: 0,
          updated_at: updIso,
        });
      }

      const agg = grouped.get(key);
      agg.gmvCents += decimalToScaledBigInt(r.gmv, 2);
      agg.orders += r.orders || 0;
      agg.units += r.units || 0;
      agg.buyersSum += r.buyers || 0;
      agg.views += r.views || 0;
      agg.days_count += 1;
      if (r.tiktokUsername) agg.tiktok_username = r.tiktokUsername;
      if (r.title) agg.title = r.title;
      if (r.postedAt) agg.posted_at = r.postedAt.toISOString();
      if (r.durationSec != null) agg.duration_sec = r.durationSec;
      if (Array.isArray(r.productsJson) && r.productsJson.length > 0) agg.products = r.productsJson;
      if (updIso > agg.updated_at) agg.updated_at = updIso;

      const ctrNum = r.clickThroughRate != null ? Number(r.clickThroughRate) : null;
      if (ctrNum !== null && Number.isFinite(ctrNum)) {
        agg.latestCtr = fmtRate(r.clickThroughRate);
        if ((r.views || 0) > 0) {
          agg.ctrWeightedSum += ctrNum * r.views;
          agg.ctrWeightViews += r.views;
        }
      }
    }

    const sorted = [...grouped.values()].sort((a, b) => {
      if (a.gmvCents !== b.gmvCents) return b.gmvCents > a.gmvCents ? 1 : -1;
      return a.video_id.localeCompare(b.video_id);
    });

    const total = sorted.length;
    const slice = sorted.slice(offset, offset + limit);
    const hasMore = offset + limit < total;

    const videos = slice.map((agg) => {
      const gmvStr = scaledBigIntToDecimal(agg.gmvCents, 2);
      // GPM = GMV per 1,000 views
      const gpmStr = agg.views > 0
        ? parseDecimalString((Number(agg.gmvCents) / 100) * 1000 / agg.views, 2)
        : null;
      const ctrStr = agg.ctrWeightViews > 0
        ? parseDecimalString(agg.ctrWeightedSum / agg.ctrWeightViews, 6)
        : agg.latestCtr;

      return {
        store_id: agg.store_id,
        store_name: agg.store_name,
        video_id: agg.video_id,
        tiktok_username: agg.tiktok_username,
        tiktok_account_id: null,
        account_type: agg.account_type,
        title: agg.title,
        posted_at: agg.posted_at,
        duration_sec: agg.duration_sec,
        currency: agg.currency,
        gmv: gmvStr,
        gpm: gpmStr,
        orders: agg.orders,
        units: agg.units,
        buyers: agg.buyersSum,
        views: agg.views,
        click_through_rate: ctrStr,
        products: agg.products,
        days_count: agg.days_count,
        updated_at: agg.updated_at,
      };
    });

    res.json({
      success: true,
      data: {
        range: { from: range.from, to: range.to, timezone: 'Asia/Jakarta' },
        granularity: 'range',
        currency: 'IDR',
        videos,
        pagination: {
          limit,
          next_cursor: hasMore ? encodeCursor({ offset: offset + limit }) : null,
          has_more: hasMore,
          total,
        },
        updated_at: latestUpdatedAt || new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('[publicV1] GET /analytics/videos error:', err);
    res.status(500).json({ success: false, error: 'Failed to load video analytics' });
  }
});

/**
 * GET /api/v1/analytics/lives?store_id=&from=YYYY-MM-DD&to=YYYY-MM-DD&cursor=&limit=
 */
router.get('/analytics/lives', requireScope('analytics:read'), async (req, res) => {
  try {
    const requestedStoreId = req.query.store_id || req.query.storeId;
    const range = parseAnalyticsDateRange(req.query);
    if (range.error) {
      return res.status(400).json({ success: false, error: range.error });
    }

    const limit = Math.min(ANALYTICS_MAX_LIMIT, Math.max(1, parseInt(req.query.limit, 10) || ANALYTICS_DEFAULT_LIMIT));
    const cursorObj = decodeCursor(req.query.cursor);
    const offset = cursorObj && Number.isInteger(cursorObj.offset) && cursorObj.offset >= 0 ? cursorObj.offset : 0;

    const resolved = await resolveTikTokAnalyticsStores(
      req.apiKey,
      requestedStoreId,
      async (storeId) => (await prisma.tikTokLiveSessionAnalytics.count({ where: { storeId } })) > 0
    );
    if (resolved.status !== 200) {
      return res.status(resolved.status).json(resolved.body);
    }

    const stores = resolved.stores;
    if (stores.length === 0) {
      return res.json({
        success: true,
        data: {
          range: { from: range.from, to: range.to, timezone: 'Asia/Jakarta' },
          currency: 'IDR',
          lives: [],
          pagination: { limit, next_cursor: null, has_more: false, total: 0 },
          updated_at: new Date().toISOString(),
        },
      });
    }

    const storeById = new Map(stores.map((s) => [s.id, s]));
    const where = {
      storeId: { in: stores.map((s) => s.id) },
      statDate: { gte: range.from, lte: range.to },
    };

    const [rows, total] = await Promise.all([
      prisma.tikTokLiveSessionAnalytics.findMany({
        where,
        orderBy: [{ startedAt: 'desc' }, { liveId: 'asc' }],
        skip: offset,
        take: limit + 1,
      }),
      prisma.tikTokLiveSessionAnalytics.count({ where }),
    ]);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    let latestUpdatedAt = null;

    const lives = pageRows.map((r) => {
      const updIso = (r.updatedAt || r.syncedAt).toISOString();
      if (!latestUpdatedAt || updIso > latestUpdatedAt) latestUpdatedAt = updIso;
      return {
        store_id: r.storeId,
        store_name: storeById.get(r.storeId)?.name || null,
        date: r.statDate,
        live_id: r.liveId,
        tiktok_username: r.tiktokUsername || null,
        tiktok_account_id: null,
        account_type: r.accountType || null,
        title: r.title || null,
        started_at: r.startedAt ? r.startedAt.toISOString() : null,
        ended_at: r.endedAt ? r.endedAt.toISOString() : null,
        currency: r.currency || 'IDR',
        gmv: fmtMoney(r.gmv) || '0.00',
        gmv_24h: fmtMoney(r.gmv24h),
        avg_price: fmtMoney(r.avgPrice),
        orders: r.orders,
        created_orders: r.createdOrders,
        units: r.units,
        buyers: r.buyers,
        viewers: r.viewers,
        views: r.views,
        acu: r.acu,
        pcu: r.pcu,
        avg_viewing_duration_sec: fmtMoney(r.avgViewingDurationSec),
        click_through_rate: fmtRate(r.clickThroughRate),
        click_to_order_rate: fmtRate(r.clickToOrderRate),
        product_clicks: r.productClicks,
        product_impressions: r.productImpressions,
        likes: r.likes,
        comments: r.comments,
        shares: r.shares,
        new_followers: r.newFollowers,
        products_added: r.productsAdded,
        different_products_sold: r.differentProductsSold,
        updated_at: updIso,
      };
    });

    res.json({
      success: true,
      data: {
        range: { from: range.from, to: range.to, timezone: 'Asia/Jakarta' },
        currency: 'IDR',
        lives,
        pagination: {
          limit,
          next_cursor: hasMore ? encodeCursor({ offset: offset + limit }) : null,
          has_more: hasMore,
          total,
        },
        updated_at: latestUpdatedAt || new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('[publicV1] GET /analytics/lives error:', err);
    res.status(500).json({ success: false, error: 'Failed to load LIVE analytics' });
  }
});

/**
 * GET /api/v1/orders
 * Paginated order listing with `updatedSince` incremental sync cursor support.
 */
router.get('/orders', requireScope('orders:read'), async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(req.query.limit, 10) || 50));

    const allowed = resolveAllowedStoreIds(req.apiKey, req.query.storeId);
    if (allowed.forbidden) {
      return res.status(403).json({ success: false, error: 'API key does not have access to this store' });
    }

    const where = {};
    if (allowed.storeIds) where.storeId = { in: allowed.storeIds };

    if (req.query.platform) {
      where.store = { platform: String(req.query.platform).toUpperCase() };
    }

    if (req.query.status) {
      const statuses = String(req.query.status)
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      if (statuses.length === 1) where.status = statuses[0];
      else if (statuses.length > 1) where.status = { in: statuses };
    }

    if (req.query.orderId) {
      where.orderId = String(req.query.orderId).trim();
    }

    if (req.query.search) {
      const q = String(req.query.search).trim();
      where.OR = [
        { orderId: { contains: q, mode: 'insensitive' } },
        { trackingNumber: { contains: q, mode: 'insensitive' } },
        { buyerName: { contains: q, mode: 'insensitive' } },
        { buyerUsername: { contains: q, mode: 'insensitive' } },
      ];
    }

    if (req.query.dateFrom || req.query.dateTo) {
      where.orderDate = {};
      if (req.query.dateFrom) {
        const d = new Date(String(req.query.dateFrom));
        if (Number.isNaN(d.getTime())) {
          return res.status(400).json({ success: false, error: 'Invalid dateFrom timestamp' });
        }
        where.orderDate.gte = d;
      }
      if (req.query.dateTo) {
        const d = new Date(String(req.query.dateTo));
        if (Number.isNaN(d.getTime())) {
          return res.status(400).json({ success: false, error: 'Invalid dateTo timestamp' });
        }
        where.orderDate.lte = d;
      }
    }

    if (req.query.updatedSince) {
      const since = new Date(String(req.query.updatedSince));
      if (Number.isNaN(since.getTime())) {
        return res.status(400).json({ success: false, error: 'Invalid updatedSince timestamp' });
      }
      where.updatedAt = { gte: since };
    }

    const sortMap = {
      newest: [{ orderDate: 'desc' }, { id: 'desc' }],
      oldest: [{ orderDate: 'asc' }, { id: 'asc' }],
      updated_asc: [{ updatedAt: 'asc' }, { id: 'asc' }],
      updated_desc: [{ updatedAt: 'desc' }, { id: 'desc' }],
    };
    const sortKey = req.query.sort && sortMap[req.query.sort]
      ? req.query.sort
      : (req.query.updatedSince ? 'updated_asc' : 'newest');

    const [rows, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include: { store: true },
        orderBy: sortMap[sortKey],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.order.count({ where }),
    ]);

    const listingLookup = await buildListingSkuLookup(rows);
    const orders = rows.map((row) => formatPublicOrder(row, row.store, listingLookup));
    const totalPages = Math.max(1, Math.ceil(total / limit));

    res.json({
      success: true,
      data: {
        orders,
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasMore: page < totalPages,
        },
        serverTime: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('[publicV1] GET /orders error:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch orders' });
  }
});

/**
 * GET /api/v1/orders/:id
 * Accepts either OrderPro's internal `id` or marketplace `orderId`.
 */
router.get('/orders/:id', requireScope('orders:read'), async (req, res) => {
  try {
    const key = String(req.params.id || '').trim();
    const allowed = resolveAllowedStoreIds(req.apiKey, req.query.storeId);
    if (allowed.forbidden) {
      return res.status(403).json({ success: false, error: 'API key does not have access to this store' });
    }

    let rows = [];
    const byId = await prisma.order.findUnique({
      where: { id: key },
      include: { store: true },
    });

    if (byId) {
      if (!canAccessStore(req.apiKey, byId.storeId)) {
        return res.status(403).json({ success: false, error: 'API key does not have access to this order' });
      }
      rows = [byId];
    } else {
      const where = { orderId: key };
      if (allowed.storeIds) where.storeId = { in: allowed.storeIds };
      rows = await prisma.order.findMany({
        where,
        include: { store: true },
        orderBy: { packageNumber: 'asc' },
      });
    }

    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }

    const listingLookup = await buildListingSkuLookup(rows);
    const formatted = rows.map((r) => formatPublicOrder(r, r.store, listingLookup));

    res.json({
      success: true,
      data: {
        order: formatted[0],
        packages: formatted,
      },
    });
  } catch (err) {
    console.error('[publicV1] GET /orders/:id error:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch order' });
  }
});

/**
 * POST /api/v1/orders/:id/sync
 * Live-sync a single order from Shopee/TikTok and emit outbound webhook if changed.
 */
router.post('/orders/:id/sync', requireScope('orders:write'), async (req, res) => {
  try {
    const { row, forbidden } = await findAuthorizedOrderRow(req.apiKey, req.params.id, req.body?.storeId);
    if (forbidden) return res.status(403).json({ success: false, error: 'API key does not have access to this order' });
    if (!row) return res.status(404).json({ success: false, error: 'Order not found' });

    const result = await fulfillmentService.syncSingleOrder(row.id);

    const fresh = await prisma.order.findUnique({
      where: { id: row.id },
      include: { store: true },
    });

    const listingLookup = fresh ? await buildListingSkuLookup([fresh]) : new Map();
    res.json({
      success: true,
      data: {
        order: fresh ? formatPublicOrder(fresh, fresh.store, listingLookup) : null,
        sync: result,
      },
    });
  } catch (err) {
    console.error('[publicV1] POST /orders/:id/sync error:', err);
    res.status(err.statusCode || 500).json({ success: false, error: err.message || 'Failed to sync order' });
  }
});

/**
 * POST /api/v1/orders/:id/ship
 * Arrange shipment on Shopee/TikTok for an order row.
 */
router.post('/orders/:id/ship', requireScope('orders:write'), async (req, res) => {
  try {
    const { row, forbidden } = await findAuthorizedOrderRow(req.apiKey, req.params.id, req.body?.storeId);
    if (forbidden) return res.status(403).json({ success: false, error: 'API key does not have access to this order' });
    if (!row) return res.status(404).json({ success: false, error: 'Order not found' });

    const result = await fulfillmentService.arrangeShipment(row.id, {
      mode: req.body?.mode,
      addressId: req.body?.addressId,
      pickupTimeId: req.body?.pickupTimeId,
      branchId: req.body?.branchId,
      senderRealName: req.body?.senderRealName,
      trackingNumber: req.body?.trackingNumber,
      pollTracking: req.body?.pollTracking !== false,
    });

    const fresh = await prisma.order.findUnique({
      where: { id: row.id },
      include: { store: true },
    });

    const listingLookup = fresh ? await buildListingSkuLookup([fresh]) : new Map();
    res.json({
      success: true,
      data: {
        order: fresh ? formatPublicOrder(fresh, fresh.store, listingLookup) : null,
        shipment: result,
      },
    });
  } catch (err) {
    console.error('[publicV1] POST /orders/:id/ship error:', err);
    res.status(err.statusCode || 500).json({ success: false, error: err.message || 'Failed to arrange shipment' });
  }
});

/**
 * POST /api/v1/orders/:id/refresh-tracking
 * Fetch latest waybill/tracking number from Shopee/TikTok for an order row.
 */
router.post('/orders/:id/refresh-tracking', requireScope('orders:write'), async (req, res) => {
  try {
    const { row, forbidden } = await findAuthorizedOrderRow(req.apiKey, req.params.id, req.body?.storeId);
    if (forbidden) return res.status(403).json({ success: false, error: 'API key does not have access to this order' });
    if (!row) return res.status(404).json({ success: false, error: 'Order not found' });

    const result = await fulfillmentService.refreshTracking(row.id);

    const fresh = await prisma.order.findUnique({
      where: { id: row.id },
      include: { store: true },
    });

    const listingLookup = fresh ? await buildListingSkuLookup([fresh]) : new Map();
    res.json({
      success: true,
      data: {
        order: fresh ? formatPublicOrder(fresh, fresh.store, listingLookup) : null,
        tracking: result,
      },
    });
  } catch (err) {
    console.error('[publicV1] POST /orders/:id/refresh-tracking error:', err);
    res.status(err.statusCode || 500).json({ success: false, error: err.message || 'Failed to refresh tracking' });
  }
});

/**
 * POST /api/v1/sync
 * Trigger order sync for one store (`storeId`) or all stores accessible to the API key.
 * Body: { storeId?: string, wait?: boolean }
 */
router.post('/sync', requireScope('sync:write'), async (req, res) => {
  try {
    const allowed = resolveAllowedStoreIds(req.apiKey, req.body?.storeId);
    if (allowed.forbidden) {
      return res.status(403).json({ success: false, error: 'API key does not have access to this store' });
    }

    const where = { isActive: true };
    if (allowed.storeIds) where.id = { in: allowed.storeIds };

    const stores = await prisma.store.findMany({ where, orderBy: { name: 'asc' } });
    if (stores.length === 0) {
      return res.status(404).json({ success: false, error: 'No active stores available for sync' });
    }

    const wait = req.body?.wait === true && stores.length === 1;
    const workersAvailable = !wait && (await hasQueueWorkers(syncQueue));

    if (workersAvailable) {
      const queued = [];
      for (const s of stores) {
        const job = await syncQueue.add(
          'sync-store',
          { storeId: s.id },
          {
            jobId: `api-sync-${s.id}-${Date.now()}`,
            removeOnComplete: { count: 100 },
            removeOnFail: { count: 100 },
          }
        );
        queued.push({ storeId: s.id, storeName: s.name, jobId: job.id });
      }
      return res.status(202).json({
        success: true,
        data: { mode: 'queued', count: queued.length, jobs: queued },
      });
    }

    const results = [];
    for (const s of stores) {
      try {
        const r = await syncStore(s.id);
        results.push({ storeId: s.id, storeName: s.name, ok: true, ...r });
      } catch (err) {
        results.push({ storeId: s.id, storeName: s.name, ok: false, error: err.message });
      }
    }

    res.json({
      success: true,
      data: { mode: 'direct', count: results.length, results },
    });
  } catch (err) {
    console.error('[publicV1] POST /sync error:', err);
    res.status(500).json({ success: false, error: 'Failed to trigger sync' });
  }
});

/**
 * GET /api/v1/products
 * List Master Products and their bound marketplace listings (scoped by API key storeIds).
 */
router.get('/products', requireScope('products:read'), async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(req.query.limit, 10) || 50));

    const allowed = resolveAllowedStoreIds(req.apiKey, req.query.storeId);
    if (allowed.forbidden) {
      return res.status(403).json({ success: false, error: 'API key does not have access to this store' });
    }

    const where = { isActive: true };
    if (allowed.storeIds) {
      where.listings = { some: { storeId: { in: allowed.storeIds } } };
    }
    if (req.query.sku) {
      const skus = String(req.query.sku).split(',').map((s) => s.trim()).filter(Boolean);
      if (skus.length === 1) where.masterSku = skus[0];
      else if (skus.length > 1) where.masterSku = { in: skus };
    }
    if (req.query.search) {
      const q = String(req.query.search).trim();
      where.OR = [
        { masterSku: { contains: q, mode: 'insensitive' } },
        { name: { contains: q, mode: 'insensitive' } },
        { variantName: { contains: q, mode: 'insensitive' } },
      ];
    }

    const listingWhere = allowed.storeIds ? { storeId: { in: allowed.storeIds } } : {};

    const [products, total] = await Promise.all([
      prisma.product.findMany({
        where,
        include: {
          masterProduct: { select: { id: true, name: true } },
          listings: {
            where: listingWhere,
            select: {
              id: true,
              storeId: true,
              platform: true,
              itemId: true,
              modelId: true,
              sku: true,
              name: true,
              status: true,
              price: true,
              stock: true,
              weightGram: true,
              lastSyncedAt: true,
              store: { select: { id: true, name: true, platform: true } },
            },
          },
        },
        orderBy: { masterSku: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.product.count({ where }),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));
    res.json({
      success: true,
      data: {
        products: products.map((p) => ({
          id: p.id,
          masterSku: p.masterSku,
          name: p.name,
          variantName: p.variantName || null,
          parent: p.masterProduct || null,
          stock: p.stock,
          updatedAt: p.updatedAt.toISOString(),
          listings: p.listings.map((l) => ({
            id: l.id,
            storeId: l.storeId,
            storeName: l.store?.name || null,
            platform: l.platform,
            itemId: l.itemId,
            modelId: l.modelId || null,
            sku: l.sku || null,
            name: l.name,
            status: l.status,
            price: l.price,
            stock: l.stock,
            weightGram: l.weightGram,
            lastSyncedAt: l.lastSyncedAt ? l.lastSyncedAt.toISOString() : null,
          })),
        })),
        pagination: { page, limit, total, totalPages, hasMore: page < totalPages },
      },
    });
  } catch (err) {
    console.error('[publicV1] GET /products error:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch products' });
  }
});

/**
 * PATCH /api/v1/products/:sku/stock
 * Update master stock by `masterSku` (or internal `id`) and push to bound marketplace listings.
 *
 * Body:
 *   - stock: number (integer >= 0 when mode="set", or signed delta when mode="adjust")
 *   - mode?: "set" | "adjust" (default "set")
 *   - note?: string
 *   - pushToMarketplace?: boolean (default true)
 */
router.patch('/products/:sku/stock', requireScope('stock:write'), async (req, res) => {
  try {
    const skuParam = decodeURIComponent(String(req.params.sku || '').trim());
    const mode = req.body?.mode === 'adjust' ? 'adjust' : 'set';
    const rawVal = Number(req.body?.stock);

    if (!Number.isInteger(rawVal)) {
      return res.status(400).json({ success: false, error: 'Field "stock" must be an integer' });
    }
    if (mode === 'set' && rawVal < 0) {
      return res.status(400).json({ success: false, error: 'Stock cannot be negative when mode="set"' });
    }

    const product = await prisma.product.findFirst({
      where: {
        OR: [{ masterSku: skuParam }, { id: skuParam }],
      },
      include: {
        listings: { select: { storeId: true } },
      },
    });

    if (!product) {
      return res.status(404).json({ success: false, error: `Master SKU "${skuParam}" not found` });
    }

    const linkedStoreIds = [...new Set(product.listings.map((l) => l.storeId))];
    if (req.apiKey.storeIds.length > 0) {
      const hasAllowedListing = linkedStoreIds.some((sid) => req.apiKey.storeIds.includes(sid));
      if (!hasAllowedListing) {
        return res.status(403).json({
          success: false,
          error: 'API key cannot modify a master SKU that is not bound to any of its allowed stores',
        });
      }
    }

    const previousStock = product.stock;
    const newStock = mode === 'adjust' ? Math.max(0, previousStock + rawVal) : rawVal;
    const delta = newStock - previousStock;
    const note = req.body?.note
      ? String(req.body.note).slice(0, 200)
      : `Diubah via API Key (${req.apiKey.name})`;

    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.product.update({
        where: { id: product.id },
        data: { stock: newStock },
      });

      await tx.stockMovement.create({
        data: {
          productId: product.id,
          kind: 'MANUAL',
          delta,
          stockAfter: newStock,
          note,
        },
      });

      return row;
    });

    let pushResult = null;
    if (req.body?.pushToMarketplace !== false) {
      pushResult = await pushMasterStock([product.id]);
    }

    await emitStockUpdated({
      product: updated,
      previousStock,
      newStock,
      delta,
      source: `api:${req.apiKey.name}`,
      linkedStoreIds,
      pushResult,
    });

    res.json({
      success: true,
      data: {
        productId: updated.id,
        masterSku: updated.masterSku,
        previousStock,
        stock: newStock,
        delta,
        pushResult,
      },
    });
  } catch (err) {
    console.error('[publicV1] PATCH /products/:sku/stock error:', err);
    res.status(500).json({ success: false, error: 'Failed to update product stock' });
  }
});

module.exports = router;

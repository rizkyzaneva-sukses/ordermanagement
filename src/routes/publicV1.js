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
const { authenticateApiKey, requireScope } = require('../middleware/apiKeyAuth.js');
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

const MAX_LIMIT = 200;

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
      '/stores': { get: { summary: 'List authorized stores (scope: stores:read)' } },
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
 */
router.get('/stores', requireScope('stores:read'), async (req, res) => {
  try {
    const allowed = resolveAllowedStoreIds(req.apiKey, req.query.storeId);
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
      },
    });
  } catch (err) {
    console.error('[publicV1] GET /stores error:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch stores' });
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

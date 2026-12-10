'use strict';

/**
 * publicFormat.js — Stable, versioned JSON serializers for `/api/v1/*` and
 * outbound webhook payloads.
 *
 * Both pull (`/api/v1/orders`) and push (`order.created` / `order.updated` /
 * `order.cancelled` / `order.shipped`) pass through `formatPublicOrder` so
 * downstream systems like JYF Operational App parse one exact contract.
 */

const prisma = require('../prisma/client.js');

const API_VERSION = '2026-12-01';

/** Map OrderPro platform code to human/downstream channel name. */
function channelFromPlatform(platform) {
  const upper = String(platform || '').toUpperCase();
  if (upper === 'SHOPEE') return 'Shopee';
  if (upper === 'TIKTOK') return 'TikTok';
  if (upper === 'LAZADA') return 'Lazada';
  return platform || 'Unknown';
}

/** Safely parse Order.items (stored as JSON string in Prisma). */
function parseOrderItems(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** Convert Date or ISO string to ISO-8601 string or null. */
function toIso(val) {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Safe public representation of a Store (never exposes tokens or shopCipher). */
function formatPublicStore(store) {
  if (!store) return null;
  const isTikTok = String(store.platform || '').toUpperCase() === 'TIKTOK';
  const scopeStatus = isTikTok
    ? (store.analyticsScopeStatus || 'UNKNOWN')
    : 'NOT_APPLICABLE';

  return {
    id: store.id,
    name: store.name,
    platform: store.platform,
    channel: channelFromPlatform(store.platform),
    shopId: store.shopId,
    shop_id: store.shopId,
    isActive: Boolean(store.isActive),
    lastSyncAt: toIso(store.lastSyncAt),
    lastSyncStatus: store.lastSyncStatus || null,
    needsReconnect: Boolean(store.needsReconnect),
    tiktok_account: isTikTok
      ? {
          username: store.tiktokUsername || null,
          id: store.tiktokAccountId || null,
        }
      : null,
    analytics_scope_status: scopeStatus,
    analytics: {
      scope_status: scopeStatus,
      has_scope: scopeStatus === 'GRANTED',
      last_sync_at: toIso(store.lastAnalyticsSyncAt),
      last_sync_status: store.lastAnalyticsSyncStatus || null,
      last_sync_error: store.lastAnalyticsSyncError || null,
      latest_available_date: store.analyticsLatestDate || null,
    },
    updated_at: toIso(store.updatedAt || store.lastSyncAt || new Date()),
  };
}

/**
 * Build a batch lookup map from ProductListing so orders missing inline `sku`
 * or `masterSku` (such as historical Shopee rows synced before SKU capture)
 * still resolve accurate `sku`, `masterSku`, and `variant`.
 *
 * Key: `${storeId}::${itemId}::${modelId}` (with fallback `${storeId}::${itemId}::`)
 *
 * @param {Array<Object>} orders
 * @param {Object} [db]
 * @returns {Promise<Map<string, { sku: string|null, masterSku: string|null, modelName: string|null }>>}
 */
async function buildListingSkuLookup(orders, db = prisma) {
  const map = new Map();
  if (!Array.isArray(orders) || orders.length === 0) return map;

  const storeIds = new Set();
  const itemIds = new Set();

  for (const order of orders) {
    if (!order?.storeId) continue;
    const items = parseOrderItems(order.items);
    for (const it of items) {
      if (it?.itemId != null && String(it.itemId) !== '') {
        storeIds.add(order.storeId);
        itemIds.add(String(it.itemId));
      }
    }
  }

  if (storeIds.size === 0 || itemIds.size === 0) return map;

  try {
    const listings = await db.productListing.findMany({
      where: {
        storeId: { in: [...storeIds] },
        itemId: { in: [...itemIds] },
      },
      select: {
        storeId: true,
        itemId: true,
        modelId: true,
        sku: true,
        modelName: true,
        product: { select: { masterSku: true } },
      },
    });

    for (const l of listings) {
      const entry = {
        sku: l.sku || null,
        masterSku: l.product?.masterSku || null,
        modelName: l.modelName || null,
      };
      const exactKey = `${l.storeId}::${l.itemId}::${l.modelId || ''}`;
      map.set(exactKey, entry);
      if (l.modelId === '' || l.modelId === '0') {
        map.set(`${l.storeId}::${l.itemId}::`, entry);
      }
    }
  } catch (err) {
    console.warn(`[publicFormat] Listing SKU lookup skipped: ${err.message}`);
  }

  return map;
}

/**
 * Format a single Order row into the stable `/api/v1` + webhook schema.
 *
 * @param {Object} order - Prisma Order row (may include `.store`)
 * @param {Object|null} [storeOverride] - Store row if not nested on `order.store`
 * @param {Map|null} [listingLookup] - Result of `buildListingSkuLookup`
 */
function formatPublicOrder(order, storeOverride = null, listingLookup = null) {
  const store = storeOverride || order.store || null;
  const platform = store?.platform || order.platform || 'SHOPEE';
  const rawItems = parseOrderItems(order.items);

  const items = rawItems.map((it) => {
    const itemId = it?.itemId != null && String(it.itemId) !== '' ? String(it.itemId) : null;
    const rawModelId = it?.modelId != null && String(it.modelId) !== '' && String(it.modelId) !== '0'
      ? String(it.modelId)
      : '';
    const lookup = listingLookup && order.storeId && itemId
      ? (listingLookup.get(`${order.storeId}::${itemId}::${rawModelId}`) ||
         listingLookup.get(`${order.storeId}::${itemId}::`) ||
         null)
      : null;

    const quantity = Math.max(1, Number(it?.quantity) || 1);
    const unitPrice = Number(it?.price) || 0;
    const sku = (it?.sku && String(it.sku).trim()) || lookup?.sku || '';
    const masterSku = lookup?.masterSku || null;
    const variant = (it?.variant && String(it.variant).trim()) || lookup?.modelName || '';

    return {
      sku,
      masterSku,
      name: String(it?.name || 'Product'),
      variant,
      quantity,
      price: unitPrice,
      subtotal: Math.round(unitPrice * quantity * 100) / 100,
      itemId,
      modelId: rawModelId || null,
    };
  });

  const totalQty = items.reduce((sum, it) => sum + it.quantity, 0);
  const totalAmount = Math.round(items.reduce((sum, it) => sum + it.subtotal, 0) * 100) / 100;
  const status = String(order.status || 'PENDING');

  return {
    id: order.id,
    orderId: order.orderId,
    packageNumber: order.packageNumber || '',
    platform,
    channel: channelFromPlatform(platform),
    store: store
      ? {
          id: store.id,
          name: store.name,
          platform: store.platform,
          channel: channelFromPlatform(store.platform),
          shopId: store.shopId,
        }
      : { id: order.storeId },
    status,
    platformStatus: status,
    logisticsStatus: order.logisticsStatus || null,
    isCancelled: status === 'CANCELLED',
    cancelReason: order.cancelReason || null,
    orderDate: toIso(order.orderDate),
    shipByDate: toIso(order.shipByDate),
    buyer: {
      name: order.buyerName || '',
      username: order.buyerUsername || null,
      userId: order.buyerUserId || null,
      phone: order.buyerPhone || null,
      address: order.buyerAddress || '',
      city: order.buyerCity || null,
      province: order.buyerProvince || null,
      postalCode: order.buyerPostalCode || null,
      note: order.buyerNote || null,
    },
    shipping: {
      courier: order.shippingCourier || '',
      service: order.shippingService || '',
      trackingNumber: order.trackingNumber || null,
    },
    paymentMethod: order.paymentMethod || null,
    items,
    totalQty,
    totalAmount,
    printedAt: toIso(order.printedAt),
    createdAt: toIso(order.createdAt),
    updatedAt: toIso(order.updatedAt),
  };
}

module.exports = {
  API_VERSION,
  channelFromPlatform,
  parseOrderItems,
  formatPublicStore,
  buildListingSkuLookup,
  formatPublicOrder,
};

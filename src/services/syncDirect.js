'use strict';

/**
 * syncDirect.js — Sync a store's orders without going through BullMQ/Redis.
 *
 * This module is used as a fallback when Redis is unavailable.
 * It is also imported by worker.js so the actual job handler logic lives here.
 *
 * Usage:
 *   const { syncStore } = require('./syncDirect');
 *   await syncStore(storeId);
 */

const prisma         = require('../prisma/client.js');
const shopeeService  = require('./shopee.js');
const tiktokService  = require('./tiktok.js');
const { ensureFreshToken, ensureTikTokShopCipher, isReconnectError } = require('./tokens.js');
const { orderNeedsDetail } = require('./orderRefresh.js');
const { buildSyncCheck } = require('../utils/syncCheck.js');
const { classifyOrderChange, emitOrderEvents } = require('./outboundWebhooks.js');

// ── Concurrency ───────────────────────────────────────────────────────────────

/**
 * How many marketplace calls one sync phase may have in flight at once.
 *
 * Shopee rate-limits per shop, and a sync already runs alongside up to two
 * other stores (the worker's concurrency), so an unbounded `Promise.all` over
 * a few hundred packages would trade a slow sync for a throttled one. Five is
 * deliberately modest: it turns the worst phase here from minutes into seconds
 * while leaving plenty of headroom under the limit.
 */
const CALL_CONCURRENCY = 5;

/**
 * Map over items with at most `limit` calls in flight, preserving input order.
 *
 * `Promise.all(items.map(...))` starts everything at once, which is exactly what
 * the rate limit punishes; a `for…of` loop with `await` inside is what made
 * these phases slow in the first place. This is the middle ground.
 *
 * The mapper is expected to handle its own failures — a rejection here aborts
 * the whole batch, which is almost never what a best-effort sync phase wants.
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} mapper
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;

  const runners = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      for (;;) {
        const index = cursor++;
        if (index >= items.length) return;
        results[index] = await mapper(items[index], index);
      }
    },
  );

  await Promise.all(runners);
  return results;
}

/** Whole seconds since `startedAt`, for the phase timings in the log. */
function secondsSince(startedAt) {
  return ((Date.now() - startedAt) / 1000).toFixed(1);
}

// ── Shopee helpers ────────────────────────────────────────────────────────────

/**
 * Build an index of order_sn → package numbers for everything not yet shipped.
 *
 * `search_package_list` is the KB-preferred entry point (Rule #4) and the only
 * one that hands back `package_number`, which is what lets a split order be
 * fulfilled and printed per package rather than as one lump.
 *
 * Failure here is not fatal: the caller still discovers orders through
 * `get_order_list`, it just cannot address individual packages.
 *
 * @returns {Promise<Map<string, Set<string>>>}
 */
async function fetchShopeePackageIndex(accessToken, shopId, warnings) {
  const index = new Map();

  try {
    // package_status 0 = All → NOT_START, READY, PICKUP_RETRY, REQUEST_CREATED (KB §3.1)
    const packages = await shopeeService.getAllPackages(accessToken, shopId, 0);

    for (const pkg of packages) {
      if (!pkg.order_sn) continue;
      if (!index.has(pkg.order_sn)) index.set(pkg.order_sn, new Set());
      if (pkg.package_number) index.get(pkg.order_sn).add(String(pkg.package_number));
    }

    console.log(`[sync] search_package_list: ${packages.length} package(s) across ${index.size} order(s)`);
  } catch (err) {
    console.warn(`[sync] search_package_list failed, continuing without package numbers: ${err.message}`);
    if (warnings) warnings.push(`search_package_list: ${err.message}`);
  }

  return index;
}

/**
 * Expand one `get_order_detail` result into one row per package.
 *
 * KB §1: the package, not the order, is the shipping unit. When Shopee returns
 * no package breakdown the order is treated as a single default package whose
 * `packageNumber` is the empty string.
 *
 * @param {Object} order - An entry from get_order_detail's order_list
 * @param {Set<string>} [knownPackages] - Package numbers seen via search_package_list
 * @returns {Object[]}
 */
function expandShopeeOrderToPackages(order, knownPackages) {
  const baseItems = (order.item_list || []).map(item => {
    const sku = String(item.model_sku || item.item_sku || '').trim();
    const variant = String(item.model_name || '').trim();
    return {
      name:     item.item_name,
      ...(variant ? { variant } : {}),
      ...(sku ? { sku } : {}),
      quantity: item.model_quantity_purchased || 1,
      price:    item.model_discounted_price || item.item_price || 0,
      itemId:   item.item_id,
      modelId:  item.model_id,
      // Needed to build a split_order payload and to detect items that may not be
      // separated: same orderItemId = bundle deal, same addOnDealId = add-on (KB §6.3)
      orderItemId:      item.order_item_id,
      promotionGroupId: item.promotion_group_id,
      addOnDealId:      item.add_on_deal_id,
    };
  });

  const common = {
    orderId:         order.order_sn,
    buyerName:       order.recipient_address?.name || order.buyer_username || 'Unknown',
    buyerUsername:   order.buyer_username ? String(order.buyer_username) : null,
    // Kept as a string: it is what chat conversations are matched on, and
    // an id is an identifier, not a number to do arithmetic with.
    buyerUserId:     order.buyer_user_id ? String(order.buyer_user_id) : null,
    buyerAddress:    order.recipient_address?.full_address || '',
    buyerPhone:      order.recipient_address?.phone || '',
    buyerCity:       order.recipient_address?.city || '',
    buyerProvince:   order.recipient_address?.state || '',
    buyerPostalCode: order.recipient_address?.zipcode || '',
    buyerNote:       order.note || null,
    paymentMethod:   order.payment_method || null,
    status:          order.order_status || null,
    // Shopee reports this in unix seconds and sends 0 for orders that have no
    // deadline (already shipped, cancelled, still unpaid) — which is absent,
    // not "1 Jan 1970".
    shipByDate:      order.ship_by_date ? new Date(order.ship_by_date * 1000) : null,
    orderDate:       new Date((order.create_time || Math.floor(Date.now() / 1000)) * 1000),
  };

  const packageList = Array.isArray(order.package_list) ? order.package_list : [];

  if (packageList.length === 0) {
    // No breakdown from the API — fall back to a package number we may already
    // know from search_package_list, otherwise the default single package.
    const fallbackPackage = knownPackages && knownPackages.size === 1
      ? [...knownPackages][0]
      : '';

    return [{
      ...common,
      packageNumber:   fallbackPackage,
      logisticsStatus: null,
      logisticsChannelId: null,
      shippingCourier: order.shipping_carrier || '',
      shippingService: order.tracking_number ? 'REG' : '',
      trackingNumber:  order.tracking_number || null,
      items:           baseItems,
    }];
  }

  return packageList.map((pkg, idx) => {
    // Each package carries its own item subset; match it back to the richer
    // order-level item data so names and prices survive.
    const pkgItems = Array.isArray(pkg.item_list) && pkg.item_list.length > 0
      ? pkg.item_list.map(pi => {
        const match = baseItems.find(bi =>
          bi.itemId === pi.item_id && (bi.modelId === pi.model_id || !pi.model_id));
        return match || {
          name:     pi.item_name || 'Product',
          ...(pi.model_name ? { variant: String(pi.model_name).trim() } : {}),
          ...(pi.model_sku || pi.item_sku ? { sku: String(pi.model_sku || pi.item_sku).trim() } : {}),
          quantity: pi.model_quantity_purchased || pi.quantity || 1,
          price:    0,
          itemId:   pi.item_id,
          modelId:  pi.model_id,
        };
      })
      : baseItems;

    return {
      ...common,
      packageNumber:   String(pkg.package_number || ''),
      logisticsStatus: pkg.logistics_status || null,
      logisticsChannelId: pkg.logistics_channel_id ?? null,
      shippingCourier: pkg.shipping_carrier || order.shipping_carrier || '',
      // Only a single-package order can safely inherit the order-level tracking
      // number; for split orders it belongs to one specific package.
      trackingNumber:  packageList.length === 1 ? (order.tracking_number || null) : null,
      shippingService: (packageList.length === 1 && order.tracking_number) ? 'REG' : '',
      items:           pkgItems,
      _packageIndex:   idx,
    };
  });
}

/**
 * Fill in tracking numbers that `get_order_detail` could not supply.
 *
 * Split orders report tracking per package, and a package can sit in
 * `PROCESSED` for a while before the 3PL issues one at all (KB §9), so this is
 * best-effort: rows keep a null tracking number and get picked up next sync.
 *
 * Mutates `rows` in place.
 */
async function backfillShopeeTracking(accessToken, shopId, rows) {
  // Note there is no `packageNumber` requirement here: a single-package order
  // carries the empty string, and excluding it skipped exactly the common case.
  const needsTracking = rows.filter(r =>
    !r.trackingNumber &&
    ['PROCESSED', 'RETRY_SHIP', 'SHIPPED'].includes(r.status));

  if (needsTracking.length === 0) return;

  const startedAt = Date.now();
  console.log(`[sync] Backfilling tracking numbers for ${needsTracking.length} package(s)`);

  const massChunks = [];
  for (let i = 0; i < needsTracking.length; i += 50) {
    massChunks.push(needsTracking.slice(i, i + 50));
  }

  await mapWithConcurrency(massChunks, CALL_CONCURRENCY, async (chunk) => {
    try {
      const resp = await shopeeService.getMassTrackingNumber(accessToken, shopId,
        chunk.map(r => ({ order_sn: r.orderId, package_number: r.packageNumber || undefined })));

      const results = extractTrackingResults(resp);

      // The one-at-a-time fallback below is ~50x the calls, so a mass lookup
      // that quietly returns nothing is the difference between a sync taking
      // seconds and taking minutes — and until now it left no trace of *why*.
      // The field holding the list is undocumented, so the response shape is
      // printed once per empty chunk: that is what turns this from a guess into
      // a one-line fix.
      if (results.length === 0) {
        console.warn(
          `[sync] Mass tracking returned no usable rows for ${chunk.length} package(s). ` +
          `Response keys: ${JSON.stringify(Object.keys(resp?.response || {}))} — ` +
          `sample: ${JSON.stringify(resp?.response).slice(0, 500)}`
        );
      }

      for (const result of results) {
        const row = chunk.find(r =>
          r.orderId === result.order_sn &&
          (r.packageNumber || '') === String(result.package_number || ''));
        if (row) row.trackingNumber = result.tracking_number;
      }
    } catch (err) {
      console.warn(`[sync] Mass tracking lookup failed for ${chunk.length} package(s): ${err.message}`);
    }
  });

  // Anything the batch call did not resolve is retried one at a time. The
  // single-package endpoint has a simpler, better-known response shape, so this
  // also covers the case where the batch response is shaped unexpectedly.
  const stillMissing = needsTracking.filter(r => !r.trackingNumber);

  if (stillMissing.length > 0) {
    console.warn(`[sync] Mass lookup resolved ${needsTracking.length - stillMissing.length}/${needsTracking.length} — retrying ${stillMissing.length} individually`);

    // Sequentially this was the single slowest phase of a sync: each call costs
    // roughly a quarter-second against Shopee, so a shop with forty unresolved
    // packages spent ten seconds here doing nothing but waiting.
    await mapWithConcurrency(stillMissing, CALL_CONCURRENCY, async (row) => {
      try {
        const resp = await shopeeService.getTrackingNumber(
          accessToken, shopId, row.orderId, row.packageNumber || undefined);
        const tracking = resp.response?.tracking_number;
        if (tracking) row.trackingNumber = tracking;
      } catch (err) {
        console.warn(`[sync] Tracking lookup failed for ${row.orderId}: ${err.message}`);
      }
    });
  }

  const resolved = needsTracking.filter(r => r.trackingNumber).length;
  console.log(`[sync] Tracking backfill: ${resolved}/${needsTracking.length} resolved in ${secondsSince(startedAt)}s`);

  // A shipped package always has a tracking number upstream, so leaving one
  // unresolved means our request or our reading of the response is wrong —
  // worth saying out loud rather than silently storing null.
  const shippedWithout = needsTracking.filter(r => !r.trackingNumber && r.status === 'SHIPPED');
  if (shippedWithout.length > 0) {
    console.error(`[sync] WARNING: ${shippedWithout.length} SHIPPED package(s) still have no tracking number — e.g. ${shippedWithout[0].orderId}. This usually means the tracking API response was not understood; run scripts/diagnose-shopee.js.`);
  }
}

/**
 * Pull tracking entries out of a `get_mass_tracking_number` response.
 *
 * The field holding the list is not documented in the KB, so rather than betting
 * on one name we take the known candidates and, failing those, any array in the
 * response whose items carry a tracking number.
 *
 * @param {Object} resp
 * @returns {Array<{ order_sn: string, package_number?: string, tracking_number: string }>}
 */
function extractTrackingResults(resp) {
  const response = resp?.response;
  if (!response) return [];

  const candidates = [
    response.success_list,
    response.order_list,
    response.result_list,
    response.tracking_number_list,
  ];

  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.some(x => x?.tracking_number)) {
      return candidate.filter(x => x?.tracking_number);
    }
  }

  // Last resort: any array of objects that look like tracking entries
  for (const value of Object.values(response)) {
    if (Array.isArray(value) && value.some(x => x?.tracking_number && x?.order_sn)) {
      console.warn('[sync] Tracking list found under an unexpected response key — please report this');
      return value.filter(x => x?.tracking_number);
    }
  }

  return [];
}

/**
 * Narrow a run's discovered order_sns down to those worth a get_order_detail.
 *
 * The per-order decision lives in orderRefresh.js so it can be tested without a
 * database; this only supplies it with the local rows to compare against.
 *
 * @param {string} storeId
 * @param {string[]} discovered - order_sns seen in this run
 * @param {Map<string, string|null>} listStatuses - order_sn → status from the list passes
 * @returns {Promise<string[]>}
 */
async function filterOrdersNeedingDetail(storeId, discovered, listStatuses) {
  if (discovered.length === 0) return [];

  const localRows = await prisma.order.findMany({
    where: { storeId },
    select: { orderId: true, status: true, trackingNumber: true },
  });

  const byOrderSn = new Map();
  for (const row of localRows) {
    if (!byOrderSn.has(row.orderId)) byOrderSn.set(row.orderId, []);
    byOrderSn.get(row.orderId).push(row);
  }

  return discovered.filter(orderSn =>
    orderNeedsDetail(listStatuses.get(orderSn), byOrderSn.get(orderSn)));
}

// ── TikTok Shop v2 (202309) helpers ───────────────────────────────────────────

/**
 * Map a TikTok Shop API v2 (202309) order status into OrderPro's canonical
 * status + logisticsStatus pair so every tab, deadline, print guard, and
 * sync check behaves identically to Shopee.
 *
 * `ON_HOLD` is paid but inside TikTok's 1-hour remorse/fraud window — mapping
 * it to READY_TO_SHIP + LOGISTICS_NOT_START makes it visible in "Perlu Diproses"
 * while keeping the ship button disabled until TikTok moves it to
 * `AWAITING_SHIPMENT` (LOGISTICS_READY).
 *
 * @param {string|null|undefined} orderStatus
 * @param {string|null|undefined} [cancelStatus]
 * @returns {{ status: string|null, logisticsStatus: string|null }}
 */
function mapTikTokStatus(orderStatus, cancelStatus = null) {
  const raw = String(orderStatus || '').toUpperCase();
  const cancel = String(cancelStatus || '').toUpperCase();

  if (
    raw &&
    raw !== 'CANCELLED' &&
    (cancel === 'CANCELLATION_REQUEST_PENDING' || cancel === 'CANCELLATION_REQUEST_PROCESSING')
  ) {
    return { status: 'IN_CANCEL', logisticsStatus: null };
  }

  switch (raw) {
    case 'UNPAID':
      return { status: 'UNPAID', logisticsStatus: null };
    case 'ON_HOLD':
      return { status: 'READY_TO_SHIP', logisticsStatus: 'LOGISTICS_NOT_START' };
    case 'AWAITING_SHIPMENT':
    case 'PARTIALLY_SHIPPING':
      return { status: 'READY_TO_SHIP', logisticsStatus: 'LOGISTICS_READY' };
    case 'AWAITING_COLLECTION':
      return { status: 'PROCESSED', logisticsStatus: 'LOGISTICS_REQUEST_CREATED' };
    case 'IN_TRANSIT':
      return { status: 'SHIPPED', logisticsStatus: 'LOGISTICS_PICKUP_DONE' };
    case 'DELIVERED':
      return { status: 'TO_CONFIRM_RECEIVE', logisticsStatus: 'LOGISTICS_DELIVERY_DONE' };
    case 'COMPLETED':
      return { status: 'COMPLETED', logisticsStatus: 'LOGISTICS_DELIVERY_DONE' };
    case 'CANCELLED':
      return { status: 'CANCELLED', logisticsStatus: 'LOGISTICS_REQUEST_CANCELED' };
    default:
      return { status: raw || null, logisticsStatus: null };
  }
}

/**
 * Aggregate TikTok Shop v202309 `line_items` (one entry per physical unit)
 * into clean per-SKU rows with summed quantities for OrderPro's display,
 * order value calculation, and packing labels.
 */
function aggregateTikTokLineItems(lineItems) {
  if (!Array.isArray(lineItems) || lineItems.length === 0) return [];

  const grouped = new Map();
  for (const item of lineItems) {
    if (!item || typeof item !== 'object') continue;
    const itemId = item.product_id != null ? String(item.product_id) : null;
    const modelId = item.sku_id != null ? String(item.sku_id) : '';
    const name = item.product_name || 'Product';
    const variant = item.sku_name || undefined;
    const sku = item.seller_sku || undefined;
    const price = tiktokService.parseNumericAmount(
      item.sale_price ?? item.original_price ?? 0
    );
    const qty = Math.max(1, Math.trunc(tiktokService.parseNumericAmount(item.quantity)) || 1);
    const key = `${itemId || name}::${modelId}::${price}`;

    if (!grouped.has(key)) {
      grouped.set(key, {
        name,
        ...(variant ? { variant } : {}),
        ...(sku ? { sku } : {}),
        quantity: qty,
        price,
        ...(itemId ? { itemId } : {}),
        ...(modelId ? { modelId } : {}),
      });
    } else {
      grouped.get(key).quantity += qty;
    }
  }

  return [...grouped.values()];
}

/** Extract province & city from TikTok v202309 `recipient_address.district_info`. */
function extractTikTokAddress(addr = {}) {
  const districts = Array.isArray(addr?.district_info) ? addr.district_info : [];
  const byLevel = (level) =>
    districts.find((d) => String(d?.address_level || '').toUpperCase() === level)?.address_name || '';

  return {
    buyerName:       addr?.name || 'Unknown',
    buyerAddress:    addr?.full_address || addr?.address_detail || '',
    buyerPhone:      addr?.phone_number || addr?.phone || '',
    buyerProvince:   byLevel('L1') || addr?.state || addr?.region || '',
    buyerCity:       byLevel('L2') || addr?.city || '',
    buyerPostalCode: addr?.postal_code || addr?.zip_code || '',
  };
}

/** Parse a TikTok Unix timestamp (seconds) into Date or null. */
function parseTikTokTimestamp(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000);
}

/**
 * Expand one TikTok Shop v2 (202309) order object into one OrderPro row per package.
 *
 * Keeps all IDs (orderId, packageNumber, buyerUserId, itemId, modelId) as
 * strings to prevent int64 precision loss, guards numeric fields against "-",
 * and aggregates per-unit `line_items`.
 *
 * @param {Object} order - Entry from `/order/202309/orders/search` or `/order/202309/orders`
 * @returns {Object[]}
 */
function expandTikTokOrderToPackages(order) {
  const orderId = String(order.id || order.order_id || '');
  const rawLineItems = Array.isArray(order.line_items) ? order.line_items : [];
  const addr = extractTikTokAddress(order.recipient_address || {});
  const mapped = mapTikTokStatus(
    order.status || order.order_status,
    order.cancel_status || (order.is_buyer_request_cancel ? 'CANCELLATION_REQUEST_PENDING' : null)
  );

  // Deadline: prefer Ready-To-Ship SLA, then Time-To-Ship / collection due time
  const shipByDate =
    parseTikTokTimestamp(order.rts_sla_time) ||
    parseTikTokTimestamp(order.tts_sla_time) ||
    parseTikTokTimestamp(order.collection_due_time) ||
    null;

  const orderDate = parseTikTokTimestamp(order.create_time) || new Date();
  const paymentMethod = order.is_cod
    ? 'COD'
    : (order.payment_method_name || 'NON_COD');

  const common = {
    orderId,
    ...addr,
    buyerUserId:        order.user_id != null ? String(order.user_id) : null,
    buyerNote:          order.buyer_message || null,
    paymentMethod,
    status:             mapped.status,
    logisticsStatus:    mapped.logisticsStatus,
    logisticsChannelId: null,
    shipByDate,
    orderDate,
  };

  // Collect distinct package IDs from order.packages and line_items[].package_id
  const packageIds = [];
  const seenPkg = new Set();
  for (const p of Array.isArray(order.packages) ? order.packages : []) {
    if (p?.id != null && String(p.id) !== '') {
      const id = String(p.id);
      if (!seenPkg.has(id)) {
        seenPkg.add(id);
        packageIds.push(id);
      }
    }
  }
  for (const li of rawLineItems) {
    if (li?.package_id != null && String(li.package_id) !== '') {
      const id = String(li.package_id);
      if (!seenPkg.has(id)) {
        seenPkg.add(id);
        packageIds.push(id);
      }
    }
  }

  if (packageIds.length === 0) {
    const firstCourier = rawLineItems.find((li) => li?.shipping_provider_name)?.shipping_provider_name;
    const firstTracking = rawLineItems.find((li) => li?.tracking_number)?.tracking_number;
    const trackingNumber = order.tracking_number || firstTracking || null;

    return [{
      ...common,
      packageNumber:   '',
      shippingCourier: order.shipping_provider || firstCourier || '',
      shippingService: order.delivery_option_name || (trackingNumber ? 'REG' : ''),
      trackingNumber,
      items:           aggregateTikTokLineItems(rawLineItems),
    }];
  }

  const rawOrderStatus = String(order.status || order.order_status || '').toUpperCase();

  return packageIds.map((packageId, idx) => {
    const pkgLineItems = rawLineItems.filter((li) => String(li?.package_id || '') === packageId);
    const itemsForPkg = pkgLineItems.length > 0 ? pkgLineItems : (packageIds.length === 1 ? rawLineItems : []);

    const pkgTracking =
      itemsForPkg.find((li) => li?.tracking_number)?.tracking_number ||
      (packageIds.length === 1 ? order.tracking_number : null) ||
      null;

    const pkgCourier =
      itemsForPkg.find((li) => li?.shipping_provider_name)?.shipping_provider_name ||
      order.shipping_provider ||
      '';

    // For PARTIALLY_SHIPPING orders, refine each package's status from its own line items
    let status = common.status;
    let logisticsStatus = common.logisticsStatus;
    if (rawOrderStatus === 'PARTIALLY_SHIPPING') {
      const itemStatus = itemsForPkg.find((li) => li?.display_status)?.display_status;
      if (itemStatus) {
        const refined = mapTikTokStatus(itemStatus);
        if (refined.status) status = refined.status;
        if (refined.logisticsStatus) logisticsStatus = refined.logisticsStatus;
      } else if (pkgTracking) {
        status = 'PROCESSED';
        logisticsStatus = 'LOGISTICS_REQUEST_CREATED';
      }
    }

    return {
      ...common,
      packageNumber:   packageId,
      status,
      logisticsStatus,
      shippingCourier: pkgCourier,
      shippingService: order.delivery_option_name || (pkgTracking ? 'REG' : ''),
      trackingNumber:  pkgTracking,
      items:           aggregateTikTokLineItems(itemsForPkg),
      _packageIndex:   idx,
    };
  });
}

// ── Core sync function ────────────────────────────────────────────────────────

/**
 * Fetch orders from the platform API and upsert them into the DB.
 *
 * Wrapped by `syncStore`, which records the outcome — call that instead.
 *
 * @param {string} storeId
 * @returns {Promise<{ storeId, total, created, updated }>}
 */
async function runStoreSync(storeId) {
  const runStartedAt = Date.now();
  console.log(`[sync] Starting sync for store ${storeId}`);

  const store = await prisma.store.findUnique({ where: { id: storeId } });
  if (!store) {
    throw new Error(`Store ${storeId} not found`);
  }

  const accessToken = await ensureFreshToken(store);
  const shopId      = store.shopId;

  let orders = [];
  // Platform-wide tracking for reconciliation and post-run syncCheck
  let shopeeSeenSns = null;
  let shopeeStatuses = null;
  let tiktokSeenIds = null;
  let tiktokShopCipher = null;
  const unansweredStatuses = new Set();
  // A status pass that fails takes every order in that status out of the run,
  // which used to be a console.warn and nothing else — the sync still reported
  // success while rows quietly went stale. Collected here and surfaced by
  // syncStore instead.
  const warnings = [];

  if (store.platform === 'SHOPEE') {
    const now            = Math.floor(Date.now() / 1000);
    // Shopee API max time range is 15 days per request
    const fifteenDaysAgo = now - 15 * 24 * 60 * 60;

    // Fetch multiple statuses in parallel — Shopee only supports one status per call
    // Based on KB: READY_TO_SHIP = no tracking yet, PROCESSED = may have tracking,
    // SHIPPED = has tracking (courier scanned AWB)
    //
    // RETRY_SHIP is deliberately absent. It is a real order_status in a
    // get_order_detail response, but get_order_list rejects it as a filter
    // ("order_status is invalid"), so asking for it only ever produced a failed
    // request and an alarming log line every sync. Nothing is lost: a failed
    // pickup leaves the package in LOGISTICS_PICKUP_RETRY, which Pass 0 below
    // picks up via search_package_list(package_status=0), and the authoritative
    // status comes from get_order_detail regardless.
    const STATUSES_TO_FETCH = [
      'READY_TO_SHIP',   // Paid, seller belum kirim
      'PROCESSED',       // Seller sudah ship_order, tracking mungkin belum terbit
      'SHIPPED',         // Kurir sudah scan AWB → pasti ada tracking number
      'UNPAID',          // Belum bayar (opsional, untuk monitoring)
      // An order created and cancelled between two syncs never passed through a
      // status anything here fetched, so it never got a row at all — which is
      // why the "Semua" total sat five short of Seller Centre on a day with
      // seven cancellations. Cheap to add: a cancellation is a small set, and
      // orderNeedsDetail treats CANCELLED as settled, so each one costs a
      // single detail read once and is skipped on every run after that.
      'CANCELLED',
      // Not merely a counting fix. IN_CANCEL is a buyer asking to cancel, and
      // it is auto-approved once the window closes (KB §2.2) — so an order
      // nobody here ever saw is a decision made by default rather than by the
      // seller.
      'IN_CANCEL',
    ];

    // Pass 0: package numbers for everything still awaiting fulfillment.
    // get_order_list is kept alongside it because search_package_list only
    // covers pre-shipment packages — SHIPPED/UNPAID orders never appear there.
    const packagesStartedAt = Date.now();
    const packageIndex = await fetchShopeePackageIndex(accessToken, shopId, warnings);
    console.log(`[sync] Package index: ${packageIndex.size} order(s) in ${secondsSince(packagesStartedAt)}s`);

    const allOrderSns = new Map(); // order_sn → order_status
    packageIndex.forEach((_pkgs, orderSn) => allOrderSns.set(orderSn, null));

    // Where the list passes begin, so the log can attribute time to a phase
    // rather than leaving the whole run as one opaque number.
    const listStartedAt = Date.now();

    // Pass 1: fetch by create_time (orders created in last 15 days)
    //
    // getAllOrders follows the pagination cursor. Calling get_order_list directly
    // caps each status at its first 100 rows and discards the rest without any
    // error, which is invisible until you compare totals against Seller Centre.
    await Promise.all(STATUSES_TO_FETCH.map(async (orderStatus) => {
      try {
        const list = await shopeeService.getAllOrders(accessToken, shopId, {
          orderStatus,
          timeRangeField: 'create_time',
          timeFrom: fifteenDaysAgo,
          timeTo:   now,
        });
        console.log(`[sync] create_time | Status ${orderStatus}: ${list.length} order(s)`);
        list.forEach(o => allOrderSns.set(o.order_sn, o.order_status || orderStatus));
      } catch (err) {
        console.warn(`[sync] create_time | Could not fetch status ${orderStatus}: ${err.message}`);
        warnings.push(`create_time/${orderStatus}: ${err.message}`);
        unansweredStatuses.add(orderStatus);
      }
    }));

    // Pass 2: fetch by update_time for PROCESSED & SHIPPED — catches orders created
    // >15 days ago that just got tracking numbers or status updates
    const UPDATE_STATUSES = ['PROCESSED', 'SHIPPED'];
    await Promise.all(UPDATE_STATUSES.map(async (orderStatus) => {
      try {
        const list = await shopeeService.getAllOrders(accessToken, shopId, {
          orderStatus,
          timeRangeField: 'update_time',
          timeFrom: fifteenDaysAgo,
          timeTo:   now,
        });
        console.log(`[sync] update_time | Status ${orderStatus}: ${list.length} order(s)`);
        list.forEach(o => {
          // Seeded-but-statusless entries come from search_package_list, so
          // check the value rather than mere presence.
          if (!allOrderSns.get(o.order_sn)) {
            allOrderSns.set(o.order_sn, o.order_status || orderStatus);
          }
        });
      } catch (err) {
        console.warn(`[sync] update_time | Could not fetch status ${orderStatus}: ${err.message}`);
        warnings.push(`update_time/${orderStatus}: ${err.message}`);
        // Marked unanswered even though the create_time pass may have covered
        // part of it. A trust indicator should err towards "not verified":
        // claiming a status was checked when one of its two passes was lost is
        // the failure mode this whole panel exists to remove.
        unansweredStatuses.add(orderStatus);
      }
    }));

    const discovered = [...allOrderSns.keys()];
    console.log(`[sync] Total unique orders across all passes: ${discovered.length} in ${secondsSince(listStartedAt)}s`);

    // Everything Shopee reported this run, settled ones included — used by the
    // reconciliation pass to tell "not refreshed" from "not mentioned".
    shopeeSeenSns = new Set(discovered);
    shopeeStatuses = allOrderSns;

    // Only orders that can still tell us something get a detail call. On a shop
    // with thousands of orders the old behaviour re-read every one of them
    // every 15 minutes, which is what Shopee's security team flagged as a
    // "substantial surge in Open API calls related to orders".
    const orderSns = await filterOrdersNeedingDetail(storeId, discovered, allOrderSns);
    const skipped = discovered.length - orderSns.length;
    if (skipped > 0) {
      console.log(`[sync] Skipping get_order_detail for ${skipped} settled order(s) already matching Shopee`);
    }

    if (orderSns.length > 0) {
      // Batch into groups of 50 (Shopee limit)
      const chunks = [];
      for (let i = 0; i < orderSns.length; i += 50) {
        chunks.push(orderSns.slice(i, i + 50));
      }

      const detailStartedAt = Date.now();
      const perChunk = await mapWithConcurrency(chunks, CALL_CONCURRENCY, async (chunk) => {
        const detailResp = await shopeeService.getOrderDetail(accessToken, shopId, chunk);
        const list = detailResp.response?.order_list || [];
        console.log(`[sync] getOrderDetail chunk: ${list.length} orders returned`);
        return list;
      });
      const allDetails = perChunk.flat();
      console.log(`[sync] getOrderDetail: ${allDetails.length} order(s) in ${secondsSince(detailStartedAt)}s`);

      // One row per package, not per order (KB §1)
      orders = allDetails.flatMap(o => {
        const rows = expandShopeeOrderToPackages(o, packageIndex.get(o.order_sn));
        return rows.map(row => ({
          ...row,
          // Use actual status from Shopee, fallback to what we tracked in allOrderSns
          status: row.status || allOrderSns.get(o.order_sn) || 'READY_TO_SHIP',
        }));
      });

      await backfillShopeeTracking(accessToken, shopId, orders);

      // Whether Shopee volunteers ship_by_date without it being named in
      // response_optional_fields is not something this codebase can test
      // against a live shop, and asking for a field name Shopee does not accept
      // makes get_order_detail fail outright — taking the entire sync with it.
      // So the field is simply read if offered, and its total absence is
      // reported here rather than showing up as an empty column nobody can
      // explain.
      const awaitingShipment = orders.filter(o => ['READY_TO_SHIP', 'RETRY_SHIP', 'PROCESSED'].includes(o.status));
      if (awaitingShipment.length > 0 && awaitingShipment.every(o => !o.shipByDate)) {
        console.warn(`[sync] No ship_by_date on any of ${awaitingShipment.length} order(s) awaiting shipment for store ${storeId} — Shopee may require it in response_optional_fields for this shop.`);
      }

      const splitCount = orders.length - allDetails.length;
      if (splitCount > 0) {
        console.log(`[sync] ${allDetails.length} order(s) expanded to ${orders.length} package row(s)`);
      }
    }
  } else if (store.platform === 'TIKTOK') {
    const now            = Math.floor(Date.now() / 1000);
    const fifteenDaysAgo = now - 15 * 24 * 60 * 60;

    tiktokShopCipher = await ensureTikTokShopCipher(store, accessToken);

    const byOrderId = new Map();
    const listStartedAt = Date.now();

    // Pass 1: all orders created in the last 15 days (omitting order_status
    // returns every status in one cursor sweep, minimizing API calls).
    try {
      const createdList = await tiktokService.getAllOrders(accessToken, tiktokShopCipher, {
        createTimeGe: fifteenDaysAgo,
        createTimeLt: now,
        pageSize:     100,
        sortField:    'create_time',
        sortOrder:    'DESC',
      });
      console.log(`[sync] TikTok create_time (15d): ${createdList.length} order(s)`);
      for (const o of createdList) {
        if (o?.id) byOrderId.set(String(o.id), o);
      }
    } catch (err) {
      console.warn(`[sync] TikTok create_time pass failed: ${err.message}`);
      warnings.push(`tiktok/create_time: ${err.message}`);
      unansweredStatuses.add('READY_TO_SHIP');
    }

    // Pass 2: orders updated in the last 15 days — catches orders created >15d
    // ago that recently moved to PROCESSED / SHIPPED / COMPLETED / CANCELLED.
    try {
      const updatedList = await tiktokService.getAllOrders(accessToken, tiktokShopCipher, {
        updateTimeGe: fifteenDaysAgo,
        updateTimeLt: now,
        pageSize:     100,
        sortField:    'update_time',
        sortOrder:    'DESC',
      });
      console.log(`[sync] TikTok update_time (15d): ${updatedList.length} order(s)`);
      for (const o of updatedList) {
        if (!o?.id) continue;
        const id = String(o.id);
        const prev = byOrderId.get(id);
        if (!prev || Number(o.update_time || 0) >= Number(prev.update_time || 0)) {
          byOrderId.set(id, o);
        }
      }
    } catch (err) {
      console.warn(`[sync] TikTok update_time pass failed: ${err.message}`);
      warnings.push(`tiktok/update_time: ${err.message}`);
      unansweredStatuses.add('PROCESSED');
    }

    // Fail the sync cleanly if BOTH passes errored (e.g., revoked token / network down)
    if (warnings.length >= 2 && byOrderId.size === 0) {
      throw new Error(warnings.join(' | '));
    }

    console.log(`[sync] TikTok total unique orders: ${byOrderId.size} in ${secondsSince(listStartedAt)}s`);

    tiktokSeenIds = new Set(byOrderId.keys());
    const tiktokStatusMap = new Map();

    // TikTok's /order/202309/orders/search returns full order objects (items,
    // packages, recipient address, tracking, SLA), so we expand directly.
    orders = [...byOrderId.values()].flatMap((o) => {
      const rows = expandTikTokOrderToPackages(o);
      if (rows[0]?.status) {
        tiktokStatusMap.set(String(o.id), rows[0].status);
      }
      return rows.map((row) => ({
        ...row,
        status: row.status || 'READY_TO_SHIP',
      }));
    });

    shopeeStatuses = tiktokStatusMap;
  } else {
    throw new Error(`Unsupported platform: ${store.platform}`);
  }

  console.log(`[sync] Fetched ${orders.length} orders from ${store.platform} for store ${storeId}`);

  const { created, updated, changes } = await upsertOrderRows(storeId, orders);
  if (changes.length > 0) {
    await emitOrderEvents(store, changes);
  }

  // Anything the platform did not hand back this run is still sitting in the
  // database with whatever status it had last time — reconcile stale rows.
  let reconciled = 0;
  if (store.platform === 'SHOPEE' && shopeeSeenSns) {
    reconciled = await reconcileUnseenShopeeOrders(store, accessToken, shopeeSeenSns);
  } else if (store.platform === 'TIKTOK' && tiktokSeenIds && tiktokShopCipher) {
    reconciled = await reconcileUnseenTikTokOrders(store, accessToken, tiktokShopCipher, tiktokSeenIds);
  }

  // Does what we now hold actually agree with what the marketplace reported?
  let syncCheck = null;
  if ((store.platform === 'SHOPEE' || store.platform === 'TIKTOK') && shopeeStatuses) {
    try {
      const localRows = await prisma.order.findMany({
        where: { storeId },
        select: { orderId: true, status: true },
        distinct: ['orderId'],
      });
      syncCheck = buildSyncCheck({
        shopeeStatuses,
        localRows,
        unanswered: [...unansweredStatuses],
      });
      console.log(`[sync] Check for store ${storeId} (${store.platform}): ${syncCheck.matched ? 'cocok' : 'ADA SELISIH'}` +
        (syncCheck.missingLocally ? ` — ${syncCheck.missingLocally} pesanan tidak tersimpan` : ''));
    } catch (err) {
      // A diagnostic must never be able to fail the sync it is diagnosing.
      console.warn(`[sync] Could not build the sync check for store ${storeId}: ${err.message}`);
    }
  }

  await prisma.store.update({
    where: { id: storeId },
    data:  {
      lastSyncAt: new Date(),
      ...(syncCheck ? { lastSyncCounts: JSON.stringify(syncCheck) } : {}),
    },
  });

  console.log(`[sync] Completed sync for store ${storeId}: ${created} created, ${updated} updated, ${reconciled} reconciled in ${secondsSince(runStartedAt)}s`);
  return { storeId, total: orders.length, created, updated, reconciled, warnings };
}

/**
 * Write a batch of fetched rows into the database.
 *
 * Extracted so the reconciliation pass writes through exactly the same rules as
 * the main sync — a second, near-identical loop is how the two drift apart.
 *
 * @param {string} storeId
 * @param {Object[]} orders - Rows from expandShopeeOrderToPackages (or TikTok)
 * @returns {Promise<{created: number, updated: number}>}
 */
async function upsertOrderRows(storeId, orders) {
  let created = 0;
  let updated = 0;
  let adopted = 0;
  const changes = [];

  // How many package rows this batch carries per order. A single-package order
  // is the only case where a placeholder row can be matched to a package
  // without guessing — see the adoption step below.
  const rowsPerOrder = new Map();
  for (const o of orders) {
    rowsPerOrder.set(o.orderId, (rowsPerOrder.get(o.orderId) || 0) + 1);
  }

  for (const orderData of orders) {
    const packageNumber = orderData.packageNumber || '';

    let existing = await prisma.order.findUnique({
      where: {
        storeId_orderId_packageNumber: { storeId, orderId: orderData.orderId, packageNumber },
      },
    });

    // Rows are keyed by package number, so an order whose reported number
    // changes does not update its row — it creates a second one and strands the
    // first, which then keeps its stale status forever because nothing writes
    // to it again.
    //
    // This is not hypothetical, and it moves in both directions. Pass 0 was
    // failing on every sync, so orders whose get_order_detail carries no
    // package_list were all stored under the empty placeholder; now that the
    // package index works they arrive with a real number. The reconciliation
    // pass has no index at all, so the same order can come back with the
    // placeholder again.
    //
    // When both sides describe exactly one package, they are describing the
    // same package — so re-key the existing row rather than duplicating it.
    // Split orders are left alone: with several packages on each side there is
    // no way to pair them without guessing.
    if (!existing && rowsPerOrder.get(orderData.orderId) === 1) {
      const siblings = await prisma.order.findMany({
        where: { storeId, orderId: orderData.orderId },
      });

      if (siblings.length === 1) {
        // Re-keying makes it the exact-key match, so the update branch below
        // fills in the rest of the fields as it would for any other row.
        existing = await prisma.order.update({
          where: { id: siblings[0].id },
          data: { packageNumber },
        });
        adopted++;
        console.log(`[sync] Re-keyed ${orderData.orderId}: package "${siblings[0].packageNumber}" → "${packageNumber}"`);
      }
    }

    if (!existing) {
      // Two syncs for the same store can overlap (manual click while the
      // scheduled run is in flight). Let the unique constraint arbitrate and
      // fall through to an update rather than failing the whole sync.
      try {
        const createdRow = await prisma.order.create({
          data: {
            orderId:         orderData.orderId,
            storeId,
            packageNumber,
            buyerName:       orderData.buyerName,
            buyerUsername:   orderData.buyerUsername || null,
            buyerUserId:     orderData.buyerUserId || null,
            buyerAddress:    orderData.buyerAddress,
            buyerPhone:      orderData.buyerPhone,
            buyerCity:       orderData.buyerCity,
            buyerProvince:   orderData.buyerProvince,
            buyerPostalCode: orderData.buyerPostalCode,
            buyerNote:       orderData.buyerNote    || null,
            paymentMethod:   orderData.paymentMethod || null,
            items:           JSON.stringify(Array.isArray(orderData.items) ? orderData.items : []),
            shippingCourier: orderData.shippingCourier,
            shippingService: orderData.shippingService,
            trackingNumber:  orderData.trackingNumber,
            logisticsStatus: orderData.logisticsStatus || null,
            logisticsChannelId: orderData.logisticsChannelId ?? null,
            status:          orderData.status,
            shipByDate:      orderData.shipByDate || null,
            orderDate:       orderData.orderDate,
          },
        });
        changes.push({ event: 'order.created', order: createdRow });
        created++;
        continue;
      } catch (err) {
        if (err.code !== 'P2002') throw err;
        console.warn(`[sync] Concurrent insert for ${orderData.orderId}/${packageNumber || '(default)'} — updating instead`);
      }
    }

    {
      const row = existing || await prisma.order.findUnique({
        where: {
          storeId_orderId_packageNumber: { storeId, orderId: orderData.orderId, packageNumber },
        },
      });
      if (!row) continue;

      const updatedRow = await prisma.order.update({
        where: { id: row.id },
        data: {
          status:          orderData.status,
          // Never let a later sync blank out a tracking number or fulfillment
          // state we already have — Shopee omits them while the 3PL catches up.
          logisticsStatus: orderData.logisticsStatus ?? row.logisticsStatus,
          logisticsChannelId: orderData.logisticsChannelId ?? row.logisticsChannelId,
          trackingNumber:  orderData.trackingNumber || row.trackingNumber,
          shippingCourier: orderData.shippingCourier || row.shippingCourier,
          items:           JSON.stringify(Array.isArray(orderData.items) ? orderData.items : []),
          buyerUsername:   orderData.buyerUsername ?? row.buyerUsername,
          buyerNote:       orderData.buyerNote    ?? row.buyerNote,
          buyerUserId:     orderData.buyerUserId  ?? row.buyerUserId,
          paymentMethod:   orderData.paymentMethod ?? row.paymentMethod,
          // Same rule as tracking above: Shopee stops reporting a deadline once
          // the parcel ships, and blanking it would erase the only record of
          // whether the order was sent on time.
          shipByDate:      orderData.shipByDate ?? row.shipByDate,
        },
      });
      const event = classifyOrderChange(row, updatedRow);
      if (event) {
        changes.push({ event, order: updatedRow, previousStatus: row.status });
      }
      updated++;
    }
  }

  if (adopted > 0) {
    console.log(`[sync] Re-keyed ${adopted} row(s) rather than duplicating them`);
  }

  return { created, updated, adopted, changes };
}

/** Local statuses that still expect an operator to act, so drift is expensive. */
// UNPAID belongs here even though nothing can be done to such an order yet.
// Shopee auto-cancels orders the buyer never pays for, and once that happens
// the order stops appearing in the UNPAID pass — so without reconciliation the
// row keeps claiming UNPAID forever, inflating the order count and hiding the
// cancellation.
// IN_CANCEL belongs here for the same reason UNPAID does: the moment the buyer
// withdraws the request or the window closes, Shopee stops listing it and the
// row would otherwise claim "Minta Batal" forever.
const ACTIONABLE_STATUSES = ['UNPAID', 'READY_TO_SHIP', 'RETRY_SHIP', 'PROCESSED', 'IN_CANCEL'];

/**
 * Statuses that have stopped being work but have not stopped changing.
 *
 * A shipped parcel still becomes COMPLETED, or gets cancelled or returned — and
 * nothing here ever noticed. `SHIPPED` was absent from the list below, so once
 * a row reached it no sync ever read that order again: it stayed "Dikirim"
 * forever, months after the buyer received it. Three visible consequences, all
 * from this one gap — the Dikirim tab grew without bound and could never match
 * Seller Centre, the dashboard's "Selesai" tile was structurally always zero,
 * and nothing in the app could tell that a parcel had arrived.
 *
 * Kept separate from ACTIONABLE_STATUSES because the two are not equally
 * urgent: an actionable order drifting means an operator acting on wrong
 * information, while a shipped one drifting is a number being wrong. When the
 * budget is tight, the operator wins.
 */
const SETTLING_STATUSES = ['SHIPPED', 'TO_CONFIRM_RECEIVE'];

/** Ceiling on re-reads per sync, so reconciliation cannot dominate the run. */
const RECONCILE_LIMIT = 200;

/**
 * Split the re-read budget between orders that still need a decision and
 * orders that are merely settling.
 *
 * Actionable orders take the budget first and, when there are more of them
 * than the ceiling allows, take all of it. Shipped orders are drained with
 * whatever is left, oldest-untouched first, so a shop with a long history of
 * stale rows works through it across runs instead of in one enormous sync.
 *
 * @param {string[]} actionable - Unseen order_sns still awaiting an operator
 * @param {string[]} settling - Unseen order_sns already shipped
 * @param {number} [limit=RECONCILE_LIMIT]
 * @returns {{ orderSns: string[], deferred: number, fromSettling: number }}
 */
function planReconciliation(actionable, settling, limit = RECONCILE_LIMIT) {
  const orderSns = actionable.slice(0, limit);
  const room = limit - orderSns.length;
  const fromSettling = room > 0 ? settling.slice(0, room) : [];

  return {
    orderSns: [...orderSns, ...fromSettling],
    deferred: (actionable.length - orderSns.length) + (settling.length - fromSettling.length),
    fromSettling: fromSettling.length,
  };
}

/**
 * Re-read orders that are still actionable locally but did not come back in
 * this sync run.
 *
 * The main loop only ever writes what Shopee returned, so a row Shopee stopped
 * handing back keeps its old status forever. That happens for two reasons, and
 * both have been seen here:
 *
 *   - A whole status pass fails. `get_order_list` is fetched one status at a
 *     time and a rejection is only warned about, so if the PROCESSED pass falls
 *     over, every order that just moved to PROCESSED is simply missing from the
 *     run — and its row goes on claiming READY_TO_SHIP.
 *   - The order moved to a status nothing fetches, or aged out of the 15-day
 *     create_time window without landing in the update_time passes.
 *
 * Oldest-untouched first, so a backlog is worked through across runs rather
 * than the same head of the list being re-read every time.
 *
 * @param {Object} store
 * @param {string} accessToken
 * @param {Set<string>} seenOrderSns - order_sn values this run already wrote
 * @returns {Promise<number>} How many order_sns were re-read
 */
async function reconcileUnseenShopeeOrders(store, accessToken, seenOrderSns) {
  // Filtered in JS rather than with a `notIn`: the seen set runs to thousands
  // of order_sns on a busy shop, and that becomes an enormous SQL statement.
  const unseenIn = async (statuses) => {
    const rows = await prisma.order.findMany({
      where: { storeId: store.id, status: { in: statuses } },
      select: { orderId: true },
      distinct: ['orderId'],
      orderBy: { updatedAt: 'asc' },
    });
    return rows.map(r => r.orderId).filter(sn => !seenOrderSns.has(sn));
  };

  const actionable = await unseenIn(ACTIONABLE_STATUSES);
  // Only queried when there is budget left for them, so a shop drowning in
  // actionable drift does not pay for a second scan it cannot act on.
  const settling = actionable.length >= RECONCILE_LIMIT ? [] : await unseenIn(SETTLING_STATUSES);

  const { orderSns: unseen, deferred, fromSettling } = planReconciliation(actionable, settling);

  if (unseen.length === 0) return 0;

  console.log(`[sync] Reconciling ${unseen.length} order(s) Shopee did not return this run` +
    ` (${unseen.length - fromSettling} still actionable, ${fromSettling} already shipped)` +
    (deferred > 0 ? ` — ${deferred} more next run` : ''));

  const reconcileStartedAt = Date.now();
  let reconciled = 0;

  // Left sequential on purpose: each chunk writes rows for this store, and
  // overlapping upserts on the same shop buy little (the pass is capped at
  // RECONCILE_LIMIT) for a real risk of contending on the same rows. The
  // expensive part inside it — the tracking backfill — is already concurrent.
  for (let i = 0; i < unseen.length; i += 50) {
    const chunk = unseen.slice(i, i + 50);

    try {
      const resp = await shopeeService.getOrderDetail(accessToken, store.shopId, chunk);
      const details = resp.response?.order_list || [];

      // No invented status here. The old fallback to READY_TO_SHIP was harmless
      // while only actionable orders were reconciled; now that a delivered
      // order can pass through, guessing would drag it back into "Perlu
      // Dikirim" as work nobody has to do. Leaving the row untouched is the
      // honest answer to a detail call that came back without a status.
      const refreshed = details.flatMap(o => expandShopeeOrderToPackages(o)).filter((row) => {
        if (row.status) return true;
        console.warn(`[sync] Reconciliation: ${row.orderId} returned no order_status — left as it was rather than guessed`);
        return false;
      });

      await backfillShopeeTracking(accessToken, store.shopId, refreshed);
      const { changes } = await upsertOrderRows(store.id, refreshed);
      if (changes.length > 0) {
        await emitOrderEvents(store, changes);
      }

      reconciled += details.length;
    } catch (err) {
      // Best effort by design: the main sync already succeeded, and failing it
      // now would throw away the orders it did write.
      console.warn(`[sync] Reconciliation chunk of ${chunk.length} failed: ${err.message}`);
    }
  }

  console.log(`[sync] Reconciled ${reconciled}/${unseen.length} order(s) in ${secondsSince(reconcileStartedAt)}s`);
  return reconciled;
}

/**
 * Re-read TikTok orders that are still actionable or settling locally but were
 * not returned in the 15-day search passes, so delivered/cancelled/completed
 * rows never go stale indefinitely.
 */
async function reconcileUnseenTikTokOrders(store, accessToken, shopCipher, seenOrderIds) {
  const unseenIn = async (statuses) => {
    const rows = await prisma.order.findMany({
      where: { storeId: store.id, status: { in: statuses } },
      select: { orderId: true },
      distinct: ['orderId'],
      orderBy: { updatedAt: 'asc' },
    });
    return rows.map((r) => r.orderId).filter((id) => !seenOrderIds.has(id));
  };

  const actionable = await unseenIn(ACTIONABLE_STATUSES);
  const settling = actionable.length >= RECONCILE_LIMIT ? [] : await unseenIn(SETTLING_STATUSES);
  const { orderSns: unseen, deferred, fromSettling } = planReconciliation(actionable, settling);

  if (unseen.length === 0) return 0;

  console.log(`[sync] Reconciling ${unseen.length} TikTok order(s) not returned this run` +
    ` (${unseen.length - fromSettling} actionable, ${fromSettling} settling)` +
    (deferred > 0 ? ` — ${deferred} more next run` : ''));

  const reconcileStartedAt = Date.now();
  let reconciled = 0;

  for (let i = 0; i < unseen.length; i += 50) {
    const chunk = unseen.slice(i, i + 50);
    try {
      const resp = await tiktokService.getOrderDetail(accessToken, shopCipher, chunk);
      const details = resp.orders || [];
      const refreshed = details
        .flatMap((o) => expandTikTokOrderToPackages(o))
        .filter((row) => Boolean(row.status));

      const { changes } = await upsertOrderRows(store.id, refreshed);
      if (changes.length > 0) {
        await emitOrderEvents(store, changes);
      }
      reconciled += details.length;
    } catch (err) {
      console.warn(`[sync] TikTok reconciliation chunk of ${chunk.length} failed: ${err.message}`);
    }
  }

  console.log(`[sync] Reconciled ${reconciled}/${unseen.length} TikTok order(s) in ${secondsSince(reconcileStartedAt)}s`);
  return reconciled;
}

/**
 * Sync a store and record the outcome on the store row.
 *
 * The result has to be persisted: when sync runs on the queue nobody is waiting
 * on the HTTP response, so a failure would otherwise exist only in worker logs
 * and the UI would show an empty order list indistinguishable from success.
 *
 * @param {string} storeId
 * @returns {Promise<{ storeId, total, created, updated }>}
 */
async function syncStore(storeId) {
  // A repeatable job can outlive the store it belongs to: BullMQ keeps firing
  // until the repeat key is removed, and that removal is best-effort (it is
  // skipped entirely when Redis is unreachable). Without this check a store the
  // admin disconnected would go on pulling orders every interval. Skipping is
  // deliberate rather than throwing — a disabled store is not a sync failure,
  // so its recorded sync state is left untouched.
  const state = await prisma.store.findUnique({
    where: { id: storeId },
    select: { isActive: true },
  });

  if (!state) {
    console.warn(`[sync] Store ${storeId} no longer exists — skipping`);
    return { storeId, total: 0, created: 0, updated: 0, skipped: 'missing' };
  }

  if (!state.isActive) {
    console.log(`[sync] Store ${storeId} is deactivated — skipping sync`);
    return { storeId, total: 0, created: 0, updated: 0, skipped: 'inactive' };
  }

  await prisma.store.update({
    where: { id: storeId },
    data: { lastSyncAttemptAt: new Date() },
  }).catch(() => { /* store may have been deleted mid-flight */ });

  try {
    const result = await runStoreSync(storeId);

    // A run that lost a status pass finished, but not completely: the orders in
    // that status were never refreshed. Recording it as a plain OK is what let
    // stale rows accumulate unnoticed, so it gets its own state.
    const partial = Array.isArray(result.warnings) && result.warnings.length > 0;

    if (partial) {
      console.warn(`[sync] Store ${storeId} finished with ${result.warnings.length} incomplete pass(es)`);
    }

    // Stok otomatis: take stock for newly paid orders, give it back for
    // cancelled ones. A no-op while the feature is off, and it never throws.
    // Required here rather than at the top because it pulls in stockPush,
    // which requires this module — a top-level require would hand it a
    // half-built exports object.
    await require('./orderStock.js').applyOrderStock(storeId);

    await prisma.store.update({
      where: { id: storeId },
      data: {
        lastSyncStatus: partial ? 'PARTIAL' : 'OK',
        // Column is plain text; keep it short enough to display in a banner
        lastSyncError: partial ? result.warnings.join(' | ').slice(0, 500) : null,
        needsReconnect: false,
      },
    });

    return result;
  } catch (err) {
    const message = err.message || String(err);
    const reconnect = isReconnectError(message);

    console.error(`[sync] Store ${storeId} failed: ${message}${reconnect ? ' (needs reconnect)' : ''}`);

    await prisma.store.update({
      where: { id: storeId },
      data: {
        lastSyncStatus: 'ERROR',
        // Column is plain text; keep it short enough to display in a toast
        lastSyncError: message.slice(0, 500),
        needsReconnect: reconnect,
      },
    }).catch((updateErr) => {
      console.error(`[sync] Could not record failure for store ${storeId}: ${updateErr.message}`);
    });

    throw err;
  }
}

/**
 * BullMQ-compatible job handler wrapper.
 * Call: handleSync(job) where job.data = { storeId }
 */
async function handleSync(job) {
  return syncStore(job.data.storeId);
}

module.exports = {
  syncStore,
  handleSync,
  ensureFreshToken,
  // Exported for testing: the package expansion is the one transformation here
  // that silently changes row counts, so it is worth exercising directly.
  expandShopeeOrderToPackages,
  expandTikTokOrderToPackages,
  mapTikTokStatus,
  aggregateTikTokLineItems,
  // Exported for testing: reads a response shape the KB does not document, so
  // its tolerance for variation is worth pinning down.
  extractTrackingResults,
  // Exported for testing: every concurrent phase of a sync runs through this, so
  // a bug in it (dropped item, lost order, ignored limit) would corrupt results
  // quietly rather than fail loudly.
  mapWithConcurrency,
  CALL_CONCURRENCY,
  // Exported for testing: decides which stale orders a run spends its re-read
  // budget on, and getting that priority wrong is invisible until an operator
  // acts on a status that was never refreshed.
  planReconciliation,
  SETTLING_STATUSES,
};

'use strict';

/**
 * fulfillment.js — write-side Shopee operations: arranging shipment, retrying a
 * failed pickup, cancelling, and obtaining the official Shopee AWB.
 *
 * Everything here follows shopee-order-management-kb.md. Two of its rules shape
 * the whole module:
 *
 *   Rule #1 — never act on a locally cached status. Every write re-reads the
 *             live order from Shopee first.
 *   Rule #6 — ship_order is not idempotent. A package already in
 *             LOGISTICS_REQUEST_CREATED must not be shipped again.
 */

const fs   = require('fs');
const path = require('path');
const { PDFDocument } = require('pdf-lib');

const prisma        = require('../prisma/client.js');
const shopeeService = require('./shopee.js');
const tiktokService = require('./tiktok.js');
const {
  ensureFreshToken,
  expandShopeeOrderToPackages,
  expandTikTokOrderToPackages,
  mapWithConcurrency,
  CALL_CONCURRENCY,
} = require('./syncDirect.js');
const { ensureTikTokShopCipher } = require('./tokens.js');
const { isDropoffOnlyCourier, modePreferenceFor } = require('../utils/couriers.js');
const { classifyOrderChange, emitOrderEvents } = require('./outboundWebhooks.js');

/** Emit one outbound webhook event if an order row meaningfully changed. */
async function emitSingleOrderChange(store, before, after) {
  const event = classifyOrderChange(before, after);
  if (event) {
    await emitOrderEvents(store, [{ event, order: after, previousStatus: before?.status || null }]);
  }
}

const config = require('../config/index.js');

const AWB_DIR = path.join(config.storage.dir, 'awb');

// ── Fulfillment status sets (KB §3.2) ─────────────────────────────────────────

/** Shipment has been arranged; the AWB exists and the parcel is still with us. */
const AWB_PRINTABLE = new Set([
  'LOGISTICS_REQUEST_CREATED',
  'LOGISTICS_PICKUP_RETRY',
]);

/** Shipment not arranged yet — there is nothing to print (KB §7.3). */
const AWB_TOO_EARLY = new Set([
  'LOGISTICS_NOT_START',
  'LOGISTICS_READY',
  'LOGISTICS_PENDING_ARRANGE',
]);

/** Parcel already handed over, delivered, or dead — printing window closed. */
const AWB_TOO_LATE = new Set([
  'LOGISTICS_PICKUP_DONE',
  'LOGISTICS_DELIVERY_DONE',
  'LOGISTICS_DELIVERY_FAILED',
  'LOGISTICS_LOST',
  'LOGISTICS_INVALID',
  'LOGISTICS_REQUEST_CANCELED',
  'LOGISTICS_PICKUP_FAILED',
  'LOGISTICS_COD_REJECTED',
]);

// ── Errors ────────────────────────────────────────────────────────────────────

/**
 * Create an error carrying an HTTP status so routes can translate it directly
 * instead of every caller re-deriving one from the message.
 */
function fail(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function assertShopeeOnly(store, actionName) {
  if (store?.platform !== 'SHOPEE') {
    throw fail(400, `${actionName} saat ini hanya tersedia untuk toko Shopee (toko ini: ${store?.platform || 'unknown'})`);
  }
}

/** Format a TikTok pickup slot Unix range (seconds) into a readable WIB label. */
function formatTikTokSlot(startSec, endSec) {
  try {
    const start = new Date(Number(startSec) * 1000);
    const end = new Date(Number(endSec) * 1000);
    const dateStr = start.toLocaleDateString('id-ID', {
      day: '2-digit',
      month: 'short',
      timeZone: 'Asia/Jakarta',
    });
    const t1 = start.toLocaleTimeString('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Jakarta',
    });
    const t2 = end.toLocaleTimeString('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Jakarta',
    });
    return `${dateStr}, ${t1}–${t2} WIB`;
  } catch {
    return `${startSec}–${endSec}`;
  }
}

// ── Context loading ───────────────────────────────────────────────────────────

/**
 * Load an order row together with its store and a guaranteed-fresh token.
 * For TikTok stores, also ensures `shopCipher` is populated.
 *
 * @param {string} orderRowId - Local Order.id (not the marketplace order_sn)
 * @returns {Promise<{ order: Object, store: Object, accessToken: string, shopCipher: string|null }>}
 */
async function loadContext(orderRowId) {
  const order = await prisma.order.findUnique({
    where: { id: orderRowId },
    include: { store: true },
  });

  if (!order) throw fail(404, 'Order not found');
  if (!order.store) throw fail(500, `Order ${orderRowId} has no store attached`);
  if (!['SHOPEE', 'TIKTOK'].includes(order.store.platform)) {
    throw fail(400, `Fulfillment actions are only supported for Shopee and TikTok stores (this one is ${order.store.platform})`);
  }

  const accessToken = await ensureFreshToken(order.store);
  const shopCipher = order.store.platform === 'TIKTOK'
    ? await ensureTikTokShopCipher(order.store, accessToken)
    : null;
  return { order, store: order.store, accessToken, shopCipher };
}

/**
 * Re-read the authoritative order and package state from the marketplace.
 *
 * @param {Object} ctx - From loadContext
 * @returns {Promise<{ orderStatus: string|null, logisticsStatus: string|null, isShipmentArranged: boolean|null, packageListEmpty: boolean, trackingNumber: string|null, packageId?: string|null, itemList: Array, packageCount: number, raw: Object }>}
 */
async function fetchLiveState(ctx) {
  const { order, store, accessToken, shopCipher } = ctx;

  if (store.platform === 'TIKTOK') {
    const resp = await tiktokService.getOrderDetail(accessToken, shopCipher, [order.orderId]);
    const detail = resp.orders?.[0];
    if (!detail) {
      throw fail(404, `TikTok Shop tidak menemukan pesanan ${order.orderId} di toko ini`);
    }

    const expanded = expandTikTokOrderToPackages(detail);
    const matched = (order.packageNumber
      ? expanded.find((r) => r.packageNumber === order.packageNumber)
      : expanded[0]) || expanded[0];

    const packageId = matched?.packageNumber || order.packageNumber || null;
    const logisticsStatus = matched?.logisticsStatus || null;
    const orderStatus = matched?.status || null;
    const isShipmentArranged = orderStatus === 'PROCESSED' ||
      (Boolean(logisticsStatus) && !AWB_TOO_EARLY.has(logisticsStatus));

    return {
      orderStatus,
      logisticsStatus,
      isShipmentArranged,
      packageListEmpty: !packageId,
      trackingNumber:   matched?.trackingNumber || null,
      packageId,
      itemList:         detail.line_items || [],
      packageCount:     expanded.length,
      raw:              detail,
    };
  }

  const resp = await shopeeService.getOrderDetail(accessToken, store.shopId, [order.orderId]);
  const detail = resp.response?.order_list?.[0];

  if (!detail) {
    throw fail(404, `Shopee has no order ${order.orderId} for this shop`);
  }

  const packages = Array.isArray(detail.package_list) ? detail.package_list : [];
  // Match the specific package this row represents; a single-package order has
  // an empty packageNumber locally and exactly one entry here.
  const pkg = order.packageNumber
    ? packages.find(p => String(p.package_number || '') === order.packageNumber)
    : packages[0];

  let logisticsStatus = pkg?.logistics_status || null;
  let isShipmentArranged = null;

  // get_package_detail is the authoritative per-package read (KB Rule #1
  // sanctions either endpoint), and the only source of `is_shipment_arranged`.
  //
  // That flag matters more than it looks. Shopee's own ship_order FAQ warns that
  // fulfillment_status lags: a package whose shipment was just arranged can
  // still report LOGISTICS_READY for a while, and shipping it again on the
  // strength of that is a guaranteed rejection. Their stated rule is to ship
  // only when fulfillment_status is LOGISTICS_READY *and* is_shipment_arranged
  // is false. Those wasted calls count against the ship_order success rate
  // Shopee holds us to, so the read is worth an extra request on a write path.
  //
  // Called for every order with a package number, not just split ones — the
  // number itself is valid either way, it is only ship_order that refuses it
  // for an unsplit order (see packageNumberForLogistics).
  // The package_number this very read just returned from Shopee — not the
  // locally stored one. They can disagree in the one direction that matters: an
  // unsplit order is deliberately kept as packageNumber="" locally (schema
  // comment: "the order's single/default package"), so gating this lookup on
  // the local column skipped it for the majority of orders and left them
  // checked only by the coarser, laggier order-level fields. Shopee's own
  // ship_order compliance guidance names this directly: verify readiness at the
  // package level via get_package_detail's is_shipment_arranged, not the order
  // level — a stale fulfillment_status still reporting LOGISTICS_READY on a
  // package whose shipment was already arranged is a guaranteed rejection, and
  // those rejections are what count against the ship_order success rate.
  const livePackageNumber = pkg?.package_number ? String(pkg.package_number) : order.packageNumber;

  // An empty package_list is Shopee's other named cause: "the order is still in
  // the process of logistics channel allocation". There is no package_number to
  // look up yet, so this is recorded rather than silently falling through to an
  // order-level check that would let a ship_order attempt past it.
  const packageListEmpty = packages.length === 0;

  if (livePackageNumber) {
    try {
      const pkgResp = await shopeeService.getPackageDetail(accessToken, store.shopId, [livePackageNumber]);
      const pkgDetail = pkgResp.response?.package_list?.[0] || pkgResp.response?.[0];

      // Shopee names it fulfillment_status here and logistics_status elsewhere
      const pkgStatus = pkgDetail?.fulfillment_status || pkgDetail?.logistics_status;
      if (pkgStatus) {
        if (pkgStatus !== logisticsStatus) {
          console.log(`[fulfillment] ${order.orderId}/${livePackageNumber}: package detail reports ${pkgStatus} (order detail said ${logisticsStatus || 'nothing'})`);
        }
        logisticsStatus = pkgStatus;
      }

      if (typeof pkgDetail?.is_shipment_arranged === 'boolean') {
        isShipmentArranged = pkgDetail.is_shipment_arranged;
      }
    } catch (err) {
      console.warn(`[fulfillment] get_package_detail unavailable for ${livePackageNumber}, using order detail: ${err.message}`);
    }
  }

  return {
    orderStatus:     detail.order_status || null,
    logisticsStatus,
    // null when Shopee did not tell us — treated as "unknown", never as "false"
    isShipmentArranged,
    packageListEmpty,
    trackingNumber:  detail.tracking_number || null,
    itemList:        detail.item_list || [],
    packageCount:    packages.length,
    raw:             detail,
  };
}

/**
 * Whether a package has already had its shipment arranged.
 *
 * `is_shipment_arranged` is authoritative when Shopee supplies it; the
 * fulfillment status is the fallback for when it does not.
 *
 * @param {Object} live - fetchLiveState result
 * @returns {boolean}
 */
function shipmentAlreadyArranged(live) {
  // Either signal saying "arranged" is enough. A false flag is not allowed to
  // override a status that is plainly past the shipping stage.
  const byStatus = Boolean(live.logisticsStatus) && !AWB_TOO_EARLY.has(live.logisticsStatus);
  return live.isShipmentArranged === true || byStatus;
}

// ── package_number gating ─────────────────────────────────────────────────────

/**
 * Count how many local package rows exist per order_sn.
 *
 * @param {string} storeId
 * @param {string[]} orderSns
 * @returns {Promise<Map<string, number>>}
 */
async function countPackageRows(storeId, orderSns) {
  const rows = await prisma.order.findMany({
    where: { storeId, orderId: { in: [...new Set(orderSns)] } },
    select: { orderId: true },
  });

  const counts = new Map();
  for (const row of rows) counts.set(row.orderId, (counts.get(row.orderId) || 0) + 1);
  return counts;
}

/**
 * The `package_number` to send on a logistics call, or `undefined`.
 *
 * get_order_detail returns a package_number even for an order that was never
 * split, and the sync stores it — but Shopee rejects that number on ship_order
 * ("Please don't request with package_number for this unsplit order"). Since an
 * unsplit order has exactly one package, omitting the number targets the same
 * package and is accepted everywhere, so it is only ever sent for a genuine
 * split.
 *
 * @param {Object} order - Local order row
 * @param {Object} [live] - fetchLiveState result; authoritative when present
 * @returns {Promise<string|undefined>}
 */
async function packageNumberForLogistics(order, live) {
  if (!order.packageNumber) return undefined;

  if (live && typeof live.packageCount === 'number' && live.packageCount > 0) {
    return live.packageCount > 1 ? order.packageNumber : undefined;
  }

  const counts = await countPackageRows(order.storeId, [order.orderId]);
  return (counts.get(order.orderId) || 1) > 1 ? order.packageNumber : undefined;
}

/**
 * Persist whatever the live read told us, so the local row stops drifting even
 * when the action itself fails.
 */
async function syncRowFromLiveState(orderRowId, live, extra = {}) {
  const data = { ...extra };
  if (live.orderStatus)     data.status = live.orderStatus;
  if (live.logisticsStatus) data.logisticsStatus = live.logisticsStatus;
  if (live.trackingNumber)  data.trackingNumber = live.trackingNumber;

  if (Object.keys(data).length === 0) return null;
  return prisma.order.update({ where: { id: orderRowId }, data });
}

// ── Shipping ──────────────────────────────────────────────────────────────────

/**
 * Read Shopee's shipping parameters for one package.
 *
 * The part of the options call that is the same whether the shipment is being
 * arranged for the first time or re-scheduled after a failed collection — only
 * the guards in front of it differ, so only those live in the callers.
 *
 * @param {Object} ctx - loadContext result
 * @param {Object} live - fetchLiveState result
 * @returns {Promise<Object>}
 */
async function fetchShippingParameters(ctx, live) {
  if (ctx.store.platform === 'TIKTOK') {
    const packageId = live.packageId || ctx.order.packageNumber;
    let slotData = { canPickup: true, canDropOff: true, pickupSlots: [] };

    if (packageId) {
      try {
        slotData = await tiktokService.getHandoverTimeSlots(ctx.accessToken, ctx.shopCipher, packageId);
      } catch (err) {
        // In SEA (including Indonesia), TikTok manages collection settings in
        // Seller Center and handover_time_slots may return empty or refuse —
        // falling back cleanly still lets shipPackage run.
        console.warn(`[fulfillment] TikTok handover_time_slots unavailable for ${packageId}: ${err.message}`);
      }
    }

    const available = [];
    if (slotData.canPickup) available.push('pickup');
    if (slotData.canDropOff) available.push('dropoff');
    if (available.length === 0) available.push('pickup', 'dropoff');

    const dropoffOnly = isDropoffOnlyCourier(ctx.order.shippingCourier);
    const preference = modePreferenceFor(ctx.order.shippingCourier);
    const suggestedMode = preference.find((m) => available.includes(m)) || available[0] || 'pickup';

    const validSlots = (slotData.pickupSlots || [])
      .filter((s) => s && s.avaliable !== false && s.available !== false && s.start_time && s.end_time);

    const pickup = validSlots.length > 0
      ? {
        address_list: [{
          address_id: 1,
          address: 'Gudang TikTok Shop (Seller Center)',
          city: '',
          state: '',
          time_slot_list: validSlots.map((s) => ({
            pickup_time_id: `${s.start_time}:${s.end_time}`,
            date: Number(s.start_time),
            time_text: formatTikTokSlot(s.start_time, s.end_time),
          })),
        }],
      }
      : null;

    return {
      platform:           'TIKTOK',
      orderStatus:        live.orderStatus,
      logisticsStatus:    live.logisticsStatus,
      availableModes:     available,
      suggestedMode,
      dropoffOnly,
      pickupSlotOptional: validSlots.length === 0,
      courier:            ctx.order.shippingCourier || null,
      infoNeeded:         {},
      pickup,
      dropoff:            {},
      slug:               null,
    };
  }

  const pkgNumber = await packageNumberForLogistics(ctx.order, live);

  const resp = await shopeeService.getShippingParameter(
    ctx.accessToken, ctx.store.shopId, ctx.order.orderId, pkgNumber);

  const infoNeeded = resp.response?.info_needed || {};
  // A mode is on offer when its key is present, whatever the array holds — an
  // empty one means "no extra fields needed", not "unavailable".
  const available = ['pickup', 'dropoff', 'non_integrated']
    .filter(m => Object.prototype.hasOwnProperty.call(infoNeeded, m));

  // Logged because an empty info_needed is otherwise invisible: the dialog just
  // shows every mode greyed out with nothing to explain why Shopee offered none.
  console.log(`[fulfillment] Shipping options ${ctx.order.orderId} pkg=${pkgNumber || '(default)'} courier=${ctx.order.shippingCourier || '-'} info_needed=${JSON.stringify(infoNeeded)}`);

  // Pos and JNE do not collect (see utils/couriers.js), yet Shopee lists
  // `pickup` for them all the same and it is the first mode returned — so the
  // old `available[0]` suggested a collection that would never happen.
  const dropoffOnly = isDropoffOnlyCourier(ctx.order.shippingCourier);
  const preference  = modePreferenceFor(ctx.order.shippingCourier);
  const suggestedMode = preference.find((m) => available.includes(m)) || available[0] || null;

  return {
    orderStatus:     live.orderStatus,
    logisticsStatus: live.logisticsStatus,
    availableModes:  available,
    suggestedMode,
    // Advisory, not a veto: the courier's own name is the only evidence, and a
    // shop with a collection agreement we do not know about should still be
    // able to choose pickup deliberately.
    dropoffOnly,
    courier:         ctx.order.shippingCourier || null,
    infoNeeded,
    pickup:          resp.response?.pickup || null,
    dropoff:         resp.response?.dropoff || null,
    slug:            resp.response?.slug || null,
  };
}

/**
 * Fetch the shipping modes and pickup options Shopee will accept for a package.
 *
 * Feeds the UI so an operator can choose an address and time slot before
 * committing to `arrangeShipment`.
 *
 * @param {string} orderRowId
 * @returns {Promise<Object>}
 */
async function getShippingOptions(orderRowId) {
  const ctx = await loadContext(orderRowId);
  const live = await fetchLiveState(ctx);
  await syncRowFromLiveState(orderRowId, live);
  const platformName = ctx.store.platform === 'TIKTOK' ? 'TikTok Shop' : 'Shopee';

  if (live.orderStatus && !['READY_TO_SHIP', 'RETRY_SHIP'].includes(live.orderStatus)) {
    const hint = live.orderStatus === 'PROCESSED'
      ? ' — pengirimannya sudah diatur sebelumnya'
      : ' — pengiriman hanya bisa diatur saat READY_TO_SHIP atau RETRY_SHIP';
    throw fail(409, `Pesanan berstatus ${live.orderStatus} di ${platformName}${hint}. Status di daftar sudah diperbarui.`);
  }

  if (shipmentAlreadyArranged(live)) {
    throw fail(409, `Pengiriman paket ini sudah diatur sebelumnya (${live.logisticsStatus || 'is_shipment_arranged'}) — tidak perlu diatur ulang`);
  }

  if (live.logisticsStatus !== 'LOGISTICS_READY') {
    const reason = live.packageListEmpty
      ? `${platformName} belum melaporkan paket untuk pesanan ini — kemungkinan masih dalam penahanan (ON_HOLD) atau alokasi kurir`
      : `Paket belum siap dikirim (${live.logisticsStatus})`;
    throw fail(409, `${reason} — tunggu sampai ${platformName} menandainya siap diatur`);
  }

  return fetchShippingParameters(ctx, live);
}

/**
 * Pickup addresses and time slots for a package whose collection failed.
 *
 * A retry cannot go through `getShippingOptions`: that one refuses anything
 * already arranged, and a package in LOGISTICS_PICKUP_RETRY is arranged by
 * definition — its shipment exists, the courier simply never came. So the
 * dialog behind "Jadwalkan ulang pickup" asked a function guaranteed to reject
 * it, and every retry ended at "Pengiriman paket ini sudah diatur sebelumnya".
 *
 * Only pickup matters here. `update_shipping_order` takes an address and a slot
 * and nothing else (KB §3.3 transition 9); there is no drop-off retry.
 *
 * @param {string} orderRowId
 * @returns {Promise<Object>} Same shape as getShippingOptions
 */
async function getRetryShippingOptions(orderRowId) {
  const ctx = await loadContext(orderRowId);
  assertShopeeOnly(ctx.store, 'Penjadwalan ulang pickup');
  const live = await fetchLiveState(ctx);
  await syncRowFromLiveState(orderRowId, live);

  const retryable = live.orderStatus === 'RETRY_SHIP' || live.logisticsStatus === 'LOGISTICS_PICKUP_RETRY';
  if (!retryable) {
    throw fail(409, `Pesanan ini tidak sedang menunggu penjadwalan ulang penjemputan (status=${live.orderStatus}, logistik=${live.logisticsStatus}). Status di daftar sudah diperbarui.`);
  }

  return fetchShippingParameters(ctx, live);
}

/**
 * Arrange shipment for one package.
 *
 * Refuses to act unless Shopee currently reports the order as shippable, and
 * short-circuits when the package has already been arranged (KB Rule #6) —
 * in that case it only refreshes the tracking number.
 *
 * @param {string} orderRowId
 * @param {Object} [options={}]
 * @param {'pickup'|'dropoff'|'non_integrated'} [options.mode] - Auto-selected when omitted
 * @param {Object} [options.modeData={}]
 * @param {string} [options.userId] - Recorded as the operator who processed it
 * @param {boolean} [options.pollTracking=true] - Wait for the tracking number.
 *   Turned off for bulk runs, where five polls per order would dominate the
 *   whole operation; the next sync fills the numbers in instead.
 * @returns {Promise<Object>}
 */
async function arrangeShipment(orderRowId, options = {}) {
  const pollTracking = options.pollTracking !== false;
  const ctx = await loadContext(orderRowId);
  const live = await fetchLiveState(ctx);
  await syncRowFromLiveState(orderRowId, live);

  // ── TikTok Shop v2 (202309) fulfillment path ────────────────────────────────
  if (ctx.store.platform === 'TIKTOK') {
    if (shipmentAlreadyArranged(live)) {
      if (AWB_TOO_LATE.has(live.logisticsStatus)) {
        throw fail(409, `Paket sudah melewati tahap pengaturan pengiriman (${live.logisticsStatus})`);
      }
      const updated = await syncRowFromLiveState(orderRowId, live);
      return {
        alreadyArranged: true,
        logisticsStatus: live.logisticsStatus,
        trackingNumber:  live.trackingNumber,
        order:           updated,
      };
    }

    if (live.orderStatus && !['READY_TO_SHIP', 'RETRY_SHIP'].includes(live.orderStatus)) {
      throw fail(409, `Status pesanan di TikTok Shop adalah ${live.orderStatus}; hanya pesanan siap kirim (AWAITING_SHIPMENT) yang bisa diatur`);
    }

    if (live.logisticsStatus !== 'LOGISTICS_READY') {
      throw fail(409, `Paket TikTok belum siap dikirim (${live.logisticsStatus || 'ON_HOLD'}) — tunggu hingga berstatus Siap Kirim`);
    }

    const packageId = live.packageId || ctx.order.packageNumber;
    if (!packageId) {
      throw fail(409, 'TikTok Shop belum membuat package_id untuk pesanan ini — coba sinkron ulang beberapa saat lagi');
    }

    const mode = options.mode || (isDropoffOnlyCourier(ctx.order.shippingCourier) ? 'dropoff' : 'pickup');
    const handoverMethod = mode === 'dropoff' ? 'DROP_OFF' : mode === 'pickup' ? 'PICKUP' : undefined;

    let pickupSlot;
    const rawSlotId = options.modeData?.pickup_time_id;
    if (handoverMethod === 'PICKUP' && typeof rawSlotId === 'string' && rawSlotId.includes(':')) {
      const [startStr, endStr] = rawSlotId.split(':');
      const startNum = Number(startStr);
      const endNum = Number(endStr);
      if (Number.isFinite(startNum) && Number.isFinite(endNum) && startNum > 0 && endNum > startNum) {
        pickupSlot = { start_time: startNum, end_time: endNum };
      }
    }

    try {
      await tiktokService.shipPackage(ctx.accessToken, ctx.shopCipher, packageId, {
        handoverMethod,
        pickupSlot,
      });
    } catch (shipErr) {
      // In SEA (including Indonesia), TikTok deprecated handover_method on some
      // shipping profiles in favour of warehouse-level Seller Center settings.
      // If rejected for handover_method/pickup_slot, retry once with empty body.
      const msg = String(shipErr.message || '');
      if ((handoverMethod || pickupSlot) && /handover|pickup_slot|collection|invalid param/i.test(msg)) {
        console.warn(`[fulfillment] TikTok shipPackage rejected handover params (${msg}); retrying with Seller Center default`);
        await tiktokService.shipPackage(ctx.accessToken, ctx.shopCipher, packageId, {});
      } else {
        throw shipErr;
      }
    }

    // Re-read tracking number once the shipment is arranged (best-effort)
    let trackingNumber = live.trackingNumber || ctx.order.trackingNumber || null;
    if (pollTracking) {
      try {
        const after = await fetchLiveState(ctx);
        if (after.trackingNumber) trackingNumber = after.trackingNumber;
      } catch (err) {
        console.warn(`[fulfillment] Could not re-read TikTok tracking after ship for ${ctx.order.orderId}: ${err.message}`);
      }
    }

    const updated = await prisma.order.update({
      where: { id: orderRowId },
      data: {
        status:          'PROCESSED',
        logisticsStatus: 'LOGISTICS_REQUEST_CREATED',
        packageNumber:   packageId,
        trackingNumber:  trackingNumber || ctx.order.trackingNumber,
        processedAt:     new Date(),
        ...(options.userId ? { processedById: options.userId } : {}),
      },
    });

    console.log(`[fulfillment] Shipped TikTok ${ctx.order.orderId} pkg=${packageId} mode=${mode} tracking=${trackingNumber || '(pending)'}`);
    await emitSingleOrderChange(ctx.store, ctx.order, updated);
    return { alreadyArranged: false, mode, trackingNumber, order: updated };
  }

  const pkgNumber = await packageNumberForLogistics(ctx.order, live);

  // KB Rule #6 plus Shopee's own guidance: a second ship_order on an arranged
  // package is a guaranteed rejection, and rejections count against us.
  if (shipmentAlreadyArranged(live)) {
    if (AWB_TOO_LATE.has(live.logisticsStatus) && live.logisticsStatus !== 'LOGISTICS_PICKUP_RETRY') {
      throw fail(409, `Package is already past the shipping stage (${live.logisticsStatus})`);
    }

    console.log(`[fulfillment] ${ctx.order.orderId} already arranged (status=${live.logisticsStatus || 'unknown'} is_shipment_arranged=${live.isShipmentArranged}) — refreshing tracking only`);
    const tracking = pollTracking
      ? await shopeeService.pollTrackingNumber(ctx.accessToken, ctx.store.shopId, ctx.order.orderId, pkgNumber)
      : live.trackingNumber;

    const updated = await syncRowFromLiveState(orderRowId, live, tracking ? { trackingNumber: tracking } : {});
    return { alreadyArranged: true, logisticsStatus: live.logisticsStatus, trackingNumber: tracking, order: updated };
  }

  if (live.orderStatus && !['READY_TO_SHIP', 'RETRY_SHIP'].includes(live.orderStatus)) {
    throw fail(409, `Order status is ${live.orderStatus}; only READY_TO_SHIP or RETRY_SHIP can be shipped`);
  }

  // Shopee only accepts ship_order at LOGISTICS_READY. Sending it while the
  // package is still LOGISTICS_NOT_START or being allocated comes back as
  // "Package is not ready to ship" / "The order is being allocated" — avoidable
  // rejections that drag down the ship_order success rate Shopee measures us on.
  //
  // Failing closed on a null status too, not only a wrong one: the previous
  // `live.logisticsStatus &&` guard let an empty package_list (still being
  // allocated — package_list has nothing to report a status from yet) sail
  // through to ship_order, which is precisely the rejection Shopee's own
  // ship_order FAQ names as "The order is being allocated, please wait".
  if (live.logisticsStatus !== 'LOGISTICS_READY') {
    const reason = live.packageListEmpty
      ? 'Shopee belum melaporkan status paket ini — kemungkinan masih dialokasikan ke kurir'
      : `Paket belum siap dikirim (${live.logisticsStatus})`;
    throw fail(409, `${reason} — Shopee baru menerima pengaturan pengiriman saat status paket LOGISTICS_READY`);
  }

  const paramResp = await shopeeService.getShippingParameter(
    ctx.accessToken, ctx.store.shopId, ctx.order.orderId, pkgNumber);

  const infoNeeded = paramResp.response?.info_needed || {};
  // Only consulted when the caller did not choose: an explicit pickup on a
  // Pos/JNE order is left to stand, because the rule is the operators' own and
  // not something Shopee enforces.
  const mode = options.mode
    || shopeeService.pickShippingMode(infoNeeded, modePreferenceFor(ctx.order.shippingCourier));

  if (!Object.prototype.hasOwnProperty.call(infoNeeded, mode)) {
    throw fail(400, `Channel does not accept mode "${mode}" (accepts: ${Object.keys(infoNeeded).join(', ') || 'none'})`);
  }

  await shopeeService.shipOrder(ctx.accessToken, ctx.store.shopId, {
    orderSn:       ctx.order.orderId,
    packageNumber: pkgNumber,
    mode,
    modeData:      options.modeData || {},
    slug:          paramResp.response?.slug || undefined,
  });

  // The tracking number often lags the ship_order call (KB §9)
  const trackingNumber = pollTracking
    ? await shopeeService.pollTrackingNumber(ctx.accessToken, ctx.store.shopId, ctx.order.orderId, pkgNumber)
    : null;

  const updated = await prisma.order.update({
    where: { id: orderRowId },
    data: {
      status:          'PROCESSED',
      // KB §5.2: non_integrated skips straight to pickup-done
      logisticsStatus: mode === 'non_integrated' ? 'LOGISTICS_PICKUP_DONE' : 'LOGISTICS_REQUEST_CREATED',
      trackingNumber:  trackingNumber || ctx.order.trackingNumber,
      processedAt:     new Date(),
      ...(options.userId ? { processedById: options.userId } : {}),
    },
  });

  console.log(`[fulfillment] Shipped ${ctx.order.orderId} pkg=${ctx.order.packageNumber || '(default)'} mode=${mode} tracking=${trackingNumber || '(pending)'}`);
  await emitSingleOrderChange(ctx.store, ctx.order, updated);

  return { alreadyArranged: false, mode, trackingNumber, order: updated };
}

/**
 * Split a selection into batches that can share one set of shipping answers.
 *
 * A pickup time slot belongs to one courier's own schedule, and the pickup
 * address is a setting of one shop — so a selection spanning either cannot be
 * shipped with a single answer. Sending SiCepat's slot id along with an SPX
 * package is what Shopee rejects as "Pickup time is out of range".
 *
 * Keyed on the logistics channel where it is known. Rows synced before that
 * column existed, and those whose package list Shopee did not break down, have
 * none — the courier name is the fallback, since that is the distinction the
 * schedule actually follows.
 *
 * @param {Array<Object>} rows - Order rows including their store
 * @returns {Array<{key, storeId, storeName, courier, logisticsChannelId, orderRowIds}>}
 */
function groupRowsForShipping(rows) {
  const groups = new Map();

  for (const row of rows) {
    const courier = row.shippingCourier || 'Tanpa kurir';
    const channelKey = row.logisticsChannelId != null
      ? `ch:${row.logisticsChannelId}`
      : `name:${courier.toLowerCase()}`;
    const key = `${row.storeId}|${channelKey}`;

    if (!groups.has(key)) {
      groups.set(key, {
        key,
        storeId:            row.storeId,
        storeName:          row.store?.name || 'Toko',
        courier,
        logisticsChannelId: row.logisticsChannelId ?? null,
        orderRowIds:        [],
      });
    }
    groups.get(key).orderRowIds.push(row.id);
  }

  return [...groups.values()];
}

/**
 * Shipping modes, pickup addresses and time slots for a bulk shipment, one set
 * per courier and shop.
 *
 * This used to return a single answer taken from whichever order replied first,
 * and that answer was then applied to the whole selection — so a mixed-courier
 * batch had one courier's slot forced onto all of them, and every other courier
 * was rejected.
 *
 * A group that cannot answer does not sink the dialog: the selection easily
 * contains an order Shopee has moved on since the list was loaded. Each group
 * gets a few attempts, and one that still refuses is returned carrying its
 * reason so the operator can see which courier is stuck and why.
 *
 * @param {string[]} orderRowIds
 * @returns {Promise<{groups: Object[]}>}
 */
async function getMassShippingOptions(orderRowIds) {
  if (!Array.isArray(orderRowIds) || orderRowIds.length === 0) {
    throw fail(400, 'orderRowIds must be a non-empty array');
  }

  const rows = await prisma.order.findMany({
    where: { id: { in: orderRowIds } },
    include: { store: { select: { id: true, name: true } } },
  });

  if (rows.length === 0) throw fail(404, 'No orders found');

  const MAX_ATTEMPTS = 3;
  const groups = [];
  let lastError = null;

  for (const group of groupRowsForShipping(rows)) {
    let options = null;
    let groupError = null;

    for (const orderRowId of group.orderRowIds.slice(0, MAX_ATTEMPTS)) {
      try {
        options = await getShippingOptions(orderRowId);
        break;
      } catch (err) {
        console.warn(`[fulfillment] Mass shipping options: ${orderRowId} (${group.courier}) could not answer (${err.message})`);
        groupError = err;
        lastError = err;
      }
    }

    // Two different dead ends, and they need different words. Shopee refusing
    // to answer is a transient problem worth retrying; Shopee answering with no
    // mode at all is the channel saying this package cannot be arranged through
    // the API, which no amount of retrying will change.
    const answeredWithNothing = options && options.availableModes.length === 0;

    groups.push(options
      ? {
        ...group,
        platform:           options.platform || 'SHOPEE',
        pickupSlotOptional: Boolean(options.pickupSlotOptional),
        availableModes:     options.availableModes,
        suggestedMode:      options.suggestedMode,
        // Taken from the group's own courier rather than the sampled order, so
        // it holds even when that one order could not be read.
        dropoffOnly:        isDropoffOnlyCourier(group.courier),
        infoNeeded:         options.infoNeeded,
        pickup:             options.pickup,
        dropoff:            options.dropoff,
        ...(answeredWithNothing
          ? { error: 'Platform tidak menawarkan cara pengiriman apa pun untuk kurir ini — atur lewat Seller Centre' }
          : {}),
      }
      : {
        ...group,
        availableModes: [],
        suggestedMode:  null,
        dropoffOnly:    isDropoffOnlyCourier(group.courier),
        error:          groupError?.message || 'Tidak bisa mengambil opsi pengiriman',
      });
  }

  // Nothing at all could be arranged — a failure worth surfacing as one, rather
  // than an empty dialog the operator has to interpret. The reason comes from
  // the groups themselves, so it says which courier and why.
  if (groups.every((g) => g.availableModes.length === 0)) {
    const reasons = [...new Set(groups.map((g) => `${g.courier}: ${g.error}`))].join(' | ');
    throw lastError || fail(409, `Tidak ada pesanan terpilih yang bisa diatur pengirimannya — ${reasons}`);
  }

  return { groups };
}

/**
 * Arrange shipment for many packages.
 *
 * Runs the single-package flow once per order instead of calling
 * `mass_ship_order`. Shopee rejects our batch payload with "package_list is a
 * required field": its batch endpoints want a per-order `package_list` whose
 * exact shape we have not been able to confirm, and guessing at it on a live
 * shop costs a whole selection per attempt. The single-order endpoints are the
 * ones the KB documents and the ones already working here.
 *
 * The loop also removes the all-or-nothing failure mode that made this visible:
 * one malformed field used to take down every order in the batch, which is
 * exactly what happened. Now each order reports its own verdict.
 *
 * Sequential on purpose — fifty parallel ship_order calls against one shop is a
 * good way to meet Shopee's rate limiter.
 *
 * @param {string[]} orderRowIds
 * @param {Object} [options={}]
 * @param {'pickup'|'dropoff'|'non_integrated'} [options.mode]
 * @param {Object} [options.modeData={}] - Required for pickup (address_id,
 *   pickup_time_id) and non_integrated (tracking_number)
 * @param {string} [options.userId]
 * @returns {Promise<{ shipped: Object[], failed: Object[] }>}
 */
async function massArrangeShipment(orderRowIds, options = {}) {
  // Each batch carries its own mode and schedule. The flat form is still
  // accepted — a single-courier selection has nothing to split.
  const batches = Array.isArray(options.groups) && options.groups.length > 0
    ? options.groups.map((g) => ({
      ids:      Array.isArray(g.ids) ? g.ids : [],
      mode:     g.mode,
      modeData: g.modeData || {},
    }))
    : [{ ids: orderRowIds, mode: options.mode, modeData: options.modeData || {} }];

  const allIds = batches.flatMap((b) => b.ids);
  if (allIds.length === 0) {
    throw fail(400, 'orderRowIds must be a non-empty array');
  }
  if (allIds.length > 50) {
    throw fail(400, 'At most 50 packages can be shipped in one request');
  }

  const rows = await prisma.order.findMany({
    where: { id: { in: allIds } },
    include: { store: true },
  });

  if (rows.length === 0) throw fail(404, 'No orders found');

  const byId = new Map(rows.map((r) => [r.id, r]));

  const foreign = rows.filter((r) => !['SHOPEE', 'TIKTOK'].includes(r.store.platform));
  if (foreign.length > 0) {
    throw fail(400, `Mass ship is only supported for Shopee and TikTok stores (found ${foreign[0].store.platform})`);
  }

  // The single-store rule is gone: it guarded a shared pickup address that no
  // longer exists, now that every batch brings its own. Batches are still
  // built per shop upstream, so nothing here mixes addresses.

  const shipped = [];
  const failed = [];
  const modesUsed = new Set();

  for (const batch of batches) {
    for (const id of batch.ids) {
      const row = byId.get(id);
      if (!row) {
        failed.push({ orderId: id, message: 'Pesanan tidak ditemukan' });
        continue;
      }
      try {
        const result = await arrangeShipment(id, {
          mode:         batch.mode,
          modeData:     batch.modeData,
          userId:       options.userId,
          pollTracking: false,
        });
        if (result.mode) modesUsed.add(result.mode);
        shipped.push({
          id,
          orderId: row.orderId,
          alreadyArranged: Boolean(result.alreadyArranged),
        });
      } catch (err) {
        failed.push({ orderId: row.orderId, message: err.message });
      }
    }
  }

  console.log(`[fulfillment] Mass ship: ${shipped.length} shipped, ${failed.length} rejected across ${batches.length} batch(es)`);

  return {
    mode: [...modesUsed].join('+') || null,
    shipped,
    failed,
  };
}

/**
 * Re-arrange a pickup that the 3PL failed to complete (KB §3.3 transition 9).
 *
 * @param {string} orderRowId
 * @param {Object} options
 * @param {number} options.addressId
 * @param {string} options.pickupTimeId
 * @returns {Promise<Object>}
 */
async function retryShipment(orderRowId, { addressId, pickupTimeId } = {}) {
  const ctx = await loadContext(orderRowId);
  assertShopeeOnly(ctx.store, 'Penjadwalan ulang pickup');
  const live = await fetchLiveState(ctx);
  await syncRowFromLiveState(orderRowId, live);

  const retryable = live.orderStatus === 'RETRY_SHIP' || live.logisticsStatus === 'LOGISTICS_PICKUP_RETRY';
  if (!retryable) {
    throw fail(409, `Order is not awaiting a pickup retry (status=${live.orderStatus}, logistics=${live.logisticsStatus})`);
  }

  await shopeeService.updateShippingOrder(ctx.accessToken, ctx.store.shopId, {
    orderSn:       ctx.order.orderId,
    packageNumber: await packageNumberForLogistics(ctx.order, live),
    addressId,
    pickupTimeId,
  });

  const updated = await prisma.order.update({
    where: { id: orderRowId },
    data: { status: 'PROCESSED', logisticsStatus: 'LOGISTICS_REQUEST_CREATED' },
  });

  console.log(`[fulfillment] Pickup re-arranged for ${ctx.order.orderId} address=${addressId} slot=${pickupTimeId}`);
  return { order: updated };
}

/**
 * Pickup addresses and slots for re-scheduling many failed collections at once.
 *
 * Grouped exactly like a bulk shipment, and for the same reason: a pickup slot
 * id belongs to one courier's own schedule, so SiCepat's slot sent with an SPX
 * package is rejected as "Pickup time is out of range". One courier that cannot
 * answer is returned carrying its reason rather than sinking the whole dialog.
 *
 * @param {string[]} orderRowIds
 * @returns {Promise<{groups: Object[]}>}
 */
async function getMassRetryOptions(orderRowIds) {
  if (!Array.isArray(orderRowIds) || orderRowIds.length === 0) {
    throw fail(400, 'orderRowIds must be a non-empty array');
  }

  const rows = await prisma.order.findMany({
    where: { id: { in: orderRowIds } },
    include: { store: { select: { id: true, name: true } } },
  });

  if (rows.length === 0) throw fail(404, 'No orders found');

  const MAX_ATTEMPTS = 3;
  const groups = [];
  let lastError = null;

  for (const group of groupRowsForShipping(rows)) {
    let options = null;
    let groupError = null;

    for (const orderRowId of group.orderRowIds.slice(0, MAX_ATTEMPTS)) {
      try {
        options = await getRetryShippingOptions(orderRowId);
        break;
      } catch (err) {
        console.warn(`[fulfillment] Mass retry options: ${orderRowId} (${group.courier}) could not answer (${err.message})`);
        groupError = err;
        lastError = err;
      }
    }

    // A retry only ever goes back out as a pickup, so a courier offering no
    // pickup address is a dead end no matter what else it offers.
    const addresses = options?.pickup?.address_list || [];

    groups.push(options && addresses.length > 0
      ? {
        ...group,
        pickup: options.pickup,
        // Stated for the same reason as in a first arrangement: these couriers
        // do not collect, so a retry scheduled here waits for nobody.
        dropoffOnly: isDropoffOnlyCourier(group.courier),
      }
      : {
        ...group,
        pickup: null,
        dropoffOnly: isDropoffOnlyCourier(group.courier),
        error: options
          ? 'Shopee tidak menawarkan alamat penjemputan untuk kurir ini — jadwalkan lewat Seller Centre'
          : (groupError?.message || 'Tidak bisa mengambil opsi penjemputan'),
      });
  }

  if (groups.every((g) => !g.pickup)) {
    const reasons = [...new Set(groups.map((g) => `${g.courier}: ${g.error}`))].join(' | ');
    throw lastError || fail(409, `Tidak ada pesanan terpilih yang bisa dijadwalkan ulang — ${reasons}`);
  }

  return { groups };
}

/**
 * Re-schedule many failed pickups.
 *
 * Sequential and per-order for the same reasons as massArrangeShipment: Shopee
 * has no batch retry endpoint, and one malformed field must not take down every
 * order in the selection. Each order reports its own verdict.
 *
 * @param {string[]} orderRowIds
 * @param {Object} [options={}]
 * @param {Array<{ids: string[], addressId: number, pickupTimeId: string}>} [options.groups]
 * @param {string} [options.userId]
 * @returns {Promise<{ rescheduled: Object[], failed: Object[] }>}
 */
async function massRetryShipment(orderRowIds, options = {}) {
  const batches = Array.isArray(options.groups) && options.groups.length > 0
    ? options.groups.map((g) => ({
      ids:          Array.isArray(g.ids) ? g.ids : [],
      addressId:    g.addressId,
      pickupTimeId: g.pickupTimeId,
    }))
    : [{ ids: orderRowIds, addressId: options.addressId, pickupTimeId: options.pickupTimeId }];

  const allIds = batches.flatMap((b) => b.ids);
  if (allIds.length === 0) {
    throw fail(400, 'orderRowIds must be a non-empty array');
  }
  if (allIds.length > 50) {
    throw fail(400, 'At most 50 packages can be re-scheduled in one request');
  }

  const incomplete = batches.filter((b) => b.ids.length > 0 && (!b.addressId || !b.pickupTimeId));
  if (incomplete.length > 0) {
    throw fail(400, 'Setiap kurir butuh alamat dan slot penjemputan sendiri');
  }

  const rows = await prisma.order.findMany({
    where: { id: { in: allIds } },
    include: { store: true },
  });
  if (rows.length === 0) throw fail(404, 'No orders found');

  const byId = new Map(rows.map((r) => [r.id, r]));

  const foreign = rows.filter((r) => r.store.platform !== 'SHOPEE');
  if (foreign.length > 0) {
    throw fail(400, `Penjadwalan ulang massal hanya untuk toko Shopee (ditemukan ${foreign[0].store.platform})`);
  }

  const rescheduled = [];
  const failed = [];

  for (const batch of batches) {
    for (const id of batch.ids) {
      const row = byId.get(id);
      if (!row) {
        failed.push({ orderId: id, message: 'Pesanan tidak ditemukan' });
        continue;
      }
      try {
        await retryShipment(id, { addressId: batch.addressId, pickupTimeId: batch.pickupTimeId });
        rescheduled.push({ id, orderId: row.orderId });
      } catch (err) {
        failed.push({ id, orderId: row.orderId, message: err.message });
      }
    }
  }

  console.log(`[fulfillment] Mass retry: ${rescheduled.length} re-scheduled, ${failed.length} failed`);
  return { rescheduled, failed };
}

// ── Split / unsplit (KB §6) ───────────────────────────────────────────────────

/** Non-TW markets cap a split at 5 packages; TW allows 30 (KB §6 rule 5). */
const MAX_SPLIT_PACKAGES = 5;

/**
 * Rebuild the local package rows for one order straight from Shopee.
 *
 * A split replaces one row with several and an unsplit does the reverse, so the
 * rows have to be re-derived rather than patched. Rows that no longer exist
 * upstream are removed, except any that carry print history.
 */
async function resyncOrderPackages(store, orderSn, accessToken, shopCipher = null) {
  if (store.platform === 'TIKTOK') {
    const cipher = shopCipher || await ensureTikTokShopCipher(store, accessToken);
    const resp = await tiktokService.getOrderDetail(accessToken, cipher, [orderSn]);
    const detail = resp.orders?.[0];
    if (!detail) return { created: 0, updated: 0, removed: 0 };
    return applyOrderDetail(store, detail);
  }

  const resp = await shopeeService.getOrderDetail(accessToken, store.shopId, [orderSn]);
  const detail = resp.response?.order_list?.[0];
  if (!detail) return { created: 0, updated: 0, removed: 0 };

  return applyOrderDetail(store, detail);
}

/**
 * Write one already-fetched order detail onto its local package rows.
 *
 * @param {Object} store
 * @param {Object} detail - Entry from Shopee get_order_detail or TikTok /order/202309/orders
 * @returns {Promise<{created: number, updated: number, removed: number}>}
 */
async function applyOrderDetail(store, detail) {
  const isTikTok = store.platform === 'TIKTOK';
  const orderSn = isTikTok ? String(detail.id || detail.order_id) : detail.order_sn;
  const rows = isTikTok
    ? expandTikTokOrderToPackages(detail)
    : expandShopeeOrderToPackages(detail);
  const existing = await prisma.order.findMany({ where: { storeId: store.id, orderId: orderSn } });

  let created = 0;
  let updated = 0;
  const changes = [];

  for (const row of rows) {
    const packageNumber = row.packageNumber || '';
    const match = existing.find(e => e.packageNumber === packageNumber);

    const data = {
      // The local row's own status is a better fallback than READY_TO_SHIP:
      // this runs on settled orders too now, and inventing "siap kirim" for a
      // delivered parcel would put work back on the operator's list that does
      // not exist.
      status:             row.status || match?.status || 'READY_TO_SHIP',
      logisticsStatus:    row.logisticsStatus || null,
      logisticsChannelId: row.logisticsChannelId ?? null,
      shippingCourier:    row.shippingCourier || '',
      shippingService:    row.shippingService || '',
      trackingNumber:     row.trackingNumber || null,
      // Was missing entirely, so re-syncing an order used to wipe out the
      // shipping deadline the list sorts by.
      shipByDate:         row.shipByDate ?? match?.shipByDate ?? null,
      buyerUsername:      row.buyerUsername ?? match?.buyerUsername ?? null,
      buyerUserId:        row.buyerUserId ?? match?.buyerUserId ?? null,
      items:              JSON.stringify(row.items || []),
    };

    if (match) {
      const saved = await prisma.order.update({ where: { id: match.id }, data });
      const event = classifyOrderChange(match, saved);
      if (event) changes.push({ event, order: saved, previousStatus: match.status });
      updated++;
    } else {
      const saved = await prisma.order.create({
        data: {
          ...data,
          orderId:         orderSn,
          storeId:         store.id,
          packageNumber,
          buyerName:       row.buyerName,
          buyerAddress:    row.buyerAddress,
          buyerPhone:      row.buyerPhone,
          buyerCity:       row.buyerCity,
          buyerProvince:   row.buyerProvince,
          buyerPostalCode: row.buyerPostalCode,
          buyerNote:       row.buyerNote || null,
          paymentMethod:   row.paymentMethod || null,
          orderDate:       row.orderDate,
        },
      });
      changes.push({ event: 'order.created', order: saved });
      created++;
    }
  }

  if (changes.length > 0) {
    await emitOrderEvents(store, changes);
  }

  const livePackages = new Set(rows.map(r => r.packageNumber || ''));
  const orphans = existing.filter(e => !livePackages.has(e.packageNumber));

  // A printed row is kept even when Shopee no longer lists the package, so the
  // print history is not silently destroyed.
  const removable = orphans.filter(o => !o.printedAt);
  if (orphans.length > removable.length) {
    console.warn(`[fulfillment] ${orphans.length - removable.length} stale package row(s) for ${orderSn} kept because they were already printed`);
  }

  if (removable.length > 0) {
    await prisma.order.deleteMany({ where: { id: { in: removable.map(o => o.id) } } });
  }

  console.log(`[fulfillment] Resynced ${orderSn}: ${created} created, ${updated} updated, ${removable.length} removed`);
  return { created, updated, removed: removable.length };
}

/**
 * Re-read one order straight from Shopee and rewrite its rows.
 *
 * The per-order equivalent of a sync, and the answer to the situation that
 * prompted it: an order processed elsewhere — Seller Centre, Komplace — stays
 * stale here until the next scheduled run happens to come round. The operator
 * could see it was wrong and had nothing to do about it but wait.
 *
 * "Ambil nomor resi" was the closest thing available and it only ever fetched
 * the waybill; it never touched the status, which is exactly the field that
 * looked wrong.
 *
 * Reports what actually changed rather than a bare success: the operator
 * clicked because they suspected the row was behind, so "Perlu Diproses →
 * Sudah Diatur" is the answer they came for, and "tidak ada perubahan" is a
 * real answer too.
 *
 * @param {string} orderRowId
 * @returns {Promise<Object>}
 */
async function syncSingleOrder(orderRowId) {
  const ctx = await loadContext(orderRowId);
  const before = ctx.order;

  const result = await resyncOrderPackages(ctx.store, ctx.order.orderId, ctx.accessToken, ctx.shopCipher);

  // get_order_detail reports the waybill only once the 3PL has issued one, and
  // for a split order it belongs to a specific package (KB §9). Chased here so
  // one click really does mean "everything Shopee can tell me about this
  // order", instead of leaving a second menu item to remember.
  const rowsAfter = await prisma.order.findMany({
    where: { storeId: ctx.store.id, orderId: ctx.order.orderId },
  });

  for (const row of rowsAfter) {
    if (row.trackingNumber) continue;
    if (!['PROCESSED', 'RETRY_SHIP', 'SHIPPED'].includes(row.status)) continue;
    try {
      await refreshTracking(row.id);
    } catch (err) {
      // Not an error worth failing the sync over: the courier commonly has not
      // issued a number yet, and the status refresh above already succeeded.
      console.warn(`[fulfillment] Sync ${ctx.order.orderId}: tracking lookup failed (${err.message})`);
    }
  }

  const after = await prisma.order.findUnique({ where: { id: orderRowId } })
    // A split can retire the exact row that was clicked; fall back to the order.
    || (await prisma.order.findFirst({ where: { storeId: ctx.store.id, orderId: ctx.order.orderId } }));

  const changes = [];
  if (after && before.status !== after.status) {
    changes.push({ field: 'status', from: before.status, to: after.status });
  }
  if (after && before.logisticsStatus !== after.logisticsStatus) {
    changes.push({ field: 'logisticsStatus', from: before.logisticsStatus, to: after.logisticsStatus });
  }
  if (after && before.trackingNumber !== after.trackingNumber) {
    changes.push({ field: 'trackingNumber', from: before.trackingNumber, to: after.trackingNumber });
  }
  if (result.created > 0 || result.removed > 0) {
    changes.push({ field: 'packages', from: `${result.created + result.updated + result.removed}`, to: `${rowsAfter.length}` });
  }

  console.log(`[fulfillment] Synced ${ctx.order.orderId}: ${changes.length} change(s)`);

  return {
    orderId: ctx.order.orderId,
    changed: changes.length > 0,
    changes,
    order: after,
    ...result,
  };
}

/**
 * Re-read a whole selection of orders from Shopee in one go.
 *
 * The bulk counterpart of syncSingleOrder, and the same habit Komplace built
 * its print step around: sync the selection, then act on it. Without it the
 * operator ticks rows based on what the table happens to remember, and only
 * finds out which of them Shopee had already moved on when the bulk action
 * comes back with rejections.
 *
 * Batched deliberately: `get_order_detail` takes fifty order_sns at a time, so
 * a fifty-order selection costs one call rather than fifty. Grouped by store
 * first, since the token and shop id differ per store.
 *
 * Tracking numbers are *not* chased here — that is what "Ambil semua nomor
 * resi" is for, and folding it in would turn one call back into fifty.
 *
 * @param {string[]} orderRowIds
 * @returns {Promise<{ synced: number, changed: Object[], missing: string[], failed: Object[] }>}
 */
async function massSyncOrders(orderRowIds) {
  if (!Array.isArray(orderRowIds) || orderRowIds.length === 0) {
    throw fail(400, 'orderRowIds must be a non-empty array');
  }
  if (orderRowIds.length > 200) {
    throw fail(400, 'At most 200 orders can be synced in one request');
  }

  const rows = await prisma.order.findMany({
    where: { id: { in: orderRowIds } },
    include: { store: true },
  });
  if (rows.length === 0) throw fail(404, 'No orders found');

  // Status before the read, so the reply can name what actually moved rather
  // than reporting a bare success the operator has to verify by eye.
  const statusBefore = new Map(rows.map((r) => [r.orderId, r.status]));

  const byStore = new Map();
  for (const row of rows) {
    if (!['SHOPEE', 'TIKTOK'].includes(row.store?.platform)) continue;
    if (!byStore.has(row.storeId)) byStore.set(row.storeId, { store: row.store, orderSns: new Set() });
    byStore.get(row.storeId).orderSns.add(row.orderId);
  }

  const changed = [];
  const failed = [];
  const missing = [];
  let synced = 0;

  for (const { store, orderSns } of byStore.values()) {
    let accessToken;
    let shopCipher = null;
    try {
      accessToken = await ensureFreshToken(store);
      if (store.platform === 'TIKTOK') {
        shopCipher = await ensureTikTokShopCipher(store, accessToken);
      }
    } catch (err) {
      failed.push({ store: store.name, message: `Token toko bermasalah: ${err.message}` });
      continue;
    }

    const list = [...orderSns];
    for (let i = 0; i < list.length; i += 50) {
      const chunk = list.slice(i, i + 50);
      try {
        let details = [];
        if (store.platform === 'TIKTOK') {
          const resp = await tiktokService.getOrderDetail(accessToken, shopCipher, chunk);
          details = resp.orders || [];
        } else {
          const resp = await shopeeService.getOrderDetail(accessToken, store.shopId, chunk);
          details = resp.response?.order_list || [];
        }

        const idOf = (d) => (store.platform === 'TIKTOK' ? String(d.id || d.order_id) : d.order_sn);
        const returned = new Set(details.map(idOf));

        for (const sn of chunk) if (!returned.has(sn)) missing.push(sn);

        for (const detail of details) {
          await applyOrderDetail(store, detail);
          synced++;

          const sn = idOf(detail);
          const before = statusBefore.get(sn);
          const after = store.platform === 'TIKTOK'
            ? expandTikTokOrderToPackages(detail)[0]?.status
            : detail.order_status;
          if (after && before && before !== after) {
            changed.push({ orderId: sn, from: before, to: after });
          }
        }
      } catch (err) {
        console.warn(`[fulfillment] Mass sync chunk of ${chunk.length} failed for ${store.name}: ${err.message}`);
        failed.push({ store: store.name, count: chunk.length, message: err.message });
      }
    }
  }

  console.log(`[fulfillment] Mass sync: ${synced} order(s) re-read, ${changed.length} changed, ${missing.length} not returned, ${failed.length} chunk failure(s)`);
  return { synced, changed, missing, failed };
}

/**
 * Items of an order plus the grouping constraints that limit how it may split.
 *
 * Feeds the UI so an operator is not offered splits Shopee will reject.
 *
 * @param {string} orderRowId
 * @returns {Promise<Object>}
 */
async function getSplitOptions(orderRowId) {
  const ctx = await loadContext(orderRowId);
  assertShopeeOnly(ctx.store, 'Pecah pesanan');
  const live = await fetchLiveState(ctx);
  await syncRowFromLiveState(orderRowId, live);

  const items = live.itemList.map(i => ({
    itemId:           i.item_id,
    modelId:          i.model_id || 0,
    orderItemId:      i.order_item_id ?? i.item_id,
    promotionGroupId: i.promotion_group_id ?? 0,
    addOnDealId:      i.add_on_deal_id ?? 0,
    name:             i.item_name || 'Product',
    variant:          i.model_name || null,
    quantity:         i.model_quantity_purchased || 1,
  }));

  // Items sharing an orderItemId are one bundle deal; sharing an addOnDealId are
  // one add-on deal. Neither may straddle two packages (KB §6 rules 2–3).
  const groups = new Map();
  for (const item of items) {
    const key = item.addOnDealId
      ? `addon:${item.addOnDealId}`
      : `bundle:${item.orderItemId}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }

  const lockedGroups = [...groups.entries()]
    .filter(([, members]) => members.length > 1)
    .map(([key, members]) => ({
      key,
      reason: key.startsWith('addon') ? 'add-on deal' : 'bundle deal',
      itemIds: members.map(m => m.itemId),
    }));

  return {
    orderStatus: live.orderStatus,
    splittable: live.orderStatus === 'READY_TO_SHIP',
    maxPackages: MAX_SPLIT_PACKAGES,
    items,
    lockedGroups,
  };
}

/**
 * Validate a proposed split against the KB §6 rules before sending it.
 *
 * Returns the list of violations rather than throwing on the first one, so the
 * UI can show everything that is wrong at once.
 *
 * @param {Array<{items: Array}>} packages - Proposed packages
 * @param {Array} allItems - Every item on the order
 * @returns {string[]} Violations, empty when the split is legal
 */
function validateSplit(packages, allItems) {
  const problems = [];

  if (!Array.isArray(packages) || packages.length < 2) {
    problems.push('A split needs at least 2 packages');
    return problems;
  }
  if (packages.length > MAX_SPLIT_PACKAGES) {
    problems.push(`At most ${MAX_SPLIT_PACKAGES} packages are allowed`);
  }
  if (packages.some(p => !Array.isArray(p.items) || p.items.length === 0)) {
    problems.push('Every package must contain at least one item');
  }

  const keyOf = (i) => `${i.itemId}::${i.modelId || 0}::${i.orderItemId ?? i.itemId}`;

  const assigned = packages.flatMap(p => p.items || []);
  const assignedKeys = assigned.map(keyOf);
  const expectedKeys = allItems.map(keyOf);

  const duplicates = assignedKeys.filter((k, i) => assignedKeys.indexOf(k) !== i);
  if (duplicates.length > 0) {
    problems.push('An item was placed in more than one package');
  }

  const missing = expectedKeys.filter(k => !assignedKeys.includes(k));
  if (missing.length > 0) {
    problems.push(`The split must include every item on the order (${missing.length} missing)`);
  }

  // Bundle and add-on deals must stay together (KB §6 rules 2–3)
  const groupLocation = new Map();
  packages.forEach((pkg, index) => {
    for (const item of pkg.items || []) {
      const groupKey = item.addOnDealId
        ? `addon:${item.addOnDealId}`
        : `bundle:${item.orderItemId ?? item.itemId}`;

      const seenAt = groupLocation.get(groupKey);
      if (seenAt !== undefined && seenAt !== index) {
        const label = groupKey.startsWith('addon') ? 'An add-on deal' : 'A bundle deal';
        const message = `${label} was split across packages, which Shopee does not allow`;
        if (!problems.includes(message)) problems.push(message);
      } else {
        groupLocation.set(groupKey, index);
      }
    }
  });

  return problems;
}

/**
 * Split an order into packages.
 *
 * @param {string} orderRowId
 * @param {Array<{items: Array}>} packages
 * @returns {Promise<Object>}
 */
async function splitOrder(orderRowId, packages) {
  const ctx = await loadContext(orderRowId);
  assertShopeeOnly(ctx.store, 'Pecah pesanan');
  const live = await fetchLiveState(ctx);
  await syncRowFromLiveState(orderRowId, live);

  if (live.orderStatus !== 'READY_TO_SHIP') {
    throw fail(409, `Order status is ${live.orderStatus}; only READY_TO_SHIP orders can be split (KB §6)`);
  }

  const allItems = live.itemList.map(i => ({
    itemId:      i.item_id,
    modelId:     i.model_id || 0,
    orderItemId: i.order_item_id ?? i.item_id,
    addOnDealId: i.add_on_deal_id ?? 0,
  }));

  const problems = validateSplit(packages, allItems);
  if (problems.length > 0) {
    throw fail(400, problems.join('; '));
  }

  const payload = packages.map(pkg => ({
    item_list: pkg.items.map(item => ({
      item_id:            item.itemId,
      model_id:           item.modelId || 0,
      order_item_id:      item.orderItemId ?? item.itemId,
      promotion_group_id: item.promotionGroupId ?? 0,
    })),
  }));

  await shopeeService.splitOrder(ctx.accessToken, ctx.store.shopId, ctx.order.orderId, payload);

  const resync = await resyncOrderPackages(ctx.store, ctx.order.orderId, ctx.accessToken);

  console.log(`[fulfillment] Split ${ctx.order.orderId} into ${packages.length} package(s)`);
  return { orderId: ctx.order.orderId, packages: packages.length, ...resync };
}

/**
 * Merge a previously split order back into one package.
 *
 * @param {string} orderRowId
 * @returns {Promise<Object>}
 */
async function unsplitOrder(orderRowId) {
  const ctx = await loadContext(orderRowId);
  assertShopeeOnly(ctx.store, 'Gabung paket');
  const live = await fetchLiveState(ctx);
  await syncRowFromLiveState(orderRowId, live);

  if (live.orderStatus !== 'READY_TO_SHIP') {
    throw fail(409, `Order status is ${live.orderStatus}; a split can only be undone while READY_TO_SHIP (KB §6 rule 7)`);
  }

  await shopeeService.unsplitOrder(ctx.accessToken, ctx.store.shopId, ctx.order.orderId);

  const resync = await resyncOrderPackages(ctx.store, ctx.order.orderId, ctx.accessToken);

  console.log(`[fulfillment] Unsplit ${ctx.order.orderId}`);
  return { orderId: ctx.order.orderId, ...resync };
}

// ── Cancellation ──────────────────────────────────────────────────────────────

/**
 * Cancel an order as the seller.
 *
 * `OUT_OF_STOCK` needs the affected items; when the caller does not supply them
 * we take every item on the order, which is what cancelling the whole order means.
 *
 * @param {string} orderRowId
 * @param {Object} options
 * @param {'OUT_OF_STOCK'|'UNDELIVERABLE_AREA'} options.reason
 * @param {Array} [options.itemList]
 * @returns {Promise<Object>}
 */
async function cancelOrder(orderRowId, { reason, itemList } = {}) {
  const ctx = await loadContext(orderRowId);
  assertShopeeOnly(ctx.store, 'Pembatalan pesanan');
  const live = await fetchLiveState(ctx);
  await syncRowFromLiveState(orderRowId, live);

  if (!['READY_TO_SHIP', 'PROCESSED', 'UNPAID'].includes(live.orderStatus)) {
    throw fail(409, `Order status is ${live.orderStatus}; it can no longer be cancelled by the seller`);
  }

  let items = itemList;
  if (reason === 'OUT_OF_STOCK' && (!Array.isArray(items) || items.length === 0)) {
    items = live.itemList.map(i => ({ item_id: i.item_id, model_id: i.model_id || 0 }));
    if (items.length === 0) {
      throw fail(400, 'Cannot cancel for OUT_OF_STOCK: Shopee returned no items for this order');
    }
  }

  await shopeeService.cancelOrder(ctx.accessToken, ctx.store.shopId, ctx.order.orderId, reason, items);

  // Every package of the order dies with it, not just this row
  const beforeRows = await prisma.order.findMany({
    where: { storeId: ctx.store.id, orderId: ctx.order.orderId },
  });
  await prisma.order.updateMany({
    where: { storeId: ctx.store.id, orderId: ctx.order.orderId },
    data: { status: 'CANCELLED', cancelReason: reason, isBatchSelected: false },
  });
  const afterRows = await prisma.order.findMany({
    where: { storeId: ctx.store.id, orderId: ctx.order.orderId },
  });
  const beforeById = new Map(beforeRows.map(r => [r.id, r]));
  const cancelChanges = afterRows
    .map(r => ({ event: classifyOrderChange(beforeById.get(r.id), r), order: r, previousStatus: beforeById.get(r.id)?.status }))
    .filter(c => Boolean(c.event));
  if (cancelChanges.length > 0) await emitOrderEvents(ctx.store, cancelChanges);

  console.log(`[fulfillment] Cancelled ${ctx.order.orderId} reason=${reason}`);
  return { orderId: ctx.order.orderId, reason };
}

/**
 * Approve or reject a buyer's cancellation request.
 *
 * Silence counts as approval on Shopee's side (KB §2.2), so a rejection has to
 * be sent explicitly and before the window closes.
 *
 * @param {string} orderRowId
 * @param {'ACCEPT'|'REJECT'} operation
 * @returns {Promise<Object>}
 */
async function respondToCancellation(orderRowId, operation) {
  const ctx = await loadContext(orderRowId);
  assertShopeeOnly(ctx.store, 'Tanggapi pembatalan buyer');
  const live = await fetchLiveState(ctx);
  await syncRowFromLiveState(orderRowId, live);

  if (live.orderStatus !== 'IN_CANCEL') {
    throw fail(409, `Order status is ${live.orderStatus}; there is no pending buyer cancellation to answer`);
  }

  await shopeeService.handleBuyerCancellation(ctx.accessToken, ctx.store.shopId, ctx.order.orderId, operation);

  // A rejection returns the order to its previous status, which only Shopee
  // knows — re-read instead of guessing (KB Rule #1).
  const after = await fetchLiveState(ctx);
  const beforeRows = await prisma.order.findMany({
    where: { storeId: ctx.store.id, orderId: ctx.order.orderId },
  });
  await prisma.order.updateMany({
    where: { storeId: ctx.store.id, orderId: ctx.order.orderId },
    data: {
      status: after.orderStatus || (operation === 'ACCEPT' ? 'CANCELLED' : live.orderStatus),
      ...(operation === 'ACCEPT' ? { cancelReason: 'BUYER_REQUEST', isBatchSelected: false } : {}),
    },
  });
  const afterRows = await prisma.order.findMany({
    where: { storeId: ctx.store.id, orderId: ctx.order.orderId },
  });
  const beforeById = new Map(beforeRows.map(r => [r.id, r]));
  const respChanges = afterRows
    .map(r => ({ event: classifyOrderChange(beforeById.get(r.id), r), order: r, previousStatus: beforeById.get(r.id)?.status }))
    .filter(c => Boolean(c.event));
  if (respChanges.length > 0) await emitOrderEvents(ctx.store, respChanges);

  console.log(`[fulfillment] ${operation === 'ACCEPT' ? 'Accepted' : 'Rejected'} buyer cancellation for ${ctx.order.orderId}`);
  return { orderId: ctx.order.orderId, operation, status: after.orderStatus };
}

// ── Tracking ──────────────────────────────────────────────────────────────────

/**
 * Pull the tracking number for one package on demand.
 *
 * @param {string} orderRowId
 * @returns {Promise<{ trackingNumber: string|null }>}
 */
async function refreshTracking(orderRowId) {
  const ctx = await loadContext(orderRowId);

  if (ctx.store.platform === 'TIKTOK') {
    const live = await fetchLiveState(ctx);
    let trackingNumber = live.trackingNumber || null;

    if (!trackingNumber && (live.packageId || ctx.order.packageNumber)) {
      try {
        const pkgDetail = await tiktokService.getPackageDetail(
          ctx.accessToken,
          ctx.shopCipher,
          live.packageId || ctx.order.packageNumber
        );
        trackingNumber = pkgDetail?.tracking_number || null;
      } catch (err) {
        console.warn(`[fulfillment] TikTok getPackageDetail fallback failed: ${err.message}`);
      }
    }

    const patch = {};
    if (trackingNumber && trackingNumber !== ctx.order.trackingNumber) patch.trackingNumber = trackingNumber;
    if (live.packageId && !ctx.order.packageNumber) patch.packageNumber = live.packageId;
    if (Object.keys(patch).length > 0) {
      const updatedRow = await prisma.order.update({ where: { id: orderRowId }, data: patch });
      await emitSingleOrderChange(ctx.store, ctx.order, updatedRow);
    }

    return { trackingNumber };
  }

  const resp = await shopeeService.getTrackingNumber(
    ctx.accessToken, ctx.store.shopId, ctx.order.orderId,
    await packageNumberForLogistics(ctx.order));

  const trackingNumber = resp.response?.tracking_number || null;

  if (trackingNumber && trackingNumber !== ctx.order.trackingNumber) {
    const updatedRow = await prisma.order.update({
      where: { id: orderRowId },
      data: { trackingNumber },
    });
    await emitSingleOrderChange(ctx.store, ctx.order, updatedRow);
  }

  return { trackingNumber };
}

/**
 * Pull the tracking number for many packages at once.
 *
 * The per-order call existed, but a print run stuck on twenty missing waybills
 * left the operator opening twenty menus or waiting out the next 15-minute
 * sync. Sequential on purpose — twenty parallel calls against one shop is how
 * you meet Shopee's rate limiter.
 *
 * One package failing is normal here: the courier simply may not have issued a
 * number yet. Each is reported on its own rather than taking down the run.
 *
 * @param {string[]} orderRowIds
 * @returns {Promise<{ refreshed: Array, stillMissing: Array, failed: Array }>}
 */
async function refreshTrackingMany(orderRowIds) {
  if (!Array.isArray(orderRowIds) || orderRowIds.length === 0) {
    throw fail(400, 'orderRowIds must be a non-empty array');
  }
  if (orderRowIds.length > 100) {
    throw fail(400, 'At most 100 packages can be refreshed in one request');
  }

  const rows = await prisma.order.findMany({
    where: { id: { in: orderRowIds } },
    select: { id: true, orderId: true },
  });
  const orderIdOf = new Map(rows.map((r) => [r.id, r.orderId]));

  const refreshed = [];
  const stillMissing = [];
  const failed = [];

  for (const id of orderRowIds) {
    const orderId = orderIdOf.get(id) || id;
    try {
      const { trackingNumber } = await refreshTracking(id);
      if (trackingNumber) refreshed.push({ id, orderId, trackingNumber });
      else stillMissing.push({ id, orderId });
    } catch (err) {
      failed.push({ id, orderId, message: err.message });
    }
  }

  console.log(`[fulfillment] Refresh tracking: ${refreshed.length} found, ${stillMissing.length} not issued yet, ${failed.length} failed`);

  return { refreshed, stillMissing, failed };
}

/**
 * Get the 3PL event history for a package (status enum in KB §10.4).
 *
 * @param {string} orderRowId
 * @returns {Promise<{ currentStatus: string|null, events: Array }>}
 */
async function getTrackingEvents(orderRowId) {
  const ctx = await loadContext(orderRowId);

  if (ctx.store.platform === 'TIKTOK') {
    const resp = await tiktokService.getOrderTracking(ctx.accessToken, ctx.shopCipher, ctx.order.orderId);
    const events = (resp.tracking || []).map((ev) => ({
      description:      ev.description || ev.status || '-',
      update_time:      Number(ev.update_time_millis ? Math.floor(Number(ev.update_time_millis) / 1000) : ev.update_time) || 0,
      logistics_status: ev.status || '',
    }));
    return {
      currentStatus: events[0]?.logistics_status || ctx.order.logisticsStatus || null,
      events,
    };
  }

  const resp = await shopeeService.getTrackingInfo(
    ctx.accessToken, ctx.store.shopId, ctx.order.orderId,
    await packageNumberForLogistics(ctx.order));

  return {
    currentStatus: resp.response?.logistics_status || null,
    events: resp.response?.tracking_info || [],
  };
}

// ── Air waybills ──────────────────────────────────────────────────────────────

/**
 * Decide whether an order row is inside the AWB printing window (KB §7.3).
 *
 * @param {Object} order - Local order row
 * @returns {{ ok: boolean, reason?: string }}
 */
/** Order statuses where the parcel is gone or dead — nothing left to label. */
const ORDER_STATUS_TOO_LATE = [
  'SHIPPED',
  'TO_CONFIRM_RECEIVE',
  'COMPLETED',
  'CANCELLED',
  'TO_RETURN',
];

function checkAwbPrintable(order, options = {}) {
  const { shopeeIssued = false } = options;

  if (!order.trackingNumber) {
    return { ok: false, reason: 'no tracking number yet' };
  }

  // Shopee only generates an air waybill while the order is PROCESSED (KB §7.3).
  // Its First Mile guide is blunt about the upper bound: a SHIPPED order "can no
  // longer print airwaybill via openAPI" — only through Seller Centre. Checking
  // here turns a confusing API rejection into a clear message.
  if (shopeeIssued && order.status !== 'PROCESSED') {
    return {
      ok: false,
      reason: `Shopee only issues an air waybill while the order is PROCESSED (this one is ${order.status})`,
    };
  }

  const ls = order.logisticsStatus;

  // Unknown fulfillment state — every row predating that column, and all TikTok
  // orders. Fall back to the order status, which still rules out anything the
  // courier has already taken.
  if (!ls) {
    if (ORDER_STATUS_TOO_LATE.includes(order.status)) {
      return { ok: false, reason: `order is already ${order.status}` };
    }
    return { ok: true };
  }

  if (AWB_TOO_EARLY.has(ls)) return { ok: false, reason: `shipment not arranged yet (${ls})` };
  if (AWB_TOO_LATE.has(ls))  return { ok: false, reason: `printing window closed (${ls})` };
  if (!AWB_PRINTABLE.has(ls)) return { ok: false, reason: `unexpected fulfillment status (${ls})` };

  return { ok: true };
}

/** Shopee generates air waybills at most 50 packages per request (KB §7). */
const AWB_SHOPEE_BATCH = 50;
/** What one click may ask for; the service splits it into Shopee-sized requests. */
const AWB_MAX_PER_DOWNLOAD = 300;

/**
 * Split a selection into the requests Shopee will accept.
 *
 * One request is authenticated per shop, may not mix couriers
 * ("packages_can_not_download_together … different channel_id") and may hold
 * at most 50 packages — so rows are grouped by store, then by channel, then cut
 * into 50s. Rows whose channel was never recorded each get a request of their
 * own rather than being lumped with a real channel: an unknown is not evidence
 * of a match, and guessing wrong resurrects the very error the grouping avoids.
 *
 * Groups keep the order the rows arrived in, so the merged PDF follows the
 * operator's selection store by store.
 *
 * @param {Array<{ id: string, storeId: string, logisticsChannelId?: number|null }>} rows
 * @param {number} [batchSize=AWB_SHOPEE_BATCH]
 * @returns {Array<{ storeId: string, channelKey: string, rows: Object[] }>}
 */
function planAwbBatches(rows, batchSize = AWB_SHOPEE_BATCH) {
  const groups = new Map();
  for (const r of rows) {
    const channelKey = r.logisticsChannelId == null ? `unknown:${r.id}` : String(r.logisticsChannelId);
    const key = `${r.storeId}::${channelKey}`;
    if (!groups.has(key)) groups.set(key, { storeId: r.storeId, channelKey, rows: [] });
    groups.get(key).rows.push(r);
  }

  const batches = [];
  for (const g of groups.values()) {
    for (let i = 0; i < g.rows.length; i += batchSize) {
      batches.push({ storeId: g.storeId, channelKey: g.channelKey, rows: g.rows.slice(i, i + batchSize) });
    }
  }
  return batches;
}

/**
 * Fetch the official Shopee AWB for a set of order rows.
 *
 * Shopee caps one document request at 50 packages from one shop and one
 * courier, which used to leave the operator selecting and downloading in
 * handfuls. The selection is now split with `planAwbBatches`, each batch is
 * fetched separately, and the PDFs are stitched back into the single file the
 * operator asked for.
 *
 * Rows outside the printing window are rejected up front —
 * `download_shipping_document` fails the entire request if even one package is
 * not READY (KB §7.3), and a selection with a known-bad row is better fixed
 * than half printed.
 *
 * A batch Shopee rejects later (token trouble, generation timeout) does not
 * sink the others: the labels that did come back are returned, and the rows
 * that did not are listed in `failed` so the operator can retry just those.
 * Only when nothing at all came back is it an error.
 *
 * @param {string[]} orderRowIds
 * @param {Object} [options={}]
 * @param {string} [options.shippingDocumentType]
 * @returns {Promise<{ buffer: Buffer, format: string, documentType: string, filePath: string, orderRowIds: string[], failed: Array<{ store: string, orderIds: string[], rowIds: string[], message: string }>, batchCount: number }>}
 */
async function fetchAwb(orderRowIds, options = {}) {
  if (!Array.isArray(orderRowIds) || orderRowIds.length === 0) {
    throw fail(400, 'orderRowIds must be a non-empty array');
  }
  if (orderRowIds.length > AWB_MAX_PER_DOWNLOAD) {
    throw fail(400, `Maksimal ${AWB_MAX_PER_DOWNLOAD} paket per unduhan AWB`);
  }

  const rows = await prisma.order.findMany({
    where: { id: { in: orderRowIds } },
    include: { store: true },
  });

  if (rows.length !== orderRowIds.length) {
    throw fail(404, 'Some orders were not found');
  }

  const unsupported = rows.find((r) => !['SHOPEE', 'TIKTOK'].includes(r.store.platform));
  if (unsupported) {
    throw fail(400, `AWB resmi belum tersedia untuk platform ${unsupported.store.platform}`);
  }

  const platforms = [...new Set(rows.map((r) => r.store.platform))];
  if (platforms.length > 1) {
    throw fail(400, 'Unduhan AWB resmi tidak bisa mencampur Shopee dan TikTok dalam satu permintaan — cetak terpisah per platform');
  }
  const platform = platforms[0];

  const blocked = rows
    .map(r => ({ row: r, check: checkAwbPrintable(r, { shopeeIssued: true }) }))
    .filter(x => !x.check.ok);

  if (blocked.length > 0) {
    const detail = blocked.map(b => `${b.row.orderId}: ${b.check.reason}`).join('; ');
    throw fail(409, `${blocked.length} package(s) cannot be printed — ${detail}`);
  }

  // Keep the operator's selection order rather than whatever the DB returned
  const byId = new Map(rows.map(r => [r.id, r]));
  const orderedRows = orderRowIds.map((id) => byId.get(id));

  // One token (and shopCipher for TikTok) per store
  const tokens = new Map();
  const tokenFor = async (store) => {
    if (!tokens.has(store.id)) tokens.set(store.id, ensureFreshToken(store));
    return tokens.get(store.id);
  };

  let results;
  let batchCount;

  if (platform === 'TIKTOK') {
    const ciphers = new Map();
    const cipherFor = async (store, accessToken) => {
      if (!ciphers.has(store.id)) ciphers.set(store.id, ensureTikTokShopCipher(store, accessToken));
      return ciphers.get(store.id);
    };

    batchCount = orderedRows.length;
    console.log(`[fulfillment] TikTok AWB for ${orderedRows.length} package(s)`);

    results = await mapWithConcurrency(orderedRows, CALL_CONCURRENCY, async (row) => {
      const store = row.store;
      const batch = { storeId: store.id, channelKey: row.packageNumber || row.orderId, rows: [row] };
      try {
        const accessToken = await tokenFor(store);
        const shopCipher = await cipherFor(store, accessToken);

        let packageId = row.packageNumber;
        if (!packageId) {
          const detailResp = await tiktokService.getOrderDetail(accessToken, shopCipher, [row.orderId]);
          const expanded = detailResp.orders?.[0] ? expandTikTokOrderToPackages(detailResp.orders[0]) : [];
          packageId = expanded[0]?.packageNumber || '';
          if (packageId) {
            await prisma.order.update({ where: { id: row.id }, data: { packageNumber: packageId } });
          }
        }
        if (!packageId) {
          throw new Error('package_id belum tersedia di TikTok Shop — coba sinkron ulang pesanan');
        }

        const doc = await tiktokService.fetchShippingDocument(accessToken, shopCipher, packageId, {
          documentType: options.shippingDocumentType || config.tiktok.awbDocumentType,
          documentSize: 'A6',
          documentFormat: 'PDF',
        });

        if (doc.trackingNumber && doc.trackingNumber !== row.trackingNumber) {
          await prisma.order.update({ where: { id: row.id }, data: { trackingNumber: doc.trackingNumber } });
        }

        console.log(`[fulfillment] TikTok AWB ${store.name} pkg=${packageId} → ${doc.format}`);
        return { batch, doc };
      } catch (err) {
        console.warn(`[fulfillment] TikTok AWB ${store.name} order=${row.orderId} failed: ${err.message}`);
        return { batch, error: err };
      }
    });
  } else {
    const batches = planAwbBatches(orderedRows);
    batchCount = batches.length;

    console.log(`[fulfillment] AWB for ${rows.length} package(s) in ${batches.length} request(s)`);

    results = await mapWithConcurrency(batches, CALL_CONCURRENCY, async (batch) => {
      const store = batch.rows[0].store;
      try {
        const accessToken = await tokenFor(store);
        const doc = await shopeeService.fetchShippingDocument(
          accessToken,
          store.shopId,
          batch.rows.map(r => ({
            orderSn:        r.orderId,
            packageNumber:  r.packageNumber || undefined,
            trackingNumber: r.trackingNumber || undefined,
          })),
          { shippingDocumentType: options.shippingDocumentType },
        );
        console.log(`[fulfillment] AWB ${store.name} channel ${batch.channelKey}: ${batch.rows.length} package(s) → ${doc.format}`);
        return { batch, doc };
      } catch (err) {
        console.warn(`[fulfillment] AWB ${store.name} channel ${batch.channelKey} failed for ${batch.rows.length} package(s): ${err.message}`);
        return { batch, error: err };
      }
    });
  }

  const succeeded = results.filter(r => r.doc);
  const failed = results
    .filter(r => r.error)
    .map(r => ({
      store: r.batch.rows[0].store.name,
      orderIds: r.batch.rows.map(row => row.orderId),
      rowIds: r.batch.rows.map(row => row.id),
      message: r.error.message,
    }));

  if (succeeded.length === 0) {
    const detail = failed.map(f => `${f.store}: ${f.message}`).join('; ');
    throw fail(502, `AWB ${platform === 'TIKTOK' ? 'TikTok Shop' : 'Shopee'} gagal diunduh — ${detail}`);
  }

  const docs = succeeded.map(r => r.doc);
  const doc = docs.length === 1 ? docs[0] : await mergeAwbDocuments(docs);
  const doneIds = succeeded.flatMap(r => r.batch.rows.map(row => row.id));

  fs.mkdirSync(AWB_DIR, { recursive: true });
  const fileName = `awb-${Date.now()}-${doneIds.length}pkg.${doc.format === 'unknown' ? 'bin' : doc.format}`;
  const filePath = path.join(AWB_DIR, fileName);
  fs.writeFileSync(filePath, doc.buffer);

  await prisma.order.updateMany({
    where: { id: { in: doneIds } },
    data: {
      awbPath:         filePath,
      awbFormat:       doc.format,
      awbDocumentType: doc.documentType,
      awbFetchedAt:    new Date(),
    },
  });

  console.log(`[fulfillment] Downloaded ${platform} AWB for ${doneIds.length}/${rows.length} package(s) → ${filePath} (${doc.format})`);

  return { ...doc, filePath, orderRowIds: doneIds, failed, batchCount };
}

/**
 * Stitch the per-channel documents back into one file.
 *
 * Only PDF can be merged. Shopee also serves HTML (TW) and ZIP (thermal
 * printing) per KB §7.2, and concatenating either produces a file that opens to
 * a fraction of the labels — worse than refusing, because the operator would
 * ship the packages whose labels silently went missing. Those markets keep the
 * old one-courier-at-a-time flow, with an error that says so.
 *
 * @param {Array<{ buffer: Buffer, format: string, documentType: string }>} docs
 * @returns {Promise<{ buffer: Buffer, format: string, documentType: string }>}
 */
async function mergeAwbDocuments(docs) {
  const formats = [...new Set(docs.map(d => d.format))];

  if (formats.length > 1 || formats[0] !== 'pdf') {
    throw fail(
      409,
      `Pesanan terpilih perlu diambil dalam beberapa bagian (beda toko/ekspedisi atau lebih dari ${
        AWB_SHOPEE_BATCH} paket) dan Shopee mengirim formatnya sebagai ${
        formats.join(' + ')} — hanya PDF yang bisa digabung. Cetak per toko/ekspedisi, maksimal ${
        AWB_SHOPEE_BATCH} paket sekali unduh.`,
    );
  }

  const merged = await PDFDocument.create();

  for (const doc of docs) {
    const src = await PDFDocument.load(doc.buffer);
    const pages = await merged.copyPages(src, src.getPageIndices());
    pages.forEach(p => merged.addPage(p));
  }

  return {
    buffer: Buffer.from(await merged.save()),
    format: 'pdf',
    documentType: docs[0].documentType,
  };
}

/**
 * Read back an AWB already downloaded for an order row.
 *
 * Avoids hitting Shopee again for a reprint, and still works after the package
 * has left the printing window — the file was fetched while it was still valid.
 *
 * @param {string} orderRowId
 * @returns {Promise<{ buffer: Buffer, format: string, filePath: string }>}
 */
async function readStoredAwb(orderRowId) {
  const order = await prisma.order.findUnique({ where: { id: orderRowId } });
  if (!order) throw fail(404, 'Order not found');

  if (!order.awbPath) {
    throw fail(404, 'No Shopee air waybill has been downloaded for this order yet');
  }
  if (!fs.existsSync(order.awbPath)) {
    throw fail(410, 'The stored air waybill file is no longer on disk — download it again from Shopee');
  }

  return {
    buffer: fs.readFileSync(order.awbPath),
    format: order.awbFormat || 'unknown',
    filePath: order.awbPath,
  };
}

/**
 * Delete AWB files older than the retention window.
 *
 * Air waybills are only useful until the parcel is collected, but the files
 * accumulate indefinitely otherwise. Rows pointing at a removed file keep their
 * `awbFetchedAt` for audit while `awbPath` is cleared.
 *
 * @param {number} [retentionDays=30]
 * @returns {Promise<{ deleted: number, freedBytes: number }>}
 */
async function cleanupOldAwbFiles(retentionDays = 30) {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

  const stale = await prisma.order.findMany({
    where: { awbPath: { not: null }, awbFetchedAt: { lt: cutoff } },
    select: { id: true, awbPath: true },
  });

  if (stale.length === 0) return { deleted: 0, freedBytes: 0 };

  let deleted = 0;
  let freedBytes = 0;

  // Several rows share one file when the AWB covered a batch
  const paths = [...new Set(stale.map(r => r.awbPath))];
  for (const filePath of paths) {
    try {
      if (fs.existsSync(filePath)) {
        freedBytes += fs.statSync(filePath).size;
        fs.unlinkSync(filePath);
      }
      deleted++;
    } catch (err) {
      console.warn(`[fulfillment] Could not delete stale AWB ${filePath}: ${err.message}`);
    }
  }

  await prisma.order.updateMany({
    where: { id: { in: stale.map(r => r.id) } },
    data: { awbPath: null },
  });

  console.log(`[fulfillment] AWB cleanup: removed ${deleted} file(s), freed ${(freedBytes / 1024).toFixed(0)} KB, cleared ${stale.length} row reference(s)`);
  return { deleted, freedBytes };
}

/**
 * Fetch the raw AWB field data used to render a self-designed label (KB §5 7a).
 *
 * @param {string[]} orderRowIds
 * @returns {Promise<Object>}
 */
async function fetchAwbDataInfo(orderRowIds) {
  if (!Array.isArray(orderRowIds) || orderRowIds.length === 0) {
    throw fail(400, 'orderRowIds must be a non-empty array');
  }

  const rows = await prisma.order.findMany({
    where: { id: { in: orderRowIds } },
    include: { store: true },
  });

  if (rows.length === 0) throw fail(404, 'No orders found');

  const storeIds = [...new Set(rows.map(r => r.storeId))];
  if (storeIds.length > 1) {
    throw fail(400, 'All packages in one request must belong to the same store');
  }

  const store = rows[0].store;
  if (store.platform !== 'SHOPEE') {
    throw fail(400, `Not available for ${store.platform} stores`);
  }

  const accessToken = await ensureFreshToken(store);

  const resp = await shopeeService.getShippingDocumentDataInfo(
    accessToken,
    store.shopId,
    rows.map(r => ({ orderSn: r.orderId, packageNumber: r.packageNumber || undefined })),
  );

  return resp.response || {};
}

/**
 * Best-effort lookup of official AWB field data for a set of order rows.
 *
 * Used to enrich self-printed labels with the courier routing information that
 * only Shopee holds (KB §5 step 7a). Deliberately never throws: a label without
 * a sort code is still printable, so a failure here must not abort a print run.
 *
 * @param {Object[]} rows - Order rows including their store
 * @returns {Promise<Map<string, Object>>} Keyed by `${orderId}::${packageNumber}`
 */
async function fetchAwbDataForRows(rows) {
  const map = new Map();

  const shopeeRows = rows.filter(r => r.store?.platform === 'SHOPEE' && r.trackingNumber);
  if (shopeeRows.length === 0) return map;

  // One request per shop, batched to Shopee's 50-package limit
  const byStore = new Map();
  for (const row of shopeeRows) {
    if (!byStore.has(row.storeId)) byStore.set(row.storeId, []);
    byStore.get(row.storeId).push(row);
  }

  for (const storeRows of byStore.values()) {
    const store = storeRows[0].store;

    let accessToken;
    try {
      accessToken = await ensureFreshToken(store);
    } catch (err) {
      console.warn(`[fulfillment] Skipping AWB data for store ${store.id}: ${err.message}`);
      continue;
    }

    for (let i = 0; i < storeRows.length; i += 50) {
      const chunk = storeRows.slice(i, i + 50);
      try {
        const resp = await shopeeService.getShippingDocumentDataInfo(
          accessToken,
          store.shopId,
          chunk.map(r => ({ orderSn: r.orderId, packageNumber: r.packageNumber || undefined })),
        );

        const results = resp.response?.data_info_list || resp.response?.result_list || [];
        for (const entry of results) {
          const key = `${entry.order_sn}::${entry.package_number || ''}`;
          map.set(key, entry);
        }
      } catch (err) {
        console.warn(`[fulfillment] AWB data lookup failed for ${chunk.length} package(s): ${err.message}`);
      }
    }
  }

  console.log(`[fulfillment] Resolved official AWB data for ${map.size}/${shopeeRows.length} package(s)`);
  return map;
}

module.exports = {
  syncSingleOrder,
  massSyncOrders,
  getRetryShippingOptions,
  getMassRetryOptions,
  massRetryShipment,
  fetchAwbDataForRows,
  getShippingOptions,
  groupRowsForShipping,
  getMassShippingOptions,
  arrangeShipment,
  massArrangeShipment,
  retryShipment,
  getSplitOptions,
  splitOrder,
  unsplitOrder,
  validateSplit,
  cancelOrder,
  respondToCancellation,
  refreshTracking,
  refreshTrackingMany,
  getTrackingEvents,
  checkAwbPrintable,
  fetchAwb,
  planAwbBatches,
  AWB_MAX_PER_DOWNLOAD,
  mergeAwbDocuments,
  readStoredAwb,
  cleanupOldAwbFiles,
  fetchAwbDataInfo,
  AWB_PRINTABLE,
  AWB_TOO_EARLY,
  AWB_TOO_LATE,
};

const express = require('express');
const router = express.Router();
const prisma = require('../prisma/client.js');
const { syncQueue, isRedisReady, hasQueueWorkers } = require('../services/queue.js');
const { authenticate } = require('../middleware/auth.js');
const pdfService = require('../services/pdf.js');
const fulfillmentService = require('../services/fulfillment.js');
const { orderDateRange, endOfBusinessToday } = require('../utils/dateRange.js');
const {
  ORDER_TABS,
  ORDER_SUB_TABS,
  resolveTab,
  resolveSubTab,
  statusesFor,
  statusFilter,
} = require('../utils/orderTabs.js');
const scheduler = require('../services/scheduler.js');
const { buildListingSkuLookup } = require('../services/publicFormat.js');
const {
  MAX_EXPORT_ORDERS,
  TAB_LABELS,
  SUB_TAB_LABELS,
  buildOrderExportWorkbook,
  fileDateWib,
} = require('../services/orderExport.js');

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// All order routes require auth
router.use(authenticate);

/**
 * Orders still counting down to Shopee's shipping deadline.
 *
 * Once a parcel is handed over the deadline is history, so the urgency counts
 * below would otherwise keep flashing red about orders that were shipped days
 * ago.
 */
const AWAITING_SHIPMENT = ['READY_TO_SHIP', 'RETRY_SHIP', 'PROCESSED'];

/**
 * "Belum dicetak" only means something for an order that could still be
 * printed, and a cancelled one never will be.
 *
 * Now that sync pulls cancellations, leaving them in would answer one wrong
 * number by creating another: the Semua tab would start reporting every
 * cancelled order of the day as a label waiting to be printed. IN_CANCEL is
 * deliberately not here — a cancellation the seller rejects goes back to being
 * shippable, so that label may yet be needed.
 */
const NEVER_PRINTED = { AND: [{ status: { not: 'CANCELLED' } }] };

/**
 * How the list is ordered.
 *
 * `deadline` is the order the work actually has to be done in: an order due
 * today outranks one that arrived earlier but is due on Friday. Nulls go last
 * because a missing deadline means "unknown", not "urgent" — floating those to
 * the top would bury the rows that genuinely are running out of time. Orders
 * sharing a deadline fall back to newest-first, so the sort is stable enough to
 * page through.
 */
const SORT_ORDERS = {
  newest:   { createdAt: 'desc' },
  deadline: [{ shipByDate: { sort: 'asc', nulls: 'last' } }, { createdAt: 'desc' }],
};
const DEFAULT_SORT = 'newest';

/**
 * Waybills asked for in one "ambil semua" run.
 *
 * Matches refreshTrackingMany's own ceiling. Each one is a separate Shopee
 * round trip, so an uncapped run over a large backlog would hold the request
 * open for minutes and time out somewhere in the middle, having done part of
 * the work with nothing to show for it.
 */
const REFRESH_TRACKING_BATCH = 100;


/**
 * The Prisma `where` describing "the orders the operator is currently looking
 * at", built from the list's own query parameters.
 *
 * Shared rather than repeated: a bulk action that re-derives the filters itself
 * eventually disagrees with the table it was launched from, and the operator
 * has no way to see which of the two is right. Anything acting on "semua yang
 * tampil" builds its selection here.
 *
 * @param {Object} user - req.user
 * @param {Object} query - req.query
 * @returns {Promise<{where: Object, activeTab: string, activeSubTab: string}>}
 * @throws {Error} with statusCode 403 when a STAFF user asks for a store they
 *   cannot see
 */
async function buildOrderWhere(user, query = {}) {
  const {
    storeId, platform, status, shippingCourier, courier,
    dateFrom, dateTo, search, tab = 'toShip', subTab = 'all',
  } = query;

  const activeTab = resolveTab(tab);
  const activeSubTab = resolveSubTab(subTab);

  const where = {};

  // Store access restriction for STAFF
  if (user.role === 'STAFF') {
    const access = await prisma.storeAccess.findMany({
      where: { userId: user.id },
      select: { storeId: true },
    });
    const accessibleStoreIds = access.map((a) => a.storeId);
    if (storeId) {
      if (!accessibleStoreIds.includes(storeId)) {
        const err = new Error('No access to this store');
        err.statusCode = 403;
        throw err;
      }
      where.storeId = storeId;
    } else {
      where.storeId = { in: accessibleStoreIds };
    }
  } else if (storeId) {
    where.storeId = storeId;
  }

  // Platform filter (via store relation)
  if (platform) {
    where.store = { platform: platform };
  }

  const statuses = statusesFor({ tab: activeTab, subTab: activeSubTab, status });
  const byStatusFilter = statusFilter(statuses);
  if (byStatusFilter !== undefined) where.status = byStatusFilter;

  // Exact match when the dropdown supplies a courier from the real list;
  // `contains` stays for the legacy free-text parameter.
  if (courier) {
    where.shippingCourier = courier;
  } else if (shippingCourier) {
    where.shippingCourier = { contains: shippingCourier, mode: 'insensitive' };
  }

  const orderDate = orderDateRange(dateFrom, dateTo);
  if (orderDate) where.orderDate = orderDate;

  if (search) {
    where.OR = [
      { orderId: { contains: search, mode: 'insensitive' } },
      { buyerName: { contains: search, mode: 'insensitive' } },
    ];
  }

  return { where, activeTab, activeSubTab };
}

/**
 * Apply the print-status filter consistently between the list and export endpoints.
 */
function applyPrintFilter(where, printFilter) {
  const listWhere = { ...where };
  if (printFilter === 'unprinted' || printFilter === 'belum') {
    listWhere.printedAt = null;
    Object.assign(listWhere, NEVER_PRINTED);
  } else if (printFilter === 'printed' || printFilter === 'sudah') {
    listWhere.printedAt = { not: null };
  }
  return listWhere;
}

/**
 * GET / - List orders with filters
 */
router.get('/', async (req, res) => {
  try {
    const user = req.user;
    // Everything that selects *which* orders is read by buildOrderWhere; what
    // is left here only shapes how they are presented.
    const {
      page = 1,
      limit = 50,
      printFilter = 'unprinted',
      sort = DEFAULT_SORT,
    } = req.query;

    const activeSort = Object.prototype.hasOwnProperty.call(SORT_ORDERS, sort) ? sort : DEFAULT_SORT;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
    const skip = (pageNum - 1) * limitNum;

    const { where, activeTab, activeSubTab } = await buildOrderWhere(user, req.query);

    // Print filter logic — accept both English ('unprinted'/'printed') and
    // Indonesian ('belum'/'sudah') values sent by the frontend
    // "Not printed" means exactly that. It used to also require a tracking
    // number, which hid every order still waiting on one — they appeared
    // nowhere at all, since they fell outside the printed bucket too. They are
    // shown now and simply cannot be selected for printing.
    const listWhere = applyPrintFilter(where, printFilter);

    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where: listWhere,
        include: {
          store: { select: { id: true, name: true, platform: true } },
        },
        orderBy: SORT_ORDERS[activeSort],
        skip,
        take: limitNum,
      }),
      prisma.order.count({ where: listWhere }),
    ]);

    // Tab counts share every filter the list uses except the one they vary.
    // Counting against a bare role-access filter used to show the same numbers
    // whatever was selected above, which reads as "the filter did nothing".
    //
    // `statusCounts` is one groupBy rather than a count per tab: the tab and
    // sub-tab totals are all derivable from the per-status tally, and seven
    // round trips for numbers that fit in one query is a waste on a shop with
    // thousands of rows.
    // Everything the operator selected except the status itself, so each tab
    // count describes what that tab *would* show. Taken here rather than
    // earlier so the courier, date range and search are all included — built
    // from a snapshot before those were applied, every tab would ignore them.
    const { status: _ignoredStatus, ...tabAgnosticWhere } = where;

    // Deadline pressure, counted across the tab-agnostic filter so the warning
    // does not vanish just because the operator is looking at another tab —
    // an order running out of time is worth knowing about from anywhere.
    //
    // "Today" has to be the seller's day, not the container's: nothing sets TZ,
    // so a server-local midnight would put the boundary at 07:00 WIB and count
    // tomorrow morning's deadlines as due today.
    const endOfToday = endOfBusinessToday();

    const [statusRows, unprintedCount, printedCount, awaitingTrackingCount, overdueCount, dueTodayCount] = await Promise.all([
      prisma.order.groupBy({ by: ['status'], where: tabAgnosticWhere, _count: { _all: true } }),
      prisma.order.count({ where: { ...where, printedAt: null, ...NEVER_PRINTED } }),
      prisma.order.count({ where: { ...where, printedAt: { not: null } } }),
      // Restricted to orders a waybill can still be issued for, because this
      // number labels the "Ambil semua nomor resi" button — counting an UNPAID
      // order here promised a waybill that will never exist, and the banner
      // would not clear no matter how often the button was pressed.
      prisma.order.count({
        where: { ...where, printedAt: null, trackingNumber: null, AND: [{ status: { in: AWAITING_SHIPMENT } }] },
      }),
      prisma.order.count({
        where: { ...tabAgnosticWhere, status: { in: AWAITING_SHIPMENT }, shipByDate: { lt: new Date() } },
      }),
      prisma.order.count({
        where: {
          ...tabAgnosticWhere,
          status: { in: AWAITING_SHIPMENT },
          shipByDate: { gte: new Date(), lte: endOfToday },
        },
      }),
    ]);

    const byStatus = Object.fromEntries(statusRows.map((r) => [r.status, r._count._all]));
    const sumOf = (list) => (list || Object.keys(byStatus)).reduce((n, st) => n + (byStatus[st] || 0), 0);

    return res.json({
      success: true,
      data: {
        orders,
        total,
        page: pageNum,
        limit: limitNum,
        tab: activeTab,
        subTab: activeSubTab,
        sort: activeSort,
        tabCounts: {
          all:     sumOf(null),
          unpaid:  sumOf(ORDER_TABS.unpaid),
          toShip:  sumOf(ORDER_TABS.toShip),
          shipped: sumOf(ORDER_TABS.shipped),
        },
        subTabCounts: {
          all:       sumOf(ORDER_TABS.toShip),
          toProcess: sumOf(ORDER_SUB_TABS.toProcess),
          processed: sumOf(ORDER_SUB_TABS.processed),
        },
        counts: {
          unprinted: unprintedCount,
          printed: printedCount,
          all: unprintedCount + printedCount,
          // Visible but not printable yet — the 3PL has not issued a tracking
          // number, so the UI can explain why they cannot be selected.
          awaitingTracking: awaitingTrackingCount,
          // Past Shopee's deadline, and due before midnight — the two numbers
          // that decide what gets worked on first.
          overdue: overdueCount,
          dueToday: dueTodayCount,
        },
      },
    });
  } catch (err) {
    // buildOrderWhere refuses a store a STAFF user cannot see, and that is a
    // 403 the caller can act on — not the 500 every error used to become.
    const statusCode = err.statusCode || 500;
    if (statusCode >= 500) console.error('GET /orders error:', err);
    return res.status(statusCode).json({
      success: false,
      error: statusCode >= 500 ? 'Failed to list orders' : err.message,
    });
  }
});

/**
 * GET /export - Download filtered orders as an .xlsx workbook
 * (Daftar Pesanan, Picking List, and Ringkasan Paket).
 *
 * Uses the exact same filter parameters as GET /orders so what the operator
 * downloads always agrees with the table they launched it from.
 */
router.get('/export', async (req, res) => {
  try {
    const user = req.user;
    const {
      printFilter = 'semua',
      sort = DEFAULT_SORT,
      storeId,
      platform,
      courier,
      dateFrom,
      dateTo,
      search,
    } = req.query;

    const activeSort = Object.prototype.hasOwnProperty.call(SORT_ORDERS, sort) ? sort : DEFAULT_SORT;
    const { where, activeTab, activeSubTab } = await buildOrderWhere(user, req.query);
    const listWhere = applyPrintFilter(where, printFilter);

    const total = await prisma.order.count({ where: listWhere });
    if (total === 0) {
      return res.status(400).json({
        success: false,
        error: 'Tidak ada pesanan yang cocok dengan filter ini untuk diexport.',
      });
    }
    if (total > MAX_EXPORT_ORDERS) {
      return res.status(400).json({
        success: false,
        error: `Ada ${total} pesanan pada filter ini, melebihi batas ${MAX_EXPORT_ORDERS} paket per file. Persempit rentang tanggal atau pilih satu toko dulu.`,
      });
    }

    const orders = await prisma.order.findMany({
      where: listWhere,
      include: {
        store: { select: { id: true, name: true, platform: true } },
      },
      orderBy: SORT_ORDERS[activeSort],
    });

    const listingLookup = await buildListingSkuLookup(orders);

    let storeName = 'Semua Toko';
    if (storeId) {
      const storeRow = orders[0]?.store || await prisma.store.findUnique({
        where: { id: String(storeId) },
        select: { name: true },
      });
      storeName = storeRow?.name || 'Toko';
    }

    const printFilterLabel =
      printFilter === 'unprinted' || printFilter === 'belum'
        ? 'Belum Dicetak'
        : printFilter === 'printed' || printFilter === 'sudah'
          ? 'Sudah Dicetak'
          : 'Semua Status Cetak';

    const buffer = await buildOrderExportWorkbook(orders, listingLookup, {
      tabLabel: TAB_LABELS[activeTab] || activeTab,
      subTabLabel: activeTab === 'toShip' ? (SUB_TAB_LABELS[activeSubTab] || activeSubTab) : '',
      storeName,
      platform: platform ? String(platform) : 'Semua Platform',
      courier: courier ? String(courier) : 'Semua Kurir',
      printFilterLabel,
      dateFrom: dateFrom ? String(dateFrom) : '',
      dateTo: dateTo ? String(dateTo) : '',
      search: search ? String(search) : '',
    });

    const slugify = (s) =>
      String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');

    const tabSlug = slugify(TAB_LABELS[activeTab] || activeTab) || 'pesanan';
    const storeSlug = storeId ? (slugify(storeName) || 'toko') : 'semua-toko';
    const filename = `pesanan-${tabSlug}-${storeSlug}-${fileDateWib()}.xlsx`;

    res.setHeader('Content-Type', XLSX_TYPE);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(buffer);
  } catch (err) {
    const statusCode = err.statusCode || 500;
    if (statusCode >= 500) console.error('GET /orders/export error:', err);
    return res.status(statusCode).json({
      success: false,
      error: statusCode >= 500 ? 'Gagal membuat file export pesanan' : err.message,
    });
  }
});

/**
 * GET /stats - Order counts by status for dashboard
 */
router.get('/stats', async (req, res) => {
  try {
    const user = req.user;
    const where = {};

    if (user.role === 'STAFF') {
      const access = await prisma.storeAccess.findMany({
        where: { userId: user.id },
        select: { storeId: true },
      });
      where.storeId = { in: access.map((a) => a.storeId) };
    }

    const grouped = await prisma.order.groupBy({
      by: ['status'],
      where,
      _count: { id: true },
    });

    const stats = {};
    for (const row of grouped) {
      stats[row.status] = row._count.id;
    }

    return res.json({ success: true, data: stats });
  } catch (err) {
    console.error('GET /orders/stats error:', err);
    return res.status(500).json({ success: false, error: 'Failed to get order stats' });
  }
});

/**
 * POST /sync - Manual sync trigger
 */
router.post('/sync', async (req, res) => {
  try {
    const user = req.user;
    const { storeId } = req.body;

    let storeIds = [];

    if (storeId) {
      if (user.role === 'STAFF') {
        const access = await prisma.storeAccess.findMany({
          where: { userId: user.id, storeId },
          select: { storeId: true },
        });
        if (access.length === 0) {
          return res.status(403).json({ success: false, error: 'No access to this store' });
        }
      }
      storeIds = [storeId];
    } else {
      if (user.role === 'STAFF') {
        const access = await prisma.storeAccess.findMany({
          where: { userId: user.id },
          select: { storeId: true },
        });
        storeIds = access.map((a) => a.storeId);
      } else {
        const stores = await prisma.store.findMany({ where: { isActive: true }, select: { id: true } });
        storeIds = stores.map((s) => s.id);
      }
    }

    if (storeIds.length === 0) {
      return res.json({ success: true, data: { message: 'No stores to sync', storesQueued: 0 } });
    }

    // ── Queue the work only if something is actually listening ────────────────
    //
    // Enqueuing with no worker running looks identical to success from here: the
    // job sits in Redis untouched and the user sees an empty order list. So the
    // presence of a consumer is checked, not just the presence of Redis.
    const workersAvailable = await hasQueueWorkers(syncQueue);

    if (workersAvailable) {
      for (const sid of storeIds) {
        await syncQueue.add('sync-store', { storeId: sid }, { removeOnComplete: true });
      }
      console.log(`[orders/sync] Queued ${storeIds.length} store(s) to the sync worker`);
      return res.json({
        success: true,
        data: {
          message: `Sync untuk ${storeIds.length} toko dimasukkan ke antrean`,
          mode: 'queued',
          storesQueued: storeIds.length,
        },
      });
    }

    // ── No worker (or no Redis) → run in-process ──────────────────────────────
    console.warn(
      isRedisReady()
        ? '[orders/sync] Redis is up but no sync worker is running — syncing in-process. Start it with `npm run worker`.'
        : '[orders/sync] Redis unavailable — syncing in-process.'
    );

    const { syncStore } = require('../services/syncDirect.js');

    // Answer before the work finishes so the request cannot time out on a slow
    // marketplace; the per-store outcome is persisted and read back via
    // GET /orders/sync-status.
    res.json({
      success: true,
      data: {
        message: `Sync untuk ${storeIds.length} toko sedang berjalan`,
        mode: 'inline',
        workerMissing: isRedisReady(),
        storesQueued: storeIds.length,
      },
    });

    for (const sid of storeIds) {
      try {
        await syncStore(sid);
      } catch (syncErr) {
        // Already recorded on the store row by syncStore
        console.error(`[orders/sync] In-process sync failed for store ${sid}:`, syncErr.message);
      }
    }
  } catch (err) {
    console.error('POST /orders/sync error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ success: false, error: 'Failed to trigger sync' });
    }
  }
});

/**
 * GET /couriers - Distinct courier names present in the visible orders
 *
 * Feeds the courier dropdown. Derived from the rows themselves rather than a
 * fixed list, because the set of couriers differs per shop and changes whenever
 * a marketplace adds a channel — a hardcoded list would quietly omit one and
 * make its orders unfilterable.
 */
router.get('/couriers', async (req, res) => {
  try {
    const user = req.user;
    const where = { shippingCourier: { not: '' } };

    if (user.role === 'STAFF') {
      const access = await prisma.storeAccess.findMany({
        where: { userId: user.id },
        select: { storeId: true },
      });
      where.storeId = { in: access.map((a) => a.storeId) };
    }

    if (req.query.storeId) where.storeId = req.query.storeId;
    if (req.query.platform) where.store = { platform: req.query.platform };

    const rows = await prisma.order.findMany({
      where,
      select: { shippingCourier: true },
      distinct: ['shippingCourier'],
      orderBy: { shippingCourier: 'asc' },
    });

    const couriers = rows
      .map((r) => r.shippingCourier)
      .filter((c) => c && c.trim() !== '' && c !== '-');

    return res.json({ success: true, data: couriers });
  } catch (err) {
    console.error('GET /orders/couriers error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch couriers' });
  }
});

/**
 * GET /sync-status - Per-store outcome of the most recent sync
 *
 * Lets the UI distinguish "this shop has no orders" from "this shop's sync is
 * broken", and point at the shops that need re-authorizing.
 */
router.get('/sync-status', async (req, res) => {
  try {
    const user = req.user;
    const where = { isActive: true };

    if (user.role === 'STAFF') {
      const access = await prisma.storeAccess.findMany({
        where: { userId: user.id },
        select: { storeId: true },
      });
      where.id = { in: access.map((a) => a.storeId) };
    }

    const stores = await prisma.store.findMany({
      where,
      select: {
        id: true,
        name: true,
        platform: true,
        lastSyncAt: true,
        lastSyncAttemptAt: true,
        lastSyncStatus: true,
        lastSyncError: true,
        needsReconnect: true,
        lastSyncCounts: true,
      },
      orderBy: { name: 'asc' },
    });

    // Written by the sync as JSON. Parsed here rather than handed to the client
    // raw, and a row that cannot be parsed is dropped rather than thrown: a
    // diagnostic must never be the reason a page fails to load.
    const withCheck = stores.map(({ lastSyncCounts, ...store }) => {
      let check = null;
      try {
        check = lastSyncCounts ? JSON.parse(lastSyncCounts) : null;
      } catch {
        console.warn(`[orders/sync-status] Unreadable sync check for store ${store.id}`);
      }
      return { ...store, check };
    });

    const checked = withCheck.filter((s) => s.check);

    const workerRunning = await hasQueueWorkers(syncQueue);

    // Whether a sync is on the queue right now.
    //
    // The store row cannot answer this: it records when an attempt *started*
    // (lastSyncAttemptAt) but never when one finished, so "started after it last
    // succeeded" stays true forever once a run fails. The queue knows exactly,
    // and asking it is what lets the page put its spinner back after the
    // operator navigated away mid-sync and returned.
    //
    // Not covered: the no-worker fallback, where the work happens inline in this
    // process and never becomes a job. That path already tells the caller so in
    // its own response.
    // Only `active` and `waiting`. Never `delayed`: BullMQ implements a
    // repeatable job by parking its next occurrence in the delayed set, so with
    // the 15-minute sync registered per store that count is permanently equal to
    // the number of stores — which pinned the page's spinner on forever. The
    // webhook's 8-second debounce is delayed too, and missing those few seconds
    // is the right trade for a flag that can actually turn off.
    let syncInFlight = false;
    try {
      const counts = await syncQueue.getJobCounts('active', 'waiting');
      syncInFlight = (counts.active || 0) + (counts.waiting || 0) > 0;
    } catch (err) {
      // A diagnostic must never be the reason this endpoint fails
      console.warn(`[orders/sync-status] Could not read queue counts: ${err.message}`);
    }

    return res.json({
      success: true,
      data: {
        stores: withCheck,
        // How the last run's own numbers compared with Shopee's. Kept as a
        // summary here so the page can say "cocok" or "ada selisih" without
        // walking every store, and open the detail only when it matters.
        check: {
          // Stores that have never reported one are not counted as matching:
          // "belum diperiksa" is its own answer.
          checked: checked.length,
          matched: checked.filter((s) => s.check.matched).length,
          mismatched: checked.filter((s) => !s.check.matched).length,
        },
        failing: stores.filter((s) => s.lastSyncStatus === 'ERROR').length,
        // A pass that fell over means the orders in that status were never
        // refreshed — the run finished, but its result is incomplete.
        partial: stores.filter((s) => s.lastSyncStatus === 'PARTIAL').length,
        needsReconnect: stores.filter((s) => s.needsReconnect).length,
        redisReady: isRedisReady(),
        workerRunning,
        syncInFlight,
        // Registered jobs, not merely a reachable Redis: the two come apart
        // when Redis was down at boot, and only this one says whether anything
        // is actually scheduled to run.
        autoSyncRunning: scheduler.isAutoSyncRunning(),
      },
    });
  } catch (err) {
    console.error('GET /orders/sync-status error:', err);
    return res.status(500).json({ success: false, error: 'Failed to get sync status' });
  }
});

/**
 * POST /batch-select - Select orders for batch printing
 */
router.post('/batch-select', async (req, res) => {
  try {
    const { orderIds } = req.body;

    if (!Array.isArray(orderIds) || orderIds.length === 0) {
      return res.status(400).json({ success: false, error: 'orderIds array is required' });
    }

    if (orderIds.length > 300) {
      return res.status(400).json({ success: false, error: 'Maximum 300 orders per batch' });
    }

    const orders = await prisma.order.findMany({
      where: { id: { in: orderIds } },
      include: { store: { select: { platform: true } } },
    });

    if (orders.length !== orderIds.length) {
      return res.status(400).json({ success: false, error: 'Some orders not found' });
    }

    const notPrintable = orders
      .map((o) => ({ order: o, check: fulfillmentService.checkAwbPrintable(o) }))
      .filter((x) => !x.check.ok);

    if (notPrintable.length > 0) {
      return res.status(400).json({
        success: false,
        error: `${notPrintable.length} order(s) cannot be selected: ` +
          notPrintable.map((x) => `${x.order.orderId} (${x.check.reason})`).join(', '),
      });
    }

    const alreadyPrinted = orders.filter((o) => o.printedAt !== null);
    if (alreadyPrinted.length > 0) {
      return res.status(400).json({
        success: false,
        error: `${alreadyPrinted.length} order(s) already printed`,
      });
    }

    // All must be same platform (via store)
    const platforms = [...new Set(orders.map((o) => o.store?.platform).filter(Boolean))];
    if (platforms.length > 1) {
      return res.status(400).json({
        success: false,
        error: 'All orders must be from the same platform',
      });
    }

    await prisma.order.updateMany({
      where: { id: { in: orderIds } },
      data: { isBatchSelected: true },
    });

    return res.json({
      success: true,
      data: { selected: orderIds.length, platform: platforms[0] },
    });
  } catch (err) {
    console.error('POST /orders/batch-select error:', err);
    return res.status(500).json({ success: false, error: 'Failed to select orders' });
  }
});

/**
 * DELETE /batch-select - Clear batch selection
 */
router.delete('/batch-select', async (req, res) => {
  try {
    const user = req.user;
    const where = { isBatchSelected: true };

    if (user.role === 'STAFF') {
      const access = await prisma.storeAccess.findMany({
        where: { userId: user.id },
        select: { storeId: true },
      });
      where.storeId = { in: access.map((a) => a.storeId) };
    }

    const result = await prisma.order.updateMany({
      where,
      data: { isBatchSelected: false },
    });

    return res.json({ success: true, data: { cleared: result.count } });
  } catch (err) {
    console.error('DELETE /orders/batch-select error:', err);
    return res.status(500).json({ success: false, error: 'Failed to clear selection' });
  }
});

/**
 * POST /print-details
 * Return full order details for a list of IDs (used by the /print page).
 * Body: { ids: string[] }
 */
router.post('/print-details', async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, error: 'ids must be a non-empty array' });
    }

    const orders = await prisma.order.findMany({
      where: { id: { in: ids } },
      include: { store: { select: { id: true, name: true, platform: true } } },
    });

    const data = orders.map((o) => {
      let items = o.items;
      if (typeof items === 'string') {
        try { items = JSON.parse(items); } catch { items = []; }
      }
      return {
        id: o.id,
        orderId: o.orderId,
        // A split order yields several rows sharing one orderId; the package
        // number is what tells them apart on the packing bench.
        packageNumber: o.packageNumber || '',
        logisticsStatus: o.logisticsStatus || null,
        storeId: o.storeId,
        storeName: o.store?.name || 'Toko',
        platform: o.store?.platform || 'SHOPEE',
        buyerName: o.buyerName,
        buyerAddress: o.buyerAddress,
        buyerPhone: o.buyerPhone,
        buyerCity: o.buyerCity,
        buyerProvince: o.buyerProvince,
        buyerPostalCode: o.buyerPostalCode,
        courier: o.shippingCourier,
        trackingNumber: o.trackingNumber || '',
        status: o.status,
        printedAt: o.printedAt,
        items: Array.isArray(items) ? items.map((item) => ({
          name: item.name || item.item_name || 'Product',
          qty: item.quantity || item.qty || 1,
          variant: item.variant || undefined,
          price: item.price,
        })) : [],
      };
    });

    return res.json({ success: true, data });
  } catch (err) {
    console.error('POST /orders/print-details error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch print details' });
  }
});

/**
 * POST /print
 * Generate a batch PDF for the given order IDs and return it as a blob.
 * Body: { ids: string[], reprint?: boolean }
 */
router.post('/print', async (req, res) => {
  try {
    const { ids, reprint } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, error: 'ids must be a non-empty array' });
    }
    if (ids.length > 300) {
      return res.status(400).json({ success: false, error: 'Maximum 300 orders per print batch' });
    }

    const orders = await prisma.order.findMany({
      where: { id: { in: ids } },
      include: { store: true },
    });

    if (orders.length === 0) {
      return res.status(404).json({ success: false, error: 'No orders found' });
    }

    // Validate: still inside the label printing window (KB §7.3). Skipped for
    // an explicit reprint of labels already issued.
    if (!reprint) {
      const notPrintable = orders
        .map((o) => ({ order: o, check: fulfillmentService.checkAwbPrintable(o) }))
        .filter((x) => !x.check.ok);

      if (notPrintable.length > 0) {
        return res.status(400).json({
          success: false,
          error: `${notPrintable.length} order(s) cannot be printed: ` +
            notPrintable.map((x) => `${x.order.orderId} (${x.check.reason})`).join(', '),
        });
      }
    }

    // Parse items for each order
    const ordersWithItems = orders.map((o) => {
      let items = o.items;
      if (typeof items === 'string') {
        try { items = JSON.parse(items); } catch { items = []; }
      }
      return { ...o, items: Array.isArray(items) ? items : [] };
    });

    // Enrich with Shopee's own AWB routing data where available (KB §5 step 7a)
    const awbDataMap = await fulfillmentService.fetchAwbDataForRows(orders);

    // Generate batch PDF
    const pdfBuffer = await pdfService.generateBatchPdf(ordersWithItems, awbDataMap);

    // Marked here rather than by a follow-up call from the browser. As two
    // requests, a blip between them left the label printed and the order still
    // sitting in "Belum Dicetak" — silently queued to be printed again. Doing
    // it here can only fail the other way: the operator sees no PDF arrive and
    // reaches for "Cetak ulang", which is a mistake that announces itself.
    await prisma.order.updateMany({
      where: { id: { in: ids } },
      data: {
        printedAt: new Date(),
        printedById: req.user.id,
        ...(reprint ? { reprintCount: { increment: 1 } } : {}),
      },
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="resi-${new Date().toISOString().slice(0, 10)}.pdf"`);
    return res.send(Buffer.from(pdfBuffer));
  } catch (err) {
    console.error('POST /orders/print error:', err);
    return res.status(500).json({ success: false, error: 'Failed to generate PDF' });
  }
});

/**
 * POST /mark-printed
 * Mark a list of orders as printed.
 * Body: { ids: string[] }
 *
 * `POST /print` now marks its own batch, so this is no longer part of the
 * printing flow. Kept for marking labels printed outside the app — a run done
 * from Seller Centre, or one whose PDF never reached the browser.
 */
router.post('/mark-printed', async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, error: 'ids must be a non-empty array' });
    }

    await prisma.order.updateMany({
      where: { id: { in: ids } },
      data: {
        printedAt: new Date(),
        printedById: req.user.id,
      },
    });

    return res.json({ success: true, data: { marked: ids.length } });
  } catch (err) {
    console.error('POST /orders/mark-printed error:', err);
    return res.status(500).json({ success: false, error: 'Failed to mark orders as printed' });
  }
});

// ── Fulfillment (Shopee write operations) ─────────────────────────────────────
//
// Every handler below reaches out to Shopee and re-reads the live order before
// acting (KB Rule #1), so they are deliberately not batched into the generic
// update endpoints.

/**
 * Confirm the caller may act on this order row, and return it.
 * STAFF are limited to the stores they have been granted.
 */
async function loadAccessibleOrder(user, orderRowId) {
  const order = await prisma.order.findUnique({
    where: { id: orderRowId },
    select: { id: true, storeId: true, orderId: true },
  });

  if (!order) {
    const err = new Error('Order not found');
    err.statusCode = 404;
    throw err;
  }

  if (user.role === 'STAFF') {
    const access = await prisma.storeAccess.findFirst({
      where: { userId: user.id, storeId: order.storeId },
    });
    if (!access) {
      const err = new Error('No access to this store');
      err.statusCode = 403;
      throw err;
    }
  }

  return order;
}

/** Same check for a set of rows, used by the batch endpoints. */
async function assertAccessibleOrders(user, orderRowIds) {
  if (user.role !== 'STAFF') return;

  const rows = await prisma.order.findMany({
    where: { id: { in: orderRowIds } },
    select: { storeId: true },
  });

  const access = await prisma.storeAccess.findMany({
    where: { userId: user.id },
    select: { storeId: true },
  });
  const allowed = new Set(access.map(a => a.storeId));

  const denied = rows.filter(r => !allowed.has(r.storeId));
  if (denied.length > 0) {
    const err = new Error(`No access to ${denied.length} of the selected order(s)`);
    err.statusCode = 403;
    throw err;
  }
}

/**
 * Wrap a fulfillment handler so service-level errors keep their intended HTTP
 * status instead of collapsing into a generic 500.
 */
function fulfillmentRoute(label, handler) {
  return async (req, res) => {
    try {
      const data = await handler(req);
      return res.json({ success: true, data });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error(`${label} error:`, err);
      else console.warn(`${label} rejected: ${err.message}`);
      return res.status(status).json({ success: false, error: err.message || label + ' failed' });
    }
  };
}

/**
 * POST /ship-mass/options - Pickup addresses and slots to offer for a bulk ship
 * Body: { ids: string[] }
 */
router.post('/ship-mass/options', fulfillmentRoute('Mass shipping options', async (req) => {
  const { ids } = req.body || {};
  if (!Array.isArray(ids) || ids.length === 0) {
    const err = new Error('ids must be a non-empty array');
    err.statusCode = 400;
    throw err;
  }
  await assertAccessibleOrders(req.user, ids);
  return fulfillmentService.getMassShippingOptions(ids);
}));

/**
 * POST /ship-mass - Arrange shipment for many packages at once
 * Body: { ids: string[], mode?, modeData? }
 */
router.post('/ship-mass', fulfillmentRoute('Mass ship', async (req) => {
  const { ids, mode, modeData, groups } = req.body;

  // Grouped form: one batch per courier, each with its own pickup schedule.
  // The flat form is kept for a selection that needs no splitting.
  const batched = Array.isArray(groups) && groups.length > 0;
  const allIds = batched
    ? groups.flatMap((g) => (Array.isArray(g?.ids) ? g.ids : []))
    : ids;

  if (!Array.isArray(allIds) || allIds.length === 0) {
    const err = new Error('ids must be a non-empty array');
    err.statusCode = 400;
    throw err;
  }
  await assertAccessibleOrders(req.user, allIds);
  return fulfillmentService.massArrangeShipment(allIds, {
    ...(batched ? { groups } : { mode, modeData }),
    userId: req.user.id,
  });
}));

/**
 * POST /retry-ship-mass/options - Pickup addresses and slots for a bulk retry
 * Body: { ids: string[] }
 */
router.post('/retry-ship-mass/options', fulfillmentRoute('Mass retry options', async (req) => {
  const { ids } = req.body || {};
  if (!Array.isArray(ids) || ids.length === 0) {
    const err = new Error('ids must be a non-empty array');
    err.statusCode = 400;
    throw err;
  }
  await assertAccessibleOrders(req.user, ids);
  return fulfillmentService.getMassRetryOptions(ids);
}));

/**
 * POST /retry-ship-mass - Re-schedule many failed pickups at once
 * Body: { groups: [{ ids, addressId, pickupTimeId }] } or { ids, addressId, pickupTimeId }
 */
router.post('/retry-ship-mass', fulfillmentRoute('Mass retry ship', async (req) => {
  const { ids, groups, addressId, pickupTimeId } = req.body || {};
  const allIds = Array.isArray(groups) && groups.length > 0
    ? groups.flatMap((g) => (Array.isArray(g.ids) ? g.ids : []))
    : ids;

  if (!Array.isArray(allIds) || allIds.length === 0) {
    const err = new Error('ids must be a non-empty array');
    err.statusCode = 400;
    throw err;
  }
  await assertAccessibleOrders(req.user, allIds);
  return fulfillmentService.massRetryShipment(allIds, {
    groups, addressId, pickupTimeId, userId: req.user.id,
  });
}));

/**
 * POST /refresh-tracking-all - Ask the courier for every waybill still missing
 * across the whole current filter, not just the page on screen.
 *
 * Body: the same filter parameters the list takes (storeId, platform, tab,
 * subTab, status, courier, dateFrom, dateTo, search).
 *
 * Capped per call because each waybill is its own Shopee round trip — the reply
 * says how many are left so the operator can run it again rather than watching
 * one request grind through a backlog of two hundred.
 */
router.post('/refresh-tracking-all', fulfillmentRoute('Refresh tracking (semua)', async (req) => {
  const { where } = await buildOrderWhere(req.user, req.body || {});

  const missingWhere = {
    ...where,
    printedAt: null,
    trackingNumber: null,
    // AND rather than a plain `status`, which the tab may already have set —
    // overwriting it would widen the selection past what the operator can see.
    // UNPAID orders are excluded by this: no waybill is ever issued for one, so
    // asking Shopee is a call that can only come back empty.
    AND: [{ status: { in: AWAITING_SHIPMENT } }],
  };

  const [rows, total] = await Promise.all([
    prisma.order.findMany({
      where: missingWhere,
      // Most urgent first, so a capped run works through what matters rather
      // than whatever happens to sort first.
      orderBy: [{ shipByDate: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
      take: REFRESH_TRACKING_BATCH,
      select: { id: true },
    }),
    prisma.order.count({ where: missingWhere }),
  ]);

  if (rows.length === 0) {
    return { refreshed: [], stillMissing: [], failed: [], total: 0, remaining: 0 };
  }

  const result = await fulfillmentService.refreshTrackingMany(rows.map((r) => r.id));
  return { ...result, total, remaining: Math.max(0, total - rows.length) };
}));

/**
 * POST /sync-mass - Re-read a whole selection from Shopee
 *
 * The habit Komplace built its bulk steps around: sync the selection, then act
 * on it. Body: { ids: string[] }
 */
router.post('/sync-mass', fulfillmentRoute('Mass sync', async (req) => {
  const { ids } = req.body || {};
  if (!Array.isArray(ids) || ids.length === 0) {
    const err = new Error('ids must be a non-empty array');
    err.statusCode = 400;
    throw err;
  }
  await assertAccessibleOrders(req.user, ids);
  return fulfillmentService.massSyncOrders(ids);
}));

/**
 * POST /:id/sync - Re-read this one order from Shopee
 *
 * The per-order counterpart of the store-wide sync. An order processed in
 * Seller Centre or Komplace looks stale here until the 15-minute run comes
 * round, and until now there was nothing to do about it but wait.
 */
router.post('/:id/sync', fulfillmentRoute('Sync order', async (req) => {
  await loadAccessibleOrder(req.user, req.params.id);
  return fulfillmentService.syncSingleOrder(req.params.id);
}));

/**
 * GET /:id/shipping-options - Modes, pickup addresses and time slots
 */
router.get('/:id/shipping-options', fulfillmentRoute('Shipping options', async (req) => {
  await loadAccessibleOrder(req.user, req.params.id);
  return fulfillmentService.getShippingOptions(req.params.id);
}));

/**
 * POST /:id/ship - Arrange shipment for one package
 * Body: { mode?, modeData? }
 */
router.post('/:id/ship', fulfillmentRoute('Ship', async (req) => {
  await loadAccessibleOrder(req.user, req.params.id);
  const { mode, modeData } = req.body || {};
  return fulfillmentService.arrangeShipment(req.params.id, { mode, modeData, userId: req.user.id });
}));

/**
 * GET /:id/retry-options - Pickup addresses and slots for a failed collection
 *
 * Separate from /shipping-options, which refuses anything already arranged —
 * and a package awaiting a retry is arranged by definition.
 */
router.get('/:id/retry-options', fulfillmentRoute('Retry options', async (req) => {
  await loadAccessibleOrder(req.user, req.params.id);
  return fulfillmentService.getRetryShippingOptions(req.params.id);
}));

/**
 * POST /:id/retry-ship - Re-arrange a failed pickup (status RETRY_SHIP)
 * Body: { addressId, pickupTimeId }
 */
router.post('/:id/retry-ship', fulfillmentRoute('Retry ship', async (req) => {
  await loadAccessibleOrder(req.user, req.params.id);
  const { addressId, pickupTimeId } = req.body || {};
  return fulfillmentService.retryShipment(req.params.id, { addressId, pickupTimeId });
}));

/**
 * POST /:id/cancel - Seller-initiated cancellation
 * Body: { reason: 'OUT_OF_STOCK' | 'UNDELIVERABLE_AREA', itemList? }
 */
router.post('/:id/cancel', fulfillmentRoute('Cancel', async (req) => {
  await loadAccessibleOrder(req.user, req.params.id);
  const { reason, itemList } = req.body || {};
  return fulfillmentService.cancelOrder(req.params.id, { reason, itemList });
}));

/**
 * POST /:id/handle-cancellation - Approve or reject a buyer's cancel request
 * Body: { operation: 'ACCEPT' | 'REJECT' }
 */
router.post('/:id/handle-cancellation', fulfillmentRoute('Handle cancellation', async (req) => {
  await loadAccessibleOrder(req.user, req.params.id);
  const { operation } = req.body || {};
  return fulfillmentService.respondToCancellation(req.params.id, operation);
}));

/**
 * GET /:id/split-options - Items and the grouping rules limiting a split
 */
router.get('/:id/split-options', fulfillmentRoute('Split options', async (req) => {
  await loadAccessibleOrder(req.user, req.params.id);
  return fulfillmentService.getSplitOptions(req.params.id);
}));

/**
 * POST /:id/split - Divide the order into packages
 * Body: { packages: [{ items: [{ itemId, modelId, orderItemId, promotionGroupId, addOnDealId }] }] }
 */
router.post('/:id/split', fulfillmentRoute('Split order', async (req) => {
  await loadAccessibleOrder(req.user, req.params.id);
  const { packages } = req.body || {};
  return fulfillmentService.splitOrder(req.params.id, packages);
}));

/**
 * POST /:id/unsplit - Merge a split order back into one package
 */
router.post('/:id/unsplit', fulfillmentRoute('Unsplit order', async (req) => {
  await loadAccessibleOrder(req.user, req.params.id);
  return fulfillmentService.unsplitOrder(req.params.id);
}));

/**
 * POST /refresh-tracking - Pull tracking numbers for many packages at once
 * Body: { ids: string[] }
 *
 * Declared before the `/:id/` route below so Express does not read the literal
 * path as an order id.
 */
router.post('/refresh-tracking', fulfillmentRoute('Refresh tracking', async (req) => {
  const { ids } = req.body || {};
  if (!Array.isArray(ids) || ids.length === 0) {
    const err = new Error('ids must be a non-empty array');
    err.statusCode = 400;
    throw err;
  }
  await assertAccessibleOrders(req.user, ids);
  return fulfillmentService.refreshTrackingMany(ids);
}));

/**
 * POST /:id/refresh-tracking - Pull the tracking number on demand
 */
router.post('/:id/refresh-tracking', fulfillmentRoute('Refresh tracking', async (req) => {
  await loadAccessibleOrder(req.user, req.params.id);
  return fulfillmentService.refreshTracking(req.params.id);
}));

/**
 * GET /:id/tracking-info - 3PL event history
 */
router.get('/:id/tracking-info', fulfillmentRoute('Tracking info', async (req) => {
  await loadAccessibleOrder(req.user, req.params.id);
  return fulfillmentService.getTrackingEvents(req.params.id);
}));

module.exports = router;

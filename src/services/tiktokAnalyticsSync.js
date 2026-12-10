'use strict';

/**
 * tiktokAnalyticsSync.js — Daily & backfill sync for TikTok Shop Analytics API (202509)
 * plus exact-Decimal fallback aggregation from OrderPro's `orders` table when a
 * shop has not yet granted `data.shop_analytics.public.read`.
 *
 * Official OAS endpoints used (all verified from `@tts-open-toolkit/cli` OAS):
 *   - GET /analytics/202509/shop/performance        (granularity=1D, currency=LOCAL, max 60d)
 *   - GET /analytics/202509/shop_videos/performance (1D slices for per-day video metrics)
 *   - GET /analytics/202509/shop_lives/performance  (session list over range, max 60d)
 *
 * Money & Timezone guarantees:
 *   - All monetary amounts stored as PostgreSQL DECIMAL(18, 2) and serialized as
 *     2-decimal strings ("1250000.00") in IDR using BigInt cent arithmetic.
 *   - Calendar day buckets use WIB (UTC+7); timestamps (`postedAt`, `startedAt`,
 *     `endedAt`, `updatedAt`) are stored & returned in UTC ISO-8601.
 *   - Never emits buyer PII (name, address, phone, buyerUsername).
 *   - Never logs access tokens or secrets.
 */

const prisma = require('../prisma/client.js');
const tiktokService = require('./tiktok.js');
const { ensureFreshToken, ensureTikTokShopCipher } = require('./tokens.js');

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** TikTok Shop Analytics API caps every single request window at 60 days. */
const MAX_API_RANGE_DAYS = 60;
/**
 * Re-sync window on daily runs. The OAS only exposes `latest_available_date`
 * and does not state how long figures keep changing, so re-read a few days.
 */
const INCREMENTAL_LOOKBACK_DAYS = 4;
/** Default video daily-slice backfill window on first sync (max 60 days). */
const DEFAULT_VIDEO_BACKFILL_DAYS = Math.min(
  MAX_API_RANGE_DAYS,
  Math.max(1, parseInt(process.env.TIKTOK_ANALYTICS_VIDEO_BACKFILL_DAYS || '', 10) || 30)
);
/** Polite delay between consecutive TikTok Analytics calls (ms) to stay well below rate limits. */
const DEFAULT_PACING_MS = Math.max(200, parseInt(process.env.TIKTOK_ANALYTICS_PACING_MS || '', 10) || 600);
/** Max pagination pages per single list query as a hard safety ceiling. */
const MAX_LIST_PAGES = 20;

const SCOPE_MISSING_MESSAGE =
  `Cakupan "${tiktokService.ANALYTICS_SCOPE_KEY}" belum diberikan oleh toko ini. ` +
  'Aktifkan cakupan Analytics di TikTok Shop Partner Center lalu klik "Otorisasi Ulang" di Kelola Toko.';

// ── Exact Decimal & Date Helpers ──────────────────────────────────────────────

/**
 * Parse a monetary or decimal input into a normalized fixed-scale decimal string
 * (e.g. `"1250000.00"`), using string parsing rather than float arithmetic.
 * Returns `null` for absent / `"-"` / non-numeric values.
 *
 * @param {unknown} raw
 * @param {number} [scale=2]
 * @returns {string|null}
 */
function parseDecimalString(raw, scale = 2) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'object') {
    if ('amount' in raw) return parseDecimalString(raw.amount, scale);
    if (typeof raw.toString === 'function') {
      const s = raw.toString();
      if (s !== '[object Object]') return parseDecimalString(s, scale);
    }
    return null;
  }
  const str = String(raw).trim();
  if (!str || str === '-' || str === '--' || str.toLowerCase() === 'nan') return null;

  const match = str.match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
  if (!match) {
    const num = Number(str);
    if (!Number.isFinite(num)) return null;
    return num.toFixed(scale);
  }

  const sign = match[1] === '-' ? '-' : '';
  const intPart = match[2].replace(/^0+(?=\d)/, '') || '0';
  const fracRaw = match[3] || '';

  if (scale === 0) return `${sign}${intPart}`;

  // Round half-up using exact integer digits if input has more fractional digits than `scale`
  if (fracRaw.length <= scale) {
    return `${sign}${intPart}.${fracRaw.padEnd(scale, '0')}`;
  }

  const factor = 10n ** BigInt(scale);
  const baseScaled = BigInt(intPart) * factor + BigInt(fracRaw.slice(0, scale));
  const nextDigit = Number(fracRaw[scale]);
  const rounded = nextDigit >= 5 ? baseScaled + 1n : baseScaled;
  const outInt = (rounded / factor).toString();
  const outFrac = (rounded % factor).toString().padStart(scale, '0');
  return `${sign}${outInt}.${outFrac}`;
}

/** Convert decimal string to scaled BigInt (cents for scale=2). */
function decimalToScaledBigInt(val, scale = 2) {
  const normalized = parseDecimalString(val, scale) ?? `0.${'0'.repeat(scale)}`;
  const neg = normalized.startsWith('-');
  const abs = neg ? normalized.slice(1) : normalized;
  const [iPart, fPart = ''] = abs.split('.');
  const scaled = BigInt(iPart) * (10n ** BigInt(scale)) + BigInt(fPart.padEnd(scale, '0').slice(0, scale));
  return neg ? -scaled : scaled;
}

/** Format scaled BigInt back into fixed-scale decimal string. */
function scaledBigIntToDecimal(scaled, scale = 2) {
  const neg = scaled < 0n;
  const abs = neg ? -scaled : scaled;
  const factor = 10n ** BigInt(scale);
  const intPart = (abs / factor).toString();
  const fracPart = (abs % factor).toString().padStart(scale, '0');
  return `${neg ? '-' : ''}${intPart}.${fracPart}`;
}

/** Exact addition of two decimal strings without floating-point rounding drift. */
function addDecimalStrings(a, b, scale = 2) {
  return scaledBigIntToDecimal(
    decimalToScaledBigInt(a, scale) + decimalToScaledBigInt(b, scale),
    scale
  );
}

/** Multiply unit price decimal string by integer quantity exactly. */
function multiplyDecimalByInt(unitPrice, qty, scale = 2) {
  const scaled = decimalToScaledBigInt(unitPrice, scale);
  const q = BigInt(Math.max(0, Math.trunc(Number(qty) || 0)));
  return scaledBigIntToDecimal(scaled * q, scale);
}

function parseIntSafe(val) {
  if (val === null || val === undefined || val === '' || val === '-') return 0;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function parseNullableInt(val) {
  if (val === null || val === undefined || val === '' || val === '-') return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/** Convert a UTC Date (or timestamp) to WIB (UTC+7) calendar date `YYYY-MM-DD`. */
function toWibDateString(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const wib = new Date(d.getTime() + WIB_OFFSET_MS);
  return wib.toISOString().slice(0, 10);
}

/** Validate strict `YYYY-MM-DD` calendar string. */
function isValidYmd(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(str || ''))) return false;
  const d = new Date(`${str}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === str;
}

/** Add `deltaDays` calendar days to a `YYYY-MM-DD` date string. */
function addDaysYmd(ymd, deltaDays) {
  const base = new Date(`${ymd}T00:00:00Z`);
  return new Date(base.getTime() + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

/** Calendar day difference `b - a` (in days) for two `YYYY-MM-DD` strings. */
function diffDaysYmd(fromYmd, toYmd) {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  return Math.round((b - a) / DAY_MS);
}

/** Convert inclusive WIB calendar date range `[fromYmd, toYmd]` to UTC Date bounds. */
function wibDateRangeToUtc(fromYmd, toYmd) {
  return {
    gte: new Date(`${fromYmd}T00:00:00.000+07:00`),
    lte: new Date(`${toYmd}T23:59:59.999+07:00`),
  };
}

/**
 * Parse TikTok `video_post_time` (ISO-8601 or `YYYY-MM-DD HH:mm:ss` in shop timezone WIB)
 * into a UTC `Date`.
 */
function parseTikTokDateTime(raw) {
  if (!raw) return null;
  if (typeof raw === 'number' || /^\d{9,13}$/.test(String(raw).trim())) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    return new Date(n > 1e12 ? n : n * 1000);
  }
  const s = String(raw).trim();
  if (!s || s === '-') return null;
  // Already has timezone offset or Z
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  // Bare shop-local timestamp ("2026-12-01 14:30:00" or "2026-12-01T14:30:00") -> WIB (+07:00)
  const isoLocal = s.replace(' ', 'T') + '+07:00';
  const d = new Date(isoLocal);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Parse Unix seconds (string or number) into UTC Date. */
function parseUnixSec(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === '-') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n > 1e12 ? n : n * 1000);
}

function normalizeHandle(raw) {
  if (!raw) return null;
  const clean = String(raw).replace(/^@/, '').trim();
  return clean || null;
}

// ── Official OAS 202509 Mappers ───────────────────────────────────────────────

/**
 * Map one interval from `GET /analytics/202509/shop/performance?granularity=1D`.
 */
function mapShopPerformanceInterval(interval) {
  const statDate = String(interval?.start_date || '').slice(0, 10);
  if (!isValidYmd(statDate)) return null;

  const sales = interval.sales || {};
  const traffic = interval.traffic || {};
  const gmvObj = sales.gmv || {};
  const breakdowns = Array.isArray(gmvObj.breakdowns) ? gmvObj.breakdowns : [];

  const breakdownAmount = (typeName) => {
    const found = breakdowns.find((b) => String(b?.type || '').toUpperCase() === typeName);
    return found ? parseDecimalString(found.gmv?.amount ?? found.amount, 2) : null;
  };

  return {
    statDate,
    currency: gmvObj.overall?.currency || sales.gross_revenue?.overall?.currency || 'IDR',
    gmv: parseDecimalString(gmvObj.overall?.amount, 2) ?? '0.00',
    gmvVideo: breakdownAmount('VIDEO'),
    gmvLive: breakdownAmount('LIVE'),
    gmvProductCard: breakdownAmount('PRODUCT_CARD'),
    grossRevenue: parseDecimalString(sales.gross_revenue?.overall?.amount, 2),
    refundAmount: parseDecimalString(sales.refunds?.amount, 2),
    orders: parseIntSafe(sales.orders_count),
    skuOrders: parseIntSafe(sales.sku_orders_count),
    units: parseIntSafe(sales.items_sold),
    buyers: parseIntSafe(sales.avg_customers_count),
    pageViews: parseNullableInt(traffic.avg_page_views),
    visitors: parseNullableInt(traffic.avg_visitors),
    // Official OAS spells this `avg_conversation_rate`; accept both spellings defensively.
    conversionRate: parseDecimalString(traffic.avg_conversion_rate ?? traffic.avg_conversation_rate, 6),
  };
}

/**
 * Map one video entry from `GET /analytics/202509/shop_videos/performance` for a 1-day slice.
 */
function mapVideoPerformanceItem(video, statDate, accountType = 'ALL') {
  const videoId = video?.id != null ? String(video.id).trim() : '';
  if (!videoId || !isValidYmd(statDate)) return null;

  const products = Array.isArray(video.products)
    ? video.products.map((p) => ({ id: String(p?.id || ''), name: String(p?.name || '') })).filter((p) => p.id)
    : null;

  return {
    videoId,
    statDate,
    tiktokUsername: normalizeHandle(video.username),
    accountType,
    title: video.title ? String(video.title).slice(0, 500) : null,
    postedAt: parseTikTokDateTime(video.video_post_time),
    durationSec: parseNullableInt(video.duration),
    currency: video.gmv?.currency || 'IDR',
    gmv: parseDecimalString(video.gmv?.amount, 2) ?? '0.00',
    gpm: parseDecimalString(video.gpm?.amount, 2),
    orders: parseIntSafe(video.sku_orders),
    units: parseIntSafe(video.items_sold),
    buyers: parseIntSafe(video.avg_customers),
    views: parseIntSafe(video.views),
    clickThroughRate: parseDecimalString(video.click_through_rate, 6),
    productsJson: products && products.length > 0 ? products : undefined,
  };
}

/**
 * Map one LIVE session entry from `GET /analytics/202509/shop_lives/performance`.
 */
function mapLiveSessionItem(session, accountType = 'ALL') {
  const liveId = session?.id != null ? String(session.id).trim() : '';
  if (!liveId) return null;

  const startedAt = parseUnixSec(session.start_time);
  const endedAt = parseUnixSec(session.end_time);
  const statDate = startedAt
    ? toWibDateString(startedAt)
    : (endedAt ? toWibDateString(endedAt) : toWibDateString(new Date()));

  const sales = session.sales_performance || {};
  const inter = session.interaction_performance || null;

  return {
    liveId,
    statDate,
    tiktokUsername: normalizeHandle(session.username),
    accountType,
    title: session.title ? String(session.title).slice(0, 500) : null,
    startedAt,
    endedAt,
    currency: sales.gmv?.currency || 'IDR',
    gmv: parseDecimalString(sales.gmv?.amount, 2) ?? '0.00',
    gmv24h: parseDecimalString(sales['24h_live_gmv']?.amount, 2),
    avgPrice: parseDecimalString(sales.avg_price?.amount, 2),
    orders: parseIntSafe(sales.sku_orders),
    createdOrders: parseNullableInt(sales.created_sku_orders),
    units: parseIntSafe(sales.items_sold),
    buyers: parseIntSafe(sales.customers),
    productsAdded: parseNullableInt(sales.products_added),
    differentProductsSold: parseNullableInt(sales.different_products_sold),
    clickToOrderRate: parseDecimalString(sales.click_to_order_rate, 6),
    // interaction_performance is only returned for OFFICIAL_ACCOUNTS & MARKETING_ACCOUNTS
    viewers: inter ? parseNullableInt(inter.viewers) : null,
    views: inter ? parseNullableInt(inter.views) : null,
    acu: inter ? parseNullableInt(inter.acu) : null,
    pcu: inter ? parseNullableInt(inter.pcu) : null,
    avgViewingDurationSec: inter ? parseDecimalString(inter.avg_viewing_duration, 2) : null,
    clickThroughRate: inter ? parseDecimalString(inter.click_through_rate, 6) : null,
    productClicks: inter ? parseNullableInt(inter.product_clicks) : null,
    productImpressions: inter ? parseNullableInt(inter.product_impressions) : null,
    likes: inter ? parseNullableInt(inter.likes) : null,
    comments: inter ? parseNullableInt(inter.comments) : null,
    shares: inter ? parseNullableInt(inter.shares) : null,
    newFollowers: inter ? parseNullableInt(inter.new_followers) : null,
  };
}

// ── Fallback Shop Daily from Orders Table ─────────────────────────────────────

/**
 * Pure aggregation: compute daily GMV/orders/units/buyers in WIB calendar days
 * from local `Order` rows when TikTok Shop Analytics scope is not granted
 * (or for Shopee stores).
 *
 * Definition (explicitly documented in API guide):
 *   - Includes orders whose status is NOT `CANCELLED` and NOT `UNPAID`.
 *   - `gmv` = sum of `price * quantity` across order items (IDR, 2 decimals).
 *   - `orders` = distinct `orderId` per day (deduplicates split packages).
 *   - `buyers` = distinct `buyerUserId` per day (falls back to distinct `orderId`
 *     when `buyerUserId` is null). Never reads or emits buyer PII.
 *
 * @param {Object} store
 * @param {Array<Object>} orderRows
 * @returns {Array<Object>}
 */
function aggregateOrdersToShopDaily(store, orderRows) {
  const byDate = new Map();

  for (const row of orderRows) {
    const status = String(row.status || '').toUpperCase();
    if (status === 'CANCELLED' || status === 'UNPAID') continue;

    const date = toWibDateString(row.orderDate);
    if (!byDate.has(date)) {
      byDate.set(date, {
        gmvCents: 0n,
        orderIds: new Set(),
        buyerKeys: new Set(),
        units: 0,
        maxUpdatedAt: row.updatedAt ? new Date(row.updatedAt) : null,
      });
    }

    const bucket = byDate.get(date);
    bucket.orderIds.add(String(row.orderId));
    bucket.buyerKeys.add(row.buyerUserId ? `u:${row.buyerUserId}` : `o:${row.orderId}`);

    let items = [];
    if (Array.isArray(row.items)) items = row.items;
    else if (typeof row.items === 'string') {
      try { items = JSON.parse(row.items); } catch { items = []; }
    }

    for (const it of Array.isArray(items) ? items : []) {
      const qty = Math.max(0, Math.trunc(Number(it?.quantity) || 0));
      if (qty <= 0) continue;
      bucket.units += qty;
      const lineTotal = multiplyDecimalByInt(it?.price ?? 0, qty, 2);
      bucket.gmvCents += decimalToScaledBigInt(lineTotal, 2);
    }

    if (row.updatedAt) {
      const upd = new Date(row.updatedAt);
      if (!bucket.maxUpdatedAt || upd > bucket.maxUpdatedAt) {
        bucket.maxUpdatedAt = upd;
      }
    }
  }

  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, b]) => ({
      store_id: store.id,
      store_name: store.name,
      platform: store.platform,
      date,
      source: 'orders',
      currency: 'IDR',
      gmv: scaledBigIntToDecimal(b.gmvCents, 2),
      orders: b.orderIds.size,
      units: b.units,
      buyers: b.buyerKeys.size,
      gmv_video: null,
      gmv_live: null,
      gmv_product_card: null,
      gross_revenue: null,
      refund_amount: null,
      page_views: null,
      visitors: null,
      conversion_rate: null,
      updated_at: b.maxUpdatedAt ? b.maxUpdatedAt.toISOString() : new Date().toISOString(),
    }));
}

// ── Polite Sync Engine ────────────────────────────────────────────────────────

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fetch all pages of `shop_videos/performance` for a single day slice `[dayYmd, nextDayYmd)`.
 */
async function fetchVideoDaySlice(
  { accessToken, shopCipher, dayYmd, accountType = 'ALL', pacingMs, sleepFn, apiClient }
) {
  const endDateLt = addDaysYmd(dayYmd, 1);
  const all = [];
  let pageToken = '';

  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    if (page > 0 && pacingMs > 0) await sleepFn(pacingMs);
    const resp = await apiClient.getShopVideoPerformanceList(accessToken, shopCipher, {
      startDateGe: dayYmd,
      endDateLt,
      pageSize: 100,
      pageToken,
      sortField: 'gmv',
      sortOrder: 'DESC',
      currency: 'LOCAL',
      accountType,
    });
    all.push(...resp.videos);
    if (!resp.nextPageToken || resp.videos.length === 0) break;
    pageToken = resp.nextPageToken;
  }

  return all;
}

/**
 * Fetch all pages of `shop_lives/performance` for a `[startDateGe, endDateLt)` window (max 60d).
 */
async function fetchLiveWindow(
  { accessToken, shopCipher, startDateGe, endDateLt, accountType = 'ALL', pacingMs, sleepFn, apiClient }
) {
  const all = [];
  let pageToken = '';

  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    if (page > 0 && pacingMs > 0) await sleepFn(pacingMs);
    const resp = await apiClient.getShopLivePerformanceList(accessToken, shopCipher, {
      startDateGe,
      endDateLt,
      pageSize: 100,
      pageToken,
      sortField: 'gmv',
      sortOrder: 'DESC',
      currency: 'LOCAL',
      accountType,
    });
    all.push(...resp.sessions);
    if (!resp.nextPageToken || resp.sessions.length === 0) break;
    pageToken = resp.nextPageToken;
  }

  return all;
}

/**
 * Sync TikTok Shop Analytics (shop daily, per-video daily, per-LIVE session)
 * for one active TikTok store.
 *
 * Never swallows scope errors silently: marks `analyticsScopeStatus = 'MISSING'`
 * and `lastAnalyticsSyncStatus = 'SCOPE_MISSING'` explicitly on `Store`.
 *
 * @param {string} storeId
 * @param {Object} [opts]
 * @param {number} [opts.backfillDays] - Force specific lookback window (1..60)
 * @param {number} [opts.pacingMs]
 * @param {Function} [opts.sleepFn]
 * @param {Object} [opts.apiClient]
 * @param {Object} [opts.db]
 */
async function syncStoreAnalytics(storeId, opts = {}) {
  const db = opts.db || prisma;
  const apiClient = opts.apiClient || tiktokService;
  const sleepFn = opts.sleepFn || defaultSleep;
  const pacingMs = opts.pacingMs !== undefined ? opts.pacingMs : DEFAULT_PACING_MS;
  const now = opts.now || new Date();

  const store = await db.store.findUnique({ where: { id: storeId } });
  if (!store) {
    return { ok: false, skipped: 'missing', storeId, error: 'Toko tidak ditemukan' };
  }
  if (!store.isActive) {
    return { ok: false, skipped: 'inactive', storeId, error: 'Toko nonaktif' };
  }
  if (store.platform !== 'TIKTOK') {
    return { ok: false, skipped: 'not_tiktok', storeId, error: 'Analytics TikTok Shop hanya untuk toko TikTok' };
  }

  let accessToken;
  let shopCipher;
  try {
    accessToken = opts.accessToken || await ensureFreshToken(store);
    shopCipher = opts.shopCipher || await ensureTikTokShopCipher(store, accessToken);
  } catch (err) {
    const msg = `Gagal menyiapkan token/shop_cipher: ${err.message}`.slice(0, 500);
    await db.store.update({
      where: { id: store.id },
      data: {
        lastAnalyticsSyncAt: new Date(),
        lastAnalyticsSyncStatus: 'ERROR',
        lastAnalyticsSyncError: msg,
      },
    }).catch(() => {});
    return { ok: false, storeId: store.id, status: 'ERROR', error: msg };
  }

  // Decide whether this is initial backfill or daily incremental re-sync
  const existingDaysCount = await db.tikTokShopDailyAnalytics.count({
    where: { storeId: store.id },
  });
  const isInitialBackfill = existingDaysCount === 0;
  const requestedDays = opts.backfillDays
    ? Math.min(MAX_API_RANGE_DAYS, Math.max(1, Math.trunc(Number(opts.backfillDays))))
    : (isInitialBackfill ? MAX_API_RANGE_DAYS : INCREMENTAL_LOOKBACK_DAYS);

  // Initial anchor: up to yesterday WIB (TikTok's latest_available_date refines this)
  const todayWib = toWibDateString(now);
  const probeEndLt = todayWib; // exclusive -> up to yesterday WIB
  const probeStartGe = addDaysYmd(probeEndLt, -requestedDays);

  let shopResp;
  try {
    shopResp = await apiClient.getShopPerformance(accessToken, shopCipher, {
      startDateGe: probeStartGe,
      endDateLt: probeEndLt,
      granularity: '1D',
      currency: 'LOCAL',
    });
  } catch (err) {
    if (tiktokService.isAnalyticsScopeMissingError(err)) {
      await db.store.update({
        where: { id: store.id },
        data: {
          analyticsScopeStatus: 'MISSING',
          lastAnalyticsSyncAt: new Date(),
          lastAnalyticsSyncStatus: 'SCOPE_MISSING',
          lastAnalyticsSyncError: SCOPE_MISSING_MESSAGE,
        },
      }).catch(() => {});
      console.warn(`[analytics] Store ${store.name} (${store.id}) missing scope ${tiktokService.ANALYTICS_SCOPE_KEY}`);
      return {
        ok: false,
        storeId: store.id,
        status: 'SCOPE_MISSING',
        code: 'analytics_scope_missing',
        error: SCOPE_MISSING_MESSAGE,
      };
    }

    const msg = (err instanceof tiktokService.TikTokRateLimitError
      ? `Terkena rate limit TikTok (429): ${err.message}. Akan dilanjutkan pada jadwal berikutnya.`
      : `Gagal sync shop performance: ${err.message}`
    ).slice(0, 500);

    await db.store.update({
      where: { id: store.id },
      data: {
        lastAnalyticsSyncAt: new Date(),
        lastAnalyticsSyncStatus: 'ERROR',
        lastAnalyticsSyncError: msg,
      },
    }).catch(() => {});
    return { ok: false, storeId: store.id, status: 'ERROR', error: msg };
  }

  // Scope is confirmed working!
  const syncedAt = new Date();
  const latestAvailableDate = isValidYmd(shopResp.latestAvailableDate)
    ? shopResp.latestAvailableDate
    : addDaysYmd(todayWib, -1);

  let shopDailyUpserted = 0;
  for (const interval of shopResp.intervals || []) {
    const mapped = mapShopPerformanceInterval(interval);
    if (!mapped) continue;
    await db.tikTokShopDailyAnalytics.upsert({
      where: { storeId_statDate: { storeId: store.id, statDate: mapped.statDate } },
      create: { storeId: store.id, ...mapped, syncedAt },
      update: { ...mapped, syncedAt },
    });
    shopDailyUpserted += 1;
  }

  // Track partial warnings (e.g. rate limit mid-run) so shop daily is still preserved
  const warnings = [];
  let rateLimited = false;
  let videoRowsUpserted = 0;
  let liveSessionsUpserted = 0;
  let discoveredOfficialUsername = store.tiktokUsername || null;

  // ── 2. Per-LIVE session performance (single 60d/incremental range sweep) ──
  const liveEndLt = addDaysYmd(latestAvailableDate, 1);
  const liveStartGe = addDaysYmd(liveEndLt, -requestedDays);

  try {
    if (pacingMs > 0) await sleepFn(pacingMs);
    const liveSessions = await fetchLiveWindow({
      accessToken,
      shopCipher,
      startDateGe: liveStartGe,
      endDateLt: liveEndLt,
      accountType: 'ALL',
      pacingMs,
      sleepFn,
      apiClient,
    });

    for (const s of liveSessions) {
      const mapped = mapLiveSessionItem(s, 'ALL');
      if (!mapped) continue;
      await db.tikTokLiveSessionAnalytics.upsert({
        where: { storeId_liveId: { storeId: store.id, liveId: mapped.liveId } },
        create: { storeId: store.id, ...mapped, syncedAt },
        update: { ...mapped, syncedAt },
      });
      liveSessionsUpserted += 1;
    }

    // Tag official account username if still unknown (1 lightweight call)
    if (!discoveredOfficialUsername && liveSessions.length > 0) {
      try {
        if (pacingMs > 0) await sleepFn(pacingMs);
        const offLives = await apiClient.getShopLivePerformanceList(accessToken, shopCipher, {
          startDateGe: liveStartGe,
          endDateLt: liveEndLt,
          pageSize: 5,
          accountType: 'OFFICIAL_ACCOUNTS',
          currency: 'LOCAL',
        });
        const handle = normalizeHandle(offLives.sessions?.[0]?.username);
        if (handle) discoveredOfficialUsername = handle;
      } catch {
        // Best-effort handle discovery only
      }
    }
  } catch (err) {
    if (err instanceof tiktokService.TikTokRateLimitError) {
      rateLimited = true;
      warnings.push('LIVE sync terhenti sementara karena rate limit TikTok (429)');
    } else {
      warnings.push(`LIVE sync gagal: ${err.message}`);
    }
  }

  // ── 3. Per-Video daily performance (1-day slices up to latestAvailableDate) ─
  if (!rateLimited) {
    const videoLookback = opts.backfillDays
      ? Math.min(MAX_API_RANGE_DAYS, Math.max(1, Math.trunc(Number(opts.backfillDays))))
      : (isInitialBackfill ? DEFAULT_VIDEO_BACKFILL_DAYS : INCREMENTAL_LOOKBACK_DAYS);

    const videoEndInclusive = latestAvailableDate;
    const videoStartInclusive = addDaysYmd(videoEndInclusive, -(videoLookback - 1));

    // Discover official TikTok username via 1 lightweight OFFICIAL_ACCOUNTS call if still unknown
    if (!discoveredOfficialUsername) {
      try {
        if (pacingMs > 0) await sleepFn(pacingMs);
        const offVids = await apiClient.getShopVideoPerformanceList(accessToken, shopCipher, {
          startDateGe: videoStartInclusive,
          endDateLt: addDaysYmd(videoEndInclusive, 1),
          pageSize: 5,
          accountType: 'OFFICIAL_ACCOUNTS',
          currency: 'LOCAL',
        });
        const handle = normalizeHandle(offVids.videos?.[0]?.username);
        if (handle) discoveredOfficialUsername = handle;
      } catch {
        // Best-effort only
      }
    }

    for (let dayOffset = 0; dayOffset < videoLookback; dayOffset++) {
      const dayYmd = addDaysYmd(videoStartInclusive, dayOffset);
      try {
        if (pacingMs > 0) await sleepFn(pacingMs);
        const videos = await fetchVideoDaySlice({
          accessToken,
          shopCipher,
          dayYmd,
          accountType: 'ALL',
          pacingMs,
          sleepFn,
          apiClient,
        });

        for (const v of videos) {
          const mapped = mapVideoPerformanceItem(v, dayYmd, 'ALL');
          if (!mapped) continue;
          const createData = { storeId: store.id, ...mapped, syncedAt };
          const updateData = { ...mapped, syncedAt };
          if (createData.productsJson === undefined) delete createData.productsJson;
          if (updateData.productsJson === undefined) delete updateData.productsJson;

          await db.tikTokVideoDailyAnalytics.upsert({
            where: {
              storeId_videoId_statDate: {
                storeId: store.id,
                videoId: mapped.videoId,
                statDate: mapped.statDate,
              },
            },
            create: createData,
            update: updateData,
          });
          videoRowsUpserted += 1;
        }
      } catch (err) {
        if (err instanceof tiktokService.TikTokRateLimitError) {
          rateLimited = true;
          warnings.push(`Video sync berhenti di ${dayYmd} karena rate limit TikTok (429)`);
          break;
        }
        warnings.push(`Video sync ${dayYmd} gagal: ${err.message}`);
      }
    }
  }

  const syncStatus = warnings.length > 0 ? 'ERROR' : 'OK';
  const syncError = warnings.length > 0 ? warnings.join(' | ').slice(0, 500) : null;

  await db.store.update({
    where: { id: store.id },
    data: {
      analyticsScopeStatus: 'GRANTED',
      ...(discoveredOfficialUsername && !store.tiktokUsername
        ? { tiktokUsername: discoveredOfficialUsername }
        : {}),
      lastAnalyticsSyncAt: syncedAt,
      lastAnalyticsSyncStatus: syncStatus,
      lastAnalyticsSyncError: syncError,
      analyticsLatestDate: latestAvailableDate,
    },
  });

  console.log(
    `[analytics] Store ${store.name}: ${shopDailyUpserted} shop day(s), ` +
    `${videoRowsUpserted} video-day row(s), ${liveSessionsUpserted} LIVE session(s) ` +
    `(latest=${latestAvailableDate}, status=${syncStatus})`
  );

  return {
    ok: syncStatus === 'OK',
    storeId: store.id,
    storeName: store.name,
    status: syncStatus,
    latestAvailableDate,
    isInitialBackfill,
    shopDailyUpserted,
    videoRowsUpserted,
    liveSessionsUpserted,
    tiktokUsername: discoveredOfficialUsername,
    warnings,
    error: syncError,
  };
}

/**
 * Daily sweep across all active TikTok stores (sequential to respect TikTok rate limits).
 */
async function syncAllTikTokAnalytics(opts = {}) {
  const stores = await prisma.store.findMany({
    where: { isActive: true, platform: 'TIKTOK', needsReconnect: false },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  });

  if (stores.length === 0) return { count: 0, results: [] };

  console.log(`[analytics] Running scheduled sweep for ${stores.length} TikTok store(s)…`);
  const results = [];
  for (let i = 0; i < stores.length; i++) {
    if (i > 0) await defaultSleep(2000);
    try {
      results.push(await syncStoreAnalytics(stores[i].id, opts));
    } catch (err) {
      console.error(`[analytics] Unexpected error on store ${stores[i].id}:`, err.message);
      results.push({ ok: false, storeId: stores[i].id, status: 'ERROR', error: err.message });
    }
  }
  return { count: results.length, results };
}

module.exports = {
  MAX_API_RANGE_DAYS,
  INCREMENTAL_LOOKBACK_DAYS,
  DEFAULT_VIDEO_BACKFILL_DAYS,
  SCOPE_MISSING_MESSAGE,
  parseDecimalString,
  decimalToScaledBigInt,
  scaledBigIntToDecimal,
  addDecimalStrings,
  multiplyDecimalByInt,
  toWibDateString,
  isValidYmd,
  addDaysYmd,
  diffDaysYmd,
  wibDateRangeToUtc,
  parseTikTokDateTime,
  parseUnixSec,
  mapShopPerformanceInterval,
  mapVideoPerformanceItem,
  mapLiveSessionItem,
  aggregateOrdersToShopDaily,
  syncStoreAnalytics,
  syncAllTikTokAnalytics,
};

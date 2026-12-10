'use strict';

/**
 * Scheduler — BullMQ repeatable sync jobs
 *
 * On server startup, registers a repeatable BullMQ job for every active store
 * so orders are synced automatically every SYNC_INTERVAL_MS milliseconds
 * (default: 15 minutes) without any user clicking "Sync".
 *
 * Public API:
 *   scheduler.start()          — call once at startup
 *   scheduler.addStore(id)     — call when a new store is connected / activated
 *   scheduler.removeStore(id)  — call when a store is deactivated / deleted
 */

const prisma = require('../prisma/client.js');
const { syncQueue, connection, isRedisReady } = require('./queue.js');
const fulfillmentService = require('./fulfillment.js');
const tokenService = require('./tokens.js');
const activity = require('./activity.js');
const productBoost = require('./productBoost.js');
const tiktokAnalyticsSync = require('./tiktokAnalyticsSync.js');

// ── Configuration ─────────────────────────────────────────────────────────────

/** How often to sync each store (ms). 15 minutes default. */
const SYNC_INTERVAL_MS = parseInt(process.env.SYNC_INTERVAL_MS || '', 10) || 15 * 60 * 1000;

/** BullMQ job options shared by all repeatable sync jobs */
function repeatableJobOpts(storeId) {
  return {
    jobId: `auto-sync-${storeId}`,      // stable ID so we can remove it later
    repeat: { every: SYNC_INTERVAL_MS },
    removeOnComplete: { count: 10 },     // keep only last 10 completed jobs per store
    removeOnFail: { count: 20 },
  };
}

// ── Redis readiness helper ────────────────────────────────────────────────────

/**
 * Wait until ioredis is in 'ready' state before attempting any queue operations.
 * Times out after `timeoutMs` and resolves (not rejects) so the scheduler can
 * continue without crashing the process.
 *
 * @param {number} [timeoutMs=10000]
 * @returns {Promise<boolean>} true if ready, false if timed out
 */
function waitForRedis(timeoutMs = 10_000) {
  return new Promise((resolve) => {
    // Already connected
    if (connection.status === 'ready') {
      return resolve(true);
    }

    const timer = setTimeout(() => {
      console.warn('[scheduler] Redis not ready after timeout — skipping job registration');
      resolve(false);
    }, timeoutMs);

    connection.once('ready', () => {
      clearTimeout(timer);
      resolve(true);
    });

    // Also handle the case where connection fails permanently
    connection.once('error', () => {
      // Don't reject — just let the timeout handle it
    });
  });
}

// ── Core helpers ──────────────────────────────────────────────────────────────

/**
 * Register (or re-register) a repeatable sync job for a single store.
 * Safe to call multiple times — BullMQ deduplicates by jobId.
 *
 * @param {string} storeId
 * @returns {Promise<boolean>} whether the job was actually registered — a
 *   caller tracking whether auto-sync is live cannot tell that from a silent
 *   return, and Redis can drop between the readiness check and this call.
 */
async function addStore(storeId) {
  if (!isRedisReady()) {
    console.warn(`[scheduler] Redis not available — skipping job registration for store ${storeId}`);
    return false;
  }
  await syncQueue.add(
    'sync-store',
    { storeId },
    repeatableJobOpts(storeId),
  );
  console.log(`[scheduler] Repeatable sync registered for store ${storeId} (every ${SYNC_INTERVAL_MS / 60_000} min)`);
  return true;
}

/**
 * Remove the repeatable sync job for a store (e.g. when deactivated).
 *
 * @param {string} storeId
 */
async function removeStore(storeId) {
  if (!isRedisReady()) {
    console.warn(`[scheduler] Redis not available — cannot remove job for store ${storeId}`);
    return;
  }
  try {
    await syncQueue.removeRepeatable('sync-store', { every: SYNC_INTERVAL_MS }, `auto-sync-${storeId}`);
    console.log(`[scheduler] Repeatable sync removed for store ${storeId}`);
  } catch (err) {
    console.warn(`[scheduler] Could not remove repeatable job for store ${storeId}:`, err.message);
  }
}

// ── Token upkeep ──────────────────────────────────────────────────────────────

// Shopee access tokens last 4 hours and refresh tokens 30 days, rotating on each
// refresh. Checking twice as often as strictly needed means a missed tick (a
// restart, a brief outage) never lets a token lapse.
const TOKEN_CHECK_EVERY_MS    = (parseInt(process.env.TOKEN_REFRESH_CHECK_MINUTES, 10) || 30) * 60_000;
const TOKEN_REFRESH_THRESHOLD = parseInt(process.env.TOKEN_REFRESH_THRESHOLD_MINUTES, 10) || 90;

let tokenRefreshTimer = null;

/**
 * Keep every store's token chain alive.
 *
 * Without this, tokens are only refreshed when a sync happens to run — so a
 * sync that has been broken for a month (say, because no worker was running)
 * takes the 30-day refresh window down with it and the merchant is forced to
 * re-authorize by hand. That is a recoverable outage turning into manual work.
 *
 * Runs on a plain timer, deliberately independent of Redis and the queue.
 */
function startTokenRefresh() {
  if (tokenRefreshTimer) return;

  const run = async () => {
    try {
      await tokenService.refreshExpiringTokens(TOKEN_REFRESH_THRESHOLD);
    } catch (err) {
      console.error('[scheduler] Token refresh sweep failed:', err.message);
    }
  };

  run();
  tokenRefreshTimer = setInterval(run, TOKEN_CHECK_EVERY_MS);
  if (typeof tokenRefreshTimer.unref === 'function') tokenRefreshTimer.unref();

  console.log(
    `[scheduler] Token refresh scheduled every ${TOKEN_CHECK_EVERY_MS / 60_000} min ` +
    `(refreshing anything expiring within ${TOKEN_REFRESH_THRESHOLD} min)`
  );
}

/** Stop the token timer (used by tests and graceful shutdown). */
function stopTokenRefresh() {
  if (tokenRefreshTimer) {
    clearInterval(tokenRefreshTimer);
    tokenRefreshTimer = null;
  }
}

// ── AWB housekeeping ──────────────────────────────────────────────────────────

const AWB_RETENTION_DAYS  = parseInt(process.env.AWB_RETENTION_DAYS, 10) || 30;
const AWB_CLEANUP_EVERY_MS = 24 * 60 * 60 * 1000;

let awbCleanupTimer = null;

/**
 * Periodically delete downloaded air waybills past the retention window.
 *
 * Deliberately not a BullMQ job: this is local disk housekeeping for the
 * process that wrote the files, and it must keep working when Redis is down.
 */
function startAwbCleanup() {
  if (awbCleanupTimer) return;

  const run = async () => {
    try {
      await fulfillmentService.cleanupOldAwbFiles(AWB_RETENTION_DAYS);
    } catch (err) {
      console.error('[scheduler] AWB cleanup failed:', err.message);
    }
    // Same daily beat, separate failure: one must not stop the other.
    try {
      await activity.pruneOld();
    } catch (err) {
      console.error('[scheduler] Activity log prune failed:', err.message);
    }
    try {
      await productBoost.pruneOld();
    } catch (err) {
      console.error('[scheduler] Boost history prune failed:', err.message);
    }
  };

  run();
  awbCleanupTimer = setInterval(run, AWB_CLEANUP_EVERY_MS);
  // Do not hold the process open just for housekeeping
  if (typeof awbCleanupTimer.unref === 'function') awbCleanupTimer.unref();

  console.log(`[scheduler] AWB cleanup scheduled daily (retention: ${AWB_RETENTION_DAYS} days)`);
}

/** Stop the housekeeping timer (used by tests and graceful shutdown). */
function stopAwbCleanup() {
  if (awbCleanupTimer) {
    clearInterval(awbCleanupTimer);
    awbCleanupTimer = null;
  }
}

// ── TikTok Shop Analytics daily sync ──────────────────────────────────────────

const ANALYTICS_SYNC_EVERY_MS =
  (parseInt(process.env.TIKTOK_ANALYTICS_SYNC_HOURS || '', 10) || 24) * 60 * 60 * 1000;
const ANALYTICS_INITIAL_DELAY_MS = 2 * 60 * 1000;

let analyticsTimer = null;
let analyticsInitTimer = null;

/**
 * Schedule daily TikTok Shop Analytics sync (shop daily, per-video, per-LIVE).
 * Runs independently of Redis, matching token upkeep and housekeeping.
 */
function startAnalyticsSync() {
  if (analyticsTimer || analyticsInitTimer) return;

  const run = async () => {
    try {
      await tiktokAnalyticsSync.syncAllTikTokAnalytics();
    } catch (err) {
      console.error('[scheduler] TikTok analytics sweep failed:', err.message);
    }
  };

  analyticsInitTimer = setTimeout(() => {
    analyticsInitTimer = null;
    run();
  }, ANALYTICS_INITIAL_DELAY_MS);
  if (typeof analyticsInitTimer.unref === 'function') analyticsInitTimer.unref();

  analyticsTimer = setInterval(run, ANALYTICS_SYNC_EVERY_MS);
  if (typeof analyticsTimer.unref === 'function') analyticsTimer.unref();

  console.log(`[scheduler] TikTok analytics sync scheduled every ${ANALYTICS_SYNC_EVERY_MS / 3_600_000}h`);
}

function stopAnalyticsSync() {
  if (analyticsInitTimer) {
    clearTimeout(analyticsInitTimer);
    analyticsInitTimer = null;
  }
  if (analyticsTimer) {
    clearInterval(analyticsTimer);
    analyticsTimer = null;
  }
}

// ── Startup ───────────────────────────────────────────────────────────────────

/**
 * Whether the repeatable sync jobs are actually registered right now.
 *
 * Read by `GET /orders/sync-status` so the UI can say auto-sync is down,
 * instead of leaving the operator to infer it from a "last synced" stamp that
 * quietly stops moving.
 */
let autoSyncRegistered = false;
let registering = false;

function isAutoSyncRunning() {
  return autoSyncRegistered;
}

/**
 * Register the repeatable job for every active store.
 *
 * Guarded against overlapping runs: the retry below and a reconnect event can
 * both fire, and BullMQ deduplicates by jobId anyway — but doing the work twice
 * at once wastes a DB read and muddles the log.
 *
 * @returns {Promise<boolean>} whether registration completed
 */
async function registerAllStores() {
  if (registering) return autoSyncRegistered;
  registering = true;

  try {
    let stores;
    try {
      stores = await prisma.store.findMany({
        where: { isActive: true },
        select: { id: true, name: true, platform: true },
      });
    } catch (err) {
      console.error('[scheduler] Failed to load active stores from DB:', err.message);
      return false;
    }

    if (stores.length === 0) {
      console.log('[scheduler] No active stores found — no repeatable jobs registered');
      autoSyncRegistered = true;
      return true;
    }

    console.log(`[scheduler] Registering repeatable sync for ${stores.length} active store(s)…`);
    let failures = 0;
    for (const store of stores) {
      try {
        if (!await addStore(store.id)) failures++;
      } catch (err) {
        failures++;
        console.error(`[scheduler] Failed to register sync for store ${store.id} (${store.name}):`, err.message);
      }
    }

    if (failures === stores.length) {
      console.error('[scheduler] No store could be registered — auto-sync is not running');
      return false;
    }

    autoSyncRegistered = true;
    console.log('[scheduler] All repeatable sync jobs registered');
    return true;
  } finally {
    registering = false;
  }
}

/**
 * Bootstrap: register repeatable jobs for all currently active stores.
 * Call this once after the server starts.
 *
 * Redis is often slower to accept connections than the API is to boot —
 * container start order, a restarting Redis, a slow network. This used to give
 * up after ten seconds and never look again, so auto-sync stayed dead until
 * somebody restarted the server, with nothing on screen to say so. The wait is
 * now open-ended: registration happens the moment Redis is reachable, whether
 * that is on the first attempt or an hour later.
 */
async function start() {
  console.log(`[scheduler] Starting — sync interval: ${SYNC_INTERVAL_MS / 60_000} min`);

  // Both of these run on plain timers, before the Redis gate below. Token
  // upkeep especially must not depend on the queue: a broken queue is exactly
  // when tokens would otherwise be left to expire.
  startTokenRefresh();
  startAwbCleanup();
  startAnalyticsSync();
  productBoost.start();

  if (await waitForRedis(10_000)) {
    if (await registerAllStores()) {
      warnIfNoWorker();
      return;
    }
  }

  console.warn('[scheduler] Auto-sync not registered yet — will keep trying until Redis is reachable');
  retryRegistration();
}

/** How often to look again once the first attempt failed. */
const REGISTRATION_RETRY_MS = 60_000;

/**
 * Keep attempting registration in the background until it succeeds.
 *
 * Both triggers are kept on purpose: the 'ready' event catches a reconnect
 * promptly, and the timer covers a Redis that was reachable but whose store
 * read failed, which fires no event at all.
 */
function retryRegistration() {
  if (autoSyncRegistered) return;

  const attempt = async () => {
    if (autoSyncRegistered) return;
    if (!isRedisReady()) return;

    if (await registerAllStores()) {
      clearInterval(timer);
      connection.off('ready', attempt);
      console.log('[scheduler] Auto-sync recovered — repeatable sync jobs are registered');
      warnIfNoWorker();
    }
  };

  const timer = setInterval(() => { attempt().catch(() => {}); }, REGISTRATION_RETRY_MS);
  if (typeof timer.unref === 'function') timer.unref();

  connection.on('ready', () => { attempt().catch(() => {}); });
}

/**
 * Warn loudly when repeatable sync jobs are being queued with nothing consuming them.
 *
 * This is the failure mode where the API is started on its own (`npm start`)
 * without `npm run worker`: every scheduled sync is accepted and silently
 * accumulates in Redis, and the UI just shows no orders.
 *
 * Checked after a delay so a worker that is still booting is not misreported.
 */
function warnIfNoWorker() {
  const CHECK_DELAY_MS = 30_000;

  const timer = setTimeout(async () => {
    try {
      const workers = await syncQueue.getWorkers();
      if (!workers || workers.length === 0) {
        console.warn('[scheduler] ⚠ No sync worker is consuming the "order-sync" queue.');
        console.warn('[scheduler] ⚠ Scheduled syncs will queue up and never run. Start it with: npm run worker');
        console.warn('[scheduler] ⚠ (Manual syncs from the UI fall back to running in-process.)');
      } else {
        console.log(`[scheduler] ${workers.length} sync worker(s) connected`);
      }
    } catch (err) {
      console.warn(`[scheduler] Could not check for sync workers: ${err.message}`);
    }
  }, CHECK_DELAY_MS);

  if (typeof timer.unref === 'function') timer.unref();
}

module.exports = {
  start,
  isAutoSyncRunning,
  addStore,
  removeStore,
  startTokenRefresh,
  stopTokenRefresh,
  startAwbCleanup,
  stopAwbCleanup,
  startAnalyticsSync,
  stopAnalyticsSync,
};


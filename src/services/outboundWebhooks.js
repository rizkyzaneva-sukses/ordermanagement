'use strict';

/**
 * outboundWebhooks.js — Signed HMAC-SHA256 outbound webhook engine.
 *
 * Delivers versioned JSON events (`order.created`, `order.updated`,
 * `order.shipped`, `order.cancelled`, `stock.updated`, `webhook.test`) to
 * admin-registered HTTP/HTTPS endpoints, filtered by store scope so each
 * downstream brand app (e.g. JYF Footwear) only receives its own stores.
 *
 * Delivery runs through the `outbound-webhooks` BullMQ queue with exponential
 * backoff retries when Redis + worker are available, and gracefully falls back
 * to non-blocking in-process delivery when running without a worker.
 */

const crypto = require('crypto');
const prisma = require('../prisma/client.js');
const { encrypt, decrypt } = require('../utils/crypto.js');
const {
  API_VERSION,
  formatPublicStore,
  formatPublicOrder,
  buildListingSkuLookup,
} = require('./publicFormat.js');

const WEBHOOK_SECRET_PREFIX = 'whsec_';
const DELIVERY_TIMEOUT_MS = parseInt(process.env.WEBHOOK_TIMEOUT_MS, 10) || 15_000;
const MAX_RESPONSE_BODY_CHARS = 1000;
const MAX_ERROR_CHARS = 500;
const MAX_BULLMQ_ATTEMPTS = 5;

const WEBHOOK_EVENTS = [
  {
    id: 'order.created',
    group: 'Pesanan',
    label: 'Pesanan Baru',
    description: 'Terkirim saat pesanan baru pertama kali masuk ke OrderPro',
  },
  {
    id: 'order.updated',
    group: 'Pesanan',
    label: 'Pesanan Diperbarui',
    description: 'Terkirim saat status, nomor resi, kurir, atau item pesanan berubah',
  },
  {
    id: 'order.shipped',
    group: 'Pesanan',
    label: 'Pesanan Dikirim',
    description: 'Terkirim saat status pesanan berpindah menjadi SHIPPED (sudah diserahkan ke kurir)',
  },
  {
    id: 'order.cancelled',
    group: 'Pesanan',
    label: 'Pesanan Dibatalkan',
    description: 'Terkirim saat pesanan dibatalkan (CANCELLED)',
  },
  {
    id: 'stock.updated',
    group: 'Produk & Stok',
    label: 'Stok Master Diubah',
    description: 'Terkirim saat stok Master SKU diubah melalui UI maupun Public API',
  },
];

const VALID_EVENT_IDS = new Set(WEBHOOK_EVENTS.map((e) => e.id));

/** Generate a cryptographically random webhook signing secret (`whsec_...`). */
function generateWebhookSecret() {
  const secret = `${WEBHOOK_SECRET_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
  const secretHint = `${WEBHOOK_SECRET_PREFIX}••••${secret.slice(-6)}`;
  return { secret, secretHint };
}

/** Encrypt secret at rest using AES-256-GCM (same helper as Store tokens). */
function encryptSecret(plain) {
  return encrypt(String(plain || ''));
}

/** Decrypt secret from DB (supports raw `whsec_...` fallback in unit tests). */
function decryptSecret(stored) {
  if (!stored) return '';
  if (stored.startsWith(WEBHOOK_SECRET_PREFIX) && !stored.includes(':')) {
    return stored;
  }
  return decrypt(stored);
}

/**
 * Validate a target webhook URL.
 * Allows http/https (including internal Docker service hostnames on EasyPanel),
 * while blocking non-HTTP schemes and cloud instance metadata IPs.
 */
function validateWebhookUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    const err = new Error('URL webhook tidak valid. Gunakan format https://...');
    err.statusCode = 400;
    throw err;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    const err = new Error('URL webhook hanya mendukung protokol http:// atau https://');
    err.statusCode = 400;
    throw err;
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === '169.254.169.254' ||
    host.startsWith('169.254.') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === '0.0.0.0' ||
    host === '[::]'
  ) {
    const err = new Error('Host tujuan webhook tidak diizinkan demi keamanan');
    err.statusCode = 400;
    throw err;
  }

  return parsed.toString();
}

/** Validate subscribed event list. */
function validateWebhookEvents(events) {
  if (!Array.isArray(events) || events.length === 0) {
    const err = new Error('Pilih minimal satu event untuk webhook');
    err.statusCode = 400;
    throw err;
  }
  const unique = [...new Set(events.map((e) => String(e || '').trim()).filter(Boolean))];
  const invalid = unique.filter((e) => !VALID_EVENT_IDS.has(e));
  if (invalid.length > 0) {
    const err = new Error(`Event webhook tidak dikenali: ${invalid.join(', ')}`);
    err.statusCode = 400;
    throw err;
  }
  return unique;
}

/**
 * Compute HMAC-SHA256 webhook signature header value (`sha256=<hex>`).
 * Signed string format: `${timestamp}.${rawBody}` (prevents replay attacks).
 */
function signWebhookPayload(secret, timestamp, rawBody) {
  const mac = crypto
    .createHmac('sha256', String(secret))
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `sha256=${mac}`;
}

/**
 * Verify an incoming `X-OrderPro-Signature` header (also exported for tests/docs).
 */
function verifyWebhookSignature(secret, timestamp, rawBody, signatureHeader, opts = {}) {
  const { maxAgeSec = 300, nowSec = Math.floor(Date.now() / 1000) } = opts;

  if (!secret || !timestamp || !signatureHeader) {
    return { ok: false, reason: 'Missing secret, timestamp, or signature' };
  }

  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum) || tsNum <= 0) {
    return { ok: false, reason: 'Invalid timestamp' };
  }
  if (maxAgeSec > 0 && Math.abs(nowSec - tsNum) > maxAgeSec) {
    return { ok: false, reason: 'Timestamp outside allowed tolerance window' };
  }

  const expected = signWebhookPayload(secret, String(timestamp), rawBody);
  const actualBuf = Buffer.from(String(signatureHeader), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return { ok: false, reason: 'Signature mismatch' };
  }

  const match = crypto.timingSafeEqual(actualBuf, expectedBuf);
  return match ? { ok: true } : { ok: false, reason: 'Signature mismatch' };
}

/**
 * Classify whether an order insert/update warrants an outbound webhook event,
 * returning one primary event name or `null` if nothing meaningful changed.
 *
 * @param {Object|null} before - Existing Order row before update (null on insert)
 * @param {Object} after - Resulting Order row after insert/update
 * @returns {'order.created'|'order.cancelled'|'order.shipped'|'order.updated'|null}
 */
function classifyOrderChange(before, after) {
  if (!after) return null;
  if (!before) return 'order.created';

  const prevStatus = String(before.status || '');
  const nextStatus = String(after.status || '');

  if (prevStatus !== 'CANCELLED' && nextStatus === 'CANCELLED') {
    return 'order.cancelled';
  }
  if (prevStatus !== 'SHIPPED' && nextStatus === 'SHIPPED') {
    return 'order.shipped';
  }

  const normalizeDate = (d) => (d ? new Date(d).getTime() : null);
  const normalizeItems = (v) => (typeof v === 'string' ? v : JSON.stringify(Array.isArray(v) ? v : []));

  const changed =
    prevStatus !== nextStatus ||
    (before.logisticsStatus || null) !== (after.logisticsStatus || null) ||
    (before.trackingNumber || null) !== (after.trackingNumber || null) ||
    (before.shippingCourier || '') !== (after.shippingCourier || '') ||
    (before.buyerName || '') !== (after.buyerName || '') ||
    (before.buyerUsername || null) !== (after.buyerUsername || null) ||
    (before.cancelReason || null) !== (after.cancelReason || null) ||
    normalizeDate(before.shipByDate) !== normalizeDate(after.shipByDate) ||
    normalizeItems(before.items) !== normalizeItems(after.items);

  return changed ? 'order.updated' : null;
}

/** Check if an endpoint subscribes to a given event and storeId. */
function endpointMatches(endpoint, event, storeId) {
  if (!endpoint?.isActive) return false;
  if (event !== 'webhook.test') {
    const events = Array.isArray(endpoint.events) ? endpoint.events : [];
    if (!events.includes(event)) return false;
  }
  const storeIds = Array.isArray(endpoint.storeIds) ? endpoint.storeIds : [];
  if (storeIds.length > 0 && storeId) {
    if (!storeIds.includes(storeId)) return false;
  }
  return true;
}

/** Build a standard versioned webhook envelope. */
function buildEnvelope({ event, eventId, store, data, previousStatus }) {
  return {
    id: eventId || `evt_${crypto.randomUUID().replace(/-/g, '')}`,
    event,
    version: API_VERSION,
    createdAt: new Date().toISOString(),
    ...(store ? { store: formatPublicStore(store) } : {}),
    ...(previousStatus ? { previousStatus } : {}),
    data,
  };
}

/**
 * Deliver one persisted `WebhookDelivery` row over HTTP POST with HMAC signing.
 *
 * When invoked by BullMQ worker (`throwOnFail: true`), non-2xx or network errors
 * throw so BullMQ schedules the next exponential backoff attempt.
 */
async function deliverById(deliveryId, opts = {}) {
  const { throwOnFail = false, fetchFn = fetch, db = prisma } = opts;
  const startedAt = Date.now();

  const delivery = await db.webhookDelivery.findUnique({
    where: { id: deliveryId },
    include: { endpoint: true },
  });
  if (!delivery || !delivery.endpoint) {
    return { ok: false, skipped: true, error: 'Delivery or endpoint not found' };
  }

  const endpoint = delivery.endpoint;
  if (!endpoint.isActive && delivery.event !== 'webhook.test') {
    await db.webhookDelivery.update({
      where: { id: delivery.id },
      data: { status: 'FAILED', error: 'Endpoint disabled before delivery' },
    }).catch(() => {});
    return { ok: false, skipped: true, error: 'Endpoint disabled' };
  }

  const secret = decryptSecret(endpoint.secret);
  const rawBody = JSON.stringify(delivery.payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signWebhookPayload(secret, timestamp, rawBody);

  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'OrderPro-Webhooks/1.0',
    'X-OrderPro-Event': delivery.event,
    'X-OrderPro-Delivery': delivery.eventId,
    'X-OrderPro-Timestamp': timestamp,
    'X-OrderPro-Signature': signature,
  };

  let httpStatus = null;
  let responseBody = null;
  let errorMsg = null;
  let ok = false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);

  try {
    const res = await fetchFn(endpoint.url, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: controller.signal,
    });
    httpStatus = res.status;
    const text = await res.text().catch(() => '');
    responseBody = text ? text.slice(0, MAX_RESPONSE_BODY_CHARS) : null;
    ok = res.status >= 200 && res.status < 300;
    if (!ok) {
      errorMsg = `HTTP ${res.status}${responseBody ? `: ${responseBody.slice(0, 200)}` : ''}`.slice(0, MAX_ERROR_CHARS);
    }
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    errorMsg = (isTimeout
      ? `Timeout setelah ${DELIVERY_TIMEOUT_MS}ms`
      : (err?.message || String(err))
    ).slice(0, MAX_ERROR_CHARS);
  } finally {
    clearTimeout(timer);
  }

  const durationMs = Date.now() - startedAt;
  const now = new Date();
  const nextAttempts = (delivery.attempts || 0) + 1;

  await db.webhookDelivery.update({
    where: { id: delivery.id },
    data: {
      status: ok ? 'SUCCESS' : 'FAILED',
      httpStatus,
      responseBody,
      error: errorMsg,
      attempts: nextAttempts,
      deliveredAt: ok ? now : delivery.deliveredAt,
    },
  }).catch((e) => console.error('[webhooks] Failed updating delivery row:', e.message));

  await db.webhookEndpoint.update({
    where: { id: endpoint.id },
    data: ok
      ? {
          lastDeliveryAt: now,
          lastStatus: httpStatus,
          lastError: null,
          consecutiveFailures: 0,
        }
      : {
          lastDeliveryAt: now,
          lastStatus: httpStatus,
          lastError: errorMsg,
          consecutiveFailures: { increment: 1 },
        },
  }).catch((e) => console.error('[webhooks] Failed updating endpoint health:', e.message));

  if (!ok && throwOnFail) {
    throw new Error(`Webhook delivery ${delivery.id} failed (${errorMsg || 'unknown'})`);
  }

  return { ok, httpStatus, durationMs, responseBody, error: errorMsg, deliveryId: delivery.id };
}

/**
 * Enqueue delivery on BullMQ worker if available, otherwise fire non-blocking in-process.
 */
async function dispatchDelivery(deliveryId) {
  try {
    // Lazy-require so unit tests and offline tools importing outboundWebhooks
    // or syncDirect do not initiate a background Redis reconnect loop at load time.
    const { webhookQueue, hasQueueWorkers } = require('./queue.js');
    if (await hasQueueWorkers(webhookQueue)) {
      await webhookQueue.add(
        'deliver-webhook',
        { deliveryId },
        {
          attempts: MAX_BULLMQ_ATTEMPTS,
          backoff: { type: 'exponential', delay: 10_000 },
          removeOnComplete: { count: 200 },
          removeOnFail: { count: 500 },
        }
      );
      return { mode: 'queued' };
    }
  } catch (err) {
    console.warn(`[webhooks] Queue unavailable for ${deliveryId}, delivering in-process: ${err.message}`);
  }

  setImmediate(() => {
    deliverById(deliveryId, { throwOnFail: false }).catch((err) => {
      console.error(`[webhooks] In-process delivery ${deliveryId} error:`, err.message);
    });
  });
  return { mode: 'in-process' };
}

/**
 * Emit outbound webhook events for a batch of order changes belonging to one store.
 * Never throws: webhook failures must never roll back or break marketplace sync.
 *
 * @param {Object} store - Prisma Store row
 * @param {Array<{ event: string, order: Object, previousStatus?: string }>} changes
 */
async function emitOrderEvents(store, changes) {
  if (!store || !Array.isArray(changes) || changes.length === 0) return { queued: 0 };

  try {
    const activeEndpoints = await prisma.webhookEndpoint.findMany({
      where: { isActive: true },
    });
    if (activeEndpoints.length === 0) return { queued: 0 };

    const relevantChanges = changes.filter((ch) =>
      activeEndpoints.some((ep) => endpointMatches(ep, ch.event, store.id))
    );
    if (relevantChanges.length === 0) return { queued: 0 };

    const listingLookup = await buildListingSkuLookup(
      relevantChanges.map((ch) => ch.order)
    );

    let queued = 0;
    for (const ch of relevantChanges) {
      const matchingEndpoints = activeEndpoints.filter((ep) =>
        endpointMatches(ep, ch.event, store.id)
      );
      if (matchingEndpoints.length === 0) continue;

      const formattedOrder = formatPublicOrder(ch.order, store, listingLookup);

      for (const ep of matchingEndpoints) {
        const eventId = `evt_${crypto.randomUUID().replace(/-/g, '')}`;
        const payload = buildEnvelope({
          event: ch.event,
          eventId,
          store,
          previousStatus: ch.previousStatus || null,
          data: formattedOrder,
        });

        const delivery = await prisma.webhookDelivery.create({
          data: {
            endpointId: ep.id,
            event: ch.event,
            eventId,
            storeId: store.id,
            orderId: ch.order.orderId,
            payload,
            status: 'PENDING',
          },
        });

        await dispatchDelivery(delivery.id);
        queued += 1;
      }
    }

    if (queued > 0) {
      console.log(`[webhooks] Dispatched ${queued} order event(s) for store ${store.name}`);
    }
    return { queued };
  } catch (err) {
    console.error(`[webhooks] emitOrderEvents failed for store ${store?.id}:`, err.message);
    return { queued: 0, error: err.message };
  }
}

/**
 * Emit `stock.updated` webhook after master stock changes via UI or `/api/v1`.
 * Never throws.
 */
async function emitStockUpdated({ product, previousStock, newStock, delta, source = 'API', linkedStoreIds = [], pushResult = null }) {
  if (!product) return { queued: 0 };

  try {
    const activeEndpoints = await prisma.webhookEndpoint.findMany({
      where: { isActive: true },
    });
    const matched = activeEndpoints.filter((ep) => {
      if (!Array.isArray(ep.events) || !ep.events.includes('stock.updated')) return false;
      if (!Array.isArray(ep.storeIds) || ep.storeIds.length === 0) return true;
      return linkedStoreIds.some((sid) => ep.storeIds.includes(sid));
    });
    if (matched.length === 0) return { queued: 0 };

    let queued = 0;
    for (const ep of matched) {
      const eventId = `evt_${crypto.randomUUID().replace(/-/g, '')}`;
      const payload = buildEnvelope({
        event: 'stock.updated',
        eventId,
        data: {
          productId: product.id,
          masterSku: product.masterSku,
          name: product.name,
          variantName: product.variantName || null,
          previousStock,
          stock: newStock,
          delta,
          source,
          ...(pushResult ? { pushResult } : {}),
        },
      });

      const delivery = await prisma.webhookDelivery.create({
        data: {
          endpointId: ep.id,
          event: 'stock.updated',
          eventId,
          payload,
          status: 'PENDING',
        },
      });

      await dispatchDelivery(delivery.id);
      queued += 1;
    }

    return { queued };
  } catch (err) {
    console.error('[webhooks] emitStockUpdated failed:', err.message);
    return { queued: 0, error: err.message };
  }
}

/**
 * Send a synchronous `webhook.test` ping so the admin immediately sees status & latency.
 */
async function sendTestWebhook(endpointId) {
  const endpoint = await prisma.webhookEndpoint.findUnique({ where: { id: endpointId } });
  if (!endpoint) {
    const err = new Error('Webhook endpoint tidak ditemukan');
    err.statusCode = 404;
    throw err;
  }

  const eventId = `evt_test_${crypto.randomUUID().replace(/-/g, '')}`;
  const payload = buildEnvelope({
    event: 'webhook.test',
    eventId,
    data: {
      message: 'Tes koneksi webhook dari OrderPro berhasil dikirim.',
      endpointId: endpoint.id,
      endpointName: endpoint.name,
      sentAt: new Date().toISOString(),
    },
  });

  const delivery = await prisma.webhookDelivery.create({
    data: {
      endpointId: endpoint.id,
      event: 'webhook.test',
      eventId,
      payload,
      status: 'PENDING',
    },
  });

  return deliverById(delivery.id, { throwOnFail: false });
}

/** BullMQ worker entry point. */
async function handleWebhookDelivery(job) {
  return deliverById(job.data.deliveryId, { throwOnFail: true });
}

module.exports = {
  WEBHOOK_SECRET_PREFIX,
  WEBHOOK_EVENTS,
  VALID_EVENT_IDS,
  generateWebhookSecret,
  encryptSecret,
  decryptSecret,
  validateWebhookUrl,
  validateWebhookEvents,
  signWebhookPayload,
  verifyWebhookSignature,
  classifyOrderChange,
  endpointMatches,
  buildEnvelope,
  deliverById,
  emitOrderEvents,
  emitStockUpdated,
  sendTestWebhook,
  handleWebhookDelivery,
};

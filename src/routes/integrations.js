'use strict';

/**
 * integrations.js — Admin-only CRUD for Public API Keys and Outbound Webhooks.
 *
 * Mounted at `/api/integrations`. All routes require JWT auth + ADMIN role.
 */

const express = require('express');
const router = express.Router();
const prisma = require('../prisma/client.js');
const { authenticate } = require('../middleware/auth.js');
const { requireAdmin } = require('../middleware/role.js');
const {
  API_SCOPES,
  generateApiKey,
  validateScopes,
  normalizeStoreIds,
} = require('../services/apiKeys.js');
const {
  WEBHOOK_EVENTS,
  generateWebhookSecret,
  encryptSecret,
  validateWebhookUrl,
  validateWebhookEvents,
  sendTestWebhook,
  deliverById,
} = require('../services/outboundWebhooks.js');

router.use(authenticate, requireAdmin());

/** Format an ApiKey DB row for Admin UI (never exposes keyHash). */
function formatAdminApiKey(row) {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    scopes: row.scopes || [],
    storeIds: row.storeIds || [],
    isActive: row.isActive,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    isExpired: Boolean(row.expiresAt && row.expiresAt.getTime() <= Date.now()),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    lastUsedIp: row.lastUsedIp || null,
    requestCount: row.requestCount || 0,
    createdBy: row.createdBy ? { id: row.createdBy.id, name: row.createdBy.name, email: row.createdBy.email } : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Format a WebhookEndpoint DB row for Admin UI (never exposes plaintext secret). */
function formatAdminWebhook(row) {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    secretHint: row.secretHint || 'whsec_••••••',
    events: row.events || [],
    storeIds: row.storeIds || [],
    isActive: row.isActive,
    lastDeliveryAt: row.lastDeliveryAt ? row.lastDeliveryAt.toISOString() : null,
    lastStatus: row.lastStatus,
    lastError: row.lastError || null,
    consecutiveFailures: row.consecutiveFailures || 0,
    deliveryCount: row._count?.deliveries ?? undefined,
    createdBy: row.createdBy ? { id: row.createdBy.id, name: row.createdBy.name, email: row.createdBy.email } : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Validate that every storeId in the array exists in `stores`. */
async function assertStoresExist(storeIds) {
  if (!storeIds || storeIds.length === 0) return [];
  const found = await prisma.store.findMany({
    where: { id: { in: storeIds } },
    select: { id: true },
  });
  const foundSet = new Set(found.map((s) => s.id));
  const missing = storeIds.filter((id) => !foundSet.has(id));
  if (missing.length > 0) {
    const err = new Error(`Toko tidak ditemukan: ${missing.join(', ')}`);
    err.statusCode = 400;
    throw err;
  }
  return storeIds;
}

/** Parse optional expiresAt input. */
function parseExpiresAt(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    const err = new Error('Format tanggal kedaluwarsa (expiresAt) tidak valid');
    err.statusCode = 400;
    throw err;
  }
  return d;
}

/**
 * GET /api/integrations/meta
 * Returns catalog of scopes, webhook events, and stores for Admin UI forms.
 */
router.get('/meta', async (req, res) => {
  try {
    const stores = await prisma.store.findMany({
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        platform: true,
        shopId: true,
        isActive: true,
      },
    });

    res.json({
      success: true,
      data: {
        scopes: API_SCOPES,
        events: WEBHOOK_EVENTS,
        stores,
      },
    });
  } catch (err) {
    console.error('[integrations] GET /meta error:', err);
    res.status(500).json({ success: false, error: 'Gagal memuat konfigurasi integrasi' });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// API Keys
// ══════════════════════════════════════════════════════════════════════════════

router.get('/api-keys', async (req, res) => {
  try {
    const rows = await prisma.apiKey.findMany({
      include: { createdBy: { select: { id: true, name: true, email: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json({
      success: true,
      data: { apiKeys: rows.map(formatAdminApiKey) },
    });
  } catch (err) {
    console.error('[integrations] GET /api-keys error:', err);
    res.status(500).json({ success: false, error: 'Gagal memuat daftar API Key' });
  }
});

router.post('/api-keys', async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name || name.length > 100) {
      return res.status(400).json({ success: false, error: 'Nama API Key wajib diisi (maks 100 karakter)' });
    }

    const scopes = validateScopes(req.body?.scopes);
    const storeIds = await assertStoresExist(normalizeStoreIds(req.body?.storeIds));
    const expiresAt = parseExpiresAt(req.body?.expiresAt);

    const { rawKey, keyPrefix, keyHash } = generateApiKey();

    const created = await prisma.apiKey.create({
      data: {
        name,
        keyPrefix,
        keyHash,
        scopes,
        storeIds,
        expiresAt,
        createdById: req.user.id,
      },
      include: { createdBy: { select: { id: true, name: true, email: true } } },
    });

    res.status(201).json({
      success: true,
      data: {
        apiKey: formatAdminApiKey(created),
        // Shown ONCE on creation; cannot be retrieved again after closing the modal.
        rawKey,
      },
    });
  } catch (err) {
    console.error('[integrations] POST /api-keys error:', err);
    res.status(err.statusCode || 500).json({ success: false, error: err.message || 'Gagal membuat API Key' });
  }
});

router.patch('/api-keys/:id', async (req, res) => {
  try {
    const existing = await prisma.apiKey.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'API Key tidak ditemukan' });
    }

    const data = {};
    if (req.body?.name !== undefined) {
      const name = String(req.body.name || '').trim();
      if (!name || name.length > 100) {
        return res.status(400).json({ success: false, error: 'Nama API Key wajib diisi (maks 100 karakter)' });
      }
      data.name = name;
    }
    if (req.body?.scopes !== undefined) {
      data.scopes = validateScopes(req.body.scopes);
    }
    if (req.body?.storeIds !== undefined) {
      data.storeIds = await assertStoresExist(normalizeStoreIds(req.body.storeIds));
    }
    if (req.body?.isActive !== undefined) {
      data.isActive = Boolean(req.body.isActive);
    }
    if (req.body?.expiresAt !== undefined) {
      data.expiresAt = parseExpiresAt(req.body.expiresAt);
    }

    const updated = await prisma.apiKey.update({
      where: { id: existing.id },
      data,
      include: { createdBy: { select: { id: true, name: true, email: true } } },
    });

    res.json({
      success: true,
      data: { apiKey: formatAdminApiKey(updated) },
    });
  } catch (err) {
    console.error('[integrations] PATCH /api-keys/:id error:', err);
    res.status(err.statusCode || 500).json({ success: false, error: err.message || 'Gagal memperbarui API Key' });
  }
});

router.delete('/api-keys/:id', async (req, res) => {
  try {
    const existing = await prisma.apiKey.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'API Key tidak ditemukan' });
    }

    await prisma.apiKey.delete({ where: { id: existing.id } });
    res.json({ success: true, data: { deleted: true, id: existing.id } });
  } catch (err) {
    console.error('[integrations] DELETE /api-keys/:id error:', err);
    res.status(500).json({ success: false, error: 'Gagal menghapus API Key' });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// Outbound Webhooks
// ══════════════════════════════════════════════════════════════════════════════

router.get('/webhooks', async (req, res) => {
  try {
    const rows = await prisma.webhookEndpoint.findMany({
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        _count: { select: { deliveries: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json({
      success: true,
      data: { webhooks: rows.map(formatAdminWebhook) },
    });
  } catch (err) {
    console.error('[integrations] GET /webhooks error:', err);
    res.status(500).json({ success: false, error: 'Gagal memuat daftar Webhook' });
  }
});

router.post('/webhooks', async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name || name.length > 100) {
      return res.status(400).json({ success: false, error: 'Nama Webhook wajib diisi (maks 100 karakter)' });
    }

    const url = validateWebhookUrl(req.body?.url);
    const events = validateWebhookEvents(req.body?.events);
    const storeIds = await assertStoresExist(normalizeStoreIds(req.body?.storeIds));
    const { secret, secretHint } = generateWebhookSecret();

    const created = await prisma.webhookEndpoint.create({
      data: {
        name,
        url,
        secret: encryptSecret(secret),
        secretHint,
        events,
        storeIds,
        createdById: req.user.id,
      },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        _count: { select: { deliveries: true } },
      },
    });

    res.status(201).json({
      success: true,
      data: {
        webhook: formatAdminWebhook(created),
        // Shown ONCE on creation; use rotate-secret if lost.
        secret,
      },
    });
  } catch (err) {
    console.error('[integrations] POST /webhooks error:', err);
    res.status(err.statusCode || 500).json({ success: false, error: err.message || 'Gagal menambah Webhook' });
  }
});

router.patch('/webhooks/:id', async (req, res) => {
  try {
    const existing = await prisma.webhookEndpoint.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Webhook tidak ditemukan' });
    }

    const data = {};
    if (req.body?.name !== undefined) {
      const name = String(req.body.name || '').trim();
      if (!name || name.length > 100) {
        return res.status(400).json({ success: false, error: 'Nama Webhook wajib diisi (maks 100 karakter)' });
      }
      data.name = name;
    }
    if (req.body?.url !== undefined) {
      data.url = validateWebhookUrl(req.body.url);
    }
    if (req.body?.events !== undefined) {
      data.events = validateWebhookEvents(req.body.events);
    }
    if (req.body?.storeIds !== undefined) {
      data.storeIds = await assertStoresExist(normalizeStoreIds(req.body.storeIds));
    }
    if (req.body?.isActive !== undefined) {
      data.isActive = Boolean(req.body.isActive);
      if (data.isActive) data.consecutiveFailures = 0;
    }

    const updated = await prisma.webhookEndpoint.update({
      where: { id: existing.id },
      data,
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        _count: { select: { deliveries: true } },
      },
    });

    res.json({
      success: true,
      data: { webhook: formatAdminWebhook(updated) },
    });
  } catch (err) {
    console.error('[integrations] PATCH /webhooks/:id error:', err);
    res.status(err.statusCode || 500).json({ success: false, error: err.message || 'Gagal memperbarui Webhook' });
  }
});

router.post('/webhooks/:id/rotate-secret', async (req, res) => {
  try {
    const existing = await prisma.webhookEndpoint.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Webhook tidak ditemukan' });
    }

    const { secret, secretHint } = generateWebhookSecret();
    const updated = await prisma.webhookEndpoint.update({
      where: { id: existing.id },
      data: { secret: encryptSecret(secret), secretHint },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        _count: { select: { deliveries: true } },
      },
    });

    res.json({
      success: true,
      data: {
        webhook: formatAdminWebhook(updated),
        secret,
      },
    });
  } catch (err) {
    console.error('[integrations] POST /webhooks/:id/rotate-secret error:', err);
    res.status(500).json({ success: false, error: 'Gagal memutar secret Webhook' });
  }
});

router.delete('/webhooks/:id', async (req, res) => {
  try {
    const existing = await prisma.webhookEndpoint.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Webhook tidak ditemukan' });
    }

    await prisma.webhookEndpoint.delete({ where: { id: existing.id } });
    res.json({ success: true, data: { deleted: true, id: existing.id } });
  } catch (err) {
    console.error('[integrations] DELETE /webhooks/:id error:', err);
    res.status(500).json({ success: false, error: 'Gagal menghapus Webhook' });
  }
});

router.post('/webhooks/:id/test', async (req, res) => {
  try {
    const result = await sendTestWebhook(req.params.id);
    res.json({ success: true, data: result });
  } catch (err) {
    console.error('[integrations] POST /webhooks/:id/test error:', err);
    res.status(err.statusCode || 500).json({ success: false, error: err.message || 'Gagal mengirim tes Webhook' });
  }
});

router.get('/webhooks/:id/deliveries', async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 40));
    const deliveries = await prisma.webhookDelivery.findMany({
      where: { endpointId: req.params.id },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        event: true,
        eventId: true,
        storeId: true,
        orderId: true,
        status: true,
        httpStatus: true,
        responseBody: true,
        error: true,
        attempts: true,
        deliveredAt: true,
        createdAt: true,
      },
    });

    res.json({
      success: true,
      data: {
        deliveries: deliveries.map((d) => ({
          ...d,
          deliveredAt: d.deliveredAt ? d.deliveredAt.toISOString() : null,
          createdAt: d.createdAt.toISOString(),
        })),
      },
    });
  } catch (err) {
    console.error('[integrations] GET /webhooks/:id/deliveries error:', err);
    res.status(500).json({ success: false, error: 'Gagal memuat riwayat pengiriman Webhook' });
  }
});

router.post('/webhooks/deliveries/:deliveryId/retry', async (req, res) => {
  try {
    const result = await deliverById(req.params.deliveryId, { throwOnFail: false });
    if (result.skipped && result.error === 'Delivery or endpoint not found') {
      return res.status(404).json({ success: false, error: 'Riwayat pengiriman tidak ditemukan' });
    }
    res.json({ success: true, data: result });
  } catch (err) {
    console.error('[integrations] POST /webhooks/deliveries/:deliveryId/retry error:', err);
    res.status(500).json({ success: false, error: 'Gagal mengirim ulang Webhook' });
  }
});

module.exports = router;

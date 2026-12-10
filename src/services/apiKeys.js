'use strict';

/**
 * apiKeys.js — Public API key generation, hashing, scope catalog, and store scoping.
 *
 * Raw API keys (`op_live_<48 hex chars>`) are returned to the admin exactly once
 * on creation. Only the SHA-256 hash (`keyHash`) and a short visible prefix
 * (`keyPrefix`) are persisted in PostgreSQL.
 */

const crypto = require('crypto');
const prisma = require('../prisma/client.js');

const API_KEY_PREFIX = 'op_live_';

/**
 * Authoritative list of permission scopes for `/api/v1/*`.
 * Shown in the Admin UI when creating or editing an API key.
 */
const API_SCOPES = [
  {
    id: 'stores:read',
    group: 'Toko',
    label: 'Baca Toko',
    description: 'Melihat daftar toko terhubung & status sinkronisasi',
  },
  {
    id: 'orders:read',
    group: 'Pesanan',
    label: 'Baca Pesanan',
    description: 'Menarik daftar/detail pesanan, resi, status, pembeli, & SKU item',
  },
  {
    id: 'orders:write',
    group: 'Pesanan',
    label: 'Perintah Pesanan',
    description: 'Atur pengiriman (ship), perbarui nomor resi, & sinkron satu pesanan',
  },
  {
    id: 'products:read',
    group: 'Produk & Stok',
    label: 'Baca Produk & Stok',
    description: 'Melihat daftar Master SKU, stok master, & listing marketplace',
  },
  {
    id: 'stock:write',
    group: 'Produk & Stok',
    label: 'Ubah & Push Stok',
    description: 'Mengubah stok master dan langsung push stok ke marketplace terkait',
  },
  {
    id: 'sync:write',
    group: 'Sinkronisasi',
    label: 'Picu Sinkronisasi',
    description: 'Memicu sinkronisasi pesanan toko dari Shopee / TikTok Shop',
  },
  {
    id: 'analytics:read',
    group: 'Analitik',
    label: 'Baca Analitik Penjualan & Konten',
    description: 'Membaca performa toko harian, GMV per video, & GMV per LIVE (read-only, tanpa data pribadi pembeli)',
  },
];

const VALID_SCOPE_IDS = new Set(API_SCOPES.map((s) => s.id));

/**
 * Compute deterministic SHA-256 hex hash of a raw API key.
 * @param {string} rawKey
 * @returns {string}
 */
function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey || '')).digest('hex');
}

/**
 * Generate a fresh API key with 192 bits of cryptographic entropy.
 * @returns {{ rawKey: string, keyPrefix: string, keyHash: string }}
 */
function generateApiKey() {
  const token = crypto.randomBytes(24).toString('hex');
  const rawKey = `${API_KEY_PREFIX}${token}`;
  const keyPrefix = rawKey.slice(0, 16);
  const keyHash = hashApiKey(rawKey);
  return { rawKey, keyPrefix, keyHash };
}

/**
 * Normalize and validate an array of scope IDs.
 * @param {unknown} scopes
 * @returns {string[]}
 */
function validateScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    const err = new Error('Pilih minimal satu hak akses (scope) untuk API Key');
    err.statusCode = 400;
    throw err;
  }
  const unique = [...new Set(scopes.map((s) => String(s || '').trim()).filter(Boolean))];
  const invalid = unique.filter((s) => !VALID_SCOPE_IDS.has(s));
  if (invalid.length > 0) {
    const err = new Error(`Scope tidak dikenali: ${invalid.join(', ')}`);
    err.statusCode = 400;
    throw err;
  }
  return unique;
}

/**
 * Normalize optional store ID restrictions. Empty array means all stores.
 * @param {unknown} storeIds
 * @returns {string[]}
 */
function normalizeStoreIds(storeIds) {
  if (!Array.isArray(storeIds)) return [];
  return [...new Set(storeIds.map((id) => String(id || '').trim()).filter(Boolean))];
}

/**
 * Check whether an API key is allowed to access a specific store.
 * Empty `storeIds` means unrestricted access to all stores.
 *
 * @param {{ storeIds?: string[] }} apiKey
 * @param {string} storeId
 * @returns {boolean}
 */
function canAccessStore(apiKey, storeId) {
  const allowed = Array.isArray(apiKey?.storeIds) ? apiKey.storeIds : [];
  if (allowed.length === 0) return true;
  return allowed.includes(String(storeId));
}

/**
 * Resolve the effective Prisma store filter for an API key + optional requested storeId.
 *
 * @param {{ storeIds?: string[] }} apiKey
 * @param {string|null|undefined} requestedStoreId
 * @returns {{ forbidden: boolean, storeIds: string[]|null }}
 */
function resolveAllowedStoreIds(apiKey, requestedStoreId) {
  const restricted = Array.isArray(apiKey?.storeIds) && apiKey.storeIds.length > 0
    ? apiKey.storeIds
    : null;

  if (requestedStoreId) {
    const target = String(requestedStoreId).trim();
    if (restricted && !restricted.includes(target)) {
      return { forbidden: true, storeIds: [] };
    }
    return { forbidden: false, storeIds: [target] };
  }

  return { forbidden: false, storeIds: restricted };
}

/**
 * Check whether an API key carries a required scope.
 * @param {{ scopes?: string[] }} apiKey
 * @param {string} scope
 * @returns {boolean}
 */
function hasScope(apiKey, scope) {
  const scopes = Array.isArray(apiKey?.scopes) ? apiKey.scopes : [];
  return scopes.includes('*') || scopes.includes(scope);
}

/**
 * Verify a raw API key against the database.
 *
 * @param {string} rawKey
 * @param {{ prismaClient?: Object, now?: Date }} [opts]
 * @returns {Promise<{ ok: true, apiKey: Object } | { ok: false, status: number, error: string }>}
 */
async function verifyApiKey(rawKey, opts = {}) {
  const db = opts.prismaClient || prisma;
  const now = opts.now || new Date();

  if (!rawKey || typeof rawKey !== 'string' || !rawKey.startsWith(API_KEY_PREFIX)) {
    return { ok: false, status: 401, error: 'Invalid API key format' };
  }

  const keyHash = hashApiKey(rawKey);
  const record = await db.apiKey.findUnique({ where: { keyHash } });

  if (!record) {
    return { ok: false, status: 401, error: 'Invalid API key' };
  }
  if (!record.isActive) {
    return { ok: false, status: 401, error: 'API key has been revoked or disabled' };
  }
  if (record.expiresAt && new Date(record.expiresAt).getTime() <= now.getTime()) {
    return { ok: false, status: 401, error: 'API key has expired' };
  }

  return { ok: true, apiKey: record };
}

module.exports = {
  API_KEY_PREFIX,
  API_SCOPES,
  VALID_SCOPE_IDS,
  hashApiKey,
  generateApiKey,
  validateScopes,
  normalizeStoreIds,
  canAccessStore,
  resolveAllowedStoreIds,
  hasScope,
  verifyApiKey,
};

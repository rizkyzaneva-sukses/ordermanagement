'use strict';

const crypto = require('crypto');

/**
 * Short-lived in-memory store for TikTok OAuth grants that returned more than
 * one authorized shop.
 *
 * One TikTok OAuth grant can authorize multiple shops at once; rather than
 * auto-importing every shop silently, the callback parks the grant here for
 * 10 minutes and redirects the admin to a picker UI on `/admin/stores`.
 * Tokens never leave the server (only an opaque random key appears in the URL).
 */

const TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 50;

const grants = new Map();

function pruneExpired(now = Date.now()) {
  for (const [key, entry] of grants) {
    if (entry.expiresAt <= now) grants.delete(key);
  }
}

/**
 * Store a pending TikTok OAuth grant and return its opaque lookup token.
 *
 * @param {{ accessToken: string, refreshToken: string, tokenExpiry: Date, shops: Array }} payload
 * @returns {string}
 */
function savePendingGrant(payload) {
  pruneExpired();
  while (grants.size >= MAX_ENTRIES) {
    const oldestKey = grants.keys().next().value;
    if (!oldestKey) break;
    grants.delete(oldestKey);
  }
  const token = crypto.randomBytes(16).toString('hex');
  grants.set(token, {
    ...payload,
    createdAt: Date.now(),
    expiresAt: Date.now() + TTL_MS,
  });
  return token;
}

/** Read a pending grant without deleting it (returns null if missing/expired). */
function getPendingGrant(token) {
  if (!token) return null;
  pruneExpired();
  const entry = grants.get(String(token));
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    grants.delete(String(token));
    return null;
  }
  return entry;
}

/** Delete a pending grant once consumed or cancelled. */
function consumePendingGrant(token) {
  const entry = getPendingGrant(token);
  if (entry) grants.delete(String(token));
  return entry;
}

module.exports = {
  savePendingGrant,
  getPendingGrant,
  consumePendingGrant,
  TTL_MS,
};

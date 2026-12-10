'use strict';

/**
 * apiKeyAuth.js — Express middleware for `/api/v1/*` API key authentication,
 * scope enforcement, and per-key sliding-window rate limiting.
 */

const prisma = require('../prisma/client.js');
const { API_KEY_PREFIX, verifyApiKey, hasScope } = require('../services/apiKeys.js');

const DEFAULT_RATE_LIMIT = parseInt(process.env.PUBLIC_API_RATE_LIMIT_PER_MIN, 10) || 120;
const DEFAULT_WINDOW_MS = 60_000;

/**
 * Extract an API key from `X-API-Key` or `Authorization: Bearer op_live_...`.
 * @param {import('express').Request} req
 * @returns {string|null}
 */
function extractApiKey(req) {
  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) {
    return headerKey.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token.startsWith(API_KEY_PREFIX)) return token;
  }
  return null;
}

/** Resolve caller IP behind EasyPanel reverse proxy. */
function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) return String(forwarded).split(',')[0].trim();
  return req.ip || null;
}

/**
 * Create a lightweight in-memory sliding-window rate limiter keyed by API key ID.
 * Periodically prunes expired buckets so long-running containers stay flat in RAM.
 */
function createRateLimiter({ limit = DEFAULT_RATE_LIMIT, windowMs = DEFAULT_WINDOW_MS } = {}) {
  const buckets = new Map();
  let lastPrune = Date.now();

  function check(keyId, now = Date.now()) {
    if (now - lastPrune > windowMs * 5) {
      for (const [id, timestamps] of buckets.entries()) {
        const fresh = timestamps.filter((t) => now - t < windowMs);
        if (fresh.length === 0) buckets.delete(id);
        else buckets.set(id, fresh);
      }
      lastPrune = now;
    }

    const existing = (buckets.get(keyId) || []).filter((t) => now - t < windowMs);
    const remaining = Math.max(0, limit - existing.length);
    const oldest = existing[0] ?? now;
    const resetUnix = Math.ceil((oldest + windowMs) / 1000);

    if (existing.length >= limit) {
      buckets.set(keyId, existing);
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      return { allowed: false, limit, remaining: 0, resetUnix, retryAfterSec };
    }

    existing.push(now);
    buckets.set(keyId, existing);
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - existing.length),
      resetUnix: Math.ceil((existing[0] + windowMs) / 1000),
      retryAfterSec: 0,
    };
  }

  return { check, reset: () => buckets.clear() };
}

const defaultLimiter = createRateLimiter();

/**
 * Create an authenticateApiKey middleware (injectable dependencies for unit testing).
 */
function createApiKeyAuthMiddleware({
  verify = verifyApiKey,
  limiter = defaultLimiter,
  onUsage,
} = {}) {
  const recordUsage = onUsage || ((apiKeyId, ip) => {
    prisma.apiKey.update({
      where: { id: apiKeyId },
      data: {
        lastUsedAt: new Date(),
        lastUsedIp: ip,
        requestCount: { increment: 1 },
      },
    }).catch(() => { /* usage telemetry must never block requests */ });
  });

  return async function authenticateApiKey(req, res, next) {
    try {
      const rawKey = extractApiKey(req);
      if (!rawKey) {
        return res.status(401).json({
          success: false,
          error: 'Missing API key. Pass X-API-Key header or Authorization: Bearer op_live_...',
        });
      }

      const verdict = await verify(rawKey);
      if (!verdict.ok) {
        return res.status(verdict.status).json({ success: false, error: verdict.error });
      }

      const { apiKey } = verdict;
      const rl = limiter.check(apiKey.id);
      res.setHeader('X-RateLimit-Limit', String(rl.limit));
      res.setHeader('X-RateLimit-Remaining', String(rl.remaining));
      res.setHeader('X-RateLimit-Reset', String(rl.resetUnix));

      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        return res.status(429).json({
          success: false,
          error: 'Rate limit exceeded. Please retry later.',
        });
      }

      req.apiKey = apiKey;
      // Synthetic actor for activity logging (ActivityLog.userId is nullable)
      req.user = {
        id: null,
        email: `apikey:${apiKey.name}`,
        role: 'API_KEY',
        apiKeyId: apiKey.id,
      };

      recordUsage(apiKey.id, clientIp(req));
      return next();
    } catch (err) {
      console.error('[apiKeyAuth] Verification error:', err.message);
      return res.status(500).json({ success: false, error: 'API key verification failed' });
    }
  };
}

const authenticateApiKey = createApiKeyAuthMiddleware();

/**
 * Require the authenticated API key to include a specific permission scope.
 * @param {string} scope
 */
function requireScope(scope) {
  return (req, res, next) => {
    if (!req.apiKey || !hasScope(req.apiKey, scope)) {
      return res.status(403).json({
        success: false,
        error: `API key missing required scope: ${scope}`,
        requiredScope: scope,
      });
    }
    return next();
  };
}

/**
 * Require the authenticated API key to include at least one of the listed scopes.
 * @param {...string} scopes
 */
function requireAnyScope(...scopes) {
  return (req, res, next) => {
    if (!req.apiKey || !scopes.some((s) => hasScope(req.apiKey, s))) {
      return res.status(403).json({
        success: false,
        error: `API key missing required scope (one of: ${scopes.join(', ')})`,
        requiredScopes: scopes,
      });
    }
    return next();
  };
}

module.exports = {
  extractApiKey,
  createRateLimiter,
  createApiKeyAuthMiddleware,
  authenticateApiKey,
  requireScope,
  requireAnyScope,
};

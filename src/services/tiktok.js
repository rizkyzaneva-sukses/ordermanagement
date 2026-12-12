'use strict';

const crypto = require('crypto');

/**
 * TikTok Shop Open Platform API v2 (202309) Client for OrderPro
 *
 * Covers Phase 1 operations:
 *   - OAuth 2.0 (authorize URL via service_id, token exchange, refresh rotation)
 *   - Authorized shops lookup (shop_id + mandatory shop_cipher)
 *   - Orders (cursor-paginated search, batch order detail)
 *   - Fulfillment (package detail, handover time slots, ship package,
 *     official shipping document / AWB PDF download, order tracking)
 *
 * Signature algorithm (API version 202309):
 *   1. Take all query parameters EXCEPT `sign` and `access_token`.
 *   2. Sort keys lexicographically and concatenate `key + value`.
 *   3. Prepend request `path` (e.g. `/order/202309/orders/search`).
 *   4. Append raw JSON body string (for POST/PUT/PATCH with JSON body).
 *   5. Wrap with app_secret on both sides:
 *        base = app_secret + path + sortedParams + rawBody + app_secret
 *   6. Compute HMAC-SHA256(key = app_secret, data = base) as lowercase hex.
 *
 * Access token is sent via HTTP header `x-tts-access-token` and excluded from
 * the signature. Auth token endpoints on `auth.tiktok-shops.com` are unsigned
 * and never retried (auth codes and refresh tokens are single-use / rotating).
 *
 * Environment variables:
 *   TIKTOK_APP_KEY     - App Key from TikTok Shop Partner Center
 *   TIKTOK_APP_SECRET  - App Secret from TikTok Shop Partner Center
 *   TIKTOK_SERVICE_ID  - Service / App ID for the official authorize URL
 */

const REQUEST_TIMEOUT_MS = 30_000;
const BASE_RETRY_DELAY_MS = 500;
const MAX_RETRY_BACKOFF_MS = 8_000;
const MAX_RETRY_ATTEMPTS = 3;

/** Confirmed TikTok Shop rate-limit error codes (QPS / throttling). */
const RATE_LIMIT_CODES = new Set([36009002, 36009004, 106008]);
/** Transient platform error codes safe to retry on non-auth calls. */
const TRANSIENT_CODES = new Set([36009001, 36009009, 500]);
/**
 * TikTok Shop Analytics read scope (Partner Center: "TikTok Shop Analytics",
 * scope ID 948484). Offered to "Penjual TikTok Shop" (in-house) apps; NOT in
 * the 25 scopes of the OMS/WMS-category app "OrderPro OMS" (checked 10 Dec 2026).
 */
const ANALYTICS_SCOPE_KEY = 'data.shop_analytics.public.read';
/** Error codes that signal missing OAuth scope / endpoint permission. */
const SCOPE_PERMISSION_CODES = new Set([105003, 105004, 106001, 106002, 36009005]);

/**
 * Extract normalized `granted_scopes` array from TikTok `token/get` or `token/refresh`.
 * @param {Object|null|undefined} tokenData
 * @returns {string[]}
 */
function extractGrantedScopes(tokenData) {
  const raw = tokenData?.granted_scopes;
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((s) => String(s || '').trim()).filter(Boolean))];
  }
  if (typeof raw === 'string' && raw.trim()) {
    return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
  }
  return [];
}

/**
 * Resolve `Store.analyticsScopeStatus` from a `granted_scopes` list.
 * Returns:
 *   - 'GRANTED' if `data.shop_analytics.public.read` (or any shop analytics scope) is present
 *   - 'MISSING' if TikTok reported non-empty granted_scopes without it
 *   - 'UNKNOWN' if granted_scopes was absent/empty (legacy connection)
 *
 * @param {string[]} grantedScopes
 * @returns {'GRANTED'|'MISSING'|'UNKNOWN'}
 */
function resolveAnalyticsScopeStatus(grantedScopes = []) {
  if (!Array.isArray(grantedScopes) || grantedScopes.length === 0) return 'UNKNOWN';
  // Key confirmed in Partner Center 10 Dec 2026 ("TikTok Shop Analytics",
  // scope ID 948484), but it is offered only to some app categories and is not
  // in the OAS, so accept any scope naming analytics. A too-narrow match would
  // mark a store MISSING on every token refresh and flip it back on next sync.
  const hasAnalytics = grantedScopes.some((s) => String(s).toLowerCase().includes('analytics'));
  return hasAnalytics ? 'GRANTED' : 'MISSING';
}

/**
 * Detect whether a TikTok API error indicates that the shop has not granted
 * the Analytics scope (`data.shop_analytics.public.read`).
 * Never misclassifies rate-limit errors.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isAnalyticsScopeMissingError(err) {
  if (!err || err instanceof TikTokRateLimitError) return false;
  const code = err.code != null ? Number(err.code) : null;
  const httpStatus = err.httpStatus != null ? Number(err.httpStatus) : null;
  const msg = String(err.tiktokMessage || err.message || '');
  if (httpStatus === 403) return true;
  if (/scope|permission|no\s+access|not\s+authorized|unauthorized\s+api|has\s+not\s+authorized|insufficient\s+authorization/i.test(msg)) {
    return true;
  }
  if (code !== null && SCOPE_PERMISSION_CODES.has(code) && !/rate\s*limit|too\s*many/i.test(msg)) {
    return true;
  }
  return false;
}

class TikTokApiError extends Error {
  constructor(message, { code = null, requestId = null, httpStatus = null, path = null, tiktokMessage = null } = {}) {
    super(message);
    this.name = 'TikTokApiError';
    this.code = code;
    this.requestId = requestId;
    this.httpStatus = httpStatus;
    this.path = path;
    this.tiktokMessage = tiktokMessage;
  }
}

class TikTokRateLimitError extends TikTokApiError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'TikTokRateLimitError';
    this.retryAfterMs = details.retryAfterMs || null;
  }
}

/**
 * Safely parse numeric amounts returned by TikTok Shop APIs.
 *
 * TikTok commonly encodes prices as strings ("150000"), nested objects
 * ({ amount: "150000", currency: "IDR" }), or "-" for absent fields.
 * `Number("-")` evaluates to NaN, so every numeric read is guarded here.
 *
 * @param {unknown} value
 * @returns {number}
 */
function parseNumericAmount(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'object') {
    if ('amount' in value) return parseNumericAmount(value.amount);
    return 0;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  const str = String(value).trim();
  if (!str || str === '-' || str === '--') return 0;
  const num = Number(str);
  return Number.isFinite(num) ? num : 0;
}

/**
 * Compute a `Date` for token expiry from TikTok's token payload.
 *
 * TikTok Shop v2 (`auth.tiktok-shops.com/api/v2/token/get` & `/refresh`)
 * returns `access_token_expire_in` as a **Unix epoch timestamp in seconds**
 * (e.g. `1765000000`), whereas some legacy/mocked shapes pass a relative TTL
 * duration in seconds (`expire_in` / `expires_in`). Values above 1e9 are
 * treated as Unix epoch seconds; smaller positive values as relative seconds.
 *
 * @param {Object|null|undefined} tokenData
 * @param {number} [fallbackHours=24]
 * @param {number} [nowMs=Date.now()]
 * @returns {Date}
 */
function computeTokenExpiry(tokenData, fallbackHours = 24, nowMs = Date.now()) {
  const candidates = [
    tokenData?.access_token_expire_in,
    tokenData?.expire_in,
    tokenData?.expires_in,
  ];

  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) continue;
    // Unix epoch timestamp in seconds (> year 2001) vs relative TTL in seconds
    if (n > 1_000_000_000) {
      return new Date(n * 1000);
    }
    return new Date(nowMs + n * 1000);
  }

  return new Date(nowMs + fallbackHours * 60 * 60 * 1000);
}

/**
 * Compute the TikTok Shop Open API v2 (202309) HMAC-SHA256 request signature.
 *
 * @param {Object} input
 * @param {string} input.appSecret
 * @param {string} input.path - API path starting with `/`
 * @param {Object} [input.queryParams={}] - Query parameters (sign & access_token excluded)
 * @param {string} [input.rawBody=''] - Exact serialized JSON body (empty for GET/multipart)
 * @returns {string} Lowercase hex HMAC-SHA256 digest
 */
function buildSignature({ appSecret, path, queryParams = {}, rawBody = '' }) {
  const keys = Object.keys(queryParams)
    .filter((k) => k !== 'sign' && k !== 'access_token')
    .filter((k) => queryParams[k] !== undefined && queryParams[k] !== null && queryParams[k] !== '')
    .sort();

  let paramStr = '';
  for (const k of keys) {
    paramStr += `${k}${String(queryParams[k])}`;
  }

  const bodyStr = typeof rawBody === 'string' ? rawBody : '';
  const signBase = `${appSecret}${path}${paramStr}${bodyStr}${appSecret}`;
  return crypto.createHmac('sha256', appSecret).update(signBase).digest('hex');
}

/**
 * Detect downloaded shipping document format from bytes and Content-Type.
 *
 * @param {Buffer} buffer
 * @param {string} [contentType='']
 * @returns {'pdf'|'zip'|'html'|'unknown'}
 */
function detectDocumentFormat(buffer, contentType = '') {
  if (buffer && buffer.length >= 4) {
    const head4 = buffer.subarray(0, 4).toString('latin1');
    if (head4 === '%PDF') return 'pdf';
    if (buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) {
      return 'zip';
    }
    const headText = buffer.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
    if (headText.startsWith('<!doctype html') || headText.startsWith('<html')) {
      return 'html';
    }
  }
  const ct = String(contentType).toLowerCase();
  if (ct.includes('pdf')) return 'pdf';
  if (ct.includes('zip')) return 'zip';
  if (ct.includes('html')) return 'html';
  return 'unknown';
}

function isRateLimitCodeOrMessage(code, message = '') {
  if (code !== null && RATE_LIMIT_CODES.has(Number(code))) return true;
  return /rate\s*limit|too\s*many\s*request|throttl|qps\s*limit/i.test(String(message));
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const seconds = Number(headerVal);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, MAX_RETRY_BACKOFF_MS);
  const ts = Date.parse(headerVal);
  if (!Number.isNaN(ts)) {
    const delta = ts - Date.now();
    if (delta > 0) return Math.min(delta, MAX_RETRY_BACKOFF_MS);
  }
  return null;
}

class TiktokService {
  constructor(opts = {}) {
    this._overrideAppKey = opts.appKey;
    this._overrideAppSecret = opts.appSecret;
    this._overrideServiceId = opts.serviceId;
    this.baseUrl = opts.baseUrl || 'https://open-api.tiktokglobalshop.com';
    this.authBaseUrl = opts.authBaseUrl || 'https://auth.tiktok-shops.com';
    this.authorizeUrl = opts.authorizeUrl || 'https://services.tiktokshop.com/open/authorize';
    this._fetch = opts.fetch || globalThis.fetch;
  }

  get appKey() {
    return (this._overrideAppKey ?? process.env.TIKTOK_APP_KEY ?? '').trim();
  }

  get appSecret() {
    return (this._overrideAppSecret ?? process.env.TIKTOK_APP_SECRET ?? '').trim();
  }

  get serviceId() {
    return (this._overrideServiceId ?? process.env.TIKTOK_SERVICE_ID ?? '').trim();
  }

  _requireCredentials() {
    if (!this.appKey || !this.appSecret) {
      throw new Error(
        'Kredensial TikTok Shop belum dikonfigurasi di server (TIKTOK_APP_KEY / TIKTOK_APP_SECRET)'
      );
    }
  }

  /**
   * Generate HMAC-SHA256 signature for TikTok Shop Open API v2 (202309).
   */
  _sign(path, queryParams = {}, rawBody = '') {
    return buildSignature({
      appSecret: this.appSecret,
      path,
      queryParams,
      rawBody,
    });
  }

  /**
   * Build signed request URL for Open API v2 calls on `open-api.tiktokglobalshop.com`.
   */
  _buildUrl(path, params = {}, rawBody = '', timestamp = Math.floor(Date.now() / 1000)) {
    this._requireCredentials();

    const queryParams = {
      app_key: this.appKey,
      timestamp: String(timestamp),
    };

    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      queryParams[k] = String(v);
    }

    const sign = this._sign(path, queryParams, rawBody);
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(queryParams)) {
      url.searchParams.set(k, v);
    }
    url.searchParams.set('sign', sign);
    return url.toString();
  }

  /**
   * Execute an HTTP call with a hard timeout so hung sockets cannot wedge the API/worker.
   */
  async _fetchWithTimeout(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await this._fetch(url, { ...options, signal: controller.signal });
    } catch (err) {
      if (err?.name === 'AbortError') {
        const timeoutErr = new Error(`TikTok Shop API request timed out after ${REQUEST_TIMEOUT_MS}ms`);
        timeoutErr.isTransient = true;
        throw timeoutErr;
      }
      err.isTransient = true;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Execute a signed TikTok Shop Open API v2 (202309) request.
   *
   * Retries ONLY transient network errors, HTTP 429/5xx, and confirmed
   * rate-limit / transient platform error codes. Never swallows `code !== 0`.
   *
   * @param {string} method - HTTP method ('GET' | 'POST' | 'PUT' | 'DELETE')
   * @param {string} path   - API path (e.g. '/order/202309/orders/search')
   * @param {Object} [opts={}]
   * @param {Object} [opts.params={}]      - Query parameters (excluding sign)
   * @param {Object|null} [opts.body=null] - JSON request body (for POST/PUT)
   * @param {string} [opts.accessToken=''] - Value for `x-tts-access-token` header
   * @param {string} [opts.shopCipher='']  - Required on shop-scoped v202309 endpoints
   * @returns {Promise<Object>} The `data` payload from TikTok's JSON response
   */
  async _request(
    method,
    path,
    {
      params = {},
      body = null,
      accessToken = '',
      shopCipher = '',
      maxAttempts = MAX_RETRY_ATTEMPTS,
      retryOnRateLimit = true,
    } = {}
  ) {
    this._requireCredentials();

    const upperMethod = method.toUpperCase();
    const queryParams = { ...params };
    if (shopCipher) {
      queryParams.shop_cipher = String(shopCipher);
    }

    const hasBody = upperMethod !== 'GET' && upperMethod !== 'HEAD';
    const rawBody = hasBody ? JSON.stringify(body ?? {}) : '';

    const backoffMs = (attempt) => {
      const base = Math.min(BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1), MAX_RETRY_BACKOFF_MS);
      return Math.round(base * (0.5 + Math.random() * 0.5));
    };

    const attemptsLimit = Math.max(1, Number(maxAttempts) || MAX_RETRY_ATTEMPTS);
    let lastError;
    for (let attempt = 1; attempt <= attemptsLimit; attempt++) {
      // Re-sign on every attempt so the timestamp stays fresh
      const url = this._buildUrl(path, queryParams, rawBody);
      const headers = {
        'Content-Type': 'application/json',
      };
      if (accessToken) {
        headers['x-tts-access-token'] = accessToken;
      }

      const fetchOpts = { method: upperMethod, headers };
      if (hasBody) {
        fetchOpts.body = rawBody;
      }

      try {
        console.error(`[TikTok API] ${upperMethod} ${path}${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
        const response = await this._fetchWithTimeout(url, fetchOpts);
        const rawText = await response.text();

        let data;
        try {
          data = rawText ? JSON.parse(rawText) : {};
        } catch {
          const parseErr = new TikTokApiError(
            `TikTok API non-JSON response (HTTP ${response.status}) on ${path}: ${rawText.slice(0, 200)}`,
            { httpStatus: response.status, path }
          );
          if (response.status >= 500 || response.status === 429) {
            parseErr.isTransient = true;
          }
          throw parseErr;
        }

        const code = data?.code !== undefined ? Number(data.code) : null;
        const message = data?.message || response.statusText || 'Unknown error';
        const requestId = data?.request_id || null;

        if (response.status === 429 || isRateLimitCodeOrMessage(code, message)) {
          const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'));
          throw new TikTokRateLimitError(
            `TikTok API Rate Limit (${code ?? response.status}): ${message}${requestId ? ` [req=${requestId}]` : ''}`,
            { code, requestId, httpStatus: response.status, path, tiktokMessage: message, retryAfterMs }
          );
        }

        if (!response.ok || code !== 0) {
          const err = new TikTokApiError(
            `TikTok API Error (${code ?? response.status}): ${message}${requestId ? ` [req=${requestId}]` : ''}`,
            { code, requestId, httpStatus: response.status, path, tiktokMessage: message }
          );
          if (response.status >= 500 || (code !== null && TRANSIENT_CODES.has(code))) {
            err.isTransient = true;
          }
          throw err;
        }

        return data.data ?? {};
      } catch (err) {
        lastError = err;
        const rateLimitRetryable = err instanceof TikTokRateLimitError && retryOnRateLimit;
        const canRetry = attempt < attemptsLimit && (rateLimitRetryable || err.isTransient === true);
        if (!canRetry) throw err;

        const delay = (err instanceof TikTokRateLimitError && err.retryAfterMs)
          ? err.retryAfterMs
          : backoffMs(attempt);
        console.warn(`[TikTok API] Retrying ${upperMethod} ${path} in ${delay}ms after: ${err.message}`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    throw lastError;
  }

  /**
   * Call an unsigned auth endpoint on `auth.tiktok-shops.com`.
   *
   * Deliberately never retries: auth codes are single-use and refresh tokens
   * rotate on use, so replaying after a lost response can burn the session.
   */
  async _authRequest(path, params = {}) {
    this._requireCredentials();

    const url = new URL(`${this.authBaseUrl}${path}`);
    url.searchParams.set('app_key', this.appKey);
    url.searchParams.set('app_secret', this.appSecret);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }

    console.error(`[TikTok Auth] GET ${path}`);
    const response = await this._fetchWithTimeout(url.toString(), { method: 'GET' });
    const rawText = await response.text();

    let data;
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      throw new TikTokApiError(
        `TikTok Auth non-JSON response (HTTP ${response.status}): ${rawText.slice(0, 200)}`,
        { httpStatus: response.status, path }
      );
    }

    const code = data?.code !== undefined ? Number(data.code) : null;
    const message = data?.message || response.statusText || 'Unknown auth error';
    const requestId = data?.request_id || null;

    if (!response.ok || code !== 0) {
      throw new TikTokApiError(
        `TikTok Auth Error (${code ?? response.status}): ${message}${requestId ? ` [req=${requestId}]` : ''}`,
        { code, requestId, httpStatus: response.status, path, tiktokMessage: message }
      );
    }

    return data.data ?? {};
  }

  // ─── OAuth ──────────────────────────────────────────────────────────────────

  /**
   * Build the official TikTok Shop Seller authorization URL (Indonesia / Global).
   *
   * Uses `https://services.tiktokshop.com/open/authorize?service_id=<SERVICE_ID>`.
   * Redirect URI is configured in TikTok Shop Partner Center rather than
   * overridden via query params.
   *
   * @param {string} [state=''] - Optional opaque state value
   * @returns {string}
   */
  getAuthUrl(state = '') {
    this._requireCredentials();
    if (!this.serviceId) {
      throw new Error(
        'TIKTOK_SERVICE_ID belum dikonfigurasi di server (isi dengan ID aplikasi/layanan dari TikTok Shop Partner Center)'
      );
    }

    const url = new URL(this.authorizeUrl);
    url.searchParams.set('service_id', this.serviceId);
    if (state) {
      url.searchParams.set('state', String(state));
    }
    return url.toString();
  }

  /**
   * Exchange an OAuth `code` from the callback for access + refresh tokens.
   *
   * @param {string} authCode
   * @returns {Promise<Object>} { access_token, access_token_expire_in, refresh_token, refresh_token_expire_in, open_id, seller_name, ... }
   */
  async getToken(authCode) {
    if (!authCode) throw new Error('TikTok auth_code is required');
    return this._authRequest('/api/v2/token/get', {
      auth_code: authCode,
      grant_type: 'authorized_code',
    });
  }

  /**
   * Refresh an expiring access token using the stored refresh token.
   * Note: TikTok rotates the refresh token on every call — callers MUST
   * persist the newly returned `refresh_token`.
   *
   * @param {string} refreshToken
   * @returns {Promise<Object>}
   */
  async refreshToken(refreshToken) {
    if (!refreshToken) throw new Error('TikTok refresh_token is required');
    return this._authRequest('/api/v2/token/refresh', {
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });
  }

  // ─── Shops ──────────────────────────────────────────────────────────────────

  /**
   * List all shops authorized under this access token (`GET /authorization/202309/shops`).
   *
   * Every shop entry carries its `id` (string) and `cipher` (`shop_cipher`),
   * which is mandatory for all subsequent shop-level v202309 calls.
   *
   * @param {string} accessToken
   * @returns {Promise<Array<{ id: string, cipher: string, name: string, region: string|null, code: string|null, sellerType: string|null }>>}
   */
  async getAuthorizedShops(accessToken) {
    const data = await this._request('GET', '/authorization/202309/shops', { accessToken });
    const rawShops = Array.isArray(data.shops) ? data.shops : [];
    return rawShops
      .filter((s) => s && s.id)
      .map((s) => ({
        id: String(s.id),
        cipher: String(s.cipher || ''),
        name: s.name || `TikTok Shop ${s.id}`,
        region: s.region || null,
        code: s.code || null,
        sellerType: s.seller_type || null,
      }));
  }

  // ─── Orders (202309) ────────────────────────────────────────────────────────

  /**
   * Search orders for a shop (`POST /order/202309/orders/search`).
   *
   * Per v202309 spec, `page_size`, `page_token`, `sort_field`, and `sort_order`
   * are QUERY parameters, while filter criteria go in the JSON request body.
   *
   * @param {string} accessToken
   * @param {string} shopCipher
   * @param {Object} [options={}]
   * @returns {Promise<{ orders: Array, totalCount: number, nextPageToken: string|null }>}
   */
  async searchOrders(accessToken, shopCipher, options = {}) {
    if (!shopCipher) throw new Error('TikTok shop_cipher is required to search orders');

    const pageSize = Math.min(100, Math.max(1, Number(options.pageSize) || 50));
    const params = {
      page_size: pageSize,
    };
    if (options.pageToken) params.page_token = String(options.pageToken);
    if (options.sortField) params.sort_field = String(options.sortField);
    if (options.sortOrder) params.sort_order = String(options.sortOrder);

    const body = {};
    if (options.orderStatus) body.order_status = String(options.orderStatus);
    if (options.createTimeGe !== undefined) body.create_time_ge = Number(options.createTimeGe);
    if (options.createTimeLt !== undefined) body.create_time_lt = Number(options.createTimeLt);
    if (options.updateTimeGe !== undefined) body.update_time_ge = Number(options.updateTimeGe);
    if (options.updateTimeLt !== undefined) body.update_time_lt = Number(options.updateTimeLt);
    if (options.isBuyerRequestCancel !== undefined) {
      body.is_buyer_request_cancel = Boolean(options.isBuyerRequestCancel);
    }

    const data = await this._request('POST', '/order/202309/orders/search', {
      params,
      body,
      accessToken,
      shopCipher,
    });

    return {
      orders: Array.isArray(data.orders) ? data.orders : [],
      totalCount: Number(data.total_count) || 0,
      nextPageToken: data.next_page_token || null,
    };
  }

  /**
   * Follow cursor pagination through `searchOrders` until all pages are fetched.
   *
   * @param {string} accessToken
   * @param {string} shopCipher
   * @param {Object} [options={}]
   * @param {number} [options.maxPages=200]
   * @returns {Promise<Array>}
   */
  async getAllOrders(accessToken, shopCipher, options = {}) {
    const maxPages = options.maxPages || 200;
    const all = [];
    const seenTokens = new Set();
    let pageToken = null;

    for (let page = 0; page < maxPages; page++) {
      const resp = await this.searchOrders(accessToken, shopCipher, {
        ...options,
        pageSize: options.pageSize || 100,
        pageToken: pageToken || undefined,
      });

      all.push(...resp.orders);

      if (!resp.nextPageToken || seenTokens.has(resp.nextPageToken)) {
        break;
      }
      seenTokens.add(resp.nextPageToken);
      pageToken = resp.nextPageToken;
    }

    return all;
  }

  /**
   * Retrieve detailed order objects for 1..N order IDs (`GET /order/202309/orders`).
   * Automatically splits into chunks of 50 (TikTok's per-call limit).
   *
   * @param {string} accessToken
   * @param {string} shopCipher
   * @param {string[]} orderIds
   * @returns {Promise<{ orders: Array }>}
   */
  async getOrderDetail(accessToken, shopCipher, orderIds = []) {
    if (!shopCipher) throw new Error('TikTok shop_cipher is required to get order detail');
    const cleanIds = [...new Set((orderIds || []).map((id) => String(id)).filter(Boolean))];
    if (cleanIds.length === 0) return { orders: [] };

    const orders = [];
    for (let i = 0; i < cleanIds.length; i += 50) {
      const chunk = cleanIds.slice(i, i + 50);
      const data = await this._request('GET', '/order/202309/orders', {
        params: { ids: chunk.join(',') },
        accessToken,
        shopCipher,
      });
      if (Array.isArray(data.orders)) {
        orders.push(...data.orders);
      }
    }

    return { orders };
  }

  // ─── Fulfillment & Shipping Documents (202309) ──────────────────────────────

  /**
   * Get package details (`GET /fulfillment/202309/packages/{package_id}`).
   */
  async getPackageDetail(accessToken, shopCipher, packageId) {
    if (!shopCipher) throw new Error('TikTok shop_cipher is required');
    if (!packageId) throw new Error('TikTok package_id is required');
    return this._request('GET', `/fulfillment/202309/packages/${encodeURIComponent(String(packageId))}`, {
      accessToken,
      shopCipher,
    });
  }

  /**
   * Get available handover methods & pickup time slots for a package
   * (`GET /fulfillment/202309/packages/{package_id}/handover_time_slots`).
   */
  async getHandoverTimeSlots(accessToken, shopCipher, packageId) {
    if (!shopCipher) throw new Error('TikTok shop_cipher is required');
    if (!packageId) throw new Error('TikTok package_id is required');
    const data = await this._request(
      'GET',
      `/fulfillment/202309/packages/${encodeURIComponent(String(packageId))}/handover_time_slots`,
      { accessToken, shopCipher }
    );
    return {
      canPickup: Boolean(data.can_pickup),
      canDropOff: Boolean(data.can_drop_off),
      canVanCollection: Boolean(data.can_van_collection),
      dropOffPointUrl: data.drop_off_point_url || null,
      pickupSlots: Array.isArray(data.pickup_slots) ? data.pickup_slots : [],
    };
  }

  /**
   * Arrange shipment for a package (`POST /fulfillment/202309/packages/{package_id}/ship`).
   *
   * Note for SEA / Indonesia: collection method can be configured at the
   * warehouse level in Seller Center, so `handoverMethod` and `pickupSlot` are
   * sent only when explicitly provided.
   *
   * @param {string} accessToken
   * @param {string} shopCipher
   * @param {string} packageId
   * @param {Object} [options={}]
   * @param {'PICKUP'|'DROP_OFF'} [options.handoverMethod]
   * @param {{ start_time: number, end_time: number }} [options.pickupSlot]
   * @param {{ tracking_number: string, shipping_provider_id: string }} [options.selfShipment]
   */
  async shipPackage(accessToken, shopCipher, packageId, options = {}) {
    if (!shopCipher) throw new Error('TikTok shop_cipher is required');
    if (!packageId) throw new Error('TikTok package_id is required');

    const body = {};
    if (options.handoverMethod) body.handover_method = String(options.handoverMethod);
    if (options.pickupSlot && options.pickupSlot.start_time && options.pickupSlot.end_time) {
      body.pickup_slot = {
        start_time: Number(options.pickupSlot.start_time),
        end_time: Number(options.pickupSlot.end_time),
      };
    }
    if (options.selfShipment) {
      body.self_shipment = options.selfShipment;
    }

    return this._request(
      'POST',
      `/fulfillment/202309/packages/${encodeURIComponent(String(packageId))}/ship`,
      { body, accessToken, shopCipher }
    );
  }

  /**
   * Request the official shipping document URL for a package
   * (`GET /fulfillment/202309/packages/{package_id}/shipping_documents`).
   *
   * Official OAS `document_type` values: `SHIPPING_LABEL`, `PACKING_SLIP`,
   * `SHIPPING_LABEL_AND_PACKING_SLIP`, `SHIPPING_LABEL_PICTURE`, `HAZMAT_LABEL`,
   * `INVOICE_LABEL`. Defaults to `SHIPPING_LABEL_AND_PACKING_SLIP` so the
   * warehouse receives product name, SKU, Seller SKU and quantity alongside
   * the courier label.
   *
   * @param {string} accessToken
   * @param {string} shopCipher
   * @param {string} packageId
   * @param {Object} [options={}]
   * @returns {Promise<{ docUrl: string|null, trackingNumber: string|null, documentType: string, raw: Object }>}
   */
  async getShippingDocument(accessToken, shopCipher, packageId, options = {}) {
    if (!shopCipher) throw new Error('TikTok shop_cipher is required');
    if (!packageId) throw new Error('TikTok package_id is required');

    const documentType = options.documentType || 'SHIPPING_LABEL_AND_PACKING_SLIP';
    const documentSize = options.documentSize || 'A6';
    const documentFormat = options.documentFormat || 'PDF';

    const data = await this._request(
      'GET',
      `/fulfillment/202309/packages/${encodeURIComponent(String(packageId))}/shipping_documents`,
      {
        params: {
          document_type: documentType,
          document_size: documentSize,
          document_format: documentFormat,
        },
        accessToken,
        shopCipher,
      }
    );

    return {
      docUrl: data.doc_url || null,
      trackingNumber: data.tracking_number || null,
      documentType,
      raw: data,
    };
  }

  /**
   * Fetch and download the official shipping label binary (PDF) for one package.
   *
   * @param {string} accessToken
   * @param {string} shopCipher
   * @param {string} packageId
   * @param {Object} [options={}]
   * @returns {Promise<{ buffer: Buffer, format: string, documentType: string, trackingNumber: string|null, docUrl: string }>}
   */
  async fetchShippingDocument(accessToken, shopCipher, packageId, options = {}) {
    const info = await this.getShippingDocument(accessToken, shopCipher, packageId, options);
    if (!info.docUrl) {
      throw new TikTokApiError(
        `TikTok Shop tidak mengembalikan doc_url untuk paket ${packageId}`,
        { path: `/fulfillment/202309/packages/${packageId}/shipping_documents` }
      );
    }

    const res = await this._fetchWithTimeout(info.docUrl, { method: 'GET' });
    if (!res.ok) {
      throw new TikTokApiError(
        `Gagal mengunduh file resi TikTok (HTTP ${res.status}) untuk paket ${packageId}`,
        { httpStatus: res.status }
      );
    }

    const buffer = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers?.get?.('content-type') || '';
    const format = detectDocumentFormat(buffer, contentType);

    return {
      buffer,
      format,
      documentType: info.documentType,
      trackingNumber: info.trackingNumber,
      docUrl: info.docUrl,
    };
  }

  /**
   * Get 3PL tracking events for an order
   * (`GET /fulfillment/202309/orders/{order_id}/tracking`).
   */
  async getOrderTracking(accessToken, shopCipher, orderId) {
    if (!shopCipher) throw new Error('TikTok shop_cipher is required');
    if (!orderId) throw new Error('TikTok order_id is required');

    const data = await this._request(
      'GET',
      `/fulfillment/202309/orders/${encodeURIComponent(String(orderId))}/tracking`,
      { accessToken, shopCipher }
    );
    return {
      tracking: Array.isArray(data.tracking) ? data.tracking : [],
    };
  }

  // ─── Seller Creators (202407) ───────────────────────────────────────────────

  /**
   * Retrieve creators bound to a shop (`GET /seller/202407/shop_creators`).
   * Note from official OAS: currently returns `binding_status` and `type`
   * (`OFFICIAL` | `MARKETING`) — does NOT expose TikTok creator username or ID.
   */
  async getShopCreators(accessToken, shopCipher) {
    if (!shopCipher) throw new Error('TikTok shop_cipher is required');
    const data = await this._request('GET', '/seller/202407/shop_creators', {
      accessToken,
      shopCipher,
      maxAttempts: 2,
      retryOnRateLimit: false,
    });
    return {
      shopCreators: Array.isArray(data.shop_creators) ? data.shop_creators : [],
    };
  }

  // ─── Analytics (202509) ─────────────────────────────────────────────────────
  // Scope required: `data.shop_analytics.public.read`
  // All analytics methods disable aggressive 429 retries (`retryOnRateLimit: false`)
  // and let the daily sync loop pace requests politely.

  /**
   * Shop-level sales & traffic performance (`GET /analytics/202509/shop/performance`).
   *
   * Official OAS params:
   *   - `start_date_ge`: YYYY-MM-DD (inclusive, shop registered timezone = WIB for ID)
   *   - `end_date_lt`:   YYYY-MM-DD (exclusive, max 60 days from start_date_ge)
   *   - `granularity`:   'ALL' | '1D'
   *   - `currency`:      'LOCAL' | 'USD'
   */
  async getShopPerformance(
    accessToken,
    shopCipher,
    { startDateGe, endDateLt, granularity = '1D', currency = 'LOCAL' } = {}
  ) {
    if (!shopCipher) throw new Error('TikTok shop_cipher is required');
    if (!startDateGe || !endDateLt) throw new Error('startDateGe and endDateLt (YYYY-MM-DD) are required');

    const data = await this._request('GET', '/analytics/202509/shop/performance', {
      accessToken,
      shopCipher,
      params: {
        start_date_ge: startDateGe,
        end_date_lt: endDateLt,
        granularity,
        currency,
      },
      maxAttempts: 2,
      retryOnRateLimit: false,
    });

    return {
      latestAvailableDate: data.latest_available_date || null,
      intervals: Array.isArray(data.performance?.intervals) ? data.performance.intervals : [],
    };
  }

  /**
   * Paginated shop video performance list (`GET /analytics/202509/shop_videos/performance`).
   *
   * Official OAS params:
   *   - `start_date_ge`, `end_date_lt` (YYYY-MM-DD, max 60 days)
   *   - `page_size` (1–100), `page_token`
   *   - `sort_field` (gmv|gpm|avg_customers|sku_orders|items_sold|views|click_through_rate)
   *   - `sort_order` (ASC|DESC), `currency` (LOCAL|USD)
   *   - `account_type` (ALL|OFFICIAL_ACCOUNTS|MARKETING_ACCOUNTS|AFFILIATE_ACCOUNTS)
   */
  async getShopVideoPerformanceList(
    accessToken,
    shopCipher,
    {
      startDateGe,
      endDateLt,
      pageSize = 100,
      pageToken = '',
      sortField = 'gmv',
      sortOrder = 'DESC',
      currency = 'LOCAL',
      accountType = 'ALL',
    } = {}
  ) {
    if (!shopCipher) throw new Error('TikTok shop_cipher is required');
    if (!startDateGe || !endDateLt) throw new Error('startDateGe and endDateLt (YYYY-MM-DD) are required');

    const params = {
      start_date_ge: startDateGe,
      end_date_lt: endDateLt,
      page_size: Math.min(100, Math.max(1, Number(pageSize) || 100)),
      sort_field: sortField,
      sort_order: sortOrder,
      currency,
      account_type: accountType,
    };
    if (pageToken) params.page_token = String(pageToken);

    const data = await this._request('GET', '/analytics/202509/shop_videos/performance', {
      accessToken,
      shopCipher,
      params,
      maxAttempts: 2,
      retryOnRateLimit: false,
    });

    return {
      latestAvailableDate: data.latest_available_date || null,
      videos: Array.isArray(data.videos) ? data.videos : [],
      nextPageToken: data.next_page_token || '',
      totalCount: Number(data.total_count) || 0,
    };
  }

  /**
   * Paginated shop LIVE stream session performance list (`GET /analytics/202509/shop_lives/performance`).
   *
   * Official OAS note: `interaction_performance` (viewers, views, acu, pcu, likes,
   * comments, shares, etc.) is returned ONLY for OFFICIAL_ACCOUNTS and MARKETING_ACCOUNTS.
   */
  async getShopLivePerformanceList(
    accessToken,
    shopCipher,
    {
      startDateGe,
      endDateLt,
      pageSize = 100,
      pageToken = '',
      sortField = 'gmv',
      sortOrder = 'DESC',
      currency = 'LOCAL',
      accountType = 'ALL',
    } = {}
  ) {
    if (!shopCipher) throw new Error('TikTok shop_cipher is required');
    if (!startDateGe || !endDateLt) throw new Error('startDateGe and endDateLt (YYYY-MM-DD) are required');

    const params = {
      start_date_ge: startDateGe,
      end_date_lt: endDateLt,
      page_size: Math.min(100, Math.max(1, Number(pageSize) || 100)),
      sort_field: sortField,
      sort_order: sortOrder,
      currency,
      account_type: accountType,
    };
    if (pageToken) params.page_token = String(pageToken);

    const data = await this._request('GET', '/analytics/202509/shop_lives/performance', {
      accessToken,
      shopCipher,
      params,
      maxAttempts: 2,
      retryOnRateLimit: false,
    });

    return {
      latestAvailableDate: data.latest_available_date || null,
      sessions: Array.isArray(data.live_stream_sessions) ? data.live_stream_sessions : [],
      nextPageToken: data.next_page_token || '',
      totalCount: Number(data.total_count) || 0,
    };
  }
}

const instance = new TiktokService();

module.exports = instance;
module.exports.TiktokService = TiktokService;
module.exports.TikTokApiError = TikTokApiError;
module.exports.TikTokRateLimitError = TikTokRateLimitError;
module.exports.ANALYTICS_SCOPE_KEY = ANALYTICS_SCOPE_KEY;
module.exports.extractGrantedScopes = extractGrantedScopes;
module.exports.resolveAnalyticsScopeStatus = resolveAnalyticsScopeStatus;
module.exports.isAnalyticsScopeMissingError = isAnalyticsScopeMissingError;
module.exports.buildSignature = buildSignature;
module.exports.computeTokenExpiry = computeTokenExpiry;
module.exports.parseNumericAmount = parseNumericAmount;
module.exports.detectDocumentFormat = detectDocumentFormat;

'use strict';

const express = require('express');
const router = express.Router();
const prisma = require('../prisma/client');
const { encrypt } = require('../utils/crypto');
const shopeeService = require('../services/shopee');
const tiktokService = require('../services/tiktok');
const { savePendingGrant } = require('../services/tiktokOAuthPending');

const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3001';

// Lazy-load scheduler to avoid circular dependencies
function getScheduler() {
  try { return require('../services/scheduler'); } catch { return null; }
}

/**
 * GET /api/oauth/shopee/callback
 * Shopee redirects here after merchant authorization.
 * Query params: code, shop_id
 * Exchanges code for tokens, creates/updates store, redirects to frontend.
 */
router.get('/shopee/callback', async (req, res) => {
  try {
    const { code, shop_id } = req.query;

    if (!code) {
      console.error('[OAuth Shopee] No code in callback');
      return res.redirect(`${FRONTEND_URL}/admin/stores?error=${encodeURIComponent('Kode otorisasi tidak diterima dari Shopee')}`);
    }

    console.error(`[OAuth Shopee] Received code for shop_id=${shop_id}`);

    const tokenData = await shopeeService.getToken(code, shop_id || 0);

    const realShopId = String(tokenData.shop_id || shop_id);
    const accessToken = tokenData.access_token;
    const refreshToken = tokenData.refresh_token;
    const expiresIn = tokenData.expire_in || 14400;

    if (!accessToken || !refreshToken) {
      throw new Error('Token tidak diterima dari Shopee');
    }

    let shopName = `Shopee Shop ${realShopId}`;
    try {
      const shopInfo = await shopeeService.getShopInfo(accessToken, realShopId);
      if (shopInfo.shop_name) {
        shopName = shopInfo.shop_name;
      }
    } catch (infoErr) {
      console.error('[OAuth Shopee] Could not fetch shop info:', infoErr.message);
    }

    const existing = await prisma.store.findFirst({
      where: { platform: 'SHOPEE', shopId: realShopId },
    });

    let storeId;
    if (existing) {
      await prisma.store.update({
        where: { id: existing.id },
        data: {
          name: shopName,
          accessToken: encrypt(accessToken),
          refreshToken: encrypt(refreshToken),
          tokenExpiry: new Date(Date.now() + expiresIn * 1000),
          isActive: true,
          // Re-authorizing is exactly what clears this flag. Leaving it set would
          // make refreshExpiringTokens() skip the store forever, so the token
          // chain would never resume and the merchant would be asked to
          // reconnect again every time the access token lapsed.
          needsReconnect: false,
        },
      });
      storeId = existing.id;
      console.error(`[OAuth Shopee] Updated existing store ${existing.id}`);
    } else {
      const created = await prisma.store.create({
        data: {
          name: shopName,
          platform: 'SHOPEE',
          shopId: realShopId,
          accessToken: encrypt(accessToken),
          refreshToken: encrypt(refreshToken),
          tokenExpiry: new Date(Date.now() + expiresIn * 1000),
          isActive: true,
        },
      });
      storeId = created.id;
      console.error(`[OAuth Shopee] Created new store for shop_id=${realShopId}`);
    }

    // Register repeatable sync job for this store (runs in background, safe to fail)
    const scheduler = getScheduler();
    if (scheduler) {
      scheduler.addStore(storeId).catch((err) =>
        console.warn(`[OAuth Shopee] Could not register scheduler for store ${storeId}:`, err.message)
      );
    }

    return res.redirect(`${FRONTEND_URL}/admin/stores?connected=shopee`);
  } catch (err) {
    console.error('[OAuth Shopee] Callback error:', err);
    return res.redirect(`${FRONTEND_URL}/admin/stores?error=${encodeURIComponent(err.message || 'Gagal menghubungkan Shopee')}`);
  }
});

/**
 * GET /api/oauth/tiktok/callback
 * TikTok Shop redirects here after merchant authorization.
 * Query params: code (or auth_code), state
 *
 * Exchanges the authorization code for tokens, fetches authorized shops (which
 * supply each shop's real `id`, `name`, and mandatory `shop_cipher`), and:
 *   - 1 shop  → connects/updates directly and redirects to /admin/stores?connected=tiktok
 *   - >1 shop → parks the grant briefly and opens a shop picker so the admin
 *               chooses which shop(s) to link rather than auto-importing all
 */
router.get('/tiktok/callback', async (req, res) => {
  try {
    const code = req.query.code || req.query.auth_code;
    const state = req.query.state;

    if (!code) {
      console.error('[OAuth TikTok] No code in callback');
      return res.redirect(`${FRONTEND_URL}/admin/stores?error=${encodeURIComponent('Kode otorisasi tidak diterima dari TikTok')}`);
    }

    console.error(`[OAuth TikTok] Received code, state=${state || '-'}`);

    const tokenData = await tiktokService.getToken(String(code));
    const accessToken = tokenData.access_token;
    const refreshToken = tokenData.refresh_token;

    if (!accessToken || !refreshToken) {
      throw new Error('Token tidak diterima dari TikTok Shop');
    }

    const tokenExpiry = tiktokService.computeTokenExpiry(tokenData, 24);
    const grantedScopes = tiktokService.extractGrantedScopes(tokenData);
    const analyticsScopeStatus = tiktokService.resolveAnalyticsScopeStatus(grantedScopes);
    const shops = await tiktokService.getAuthorizedShops(accessToken);

    if (shops.length === 0) {
      throw new Error('Tidak ada toko TikTok Shop yang terotorisasi pada akun ini. Pastikan izin "Shop Authorized Information" aktif.');
    }

    if (shops.length > 1) {
      const pendingToken = savePendingGrant({
        accessToken,
        refreshToken,
        tokenExpiry,
        grantedScopes,
        analyticsScopeStatus,
        shops,
      });
      console.error(`[OAuth TikTok] ${shops.length} authorized shops found — redirecting to shop picker`);
      return res.redirect(`${FRONTEND_URL}/admin/stores?tiktok_select=${encodeURIComponent(pendingToken)}`);
    }

    // Single authorized shop — upsert directly
    const shop = shops[0];
    if (!shop.cipher) {
      throw new Error(`TikTok Shop tidak mengembalikan shop_cipher untuk toko ${shop.name} (${shop.id})`);
    }

    const existing = await prisma.store.findFirst({
      where: { platform: 'TIKTOK', shopId: String(shop.id) },
    });

    const scopePatch = grantedScopes.length > 0
      ? { grantedScopes, analyticsScopeStatus }
      : { analyticsScopeStatus: 'UNKNOWN' };

    let storeId;
    if (existing) {
      await prisma.store.update({
        where: { id: existing.id },
        data: {
          name: shop.name || existing.name,
          shopCipher: shop.cipher,
          accessToken: encrypt(accessToken),
          refreshToken: encrypt(refreshToken),
          tokenExpiry,
          isActive: true,
          needsReconnect: false,
          ...scopePatch,
        },
      });
      storeId = existing.id;
      console.error(`[OAuth TikTok] Updated existing store ${existing.id} (${shop.name}, shop_id=${shop.id}, analytics=${scopePatch.analyticsScopeStatus})`);
    } else {
      const created = await prisma.store.create({
        data: {
          name: shop.name || `TikTok Shop ${shop.id}`,
          platform: 'TIKTOK',
          shopId: String(shop.id),
          shopCipher: shop.cipher,
          accessToken: encrypt(accessToken),
          refreshToken: encrypt(refreshToken),
          tokenExpiry,
          isActive: true,
          ...scopePatch,
        },
      });
      storeId = created.id;
      console.error(`[OAuth TikTok] Created new store for ${shop.name} (shop_id=${shop.id}, analytics=${scopePatch.analyticsScopeStatus})`);
    }

    const scheduler = getScheduler();
    if (scheduler) {
      scheduler.addStore(storeId).catch((err) =>
        console.warn(`[OAuth TikTok] Could not register scheduler for store ${storeId}:`, err.message)
      );
    }

    return res.redirect(`${FRONTEND_URL}/admin/stores?connected=tiktok`);
  } catch (err) {
    console.error('[OAuth TikTok] Callback error:', err);
    return res.redirect(`${FRONTEND_URL}/admin/stores?error=${encodeURIComponent(err.message || 'Gagal menghubungkan TikTok Shop')}`);
  }
});

module.exports = router;



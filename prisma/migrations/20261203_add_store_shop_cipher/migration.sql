-- Migration: Simpan shopCipher untuk toko TikTok Shop API v2 (202309)
--
-- TikTok Shop API v2 mewajibkan query param `shop_cipher` pada setiap
-- panggilan level toko (order, fulfillment, dokumen resi). Diisi saat OAuth
-- callback dari GET /authorization/202309/shops. Untuk toko Shopee tetap NULL.

ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "shopCipher" TEXT;

-- Migration: Simpan gramasi (berat dalam gram) produk/varian di product_listings
--
-- Diambil dari field `weight` Shopee (item.weight atau model.weight, dikonversi
-- dari kg ke gram) saat Tarik Katalog. Baris lama tetap NULL sampai katalog
-- ditarik ulang.

ALTER TABLE "product_listings" ADD COLUMN IF NOT EXISTS "weightGram" INTEGER;

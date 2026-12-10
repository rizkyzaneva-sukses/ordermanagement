# Catatan TikTok Shop API — OrderPro & ZANEVA Social Command

Terakhir diperbarui: 10 Desember 2026

Dokumen ini merangkum yang **sudah terbukti** tentang integrasi TikTok, dan memisahkannya dengan tegas dari yang **belum diketahui**. Tiap fakta diberi sumber. Kalau sumbernya tidak ada, fakta itu masuk bagian "Belum diketahui", bukan ditebak.

Sumber yang dipakai:

- **[OAS]**: spesifikasi OpenAPI resmi di paket TTS Open Toolkit, lokasinya di mesin ini:
  `C:\Users\alawi\AppData\Local\npm-cache\_npx\27ecf1e9f01d1b3a\node_modules\@tts-open-toolkit\cli\skills\tts-openapi-guide\references\oas\paths\`
- **[PC]**: tampilan Partner Center (screenshot Kelola cakupan, 10 Des 2026)
- **[Doc]**: dokumen TikTok yang diunduh, yaitu *Access scope* dan *Authorization overview*
- **[Kejadian]**: hal yang benar-benar terjadi saat dicoba
- **[Kode]**: kode OrderPro yang sudah jalan di produksi

---

## 1. Tiga portal TikTok yang berbeda

Ketiganya terpisah total: akun, app, dan token tidak saling berlaku.

| Portal | Untuk apa | Dipakai di |
|---|---|---|
| `partner.tiktokshop.com` (TikTok Shop Partner Center) | Toko: pesanan, produk, pengiriman, keuangan, **analitik penjualan toko/video/LIVE** | OrderPro (app "OrderPro OMS") |
| `developers.tiktok.com` (TikTok for Developers, Display API) | Akun TikTok: profil, follower, daftar video publik beserta views/like/komentar/share | Social Command (sandbox, s/d 10 akun Target Users) |
| `business-api.tiktok.com` (Marketing/Ads API) | Iklan TikTok | App "Zaneva Ads Automation" (App ID 7668909608525627408). **Bukan** untuk toko |

---

## 2. Dua app di Partner Center

| | **OrderPro OMS** | **OrderPro** |
|---|---|---|
| Service/App ID | 7715047683349841670 | 7714667381123286836 |
| App Key | `6m3uu0eri4s1d` | `6m3mjagjki06n` |
| Dibuat | 4 Des 2026 | 3 Des 2026 |
| Tipe | Kustom | Kustom |
| Kategori | Pengembang aplikasi → Pengiriman & Pemenuhan → **Pengelolaan Pesanan (OMS/WMS)** | Penjual pengembang in-house → **Penjual TikTok Shop** |
| Status | Aktif, pengujian beta | Aktif |
| Siapa yang bisa otorisasi | Banyak toko berbeda; beta dibatasi 25 pengguna [PC] | **Hanya toko milik penjual yang diverifikasi** [Kejadian, 4 Des] |
| Jumlah cakupan | 25 (8 aktif) [PC] | 40 (8 aktif) [PC] |
| Cakupan Analytics | **Tidak ada** [PC] | **Ada** [PC] |
| URL Pengalihan | `https://mporder.maulanacorp.my.id/api/oauth/tiktok/callback` | sama (`.../api/oauth/tiktok/callback`) |
| Dipakai produksi OrderPro | **Ya** | Tidak (perlu dicek ulang di env EasyPanel) |

**Kejadian 4 Des:** saat mencoba otorisasi app "OrderPro", TikTok menampilkan pesan *"Aplikasi privat ini hanya bisa diotorisasi oleh toko mitra sendiri"*. Karena itu dibuat app kedua (OMS) supaya banyak toko bisa tersambung.

[Doc Access scope]: cakupan publik yang tersedia **bergantung pada pasar, tipe, dan kategori app**. Inilah sebabnya daftar cakupan kedua app berbeda.

---

## 3. Cakupan (scope)

### 3.1 OrderPro OMS: 25 cakupan [PC]

**Aktif (8):** Finance Information (`seller.finance.info`), Fulfillment Basic (`seller.fulfillment.basic`), Logistics Basic (`seller.logistics`), Order Information (`seller.order.info`, *data sensitif*), Product Basic (`seller.product.basic`), Product Modify (`seller.product.write`), Return & Refund Basic (`seller.return_refund.basic`), dan satu lagi yang terpotong di screenshot. Kemungkinan besar Shop Authorized Information.

**Tidak aktif (17):** Account Health (`seller.account_health.read`), Global Category Information, Global Product Delete, Global Product Information, Global Product Modify, Global Shop Information (`seller.shop.info`), Manage Seller Redeem Info Callback, Package Split And Combine (`seller.fulfillment.package.write`), Product Delete & Recover, Product Image Translation, Product Optimization, Promotion Information, Promotion Modify, Shoppable Carousel, Update Delivery Status, Seller Growth Info (`seller.growth.read`), Seller Growth Management (`seller.growth.write`).

→ **Tidak ada cakupan Analytics.**

### 3.2 OrderPro (in-house): cakupan yang relevan dari 40 [PC]

| Nama | Scope ID | Scope Key | Catatan |
|---|---|---|---|
| **TikTok Shop Analytics** | 948484 | `data.shop_analytics.public.read` | Yang dibutuhkan untuk analitik toko/video/LIVE |
| Live Data | 8851204 | `creator.data.live.read.public` | Cakupan **kreator** (`creator.*`), bukan toko |
| Bestsellers | 6474244 | `data.bestselling.public.read` | Data produk terlaris pasar, bukan data toko sendiri |
| Content Posting | 2860996 | `creator.video.write` | Posting video (kreator) |
| Customer Service | 480004 | `seller.customer_service` | Data sensitif, perlu diajukan |
| Affiliate Information, Read/Manage Seller Affiliate Collaboration, Read Creator Marketplace, Showcase, dll. | — | `creator.*` / `seller.affiliate_*` | Afiliasi & kreator |

### 3.3 Cara kerja cakupan [Doc]

- **Publik**: diaktifkan sendiri di Kelola cakupan.
- **Kustom**: untuk data sensitif; harus diajukan lewat *App & Service → Manage → Manage API*.
- Setelah cakupan baru diaktifkan, **setiap toko harus otorisasi ulang**. Kalau tidak, API untuk cakupan itu tetap tertolak. [PC, banner di panel cakupan]
- Mengaktifkan cakupan yang tidak perlu bisa memperlama review app dan menurunkan tingkat persetujuan toko. [Doc Authorization overview]

---

## 4. Otorisasi (OAuth)

[Doc Authorization overview] + [Kode `src/services/tiktok.js`]

- **Link otorisasi** (pasar non-US, termasuk Indonesia): `https://services.tiktokshop.com/open/authorize?service_id={service_id}`. Sebaiknya ditambah `state` acak sekali pakai untuk perlindungan CSRF.
- **Tukar kode ke token**: `grant_type=authorized_code`. Nilai ini memang begitu; **jangan** diubah menjadi `authorization_code`. Kode otorisasi berlaku ≤ 30 menit dan hanya sekali pakai.
- **Refresh**: `grant_type=refresh_token`.
- **Isi respons token**: `access_token`, `refresh_token`, masa berlaku, `open_id`, `seller_name`, `seller_base_region`, `user_type`, dan **`granted_scopes`**, yaitu daftar scope key yang benar-benar diizinkan toko.
- **`user_type`**: 0 = Seller, 1 = Creator, 2/3 = Partner, 4/5 = Global Selling.
- **`shop_cipher`**: wajib di setiap panggilan yang terkait toko. Diambil dari `GET /authorization/202309/shops` setelah OAuth. [OAS authorization.json]
- **Tanda tangan request**: HMAC-SHA256 atas `secret + path + parameter terurut + body + secret`, dengan header `x-tts-access-token`. [Kode]
- **Satu URL Pengalihan per app.** Tujuan callback ditentukan oleh URL yang terdaftar di Partner Center. [PC]

---

## 5. API Analytics (versi 202509) [OAS analytics.json]

Ketiga endpoint di bawah ini adalah `GET` dan memakai `shop_cipher`.

- **Parameter umum**: `start_date_ge` (inklusif) dan `end_date_lt` (**eksklusif**), dalam format `YYYY-MM-DD` di zona waktu toko (WIB untuk Indonesia). Rentang maksimal 60 hari. `currency` diisi `LOCAL` (default) atau `USD`.
- **Respons umum**: `latest_available_date`, yaitu tanggal terakhir yang datanya sudah siap.
- **Uang**: dikirim sebagai objek `{ amount: "string", currency }`.

### 5.1 Performa toko: `GET /analytics/202509/shop/performance`

Parameter tambahan: `granularity` = `ALL` (total, default) atau `1D` (per hari).

| Field | Arti (definisi resmi) |
|---|---|
| `performance.intervals[].start_date` / `end_date` | Batas interval; end eksklusif |
| `sales.gmv.overall.amount` | Total nilai bayar pesanan, **termasuk pesanan yang dibatalkan dan direfund** |
| `sales.gmv.breakdowns[]` | GMV per sumber: `VIDEO`, `LIVE`, `PRODUCT_CARD` |
| `sales.gross_revenue` | Pembayaran pembeli + subsidi produk platform − pajak; rincian GMV_MAX/NON_GMV_MAX (SEA) |
| `sales.orders_count` | Jumlah pesanan terbayar |
| `sales.sku_orders_count` | Jumlah SKU berbeda yang terjual |
| `sales.items_sold` | Total unit terjual |
| `sales.avg_customers_count` | Rata-rata harian pembeli unik |
| `sales.refunds.amount` | Nilai refund |
| `traffic.avg_page_views` / `avg_visitors` | Rata-rata harian tayangan / pengunjung halaman produk |
| `traffic.avg_conversation_rate` | Konversi pengunjung → pembeli. **Ejaannya memang "conversation"** di spesifikasi |

### 5.2 Performa per video: `GET /analytics/202509/shop_videos/performance`

- **Parameter tambahan**: `page_size` (maks 100, default 10), `page_token`, `sort_field` (`gmv`, `gpm`, `avg_customers`, `sku_orders`, `items_sold`, `views`, `click_through_rate`), `sort_order`, dan `account_type` (`ALL`, `OFFICIAL_ACCOUNTS`, `MARKETING_ACCOUNTS`, `AFFILIATE_ACCOUNTS`).
- **Field per video**: `id`, `username`, `title`, `video_post_time`, `duration`, `views`, `gmv`, `gpm` (GMV per 1.000 views), `sku_orders`, `items_sold`, `avg_customers`, `click_through_rate` (rasio desimal mentah), `products[] {id, name}`, `hash_tags`.
- **Angkanya adalah total atas rentang tanggal yang diminta.** Untuk mendapat data per hari, panggil per 1 hari.

### 5.3 Performa per LIVE: `GET /analytics/202509/shop_lives/performance`

- **Parameter**: sama seperti video. `sort_field` bisa `gmv`, `products_added`, `different_products_sold`, `sku_orders`, `items_sold`, `customers`, `24h_live_gmv`.
- **Field per sesi**: `id`, `username` (host), `title`, `start_time` / `end_time` (unix detik, UTC).
- **`sales_performance`**: `gmv`, `24h_live_gmv` (bayar dalam 24 jam setelah menonton, termasuk refund), `avg_price`, `sku_orders`, `created_sku_orders`, `items_sold`, `customers`, `products_added`, `different_products_sold`, `click_to_order_rate`.
- **`interaction_performance`**: `viewers`, `views`, `acu`, `pcu`, `avg_viewing_duration`, `click_through_rate`, `product_clicks`, `product_impressions`, `likes`, `comments`, `shares`, `new_followers`. Bagian ini **hanya dikembalikan untuk `OFFICIAL_ACCOUNTS` dan `MARKETING_ACCOUNTS`**, tidak untuk afiliasi.

### 5.4 Endpoint analytics lain yang tersedia di OAS (belum dipakai)

- **202509**: `shop_products/performance`, `shop_products/{id}/performance`, `shop_skus/performance`, `shop_skus/{id}/performance`, `shop_videos/overview_performance`, `shop_videos/{id}/performance` (detail per video), `shop_videos/{id}/products/performance`, `shop_lives/overview_performance`
- **202510**: `shop/performance/{date}/performance_per_hour`, `shop_lives/{live_id}/performance_per_minutes`
- **202512**: `shop/{live_id}/products_performance`
- **Versi lama** (202309–202508) masih tercantum, tetapi sebaiknya tidak dipakai.

---

## 6. Status integrasi saat ini

| Bagian | Status |
|---|---|
| OrderPro ↔ TikTok Shop (pesanan, fulfillment, AWB resmi) via OrderPro OMS | Jalan di produksi sejak 4 Des (commit `a3384f2`) |
| API publik OrderPro `/api/v1` + webhook keluar | Jalan (commit `1df5695`) |
| Kode Analytics di OrderPro (sync toko/video/LIVE, scope `analytics:read`, endpoint `/analytics/shop-daily`, `/videos`, `/lives`) | Ditulis 10 Des, **belum di-commit**. Test 286/286 lolos, build lolos. **Tidak bisa jalan dengan OMS** karena cakupannya tidak ada |
| Social Command ↔ TikTok Display API | Jalan di sandbox |
| Analytics TikTok Shop untuk Social Command | **Belum**. Menunggu kepastian toko mana yang bisa mengotorisasi app "OrderPro" (in-house) |

Kalau Analytics tidak tersedia, endpoint `shop-daily` OrderPro tetap bisa menghitung GMV dari tabel pesanannya sendiri (`source: "orders"`). Definisinya: `sum(harga item setelah diskon penjual × jumlah)` dari pesanan yang bukan `CANCELLED`/`UNPAID`, tanpa ongkir dan voucher platform. Angka ini **tidak sebanding** dengan GMV TikTok, yang ikut menghitung pesanan batal dan refund.

---

## 7. Belum diketahui (jangan ditulis sebagai fakta)

1. Toko mana yang dihitung sebagai "toko mitra sendiri" untuk app in-house. Apakah hanya satu toko yang diverifikasi 3 Des, atau semua toko di bawah akun penjual/badan usaha yang sama?
2. Apakah app kategori OMS/WMS bisa mengajukan cakupan Analytics sebagai cakupan kustom.
3. Isi cakupan "Seller Growth Info" (`seller.growth.read`). Tidak ada API "growth" di OAS yang tersedia.
4. Batas request (QPS) endpoint analytics. Tidak tertulis di OAS.
5. Berapa lama angka analytics masih berubah setelah `latest_available_date`. Tidak tertulis; sync dibuat mengulang 4 hari terakhir sebagai pengaman.
6. Apakah `id` video dari TikTok Shop Analytics sama dengan `id` video dari Display API. Harus dicek dengan data nyata.
7. Kode error persis yang dikembalikan TikTok saat cakupan belum diberikan. Kode OrderPro mendeteksinya dari HTTP 403, pesan berisi "scope/permission", atau kode 105003/105004/106001/106002/36009005, tetapi ini belum pernah diuji dengan respons nyata.
8. Halaman dokumentasi `partner.tiktokshop.com/docv2/...` dirender dengan JavaScript, jadi tidak bisa dibaca otomatis. Isinya harus disalin manual atau dibaca lewat TTS Open Toolkit CLI (`auth login` → `devapi call ...`).

---

## 8. Langkah berikutnya

1. **Uji tanpa kode:** buka `https://services.tiktokshop.com/open/authorize?service_id=7714667381123286836` di jendela incognito, login ke tiap toko, lalu catat mana yang menampilkan halaman persetujuan dan mana yang ditolak.
2. Cek di Partner Center → Akun Saya → Profil: toko mana yang dipakai verifikasi penjual tanggal 3 Des.
3. Tanyakan lewat "Tanya AI" di panel cakupan, atau lewat tiket support: bisakah app OMS/WMS mendapat cakupan `data.shop_analytics.public.read`?
4. Tentukan jalurnya:
   - **Toko lolos otorisasi in-house:** Social Command terhubung langsung ke app "OrderPro" untuk analitik. Prompt tugasnya sudah ada di percakapan 10 Des.
   - **Tidak ada yang lolos:** Social Command memakai GMV harian dari OrderPro (`source: "orders"`), tanpa rincian per video/LIVE.
5. Rapikan kode Analytics OrderPro yang belum di-commit sesuai jalur yang dipilih.

---

## 9. Referensi kode OrderPro

- `src/services/tiktok.js`: klien TikTok Shop v2, tanda tangan request, token, `getShopPerformance` / `getShopVideoPerformanceList` / `getShopLivePerformanceList`, deteksi cakupan
- `src/services/tiktokAnalyticsSync.js`: sync, mapper field 202509, aritmetika uang dengan BigInt, tanggal WIB, GMV cadangan dari pesanan
- `src/services/tokens.js`: refresh token dan penyimpanan `granted_scopes`
- `src/routes/oauth.js`: callback OAuth TikTok
- `src/routes/publicV1.js`: API publik `/api/v1`, termasuk endpoint analytics
- `tests/tiktokAnalytics.test.js`: test untuk mapper, desimal, dan deteksi cakupan

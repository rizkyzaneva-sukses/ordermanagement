'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const {
  buildOrderExportData,
  buildOrderExportWorkbook,
} = require('../src/services/orderExport.js');

test('buildOrderExportData expands multi-item orders into detail rows while counting packages accurately', () => {
  const orders = [
    {
      id: 'row_1',
      orderId: '261211KDJ87UK6',
      storeId: 'st_1',
      packageNumber: 'OFG250667405252733',
      shippingCourier: 'SPX Standard',
      trackingNumber: 'SPXID06765625800C',
      status: 'PROCESSED',
      printedAt: new Date('2026-12-11T05:00:00Z'),
      store: { name: 'Elyasr Clothing Indonesia', platform: 'SHOPEE' },
      items: JSON.stringify([
        { name: 'Stelan Muslim Taqwa', variant: 'Hitam, M', sku: '00123-BLK-M', quantity: 2, itemId: 101, modelId: 201 },
        { name: 'Kemeja Koko Arrazi', variant: 'Putih, L', sku: 'KK-ARZ-WHT-L', quantity: 1, itemId: 102, modelId: 202 },
      ]),
    },
    {
      id: 'row_2',
      orderId: '261211KA35T4SU',
      storeId: 'st_1',
      packageNumber: 'OFG250663680292066',
      shippingCourier: 'SPX Standard',
      trackingNumber: 'SPXID06765699900C',
      status: 'PROCESSED',
      printedAt: null,
      store: { name: 'Elyasr Clothing Indonesia', platform: 'SHOPEE' },
      items: JSON.stringify([
        { name: 'Stelan Muslim Taqwa', variant: 'Hitam, M', sku: '00123-blk-m', quantity: 3, itemId: 101, modelId: 201 },
      ]),
    },
    {
      id: 'row_3',
      orderId: '577123456789012345',
      storeId: 'st_2',
      packageNumber: 'PKG_TT_1',
      shippingCourier: 'J&T Express',
      trackingNumber: 'JT99887766',
      status: 'READY_TO_SHIP',
      printedAt: null,
      store: { name: 'Elyasr TikTok', platform: 'TIKTOK' },
      items: JSON.stringify([
        { name: 'Jaket Anak Raizen', variant: 'Navy, XL', quantity: 1, itemId: '9001', modelId: '8001' },
      ]),
    },
  ];

  // Listing fallback for order 3 whose inline item has no sku
  const listingLookup = new Map([
    ['st_2::9001::8001', { sku: 'JKT-RZN-NVY-XL', masterSku: 'MST-RZN-XL', modelName: 'Navy, XL' }],
  ]);

  const { detailRows, pickingRows, summary } = buildOrderExportData(orders, listingLookup);

  // 4 product lines across 3 packages
  assert.equal(detailRows.length, 4);
  assert.equal(summary.totalPackages, 3);
  assert.equal(summary.printedPackages, 1);
  assert.equal(summary.unprintedPackages, 2);
  assert.equal(summary.totalQty, 7);

  // First row preserves leading zero SKU and printed status
  assert.deepEqual(
    {
      orderId: detailRows[0].orderId,
      sku: detailRows[0].sku,
      qty: detailRows[0].qty,
      courier: detailRows[0].courier,
      printStatus: detailRows[0].printStatus,
    },
    {
      orderId: '261211KDJ87UK6',
      sku: '00123-BLK-M',
      qty: 2,
      courier: 'SPX Standard',
      printStatus: 'Sudah Dicetak',
    }
  );

  // Fallback SKU resolved from listingLookup
  assert.equal(detailRows[3].sku, 'JKT-RZN-NVY-XL');
  assert.equal(detailRows[3].printStatus, 'Belum Dicetak');

  // Picking list merges case-insensitive identical SKU across printed & unprinted packages
  const taqwaPick = pickingRows.find((r) => r.sku === '00123-BLK-M');
  assert.ok(taqwaPick);
  assert.equal(taqwaPick.totalQty, 5);
  assert.equal(taqwaPick.printedQty, 2);
  assert.equal(taqwaPick.unprintedQty, 3);
  assert.equal(taqwaPick.packageCount, 2);

  // Courier summary
  assert.equal(summary.byCourier.length, 2);
  assert.deepEqual(summary.byCourier[0], {
    courier: 'SPX Standard',
    unprintedPackages: 1,
    printedPackages: 1,
    totalPackages: 2,
    totalQty: 6,
  });
  assert.deepEqual(summary.byCourier[1], {
    courier: 'J&T Express',
    unprintedPackages: 1,
    printedPackages: 0,
    totalPackages: 1,
    totalQty: 1,
  });
});

test('buildOrderExportData keeps orders with empty items and separates blank-SKU products in picking list', () => {
  const orders = [
    {
      id: 'row_empty',
      orderId: 'ORD-EMPTY',
      storeId: 'st_1',
      packageNumber: '',
      shippingCourier: '',
      status: 'READY_TO_SHIP',
      printedAt: null,
      store: { name: 'Toko A', platform: 'SHOPEE' },
      items: '[]',
    },
    {
      id: 'row_nosku',
      orderId: 'ORD-NOSKU',
      storeId: 'st_1',
      packageNumber: '',
      shippingCourier: 'JNE Reguler',
      status: 'PROCESSED',
      printedAt: null,
      store: { name: 'Toko A', platform: 'SHOPEE' },
      items: JSON.stringify([
        { name: 'Produk Polos', variant: 'Merah', quantity: 2 },
        { name: 'Produk Polos', variant: 'Biru', quantity: 1 },
      ]),
    },
  ];

  const { detailRows, pickingRows, summary } = buildOrderExportData(orders);

  assert.equal(summary.totalPackages, 2);
  assert.equal(detailRows.length, 3);
  assert.equal(detailRows[0].orderId, 'ORD-EMPTY');
  assert.equal(detailRows[0].courier, '-');
  assert.equal(detailRows[0].qty, 0);
  // Blank-SKU items are grouped by name+variant rather than collapsed together
  assert.equal(pickingRows.length, 2);
});

test('buildOrderExportWorkbook generates a valid 3-sheet .xlsx with requested columns A-E', async () => {
  const orders = [
    {
      id: 'row_1',
      orderId: '577987654321098765',
      storeId: 'st_1',
      packageNumber: 'PKG001',
      shippingCourier: 'SPX Standard',
      trackingNumber: 'SPX000123',
      status: 'PROCESSED',
      printedAt: new Date('2026-12-11T04:00:00Z'),
      store: { name: 'Elyasr Clothing Indonesia', platform: 'SHOPEE' },
      items: JSON.stringify([
        { name: 'Baju Koko', variant: 'M', sku: '000456', quantity: 2 },
      ]),
    },
    {
      id: 'row_2',
      orderId: '261211XYZ999',
      storeId: 'st_1',
      packageNumber: 'PKG002',
      shippingCourier: 'SPX Standard',
      trackingNumber: '',
      status: 'READY_TO_SHIP',
      printedAt: null,
      store: { name: 'Elyasr Clothing Indonesia', platform: 'SHOPEE' },
      items: JSON.stringify([
        { name: 'Baju Koko', variant: 'M', sku: '000456', quantity: 1 },
      ]),
    },
  ];

  const buffer = await buildOrderExportWorkbook(orders, null, {
    tabLabel: 'Perlu Dikirim',
    subTabLabel: 'Semua',
    storeName: 'Elyasr Clothing Indonesia',
    printFilterLabel: 'Semua Status Cetak',
    dateFrom: '2026-12-11',
    dateTo: '2026-12-11',
  });

  assert.ok(Buffer.isBuffer(buffer));
  assert.ok(buffer.length > 0);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);

  assert.deepEqual(
    wb.worksheets.map((s) => s.name),
    ['Daftar Pesanan', 'Picking List', 'Ringkasan Paket']
  );

  // Sheet 1: requested 5 columns in A-E
  const wsDetail = wb.getWorksheet('Daftar Pesanan');
  const headers = [1, 2, 3, 4, 5].map((i) => wsDetail.getRow(1).getCell(i).value);
  assert.deepEqual(headers, [
    'No. Pesanan',
    'No. Referensi Produk',
    'QTY Produk',
    'Kurir',
    'Status Cetak',
  ]);

  // Text preservation for long numeric order IDs & leading-zero SKUs
  assert.equal(wsDetail.getRow(2).getCell(1).value, '577987654321098765');
  assert.equal(wsDetail.getRow(2).getCell(2).value, '000456');
  assert.equal(wsDetail.getRow(2).getCell(3).value, 2);
  assert.equal(wsDetail.getRow(2).getCell(4).value, 'SPX Standard');
  assert.equal(wsDetail.getRow(2).getCell(5).value, 'Sudah Dicetak');
  assert.equal(wsDetail.getRow(3).getCell(5).value, 'Belum Dicetak');

  // Sheet 2: Picking List aggregates total qty = 3 across 2 packages
  const wsPicking = wb.getWorksheet('Picking List');
  assert.equal(wsPicking.getRow(2).getCell(1).value, '000456');
  assert.equal(wsPicking.getRow(2).getCell(4).value, 3);
  assert.equal(wsPicking.getRow(2).getCell(5).value, 1); // unprinted
  assert.equal(wsPicking.getRow(2).getCell(6).value, 2); // printed
  assert.equal(wsPicking.getRow(2).getCell(7).value, 2); // packageCount

  // Sheet 3: Ringkasan Paket shows Total Paket = 2
  const wsSummary = wb.getWorksheet('Ringkasan Paket');
  assert.equal(wsSummary.getCell(4, 1).value, 'Total Paket');
  assert.equal(wsSummary.getCell(4, 2).value, 2);
  assert.equal(wsSummary.getCell(5, 1).value, 'Belum Dicetak');
  assert.equal(wsSummary.getCell(5, 2).value, 1);
  assert.equal(wsSummary.getCell(6, 1).value, 'Sudah Dicetak');
  assert.equal(wsSummary.getCell(6, 2).value, 1);
});

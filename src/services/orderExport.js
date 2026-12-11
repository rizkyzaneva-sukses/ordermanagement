'use strict';

/**
 * orderExport.js — Excel (.xlsx) export for Pesanan (picking list & package summary).
 *
 * Built for warehouse picking and courier reconciliation:
 *  - Sheet 1 ("Daftar Pesanan"): one row per product line with the 5 requested
 *    columns up front (No. Pesanan, No. Referensi Produk, QTY Produk, Kurir,
 *    Status Cetak) plus helpful picking context (Nama Produk, Varian, Toko,
 *    Status Pesanan, No. Resi, No. Paket).
 *  - Sheet 2 ("Picking List"): aggregated total QTY per SKU / product so the
 *    warehouse team can pick stock directly without building a pivot table.
 *  - Sheet 3 ("Ringkasan Paket"): true package totals (multi-item orders
 *    counted once per package), split by Belum/Sudah Dicetak, Kurir, and Toko.
 */

const ExcelJS = require('exceljs');
const { parseOrderItems } = require('./publicFormat.js');

const MAX_EXPORT_ORDERS = 10000;

const HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } };
const TOTAL_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };
const PRINTED_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCFCE7' } };
const UNPRINTED_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
const SECTION_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDBEAFE' } };

const ORDER_STATUS_LABELS = {
  UNPAID: 'Belum Bayar',
  READY_TO_SHIP: 'Siap Kirim',
  PROCESSED: 'Sudah Diatur',
  RETRY_SHIP: 'Pickup Gagal',
  SHIPPED: 'Dikirim',
  TO_CONFIRM_RECEIVE: 'Terkirim',
  IN_CANCEL: 'Minta Batal',
  CANCELLED: 'Dibatalkan',
  COMPLETED: 'Selesai',
};

const TAB_LABELS = {
  all: 'Semua',
  unpaid: 'Belum Bayar',
  toShip: 'Perlu Dikirim',
  shipped: 'Dikirim',
};

const SUB_TAB_LABELS = {
  all: 'Semua',
  toProcess: 'Perlu Diproses',
  processed: 'Telah Diproses',
};

const DETAIL_COLUMNS = [
  { key: 'orderId', header: 'No. Pesanan', width: 24, text: true },
  { key: 'sku', header: 'No. Referensi Produk', width: 26, text: true },
  { key: 'qty', header: 'QTY Produk', width: 13, number: true },
  { key: 'courier', header: 'Kurir', width: 22 },
  { key: 'printStatus', header: 'Status Cetak', width: 16 },
  { key: 'productName', header: 'Nama Produk', width: 42 },
  { key: 'variant', header: 'Varian', width: 22 },
  { key: 'storeName', header: 'Toko', width: 22 },
  { key: 'orderStatus', header: 'Status Pesanan', width: 16 },
  { key: 'trackingNumber', header: 'No. Resi', width: 22, text: true },
  { key: 'packageNumber', header: 'No. Paket', width: 22, text: true },
];

const PICKING_COLUMNS = [
  { key: 'sku', header: 'No. Referensi Produk', width: 28, text: true },
  { key: 'productName', header: 'Nama Produk', width: 44 },
  { key: 'variant', header: 'Varian', width: 24 },
  { key: 'totalQty', header: 'Total QTY', width: 14, number: true },
  { key: 'unprintedQty', header: 'QTY Belum Dicetak', width: 18, number: true },
  { key: 'printedQty', header: 'QTY Sudah Dicetak', width: 18, number: true },
  { key: 'packageCount', header: 'Jumlah Paket', width: 15, number: true },
];

/**
 * Resolve one item line's SKU ("No. Referensi Produk"), name, variant, and qty,
 * falling back to ProductListing / Master SKU when an older order row lacks
 * inline SKU data.
 */
function resolveOrderItem(order, item, listingLookup) {
  const itemId = item?.itemId != null && String(item.itemId) !== '' ? String(item.itemId) : null;
  const rawModelId = item?.modelId != null && String(item.modelId) !== '' && String(item.modelId) !== '0'
    ? String(item.modelId)
    : '';

  const lookup = listingLookup && order.storeId && itemId
    ? (listingLookup.get(`${order.storeId}::${itemId}::${rawModelId}`) ||
       listingLookup.get(`${order.storeId}::${itemId}::`) ||
       null)
    : null;

  const inlineSku = String(
    item?.sku || item?.model_sku || item?.item_sku || item?.seller_sku || ''
  ).trim();
  const sku = inlineSku
    || (lookup?.sku ? String(lookup.sku).trim() : '')
    || (lookup?.masterSku ? String(lookup.masterSku).trim() : '');

  const productName = String(item?.name || item?.item_name || '').trim();
  const variant = String(item?.variant || item?.model_name || '').trim()
    || (lookup?.modelName ? String(lookup.modelName).trim() : '');

  const parsedQty = Number(item?.quantity ?? item?.qty);
  const qty = Number.isFinite(parsedQty) && parsedQty > 0 ? Math.trunc(parsedQty) : 1;

  return { sku, productName, variant, qty };
}

/**
 * Shape Prisma order rows into the three views the workbook renders:
 *  - detailRows: one row per item line (preserves every package even if items is empty)
 *  - pickingRows: aggregated by SKU (or product+variant when SKU is blank)
 *  - summary: package counts (total, printed, unprinted, by courier, by store)
 *
 * Pure function so it can be unit-tested without ExcelJS or Prisma.
 *
 * @param {Array<Object>} orders
 * @param {Map|null} [listingLookup]
 */
function buildOrderExportData(orders, listingLookup = null) {
  const detailRows = [];
  const pickingMap = new Map();
  const courierMap = new Map();
  const storeMap = new Map();

  let printedPackages = 0;
  let unprintedPackages = 0;
  let totalQty = 0;

  for (const order of orders) {
    const isPrinted = Boolean(order.printedAt);
    const printStatus = isPrinted ? 'Sudah Dicetak' : 'Belum Dicetak';
    const courier = String(order.shippingCourier || '').trim() || '-';
    const storeName = String(order.store?.name || order.storeName || '-').trim() || '-';
    const platform = String(order.store?.platform || order.platform || '').trim();
    const orderStatus = ORDER_STATUS_LABELS[order.status] || String(order.status || '');
    const trackingNumber = String(order.trackingNumber || '').trim();
    const packageNumber = String(order.packageNumber || '').trim();
    const orderId = String(order.orderId || '');
    const packageKey = order.id || `${order.storeId || ''}::${orderId}::${packageNumber}`;

    if (isPrinted) printedPackages += 1;
    else unprintedPackages += 1;

    if (!courierMap.has(courier)) {
      courierMap.set(courier, {
        courier,
        unprintedPackages: 0,
        printedPackages: 0,
        totalPackages: 0,
        totalQty: 0,
      });
    }
    const courierStat = courierMap.get(courier);
    courierStat.totalPackages += 1;
    if (isPrinted) courierStat.printedPackages += 1;
    else courierStat.unprintedPackages += 1;

    const storeKey = `${storeName}::${platform}`;
    if (!storeMap.has(storeKey)) {
      storeMap.set(storeKey, {
        storeName,
        platform,
        unprintedPackages: 0,
        printedPackages: 0,
        totalPackages: 0,
        totalQty: 0,
      });
    }
    const storeStat = storeMap.get(storeKey);
    storeStat.totalPackages += 1;
    if (isPrinted) storeStat.printedPackages += 1;
    else storeStat.unprintedPackages += 1;

    const rawItems = parseOrderItems(order.items);
    if (rawItems.length === 0) {
      detailRows.push({
        orderId,
        sku: '',
        qty: 0,
        courier,
        printStatus,
        productName: '',
        variant: '',
        storeName,
        orderStatus,
        trackingNumber,
        packageNumber,
      });
      continue;
    }

    for (const rawItem of rawItems) {
      const { sku, productName, variant, qty } = resolveOrderItem(order, rawItem, listingLookup);
      totalQty += qty;
      courierStat.totalQty += qty;
      storeStat.totalQty += qty;

      detailRows.push({
        orderId,
        sku,
        qty,
        courier,
        printStatus,
        productName,
        variant,
        storeName,
        orderStatus,
        trackingNumber,
        packageNumber,
      });

      const pickingKey = sku
        ? `sku::${sku.toLowerCase()}`
        : `name::${productName.toLowerCase()}::${variant.toLowerCase()}`;

      if (!pickingMap.has(pickingKey)) {
        pickingMap.set(pickingKey, {
          sku,
          productName,
          variant,
          totalQty: 0,
          unprintedQty: 0,
          printedQty: 0,
          _packages: new Set(),
        });
      }
      const pick = pickingMap.get(pickingKey);
      if (!pick.productName && productName) pick.productName = productName;
      if (!pick.variant && variant) pick.variant = variant;
      pick.totalQty += qty;
      if (isPrinted) pick.printedQty += qty;
      else pick.unprintedQty += qty;
      pick._packages.add(packageKey);
    }
  }

  const pickingRows = [...pickingMap.values()]
    .map(({ _packages, ...row }) => ({
      ...row,
      packageCount: _packages.size,
    }))
    .sort((a, b) => {
      // Rows with a reference code first, blank SKUs at the bottom.
      if (Boolean(a.sku) !== Boolean(b.sku)) return a.sku ? -1 : 1;
      const bySku = a.sku.localeCompare(b.sku, 'id', { numeric: true, sensitivity: 'base' });
      if (bySku !== 0) return bySku;
      const byName = a.productName.localeCompare(b.productName, 'id', { sensitivity: 'base' });
      if (byName !== 0) return byName;
      return a.variant.localeCompare(b.variant, 'id', { sensitivity: 'base' });
    });

  const byCourier = [...courierMap.values()].sort(
    (a, b) => b.totalPackages - a.totalPackages || a.courier.localeCompare(b.courier, 'id')
  );

  const byStore = [...storeMap.values()].sort(
    (a, b) => b.totalPackages - a.totalPackages || a.storeName.localeCompare(b.storeName, 'id')
  );

  return {
    detailRows,
    pickingRows,
    summary: {
      totalPackages: orders.length,
      unprintedPackages,
      printedPackages,
      totalQty,
      uniqueProducts: pickingRows.length,
      byCourier,
      byStore,
    },
  };
}

function formatWibDateTime(date = new Date()) {
  const wib = new Date(date.getTime() + 7 * 60 * 60 * 1000);
  const yyyy = wib.getUTCFullYear();
  const mm = String(wib.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(wib.getUTCDate()).padStart(2, '0');
  const hh = String(wib.getUTCHours()).padStart(2, '0');
  const mi = String(wib.getUTCMinutes()).padStart(2, '0');
  return `${dd}/${mm}/${yyyy} ${hh}:${mi} WIB`;
}

function fileDateWib(date = new Date()) {
  const wib = new Date(date.getTime() + 7 * 60 * 60 * 1000);
  const yyyy = wib.getUTCFullYear();
  const mm = String(wib.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(wib.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function styleHeaderRow(ws, rowIndex, colCount) {
  const row = ws.getRow(rowIndex);
  for (let i = 1; i <= colCount; i += 1) {
    const cell = row.getCell(i);
    cell.fill = HEADER_FILL;
    cell.font = { bold: true };
    cell.alignment = { vertical: 'middle' };
  }
}

function styleTotalRow(row, colCount) {
  for (let i = 1; i <= colCount; i += 1) {
    const cell = row.getCell(i);
    cell.fill = TOTAL_FILL;
    cell.font = { bold: true };
  }
}

/**
 * Build the .xlsx workbook buffer for exported orders.
 *
 * @param {Array<Object>} orders
 * @param {Map|null} [listingLookup]
 * @param {Object} [meta]
 * @returns {Promise<Buffer>}
 */
async function buildOrderExportWorkbook(orders, listingLookup = null, meta = {}) {
  const { detailRows, pickingRows, summary } = buildOrderExportData(orders, listingLookup);

  const wb = new ExcelJS.Workbook();
  wb.creator = 'OrderPro';
  wb.created = new Date();

  // ── Sheet 1: Daftar Pesanan (1 baris = 1 item produk dalam paket) ──────────
  const wsDetail = wb.addWorksheet('Daftar Pesanan', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  wsDetail.columns = DETAIL_COLUMNS.map((c) => ({
    key: c.key,
    header: c.header,
    width: c.width,
    style: c.text ? { numFmt: '@' } : (c.number ? { numFmt: '#,##0' } : {}),
  }));

  for (const row of detailRows) {
    const values = {};
    for (const c of DETAIL_COLUMNS) {
      const v = row[c.key];
      values[c.key] = v === null || v === undefined ? '' : (c.text ? String(v) : v);
    }
    const added = wsDetail.addRow(values);
    const statusCell = added.getCell('printStatus');
    statusCell.fill = row.printStatus === 'Sudah Dicetak' ? PRINTED_FILL : UNPRINTED_FILL;
  }

  styleHeaderRow(wsDetail, 1, DETAIL_COLUMNS.length);
  wsDetail.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: DETAIL_COLUMNS.length },
  };

  // ── Sheet 2: Picking List (rekap total QTY per No. Referensi Produk) ───────
  const wsPicking = wb.addWorksheet('Picking List', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  wsPicking.columns = PICKING_COLUMNS.map((c) => ({
    key: c.key,
    header: c.header,
    width: c.width,
    style: c.text ? { numFmt: '@' } : (c.number ? { numFmt: '#,##0' } : {}),
  }));

  for (const row of pickingRows) {
    const values = {};
    for (const c of PICKING_COLUMNS) {
      const v = row[c.key];
      values[c.key] = v === null || v === undefined ? '' : (c.text ? String(v) : v);
    }
    wsPicking.addRow(values);
  }

  const pickingTotals = pickingRows.reduce(
    (acc, r) => ({
      totalQty: acc.totalQty + r.totalQty,
      unprintedQty: acc.unprintedQty + r.unprintedQty,
      printedQty: acc.printedQty + r.printedQty,
    }),
    { totalQty: 0, unprintedQty: 0, printedQty: 0 }
  );

  const pickingTotalRow = wsPicking.addRow({
    sku: 'TOTAL',
    productName: `${pickingRows.length} jenis produk`,
    variant: '',
    totalQty: pickingTotals.totalQty,
    unprintedQty: pickingTotals.unprintedQty,
    printedQty: pickingTotals.printedQty,
    packageCount: summary.totalPackages,
  });
  styleTotalRow(pickingTotalRow, PICKING_COLUMNS.length);
  styleHeaderRow(wsPicking, 1, PICKING_COLUMNS.length);
  wsPicking.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: PICKING_COLUMNS.length },
  };

  // ── Sheet 3: Ringkasan Paket (total paket & rekap per kurir / toko) ────────
  const wsSummary = wb.addWorksheet('Ringkasan Paket');
  wsSummary.getColumn(1).width = 28;
  wsSummary.getColumn(2).width = 22;
  wsSummary.getColumn(3).width = 18;
  wsSummary.getColumn(4).width = 18;
  wsSummary.getColumn(5).width = 16;
  wsSummary.getColumn(6).width = 16;

  let r = 1;
  const titleCell = wsSummary.getCell(r, 1);
  titleCell.value = 'Ringkasan Export Pesanan & Total Paket';
  titleCell.font = { bold: true, size: 13 };
  r += 2;

  // Section: Total Paket
  wsSummary.getCell(r, 1).value = 'RINGKASAN PAKET';
  wsSummary.getCell(r, 1).font = { bold: true };
  wsSummary.getCell(r, 1).fill = SECTION_FILL;
  wsSummary.getCell(r, 2).fill = SECTION_FILL;
  r += 1;

  const summaryPairs = [
    ['Total Paket', summary.totalPackages],
    ['Belum Dicetak', summary.unprintedPackages],
    ['Sudah Dicetak', summary.printedPackages],
    ['Total QTY Produk', summary.totalQty],
    ['Total Jenis Produk (SKU)', summary.uniqueProducts],
  ];
  for (const [label, value] of summaryPairs) {
    wsSummary.getCell(r, 1).value = label;
    const valCell = wsSummary.getCell(r, 2);
    valCell.value = value;
    valCell.numFmt = '#,##0';
    if (label === 'Total Paket') {
      wsSummary.getCell(r, 1).font = { bold: true };
      valCell.font = { bold: true };
    }
    r += 1;
  }

  r += 1;
  // Section: Rekap per Kurir
  wsSummary.getCell(r, 1).value = 'REKAP PAKET PER KURIR';
  wsSummary.getCell(r, 1).font = { bold: true };
  for (let c = 1; c <= 5; c += 1) wsSummary.getCell(r, c).fill = SECTION_FILL;
  r += 1;

  const courierHeaders = ['Kurir', 'Belum Dicetak', 'Sudah Dicetak', 'Total Paket', 'Total QTY'];
  courierHeaders.forEach((h, idx) => { wsSummary.getCell(r, idx + 1).value = h; });
  styleHeaderRow(wsSummary, r, courierHeaders.length);
  r += 1;

  for (const item of summary.byCourier) {
    wsSummary.getCell(r, 1).value = item.courier;
    wsSummary.getCell(r, 2).value = item.unprintedPackages;
    wsSummary.getCell(r, 3).value = item.printedPackages;
    wsSummary.getCell(r, 4).value = item.totalPackages;
    wsSummary.getCell(r, 5).value = item.totalQty;
    for (let c = 2; c <= 5; c += 1) wsSummary.getCell(r, c).numFmt = '#,##0';
    r += 1;
  }

  wsSummary.getCell(r, 1).value = 'TOTAL';
  wsSummary.getCell(r, 2).value = summary.unprintedPackages;
  wsSummary.getCell(r, 3).value = summary.printedPackages;
  wsSummary.getCell(r, 4).value = summary.totalPackages;
  wsSummary.getCell(r, 5).value = summary.totalQty;
  for (let c = 2; c <= 5; c += 1) wsSummary.getCell(r, c).numFmt = '#,##0';
  styleTotalRow(wsSummary.getRow(r), 5);
  r += 2;

  // Section: Rekap per Toko
  wsSummary.getCell(r, 1).value = 'REKAP PAKET PER TOKO';
  wsSummary.getCell(r, 1).font = { bold: true };
  for (let c = 1; c <= 6; c += 1) wsSummary.getCell(r, c).fill = SECTION_FILL;
  r += 1;

  const storeHeaders = ['Toko', 'Platform', 'Belum Dicetak', 'Sudah Dicetak', 'Total Paket', 'Total QTY'];
  storeHeaders.forEach((h, idx) => { wsSummary.getCell(r, idx + 1).value = h; });
  styleHeaderRow(wsSummary, r, storeHeaders.length);
  r += 1;

  for (const item of summary.byStore) {
    wsSummary.getCell(r, 1).value = item.storeName;
    wsSummary.getCell(r, 2).value = item.platform || '-';
    wsSummary.getCell(r, 3).value = item.unprintedPackages;
    wsSummary.getCell(r, 4).value = item.printedPackages;
    wsSummary.getCell(r, 5).value = item.totalPackages;
    wsSummary.getCell(r, 6).value = item.totalQty;
    for (let c = 3; c <= 6; c += 1) wsSummary.getCell(r, c).numFmt = '#,##0';
    r += 1;
  }

  wsSummary.getCell(r, 1).value = 'TOTAL';
  wsSummary.getCell(r, 2).value = '';
  wsSummary.getCell(r, 3).value = summary.unprintedPackages;
  wsSummary.getCell(r, 4).value = summary.printedPackages;
  wsSummary.getCell(r, 5).value = summary.totalPackages;
  wsSummary.getCell(r, 6).value = summary.totalQty;
  for (let c = 3; c <= 6; c += 1) wsSummary.getCell(r, c).numFmt = '#,##0';
  styleTotalRow(wsSummary.getRow(r), 6);
  r += 2;

  // Section: Filter info
  wsSummary.getCell(r, 1).value = 'FILTER YANG DIPAKAI';
  wsSummary.getCell(r, 1).font = { bold: true };
  wsSummary.getCell(r, 1).fill = SECTION_FILL;
  wsSummary.getCell(r, 2).fill = SECTION_FILL;
  r += 1;

  const filterRows = [
    ['Waktu Export', formatWibDateTime(meta.exportedAt || new Date())],
    ['Tab', meta.tabLabel || 'Perlu Dikirim'],
    ...(meta.subTabLabel ? [['Sub-Tab', meta.subTabLabel]] : []),
    ['Toko', meta.storeName || 'Semua Toko'],
    ['Platform', meta.platform || 'Semua Platform'],
    ['Kurir', meta.courier || 'Semua Kurir'],
    ['Status Cetak', meta.printFilterLabel || 'Semua Status Cetak'],
    ['Rentang Tanggal', (meta.dateFrom || meta.dateTo) ? `${meta.dateFrom || '...'} s/d ${meta.dateTo || '...'}` : 'Semua Tanggal'],
    ...(meta.search ? [['Pencarian', meta.search]] : []),
  ];
  for (const [label, value] of filterRows) {
    wsSummary.getCell(r, 1).value = label;
    wsSummary.getCell(r, 2).value = value;
    r += 1;
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = {
  MAX_EXPORT_ORDERS,
  ORDER_STATUS_LABELS,
  TAB_LABELS,
  SUB_TAB_LABELS,
  DETAIL_COLUMNS,
  PICKING_COLUMNS,
  resolveOrderItem,
  buildOrderExportData,
  buildOrderExportWorkbook,
  fileDateWib,
};

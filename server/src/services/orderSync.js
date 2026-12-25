import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import Order from '../models/Order.js';
import OrderSyncState from '../models/OrderSyncState.js';

const BULK_BATCH_SIZE = 500;
let syncInFlight;

export function normalizeOrderValue(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function headerIndex(row, matches) {
  let exact = 0;
  let partial = 0;
  row.eachCell({ includeEmpty: true }, (cell, column) => {
    const value = normalizeOrderValue(cellText(row, column));
    if (!value) return;
    const normalizedMatches = matches.map(normalizeOrderValue);
    if (normalizedMatches.includes(value)) exact = exact || column;
    else if (normalizedMatches.some(match => value.includes(match))) partial = partial || column;
  });
  return exact || partial;
}

function findHeader(worksheet) {
  for (let rowNumber = 1; rowNumber <= Math.min(worksheet.rowCount, 40); rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    const columns = {
      stt: headerIndex(row, ['stt']) || 2,
      customer: headerIndex(row, ['khachhang', '客户', '客戶', 'customer']) || 3,
      orderNo: headerIndex(row, ['汇鑫指令号', 'sochilenh']),
      po: headerIndex(row, ['冠军po', 'po']),
      style: headerIndex(row, ['型体号', 'hinh the', 'style']),
      itemCode: headerIndex(row, ['鞋底型号', 'sode']),
      quantity: headerIndex(row, ['订单数量双', 'sldonhang']),
      etd: headerIndex(row, ['交期etd', 'ngaygiao']),
      supplier: headerIndex(row, ['供应商', 'nhacungcap']),
      received: headerIndex(row, ['收货日期', 'ngaynhan']),
      receivedQty: headerIndex(row, ['入库数量双', 'soluongnhan']),
      shortage: headerIndex(row, ['欠数', 'sothieu']),
      materialIssuedDate: headerIndex(row, ['发料给成型部门日期', 'ngayphathoanchinh']),
      issuedQty: headerIndex(row, ['出库数量', 'slxuat']),
      stock: headerIndex(row, ['库存数量', 'tonkho']),
      note: headerIndex(row, ['备注', 'ghichu']),
    };
    if (columns.po && columns.style) return { rowNumber, columns };
  }
  throw new Error('Không tìm thấy hàng tiêu đề PO và Hình thể trong sheet 汇鑫底总进度表.');
}
function cellText(row, column) {
  if (!column) return '';

  const cell = row.getCell(column);
  // ExcelJS's `cell.text` can throw for merged cells whose master cell is blank.
  const value = cell.isMerged ? cell.master.value : cell.value;
  if (value == null) return '';
  const excelDateText = date => `${String(date.getUTCDate()).padStart(2, '0')}/${String(date.getUTCMonth() + 1).padStart(2, '0')}/${date.getUTCFullYear()}`;
  if (value instanceof Date) return excelDateText(value);
  if (typeof value === 'number' && /[dmy]/i.test(cell.numFmt || '')) {
    const excelDate = new Date(Date.UTC(1899, 11, 30) + value * 86400000);
    if (!Number.isNaN(excelDate.getTime())) return excelDateText(excelDate);
  }
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) return value.richText.map(part => part.text || '').join('').trim();
    if ('result' in value) return String(value.result ?? '').trim();
    if ('text' in value) return String(value.text ?? '').trim();
    return '';
  }
  return String(value).trim();
}

async function parseWorkbook(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const worksheet = workbook.getWorksheet('汇鑫底总进度表');
  if (!worksheet) throw new Error('Không tìm thấy sheet 汇鑫底总进度表 trong file Excel.');

  const { rowNumber: headerRowNumber, columns } = findHeader(worksheet);
  const orders = [];
  for (let rowNumber = headerRowNumber + 1; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    const order = {
      rowNumber,
      stt: cellText(row, columns.stt),
      customer: cellText(row, columns.customer),
      orderNo: cellText(row, columns.orderNo),
      po: cellText(row, columns.po),
      style: cellText(row, columns.style),
      itemCode: cellText(row, columns.itemCode),
      quantity: cellText(row, columns.quantity),
      etd: cellText(row, columns.etd),
      supplier: cellText(row, columns.supplier),
      received: cellText(row, columns.received),
      receivedQty: cellText(row, columns.receivedQty),
      shortage: cellText(row, columns.shortage),
      materialIssuedDate: cellText(row, columns.materialIssuedDate),
      issuedQty: cellText(row, columns.issuedQty),
      stock: cellText(row, columns.stock),
      note: cellText(row, columns.note),
    };
    if (!order.po && !order.style && !order.orderNo) continue;
    order.normalizedPo = normalizeOrderValue(order.po);
    order.normalizedStyle = normalizeOrderValue(order.style);
    orders.push(order);
  }
  if (!orders.length) throw new Error('The first worksheet contains no order rows.');
  return orders;
}

function publicStatus(state) {
  return {
    enabled: Boolean(state?.enabled),
    syncedAt: state?.syncedAt || null,
    lastCheckedAt: state?.lastCheckedAt || null,
    rowCount: state?.rowCount || 0,
    sourceFileName: state?.sourceFileName || '',
    sourceModifiedTime: state?.sourceModifiedTime || null,
    lastError: state?.lastError || '',
  };
}

export async function getOrderSyncStatus() {
  return publicStatus(await OrderSyncState.findById('orders').lean());
}

export async function beginOrderSync(fileName) {
  const version = randomUUID();
  const current = await OrderSyncState.findById('orders').lean();
  if (current?.pendingVersion) {
    await Order.deleteMany({ syncVersion: current.pendingVersion });
  }
  await OrderSyncState.findByIdAndUpdate('orders', {
    $set: { pendingVersion: version, pendingFileName: fileName },
    $setOnInsert: { enabled: false },
  }, { upsert: true });
  return { version };
}

export async function appendOrderSyncBatch(version, orders) {
  const state = await OrderSyncState.findById('orders').select('pendingVersion pendingFileName').lean();
  if (!state || state.pendingVersion !== version) {
    const error = new Error('Phiên đồng bộ đã hết hạn. Vui lòng chọn file và thử lại.');
    error.status = 409;
    throw error;
  }
  if (!Array.isArray(orders) || !orders.length || orders.length > 250) {
    const error = new Error('Mỗi lô đồng bộ phải có từ 1 đến 250 dòng.');
    error.status = 400;
    throw error;
  }
  const operations = orders.map(order => ({
    updateOne: {
      filter: { syncVersion: version, rowNumber: order.rowNumber },
      update: { $set: { ...order, syncVersion: version, sourceFileId: state.pendingFileName } },
      upsert: true,
    },
  }));
  await Order.bulkWrite(operations, { ordered: true });
  return { saved: orders.length };
}

export async function finishOrderSync(version, rowCount) {
  const state = await OrderSyncState.findById('orders').select('pendingVersion pendingFileName').lean();
  if (!state || state.pendingVersion !== version) {
    const error = new Error('Phiên đồng bộ đã hết hạn. Vui lòng chọn file và thử lại.');
    error.status = 409;
    throw error;
  }
  const savedCount = await Order.countDocuments({ syncVersion: version });
  if (!Number.isInteger(rowCount) || savedCount !== rowCount || rowCount < 1) {
    const error = new Error(`Dữ liệu gửi lên chưa đủ (${savedCount}/${rowCount || 0} dòng). Hãy đồng bộ lại file.`);
    error.status = 400;
    throw error;
  }
  const result = await OrderSyncState.findByIdAndUpdate('orders', {
    $set: {
      activeVersion: version,
      sourceFileId: state.pendingFileName,
      sourceFileName: state.pendingFileName,
      sourceModifiedTime: '',
      syncedAt: new Date(),
      lastCheckedAt: new Date(),
      rowCount,
      lastError: '',
      pendingVersion: '',
      pendingFileName: '',
    },
  }, { new: true }).lean();
  await Order.deleteMany({ syncVersion: { $nin: [version] } });
  return publicStatus(result);
}

async function saveOrders(orders, fileName) {
  try {
    const version = randomUUID();
    for (let offset = 0; offset < orders.length; offset += BULK_BATCH_SIZE) {
      const operations = orders.slice(offset, offset + BULK_BATCH_SIZE).map(order => ({
        updateOne: {
          filter: { syncVersion: version, rowNumber: order.rowNumber },
          update: { $set: { ...order, syncVersion: version, sourceFileId: fileName } },
          upsert: true,
        },
      }));
      await Order.bulkWrite(operations, { ordered: true });
    }

    const state = await OrderSyncState.findByIdAndUpdate('orders', {
      $set: {
        activeVersion: version,
        sourceFileId: fileName,
        sourceFileName: fileName,
        sourceModifiedTime: '',
        syncedAt: new Date(),
        lastCheckedAt: new Date(),
        rowCount: orders.length,
        lastError: '',
      },
      $setOnInsert: { enabled: false },
    }, { new: true, upsert: true }).lean();
    await Order.deleteMany({ syncVersion: { $ne: version } });
    return publicStatus(state);
  } catch (error) {
    await OrderSyncState.findByIdAndUpdate('orders', {
      $set: { lastCheckedAt: new Date(), lastError: error.message },
      $setOnInsert: { enabled: false },
    }, { upsert: true });
    throw error;
  }
}

export function syncUploadedOrders(buffer, fileName) {
  if (!syncInFlight) {
    syncInFlight = parseWorkbook(buffer)
      .then(orders => saveOrders(orders, fileName))
      .finally(() => { syncInFlight = null; });
  }
  return syncInFlight;
}

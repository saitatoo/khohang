import { Router } from 'express';
import express from 'express';
import Order from '../models/Order.js';
import OrderSyncState from '../models/OrderSyncState.js';
import { requireAdmin, requireAuth } from '../middleware/requireAuth.js';
import { appendOrderSyncBatch, beginOrderSync, finishOrderSync, getOrderSyncStatus, normalizeOrderValue, syncUploadedOrders } from '../services/orderSync.js';

const router = Router();

router.get('/sync/status', requireAuth, requireAdmin, async (_req, res, next) => {
  try {
    res.json(await getOrderSyncStatus());
  } catch (error) {
    next(error);
  }
});

router.post('/sync/start', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const fileName = String(req.body?.fileName || 'orders.xlsx');
    if (!fileName.toLowerCase().endsWith('.xlsx')) {
      return res.status(400).json({ message: 'Chỉ hỗ trợ file Excel .xlsx.' });
    }
    res.json(await beginOrderSync(fileName));
  } catch (error) {
    next(error);
  }
});

router.post('/sync/batch', requireAuth, requireAdmin, express.json({ limit: '1mb' }), async (req, res, next) => {
  try {
    res.json(await appendOrderSyncBatch(String(req.body?.version || ''), req.body?.orders));
  } catch (error) {
    next(error);
  }
});

router.post('/sync/finish', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    res.json(await finishOrderSync(String(req.body?.version || ''), Number(req.body?.rowCount)));
  } catch (error) {
    next(error);
  }
});

router.post('/sync/upload', requireAuth, requireAdmin, express.raw({ type: 'application/octet-stream', limit: '20mb' }), async (req, res, next) => {
  try {
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      return res.status(400).json({ message: 'Vui lòng chọn file Excel .xlsx để đồng bộ.' });
    }
    const fileName = decodeURIComponent(req.get('x-file-name') || 'orders.xlsx');
    if (!fileName.toLowerCase().endsWith('.xlsx')) {
      return res.status(400).json({ message: 'Chỉ hỗ trợ file Excel .xlsx.' });
    }
    res.json(await syncUploadedOrders(req.body, fileName));
  } catch (error) {
    next(error);
  }
});

router.get('/warehouse-zero-orders', requireAuth, async (_req, res, next) => {
  try {
    const state = await OrderSyncState.findById('orders').lean();
    if (!state?.activeVersion) return res.json({ orders: [] });
    const zeroValue = /^[+-]?0+(?:[.,]0+)?$/;
    const orders = await Order.find({
      syncVersion: state.activeVersion,
      stock: zeroValue,
      shortage: zeroValue,
    }).select('normalizedPo normalizedStyle').lean();
    res.json({ orders: orders.map(({ normalizedPo, normalizedStyle }) => ({ po: normalizedPo, style: normalizedStyle })) });
  } catch (error) {
    next(error);
  }
});

router.get('/', requireAuth, async (req, res, next) => {
  try {
    const style = normalizeOrderValue(req.query.style);
    const po = normalizeOrderValue(req.query.po);
    const stockOnly = req.query.stockOnly === 'true';
    const customer = String(req.query.customer || '').trim().toUpperCase();
    const allowedCustomers = ['DC', 'HE', 'SK', 'CA', 'SW'];
    if (customer && !allowedCustomers.includes(customer)) {
      return res.status(400).json({ message: 'Khách hàng không hợp lệ.' });
    }
    if (!style && !po && !stockOnly && !customer) return res.status(400).json({ message: 'Nhập Hình thể, PO hoặc chọn bộ lọc để tra cứu.' });

    const state = await OrderSyncState.findById('orders').lean();
    if (!state?.activeVersion) {
      return res.status(503).json({ message: 'Chưa có dữ liệu đơn hàng. Quản trị viên cần tải file Excel lên để đồng bộ.' });
    }

    const conditions = [{ syncVersion: state.activeVersion }];
    if (style) conditions.push({ normalizedStyle: { $regex: style } });
    if (po) conditions.push({ normalizedPo: { $regex: po } });
    if (customer) conditions.push({ customer: new RegExp(`^${customer}$`, 'i') });
    const orderQuery = Order.find({ $and: conditions }).sort({ rowNumber: 1 });
    const matches = stockOnly ? await orderQuery.lean() : await orderQuery.limit(500).lean();
    const orders = (stockOnly
      ? matches.filter(order => {
        const stock = Number(String(order.stock ?? '').replace(/[\s,]/g, ''));
        return Number.isFinite(stock) && stock > 0;
      })
      : matches).slice(0, 500);
    res.json({
      orders: orders.map(({ _id, syncVersion, normalizedPo, normalizedStyle, sourceFileId, ...order }) => ({ ...order, id: `${order.rowNumber}-${order.po}-${order.style}` })),
      source: { name: state.sourceFileName, modifiedTime: state.sourceModifiedTime, syncedAt: state.syncedAt },
    });
  } catch (error) {
    next(error);
  }
});

export default router;

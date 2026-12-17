import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import express from 'express';
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import StyleImage from '../models/StyleImage.js';
import Order from '../models/Order.js';
import OrderSyncState from '../models/OrderSyncState.js';
import { requireAdmin, requireAuth, requireStyleImageViewer } from '../middleware/requireAuth.js';

const router = Router();
router.use(requireAuth);

function r2PublicBaseUrl() {
  return String(process.env.R2_PUBLIC_BASE_URL || 'https://pub-34ee6f55f7214f738c11075cd20d963d.r2.dev').trim().replace(/\/$/, '');
}

function r2Config() {
  const accountId = String(process.env.R2_ACCOUNT_ID || '').trim();
  const accessKeyId = String(process.env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const bucket = String(process.env.R2_BUCKET_NAME || '').trim();
  const publicBaseUrl = r2PublicBaseUrl();
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !publicBaseUrl) return null;
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });
  return { client, bucket, publicBaseUrl };
}

function normalizeStyle(value) {
  return String(value || '').trim().toUpperCase();
}

function decodeHeader(value) {
  try { return decodeURIComponent(String(value || '')); } catch { return ''; }
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function galleryPayload(style) {
  const selected = await StyleImage.findOne({ style }).lean();
  const gallery = selected?.syncedWith
    ? await StyleImage.findOne({ style: selected.syncedWith }).lean() || selected
    : selected;
  const sharedStyles = gallery
    ? await StyleImage.find({ $or: [{ style: gallery.style }, { syncedWith: gallery.style }] }).select('style').lean()
    : [];
  return {
    id: gallery ? String(gallery._id) : '',
    style,
    color: gallery?.color || '',
    images: (gallery?.images || []).slice().sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt)).map(image => ({
      id: String(image._id),
      filename: image.filename,
      url: image.url,
      uploadedAt: image.uploadedAt,
    })),
    sharedStyles: sharedStyles.map(item => item.style).filter(item => item !== style).sort(),
  };
}

async function addImageToGallery({ style, color, imageId, filename, url, uploadedBy }) {
  const selected = await StyleImage.findOne({ style }).lean();
  const rootStyle = selected?.syncedWith || style;
  const existing = await StyleImage.findOne({ style: rootStyle }).select('images.imageId').lean();
  if (existing?.images?.some(image => image.imageId === imageId)) return galleryPayload(style);
  const update = {
    $setOnInsert: { style: rootStyle },
    $push: { images: { imageId, filename, url, uploadedBy, uploadedAt: new Date() } },
  };
  if (color) update.$set = { color };
  let gallery;
  try {
    gallery = await StyleImage.findOneAndUpdate({ style: rootStyle }, update, { new: true, upsert: true, runValidators: true }).lean();
  } catch (error) {
    if (error.code !== 11000) throw error;
    gallery = await StyleImage.findOneAndUpdate({ style: rootStyle }, update, { new: true, runValidators: true }).lean();
  }
  if (!gallery) throw new Error('Không lưu được ảnh vào hình thể.');
  return galleryPayload(style);
}

router.get('/styles', requireStyleImageViewer, async (_req, res, next) => {
  try {
    const state = await OrderSyncState.findById('orders').lean();
    const [orderStyles, imageStyles] = await Promise.all([
      state?.activeVersion ? Order.distinct('normalizedStyle', { syncVersion: state.activeVersion, normalizedStyle: { $ne: '' } }) : [],
      StyleImage.distinct('style'),
    ]);
    res.json([...new Set([...orderStyles, ...imageStyles].map(normalizeStyle).filter(Boolean))].sort());
  } catch (error) {
    next(error);
  }
});

router.get('/color-matches', requireStyleImageViewer, async (req, res, next) => {
  try {
    const color = String(req.query.color || '').trim();
    const style = normalizeStyle(req.query.style);
    if (!color) return res.json([]);
    const roots = await StyleImage.find({ color: new RegExp(`^${escapeRegex(color)}$`, 'i'), syncedWith: { $in: ['', null] } }).select('style color images').lean();
    const matches = [];
    for (const root of roots) {
      const styles = await StyleImage.find({ $or: [{ style: root.style }, { syncedWith: root.style }] }).select('style').lean();
      const names = [...new Set(styles.map(item => item.style))].sort();
      if (names.includes(style)) continue;
      matches.push({ style: root.style, color: root.color, styles: names, imageCount: root.images?.length || 0 });
    }
    res.json(matches);
  } catch (error) {
    next(error);
  }
});

router.put('/color', requireAdmin, async (req, res, next) => {
  try {
    const style = normalizeStyle(req.body?.style);
    const color = String(req.body?.color || '').trim();
    if (!style || style.length > 80) return res.status(400).json({ message: 'Hình thể cần có từ 1 đến 80 ký tự.' });
    if (color.length > 120) return res.status(400).json({ message: 'Màu sắc không được vượt quá 120 ký tự.' });
    const selected = await StyleImage.findOne({ style }).lean();
    const rootStyle = selected?.syncedWith || style;
    await StyleImage.findOneAndUpdate(
      { style: rootStyle },
      { $setOnInsert: { style: rootStyle }, $set: { color } },
      { upsert: true, new: true, runValidators: true },
    );
    if (rootStyle !== style) await StyleImage.updateOne({ style }, { $set: { color } });
    res.json(await galleryPayload(style));
  } catch (error) {
    next(error);
  }
});

router.put('/sync', requireAdmin, async (req, res, next) => {
  try {
    const style = normalizeStyle(req.body?.style);
    const targetStyle = normalizeStyle(req.body?.targetStyle);
    if (!style || !targetStyle || style.length > 80 || targetStyle.length > 80 || style === targetStyle) {
      return res.status(400).json({ message: 'Hình thể cần đồng bộ không hợp lệ.' });
    }
    const target = await StyleImage.findOne({ style: targetStyle }).lean();
    if (!target) return res.status(404).json({ message: 'Không tìm thấy hình thể dùng làm mẫu màu đế.' });
    const targetRootStyle = target.syncedWith || target.style;
    const targetRoot = await StyleImage.findOne({ style: targetRootStyle }).lean();
    if (!targetRoot?.color) return res.status(400).json({ message: 'Hình thể mẫu chưa có nội dung màu sắc để đồng bộ.' });

    const source = await StyleImage.findOne({ style }).lean();
    const sourceRootStyle = source?.syncedWith || style;
    if (sourceRootStyle !== targetRootStyle) {
      const sourceRoot = await StyleImage.findOne({ style: sourceRootStyle }).lean();
      if (sourceRoot?.images?.length) {
        await StyleImage.updateOne({ style: targetRootStyle }, { $push: { images: { $each: sourceRoot.images } } });
      }
      await StyleImage.updateMany(
        { $or: [{ style: sourceRootStyle }, { syncedWith: sourceRootStyle }] },
        { $set: { syncedWith: targetRootStyle, color: targetRoot.color, images: [] } },
      );
      if (!source) {
        await StyleImage.updateOne(
          { style },
          { $setOnInsert: { style, syncedWith: targetRootStyle, color: targetRoot.color, images: [] } },
          { upsert: true },
        );
      }
    }
    res.json(await galleryPayload(style));
  } catch (error) {
    next(error);
  }
});

router.get('/', requireStyleImageViewer, async (req, res, next) => {
  try {
    const style = normalizeStyle(req.query.style);
    if (!style) return res.status(400).json({ message: 'Nhập hình thể để xem ảnh.' });
    res.json(await galleryPayload(style));
  } catch (error) {
    next(error);
  }
});

router.post('/attach-url', requireAdmin, async (req, res, next) => {
  try {
    const style = normalizeStyle(req.body?.style);
    const color = String(req.body?.color || '').trim();
    const rawPath = String(req.body?.path || '').trim();
    if (!style || style.length > 80) return res.status(400).json({ message: 'Hình thể cần có từ 1 đến 80 ký tự.' });
    if (color.length > 120) return res.status(400).json({ message: 'Màu sắc không được vượt quá 120 ký tự.' });
    if (!rawPath) return res.status(400).json({ message: 'Dán đường dẫn ảnh R2 vào trước.' });

    const publicBase = new URL(r2PublicBaseUrl());
    let key;
    try {
      if (/^https?:\/\//i.test(rawPath)) {
        const parsed = new URL(rawPath);
        if (parsed.protocol !== 'https:' || parsed.origin !== publicBase.origin) throw new Error('URL phải thuộc bucket R2 đang cấu hình.');
        const basePath = publicBase.pathname.replace(/\/$/, '');
        if (!parsed.pathname.startsWith(`${basePath}/`)) throw new Error('Đường dẫn ảnh không thuộc bucket R2 đang cấu hình.');
        key = decodeURIComponent(parsed.pathname.slice(basePath.length + 1));
      } else {
        key = decodeURIComponent(rawPath.replace(/^\/+/, '').split(/[?#]/, 1)[0]);
      }
    } catch (error) {
      return res.status(400).json({ message: error.message || 'Đường dẫn ảnh không hợp lệ.' });
    }
    if (!key.startsWith('style-images/') || key.includes('..') || key.includes('\\') || /[\u0000-\u001f]/.test(key)) {
      return res.status(400).json({ message: 'Chỉ nhận đường dẫn ảnh trong thư mục style-images/ của bucket R2.' });
    }
    const url = `${publicBase.origin}${publicBase.pathname.replace(/\/$/, '')}/${key.split('/').map(encodeURIComponent).join('/')}`;
    const head = await fetch(url, { method: 'HEAD', redirect: 'error' });
    if (!head.ok) return res.status(404).json({ message: 'Không tìm thấy ảnh ở đường dẫn R2 này.' });
    if (!(head.headers.get('content-type') || '').toLowerCase().startsWith('image/')) {
      return res.status(400).json({ message: 'Đường dẫn này không trỏ đến tệp ảnh.' });
    }
    const filename = decodeHeader(key.split('/').pop()) || 'Ảnh';
    const gallery = await addImageToGallery({ style, color, imageId: key, filename, url, uploadedBy: req.auth.sub });
    res.status(201).json(gallery);
  } catch (error) {
    next(error);
  }
});

router.post('/upload', requireAdmin, express.raw({ type: 'application/octet-stream', limit: '10mb' }), async (req, res, next) => {
  let config;
  let key;
  try {
    const style = normalizeStyle(decodeHeader(req.get('x-style')));
    const color = decodeHeader(req.get('x-color')).trim();
    const filename = decodeHeader(req.get('x-file-name')).trim().slice(0, 255);
    const contentType = String(req.get('x-image-type') || '').toLowerCase();
    const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/heic': 'heic', 'image/heif': 'heif' };
    if (!style || style.length > 80) return res.status(400).json({ message: 'Hình thể cần có từ 1 đến 80 ký tự.' });
    if (color.length > 120) return res.status(400).json({ message: 'Màu sắc không được vượt quá 120 ký tự.' });
    if (!req.body?.length) return res.status(400).json({ message: 'Vui lòng chọn ảnh từ máy.' });
    if (!extensions[contentType]) return res.status(400).json({ message: 'Định dạng ảnh chưa được hỗ trợ.' });

    config = r2Config();
    if (!config) return res.status(503).json({ message: 'Chưa cấu hình R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY và R2_BUCKET_NAME trên server.' });
    const styleFolder = style.replace(/[^a-z0-9_-]+/gi, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'style';
    key = `style-images/${styleFolder}/${randomUUID()}.${extensions[contentType]}`;
    await config.client.send(new PutObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Body: req.body,
      ContentType: contentType,
      CacheControl: 'public, max-age=31536000, immutable',
    }));

    const url = `${config.publicBaseUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
    try {
      const gallery = await addImageToGallery({ style, color, imageId: key, filename, url, uploadedBy: req.auth.sub });
      return res.status(201).json(gallery);
    } catch (error) {
      await config.client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key })).catch(() => {});
      throw error;
    }
  } catch (error) {
    next(error);
  } finally {
    config?.client.destroy();
  }
});

export default router;

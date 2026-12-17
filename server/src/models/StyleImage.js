import mongoose from 'mongoose';

const styleImageItemSchema = new mongoose.Schema({
  imageId: { type: String, required: true },
  filename: { type: String, default: '', maxlength: 255 },
  url: { type: String, required: true },
  uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  uploadedAt: { type: Date, default: Date.now },
});

const styleImageSchema = new mongoose.Schema({
  style: { type: String, required: true, trim: true, uppercase: true, maxlength: 80, unique: true },
  color: { type: String, default: '', trim: true, maxlength: 120 },
  syncedWith: { type: String, default: '', trim: true, uppercase: true, index: true },
  images: { type: [styleImageItemSchema], default: [] },
}, { timestamps: true });

export default mongoose.model('StyleImage', styleImageSchema, 'styleimagegalleries');

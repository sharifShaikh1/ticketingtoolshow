const mongoose = require('mongoose');

const noticeSchema = new mongoose.Schema({
  title: { type: String, required: true },
  body: { type: String, required: true },
  type: { type: String, enum: ['info','important','urgent'], default: 'info' },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company' },
  authorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  isActive: { type: Boolean, default: true },
  publishAt: { type: Date, default: Date.now },
  expireAt: { type: Date }
  ,attachments: [{
    originalKey: { type: String },
    thumbnailKey: { type: String },
    filename: { type: String },
    mimeType: { type: String },
    size: { type: Number }
  }]
}, { timestamps: true });

noticeSchema.index({ publishAt: -1 });

module.exports = mongoose.model('Notice', noticeSchema);

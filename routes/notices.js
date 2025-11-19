const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/authMiddleware');
const { authorizeRoles } = require('../middleware/roleMiddleware');
const Notice = require('../models/Notice');
const fs = require('fs');
const upload = require('../middleware/multer-config');
const { uploadToS3, getFileStreamFromS3 } = require('../s3');
const mongoose = require('mongoose');

// GET notices for feed (public for authenticated users)
// Query: ?limit=5
router.get('/', authMiddleware, async (req, res) => {
  try {
    const limit = Math.min(50, Number(req.query.limit) || 5);
    const now = new Date();
    const query = { isActive: true, $or: [ { publishAt: { $lte: now } }, { publishAt: { $exists: false }} ] };
    // If companyId present on user, only return company-specific and global (companyId: null)
    if (req.user && req.user.companyId) {
      query.$or = [ { companyId: null }, { companyId: mongoose.Types.ObjectId(req.user.companyId) } ];
    }
    const notices = await Notice.find(query).sort({ publishAt: -1 }).limit(limit).lean();
    res.json({ notices });
  } catch (err) {
    console.error('Failed to fetch notices:', err);
    res.status(500).json({ message: 'Failed to fetch notices.' });
  }
});

// POST create a notice (admin only)
// Allow attachments via multipart/form-data on notice creation
router.post('/', authMiddleware, authorizeRoles('Admin', 'NetCovet Manager'), upload.array('attachments', 5), upload.validateUploadedFiles, async (req, res) => {
  try {
    const { title, body, type, companyId, publishAt, expireAt } = req.body;
    const notice = new Notice({ title, body, type: type || 'info', companyId: companyId || null, authorId: req.user._id, publishAt: publishAt || new Date(), expireAt });

    // Process attachments if uploaded
    const files = req.files || [];
    if (files.length > 0) {
      notice.attachments = [];
      for (const f of files) {
        const filePath = f.path;
        const stats = fs.statSync(filePath);
        const buffer = fs.readFileSync(filePath);
        const base64 = buffer.toString('base64');
        let uploadResult;
        try {
          uploadResult = await uploadToS3(base64, f.mimetype);
        } catch (err) {
          // cleanup temp file on failure
          try { fs.unlinkSync(filePath); } catch (e) {}
          throw err;
        }
        // cleanup temp file after success
        try { fs.unlinkSync(filePath); } catch (e) {}

        notice.attachments.push({
          originalKey: uploadResult.originalKey,
          thumbnailKey: uploadResult.thumbnailKey || null,
          filename: upload.sanitizeFileName ? upload.sanitizeFileName(f.originalname) : f.originalname,
          mimeType: uploadResult.fileType || f.mimetype,
          size: stats.size
        });
      }
    }
    await notice.save();
    // Emit socket event so mobile apps get immediate update
    const io = req.app.get('io');
    if (io) {
      io.emit('notice_created', { notice });
    }
    res.json({ message: 'Notice created', notice });
  } catch (err) {
    console.error('Failed to create notice:', err);
    res.status(500).json({ message: 'Failed to create notice.' });
  }
});

// Stream an attachment for a notice by key. Validates that the key belongs to the notice
router.get('/:noticeId/attachments/:key', authMiddleware, async (req, res) => {
  try {
    const { noticeId, key } = req.params;
    if (!noticeId || !mongoose.Types.ObjectId.isValid(noticeId)) return res.status(400).json({ message: 'Invalid notice id' });
    const notice = await Notice.findById(noticeId);
    if (!notice) return res.status(404).json({ message: 'Notice not found' });

    // Company-scoped access check: only company members or global
    if (notice.companyId) {
      const userCompany = req.user.companyId ? req.user.companyId.toString() : null;
      if (!userCompany || userCompany !== (notice.companyId.toString())) return res.status(403).json({ message: 'Forbidden' });
    }

    const found = (notice.attachments || []).find(a => a.originalKey === key || a.thumbnailKey === key);
    if (!found) return res.status(404).json({ message: 'Attachment not found for this notice' });

    const { stream, contentType } = await getFileStreamFromS3(key);
    res.setHeader('Content-Type', contentType);
    stream.pipe(res);
  } catch (err) {
    console.error('[notices.js attachments] ', err);
    res.status(500).json({ message: 'Failed to stream attachment' });
  }
});

module.exports = router;

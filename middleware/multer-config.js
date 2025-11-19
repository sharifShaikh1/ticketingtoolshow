const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { logSecurityEvent } = require('./securityMonitoring');
const os = require('os');

// Configuration - can be tuned via env vars
const MAX_UPLOAD_BYTES = parseInt(process.env.MAX_UPLOAD_BYTES || String(50 * 1024 * 1024), 10); // 50MB default
const ALLOWED_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.pdf'];

// Ensure upload temp directory exists
const UPLOAD_TMP_DIR = path.join(os.tmpdir(), 'field-engineer-uploads');
if (!fs.existsSync(UPLOAD_TMP_DIR)) {
  try { fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true }); } catch (e) { /* best effort */ }
}

// Simple filename sanitizer
function sanitizeFileName(name) {
  if (!name) return '';
  // Remove path components, null bytes, control chars
  let base = path.basename(name).replace(/\0/g, '');
  base = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (base.length > 120) base = base.slice(0, 120);
  return base;
}

// Magic-bytes detection for a few allowed types (JPEG, PNG, PDF, HEIC-ish)
function detectMimeFromBuffer(buffer) {
  if (!buffer || buffer.length < 4) return null;
  // PNG: 89 50 4E 47
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) return 'image/png';
  // JPEG: FF D8 FF
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return 'image/jpeg';
  // PDF: %PDF-
  if (buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46) return 'application/pdf';
  // HEIC/HEIF: 'ftyp' box contains 'heic'/'heix'/'hevc' etc. Search in first 256 bytes
  const head = buffer.slice(0, 256).toString('utf8');
  if (head.includes('ftypheic') || head.includes('ftypheif') || head.includes('ftypheix') || head.includes('ftyphevc')) return 'image/heic';
  return null;
}

// Storage: write to OS temp dir with safe sanitized filename
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_TMP_DIR),
  filename: (req, file, cb) => {
    const safe = sanitizeFileName(file.originalname) || `upload-${Date.now()}`;
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}-${safe}`;
    cb(null, unique);
  }
});

// Basic file filter based on extension and declared mimetype
const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    const err = new Error('File extension not allowed');
    // Attach original filename for auditing
    err.originalFilename = file.originalname;
    // Make this look like a Multer file error so the central handler maps to 400
    err.name = 'MulterError';
    err.code = 'LIMIT_FILE_EXTENSION';
    err.statusCode = 400;
    err.errorType = 'FILE_UPLOAD_ERROR';
    // Log security event for auditing
    try {
      logSecurityEvent({
        type: 'CLIENT_ERROR',
        errorType: 'FILE_UPLOAD_ERROR',
        message: err.message,
        statusCode: 400,
        path: '',
        method: '',
        ip: '',
        originalFilename: file.originalname,
        fieldName: file.fieldname,
        timestamp: new Date().toISOString()
      }).catch(() => {});
    } catch (e) {}
    return cb(err);
  }
  // Basic mimetype check (will be validated more robustly after multer stores the file)
  if (!file.mimetype || (!file.mimetype.startsWith('image/') && file.mimetype !== 'application/pdf' && !file.mimetype.includes('heic') )) {
    const err = new Error('File mimetype not allowed');
    err.originalFilename = file.originalname;
    err.name = 'MulterError';
    err.code = 'LIMIT_FILE_MIMETYPE';
    err.statusCode = 400;
    err.errorType = 'FILE_UPLOAD_ERROR';
    try {
      logSecurityEvent({
        type: 'CLIENT_ERROR',
        errorType: 'FILE_UPLOAD_ERROR',
        message: err.message,
        statusCode: 400,
        originalFilename: file.originalname,
        fieldName: file.fieldname,
        timestamp: new Date().toISOString()
      }).catch(() => {});
    } catch (e) {}
    return cb(err);
  }
  cb(null, true);
};

const upload = multer({
  storage: storage,
  fileFilter: fileFilter,
  limits: { fileSize: MAX_UPLOAD_BYTES }
});

// Post-upload validator middleware: checks magic bytes and size and removes invalid files
async function validateUploadedFiles(req, res, next) {
  try {
    const files = req.files || (req.file ? [req.file] : []);
    for (const f of files) {
      const filePath = f.path;
      let stats;
      try { stats = fs.statSync(filePath); } catch (e) { throw new Error('Uploaded file missing'); }
      if (stats.size > MAX_UPLOAD_BYTES) {
        // remove file
        try { fs.unlinkSync(filePath); } catch (e) { }
        return res.status(400).json({ message: 'File too large' });
      }
      const fd = fs.openSync(filePath, 'r');
      const header = Buffer.alloc(512);
      fs.readSync(fd, header, 0, 512, 0);
      fs.closeSync(fd);

      const detected = detectMimeFromBuffer(header);
      if (!detected) {
        try { fs.unlinkSync(filePath); } catch (e) { }
        // Log to security log with original filename
        try { logSecurityEvent({ type: 'CLIENT_ERROR', errorType: 'FILE_UPLOAD_ERROR', message: 'Could not validate uploaded file type', statusCode: 400, originalFilename: f.originalname, path: req.path, method: req.method, ip: req.ip, timestamp: new Date().toISOString() }).catch(() => {}); } catch (e) {}
        return res.status(400).json({ message: 'Could not validate uploaded file type' });
      }

      // map detected to extension
      const ext = path.extname(f.originalname).toLowerCase();
      if (detected === 'image/png' && ext !== '.png') {
        try { fs.unlinkSync(filePath); } catch (e) { }
        try { logSecurityEvent({ type: 'CLIENT_ERROR', errorType: 'FILE_UPLOAD_ERROR', message: 'File content does not match file extension', statusCode: 400, originalFilename: f.originalname, detected, path: req.path, method: req.method, ip: req.ip, timestamp: new Date().toISOString() }).catch(() => {}); } catch (e) {}
        return res.status(400).json({ message: 'File content does not match file extension' });
      }
      if (detected === 'image/jpeg' && !['.jpg', '.jpeg'].includes(ext)) {
        try { fs.unlinkSync(filePath); } catch (e) { }
        try { logSecurityEvent({ type: 'CLIENT_ERROR', errorType: 'FILE_UPLOAD_ERROR', message: 'File content does not match file extension', statusCode: 400, originalFilename: f.originalname, detected, path: req.path, method: req.method, ip: req.ip, timestamp: new Date().toISOString() }).catch(() => {}); } catch (e) {}
        return res.status(400).json({ message: 'File content does not match file extension' });
      }
      if (detected === 'application/pdf' && ext !== '.pdf') {
        try { fs.unlinkSync(filePath); } catch (e) { }
        try { logSecurityEvent({ type: 'CLIENT_ERROR', errorType: 'FILE_UPLOAD_ERROR', message: 'File content does not match file extension', statusCode: 400, originalFilename: f.originalname, detected, path: req.path, method: req.method, ip: req.ip, timestamp: new Date().toISOString() }).catch(() => {}); } catch (e) {}
        return res.status(400).json({ message: 'File content does not match file extension' });
      }
      // HEIC allowed only if extension indicates it (rare)
      if (detected === 'image/heic' && !ext.includes('heic') && !ext.includes('heif')) {
        try { fs.unlinkSync(filePath); } catch (e) { }
        try { logSecurityEvent({ type: 'CLIENT_ERROR', errorType: 'FILE_UPLOAD_ERROR', message: 'HEIC file content not allowed with this extension', statusCode: 400, originalFilename: f.originalname, detected, path: req.path, method: req.method, ip: req.ip, timestamp: new Date().toISOString() }).catch(() => {}); } catch (e) {}
        return res.status(400).json({ message: 'HEIC file content not allowed with this extension' });
      }
    }
    next();
  } catch (err) {
    console.error('Uploaded file validation error:', err.message || err);
    return res.status(400).json({ message: err.message || 'Invalid file upload' });
  }
}

// Attach helper functions to upload so existing imports continue to work
upload.sanitizeFileName = sanitizeFileName;
upload.validateUploadedFiles = validateUploadedFiles;
upload.detectMimeFromBuffer = detectMimeFromBuffer;

module.exports = upload;
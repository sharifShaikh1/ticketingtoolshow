const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const { verifySignature } = require('../utils/hmac');

// Only allow this endpoint when DEBUG_ALLOW_TOKEN_LOGGING=true
const DEBUG_ALLOWED = process.env.DEBUG_ALLOW_TOKEN_LOGGING === 'true';

function maskToken(token) {
  if (!token) return null;
  const len = token.length;
  if (len <= 8) return '****' + token.slice(-2);
  return '****' + token.slice(-6);
}

// POST /api/debug/log-token
// Body: { userId, token, note }
// Requires HMAC signature on request to avoid accidental calls; also requires that DEBUG_ALLOW_TOKEN_LOGGING env var is true.
router.post('/log-token', async (req, res) => {
  try {
    if (!DEBUG_ALLOWED) {
      return res.status(403).json({ message: 'Token logging disabled. Set DEBUG_ALLOW_TOKEN_LOGGING=true to enable.' });
    }

    const signature = req.header('x-signature');
    const timestamp = req.header('x-timestamp');
    const ok = verifySignature({ method: 'POST', path: '/api/debug/log-token', body: req.body, signature, timestamp });
    if (!ok) return res.status(403).json({ message: 'Invalid signature' });

    const { userId, token, note } = req.body || {};
    const requester = req.user && req.user._id ? req.user._id.toString() : 'anonymous';
    const remoteIp = req.ip || req.connection?.remoteAddress || 'unknown';

    const masked = maskToken(token || (req.headers.authorization || '').split(' ')[1] || null);
    const now = new Date().toISOString();
    const logLine = `${now} | user:${userId || requester} | requester:${requester} | ip:${remoteIp} | token:${masked} | note:${note || ''}\n`;

    // Ensure logs dir exists
    const logDir = path.join(__dirname, '..', 'logs');
    try { if (!fs.existsSync(logDir)) fs.mkdirSync(logDir); } catch (e) { /* ignore */ }
    const logFile = path.join(logDir, 'token-debug.log');
    fs.appendFileSync(logFile, logLine);

    console.log('[DEBUG][TOKEN] Saved masked token for user', userId || requester, 'to', logFile);
    return res.json({ message: 'Token logged (masked) to server-side debug file.' });
  } catch (err) {
    console.error('Error in debug/log-token:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// DEV ONLY: Log raw token — use with extreme caution
// Requirements:
// - DEBUG_ALLOW_TOKEN_LOGGING_RAW must be true
// - HMAC signature must be valid
// - Caller must be an Admin role
router.post('/log-token-raw', async (req, res) => {
  try {
    if (process.env.DEBUG_ALLOW_TOKEN_LOGGING_RAW !== 'true') {
      return res.status(403).json({ message: 'Raw token logging disabled. Set DEBUG_ALLOW_TOKEN_LOGGING_RAW=true to enable.' });
    }

    const signature = req.header('x-signature');
    const timestamp = req.header('x-timestamp');
    const ok = verifySignature({ method: 'POST', path: '/api/debug/log-token-raw', body: req.body, signature, timestamp });
    if (!ok) return res.status(403).json({ message: 'Invalid signature' });

    // Only Admins allowed to log raw tokens — this prevents exposure
    if (!req.user || !['Admin', 'NetCovet Manager'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only Admin users may log raw tokens.' });
    }

    const { userId, token, note } = req.body || {};
    const now = new Date().toISOString();
    const remoteIp = req.ip || req.connection?.remoteAddress || 'unknown';

    const logLine = `${now} | user:${userId || req.user._id} | requester:${req.user._id} | ip:${remoteIp} | token:${token} | note:${note || ''}\n`;
    const logDir = require('path').join(__dirname, '..', 'logs');
    try { if (!fs.existsSync(logDir)) fs.mkdirSync(logDir); } catch (e) {}
    const logFile = require('path').join(logDir, 'token-debug-raw.log');
    fs.appendFileSync(logFile, logLine);
    console.log('[DEBUG][TOKEN-RAW] Wrote raw token to', logFile);
    return res.json({ message: 'Raw token logged to server file.' });
  } catch (err) {
    console.error('Error in debug/log-token-raw:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;

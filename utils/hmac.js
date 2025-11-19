const crypto = require('crypto');

const HMAC_SECRET = process.env.HMAC_SECRET || process.env.MOBILE_HMAC_SECRET || '';

function computeSignature({ method = 'POST', path = '', body = {}, timestamp }) {
  const bodyString = body && Object.keys(body).length ? JSON.stringify(body) : '';
  const ts = String(timestamp || Date.now());
  const data = ts + method.toUpperCase() + path + bodyString;
  const hmac = crypto.createHmac('sha256', HMAC_SECRET);
  hmac.update(data);
  return hmac.digest('hex');
}

function verifySignature({ method = 'POST', path = '', body = {}, signature, timestamp, allowedSkewMs = 120000 }) {
  if (!signature || !timestamp) return false;
  const tsNum = Number(timestamp);
  if (Number.isNaN(tsNum)) return false;
  const now = Date.now();
  if (Math.abs(now - tsNum) > allowedSkewMs) return false;
  const expected = computeSignature({ method, path, body, timestamp });
  return expected === signature;
}

module.exports = { computeSignature, verifySignature };

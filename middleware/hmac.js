const crypto = require('crypto');

module.exports = function (req, res, next) {
    // Allow preflight requests
    if (req.method === 'OPTIONS') {
        return next();
    }

    const signature = req.headers['x-signature'];
    const timestampHeader = req.headers['x-timestamp'];

    // Paths that should be callable without HMAC signature (public auth pages)
    const PUBLIC_PATH_PREFIXES = [
        '/api/auth/login',
        '/api/auth/register',
        '/api/auth/forgot-password',
        '/api/auth/request-password-reset',
        '/api/auth/reset-password-page',
        '/api/auth/reset-password',
        '/api/auth/refresh-token'
    ];

    try {
        const original = (req.originalUrl || req.url || '').split('?')[0];
        if (PUBLIC_PATH_PREFIXES.some(p => original.startsWith(p))) {
            console.log(`[HMAC] Public auth path accessed: ${original} - skipping HMAC validation`);
            return next();
        }
    } catch (e) {
        // ignore and continue to normal validation
    }

    if (!signature || !timestampHeader) {
        console.log(`[HMAC] Missing signature or timestamp - signature: ${!!signature}, timestamp: ${!!timestampHeader}`);
        return res.status(401).json({ message: 'Missing signature or timestamp' });
    }

    const timestamp = parseInt(timestampHeader, 10);
    if (Number.isNaN(timestamp)) {
        console.log('[HMAC] Invalid timestamp header');
        return res.status(400).json({ message: 'Invalid timestamp' });
    }

    const now = Date.now();
    const timeDiff = Math.abs(now - timestamp);
    if (timeDiff > 5 * 60 * 1000) {
        console.log(`[HMAC] Request expired - time difference: ${timeDiff}ms`);
        return res.status(401).json({ message: 'Request expired' });
    }

    // For multipart requests (file uploads), use file buffer; otherwise use req.body
    let body = '';
    if (req.file) {
        // File upload: read the file buffer that multer has already created
        // For now, skip HMAC validation for file uploads since the file hasn't been buffered yet
        // HMAC will be validated based on empty body (same as if no body was sent)
        body = '';
        console.log(`[HMAC] File upload detected (${req.file.originalname}), using empty body for HMAC calculation`);
    } else if (req.body && Object.keys(req.body).length) {
        body = JSON.stringify(req.body);
    }
    
    const data = `${timestamp}${req.method}${req.originalUrl}${body}`;

    const expectedSignature = crypto
        .createHmac('sha256', process.env.HMAC_SECRET || '')
        .update(data)
        .digest('hex');

    if (signature !== expectedSignature) {
        console.log(`[HMAC] Invalid signature - received: ${signature}, expected: ${expectedSignature}, data: ${data}`);
        return res.status(403).json({ message: 'Invalid signature' });
    }

    console.log(`[HMAC] HMAC validation successful`);
    next();
};
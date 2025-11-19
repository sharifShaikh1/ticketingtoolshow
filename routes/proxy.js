const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const router = express.Router();
const { authMiddleware } = require('../middleware/authMiddleware');
const logger = require('../utils/logger');

// Whitelist of internal API prefixes that the proxy is allowed to forward to.
// Prevents open-proxy behavior. Add other internal API prefixes as needed.
const ALLOWED_PREFIXES = [
  '/api/auth',
  '/api/admin',
  '/api/serviceproviders',
  '/api/tickets',
  '/api/ticket',
  '/api/users',
  '/api/conversations',
  '/api/files',
  '/api/companies',
  '/api/dashboard',
  '/graphql',
  '/api/proxy',
  
];

// Public auth endpoints that must be callable from the browser without a JWT
const PUBLIC_PATHS = [
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/forgot-password',
  '/api/auth/request-password-reset',
  '/api/auth/refresh-token'
];

/**
 * Proxy endpoint: receives requests from the browser (no HMAC required),
 * verifies the caller via `authMiddleware`, signs the request server-side
 * with HMAC_SECRET and forwards it to the internal API. Returns the
 * upstream response to the client.
 *
 * Route: POST/GET/PUT/DELETE /api/proxy/*
 */
router.all('/*', async (req, res) => {
  try {
    // Build the target path by stripping the /api/proxy prefix
    const targetPath = req.originalUrl.replace(/^\/api\/proxy/, '') || '/';

    // Ensure the target path is allowed
    const isAllowed = ALLOWED_PREFIXES.some(prefix => targetPath.startsWith(prefix));
    if (!isAllowed) {
      logger.warn(`[PROXY] Attempt to proxy disallowed path: ${targetPath} by user ${req.user?.id || 'unknown'}`);
      return res.status(403).json({ message: 'Proxy to requested path is not allowed' });
    }

    // If the target path is not in the PUBLIC_PATHS list, require authentication
    const needsAuth = !PUBLIC_PATHS.some(p => targetPath.startsWith(p));
    if (needsAuth) {
      // Run authMiddleware and wait for it. If auth fails it will send a response.
      await new Promise((resolve) => authMiddleware(req, res, resolve));
      if (res.headersSent) return; // auth middleware already sent response (401/403)
    }

    // If server enforces a strict client key, ensure the incoming browser request
    // included the client key header. This prevents the proxy from being used to
    // bypass the client-key requirement. However, allow PUBLIC_PATHS to bypass
    // the client-key check so basic auth routes (login/forgot-password/refresh)
    // remain callable from browsers without the client key.
    const requireClientKey = String(process.env.REQUIRE_CLIENT_KEY || '').toLowerCase() === 'true';
    const incomingClientKey = req.headers['x-client-key'];
    const incomingAppKey = req.headers['x-app-key'];
    const isPublicPath = PUBLIC_PATHS.some(p => targetPath.startsWith(p));
    if (requireClientKey && !incomingClientKey && !incomingAppKey && !isPublicPath) {
      logger.warn(`[PROXY] Rejecting request because REQUIRE_CLIENT_KEY is set but client did not provide x-client-key or x-app-key`);
      return res.status(401).json({ message: 'Missing client key' });
    }

    const port = process.env.PORT || 8021;
    const internalBase = `http://127.0.0.1:${port}`;

    // Normalize the path and query so we don't accidentally duplicate query
    // parameters when forwarding (axios `url` + `params` caused duplicate
    // queries previously -> different string signed by HMAC and a mismatch).
    const [pathOnly] = targetPath.split('?');
    const queryString = Object.keys(req.query || {}).length ? new URLSearchParams(req.query).toString() : '';
    const pathWithQuery = queryString ? `${pathOnly}?${queryString}` : pathOnly;
    const targetUrl = `${internalBase}${pathWithQuery}`;

    console.log('[PROXY] targetPath:', targetPath);
    console.log('[PROXY] pathWithQuery:', pathWithQuery);
    console.log('[PROXY] Final targetUrl:', targetUrl);

    const timestamp = Date.now().toString();
    const bodyString = req.body && Object.keys(req.body).length ? JSON.stringify(req.body) : '';
    // Sign using the exact path+query we will forward so internal HMAC check
    // computes the same string (it uses req.originalUrl on the receiving side).
    const data = `${timestamp}${req.method}${pathWithQuery}${bodyString}`;
    const signature = crypto.createHmac('sha256', process.env.HMAC_SECRET || '')
      .update(data)
      .digest('hex');

    // Build headers to forward. Start with safe defaults and forward Authorization.
    // Also include an app key so internal appKeyMiddleware accepts the proxied request.
    const forwardHeaders = {
      'Content-Type': req.get('Content-Type') || 'application/json',
      'x-signature': signature,
      'x-timestamp': timestamp,
      // Preserve user Authorization if present - internal services may want it
      ...(req.headers.authorization ? { Authorization: req.headers.authorization } : {}),
      // Provide a server-side app key so appKeyMiddleware doesn't reject internal proxy calls.
      'x-app-key': process.env.APP_KEY_INTERNAL || process.env.APP_KEY_WEB || ''
    };

    // Forward client-provided client key if present (so backend can validate it)
    if (incomingClientKey) {
      forwardHeaders['x-client-key'] = incomingClientKey;
    } else if (incomingAppKey) {
      // If client provided the legacy x-app-key, forward it as well
      forwardHeaders['x-app-key'] = incomingAppKey;
    }

    // Forward the request to the internal API
      const axiosConfig = {
        url: targetUrl,
        method: req.method,
        headers: forwardHeaders,
        // We already encoded query string into targetUrl (pathWithQuery). Do NOT
        // set `params` here or axios will append them again which causes
        // duplication and breaks the HMAC signature check on the internal side.
        timeout: 30000,
        validateStatus: () => true, // we will forward upstream status as-is
        // allow streaming large multipart uploads
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        // Ask axios to return a stream so we can pipe binary responses
        responseType: 'stream',
      };

      // If this is a multipart/form-data upload, forward the raw request stream
      // so the internal multer/busboy can parse it. Using `req.body` here will
      // break multipart parsing because the body parser may have consumed or
      // transformed the stream already.
      const contentType = req.headers['content-type'] || '';
      const isMultipart = contentType.includes('multipart/form-data');
      if (isMultipart) {
        // Preserve incoming content-type and content-length headers
        axiosConfig.headers['Content-Type'] = req.headers['content-type'];
        if (req.headers['content-length']) axiosConfig.headers['Content-Length'] = req.headers['content-length'];
        // Stream the request through
        axiosConfig.data = req;
      } else {
        axiosConfig.data = req.body;
      }

    logger.info(`[PROXY] Forwarding ${req.method} ${targetPath} for user ${req.user?.id || 'unknown'}`);

    const upstream = await axios(axiosConfig);

    // Forward upstream status and body. Copy most safe headers from upstream
    // to the client response, including Content-Length and any custom X- headers.
    // Exclude hop-by-hop headers per RFC7230 section 6.1.
    const hopByHop = new Set([
      'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade', 'host'
    ]);

    const forwardable = {};
    try {
      Object.keys(upstream.headers || {}).forEach(h => {
        const lower = h.toLowerCase();
        if (hopByHop.has(lower)) return; // skip hop-by-hop
        // Only forward a reasonable set of headers to avoid leaking internal-only values.
        // We forward content-type, content-length, content-disposition, cache-control,
        // content-language and any header that starts with x-
        if (
          lower === 'content-type' ||
          lower === 'content-length' ||
          lower === 'content-disposition' ||
          lower === 'cache-control' ||
          lower === 'content-language' ||
          lower.startsWith('x-')
        ) {
          forwardable[h] = upstream.headers[h];
        }
      });
    } catch (e) {
      logger.debug('[PROXY] Error while copying upstream headers:', e?.message || e);
    }

    res.status(upstream.status).set(forwardable);

    if (upstream.data && typeof upstream.data.pipe === 'function') {
      // Stream response (binary or JSON). Pipe and attach error handlers so
      // a downstream error doesn't leave the request hanging.
      upstream.data.on('error', (err) => {
        logger.error('[PROXY] Upstream stream error:', err?.message || err);
        try { if (!res.headersSent) res.status(502); } catch (e) {}
        try { res.end(); } catch (e) {}
      });
      res.on('error', (err) => {
        logger.error('[PROXY] Response stream error while piping to client:', err?.message || err);
        try { upstream.data.destroy(); } catch (e) {}
      });
      return upstream.data.pipe(res);
    }

    // Fallback for non-stream responses (should be rare since responseType: 'stream')
    try {
      if (typeof upstream.data === 'string' || Buffer.isBuffer(upstream.data)) {
        return res.send(upstream.data);
      }
      return res.json(upstream.data);
    } catch (e) {
      logger.error('[PROXY] Error sending fallback response:', e?.message || e);
      return res.status(500).json({ message: 'Proxy serialization error' });
    }
  } catch (err) {
    logger.error('[PROXY] Error forwarding request:', err?.message || err);
    const status = err?.response?.status || 500;
    const data = err?.response?.data || { message: 'Proxy error' };
    res.status(status).json(data);
  }
});

module.exports = router;

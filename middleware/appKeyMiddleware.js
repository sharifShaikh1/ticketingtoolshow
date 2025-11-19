module.exports = function (req, res, next) {
  // small helper to create a request id for tracing
  const reqId = req.headers['x-request-id'] || (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8));
  const ip = req.ip || req.headers['x-forwarded-for'] || (req.connection && req.connection.remoteAddress) || 'unknown';
  const ua = req.headers['user-agent'] || 'unknown';
  const safeHeaders = {
    origin: req.headers.origin,
    referer: req.headers.referer,
    host: req.headers.host,
    'x-app-key': req.headers['x-app-key'],
    'x-client-key': req.headers['x-client-key'],
    'x-device-id': req.headers['x-device-id'],
    authorization: req.headers.authorization ? 'present' : 'missing',
    'user-agent': ua,
  };
  // Allow WebSocket connections to bypass this middleware
  if (req.headers.upgrade && req.headers.upgrade.toLowerCase() === 'websocket') {
    return next();
  }

  // Allow Elastic Beanstalk health checks to bypass this middleware
  if (req.headers['user-agent'] && req.headers['user-agent'].startsWith('ELB-HealthChecker')) {
    return next();
  }

  // Primary header historically used by clients
  const appKey = req.headers['x-app-key'];
  // New secondary client key header that can be enforced optionally
  const clientKey = req.headers['x-client-key'];
  // Paths that should be callable from the browser without app/client keys
  const PUBLIC_PATH_PREFIXES = [
    '/api/auth/login',
    '/api/auth/register',
    '/api/auth/forgot-password',
    '/api/auth/request-password-reset',
    '/api/auth/reset-password-page',
    '/api/auth/reset-password',
    '/api/auth/refresh-token',
    '/setup-password'
  ];

  // If the request targets a public auth path (password reset pages, login, etc.)
  // allow it through without requiring app/client keys. This is necessary for
  // email links opened from external apps (Gmail) that won't include our headers.
  try {
    const original = (req.originalUrl || req.url || '').split('?')[0];
    if (PUBLIC_PATH_PREFIXES.some(p => original.startsWith(p))) {
      console.log(`[APP KEY] Public auth path accessed: ${original} - bypassing appKey middleware`);
      return next();
    }
  } catch (e) {
    // ignore parsing errors and continue with normal checks
  }
  const allowedOrigins = [
    'http://localhost:5173',
    'http://192.168.1.241:5173',
    'https://main.d1dgj9d79u1r1i.amplifyapp.com',
    'https://app.netcovet.com',
    'https://192.168.0.101:5173'
  ];

  // Allow developer-defined admin panel URL (useful when testing on different machines)
  if (process.env.ADMIN_PANEL_URL) allowedOrigins.push(process.env.ADMIN_PANEL_URL);
  if (process.env.FRONTEND_URL) allowedOrigins.push(process.env.FRONTEND_URL);

  // Special handling for file routes - more permissive for authenticated requests
  if (req.originalUrl.startsWith('/api/files/')) {
    console.log(`[APP KEY] File route access: ${req.originalUrl} from origin: ${req.headers.origin}`);
    
    // If request has valid auth token, allow file access regardless of app key
    const authToken = req.cookies.access_token || 
                     (req.headers.authorization && req.headers.authorization.startsWith('Bearer ') 
                      ? req.headers.authorization.split(' ')[1] : null);
    
    if (authToken) {
      console.log(`[APP KEY] File route: Allowing authenticated request`);
      return next();
    }
  }

  // If a strict client key policy is enabled, require the clientKey (x-client-key)
  // or a valid x-app-key. Toggle with REQUIRE_CLIENT_KEY=true in env.
  const requireClientKey = String(process.env.REQUIRE_CLIENT_KEY || '').toLowerCase() === 'true';

  if (requireClientKey) {
    if (!clientKey && !appKey) {
      const origin = (req.headers.origin || '').replace(/\/$/, '');
      console.warn(`[APP KEY][${reqId}] Rejecting request - strict client key required but missing. origin: ${origin} ip:${ip} ua:${ua}`);
      console.warn(`[APP KEY][${reqId}] Request headers (safe subset): ${JSON.stringify(safeHeaders)}`);
      return res.status(401).json({ message: 'Missing client key', requestId: reqId });
    }
  } else {
    // Backward-compatible behavior: allow by origin when no app key is present
    if (!appKey) {
      const origin = (req.headers.origin || '').replace(/\/$/, '');
      if (allowedOrigins.includes(origin)) {
          console.log(`[APP KEY] Allowing origin: ${origin}`);
          return next();
        }
        console.warn(`[APP KEY][${reqId}] Rejecting request - no app key and origin not allowed: ${origin} ip:${ip} ua:${ua}`);
        console.warn(`[APP KEY][${reqId}] Request headers (safe subset): ${JSON.stringify(safeHeaders)}`);
        return res.status(401).json({ message: 'Missing app key', requestId: reqId });
    }
  }

  // Support multiple server-side valid keys (mobile, web, internal)
  const validKeys = [
    process.env.APP_KEY_MOBILE,
    process.env.APP_KEY_WEB,
    process.env.APP_KEY_INTERNAL,
    process.env.APP_KEY_STRICT
  ].filter(Boolean);

  // If clientKey header is present, validate against APP_KEY_STRICT (preferred)
  if (clientKey) {
    if (process.env.APP_KEY_STRICT && clientKey === process.env.APP_KEY_STRICT) {
      console.log(`[APP KEY] Valid client key accepted: ${clientKey}`);
      return next();
    }
    console.log(`[APP KEY] Invalid client key: ${clientKey}`);
    return res.status(403).json({ message: 'Invalid client key' });
  }

  // Otherwise validate x-app-key against known valid keys
  if (!validKeys.includes(appKey)) {
    console.log(`[APP KEY] Invalid app key: ${appKey}`);
    return res.status(403).json({ message: 'Invalid app key' });
  }

  console.log(`[APP KEY] Valid app key accepted: ${appKey}`);
  next();
};
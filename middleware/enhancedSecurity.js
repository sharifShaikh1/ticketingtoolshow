const helmet = require('helmet');
const mongoSanitize = require('express-mongo-sanitize');
const xss = require('xss-clean');
const slowDown = require('express-slow-down');

/**
 * Enhanced Helmet configuration with better security headers
 */
const enhancedHelmet = helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "https:", "http:"],
      scriptSrc: ["'self'"],
      connectSrc: ["'self'", "https:", "wss:", "ws:"],
      frameSrc: ["'none'"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      workerSrc: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false, // Disable for file uploads
  crossOriginResourcePolicy: { policy: "cross-origin" },
  dnsPrefetchControl: true,
  frameguard: { action: 'deny' },
  hidePoweredBy: true,
  hsts: {
    maxAge: 31536000, // 1 year
    includeSubDomains: true,
    preload: true
  },
  ieNoOpen: true,
  noSniff: true,
  originAgentCluster: true,
  permittedCrossDomainPolicies: false,
  referrerPolicy: { policy: "no-referrer" },
  xssFilter: true,
});

/**
 * MongoDB injection sanitization
 */
const mongoSanitization = mongoSanitize({
  replaceWith: '_',
  onSanitize: ({ req, key }) => {
    console.warn(`[SECURITY] Sanitized NoSQL injection attempt: ${key} from IP: ${req.ip} on ${req.originalUrl}`);
  }
});

/**
 * XSS protection and HTML sanitization
 */
const xssProtection = xss();

/**
 * Progressive delay for repeated requests
 */
const createSlowDown = (options = {}) => {
  return slowDown({
    windowMs: 15 * 60 * 1000, // 15 minutes
    delayAfter: 50, // Allow 50 requests per window without delay
    delayMs: (hits) => hits * 100, // Add 100ms delay per request after limit
    maxDelayMs: 5000, // Maximum delay of 5 seconds
    skipSuccessfulRequests: true,
    ...options
  });
};

/**
 * Request size validation middleware
 */
const requestSizeLimit = (req, res, next) => {
  const contentLength = parseInt(req.headers['content-length'] || '0');
  const maxSize = 50 * 1024 * 1024; // 50MB
  
  if (contentLength > maxSize) {
    console.warn(`[SECURITY] Request too large: ${contentLength} bytes from IP: ${req.ip}`);
    return res.status(413).json({ 
      message: 'Request too large',
      maxSize: '50MB'
    });
  }
  next();
};

/**
 * Suspicious request detection
 */
const suspiciousRequestDetection = (req, res, next) => {
  const userAgent = req.headers['user-agent'] || '';
  const ip = req.ip;
  
  // Detect common attack patterns
  const suspiciousPatterns = [
    /sqlmap/i,
    /nikto/i,
    /nessus/i,
    /burp/i,
    /acunetix/i,
    /netsparker/i,
    /w3af/i,
    /masscan/i,
    /nmap/i
  ];
  
  const isSuspicious = suspiciousPatterns.some(pattern => pattern.test(userAgent));
  
  if (isSuspicious) {
    console.warn(`[SECURITY] Suspicious user agent detected: ${userAgent} from IP: ${ip}`);
    // Don't block immediately, but log for monitoring
  }
  
  next();
};

/**
 * Header validation to prevent header injection
 */
const headerValidation = (req, res, next) => {
  const headers = req.headers;
  
  // Check for suspicious headers
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string' && (value.includes('\n') || value.includes('\r'))) {
      console.warn(`[SECURITY] Header injection attempt: ${key} from IP: ${req.ip}`);
      return res.status(400).json({ message: 'Invalid headers' });
    }
  }
  
  next();
};

module.exports = {
  enhancedHelmet,
  mongoSanitization,
  xssProtection,
  createSlowDown,
  requestSizeLimit,
  suspiciousRequestDetection,
  headerValidation
};
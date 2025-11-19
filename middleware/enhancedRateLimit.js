const rateLimit = require('express-rate-limit');

// Store for tracking failed attempts
const failedAttempts = new Map();

// Enhanced rate limiting with progressive delays
const createRateLimiter = (options = {}) => {
  const defaultOptions = {
    windowMs: 15 * 60 * 1000, // 15 minutes (FIXED: was 150)
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    ...options
  };

  return rateLimit({
    ...defaultOptions,
    keyGenerator: (req) => {
      // Use combination of IP and user agent for better tracking
      return `${req.ip}-${req.get('User-Agent')?.substring(0, 50) || 'unknown'}`;
    },
    handler: (req, res) => {
      const key = `${req.ip}-${req.get('User-Agent')?.substring(0, 50) || 'unknown'}`;
      const attempts = failedAttempts.get(key) || 0;
      failedAttempts.set(key, attempts + 1);
      
      console.warn(`[SECURITY] Rate limit exceeded for ${req.ip} on ${req.path}`);
      
      res.status(429).json({
        message: 'Too many requests. Please try again later.',
        retryAfter: Math.ceil(defaultOptions.windowMs / 1000)
      });
    },
    skip: (req) => {
      // Skip rate limiting for health checks
      return req.path === '/healthcheck';
    }
  });
};

// Specific rate limiters for different endpoints
const rateLimiters = {
  // Strict limits for authentication endpoints
  auth: createRateLimiter({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 5, // 5 attempts per window
    message: {
      message: 'Too many authentication attempts. Please try again in 15 minutes.',
    }
  }),
  
  // Medium limits for API endpoints
  api: createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 100,
    message: {
      message: 'Too many API requests. Please try again later.',
    }
  }),
  
  // Strict limits for file uploads
  upload: createRateLimiter({
    windowMs: 60 * 60 * 1000, // 1 hour
    max: 10, // 10 uploads per hour
    message: {
      message: 'Too many file uploads. Please try again in an hour.',
    }
  }),
  
  // Very strict for password reset
  passwordReset: createRateLimiter({
    windowMs: 60 * 60 * 1000, // 1 hour
    max: 3, // 3 attempts per hour
    message: {
      message: 'Too many password reset attempts. Please try again in an hour.',
    }
  }),
  
  // General rate limiting - increased for development
  general: createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 1000,  // Increased from 200 to allow more requests
    message: {
      message: 'Too many requests. Please slow down.',
    }
  })
};

// Cleanup function to prevent memory leaks
setInterval(() => {
  if (failedAttempts.size > 10000) {
    failedAttempts.clear();
    console.log('[SECURITY] Cleared rate limit tracking cache');
  }
}, 60 * 60 * 1000); // Clean every hour

module.exports = {
  rateLimiters,
  createRateLimiter
};
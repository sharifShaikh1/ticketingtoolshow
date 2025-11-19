const logger = require('../utils/logger');

/**
 * Request timing middleware
 * Logs request duration and details for performance monitoring
 */
const requestTimer = (req, res, next) => {
  const startTime = Date.now();
  
  // Capture original end function
  const originalEnd = res.end;
  
  // Override res.end to log when response is sent
  res.end = function(...args) {
    // Calculate duration
    const duration = Date.now() - startTime;
    
    // Get response size if available
    const contentLength = res.get('Content-Length') || 0;
    
    // Determine log level based on status code and duration
    let logLevel = 'info';
    if (res.statusCode >= 500) {
      logLevel = 'error';
    } else if (res.statusCode >= 400) {
      logLevel = 'warn';
    } else if (duration > 1000) {
      // Slow requests (>1s) are warnings
      logLevel = 'warn';
    }
    
    // Log the request
    logger[logLevel]('HTTP Request', {
      method: req.method,
      url: req.originalUrl || req.url,
      status: res.statusCode,
      duration: `${duration}ms`,
      durationMs: duration, // For numerical filtering
      contentLength: `${contentLength}B`,
      ip: req.ip,
      userAgent: req.get('user-agent')?.substring(0, 100),
      userId: req.user?.id || req.user?._id,
      userRole: req.user?.role,
    });
    
    // Call original end
    originalEnd.apply(res, args);
  };
  
  next();
};

/**
 * Performance monitoring - tracks slow endpoints
 */
const performanceMonitor = (req, res, next) => {
  const startTime = process.hrtime.bigint();
  
  // Add response time header BEFORE response is sent
  const oldWriteHead = res.writeHead;
  res.writeHead = function(statusCode, headers) {
    const endTime = process.hrtime.bigint();
    const durationNs = endTime - startTime;
    const durationMs = Number(durationNs / 1000000n); // Convert nanoseconds to milliseconds
    
    // Add custom header with duration for debugging (only in development)
    if (process.env.NODE_ENV !== 'production') {
      res.setHeader('X-Response-Time', `${durationMs}ms`);
    }
    
    // Log slow requests (>500ms) separately for monitoring
    if (durationMs > 500) {
      logger.warn('Slow Request Detected', {
        method: req.method,
        url: req.originalUrl || req.url,
        duration: `${durationMs}ms`,
        status: statusCode,
        threshold: '500ms',
      });
    }
    
    oldWriteHead.apply(res, arguments);
  };
  
  next();
};

module.exports = {
  requestTimer,
  performanceMonitor,
};

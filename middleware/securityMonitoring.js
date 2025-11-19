const fs = require('fs').promises;
const path = require('path');

// Security event logging
const logSecurityEvent = async (event) => {
  const logEntry = {
    timestamp: new Date().toISOString(),
    ...event
  };
  
  const logDir = path.join(__dirname, '../logs');
  const logFile = path.join(logDir, 'security.log');
  
  try {
    // Ensure log directory exists
    await fs.mkdir(logDir, { recursive: true });
    
    // Append to log file
    await fs.appendFile(logFile, JSON.stringify(logEntry) + '\n');
  } catch (error) {
    console.error('Failed to write security log:', error);
  }
};

// Failed login attempt tracking
const failedAttempts = new Map();

const trackFailedLogin = (ip, email) => {
  const key = `${ip}:${email}`;
  const attempts = failedAttempts.get(key) || 0;
  failedAttempts.set(key, attempts + 1);
  
  logSecurityEvent({
    type: 'FAILED_LOGIN',
    ip,
    email,
    attempts: attempts + 1
  });
  
  // Auto-cleanup old entries
  if (failedAttempts.size > 1000) {
    const oldestKey = failedAttempts.keys().next().value;
    failedAttempts.delete(oldestKey);
  }
};

const getFailedAttempts = (ip, email) => {
  const key = `${ip}:${email}`;
  return failedAttempts.get(key) || 0;
};

const clearFailedAttempts = (ip, email) => {
  const key = `${ip}:${email}`;
  failedAttempts.delete(key);
};

// Suspicious activity detection
const detectSuspiciousActivity = (req) => {
  const suspicious = [];
  const userAgent = req.get('user-agent') || '';
  const ip = req.ip;
  
  // Check for common attack tools
  const attackTools = [
    'sqlmap', 'nikto', 'nessus', 'burp', 'acunetix', 
    'netsparker', 'w3af', 'masscan', 'nmap', 'dirbuster'
  ];
  
  if (attackTools.some(tool => userAgent.toLowerCase().includes(tool))) {
    suspicious.push('ATTACK_TOOL_DETECTED');
  }
  
  // Check for SQL injection patterns in URL
  const sqlPatterns = [
    /union\s+select/i, /or\s+1\s*=\s*1/i, /drop\s+table/i,
    /insert\s+into/i, /delete\s+from/i, /update\s+.*set/i
  ];
  
  if (sqlPatterns.some(pattern => pattern.test(req.originalUrl))) {
    suspicious.push('SQL_INJECTION_ATTEMPT');
  }
  
  // Check for XSS patterns
  const xssPatterns = [
    /<script/i, /javascript:/i, /onload\s*=/i, /onclick\s*=/i
  ];
  
  const allParams = { ...req.query, ...req.body };
  const paramString = JSON.stringify(allParams);
  
  if (xssPatterns.some(pattern => pattern.test(paramString))) {
    suspicious.push('XSS_ATTEMPT');
  }
  
  // Log suspicious activities
  if (suspicious.length > 0) {
    logSecurityEvent({
      type: 'SUSPICIOUS_ACTIVITY',
      ip,
      userAgent,
      url: req.originalUrl,
      method: req.method,
      activities: suspicious,
      params: allParams
    });
  }
  
  return suspicious;
};

// Security monitoring middleware
const securityMonitoring = (req, res, next) => {
  // Detect suspicious activity
  const suspicious = detectSuspiciousActivity(req);
  
  if (suspicious.length > 0) {
    console.warn(`[SECURITY] Suspicious activity detected from ${req.ip}: ${suspicious.join(', ')}`);
    // Don't block immediately, but increase monitoring
  }
  
  // Log high-risk endpoints
  const sensitiveEndpoints = [
    '/api/auth/', '/api/admin/', '/api/payment/', 
    '/api/files/', '/graphql'
  ];
  
  if (sensitiveEndpoints.some(endpoint => req.originalUrl.startsWith(endpoint))) {
    logSecurityEvent({
      type: 'SENSITIVE_ENDPOINT_ACCESS',
      ip: req.ip,
      userAgent: req.get('user-agent'),
      url: req.originalUrl,
      method: req.method,
      user: req.user?.email || 'anonymous'
    });
  }
  
  next();
};

module.exports = {
  securityMonitoring,
  logSecurityEvent,
  trackFailedLogin,
  getFailedAttempts,
  clearFailedAttempts,
  detectSuspiciousActivity
};
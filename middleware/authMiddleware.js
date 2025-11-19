const jwt = require('jsonwebtoken');
const User = require('../models/User');
const jwtBlacklist = require('./jwtBlacklist');
const { logSecurityEvent, trackFailedLogin, clearFailedAttempts } = require('./securityMonitoring');

const authMiddleware = async (req, res, next) => {
  let token;

  // Check if it's an API route
  const isApiRoute = req.originalUrl.startsWith('/api');

  // Get token from Authorization header (for mobile app or other clients)
  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    if (isApiRoute) {
      return res.status(401).json({ message: 'Not authorized, no token' });
    }
    req.user = null;
    req.isAuth = false;
    return next();
  }

  // Check if token is blacklisted (async Redis-backed check)
  try {
    const blacklisted = await jwtBlacklist.isBlacklisted(token);
    if (blacklisted) {
      console.warn(`[AUTH] Blacklisted token used from IP: ${req.ip}`);
      // Log security event
      await logSecurityEvent({
        type: 'BLACKLISTED_TOKEN_USED',
        ip: req.ip,
        userAgent: req.get('user-agent'),
        url: req.originalUrl
      });

      if (isApiRoute) {
        return res.status(401).json({ message: 'Token has been revoked' });
      }
      req.user = null;
      req.isAuth = false;
      return next();
    }
  } catch (err) {
    // If blacklist check fails (e.g., Redis down), log and continue based on policy.
    console.error('[AUTH] Error checking JWT blacklist:', err.message);
    // Proceeding without blacklist enforcement to avoid blocking legitimate users.
    // If you prefer fail-closed, return an error here instead.
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    
    // Additional token validation
    if (!decoded.id || !decoded.iat) {
      throw new Error('Invalid token structure');
    }

    // Check if token is too old (more than 24 hours for monitoring)
    const tokenAge = Date.now() / 1000 - decoded.iat;
    if (tokenAge > 24 * 60 * 60) {
      console.warn(`[AUTH] Old token used: ${tokenAge}s old from IP: ${req.ip}`);
      // Log but don't reject for compatibility
      await logSecurityEvent({
        type: 'OLD_TOKEN_USED',
        ip: req.ip,
        tokenAge: tokenAge,
        userId: decoded.id
      });
    }

    req.user = await User.findById(decoded.id).select('-password');

    if (!req.user) {
      if (isApiRoute) {
        return res.status(401).json({ message: 'Not authorized, user not found' });
      }
      req.user = null;
      req.isAuth = false;
      return next();
    }

    // Check if user account is still active
    if (req.user.status === 'suspended' || req.user.status === 'banned' || req.user.accountLocked) {
      console.warn(`[AUTH] Suspended/banned/locked user attempted access: ${req.user.email} from IP: ${req.ip}`);
      
      await logSecurityEvent({
        type: 'SUSPENDED_USER_ACCESS_ATTEMPT',
        ip: req.ip,
        userEmail: req.user.email,
        userStatus: req.user.status,
        accountLocked: req.user.accountLocked
      });
      
      if (isApiRoute) {
        return res.status(403).json({ message: 'Account suspended or locked' });
      }
      req.user = null;
      req.isAuth = false;
      return next();
    }

    // Update last login info for monitoring
    if (req.user.lastLoginIP !== req.ip || !req.user.lastLogin || 
        (Date.now() - new Date(req.user.lastLogin).getTime()) > 24 * 60 * 60 * 1000) {
      
      // Update user login info asynchronously
      setImmediate(async () => {
        try {
          await User.findByIdAndUpdate(decoded.id, {
            lastLogin: new Date(),
            lastLoginIP: req.ip,
            loginAttempts: 0 // Reset failed attempts on successful auth
          });
        } catch (error) {
          console.error('Failed to update user login info:', error);
        }
      });
    }

    req.isAuth = true;
    req.userId = decoded.id;
    req.tokenData = decoded;
    return next();
  } catch (error) {
    console.error('Authentication error:', error.message, 'from IP:', req.ip);
    
    // Add token to blacklist if it's malformed
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      try {
        await jwtBlacklist.add(token);
      } catch (e) {
        console.error('[AUTH] Error adding token to blacklist:', e.message);
      }

      await logSecurityEvent({
        type: 'MALFORMED_TOKEN',
        ip: req.ip,
        error: error.message,
        tokenPreview: token.substring(0, 20) + '...'
      });
    }
    
    req.isAuth = false;
    if (isApiRoute) {
      return res.status(401).json({ message: 'Not authorized, token failed' });
    }
    req.user = null;
    return next();
  }
};

const adminMiddleware = (req, res, next) => {
  if (req.user && req.user.role === 'Admin') {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as an admin' });
  }
};

const getUserById = async (req, res, next) => {
  try {
    const user = await User.findById(req.params.userId).select('-password');
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    req.targetUser = user;
    next();
  } catch (error) {
    res.status(500).json({ message: 'Server error' });
  }
};

const companyAdminMiddleware = (req, res, next) => {
  if (req.user && req.user.role === 'Company Admin') {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as a company admin' });
  }
};

const netCovetManagerMiddleware = (req, res, next) => {
  if (req.user && req.user.role === 'NetCovet Manager') {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as a NetCovet manager' });
  }
};

/**
 * Enhanced logout function that blacklists the token
 */
const enhancedLogout = async (req, res) => {
  let token;
  
  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1];
  }
  
  if (token) {
      try {
        await jwtBlacklist.add(token);
      } catch (err) {
        console.error('[AUTH] Error blacklisting token on logout:', err.message);
      }

      // Log logout event
      await logSecurityEvent({
        type: 'USER_LOGOUT',
        ip: req.ip,
        userEmail: req.user?.email || 'unknown',
        tokenPreview: token.substring(0, 20) + '...'
      });
  }
  
  res.json({ message: 'Logged out successfully' });
};

const serviceProviderMiddleware = (req, res, next) => {
  if (req.user && req.user.role === 'Service Provider') {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as a Service Provider' });
  }
};

module.exports = { 
  authMiddleware, 
  adminMiddleware, 
  getUserById, 
  companyAdminMiddleware, 
  netCovetManagerMiddleware,
  serviceProviderMiddleware,
  enhancedLogout 
};
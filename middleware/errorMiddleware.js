const logger = require('../utils/logger');
const { logSecurityEvent } = require('./securityMonitoring');

/**
 * Error types for better categorization
 */
class AppError extends Error {
  constructor(message, statusCode, errorType = 'GENERAL_ERROR') {
    super(message);
    this.statusCode = statusCode;
    this.errorType = errorType;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

class ValidationError extends AppError {
  constructor(message, details = []) {
    super(message, 400, 'VALIDATION_ERROR');
    this.details = details;
  }
}

class AuthenticationError extends AppError {
  constructor(message = 'Authentication failed') {
    super(message, 401, 'AUTHENTICATION_ERROR');
  }
}

class AuthorizationError extends AppError {
  constructor(message = 'Not authorized') {
    super(message, 403, 'AUTHORIZATION_ERROR');
  }
}

class NotFoundError extends AppError {
  constructor(resource = 'Resource') {
    super(`${resource} not found`, 404, 'NOT_FOUND_ERROR');
  }
}

class DatabaseError extends AppError {
  constructor(message = 'Database operation failed') {
    super(message, 500, 'DATABASE_ERROR');
  }
}

/**
 * Centralized error handler
 */
const errorHandler = (err, req, res, next) => {
  // Default to 500 server error
  let statusCode = err.statusCode || 500;
  let message = err.message || 'Internal Server Error';
  let errorType = err.errorType || 'INTERNAL_ERROR';
  let details = err.details || undefined;

  // Handle specific error types
  if (err.name === 'ValidationError') {
    // Mongoose validation error
    statusCode = 400;
    errorType = 'VALIDATION_ERROR';
    message = 'Validation failed';
    details = Object.values(err.errors).map(e => ({
      field: e.path,
      message: e.message
    }));
  } else if (err.name === 'CastError') {
    // Mongoose bad ObjectId
    statusCode = 400;
    errorType = 'INVALID_ID';
    message = 'Invalid ID format';
  } else if (err.code === 11000) {
    // Mongoose duplicate key
    statusCode = 409;
    errorType = 'DUPLICATE_ERROR';
    const field = Object.keys(err.keyPattern)[0];
    message = `${field} already exists`;
  } else if (err.name === 'JsonWebTokenError') {
    statusCode = 401;
    errorType = 'INVALID_TOKEN';
    message = 'Invalid authentication token';
  } else if (err.name === 'TokenExpiredError') {
    statusCode = 401;
    errorType = 'EXPIRED_TOKEN';
    message = 'Authentication token expired';
  } else if (err.name === 'MulterError') {
    statusCode = 400;
    errorType = 'FILE_UPLOAD_ERROR';
    message = `File upload error: ${err.message}`;
  }

  // Map common framework errors to clearer client errors
  if (message && message.includes('Not allowed by CORS')) {
    statusCode = 403;
    errorType = 'CORS_ERROR';
    message = 'CORS: Origin not allowed';
  }

  // Log error with context
  const errorLog = {
    errorType,
    message,
    statusCode,
    path: req.path,
    method: req.method,
    ip: req.ip,
    userAgent: req.get('user-agent'),
    userId: req.user?.id || req.user?._id,
    timestamp: new Date().toISOString(),
  };

  if (statusCode >= 500) {
    logger.error('Server Error:', { ...errorLog, stack: err.stack });
  } else if (statusCode >= 400) {
    // Log client errors as warnings and also write to security log for auditing
    logger.warn('Client Error:', errorLog);
    try {
      // Fire-and-forget security log entry
      logSecurityEvent({
        type: 'CLIENT_ERROR',
        errorType,
        message,
        statusCode,
        path: req.path,
        method: req.method,
        ip: req.ip,
        userAgent: req.get('user-agent'),
        userId: req.user?.id || req.user?._id || null,
        details: details || undefined,
        timestamp: new Date().toISOString()
      }).catch(e => {
        // don't let security log failures affect response
        logger.error('Failed to write security log for client error', e);
      });
    } catch (e) {
      logger.error('Failed to queue security log for client error', e);
    }
  }

  // Send response
  const response = {
    success: false,
    errorType,
    message,
    ...(details && { details }),
    ...(process.env.NODE_ENV !== 'production' && statusCode >= 500 && { stack: err.stack }),
  };

  res.status(statusCode).json(response);
};

/**
 * Handle 404 errors
 */
const notFoundHandler = (req, res, next) => {
  const error = new NotFoundError(`Route ${req.originalUrl}`);
  next(error);
};

/**
 * Async handler wrapper to catch errors in async routes
 */
const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

module.exports = {
  errorHandler,
  notFoundHandler,
  asyncHandler,
  AppError,
  ValidationError,
  AuthenticationError,
  AuthorizationError,
  NotFoundError,
  DatabaseError,
};

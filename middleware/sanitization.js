const Joi = require('joi');
const mongoSanitize = require('express-mongo-sanitize');
const xss = require('xss-clean');

// Input validation schemas
const schemas = {
  email: Joi.string().email().required(),
  password: Joi.string().min(6).max(128).required(),
  phoneNumber: Joi.string().pattern(/^[+]?[1-9][\d]{0,15}$/).required(),
  mongoId: Joi.string().pattern(/^[0-9a-fA-F]{24}$/).required(),
  text: Joi.string().max(1000).required(),
  shortText: Joi.string().max(100).required(),
};

// Validation middleware factory
const validate = (schema) => {
  return (req, res, next) => {
    const { error } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({
        message: 'Validation error',
        details: error.details.map(detail => detail.message)
      });
    }
    next();
  };
};

// Common validation schemas
// Reuse central schemas where practical to avoid duplicated definitions.
const centralValidation = require('../schemas/validationSchemas');

// Common validation schemas (compatibility layer) - reference central definitions so routes that
// import `validationSchemas` from this file continue to work unchanged.
const validationSchemas = {
  login: centralValidation.login,
  register: centralValidation.register,
  updateProfile: centralValidation.updateProfile,
  createTicket: centralValidation.createTicket,
  sendMessage: centralValidation.createMessage || Joi.object()
};
// Security middleware setup
const setupSecurity = (app) => {
  // MongoDB injection prevention
  app.use(mongoSanitize({
    replaceWith: '_',
    onSanitize: ({ req, key }) => {
      console.warn(`[SECURITY] Sanitized NoSQL injection attempt: ${key} from IP: ${req.ip}`);
    }
  }));
  
  // XSS protection
  app.use(xss());
  
  // Request size limiting
  app.use((req, res, next) => {
    if (req.headers['content-length'] && parseInt(req.headers['content-length']) > 50 * 1024 * 1024) {
      return res.status(413).json({ message: 'Request too large' });
    }
    next();
  });
};

module.exports = {
  validate,
  validationSchemas,
  setupSecurity,
  schemas
};
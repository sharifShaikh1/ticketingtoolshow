const validationSchemas = require('../schemas/validationSchemas');

/**
 * validate(schemaName, options)
 * options.source = 'body' | 'query' | 'params'
 * Sets req.validatedData on success
 */
function validate(schemaName, options = {}) {
  const source = options.source || 'body';
  const schema = validationSchemas[schemaName];
  if (!schema) {
    throw new Error(`Validation schema not found: ${schemaName}`);
  }

  return (req, res, next) => {
    const data = source === 'params' ? req.params : source === 'query' ? req.query : req.body;
    const { error, value } = schema.validate(data, { abortEarly: false, allowUnknown: true, stripUnknown: true });
    if (error) {
      const messages = error.details.map(d => d.message);
      // Log validation details to aid debugging in dev environments
      try { console.error('[VALIDATION ERROR]', schemaName, messages, error.details); } catch (e) {}
      return res.status(400).json({ message: messages[0] || 'Validation error', details: messages });
    }
    req.validatedData = value;
    next();
  };
}

module.exports = { validate };


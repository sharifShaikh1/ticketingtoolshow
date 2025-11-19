function authorizeRoles(...allowedRoles) {
  return (req, res, next) => {
    try {
      if (!req.user || !allowedRoles.includes(req.user.role)) {
        return res.status(403).json({ message: 'You do not have permission to perform this.' });
      }
      next();
    } catch (e) {
      return res.status(500).json({ message: 'Internal server error in authorization.' });
    }
  };
}

module.exports = { authorizeRoles };

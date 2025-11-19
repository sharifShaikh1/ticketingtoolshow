// Pagination middleware: attach req.pagination and req.sendPaginated
module.exports = function pagination(req, res, next) {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, parseInt(req.query.limit, 10) || 20);
  const skip = (page - 1) * limit;

  req.pagination = { page, limit, skip };

  req.sendPaginated = (data, total) => {
    const pages = total ? Math.ceil(total / limit) : 0;
    res.json({
      data,
      pagination: { page, limit, total, pages, hasNext: page < pages, hasPrev: page > 1 },
    });
  };

  next();
};

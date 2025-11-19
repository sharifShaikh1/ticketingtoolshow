// Wrap router handlers so thrown/rejected errors are forwarded to next(err)
// This lets us keep existing route code but ensures the central errorHandler
// receives all errors and produces consistent, detailed logs.
function wrapHandler(fn) {
  if (!fn || typeof fn !== 'function') return fn;
  // If already wrapped, skip
  if (fn.__wrapped) return fn;
  const wrapped = function wrappedHandler(req, res, next) {
    try {
      const maybePromise = fn.call(this, req, res, next);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.catch(next);
      }
    } catch (err) {
      next(err);
    }
  };
  wrapped.__wrapped = true;
  return wrapped;
}

function wrapRouteStack(stack) {
  if (!Array.isArray(stack)) return;
  for (const layer of stack) {
    if (!layer) continue;
    // Route (e.g., layer.route.stack contains methods)
    if (layer.route && Array.isArray(layer.route.stack)) {
      for (const routeLayer of layer.route.stack) {
        routeLayer.handle = wrapHandler(routeLayer.handle);
      }
    }
    // Router middleware (nested routers)
    if (layer.name === 'router' && layer.handle && layer.handle.stack) {
      wrapRouteStack(layer.handle.stack);
    }
    // Direct layer with handle function (app.use with function)
    if (!layer.route && layer.handle && typeof layer.handle === 'function' && layer.name !== 'router') {
      layer.handle = wrapHandler(layer.handle);
    }
  }
}

function wrapRouter(router) {
  if (!router || !router.stack) return router;
  wrapRouteStack(router.stack);
  return router;
}

module.exports = wrapRouter;

const { HttpError } = require("./errorHandler");
const { allowedOrigins } = require("../config/security");

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const originOf = (value) => {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
};

// CSRF defence for cookie auth: every state-changing request must carry an Origin (or, failing that, a
// Referer) that is one of our frontends. Missing or mismatched = 403. Applies to /logout too.
// Exception: a request authenticating with an Authorization header and no cookie can't be forged by another
// site (it would need a CORS preflight), so scripts/API clients using Bearer tokens aren't blocked.
function originGuard(req, res, next) {
  if (!STATE_CHANGING.has(req.method)) return next();
  const bearerOnly = req.headers.authorization?.startsWith("Bearer ") && !req.headers.cookie;
  if (bearerOnly) return next();

  const origin = req.headers.origin && req.headers.origin !== "null" ? originOf(req.headers.origin) : null;
  const source = origin || (req.headers.origin ? null : originOf(req.headers.referer || ""));
  if (!source || !allowedOrigins().includes(source)) {
    return next(new HttpError(403, "Forbidden: request origin not allowed", "BAD_ORIGIN"));
  }
  next();
}

module.exports = { originGuard };

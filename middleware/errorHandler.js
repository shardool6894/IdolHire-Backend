const isProd = process.env.NODE_ENV === "production";

class HttpError extends Error {
  constructor(status, message, code = null, meta = null) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    if (code) this.code = code;
    if (meta) this.meta = meta;
  }
}

function normalizeError(err) {
  if (err.type === "entity.parse.failed") {
    return { status: 400, message: "Invalid JSON body" };
  }
  if (err.type === "entity.too.large") {
    return { status: 413, message: "That request is too large" };
  }

  // Mongoose invalid ObjectId / type cast
  if (err.name === "CastError") {
    return { status: 400, message: `Invalid ${err.path || "identifier"}` };
  }

  // Mongoose schema validation failure
  if (err.name === "ValidationError") {
    const first = Object.values(err.errors || {})[0];
    return { status: 400, message: first?.message || "Validation failed" };
  }

  // MongoDB duplicate key (unique index collision)
  if (err.code === 11000) {
    const field = Object.keys(err.keyPattern || err.keyValue || {})[0];
    return {
      status: 409,
      message: field ? `Duplicate value for ${field}` : "Resource already exists",
      code: "DUPLICATE_KEY",
    };
  }

  // JWT errors
  if (err.name === "JsonWebTokenError" || err.name === "TokenExpiredError") {
    return { status: 401, message: "Invalid or expired session token" };
  }

  // Custom HTTP / domain errors (HttpError, AiServiceError, CodeRunnerError)
  const explicitStatus = err.status || err.statusCode;
  if (Number.isInteger(explicitStatus) && explicitStatus >= 400 && explicitStatus < 600) {
    return {
      status: explicitStatus,
      message: explicitStatus >= 500 && isProd ? "Something went wrong" : err.message,
      code: err.code || null,
      meta: err.meta || null,
    };
  }

  return {
    status: 500,
    message: isProd ? "Something went wrong" : err.message || "Internal server error",
  };
}

function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  const { status, message, code, meta } = normalizeError(err);

  if (status >= 500) {
    console.error(`[${req.method} ${req.originalUrl}]`, err);
  }

  const payload = { error: message };
  if (code) payload.code = code;
  if (meta) Object.assign(payload, meta);

  res.status(status).json(payload);
}

module.exports = { errorHandler, HttpError };
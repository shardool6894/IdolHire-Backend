const { HttpError } = require("./errorHandler");

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

// router.param callback: rejects a malformed :id / :attemptId / :candidateId / :recruiterId before any handler or query runs.
function objectIdParam(req, res, next, value, name) {
  if (typeof value !== "string" || !OBJECT_ID_RE.test(value)) {
    return next(new HttpError(400, `Invalid ${name}`));
  }
  next();
}

// Registers objectIdParam for the given param names on a router.
function validateIdParams(router, ...names) {
  for (const name of names) router.param(name, objectIdParam);
}

// Every JSON body in this API is an object. Arrays, strings and numbers would break the destructuring in handlers.
function requireObjectBody(req, res, next) {
  const body = req.body;
  if (body !== undefined && (body === null || typeof body !== "object" || Array.isArray(body))) {
    return next(new HttpError(400, "Request body must be a JSON object"));
  }
  next();
}

// Query values can arrive as arrays or objects (?q=a&q=b, ?q[$ne]=x). Returns the value only if it is a plain string.
function queryString(value, { max = 200 } = {}) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

// A string field with a length cap; throws a 400 otherwise.
function stringField(value, label, { min = 1, max }) {
  if (typeof value !== "string") throw new HttpError(400, `${label} must be text`);
  const t = value.trim();
  if (t.length < min) throw new HttpError(400, min <= 1 ? `${label} is required` : `${label} must be at least ${min} characters`);
  if (t.length > max) throw new HttpError(400, `${label} must be ${max} characters or fewer`);
  return t;
}

// ?limit=&page= with hard caps. Absent values fall back to the defaults, malformed ones are a 400.
function parsePaging(query, { defaultLimit = 50, maxLimit = 200 } = {}) {
  const read = (raw, name, fallback, max) => {
    if (raw === undefined) return fallback;
    if (typeof raw !== "string" || !/^\d{1,6}$/.test(raw) || Number(raw) < 1 || Number(raw) > max) {
      throw new HttpError(400, `${name} must be a whole number from 1 to ${max}`);
    }
    return Number(raw);
  };
  const limit = read(query.limit, "limit", defaultLimit, maxLimit);
  const page = read(query.page, "page", 1, 100000);
  return { limit, skip: (page - 1) * limit, page };
}

module.exports = { parsePaging, OBJECT_ID_RE, objectIdParam, validateIdParams, requireObjectBody, queryString, stringField };

const jwt = require("jsonwebtoken");
const { HttpError } = require("./errorHandler");
const User = require("../models/user");

const COOKIE_NAME = "token";
// No request for this long = the session is dead and the account can sign in elsewhere.
const SESSION_IDLE_MS = 2 * 60 * 1000;
const TOUCH_EVERY_MS = 30 * 1000; // one presence write per candidate per 30 s (well under the 2-minute idle window)

// requireAuthFast reads the user from a short-lived in-process cache instead of the database on every request.
// Use it only on routes that need just req.user._id / role (hot polling and exam routes), never on routes that
// show or edit the user's own profile. The cost: logout, password reset or session replacement can take up to
// USER_CACHE_MS to reach another API instance (the instance that handled the change forgets the user at once).
const USER_CACHE_MS = 5000;
const MAX_CACHED_USERS = 20000;
const userCache = new Map(); // user id -> { at, promise of the lean user }

function invalidateUser(id) {
  userCache.delete(String(id));
}

async function loadUser(id, cached) {
  if (!cached) return User.findById(id);
  const key = String(id);
  let entry = userCache.get(key);
  if (!entry || Date.now() - entry.at >= USER_CACHE_MS) {
    if (userCache.size >= MAX_CACHED_USERS) userCache.delete(userCache.keys().next().value); // oldest first
    entry = { at: Date.now(), promise: User.findById(id).lean().exec() };
    userCache.set(key, entry);
    // Never keep a failure or a missing user: the next request asks the database again.
    entry.promise.then((u) => u || userCache.get(key) !== entry || userCache.delete(key), () => userCache.get(key) === entry && userCache.delete(key));
  }
  const raw = await entry.promise;
  return raw ? User.hydrate(raw) : null;
}

// Reads the JWT from the httpOnly cookie (or an "Authorization: Bearer" header),
// loads the user, and attaches it to req.user.
const requireAuth = (req, res, next) => authenticate(req, res, next, false);
const requireAuthFast = (req, res, next) => authenticate(req, res, next, true);

async function authenticate(req, res, next, cached) {
  try {
    const header = req.headers.authorization;
    const token =
      req.cookies?.[COOKIE_NAME] || (header?.startsWith("Bearer ") ? header.slice(7) : null);
    if (!token) throw new HttpError(401, "Not authenticated");

    const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
    const user = await loadUser(payload.sub, cached);
    if (!user) throw new HttpError(401, "Not authenticated");

    // Candidates: this token must be the account's one live session (a newer login replaces it only after it went idle).
    if (user.role === "candidate") {
      if (!payload.sid || payload.sid !== user.session?.id) {
        throw new HttpError(401, "This session is no longer active.", "SESSION_INVALID");
      }
      const seen = user.session.lastSeenAt?.getTime() ?? 0;
      if (Date.now() - seen > TOUCH_EVERY_MS) {
        const touched = new Date();
        await User.updateOne({ _id: user._id, "session.id": payload.sid }, { $set: { "session.lastSeenAt": touched } });
        user.session.lastSeenAt = touched;
        // Without this, every request until the cache entry expires would see the old time and write again.
        if (cached) {
          const entry = userCache.get(String(user._id));
          entry?.promise.then((u) => u?.session && (u.session.lastSeenAt = touched));
        }
      }
    }

    // Recruiters: the token's session id must still be on the account (logout/reset/linking remove it).
    if (user.role === "recruiter") {
      if (!payload.sid || !user.recruiterSessions?.some((s) => s.id === payload.sid)) {
        throw new HttpError(401, "This session is no longer active.", "SESSION_INVALID");
      }
    }

    req.user = user;
    req.sessionId = payload.sid;
    next();
  } catch (err) {
    // Our own 401s pass through; JWT errors and anything unexpected become a plain 401 (a DB outage stays a 500).
    if (err instanceof HttpError) return next(err);
    if (err.name === "JsonWebTokenError" || err.name === "TokenExpiredError" || err.name === "CastError") {
      return next(new HttpError(401, "Invalid or expired session"));
    }
    next(err);
  }
}

// Use after requireAuth, e.g. router.get("/x", requireAuth, requireRole("recruiter"), handler)
const requireRole =
  (...roles) =>
  (req, res, next) =>
    roles.includes(req.user?.role) ? next() : next(new HttpError(403, "Forbidden"));

module.exports = { SESSION_IDLE_MS, COOKIE_NAME, requireAuth, requireAuthFast, requireRole, invalidateUser };
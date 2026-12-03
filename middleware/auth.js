const jwt = require("jsonwebtoken");
const { HttpError } = require("./errorHandler");
const User = require("../models/user");

const COOKIE_NAME = "token";
// No request for this long = the session is dead and the account can sign in elsewhere.
const SESSION_IDLE_MS = 2 * 60 * 1000;
const TOUCH_EVERY_MS = 15 * 1000;

// Reads the JWT from the httpOnly cookie (or an "Authorization: Bearer" header),
// loads the user, and attaches it to req.user.
async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization;
    const token =
      req.cookies?.[COOKIE_NAME] || (header?.startsWith("Bearer ") ? header.slice(7) : null);
    if (!token) throw new HttpError(401, "Not authenticated");

    const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
    const user = await User.findById(payload.sub);
    if (!user) throw new HttpError(401, "Not authenticated");

    // Candidates: this token must be the account's one live session (a newer login replaces it only after it went idle).
    if (user.role === "candidate") {
      if (!payload.sid || payload.sid !== user.session?.id) {
        throw new HttpError(401, "This session is no longer active.", "SESSION_INVALID");
      }
      const seen = user.session.lastSeenAt?.getTime() ?? 0;
      if (Date.now() - seen > TOUCH_EVERY_MS) {
        await User.updateOne({ _id: user._id, "session.id": payload.sid }, { $set: { "session.lastSeenAt": new Date() } });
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

module.exports = { SESSION_IDLE_MS, COOKIE_NAME, requireAuth, requireRole };
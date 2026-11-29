const jwt = require("jsonwebtoken");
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
    if (!token) return res.status(401).json({ error: "Not authenticated" });

    const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
    const user = await User.findById(payload.sub);
    if (!user) return res.status(401).json({ error: "Not authenticated" });

    // Candidates: this token must be the account's one live session (a newer login replaces it only after it went idle).
    if (user.role === "candidate") {
      if (!payload.sid || payload.sid !== user.session?.id) {
        return res.status(401).json({ error: "This session is no longer active.", code: "SESSION_INVALID" });
      }
      const seen = user.session.lastSeenAt?.getTime() ?? 0;
      if (Date.now() - seen > TOUCH_EVERY_MS) {
        await User.updateOne({ _id: user._id, "session.id": payload.sid }, { $set: { "session.lastSeenAt": new Date() } });
      }
    }

    req.user = user;
    req.sessionId = payload.sid;
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired session" });
  }
}

// Use after requireAuth, e.g. router.get("/x", requireAuth, requireRole("recruiter"), handler)
const requireRole =
  (...roles) =>
  (req, res, next) =>
    roles.includes(req.user?.role) ? next() : res.status(403).json({ error: "Forbidden" });

module.exports = { SESSION_IDLE_MS, COOKIE_NAME, requireAuth, requireRole };
const jwt = require("jsonwebtoken");
const { HttpError } = require("./errorHandler");
const User = require("../models/user");
const { onInvalidate, publishInvalidate } = require("../services/cacheBus");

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

const dropUser = (id) => userCache.delete(String(id));
onInvalidate("user", dropUser); // another API instance changed this user's session
function invalidateUser(id) {
  dropUser(id);
  publishInvalidate("user", id);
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

// Tabs of one browser share the login cookie, so the session id alone cannot tell them apart. The frontend sends a
// per-tab id (X-Tab-Id); the first tab to use a session owns it, and any other tab is refused until the owner has
// been silent for SESSION_IDLE_MS (closed, crashed, asleep) or released it on unload.
const tabIdOf = (req) => {
  const tab = req.headers?.["x-tab-id"];
  return typeof tab === "string" && /^[\w-]{8,64}$/.test(tab) ? tab : null;
};

async function claimTab(user, sid, tab) {
  const owner = user.session.tab ?? null;
  const seen = user.session.lastSeenAt?.getTime() ?? 0;
  if (owner && Date.now() - seen <= SESSION_IDLE_MS) throw otherTab();
  const now = new Date();
  // Compare-and-set on the owner we saw, so two tabs racing for a free session cannot both win.
  const res = await User.updateOne({ _id: user._id, "session.id": sid, "session.tab": owner }, { $set: { "session.tab": tab, "session.lastSeenAt": now } });
  if (!res.modifiedCount) throw otherTab();
  user.session.tab = tab;
  user.session.lastSeenAt = now;
  invalidateUser(user._id); // other API instances and the local cache must see the new owner
}

const otherTab = () =>
  new HttpError(423, "This account is open in another tab or window. Close it there, or wait a couple of minutes, then try again.", "SESSION_OTHER_TAB");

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
      const tab = tabIdOf(req);
      if (tab && user.session.tab !== tab) await claimTab(user, payload.sid, tab);
      req.tabId = tab;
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

    // Recruiters and admins: the token's session id must still be on the account (logout/reset/linking remove it).
    if (user.role !== "candidate") {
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
  (req, res, next) => {
    if (!roles.includes(req.user?.role)) return next(new HttpError(403, "Forbidden"));
    if (req.user.role === "recruiter" && ["pending", "rejected"].includes(req.user.recruiterStatus)) {
      return next(new HttpError(403, "Your recruiter account is not approved.", "RECRUITER_NOT_APPROVED"));
    }
    next();
  };

module.exports = { tabIdOf, SESSION_IDLE_MS, COOKIE_NAME, requireAuth, requireAuthFast, requireRole, invalidateUser };
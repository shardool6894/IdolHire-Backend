const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const User = require("../models/user");
const crypto = require("crypto");
const { COOKIE_NAME, SESSION_IDLE_MS } = require("../middleware/auth");
const { logEvent } = require("../services/proctor");
const { trackLogin, trackLogout } = require("../services/sessionLog");

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

const ROLES = ["recruiter", "candidate"];
const EMAIL_RE = /^[^\s@]+@([a-z0-9-]+\.)+[a-z]{2,}$/i;
const SALT_ROUNDS = 12;
const SESSION_DAYS = 7;
const MAX_NAME = 100;

// Compared against when the email doesn't exist, so login takes about the same
// time whether or not the account is real (avoids leaking which emails exist).
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", SALT_ROUNDS);

const isProd = process.env.NODE_ENV === "production";
const cookieBase = {
  httpOnly: true,
  secure: isProd,
  // "none" is needed when frontend and API are on different sites in production.
  sameSite: isProd ? "none" : "lax",
  path: "/",
};

// ---------- helpers ----------

// Body values must be plain strings, otherwise {"email": {"$gt": ""}} becomes a NoSQL injection.
const isString = (v) => typeof v === "string";

// Candidates get exactly one live session. The claim is atomic: it only succeeds if the account has no
// session, or the existing one has been idle past SESSION_IDLE_MS, or the request carries that very session
// (same browser signing in again). Otherwise the login is refused and logged.
const startSession = trackLogin(async function startSession(req, res, user, status = 200) {
  const sid = crypto.randomUUID();
  if (user.role === "candidate") {
    let currentSid = null;
    try {
      currentSid = jwt.verify(req.cookies?.[COOKIE_NAME] || "", process.env.JWT_SECRET, { algorithms: ["HS256"] }).sid;
    } catch {
      /* no/invalid cookie */
    }
    const cutoff = new Date(Date.now() - SESSION_IDLE_MS);
    const claimed = await User.findOneAndUpdate(
      {
        _id: user._id,
        $or: [
          { "session.id": { $exists: false } },
          { "session.id": null },
          { "session.lastSeenAt": { $lt: cutoff } },
          ...(currentSid ? [{ "session.id": currentSid }] : []),
        ],
      },
      { $set: { session: { id: sid, lastSeenAt: new Date(), loggedInAt: new Date() } } }
    );
    if (!claimed) {
      await logEvent({ userId: user._id, type: "multiple_login_attempt", details: "Login refused: account already has an active session", req });
      return res.status(409).json({
        error: "This account is already signed in on another device or browser. Only one active session is allowed.",
        code: "SESSION_ACTIVE",
      });
    }
  }
  const token = jwt.sign({ sub: user.id, role: user.role, sid }, process.env.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: `${SESSION_DAYS}d`,
  });
  res.cookie(COOKIE_NAME, token, { ...cookieBase, maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000 });
  return res.status(status).json({ user: user.toPublic() });
});

// Google usually sends a name; if not, fall back to the part of the email before the @ so the account has one.
const googleName = (payload) =>
  (isString(payload.name) && payload.name.trim() ? payload.name.trim() : payload.email.split("@")[0]).slice(0, MAX_NAME);

function wrongRole(res, actual) {
  return res.status(403).json({ error: `This account is registered as a ${actual}.` });
}

// ---------- controllers ----------

// POST /api/auth/register  { name, email, password, role }
exports.register = async (req, res, next) => {
  try {
    const { name, email, password, role } = req.body;

    const cleanName = isString(name) ? name.trim().replace(/\s+/g, " ") : "";
    if (!cleanName) return res.status(400).json({ error: "Enter your name" });
    if (cleanName.length > MAX_NAME) return res.status(400).json({ error: `Name must be at most ${MAX_NAME} characters` });

    if (!isString(email) || !EMAIL_RE.test(email.trim())) {
      return res.status(400).json({ error: "Enter a valid email address" });
    }
    // bcrypt only uses the first 72 bytes, so cap there.
    if (!isString(password) || password.length < 8 || password.length > 72) {
      return res.status(400).json({ error: "Password must be 8-72 characters" });
    }
    if (!ROLES.includes(role)) {
      return res.status(400).json({ error: "Role must be recruiter or candidate" });
    }

    const normalized = email.trim().toLowerCase();
    if (await User.findOne({ email: normalized })) {
      return res.status(409).json({ error: "An account with this email already exists" });
    }

    const user = await User.create({
      name: cleanName,
      email: normalized,
      passwordHash: await bcrypt.hash(password, SALT_ROUNDS),
      role,
      authProvider: "local",
    });

    return startSession(req, res, user, 201);
  } catch (err) {
    // Two simultaneous signups with the same email: the unique index catches the loser.
    if (err.code === 11000) {
      return res.status(409).json({ error: "An account with this email already exists" });
    }
    next(err);
  }
};

// POST /api/auth/login  { email, password, role }
exports.login = async (req, res, next) => {
  try {
    const { email, password, role } = req.body;

    if (!isString(email) || !isString(password) || !ROLES.includes(role)) {
      return res.status(400).json({ error: "Email, password and role are required" });
    }

    const user = await User.findOne({ email: email.trim().toLowerCase() }).select("+passwordHash");
    const passwordOk = await bcrypt.compare(password, user?.passwordHash || DUMMY_HASH);

    if (user && !user.passwordHash) {
      return res.status(401).json({ error: "This account uses Google sign-in." });
    }
    if (!user || !passwordOk) {
      return res.status(401).json({ error: "Invalid email or password" });
    }
    if (user.role !== role) return wrongRole(res, user.role);

    return startSession(req, res, user);
  } catch (err) {
    next(err);
  }
};

// POST /api/auth/google  { credential, role }
// `credential` is the ID token the Google button gives the frontend.
// One endpoint covers both signup and login: unknown email -> account is created.
exports.googleAuth = async (req, res, next) => {
  try {
    const { credential, role } = req.body;

    if (!isString(credential) || !ROLES.includes(role)) {
      return res.status(400).json({ error: "Google credential and role are required" });
    }

    let payload;
    try {
      const ticket = await googleClient.verifyIdToken({
        idToken: credential,
        audience: process.env.GOOGLE_CLIENT_ID, // rejects tokens minted for another app
      });
      payload = ticket.getPayload();
    } catch {
      return res.status(401).json({ error: "Invalid Google credential" });
    }

    if (!payload?.email || !payload.email_verified) {
      return res.status(401).json({ error: "Google account email is not verified" });
    }

    const email = payload.email.toLowerCase();
    let user =
      (await User.findOne({ googleId: payload.sub }).select("+passwordHash")) ||
      (await User.findOne({ email }).select("+passwordHash"));

    if (!user) {
      user = await User.create({
        email,
        googleId: payload.sub,
        name: googleName(payload),
        avatar: payload.picture,
        role,
        authProvider: "google",
      });
      return startSession(req, res, user, 201);
    }

    if (user.role !== role) return wrongRole(res, user.role);

    // Existing email/password account signing in with Google for the first time: link it.
    // The old password is deleted on purpose. Email/password signup doesn't verify email
    // ownership, so someone could have pre-registered this address and kept its password.
    if (!user.googleId) {
      user.googleId = payload.sub;
      user.authProvider = "google";
      user.passwordHash = undefined;
      user.name = user.name || googleName(payload);
      user.avatar = user.avatar || payload.picture;
      await user.save();
    }

    return startSession(req, res, user);
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: "Account already exists, please try again" });
    }
    next(err);
  }
};

// GET /api/auth/me   (requireAuth runs first and sets req.user)
exports.me = (req, res) => res.json({ user: req.user.toPublic() });

// POST /api/auth/logout
exports.logout = trackLogout(async (req, res) => {
  try {
    const payload = jwt.verify(req.cookies?.[COOKIE_NAME] || "", process.env.JWT_SECRET, { algorithms: ["HS256"] });
    if (payload.sid) await User.updateOne({ _id: payload.sub, "session.id": payload.sid }, { $unset: { session: "" } });
  } catch {
    /* not signed in: nothing to release */
  }
  res.clearCookie(COOKIE_NAME, cookieBase);
  res.json({ message: "Logged out" });
});
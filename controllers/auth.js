const { hashPassword, verifyPassword, needsRehash } = require("../services/password");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const User = require("../models/user");
const crypto = require("crypto");
const { COOKIE_NAME, SESSION_IDLE_MS, invalidateUser, tabIdOf } = require("../middleware/auth");
const { logEvent } = require("../services/proctor");
const { HttpError } = require("../middleware/errorHandler");
const { trackLogin, trackLogout } = require("../services/sessionLog");
const { cookieOptions } = require("../config/security");
const PasswordReset = require("../models/passwordReset");
const throttle = require("../services/loginThrottle");
const { sendMail, isConfigured: mailConfigured } = require("../services/mailer");

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

const ROLES = ["recruiter", "candidate"]; // what anyone can sign up as
const LOGIN_ROLES = [...ROLES, "admin"]; // admins are created with scripts/createAdmin.js, password login only
const EMAIL_RE = /^[^\s@]+@([a-z0-9-]+\.)+[a-z]{2,}$/i;
const SESSION_DAYS = 7;
const MAX_NAME = 100;
const MAX_EMAIL = 254;

// COOKIE_DOMAIN / COOKIE_SAMESITE come from env (see config/security.js).
const cookieBase = cookieOptions();
const RESET_MINUTES = 30;

// ---------- helpers ----------

// Body values must be plain strings, otherwise {"email": {"$gt": ""}} becomes a NoSQL injection.
const isString = (v) => typeof v === "string";

// Candidates get exactly one live session. The claim is atomic: it only succeeds if the account has no
// session, or the existing one has been idle past SESSION_IDLE_MS, or the request carries that very session
// (same browser signing in again). Otherwise the login is refused and logged.
const startSession = trackLogin(async function startSession(req, res, user, status = 200) {
  const sid = crypto.randomUUID();
  const tab = tabIdOf(req);
  if (user.role === "candidate") {
    let currentSid = null;
    try {
      currentSid = jwt.verify(req.cookies?.[COOKIE_NAME] || "", process.env.JWT_SECRET, { algorithms: ["HS256"] }).sid;
    } catch {
      /* no/invalid cookie */
    }
    const cutoff = new Date(Date.now() - SESSION_IDLE_MS);
    const now = new Date();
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
      { $set: { session: { id: sid, lastSeenAt: now, loggedInAt: now, ...(tab && { tab }) } } }
    );
    if (!claimed) {
      await logEvent({ userId: user._id, type: "multiple_login_attempt", details: "Login refused: account already has an active session", req });
      throw new HttpError(409, "This account is already signed in on another device or browser. Only one active session is allowed.", "SESSION_ACTIVE");
    }
    // The claim succeeded, so this is the live session. Keep it on the in-memory user so the session log
    // (services/sessionLog.js) does not have to read it back from the database.
    user.session = { id: sid, lastSeenAt: now, loggedInAt: now, ...(tab && { tab }) };
  }
  if (user.role !== "candidate") {
    await User.updateOne({ _id: user._id }, { $push: { recruiterSessions: { $each: [{ id: sid, createdAt: new Date() }], $slice: -10 } } });
  }
  invalidateUser(user._id); // the new session id must be visible to the very next request (cached auth)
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

// Two simultaneous signups with the same email: the unique index catches the loser.
async function createUnique(doc, message) {
  try {
    return await User.create(doc);
  } catch (err) {
    if (err.code === 11000) throw new HttpError(409, message);
    throw err;
  }
}

function wrongRole(res, actual) {
  throw new HttpError(403, `This account is registered as a ${actual}.`);
}

// ---------- controllers ----------

// POST /api/auth/register  { name, email, password, role }
exports.register = async (req, res) => {
  const { name, email, password, role } = req.body;

  const cleanName = isString(name) ? name.trim().replace(/\s+/g, " ") : "";
  if (!cleanName) throw new HttpError(400, "Enter your name");
  if (cleanName.length > MAX_NAME) throw new HttpError(400, `Name must be at most ${MAX_NAME} characters`);

  if (!isString(email) || email.trim().length > MAX_EMAIL || !EMAIL_RE.test(email.trim())) {
    throw new HttpError(400, "Enter a valid email address");
  }
  // bcrypt only uses the first 72 bytes, so cap there.
  if (!isString(password) || password.length < 8 || password.length > 72) {
    throw new HttpError(400, "Password must be 8-72 characters");
  }
  if (!ROLES.includes(role)) {
    throw new HttpError(400, "Role must be recruiter or candidate");
  }

  const normalized = email.trim().toLowerCase();
  // Hash first so a duplicate email costs the same time as a new one.
  const passwordHash = await hashPassword(password, role);

  // Never reveal that an email is taken. If the person typed the existing account's own password they
  // simply get signed in; otherwise the response is a generic "check your email" with no session.
  const generic = () => res.status(202).json({ user: null, message: "If this email can be registered, you can now sign in." });
  const existing = await User.findOne({ email: normalized }).select("+passwordHash");
  if (existing) {
    if (existing.passwordHash && existing.role === role && (await verifyPassword(password, existing.passwordHash, role))) {
      return startSession(req, res, existing);
    }
    return generic();
  }

  let user;
  try {
    user = await User.create({ name: cleanName, email: normalized, passwordHash, role, authProvider: "local" });
  } catch (err) {
    if (err.code === 11000) return generic(); // lost a simultaneous-signup race
    throw err;
  }

  return startSession(req, res, user, 201);
};

// POST /api/auth/login  { email, password, role }
exports.login = async (req, res) => {
  const { email, password, role } = req.body;

  if (!isString(email) || !isString(password) || !LOGIN_ROLES.includes(role)) {
    throw new HttpError(400, "Email, password and role are required");
  }
  // Same caps as signup: nothing longer can be a real credential, and it keeps bcrypt and the DB lookup cheap.
  if (email.length > MAX_EMAIL || password.length > 72) {
    throw new HttpError(401, "Invalid email or password");
  }

  const normalized = email.trim().toLowerCase();
  // Independent reads: do them together (one database round trip instead of two).
  const [locked, user] = await Promise.all([
    throttle.lockRemaining(normalized, req.ip),
    User.findOne({ email: normalized }).select("+passwordHash"),
  ]);
  if (locked) {
    throw new HttpError(429, "Too many failed attempts. Please try again later.", "ACCOUNT_LOCKED");
  }
  const passwordOk = await verifyPassword(password, user?.passwordHash, role);

  // Unknown email, Google-only account and wrong password all look the same.
  if (!user || !user.passwordHash || !passwordOk) {
    await throttle.recordFailure(normalized, req.ip);
    throw new HttpError(401, "Invalid email or password");
  }
  if (user.role !== role) return wrongRole(res, user.role);
  // Housekeeping that the response does not depend on.
  throttle.clear(normalized, req.ip).catch((err) => console.error(`Throttle clear failed: ${err.message}`));
  if (needsRehash(user.passwordHash, user.role)) {
    const old = user.passwordHash;
    hashPassword(password, user.role)
      .then((passwordHash) => User.updateOne({ _id: user._id, passwordHash: old }, { $set: { passwordHash } }))
      .catch((err) => console.error(`Password rehash failed: ${err.message}`));
  }

  return startSession(req, res, user);
};

// POST /api/auth/google  { credential, role }
// `credential` is the ID token the Google button gives the frontend.
// One endpoint covers both signup and login: unknown email -> account is created.
exports.googleAuth = async (req, res) => {
  const { credential, role } = req.body;

  if (!isString(credential) || !ROLES.includes(role)) {
    throw new HttpError(400, "Google credential and role are required");
  }
  if (credential.length > 4096) throw new HttpError(400, "Invalid Google credential");

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: process.env.GOOGLE_CLIENT_ID, // rejects tokens minted for another app
    });
    payload = ticket.getPayload();
  } catch {
    throw new HttpError(401, "Invalid Google credential");
  }

  if (!payload?.email || !payload.email_verified) {
    throw new HttpError(401, "Google account email is not verified");
  }

  const email = payload.email.toLowerCase();
  let user =
    (await User.findOne({ googleId: payload.sub }).select("+passwordHash")) ||
    (await User.findOne({ email }).select("+passwordHash"));

  if (!user) {
    user = await createUnique({
      email,
      googleId: payload.sub,
      name: googleName(payload),
      avatar: payload.picture,
      role,
      authProvider: "google",
    }, "Account already exists, please try again");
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
    // Revoke every token issued before linking (e.g. a pre-registrant's), recruiter and candidate alike.
    user.recruiterSessions = [];
    user.session = undefined;
    user.name = user.name || googleName(payload);
    user.avatar = user.avatar || payload.picture;
    await user.save();
    invalidateUser(user._id);
  }

  return startSession(req, res, user);
};

// GET /api/auth/me   (requireAuth runs first and sets req.user)
// Called as a tab unloads so another tab can take over at once instead of after the idle window.
exports.releaseTab = async (req, res) => {
  if (req.user.role === "candidate" && req.tabId) {
    await User.updateOne({ _id: req.user._id, "session.id": req.sessionId, "session.tab": req.tabId }, { $unset: { "session.tab": "" } });
    invalidateUser(req.user._id);
  }
  res.status(204).end();
};

exports.me = (req, res) => res.json({ user: req.user.toPublic() });

// POST /api/auth/logout
exports.logout = trackLogout(async (req, res) => {
  try {
    const payload = jwt.verify(req.cookies?.[COOKIE_NAME] || "", process.env.JWT_SECRET, { algorithms: ["HS256"] });
    if (payload.sid) {
      await User.updateOne({ _id: payload.sub, "session.id": payload.sid }, { $unset: { session: "" } });
      await User.updateOne({ _id: payload.sub }, { $pull: { recruiterSessions: { id: payload.sid } } });
      invalidateUser(payload.sub);
    }
  } catch {
    /* not signed in: nothing to release */
  }
  res.clearCookie(COOKIE_NAME, cookieBase);
  res.json({ message: "Logged out" });
});

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Every answer takes at least this long, whether or not the account exists, so response time cannot reveal it.
const RESET_MIN_MS = 1500;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// POST /api/auth/forgot-password  { email }  -> the same 200 answer whether or not the account exists.
// If mail cannot be delivered the caller is told so (503) instead of being promised a link that never comes.
exports.forgotPassword = async (req, res) => {
  const { email } = req.body;
  const message = "If an account with that email exists, a reset link has been sent.";
  const floor = sleep(RESET_MIN_MS);
  const done = async (fn) => {
    await floor;
    return fn();
  };
  if (!isString(email) || email.length > MAX_EMAIL || !EMAIL_RE.test(email.trim())) return done(() => res.json({ message }));
  // Server misconfiguration, independent of the address: safe to report.
  if (!mailConfigured()) {
    console.error("Password reset unavailable: SMTP_URL is not configured.");
    throw new HttpError(503, "Password reset email is temporarily unavailable. Please try again later.");
  }

  const user = await User.findOne({ email: email.trim().toLowerCase() }).select("+passwordHash");
  if (!user?.passwordHash) {
    await hashPassword("dummy-reset-work", "recruiter"); // stand-in for the token + DB writes of the real branch
    return done(() => res.json({ message }));
  }

  const token = crypto.randomBytes(32).toString("hex");
  await PasswordReset.deleteMany({ user: user._id }); // only the newest link works
  const reset = await PasswordReset.create({
    user: user._id,
    tokenHash: crypto.createHash("sha256").update(token).digest("hex"),
    expiresAt: new Date(Date.now() + RESET_MINUTES * 60 * 1000),
  });
  const base = (process.env.FRONTEND_URL || process.env.CLIENT_ORIGIN.split(",")[0]).trim().replace(/\/+$/, "");
  const link = `${base}/reset-password?token=${token}`;
  const first = esc((user.name || "").split(" ")[0] || "there");
  try {
    await sendMail({
      to: user.email,
      subject: "Reset your IdolHire password",
      text: `Hi ${(user.name || "").split(" ")[0] || "there"},\n\nWe received a request to reset the password for your IdolHire account. Open this link to choose a new password (valid for ${RESET_MINUTES} minutes, one use only):\n\n${link}\n\nIf you didn't request this, you can ignore this email; your password won't change.\n\n- The IdolHire team`,
      html: `<!doctype html><html><body style="margin:0;padding:24px;background:#f2ede0;font-family:Arial,Helvetica,sans-serif;color:#151510">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;background:#faf8f3;border:2px solid #151510">
<tr><td style="padding:20px 28px;border-bottom:2px solid #151510;font-size:18px;font-weight:bold;letter-spacing:1px"><span style="display:inline-block;width:10px;height:10px;background:#a82d20;border:2px solid #151510;margin-right:8px"></span>IDOLHIRE</td></tr>
<tr><td style="padding:28px">
<p style="margin:0 0 14px;font-size:16px">Hi ${first},</p>
<p style="margin:0 0 22px;font-size:15px;line-height:1.5">We received a request to reset the password for your IdolHire account. Click the button below to choose a new one.</p>
<p style="margin:0 0 22px"><a href="${link}" style="display:inline-block;background:#a82d20;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;letter-spacing:1px;padding:12px 24px;border:2px solid #151510">RESET PASSWORD</a></p>
<p style="margin:0 0 6px;font-size:13px;color:#555">This link expires in ${RESET_MINUTES} minutes and can only be used once.</p>
<p style="margin:0 0 18px;font-size:13px;color:#555">If you didn't request this, you can safely ignore this email; your password won't change.</p>
<p style="margin:0;font-size:12px;color:#777;word-break:break-all">Button not working? Paste this link into your browser:<br>${link}</p>
</td></tr></table></td></tr></table></body></html>`,
    });
  } catch (err) {
    console.error(`Reset mail failed: ${err.message}`);
    await PasswordReset.deleteOne({ _id: reset._id }).catch(() => {});
    await floor;
    throw new HttpError(503, "We couldn't send the reset email. Please try again in a few minutes.");
  }
  return done(() => res.json({ message }));
};

// POST /api/auth/reset-password  { token, password }
exports.resetPassword = async (req, res) => {
  const { token, password } = req.body;
  if (!isString(token) || !/^[a-f0-9]{64}$/.test(token)) throw new HttpError(400, "This reset link is invalid or has expired.");
  if (!isString(password) || password.length < 8 || password.length > 72) {
    throw new HttpError(400, "Password must be 8-72 characters");
  }
  // Atomic find-and-delete makes the token single-use.
  const record = await PasswordReset.findOneAndDelete({
    tokenHash: crypto.createHash("sha256").update(token).digest("hex"),
    expiresAt: { $gt: new Date() },
  });
  if (!record) throw new HttpError(400, "This reset link is invalid or has expired.");

  const owner = await User.findById(record.user).select("role");
  const user = await User.findByIdAndUpdate(
    record.user,
    {
      $set: { passwordHash: await hashPassword(password, owner?.role), recruiterSessions: [] },
      $unset: { session: "" }, // signs out every existing session, recruiter and candidate
    },
    { returnDocument: "after" }
  );
  if (user) {
    invalidateUser(user._id);
    await PasswordReset.deleteMany({ user: user._id });
    await throttle.clearAccount(user.email);
  }
  res.clearCookie(COOKIE_NAME, cookieBase);
  return res.json({ message: "Password updated. Please sign in." });
};

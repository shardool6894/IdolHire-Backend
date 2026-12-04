const LoginThrottle = require("../models/loginThrottle");

const MAX_FAILURES = Number(process.env.LOGIN_MAX_FAILURES) || 8;
const LOCK_MS = (Number(process.env.LOGIN_LOCK_MINUTES) || 15) * 60 * 1000;

const normalize = (email) => String(email).trim().toLowerCase();
// Keyed by IP + email, so someone hammering an account from their own IP locks only themselves out,
// not the real user (e.g. a candidate in the middle of an exam).
const keyOf = (email, ip) => `${String(ip || "unknown")}|${normalize(email)}`;

// Seconds left on the lock, or 0.
async function lockRemaining(email, ip) {
  const doc = await LoginThrottle.findOne({ email: keyOf(email, ip) }).lean();
  return doc?.lockedUntil && doc.lockedUntil.getTime() > Date.now() ? Math.ceil((doc.lockedUntil.getTime() - Date.now()) / 1000) : 0;
}

// Atomic increment; the attempt that reaches MAX_FAILURES starts the lock.
async function recordFailure(email, ip) {
  const key = keyOf(email, ip);
  const doc = await LoginThrottle.findOneAndUpdate(
    { email: key },
    { $inc: { failures: 1 }, $set: { account: normalize(email), expireAt: new Date(Date.now() + LOCK_MS) } },
    { upsert: true, returnDocument: "after" }
  );
  if (doc.failures >= MAX_FAILURES && !(doc.lockedUntil && doc.lockedUntil.getTime() > Date.now())) {
    await LoginThrottle.updateOne({ email: key }, { $set: { lockedUntil: new Date(Date.now() + LOCK_MS), failures: 0 } });
  }
}

const clear = (email, ip) => LoginThrottle.deleteOne({ email: keyOf(email, ip) });
// Every IP's counter for this account (after a password reset).
const clearAccount = (email) => LoginThrottle.deleteMany({ account: normalize(email) });

module.exports = { lockRemaining, recordFailure, clear, clearAccount, MAX_FAILURES };

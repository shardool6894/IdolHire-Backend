const LoginThrottle = require("../models/loginThrottle");

const MAX_FAILURES = Number(process.env.LOGIN_MAX_FAILURES) || 8;
const LOCK_MS = (Number(process.env.LOGIN_LOCK_MINUTES) || 15) * 60 * 1000;

const normalize = (email) => String(email).trim().toLowerCase();

// Seconds left on the lock, or 0.
async function lockRemaining(email) {
  const doc = await LoginThrottle.findOne({ email: normalize(email) }).lean();
  return doc?.lockedUntil && doc.lockedUntil.getTime() > Date.now() ? Math.ceil((doc.lockedUntil.getTime() - Date.now()) / 1000) : 0;
}

// Atomic increment; the attempt that reaches MAX_FAILURES starts the lock.
async function recordFailure(email) {
  const key = normalize(email);
  const doc = await LoginThrottle.findOneAndUpdate(
    { email: key },
    { $inc: { failures: 1 }, $set: { expireAt: new Date(Date.now() + LOCK_MS) } },
    { upsert: true, returnDocument: "after" }
  );
  if (doc.failures >= MAX_FAILURES && !(doc.lockedUntil && doc.lockedUntil.getTime() > Date.now())) {
    await LoginThrottle.updateOne({ email: key }, { $set: { lockedUntil: new Date(Date.now() + LOCK_MS), failures: 0 } });
  }
}

const clear = (email) => LoginThrottle.deleteOne({ email: normalize(email) });

module.exports = { lockRemaining, recordFailure, clear, MAX_FAILURES };

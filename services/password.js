// Password hashing. Uses native bcrypt, which runs on the libuv thread pool; the old pure-JS bcryptjs ran on the
// main thread, so every login stalled all other requests for ~300 ms. New hashes are bcrypt-compatible with the old
// ones, so existing accounts keep working. Candidates use a lower cost (10) because thousands sign in within
// minutes at the start of an exam; recruiters keep 12. A login with an older, costlier hash is quietly upgraded.
const bcrypt = require("bcrypt");

const ROUNDS = {
  candidate: Number(process.env.BCRYPT_ROUNDS_CANDIDATE) || 10,
  recruiter: Number(process.env.BCRYPT_ROUNDS_RECRUITER) || 12,
};
const roundsFor = (role) => ROUNDS[role] ?? ROUNDS.recruiter;

const hashPassword = (password, role) => bcrypt.hash(password, roundsFor(role));

// A hash of a throwaway password per cost, so a login for an unknown email takes about as long as a real one.
const dummies = {};
const dummyHash = (role) => (dummies[roundsFor(role)] ??= bcrypt.hash("not-a-real-password", roundsFor(role)));

// `hash` may be missing (unknown email, Google-only account): compare against the dummy and return false.
async function verifyPassword(password, hash, role) {
  if (!hash) {
    await bcrypt.compare(password, await dummyHash(role));
    return false;
  }
  return bcrypt.compare(password, hash);
}

// True when a stored hash costs more than we now use for this role.
const needsRehash = (hash, role) => {
  try {
    return bcrypt.getRounds(hash) > roundsFor(role);
  } catch {
    return false;
  }
};

module.exports = { hashPassword, verifyPassword, needsRehash };

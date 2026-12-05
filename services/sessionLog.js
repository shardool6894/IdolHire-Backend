const jwt = require("jsonwebtoken");
const SessionLog = require("../models/sessionLog");
const { COOKIE_NAME } = require("../middleware/auth");

// Login/logout history for the recruiter's monitoring view, added by wrapping the auth handlers so
// the handlers themselves stay free of logging code. Every wrapper is failure-safe: a logging problem
// is printed and never changes what the user sees.
const safely = async (fn) => {
  try {
    await fn();
  } catch (err) {
    console.error(`Session log failed: ${err.message}`);
  }
};

// Wraps startSession(req, res, user, status). After a successful candidate login, records the new sign-in
// and closes the one it replaced (logout time = the last time that session was seen).
function trackLogin(startSession) {
  return async function trackedStartSession(req, res, user, status) {
    const previous = user.session?.id ? { id: user.session.id, lastSeenAt: user.session.lastSeenAt } : null;
    const result = await startSession(req, res, user, status);
    if (user.role !== "candidate" || res.statusCode >= 400) return result;
    // Written after the response is on its way: the sign-in log is for the recruiter's monitor, not for the candidate.
    const session = user.session; // set by startSession once the claim succeeded
    if (session?.id) {
      safely(async () => {
        if (previous && previous.id !== session.id) {
          await SessionLog.updateOne(
            { sid: previous.id, loggedOutAt: { $exists: false } },
            { $set: { loggedOutAt: previous.lastSeenAt ?? new Date(), endedBy: previous.lastSeenAt ? "timeout" : "replaced" } }
          );
        }
        await SessionLog.create({ user: user._id, sid: session.id, loggedInAt: session.loggedInAt ?? new Date() });
      });
    }
    return result;
  };
}

// Wraps the logout handler: stamps the logout time on the signed-in session's record.
function trackLogout(logout) {
  return async function trackedLogout(req, res, ...rest) {
    let sid = null;
    try {
      sid = jwt.verify(req.cookies?.[COOKIE_NAME] || "", process.env.JWT_SECRET, { algorithms: ["HS256"] }).sid ?? null;
    } catch {
      /* not signed in */
    }
    const result = await logout(req, res, ...rest);
    if (sid) {
      await safely(() =>
        SessionLog.updateOne({ sid, loggedOutAt: { $exists: false } }, { $set: { loggedOutAt: new Date(), endedBy: "logout" } })
      );
    }
    return result;
  };
}

module.exports = { trackLogin, trackLogout };

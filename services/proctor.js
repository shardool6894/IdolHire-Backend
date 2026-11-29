const Attempt = require("../models/attempt");
const ProctorEvent = require("../models/proctorEvent");

// Never throws: logging must not break a request.
async function logEvent({ userId, attemptId, type, details, req, at }) {
  try {
    let attempt = attemptId;
    // No attempt given (e.g. a blocked login): attach to the candidate's running attempt, if any.
    if (!attempt) {
      const open = await Attempt.findOne({ candidate: userId, submittedAt: { $exists: false }, expiresAt: { $gt: new Date() } })
        .sort({ startedAt: -1 })
        .select("_id");
      attempt = open?._id;
    }
    const now = Date.now();
    const t = at && Math.abs(now - new Date(at).getTime()) < 5 * 60 * 1000 ? new Date(at) : new Date(now);
    return await ProctorEvent.create({
      user: userId,
      attempt,
      type,
      at: t,
      details: typeof details === "string" ? details.slice(0, 300) : undefined,
      ip: req?.ip,
      userAgent: req?.headers?.["user-agent"]?.slice(0, 300),
    });
  } catch (err) {
    console.error(`Proctor log failed: ${err.message}`);
  }
}

module.exports = { logEvent };

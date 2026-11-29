const Attempt = require("../models/attempt");
const ProctorEvent = require("../models/proctorEvent");

// Never throws: logging must not break a request.
const SOURCES = ["same_field", "other_field", "page_text", "none"];
const num = (v) => (Number.isFinite(v) ? Math.round(v) : undefined);

// Only whitelisted, type-checked fields from the client are kept.
function cleanMeta(m) {
  if (!m || typeof m !== "object") return undefined;
  return {
    pastedText: typeof m.pastedText === "string" ? m.pastedText.slice(0, 2000) : undefined,
    pastedLength: num(m.pastedLength),
    wasOnScreen: typeof m.wasOnScreen === "boolean" ? m.wasOnScreen : undefined,
    source: SOURCES.includes(m.source) ? m.source : undefined,
    fieldBefore: num(m.fieldBefore),
    fieldAfter: num(m.fieldAfter),
    netChange: num(m.netChange),
  };
}

async function logEvent({ userId, attemptId, type, details, meta, req, at }) {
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
      meta: cleanMeta(meta),
      details: typeof details === "string" ? details.slice(0, 300) : undefined,
      ip: req?.ip,
      userAgent: req?.headers?.["user-agent"]?.slice(0, 300),
    });
  } catch (err) {
    console.error(`Proctor log failed: ${err.message}`);
  }
}

module.exports = { logEvent };

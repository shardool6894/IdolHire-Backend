const mongoose = require("mongoose");

// One candidate sign-in, kept for the recruiter's monitoring view. Never sent to candidates.
// loggedOutAt is set on an explicit logout. If the session just went idle it is set to the last time it was
// seen when the next login replaces it; until then (still open) it stays empty.
const sessionLogSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true }, // indexed by { user, loggedInAt } below
    sid: { type: String, required: true, index: true },
    loggedInAt: { type: Date, required: true },
    loggedOutAt: { type: Date },
    endedBy: { type: String, enum: ["logout", "timeout", "replaced"] },
  },
  { timestamps: false }
);

// Dashboard loads logs for many users newest-first; this serves the filter and the sort from the index.
sessionLogSchema.index({ user: 1, loggedInAt: -1 });
// Old sign-ins expire on their own (SESSION_LOG_TTL_DAYS, default 180) so the collection cannot grow forever.
sessionLogSchema.index({ loggedInAt: 1 }, { expireAfterSeconds: (Number(process.env.SESSION_LOG_TTL_DAYS) || 180) * 86400 });

module.exports = mongoose.models.SessionLog || mongoose.model("SessionLog", sessionLogSchema);

const mongoose = require("mongoose");

const TYPES = [
  "tab_switch", "window_blur", "window_focus", "copy", "paste", "cut", "context_menu",
  "fullscreen_exit", "devtools_shortcut", "print_attempt", "rapid_input", "offline",
  "multiple_login_attempt", "session_conflict", "unusual_activity",
];

// One flagged event, kept for recruiter review. Never changes the attempt's state.
const proctorEventSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    attempt: { type: mongoose.Schema.Types.ObjectId, ref: "Attempt" }, // indexed by { attempt, type } below
    type: { type: String, enum: TYPES, required: true },
    at: { type: Date, default: Date.now }, // when it happened (client-reported times are clamped server-side)
    details: { type: String, maxlength: 300 },
    // Extra context for paste events (what was pasted and what changed on screen).
    meta: {
      pastedText: { type: String, maxlength: 2000 },
      pastedLength: { type: Number },
      wasOnScreen: { type: Boolean }, // pasted text already visible/typed somewhere on the page before the paste
      source: { type: String, enum: ["same_field", "other_field", "page_text", "none"] },
      fieldBefore: { type: Number }, // characters in the target field before / after the paste
      fieldAfter: { type: Number },
      netChange: { type: Number }, // fieldAfter - fieldBefore (less than pastedLength if a selection was replaced)
    },
    ip: { type: String, maxlength: 64 },
    userAgent: { type: String, maxlength: 300 },
  },
  { timestamps: false }
);

// Flag counts ($match attempt + type != window_focus, $group by attempt) are answered from this index alone
// without reading the (fat, pastedText-carrying) documents. window_focus events are by far the most numerous.
proctorEventSchema.index({ attempt: 1, type: 1 });
// Old events expire on their own (PROCTOR_EVENT_TTL_DAYS, default 180) so the collection cannot grow forever.
proctorEventSchema.index({ at: 1 }, { expireAfterSeconds: (Number(process.env.PROCTOR_EVENT_TTL_DAYS) || 180) * 86400 });

const Model = mongoose.models.ProctorEvent || mongoose.model("ProctorEvent", proctorEventSchema);
Model.TYPES = TYPES;
module.exports = Model;

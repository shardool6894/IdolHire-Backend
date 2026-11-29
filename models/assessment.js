const mongoose = require("mongoose");
const { usesAiSplit, AI_SPLIT } = require("../config/interviewTypes");

// A recruiter-written question that replaces one seeded slot (0-9) of this assessment only.
const overrideSchema = new mongoose.Schema(
  {
    index: { type: Number, required: true, min: 0, max: AI_SPLIT.total - 1 },
    prompt: { type: String, required: true, trim: true, maxlength: 2000 },
    guidance: { type: String, trim: true, maxlength: 2000 }, // recruiter-only, like seeded guidance
    axis: { type: String, trim: true, maxlength: 60 },
  },
  { _id: false }
);

const assessmentSchema = new mongoose.Schema(
  {
    recruiter: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    questionSequence: { type: mongoose.Schema.Types.ObjectId, ref: "QuestionSequence", required: true },
    durationMinutes: { type: Number, required: true, min: 1, max: 480 },
    typeOfInterview: { type: String, enum: ["SDE", "Non-SDE", "Aptitude"], default: "Non-SDE", required: true },
    // Short code the recruiter shares with candidates, e.g. "K7QM-X2RT".
    token: { type: String, required: true, unique: true },
    status: { type: String, enum: ["OPEN", "CLOSED"], default: "OPEN" },
    // Replacements for individual seeded questions. Empty = the sequence as seeded.
    questionOverrides: { type: [overrideSchema], default: [] },
  },
  { timestamps: true }
);

// The questions this assessment really asks: the sequence's questions with any custom ones swapped in.
// A replaced slot keeps its aiAllowed value, so the total (10) and the 5 + 5 split never change.
// Needs `questionSequence` populated with its questions. Everything that serves, enforces or scores
// questions must go through this, never through the raw sequence.
assessmentSchema.methods.effectiveQuestions = function () {
  const base = (this.questionSequence?.questions ?? []).map((q) => (typeof q.toObject === "function" ? q.toObject() : { ...q }));
  for (const o of this.questionOverrides ?? []) {
    if (!base[o.index]) continue;
    base[o.index] = { aiAllowed: base[o.index].aiAllowed, prompt: o.prompt, guidance: o.guidance, axis: o.axis, custom: true };
  }
  return base;
};

// Only these fields ever leave the server.
assessmentSchema.methods.toPublic = function () {
  return {
    id: this._id,
    token: this.token,
    durationMinutes: this.durationMinutes,
    typeOfInterview: this.typeOfInterview,
    status: this.status,
    // 10-question format for SDE / Non-SDE: 5 without AI, then 5 with AI.
    customQuestionCount: this.questionOverrides?.length ?? 0,
    format: usesAiSplit(this.typeOfInterview) ? { ...AI_SPLIT } : undefined,
    createdAt: this.createdAt,
    // Only present when questionSequence was populated.
    questionSequence: this.questionSequence?.name
      ? { id: this.questionSequence._id, name: this.questionSequence.name }
      : undefined,
  };
};

module.exports = mongoose.models.Assessment || mongoose.model("Assessment", assessmentSchema);
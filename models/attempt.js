const mongoose = require("mongoose");

// One line of the candidate <-> Helper conversation, tagged with the stage it belongs to.
const helperMessageSchema = new mongoose.Schema(
  {
    stage: { type: Number, required: true },
    role: { type: String, enum: ["candidate", "helper"], required: true },
    content: { type: String, required: true },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

// The AI service's score for one answered stage (0-5) and the reason, which is safe to show the candidate.
const evaluationSchema = new mongoose.Schema(
  {
    stage: { type: Number, required: true },
    score: { type: Number, required: true, min: 0, max: 5 },
    rationale: { type: String, required: true },
  },
  { _id: false }
);

// One candidate's go at one assessment.
const attemptSchema = new mongoose.Schema(
  {
    assessment: { type: mongoose.Schema.Types.ObjectId, ref: "Assessment", required: true },
    candidate: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    startedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true }, // startedAt + duration, fixed when the attempt starts
    submittedAt: { type: Date },
    // Written answers, in stage order. Stages are answered one at a time and answers are
    // final, so this array only ever grows and `answers.length` is the current stage.
    answers: { type: [String], default: [] },
    // Stages where the Helper is locked (the candidate clicked "I'm ready to answer" or answered).
    // Stages the candidate chose to skip: stored as an empty answer, scored 0 without calling the AI.
    skippedStages: { type: [Number], default: [] },
    lockedStages: { type: [Number], default: [] },
    helperMessages: { type: [helperMessageSchema], default: [] },
    // Stages where the candidate actually asked the Helper something (only ever AI-enabled stages).
    aiUsedStages: { type: [Number], default: [] },
    // Filled in as answers are graded, and once more when the test is submitted.
    evaluations: { type: [evaluationSchema], default: [] },
    overallFeedback: { type: String }, // closing summary, safe to show the candidate
    improvementAreas: { type: [String], default: [] }, // what to work on, safe to show the candidate
    aiTokensUsed: { type: Number, default: 0, min: 0 }, // tokens the Helper used for this attempt
    aiSteeringScore: { type: Number, min: 1, max: 5 }, // how well they used the Helper (recruiter only)
    aiSteeringRationale: { type: String }, // recruiter only
  },
  { timestamps: true }
);

// A candidate can only attempt each assessment once.
attemptSchema.index({ assessment: 1, candidate: 1 }, { unique: true });

module.exports = mongoose.models.Attempt || mongoose.model("Attempt", attemptSchema);

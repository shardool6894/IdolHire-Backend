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

// A follow-up the AI wrote for THIS candidate at `stage`, from their answer to the question before it. The examiner
// only chose how many follow-ups there are; everything else here is the AI's. Shown to the recruiter after the test.
const followUpSchema = new mongoose.Schema(
  {
    stage: { type: Number, required: true },
    prompt: { type: String, maxlength: 2000 }, // the question the candidate saw (empty when notAsked)
    guidance: { type: String, maxlength: 2000 }, // grading notes, recruiter only
    difficulty: { type: String, enum: ["easy", "medium", "hard"] }, // chosen from how correct and deep the last answer was
    reason: { type: String, maxlength: 500 }, // why it was asked ("To test understanding of ...")
    basis: { type: String, maxlength: 800 }, // the AI's judgement of the answer it built on
    fallback: { type: Boolean, default: false }, // the AI could not write one, so a standard question was used
    notAsked: { type: Boolean, default: false }, // not asked because the candidate skipped an earlier question in the group
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

// One press of "Run" in the code sandbox, kept for the coding data export.
const codeRunSchema = new mongoose.Schema(
  {
    stage: { type: Number, required: true },
    language: String,
    status: String,
    error: Boolean,
    exitCode: Number,
    timeMs: Number,
    output: { type: String, maxlength: 2000 },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

// How the final submission of a coding stage did against its test cases. Hidden inputs/outputs are never stored here.
const testResultSchema = new mongoose.Schema(
  {
    stage: { type: Number, required: true },
    language: String,
    passed: Number,
    total: Number,
    score: Number,
    compileError: { type: String, maxlength: 1000 },
    cases: [
      new mongoose.Schema(
        { index: Number, sample: Boolean, verdict: String, timeMs: Number, memoryKb: Number },
        { _id: false }
      ),
    ],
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
    gradingClaimedAt: { type: Date }, // services/gradingSweeper.js: which instance is finishing this attempt
    gradingTries: { type: Number, default: 0 },
    // Written answers, in stage order. Stages are answered one at a time and answers are
    // final, so this array only ever grows and `answers.length` is the current stage.
    answers: { type: [String], default: [] },
    // When each answer was submitted (parallel to `answers`). Used for per-section time in the AI vs No-AI
    // comparison. Attempts made before this existed have none, and their section times are left out.
    answeredAt: { type: [Date], default: [] },
    // Stages where the Helper is locked (the candidate clicked "I'm ready to answer" or answered).
    // Stages the candidate chose to skip: stored as an empty answer, scored 0 without calling the AI.
    skippedStages: { type: [Number], default: [] },
    lockedStages: { type: [Number], default: [] },
    helperMessages: { type: [helperMessageSchema], default: [] },
    followUps: { type: [followUpSchema], default: [] }, // see followUpSchema
    testResults: { type: [testResultSchema], default: [] }, // coding stages, one per graded submission
    codeRuns: { type: [codeRunSchema], default: [] }, // sandbox runs (capped at 200 per attempt)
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
// Candidate-first lookups of the running attempt (services/proctor.js, routes/sandbox.js).
attemptSchema.index({ candidate: 1, submittedAt: 1, expiresAt: 1 });
// The results page lists one assessment's attempts newest first, one page at a time.
attemptSchema.index({ assessment: 1, createdAt: -1 });
// The grading sweeper looks for recently submitted attempts.
attemptSchema.index({ submittedAt: 1 });

module.exports = mongoose.models.Attempt || mongoose.model("Attempt", attemptSchema);

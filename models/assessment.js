const mongoose = require("mongoose");
const { usesAiSplit, AI_SPLIT, MAX_QUESTIONS, MAX_FOLLOW_UPS, splitFor, buildSlots, expandWithFollowUps } = require("../config/interviewTypes");

// A recruiter-written question that replaces one seeded slot (0-9) of this assessment only.
const overrideSchema = new mongoose.Schema(
  {
    index: { type: Number, required: true, min: 0, max: MAX_QUESTIONS - 1 },
    prompt: { type: String, required: true, trim: true, maxlength: 2000 },
    guidance: { type: String, trim: true, maxlength: 2000 }, // recruiter-only, like seeded guidance
    axis: { type: String, trim: true, maxlength: 60 },
  },
  { _id: false }
);

// A follow-up the examiner approved, asked straight after main question `index` (0-based main slot).
const followUpSchema = new mongoose.Schema(
  {
    index: { type: Number, required: true, min: 0, max: MAX_QUESTIONS - 1 },
    prompt: { type: String, required: true, trim: true, maxlength: 2000 },
    guidance: { type: String, trim: true, maxlength: 2000 }, // recruiter-only
  },
  { _id: false }
);

// Snapshot of the aptitude (multiple-choice) questions chosen at creation. They run first in every interview.
const aptitudeQuestionSchema = new mongoose.Schema(
  {
    prompt: { type: String, required: true },
    options: { type: [String], required: true },
    correctIndex: { type: Number, required: true },
    axis: { type: String },
    guidance: { type: String },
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
    // Optional schedule. Before startsAt candidates can't enter; at endsAt every running attempt is
    // cut off (an attempt's expiry is capped at endsAt). Both unset = open whenever status is OPEN.
    startsAt: { type: Date },
    endsAt: { type: Date },
    // Replacements for individual seeded questions. Empty = the sequence as seeded.
    // How many questions are asked. Unset on assessments created before this existed (they ask the whole sequence).
    questionCount: { type: Number, min: 1, max: MAX_QUESTIONS },
    questionOverrides: { type: [overrideSchema], default: [] },
    // How many approved follow-ups each main question has (0-4, can differ per question): [n for Q1, n for Q2, ...].
    // Empty = no follow-ups.
    followUpCounts: { type: [{ type: Number, min: 0, max: MAX_FOLLOW_UPS }], default: [] },
    followUps: { type: [followUpSchema], default: [] },
    aptitudeQuestions: { type: [aptitudeQuestionSchema], default: [] },
  },
  { timestamps: true }
);

// "unscheduled" | "upcoming" | "live" | "ended", from the schedule alone (status is separate).
assessmentSchema.methods.phase = function (now = Date.now()) {
  if (!this.startsAt && !this.endsAt) return "unscheduled";
  if (this.startsAt && now < this.startsAt.getTime()) return "upcoming";
  if (this.endsAt && now >= this.endsAt.getTime()) return "ended";
  return "live";
};

// The questions this assessment really asks: the sequence's questions with any custom ones swapped in.
// A replaced slot keeps its aiAllowed value, so the total (10) and the 5 + 5 split never change.
// Needs `questionSequence` populated with its questions. Everything that serves, enforces or scores
// questions must go through this, never through the raw sequence.
assessmentSchema.methods.effectiveQuestions = function () {
  const base = (this.questionSequence?.questions ?? []).map((q) => (typeof q.toObject === "function" ? q.toObject() : { ...q }));
  if (!usesAiSplit(this.typeOfInterview)) return base.slice(0, this.questionCount ?? base.length);
  const aptitude = (this.aptitudeQuestions ?? []).map((q) => ({ ...(typeof q.toObject === "function" ? q.toObject() : q), aptitude: true, aiAllowed: false }));
  const main = buildSlots(base, this.questionCount ?? base.length, this.questionOverrides ?? []);
  return [...aptitude, ...expandWithFollowUps(main, (this.followUps ?? []).map((f) => (typeof f.toObject === "function" ? f.toObject() : f)))];
};

assessmentSchema.methods.formatWithFollowUps = function () {
  const main = this.questionCount ?? AI_SPLIT.total;
  const split = splitFor(main);
  const followUps = this.followUps ?? [];
  const noAiFollowUps = followUps.filter((f) => f.index < split.noAi).length;
  return {
    aptitude: this.aptitudeQuestions?.length ?? 0,
    noAi: split.noAi + noAiFollowUps,
    ai: split.ai + followUps.length - noAiFollowUps,
    total: main + followUps.length,
    mainQuestions: main,
    followUps: followUps.length,
  };
};

// Only these fields ever leave the server.
assessmentSchema.methods.toPublic = function () {
  return {
    id: this._id,
    token: this.token,
    durationMinutes: this.durationMinutes,
    typeOfInterview: this.typeOfInterview,
    status: this.status,
    startsAt: this.startsAt ?? null,
    endsAt: this.endsAt ?? null,
    phase: this.phase(),
    questionCount: this.questionCount ?? (usesAiSplit(this.typeOfInterview) ? AI_SPLIT.total : null),
    aptitudeCount: this.aptitudeQuestions?.length ?? 0,
    customQuestionCount: this.questionOverrides?.length ?? 0,
    // SDE / Non-SDE: the first half without AI, then the rest with AI. Follow-ups count in their main question's half.
    format: usesAiSplit(this.typeOfInterview) ? this.formatWithFollowUps() : undefined,
    followUpCounts: this.followUpCounts ?? [],
    createdAt: this.createdAt,
    // Only present when questionSequence was populated.
    questionSequence: this.questionSequence?.name
      ? { id: this.questionSequence._id, name: this.questionSequence.name }
      : undefined,
  };
};

module.exports = mongoose.models.Assessment || mongoose.model("Assessment", assessmentSchema);
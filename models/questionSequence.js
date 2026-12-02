const mongoose = require("mongoose");

// One stage of an assessment: an open-ended scenario the candidate answers in writing.
const questionSchema = new mongoose.Schema(
  {
    prompt: { type: String, required: true, trim: true, maxlength: 2000 },
    // Recruiter-only notes on what a strong answer covers. Never sent to candidates
    // or to the Helper, so neither can leak it.
    guidance: { type: String, trim: true, maxlength: 2000 },
    // Optional rubric axis for the scorer, e.g. "Technical Correctness". Blank = generic "Answer Quality".
    axis: { type: String, trim: true, maxlength: 60 },
    // What the candidate does: "code" (editor + judged against testCases), "design" (long structured written
    // answer, graded by the AI against `guidance` as a rubric) or "written". Unset = "code" in SDE, else "written".
    kind: { type: String, enum: ["code", "design", "written"] },
    // Judged like HackerRank/LeetCode: candidate code reads stdin and prints to stdout. Hidden cases are never
    // sent to candidates. Score = 5 * passed / total.
    testCases: {
      type: [new mongoose.Schema({
        input: { type: String, default: "", maxlength: 2_000_000 },
        expected: { type: String, required: true, maxlength: 2_000_000 },
        hidden: { type: Boolean, default: false },
      }, { _id: false })],
      default: undefined,
    },
    timeLimitMs: { type: Number, min: 500, max: 10000 },
    memoryLimitKb: { type: Number, min: 16000, max: 512000 },
    // Optional claim from an "AI copilot" that the candidate is expected to scrutinise. Shown to the
    // candidate with the question, and given to the scorer.
    trapClaim: { type: String, trim: true, maxlength: 1000 },
    // Whether the AI Helper may be used on this question. Default-deny. SDE / Non-SDE sequences must
    // be 10 questions: Q1-Q5 false, Q6-Q10 true (see config/interviewTypes.validateAiSplit).
    aiAllowed: { type: Boolean, default: false },
    // Multiple choice (aptitude interviews). A question with `options` is auto-graded: the candidate
    // picks one, and it is correct when the picked index equals `correctIndex`. `correctIndex` is
    // recruiter-only and must never be sent to candidates. `guidance` can hold the explanation.
    options: {
      type: [{ type: String, trim: true, minlength: 1, maxlength: 300 }],
      default: undefined,
      validate: {
        validator: (v) => v === undefined || (v.length >= 2 && v.length <= 6),
        message: "A multiple-choice question needs 2 to 6 options",
      },
    },
    correctIndex: {
      type: Number,
      min: 0,
      max: 5,
      validate: {
        validator: function (v) {
          if (v === undefined || v === null) return true;
          if (!Number.isInteger(v)) return false;
          const options = this && this.options;
          return !Array.isArray(options) || options.length === 0 || v < options.length;
        },
        message: "correctIndex must be a whole number that points at one of the options",
      },
    },
  },
  { _id: false }
);

const questionSequenceSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, unique: true, trim: true },
    // Restricts the sequence to specific roles so SDE and Manufacturing aren't mixed up.
    domain: { 
      type: String, 
      required: true, 
      enum: ['SDE', 'Manufacturing', 'Aptitude', 'General'],
      default: 'General'
    },
    // Background notes the Helper searches when answering hints. Paragraphs separated by a blank line.
    // Keep it neutral: it is given to the Helper, so don't put the answers in it.
    sourceMaterial: { type: String, maxlength: 20000 },
    questions: { type: [questionSchema], default: [] },
  },
  { timestamps: true }
);

module.exports =
  mongoose.models.QuestionSequence || mongoose.model("QuestionSequence", questionSequenceSchema);
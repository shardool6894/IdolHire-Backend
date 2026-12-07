const mongoose = require("mongoose");

// A question answered with code and judged against test cases (HackerRank / LeetCode style).
// The program reads stdin and prints stdout. `starterCode` already contains the input parsing, so the candidate
// only writes the function. Test cases marked `sample` are shown to the candidate; the rest stay on the server.
const testCaseSchema = new mongoose.Schema(
  {
    input: { type: String, default: "", maxlength: 1_000_000 },
    expected: { type: String, required: true, maxlength: 1_000_000 },
    sample: { type: Boolean, default: false },
    weight: { type: Number, default: 1, min: 0 },
  },
  { _id: false }
);

const CODING_LANGUAGES = ["javascript", "python", "java", "cpp"];
// A MongoDB document holds at most 16 MB and a whole sequence is one document that is re-read on every cache miss,
// so the test data is bounded: a clear error when saving beats a cryptic BSON-size failure (or a slow page) later.
const MAX_TEST_DATA_PER_QUESTION = 3_000_000; // characters; also one Judge0 request body (see codeRunner MAX_BATCH_BYTES)
const MAX_TEST_DATA_PER_SEQUENCE = 12_000_000;
const testDataChars = (cases) => (cases ?? []).reduce((sum, t) => sum + (t.input?.length ?? 0) + (t.expected?.length ?? 0), 0);

const codingSchema = new mongoose.Schema(
  {
    languages: { type: [{ type: String, enum: CODING_LANGUAGES }], default: CODING_LANGUAGES },
    timeLimitMs: { type: Number, default: 2000, min: 100, max: 10_000 }, // CPU time per test case, C++ baseline
    memoryLimitMb: { type: Number, default: 256, min: 16, max: 512 },
    compare: { type: String, enum: ["lines", "tokens"], default: "lines" },
    starterCode: { javascript: String, python: String, java: String, cpp: String },
    testCases: {
      type: [testCaseSchema],
      default: [],
      validate: [
        { validator: (v) => v.length >= 1 && v.length <= 20, message: "A coding question needs 1 to 20 test cases" },
        { validator: (v) => v.some((t) => t.sample), message: "Mark at least one test case as a sample" },
        { validator: (v) => testDataChars(v) <= MAX_TEST_DATA_PER_QUESTION, message: "A question's test inputs and outputs can total at most 3 MB" },
      ],
    },
  },
  { _id: false }
);

// One stage of an assessment: an open-ended scenario the candidate answers in writing.
const questionSchema = new mongoose.Schema(
  {
    prompt: { type: String, required: true, trim: true, maxlength: 2000 },
    // Recruiter-only notes on what a strong answer covers. Never sent to candidates
    // or to the Helper, so neither can leak it.
    guidance: { type: String, trim: true, maxlength: 2000 },
    // Optional rubric axis for the scorer, e.g. "Technical Correctness". Blank = generic "Answer Quality".
    axis: { type: String, trim: true, maxlength: 60 },
    // Optional claim from an "AI copilot" that the candidate is expected to scrutinise. Shown to the
    // candidate with the question, and given to the scorer.
    trapClaim: { type: String, trim: true, maxlength: 1000 },
    // Whether the AI Helper may be used on this question. Default-deny. SDE / Non-SDE sequences must
    // be 10 questions: Q1-Q5 false, Q6-Q10 true (see config/interviewTypes.validateAiSplit).
    aiAllowed: { type: Boolean, default: false },
    // Present = a coding question judged by test cases. Never sent to candidates whole: only the samples are.
    coding: { type: codingSchema, default: undefined },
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
    // Which SDE round this is. Lets recruiters pick a DSA, development (machine coding) or system design sequence.
    track: { type: String, enum: ["dsa", "development", "system-design"] },
    // Background notes the Helper searches when answering hints. Paragraphs separated by a blank line.
    // Keep it neutral: it is given to the Helper, so don't put the answers in it.
    sourceMaterial: { type: String, maxlength: 20000 },
    questions: {
      type: [questionSchema],
      default: [],
      validate: {
        validator: (qs) => qs.reduce((sum, q) => sum + testDataChars(q.coding?.testCases), 0) <= MAX_TEST_DATA_PER_SEQUENCE,
        message: "A sequence's test inputs and outputs can total at most 12 MB",
      },
    },
  },
  { timestamps: true }
);

module.exports =
  mongoose.models.QuestionSequence || mongoose.model("QuestionSequence", questionSequenceSchema);
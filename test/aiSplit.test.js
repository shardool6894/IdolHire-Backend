// Verifies the server refuses Helper (AI) calls on no-AI questions, without needing a database:
// the model and AI-service modules are replaced with in-memory fakes before the controller loads.
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const Module = require("node:module");

const resolve = (p) => require.resolve(path.join(__dirname, "..", p));
const fake = (p, exports) => {
  const id = resolve(p);
  const m = new Module(id);
  m.filename = id;
  m.exports = exports;
  m.loaded = true;
  require.cache[id] = m;
};

const { AI_SPLIT, validateAiSplit } = require("../config/interviewTypes");
const { errorHandler } = require("../middleware/errorHandler");
const questions = Array.from({ length: AI_SPLIT.total }, (_, i) => ({ prompt: `Q${i + 1}`, aiAllowed: i >= AI_SPLIT.noAi }));

let answersGiven = 0;
let helperCalls = 0;
const attempt = () => ({
  _id: "a".repeat(24), candidate: "u", submittedAt: undefined,
  expiresAt: new Date(Date.now() + 60_000), assessment: "x", answers: new Array(answersGiven).fill("ans"),
  lockedStages: [], helperMessages: [],
});

const assessmentFor = (type) => ({ typeOfInterview: type, questionSequence: { _id: "s", name: "S", questions }, effectiveQuestions: () => questions, questionsFor: () => questions });
let type = "SDE";
fake("models/attempt.js", {
  findOne: () => ({ select: async () => attempt() }),
  findOneAndUpdate: async () => ({}),
  updateOne: async () => ({}),
});
fake("services/assessmentCache.js", { getAssessmentById: async () => assessmentFor(type), getOpenAssessmentByToken: async () => assessmentFor(type) });
fake("models/proctorEvent.js", { TYPES: [], create: async () => ({}) });
fake("services/proctor.js", { logEvent: async () => {} });
fake("services/aiService.js", {
  AiServiceError: class extends Error {},
  askHelper: async () => { helperCalls++; return { reply: "a hint", tokens: 0 }; },
});

const { askHelperHint, lockHelper } = require("../controllers/attempts");

const call = async (fn) => {
  const out = { status: 200, body: null };
  const res = { status: (c) => ((out.status = c), res), json: (b) => ((out.body = b), res) };
  // Controllers throw HttpError; the central error handler turns it into the response, as in the real app.
  const req = { params: { id: "a".repeat(24) }, user: { _id: "u" }, body: { message: "help?" }, method: "POST", originalUrl: "/" };
  const next = (e) => errorHandler(e, req, res, () => {});
  await fn(req, res, next).catch(next);
  return out;
};

test("seeded shape: Q1-5 no AI, Q6-10 AI", () => assert.strictEqual(validateAiSplit(questions), null));
test("wrong shapes are rejected", () => {
  assert.ok(validateAiSplit(questions.slice(0, 9)));
  assert.ok(validateAiSplit([...questions].reverse()));
});

for (const t of ["SDE", "Non-SDE"]) {
  test(`${t}: Helper request on Q1-Q5 -> 403 and the AI service is never called`, async () => {
    type = t;
    helperCalls = 0;
    for (let i = 0; i < AI_SPLIT.noAi; i++) {
      answersGiven = i;
      const r = await call(askHelperHint);
      assert.strictEqual(r.status, 403, `Q${i + 1}`);
      assert.strictEqual(r.body.code, "AI_NOT_ALLOWED");
    }
    assert.strictEqual(helperCalls, 0);
  });
  test(`${t}: Helper request on Q6-Q10 -> allowed`, async () => {
    type = t;
    helperCalls = 0;
    for (let i = AI_SPLIT.noAi; i < AI_SPLIT.total; i++) {
      answersGiven = i;
      const r = await call(askHelperHint);
      assert.strictEqual(r.status, 200, `Q${i + 1}`);
    }
    assert.strictEqual(helperCalls, AI_SPLIT.ai);
  });
}

test("lock on a no-AI stage is a harmless no-op", async () => {
  type = "SDE"; answersGiven = 0;
  assert.deepStrictEqual((await call(lockHelper)).body, { locked: true });
});

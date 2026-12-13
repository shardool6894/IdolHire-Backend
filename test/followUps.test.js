// AI follow-ups: the examiner picks only HOW MANY per main question (0-4, can differ). The AI writes each one live
// from the candidate's answer. 5 main questions x 4 follow-ups = 25 stages, in the right order and AI half.
const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");

const aiCalls = [];
let aiImpl = null;
const store = new Map(); // attempt id -> attempt document
const stubs = {
  mongoose: (() => {
    class Schema {
      constructor(def) { this.def = def; this.methods = {}; }
      index() {}
    }
    Schema.Types = { ObjectId: "ObjectId" };
    return { Schema, models: {}, model: (name, schema) => ({ schema }) };
  })(),
  "./aiService": { nextQuestion: async (args) => { aiCalls.push(args); return aiImpl(args); } },
  "../models/attempt": {
    // Only the first writer wins: the filter carries { "followUps.stage": { $ne: stage } }.
    findOneAndUpdate: async (filter, update) => {
      const a = store.get(String(filter._id));
      if (a.followUps.some((f) => f.stage === filter["followUps.stage"].$ne)) return null;
      a.followUps.push(update.$push.followUps);
      return a;
    },
    findById: (id) => ({ select: () => ({ lean: async () => store.get(String(id)) }) }),
  },
};
let sequence = null;
stubs["../models/questionSequence"] = { findById: () => ({ select: () => ({ lean: async () => sequence }) }) };
const orig = Module._load;
Module._load = function (req, ...a) {
  if (Object.hasOwn(stubs, req) && ["mongoose", "./aiService", "../models/questionSequence", "../models/attempt"].includes(req)) return stubs[req];
  return orig.call(this, req, ...a);
};
const { schema } = require("../models/assessment");
const Assessment = require("../models/assessment");
const { createAssessment } = require("../services/assessmentService");
const { validateFollowUpCounts, expandWithFollowUps } = require("../config/interviewTypes");
const { ensureFollowUp, slotsAfter, notAskedDocs, mainStageOf, FALLBACK_QUESTIONS } = require("../services/followUps");

const seeded = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({ prompt: `Main ${i + 1}`, guidance: `g${i + 1}`, axis: "A", aiAllowed: i >= Math.ceil(n / 2), ...extra }));
const slots5 = seeded(5);
const doc = (type, counts, n = 5) => {
  const { value, error } = validateFollowUpCounts(counts, seeded(n));
  assert.ifError(error);
  const d = { typeOfInterview: type, questionSequence: { questions: seeded(n) }, questionCount: n, questionOverrides: [], aptitudeQuestions: [], followUpCounts: value };
  d.effectiveQuestions = schema.methods.effectiveQuestions;
  d.questionsFor = schema.methods.questionsFor;
  return d;
};
const newAttempt = (extra = {}) => {
  const a = { _id: `att${store.size}`, answers: [], followUps: [], ...extra };
  store.set(a._id, a);
  return a;
};

test("5 main questions with 4 follow-ups each make 25 stages; each main is followed by its empty follow-up slots", () => {
  const q = doc("SDE", [4, 4, 4, 4, 4]).effectiveQuestions();
  assert.strictEqual(q.length, 25);
  assert.deepStrictEqual(q.slice(0, 5).map((x) => x.prompt ?? "(AI)"), ["Main 1", "(AI)", "(AI)", "(AI)", "(AI)"]);
  assert.strictEqual(q[5].prompt, "Main 2");
  assert.ok(q.filter((x) => x.followUp).every((x) => !x.prompt && typeof x.followUpOf === "number" && x.followUpTotal === 4));
});

test("each main question can have its own number of follow-ups (1, 4, 0, 2, 3 = 15 stages)", () => {
  const q = doc("SDE", [1, 4, 0, 2, 3]).effectiveQuestions();
  assert.strictEqual(q.length, 15);
  assert.deepStrictEqual(q.map((x) => (x.followUp ? "f" : "M")).join(""), "MfMffffMMffMfff");
  assert.deepStrictEqual(q.filter((x) => x.followUp).map((x) => x.followUpOf), [0, 1, 1, 1, 1, 3, 3, 4, 4, 4]);
  assert.deepStrictEqual(q.filter((x) => x.followUp).map((x) => [x.followUpNumber, x.followUpTotal]).slice(0, 5), [[1, 1], [1, 4], [2, 4], [3, 4], [4, 4]]);
});

test("follow-ups inherit the AI half of their main question, so no-AI always comes before AI", () => {
  const q = doc("Non-SDE", [2, 1, 3, 0, 2]).effectiveQuestions();
  const flags = q.map((x) => x.aiAllowed);
  assert.strictEqual(flags.length, 13);
  assert.deepStrictEqual(flags, [...flags].sort((a, b) => Number(a) - Number(b)));
  assert.strictEqual(q[1].aiAllowed, false);
  assert.strictEqual(q[12].aiAllowed, true);
});

test("the format counts follow-ups in their main question's half", () => {
  const f = schema.methods.formatWithFollowUps.call({ questionCount: 5, followUpCounts: [1, 4, 0, 2, 3], aptitudeQuestions: [1, 2] });
  assert.deepStrictEqual(f, { aptitude: 2, noAi: 3 + 5, ai: 2 + 5, total: 15, mainQuestions: 5, followUps: 10 });
});

test("no follow-ups leaves everything as it was", () => {
  assert.strictEqual(expandWithFollowUps(slots5, []), slots5);
  assert.deepStrictEqual(validateFollowUpCounts(undefined, slots5), { value: [] });
  assert.deepStrictEqual(validateFollowUpCounts([0, 0, 0, 0, 0], slots5), { value: [] });
});

test("the examiner sends only numbers: each is 0-4, for a real question, and the test stays within 100", () => {
  assert.deepStrictEqual(validateFollowUpCounts([1, 4, 0, 2, 3], slots5).value, [1, 4, 0, 2, 3]);
  assert.deepStrictEqual(validateFollowUpCounts([2], slots5).value, [2, 0, 0, 0, 0]); // missing entries mean 0
  assert.ok(validateFollowUpCounts([5], slots5).error);
  assert.ok(validateFollowUpCounts([-1], slots5).error);
  assert.ok(validateFollowUpCounts([1.5], slots5).error);
  assert.ok(validateFollowUpCounts("3", slots5).error);
  assert.ok(validateFollowUpCounts([1, 1, 1, 1, 1, 1], slots5).error); // more entries than questions
  const counts = Array(30).fill(4);
  assert.match(validateFollowUpCounts(counts, seeded(30)).error, /most a test can have is 100/);
  const mixed = [{ prompt: "Written", aiAllowed: false }, { prompt: "Code", aiAllowed: false, coding: { testCases: [{ input: "1", expected: "1" }] } }];
  assert.deepStrictEqual(validateFollowUpCounts([3, 0], mixed).value, [3, 0]);
  assert.match(validateFollowUpCounts([3, 3], mixed).error, /can't have follow-ups/);
});

test("questionsFor fills in only what the AI wrote for this candidate; unwritten follow-ups stay empty", () => {
  const d = doc("SDE", [2, 0, 0, 0, 0]);
  const attempt = { followUps: [{ stage: 1, prompt: "Why a hash map?", guidance: "g", difficulty: "hard", reason: "To stretch a strong answer", basis: "Correct and deep" }] };
  const q = d.questionsFor(attempt);
  assert.deepStrictEqual([q[0].prompt, q[1].prompt, q[2].prompt ?? null], ["Main 1", "Why a hash map?", null]);
  assert.deepStrictEqual([q[1].difficulty, q[1].reason, q[1].basis, q[1].fallback], ["hard", "To stretch a strong answer", "Correct and deep", false]);
  assert.strictEqual(d.questionsFor({ followUps: [] })[1].prompt ?? null, null);
  assert.strictEqual(d.questionsFor(undefined).length, 7);
});

test("the AI writes a follow-up from the candidate's answer, stores its difficulty and reason, and asks once", async () => {
  aiCalls.length = 0;
  aiImpl = async () => ({ prompt: "What if two keys collide?", guidance: "chaining", difficulty: "medium", reason: "To probe a gap in collisions.", basis: "Right idea, no edge cases." });
  const questions = doc("SDE", [2, 0, 0, 0, 0]).questionsFor({ followUps: [] });
  const attempt = newAttempt({ answers: ["A hash map stores pairs."] });

  const [a, b] = await Promise.all([ensureFollowUp(attempt, questions, 1), ensureFollowUp(attempt, questions, 1)]); // a reload racing the answer
  assert.strictEqual(a.prompt, "What if two keys collide?");
  assert.strictEqual(b.prompt, a.prompt);
  assert.strictEqual(aiCalls.length, 1);
  assert.deepStrictEqual(aiCalls[0].main, questions[0]);
  assert.deepStrictEqual([aiCalls[0].mainAnswer, aiCalls[0].followUps, aiCalls[0].number, aiCalls[0].total], ["A hash map stores pairs.", [], 1, 2]);
  assert.deepStrictEqual(attempt.followUps.map((f) => [f.stage, f.difficulty, f.reason, f.fallback]), [[1, "medium", "To probe a gap in collisions.", false]]);

  await ensureFollowUp(attempt, questions, 1); // already stored: no new AI call
  assert.strictEqual(aiCalls.length, 1);
});

test("the second follow-up is built from the main answer and the first follow-up's answer", async () => {
  aiCalls.length = 0;
  aiImpl = async ({ number }) => ({ prompt: `Question ${number}`, guidance: "g", difficulty: "hard", reason: "To stretch.", basis: "Strong." });
  const questions = doc("SDE", [2, 0, 0, 0, 0]).questionsFor({ followUps: [] });
  const attempt = newAttempt({ answers: ["main answer"] });
  await ensureFollowUp(attempt, questions, 1);
  attempt.answers.push("reply to the first");
  const second = await ensureFollowUp(attempt, questions, 2);
  assert.strictEqual(second.prompt, "Question 2");
  assert.deepStrictEqual(aiCalls[1].followUps, [{ prompt: "Question 1", answer: "reply to the first" }]);
  assert.strictEqual(aiCalls[1].mainAnswer, "main answer");
  assert.deepStrictEqual([aiCalls[1].number, aiCalls[1].total], [2, 2]);
});

test("if the AI service fails, the candidate gets a standard question (marked as such) and is never stuck", async () => {
  aiImpl = async () => { throw new Error("The AI service is busy"); };
  const questions = doc("SDE", [1, 0, 0, 0, 0]).questionsFor({ followUps: [] });
  const attempt = newAttempt({ answers: ["x"] });
  const q = await ensureFollowUp(attempt, questions, 1);
  assert.strictEqual(q.prompt, FALLBACK_QUESTIONS[0]);
  assert.strictEqual(q.fallback, true);
  assert.strictEqual(q.guidance, "g1"); // graded against the main question's notes
  assert.strictEqual(attempt.followUps[0].fallback, true);
});

test("a main question is not a follow-up, and skipping it skips the follow-ups after it", async () => {
  const q = doc("SDE", [2, 0, 1, 0, 0]).effectiveQuestions(); // M f f M M f M M
  assert.deepStrictEqual(slotsAfter(q, 0), [1, 2]);
  assert.deepStrictEqual(slotsAfter(q, 3), []);
  assert.deepStrictEqual(slotsAfter(q, 4), [5]);
  assert.strictEqual(mainStageOf(q, 2), 0);
  assert.strictEqual(mainStageOf(q, 5), 4);
  assert.deepStrictEqual(notAskedDocs([1, 2]).map((d) => [d.stage, d.notAsked]), [[1, true], [2, true]]);
  assert.strictEqual(await ensureFollowUp({}, q, 0), q[0]); // a main question is returned as is
});

test("creating an assessment stores only the counts, and refuses bad ones", async () => {
  let saved = null;
  Assessment.create = async (d) => {
    saved = d;
    return { populate: async () => {}, toPublic: () => d };
  };
  const apt = { domain: "Aptitude", questions: Array.from({ length: 3 }, () => ({ prompt: "p", options: ["a", "b"], correctIndex: 0 })) };
  const seq = { domain: "SDE", questions: seeded(5) };
  require("../models/questionSequence").findById = (id) => ({ select: () => ({ lean: async () => (id === "b".repeat(24) ? apt : seq) }) });
  const body = { typeOfInterview: "SDE", questionSequenceId: "a".repeat(24), aptitudeSequenceId: "b".repeat(24), durationMinutes: 60, questionCount: 5, aptitudeCount: 2 };

  await createAssessment("rec1", { ...body, followUpCounts: [1, 4, 0, 2, 3] });
  assert.deepStrictEqual(saved.followUpCounts, [1, 4, 0, 2, 3]);
  assert.ok(!("followUps" in saved), "the examiner's questions are not stored");
  assert.strictEqual(saved.questionCount, 5);

  await createAssessment("rec1", { ...body, followUpCounts: [2, 0, 0, 0, 0], followUps: [{ index: 0, prompt: "sneaky" }] }); // old client payload: ignored
  assert.ok(!("followUps" in saved));

  await assert.rejects(createAssessment("rec1", { ...body, followUpCounts: [5] }), /from 1 to 4/);
  await assert.rejects(createAssessment("rec1", { ...body, followUpCounts: [1, 1, 1, 1, 1, 1] }), /more entries/);

  await createAssessment("rec1", body); // no follow-ups: unchanged behaviour
  assert.deepStrictEqual(saved.followUpCounts, []);
});

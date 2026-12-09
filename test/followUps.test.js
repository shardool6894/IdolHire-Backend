// Examiner-approved follow-ups: 5 main questions x 4 follow-ups = 25 questions, in the right order and AI half.
const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");

const calls = [];
const stubs = {
  mongoose: (() => {
    class Schema {
      constructor(def) { this.def = def; this.methods = {}; }
      index() {}
    }
    Schema.Types = { ObjectId: "ObjectId" };
    return { Schema, models: {}, model: (name, schema) => ({ schema }) };
  })(),
  "./aiService": {
    generateFollowUps: async ({ main, count, existing = [], rejected = [], note }) => {
      calls.push({ main, count, existing, rejected, note });
      if (/BOOM/.test(main.prompt)) throw new Error("The AI service is busy");
      return Array.from({ length: count }, (_, i) => ({ prompt: `FU${i + 1} of ${main.prompt}`, guidance: "notes" }));
    },
  },
};
let sequence = null;
stubs["../models/questionSequence"] = { findById: () => ({ select: () => ({ lean: async () => sequence }) }) };
stubs["../models/assessment"] = null; // real model is loaded separately below, the service only needs it for create
const orig = Module._load;
Module._load = function (req, ...a) {
  if (req === "mongoose" || req === "./aiService" || req === "../models/questionSequence") return stubs[req];
  return orig.call(this, req, ...a);
};
const { schema } = require("../models/assessment");
const Assessment = require("../models/assessment");
const { draftFollowUps, createAssessment } = require("../services/assessmentService");
const { validateFollowUps, expandWithFollowUps } = require("../config/interviewTypes");

const seeded = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({ prompt: `Main ${i + 1}`, guidance: `g${i + 1}`, axis: "A", aiAllowed: i >= Math.ceil(n / 2), ...extra }));
// fu([1, 4, 0]) = 1 follow-up for Q1, 4 for Q2, none for Q3.
const fu = (counts) => counts.flatMap((n, index) => Array.from({ length: n }, (_, k) => ({ index, prompt: `fu ${index}.${k}`, guidance: "g" })));
const slots5 = seeded(5);
const doc = (type, counts, n = 5) => {
  const { value, error } = validateFollowUps(fu(counts), counts, seeded(n));
  assert.ifError(error);
  return { typeOfInterview: type, questionSequence: { questions: seeded(n) }, questionCount: n, questionOverrides: [], aptitudeQuestions: [], followUps: value, effectiveQuestions: schema.methods.effectiveQuestions };
};

test("5 main questions with 4 follow-ups each make 25 questions, each main followed by its follow-ups", () => {
  const q = doc("SDE", [4, 4, 4, 4, 4]).effectiveQuestions();
  assert.strictEqual(q.length, 25);
  assert.deepStrictEqual(q.slice(0, 5).map((x) => x.prompt), ["Main 1", "fu 0.0", "fu 0.1", "fu 0.2", "fu 0.3"]);
  assert.strictEqual(q[5].prompt, "Main 2");
  assert.ok(q.filter((x) => x.followUp).every((x) => typeof x.followUpOf === "number" && x.guidance === "g"));
});

test("each main question can have its own number of follow-ups (1, 4, 0, 2, 3 = 15 questions)", () => {
  const q = doc("SDE", [1, 4, 0, 2, 3]).effectiveQuestions();
  assert.strictEqual(q.length, 15);
  assert.deepStrictEqual(
    q.map((x) => x.prompt),
    ["Main 1", "fu 0.0", "Main 2", "fu 1.0", "fu 1.1", "fu 1.2", "fu 1.3", "Main 3", "Main 4", "fu 3.0", "fu 3.1", "Main 5", "fu 4.0", "fu 4.1", "fu 4.2"]
  );
  assert.deepStrictEqual(q.filter((x) => x.followUp).map((x) => x.followUpOf), [0, 1, 1, 1, 1, 3, 3, 4, 4, 4]);
});

test("follow-ups inherit the AI half of their main question, so no-AI always comes before AI", () => {
  const q = doc("Non-SDE", [2, 1, 3, 0, 2]).effectiveQuestions();
  const flags = q.map((x) => x.aiAllowed);
  assert.strictEqual(flags.length, 13);
  assert.deepStrictEqual(flags, [...flags].sort((a, b) => Number(a) - Number(b)));
  assert.strictEqual(q[1].aiAllowed, false); // follow-up of Main 1 (no AI)
  assert.strictEqual(q[12].aiAllowed, true); // last follow-up of Main 5 (AI)
});

test("the format counts follow-ups in their main question's half", () => {
  const counts = [1, 4, 0, 2, 3]; // main 1-3 are no-AI (ceil(5/2)), 4-5 are AI
  const { value } = validateFollowUps(fu(counts), counts, slots5);
  const f = schema.methods.formatWithFollowUps.call({ questionCount: 5, followUps: value, aptitudeQuestions: [1, 2] });
  assert.deepStrictEqual(f, { aptitude: 2, noAi: 3 + 5, ai: 2 + 5, total: 15, mainQuestions: 5, followUps: 10 });
});

test("no follow-ups leaves everything as it was", () => {
  assert.strictEqual(expandWithFollowUps(slots5, []), slots5);
  assert.deepStrictEqual(validateFollowUps(undefined, undefined, slots5), { value: [], counts: [] });
  assert.deepStrictEqual(validateFollowUps([], [0, 0, 0, 0, 0], slots5), { value: [], counts: [] });
  assert.ok(validateFollowUps(fu([1]), undefined, slots5).error); // follow-ups sent but none chosen
});

test("every question needs exactly the number chosen for it; each number is 0-4", () => {
  assert.deepStrictEqual(validateFollowUps(fu([1, 4, 0, 2, 3]), [1, 4, 0, 2, 3], slots5).counts, [1, 4, 0, 2, 3]);
  assert.match(validateFollowUps(fu([2, 2, 2, 2]), [2, 2, 2, 2, 2], slots5).error, /Question 5 needs exactly 2/);
  assert.match(validateFollowUps(fu([2, 3, 2, 2, 2]), [2, 2, 2, 2, 2], slots5).error, /Question 2 needs exactly 2/);
  assert.match(validateFollowUps(fu([2, 2]), [2, 0, 0, 0, 0], slots5).error, /Question 2 needs exactly 0/);
  assert.ok(validateFollowUps(fu([5]), [5], slots5).error);
  assert.ok(validateFollowUps([], [-1], slots5).error);
  assert.ok(validateFollowUps([], [1.5], slots5).error);
  assert.ok(validateFollowUps([], [1, 1, 1, 1, 1, 1], slots5).error); // more entries than questions
  assert.ok(validateFollowUps([{ index: 9, prompt: "x" }], [1], slots5).error);
  assert.ok(validateFollowUps([{ index: 0, prompt: "  " }], [1], slots5).error);
});

test("coding and multiple-choice questions get no follow-ups", () => {
  const mixed = [{ prompt: "Written", aiAllowed: false }, { prompt: "Code", aiAllowed: false, coding: { testCases: [{ input: "1", expected: "1" }] } }];
  assert.strictEqual(validateFollowUps(fu([3]), [3, 0], mixed).value.length, 3);
  assert.match(validateFollowUps(fu([3, 3]), [3, 3], mixed).error, /can't have follow-ups/);
});

test("a test can't pass 100 questions", () => {
  const counts = Array(30).fill(4);
  assert.match(validateFollowUps(fu(counts), counts, seeded(30)).error, /most a test can have is 100/);
});

test("drafting: each question is drafted with its own count, and questions set to 0 are left alone", async () => {
  calls.length = 0;
  sequence = { domain: "SDE", questions: seeded(10) };
  const sid = "a".repeat(24);
  const out = await draftFollowUps({ typeOfInterview: "SDE", questionSequenceId: sid, questionCount: 5, followUpCounts: [1, 4, 0, 2, 3] });
  assert.deepStrictEqual(calls.map((c) => [c.main.prompt, c.count]).sort(), [["Main 1", 1], ["Main 2", 4], ["Main 6", 2], ["Main 7", 3]]);
  assert.deepStrictEqual(out.followUps.map((f) => [f.index, f.items.length]).sort((a, b) => a[0] - b[0]), [[0, 1], [1, 4], [3, 2], [4, 3]]);
  assert.deepStrictEqual(out.failed, []);
  assert.ok(calls[0].main.guidance); // the reference notes reach the AI, so follow-ups match the grading notes
});

test("drafting: a regenerate redoes one question, keeping the approved ones and avoiding rejected", async () => {
  calls.length = 0;
  const out = await draftFollowUps({
    typeOfInterview: "SDE", questionSequenceId: "a".repeat(24), questionCount: 5,
    regenerate: { index: 2, existing: ["keep me"], rejected: ["not this"], note: "harder", count: 1 },
  });
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual([calls[0].main.prompt, calls[0].count, calls[0].existing, calls[0].rejected, calls[0].note], ["Main 3", 1, ["keep me"], ["not this"], "harder"]);
  assert.strictEqual(out.followUps[0].items.length, 1);
});

test("drafting: a coding question given a count is skipped, not an error", async () => {
  calls.length = 0;
  sequence = { domain: "SDE", questions: [{ prompt: "Written", aiAllowed: false }, { prompt: "Code", aiAllowed: false, coding: { testCases: [{ input: "1", expected: "1" }] } }, { prompt: "Last", aiAllowed: true }] };
  const out = await draftFollowUps({ typeOfInterview: "SDE", questionSequenceId: "a".repeat(24), questionCount: 3, followUpCounts: [2, 3, 1] });
  assert.deepStrictEqual(out.skipped, [1]);
  assert.deepStrictEqual(out.followUps.map((f) => [f.index, f.items.length]), [[0, 2], [2, 1]]);
});

test("drafting: one failed question is reported, the rest still come back; all failing is an error", async () => {
  sequence = { domain: "SDE", questions: [{ prompt: "ok", aiAllowed: false }, { prompt: "BOOM", aiAllowed: false }, { prompt: "ok2", aiAllowed: true }] };
  const sid = "a".repeat(24);
  const out = await draftFollowUps({ typeOfInterview: "SDE", questionSequenceId: sid, questionCount: 3, followUpCounts: [1, 2, 3] });
  assert.deepStrictEqual(out.failed.map((f) => f.index), [1]);
  assert.strictEqual(out.followUps.length, 2);
  sequence = { domain: "SDE", questions: [{ prompt: "BOOM", aiAllowed: false }] };
  await assert.rejects(draftFollowUps({ typeOfInterview: "SDE", questionSequenceId: sid, questionCount: 1, followUpCounts: [1] }), /busy/);
});

test("drafting rejects counts outside 0-4, no counts, or all zeros", async () => {
  sequence = { domain: "SDE", questions: seeded(10) };
  const go = (followUpCounts) => draftFollowUps({ typeOfInterview: "SDE", questionSequenceId: "a".repeat(24), questionCount: 5, followUpCounts });
  await assert.rejects(go([5, 1]), /from 1 to 4/);
  await assert.rejects(go([1.5]), /from 1 to 4/);
  await assert.rejects(go(undefined), /Choose how many/);
  await assert.rejects(go([0, 0, 0, 0, 0]), /at least 1 follow-up/);
});

test("creating an assessment stores each question's own count and refuses mismatches", async () => {
  let saved = null;
  Assessment.create = async (d) => {
    saved = d;
    return { populate: async () => {}, toPublic: () => d };
  };
  const apt = { domain: "Aptitude", questions: Array.from({ length: 3 }, () => ({ prompt: "p", options: ["a", "b"], correctIndex: 0 })) };
  const seq = { domain: "SDE", questions: seeded(5) };
  require("../models/questionSequence").findById = (id) => ({ select: () => ({ lean: async () => (id === "b".repeat(24) ? apt : seq) }) });
  const body = { typeOfInterview: "SDE", questionSequenceId: "a".repeat(24), aptitudeSequenceId: "b".repeat(24), durationMinutes: 60, questionCount: 5, aptitudeCount: 2 };

  const counts = [1, 4, 0, 2, 3];
  await createAssessment("rec1", { ...body, followUpCounts: counts, followUps: fu(counts) });
  assert.deepStrictEqual(saved.followUpCounts, counts);
  assert.strictEqual(saved.followUps.length, 10);
  assert.strictEqual(saved.questionCount, 5);

  await assert.rejects(createAssessment("rec1", { ...body, followUpCounts: counts, followUps: fu([1, 4, 0, 2]) }), /Question 5 needs exactly 3/);
  await assert.rejects(createAssessment("rec1", { ...body, followUpCounts: [5], followUps: [] }), /from 1 to 4/);

  await createAssessment("rec1", body); // no follow-ups: unchanged behaviour
  assert.deepStrictEqual([saved.followUpCounts, saved.followUps], [[], []]);
});

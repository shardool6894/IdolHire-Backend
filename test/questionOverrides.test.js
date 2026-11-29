// Custom questions replace seeded slots but never change the total (10) or the 5 no-AI + 5 AI split.
const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");

// Minimal mongoose stand-in: just enough to load models/assessment.js and reach its schema methods.
const orig = Module._load;
Module._load = function (req, ...a) {
  if (req !== "mongoose") return orig.call(this, req, ...a);
  class Schema {
    constructor(def) { this.def = def; this.methods = {}; }
    index() {}
  }
  Schema.Types = { ObjectId: "ObjectId" };
  return { Schema, models: {}, model: (name, schema) => ({ schema }) };
};
const { schema } = require("../models/assessment");
const { validateQuestionOverrides, validateAiSplit, AI_SPLIT } = require("../config/interviewTypes");

const seeded = Array.from({ length: AI_SPLIT.total }, (_, i) => ({
  prompt: `Seeded ${i + 1}`, guidance: `g${i + 1}`, axis: "A", trapClaim: "trap", aiAllowed: i >= AI_SPLIT.noAi,
}));
const build = (overrides) => ({ typeOfInterview: "SDE", questionSequence: { questions: seeded }, questionOverrides: overrides, effectiveQuestions: schema.methods.effectiveQuestions });

test("replacing slots keeps 10 questions and the 5+5 split", () => {
  const { value } = validateQuestionOverrides([{ index: 2, prompt: " My no-AI Q " }, { index: 7, prompt: "My AI Q", guidance: "look for X" }]);
  const q = build(value).effectiveQuestions();
  assert.strictEqual(q.length, 10);
  assert.strictEqual(validateAiSplit(q), null);
  assert.deepStrictEqual([q[2].prompt, q[2].aiAllowed, q[2].custom], ["My no-AI Q", false, true]);
  assert.deepStrictEqual([q[7].prompt, q[7].aiAllowed, q[7].guidance], ["My AI Q", true, "look for X"]);
  assert.strictEqual(q[7].trapClaim, undefined); // the seeded slot's AI-copilot claim doesn't leak into the replacement
  assert.strictEqual(q[0].prompt, "Seeded 1"); // untouched slots stay seeded
  assert.strictEqual(q[0].custom, undefined);
});

test("no overrides = the sequence as seeded", () => {
  assert.deepStrictEqual(build([]).effectiveQuestions().map((x) => x.prompt), seeded.map((x) => x.prompt));
});

test("bad override input is rejected", () => {
  for (const bad of [
    [{ index: 10, prompt: "x" }], [{ index: -1, prompt: "x" }], [{ index: 1.5, prompt: "x" }],
    [{ index: 1, prompt: "a" }, { index: 1, prompt: "b" }], [{ index: 1, prompt: "   " }],
    [{ index: 1, prompt: "x".repeat(2001) }], "nope", Array.from({ length: 11 }, (_, i) => ({ index: i, prompt: "x" })),
  ]) assert.ok(validateQuestionOverrides(bad).error, JSON.stringify(bad).slice(0, 40));
  assert.deepStrictEqual(validateQuestionOverrides(undefined).value, []);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { previousSummaries } = require("../services/gradingService");

const questions = Array.from({ length: 30 }, (_, i) => ({ axis: `axis-${i}` }));
const evals = (stages) => stages.map((stage) => ({ stage, score: stage % 5, rationale: `r${stage}` }));

test("previous summaries: only the nearest 3 earlier stages, oldest first", () => {
  const out = previousSummaries(evals([0, 1, 2, 3, 4, 5, 6]), questions, 6);
  assert.deepEqual(out.map((p) => p.stage), [3, 4, 5]);
});

test("previous summaries: unordered input and later stages are handled", () => {
  const out = previousSummaries(evals([9, 2, 7, 1, 4]), questions, 7);
  assert.deepEqual(out.map((p) => p.stage), [1, 2, 4]);
});

test("previous summaries: early stages get what exists, the first gets none", () => {
  assert.deepEqual(previousSummaries(evals([0, 1]), questions, 2).map((p) => p.stage), [0, 1]);
  assert.deepEqual(previousSummaries([], questions, 0), []);
});

test("previous summaries: carries axis, score and rationale", () => {
  const [p] = previousSummaries(evals([2]), questions, 3);
  assert.deepEqual(p, { stage: 2, axis: "axis-2", score: 2, rationale: "r2" });
});

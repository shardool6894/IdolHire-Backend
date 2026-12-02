const test = require("node:test");
const assert = require("node:assert");
const { compare } = require("../services/comparison");

// 4 written questions: Q1-Q2 no AI, Q3-Q4 AI. Q1 and Q3 are code answers.
const questions = [{ aiAllowed: false }, { aiAllowed: false }, { aiAllowed: true }, { aiAllowed: true }];
const t0 = new Date("2026-01-01T10:00:00Z");
const at = (m) => new Date(t0.getTime() + m * 60000);
const attempt = (scores, extra = {}) => ({
  startedAt: t0,
  answers: ["```js\nx\n```", "text", "```js\ny\n```", "text"],
  answeredAt: [at(10), at(20), at(25), at(30)],
  evaluations: scores.map((score, stage) => ({ stage, score })),
  aiUsedStages: [2], helperMessages: [{ stage: 2, role: "candidate" }, { stage: 2, role: "helper" }],
  aiTokensUsed: 100, ...extra,
});

test("compares sections", () => {
  const r = compare([{ attempt: attempt([3, 3, 5, 4]), questions }, { attempt: attempt([2, 4, 4, 4]), questions }]);
  assert.equal(r.noAi.avgScore, 60); // (30/50 + 30/50)/2
  assert.equal(r.ai.avgScore, 85);
  assert.equal(r.ai.medianScore, 85);
  assert.equal(r.noAi.avgMinutes, 20);
  assert.equal(r.ai.avgMinutes, 10);
  assert.equal(r.noAi.completion, 100);
  assert.equal(r.noAi.coding.avgScore, 50); // Q1 only: (3+2)/2 of 5
  assert.equal(r.ai.coding.avgScore, 90);
  assert.equal(r.ai.aiUsage.rate, 50);
  assert.equal(r.ai.aiUsage.avgHelperMessages, 1);
  assert.equal(r.noAi.aiUsage.rate, 0);
  assert.equal(r.improvement.avgDelta, 25);
  assert.equal(r.improvement.improvedShare, 100);
});

test("handles old attempts without timestamps and empty input", () => {
  const old = attempt([3, 3, 5, 4]);
  delete old.answeredAt;
  assert.equal(compare([{ attempt: old, questions }]).noAi.avgMinutes, null);
  assert.equal(compare([]).noAi.avgScore, null);
});

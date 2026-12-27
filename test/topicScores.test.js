const test = require("node:test");
const assert = require("node:assert");
const { topicScores } = require("../services/topicScores");

test("topic points: follow-ups count with their question, nothing private is sent", () => {
  const questions = [
    { aptitude: true, axis: "Verbal", options: ["a", "b"], correctIndex: 1, prompt: "Pick one", guidance: "secret" },
    { aiAllowed: false, prompt: "Explain casting", guidance: "secret" },
    { aiAllowed: false, followUp: true, prompt: "Why risers?" },
    { aiAllowed: true, prompt: "Explain forging in one or two words please now", guidance: "secret" },
  ];
  const attempt = { answers: ["1", "it pours", "feeding"], evaluations: [{ stage: 0, score: 1, rationale: "secret" }, { stage: 1, score: 3 }, { stage: 2, score: 2 }] };
  const topics = topicScores(questions, attempt);
  assert.deepStrictEqual(topics.map((t) => [t.label, t.score, t.max]), [["Verbal", 1, 1], ["Explain casting", 5, 10], ["Question 4", 0, 5]]);
  assert.ok(!JSON.stringify(topics).includes("secret"));
});

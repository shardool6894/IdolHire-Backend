const test = require("node:test");
const assert = require("node:assert");
const { aiInteractionRows, codingRows } = require("../services/exports");

const questions = [{ _id: "q1" }, { _id: "q2" }, {}];
const at = new Date("2026-01-01T10:00:00Z");

test("pairs prompts with replies and numbers interactions", () => {
  const rows = aiInteractionRows({ helperMessages: [
    { stage: 1, role: "candidate", content: "hi", at }, { stage: 1, role: "helper", content: "hello" },
    { stage: 2, role: "candidate", content: "again", at },
  ] }, questions);
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].questionId, rows[0].response, rows[0].interaction, rows[0].timestamp], ["q2", "hello", 1, at.toISOString()]);
  assert.deepEqual([rows[1].questionId, rows[1].response, rows[1].interaction], ["custom-Q3", "", 2]);
});

test("extracts code, language and last run", () => {
  const rows = codingRows({
    answers: ["plain text", "```python\nprint(1)\n```"],
    codeRuns: [{ stage: 1, error: true, status: "Runtime Error", timeMs: 5 }, { stage: 1, error: false, timeMs: 12, output: "1" }],
  }, questions);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].code, rows[0].language, rows[0].testResults, rows[0].executionMs, rows[0].runs], ["print(1)", "python", "Ran without errors", 12, 2]);
  assert.equal(codingRows({ answers: ["```js\nx\n```"] }, questions)[0].testResults, "Not run");
});

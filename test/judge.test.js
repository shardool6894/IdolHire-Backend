const test = require("node:test");
const assert = require("node:assert");
const runnerPath = require.resolve("../services/codeRunner");

// Fake runner: "passes" a case when the code contains the case's expected text.
require.cache[runnerPath] = {
  id: runnerPath, filename: runnerPath, loaded: true,
  exports: {
    CodeRunnerError: class extends Error {},
    runCode: async ({ code, expected }) => {
      if (code === "BAD") return { error: true, status: "Compilation Error", statusId: 6, stdout: "", output: "oops" };
      const ok = code.includes(expected);
      return { error: !ok, status: ok ? "Accepted" : "Wrong Answer", statusId: ok ? 3 : 4, stdout: ok ? expected : "x", output: "", timeMs: 5, memoryKb: 100 };
    },
  },
};
const { judge, parseFenced } = require("../services/judge");

test("parseFenced reads language and code, rejects unknown languages", () => {
  assert.deepEqual(parseFenced("```python\nprint(1)\n```"), { language: "python", code: "print(1)" });
  assert.equal(parseFenced("```ruby\nputs 1\n```"), null);
  assert.equal(parseFenced("plain text"), null);
});

test("judge scores by fraction passed and hides hidden-case data", async () => {
  const cases = [{ input: "", expected: "A" }, { input: "", expected: "B", hidden: true }, { input: "", expected: "C", hidden: true }, { input: "", expected: "D" }];
  const r = await judge({ language: "python", code: "A B", cases });
  assert.equal(r.passed, 2);
  assert.equal(r.score, 2.5);
  assert.equal(r.results[1].input, undefined); // reveal is off
  const s = await judge({ language: "python", code: "A", cases: [cases[0]], reveal: true });
  assert.equal(s.results[0].expected, "A");
});

test("compile error fails every case", async () => {
  const r = await judge({ language: "cpp", code: "BAD", cases: [{ expected: "1" }, { expected: "2" }] });
  assert.equal(r.passed, 0);
  assert.equal(r.compileError, true);
  assert.equal(r.results.length, 2);
});

// Judges candidate code against test cases (stdin -> stdout), HackerRank/LeetCode style.
// Execution itself never happens here: every case goes to the separate Judge0 service (services/codeRunner.js),
// which enforces CPU time, memory, process, file-size limits and has no network/filesystem access.
const { runCode, CodeRunnerError } = require("./codeRunner");

const LANGUAGES = new Set(["javascript", "python", "java", "cpp"]);
const DEFAULT_TIME_MS = 2000;
const DEFAULT_MEMORY_KB = 256000;
const CONCURRENCY = 3;
const COMPILE_ERROR = 6;

// Candidate answers are stored as ```lang\ncode\n```
function parseFenced(answer) {
  const m = /^```(\w+)\n([\s\S]*?)\n?```$/.exec(String(answer ?? "").trim());
  return m && LANGUAGES.has(m[1]) ? { language: m[1], code: m[2] } : null;
}

// Hidden test data goes to Judge0, so refuse the shared public instance in production.
function assertRunnerConfigured() {
  if (process.env.NODE_ENV === "production" && !process.env.JUDGE0_URL) {
    throw new CodeRunnerError("The code runner isn't configured.", 503);
  }
}

// cases: [{ input, expected, hidden }]. reveal=true adds input/expected/got to each result (sample runs only).
async function judge({ language, code, question = {}, cases, reveal = false }) {
  assertRunnerConfigured();
  const limits = { timeMs: question.timeLimitMs || DEFAULT_TIME_MS, memoryKb: question.memoryLimitKb || DEFAULT_MEMORY_KB };
  const results = new Array(cases.length);
  let compileError = false;
  let next = 0;

  async function worker() {
    while (!compileError) {
      const i = next++;
      if (i >= cases.length) return;
      const t = cases[i];
      const r = await runCode({ language, code, stdin: t.input, expected: t.expected, limits });
      if (r.statusId === COMPILE_ERROR) compileError = true;
      results[i] = {
        ok: !r.error, status: r.status, timeMs: r.timeMs, memoryKb: r.memoryKb, hidden: !!t.hidden,
        ...(reveal && { input: t.input, expected: t.expected, got: r.stdout.slice(0, 500), error: r.error && r.statusId !== 4 ? r.output.slice(0, 500) : undefined }),
      };
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, cases.length) }, worker));

  for (let i = 0; i < cases.length; i++) results[i] ??= { ok: false, status: "Compilation Error", hidden: !!cases[i].hidden };
  const passed = results.filter((r) => r.ok).length;
  return { passed, total: cases.length, compileError, results, score: Math.round((passed / cases.length) * 50) / 10 };
}

module.exports = { judge, parseFenced, LANGUAGES };

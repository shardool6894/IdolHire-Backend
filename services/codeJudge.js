// HackerRank / LeetCode style judging. Takes a candidate's program and a question's test cases, runs every case
// through the code runner (the isolated Judge0 service, never this process) and decides a verdict per case.
//
// Programs read stdin and print stdout. The starter code the candidate gets already contains the input parsing,
// so they only write the function, but any complete program that prints the right output passes.
//
// Hidden test data (inputs and expected outputs) never leaves this module's callers: `publicResult` strips it.

const { runBatch, STATUS, CodeRunnerError } = require("./codeRunner");
const { LaneSemaphore, QueueTimeout } = require("./laneSemaphore");

const MAX_TESTS = 20; // one Judge0 batch; keeps a final submit to a few seconds
const COMPILED = new Set(["java", "cpp"]);

// Slower runtimes get proportionally more time, the way HackerRank does. Tune on your own hardware.
const TIME_FACTOR = { cpp: 1, java: 2, javascript: 3, python: 5 };
// A JVM or Node process needs headroom just to start, whatever the question asks for.
const MIN_MEMORY_KB = { cpp: 64_000, java: 256_000, javascript: 128_000, python: 64_000 };

const FENCE = /^```([^\n`]*)\n([\s\S]*?)\n?```\s*$/;
// Answers are stored as a fenced code block ("```python\n...\n```"). Returns { language, code } or null.
function parseFenced(answer) {
  const m = typeof answer === "string" ? answer.trimStart().match(FENCE) : null;
  return m ? { language: m[1].trim(), code: m[2] } : null;
}
const toFenced = (language, code) => "```" + language + "\n" + code + "\n```";

const normalizeLines = (s) =>
  String(s ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n+$/, "");

// "lines": same lines, ignoring trailing spaces and trailing blank lines. "tokens": same whitespace-separated tokens.
function outputsMatch(actual, expected, mode = "lines") {
  if (mode === "tokens") {
    const a = String(actual ?? "").trim().split(/\s+/).filter(Boolean);
    const e = String(expected ?? "").trim().split(/\s+/).filter(Boolean);
    return a.length === e.length && a.every((t, i) => t === e[i]);
  }
  return normalizeLines(actual) === normalizeLines(expected);
}

const VERDICT_LABEL = {
  passed: "Passed",
  wrong_answer: "Wrong answer",
  time_limit: "Time limit exceeded",
  runtime_error: "Runtime error",
  compile_error: "Compilation error",
};

function verdictOf(r, expected, mode) {
  switch (r.statusId) {
    case STATUS.ACCEPTED:
      return outputsMatch(r.stdout, expected, mode) ? "passed" : "wrong_answer";
    case STATUS.TIME_LIMIT:
      return "time_limit";
    case STATUS.COMPILE_ERROR:
      return "compile_error";
    default:
      return "runtime_error"; // 7-12 (signals, non-zero exit, memory kills) and 14
  }
}

// Ceilings that match deploy/judge0/judge0.conf.example (Judge0 rejects a submission that asks for more).
const CEILING = { cpuTimeSec: 15, wallTimeSec: 40, memoryKb: 512_000 };

function limitsFor(coding, language) {
  const cpu = ((coding.timeLimitMs ?? 2000) / 1000) * (TIME_FACTOR[language] ?? 1);
  const memoryKb = Math.max((coding.memoryLimitMb ?? 256) * 1024, MIN_MEMORY_KB[language] ?? 64_000);
  return {
    cpuTimeSec: Math.min(cpu, CEILING.cpuTimeSec),
    wallTimeSec: Math.min(cpu * 2 + 1, CEILING.wallTimeSec),
    memoryKb: Math.min(memoryKb, CEILING.memoryKb),
  };
}

const PROBE_MIN_CASES = 6;

// Judge0 runs in flight from this API instance, counted in test-case runs (a 20-case suite is 20 jobs, not 1).
// Candidates pressing Run ("samples") are served before grading of finished tests, and give up with a quick
// "busy" instead of waiting behind a long queue. Size it from the runner's total workers divided by API instances.
const MAX_JOBS = Number(process.env.JUDGE_MAX_JOBS) || 24;
const INTERACTIVE_MAX_WAIT_MS = Number(process.env.JUDGE_INTERACTIVE_MAX_WAIT_MS) || 15_000;
const slots = new LaneSemaphore(MAX_JOBS);
async function withSlot(units, priority, fn) {
  let release;
  try {
    release = await slots.acquire(units, { priority, maxWaitMs: priority === "high" ? INTERACTIVE_MAX_WAIT_MS : 0 });
  } catch (err) {
    if (err instanceof QueueTimeout) throw new CodeRunnerError("The code runner is busy. Try again in a few seconds.", 503);
    throw err;
  }
  try {
    return await fn();
  } finally {
    release();
  }
}

// Runs `code` against the question's test cases.
//   scope "samples": only the cases marked `sample` (what the Run button uses; safe to show in full)
//   scope "all":     every case (final submit)
// Returns { language, total, passed, weightTotal, weightPassed, compileError, cases } where each case is
// { index, sample, weight, verdict, timeMs, memoryKb, actual, error }. `index` is the position in the full list.
async function judge({ language, code, coding, scope = "all" }) {
  const all = (coding.testCases ?? []).slice(0, MAX_TESTS).map((t, index) => ({ ...t, index }));
  const selected = scope === "samples" ? all.filter((t) => t.sample) : all;
  const limits = limitsFor(coding, language);
  const mode = coding.compare || "lines";

  return withSlot(selected.length, scope === "samples" ? "high" : "low", async () => {
    let raw = [];
    if (selected.length) {
      if (COMPILED.has(language) && selected.length >= PROBE_MIN_CASES) {
        // Each run compiles again, so find out about a compile error with one run instead of twenty.
        // Small suites skip this: the extra round trip costs more (~1-2 s) than a few wasted compiles.
        const [first] = await runBatch({ language, code, stdins: [selected[0].input], limits });
        raw =
          first.statusId === STATUS.COMPILE_ERROR
            ? selected.map(() => first)
            : [first, ...(await runBatch({ language, code, stdins: selected.slice(1).map((t) => t.input), limits }))];
      } else {
        raw = await runBatch({ language, code, stdins: selected.map((t) => t.input), limits });
      }
    }

    const cases = selected.map((t, i) => {
      const r = raw[i];
      const verdict = verdictOf(r, t.expected, mode);
      return {
        index: t.index,
        sample: Boolean(t.sample),
        weight: t.weight > 0 ? t.weight : 1,
        verdict,
        timeMs: r.timeMs,
        memoryKb: r.memoryKb,
        actual: r.stdout.slice(0, 2000),
        error: (verdict === "compile_error" ? r.compileOutput : r.stderr || r.message).slice(0, 1000),
        // kept only for sample cases when building the public view
        input: t.input,
        expected: t.expected,
      };
    });
    const compileError = cases.find((c) => c.verdict === "compile_error")?.error || null;
    return {
      language,
      total: cases.length,
      passed: cases.filter((c) => c.verdict === "passed").length,
      weightTotal: cases.reduce((s, c) => s + c.weight, 0),
      weightPassed: cases.filter((c) => c.verdict === "passed").reduce((s, c) => s + c.weight, 0),
      compileError,
      cases,
    };
  });
}

// 0-5 like every other written stage. 5 only when everything passes; otherwise partial credit, capped at 4.
function scoreOf(result) {
  if (!result.weightTotal || result.compileError) return 0;
  if (result.weightPassed === result.weightTotal) return 5;
  return Math.min(4, Math.floor((result.weightPassed / result.weightTotal) * 5));
}

// Text stored as the stage's rationale. Describes outcomes only: nothing about hidden inputs or outputs.
function rationaleOf(result) {
  if (result.compileError) return "The program did not compile.";
  const samples = result.cases.filter((c) => c.sample);
  const hidden = result.cases.filter((c) => !c.sample);
  const part = (list) => `${list.filter((c) => c.verdict === "passed").length}/${list.length}`;
  const parts = [`Passed ${result.passed}/${result.total} test cases`];
  if (samples.length && hidden.length) parts[0] += ` (sample ${part(samples)}, hidden ${part(hidden)})`;
  const times = result.cases.map((c) => c.timeMs).filter(Number.isFinite);
  if (times.length) parts.push(`slowest case ${Math.max(...times)} ms`);
  const firstBad = result.cases.find((c) => c.verdict !== "passed");
  if (firstBad) parts.push(`first failure: ${VERDICT_LABEL[firstBad.verdict]} on ${firstBad.sample ? "sample" : "hidden"} case ${firstBad.index + 1}`);
  return parts.join(". ") + ".";
}

// What the candidate may see. Samples show input / expected / actual; hidden cases show only the verdict.
function publicResult(result) {
  return {
    language: result.language,
    total: result.total,
    passed: result.passed,
    compileError: result.compileError,
    cases: result.cases.map((c) => ({
      index: c.index,
      sample: c.sample,
      verdict: c.verdict,
      label: VERDICT_LABEL[c.verdict],
      timeMs: c.timeMs,
      memoryKb: c.memoryKb,
      ...(c.sample ? { input: c.input, expected: c.expected, actual: c.actual, error: c.error } : {}),
    })),
  };
}

// The compact record kept on the attempt for the recruiter.
function storedResult(stage, result) {
  return {
    stage,
    language: result.language,
    passed: result.passed,
    total: result.total,
    score: scoreOf(result),
    compileError: result.compileError ? result.compileError.slice(0, 1000) : undefined,
    cases: result.cases.map((c) => ({ index: c.index, sample: c.sample, verdict: c.verdict, timeMs: c.timeMs ?? undefined, memoryKb: c.memoryKb ?? undefined })),
  };
}

// One free-form run (the Run button): a single job in the high-priority lane.
const runInteractive = (fn) => withSlot(1, "high", fn);

module.exports = { runInteractive, judge, scoreOf, rationaleOf, publicResult, storedResult, outputsMatch, parseFenced, toFenced, VERDICT_LABEL, MAX_TESTS };

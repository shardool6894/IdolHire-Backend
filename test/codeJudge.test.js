const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");

// A stand-in for Judge0 that "runs" a program by looking its source up in a table. It checks the request
// shape this app relies on (limits, network off, batching) but cannot prove behaviour of the real runner.
let server;
let seen;
const programs = {
  good: (stdin) => ({ id: 3, stdout: String(Number(stdin.trim()) * 2) + "\n" }),
  slow: () => ({ id: 5, stdout: "" }),
  crash: () => ({ id: 11, stdout: "", stderr: "boom" }),
  broken: () => ({ id: 6, compile: "error: expected ';'" }),
  sloppy: (stdin) => ({ id: 3, stdout: `${Number(stdin.trim()) * 2}   \r\n\r\n` }),
  half: (stdin) => (Number(stdin.trim()) > 2 ? { id: 3, stdout: "0\n" } : { id: 3, stdout: `${Number(stdin.trim()) * 2}\n` }),
};
const b64 = (s) => Buffer.from(s ?? "", "utf8").toString("base64");
const unb64 = (s) => Buffer.from(s ?? "", "base64").toString("utf8");
const results = new Map();

test.before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      res.setHeader("content-type", "application/json");
      if (url.pathname === "/languages") return res.end(JSON.stringify([{ id: 100, name: "Python (3.12.5)" }, { id: 54, name: "C++ (GCC 9.2.0)" }]));
      if (req.method === "POST" && url.pathname === "/submissions/batch") {
        const { submissions } = JSON.parse(body);
        seen.push(...submissions);
        const tokens = submissions.map((s, i) => {
          const token = `t${results.size}`;
          const r = programs[unb64(s.source_code)](unb64(s.stdin));
          results.set(token, { token, status: { id: r.id, description: "x" }, stdout: b64(r.stdout), stderr: b64(r.stderr), compile_output: b64(r.compile), time: "0.010", memory: 1000 });
          return { token };
        });
        return res.end(JSON.stringify(tokens));
      }
      if (url.pathname === "/submissions/batch") {
        const tokens = url.searchParams.get("tokens").split(",");
        return res.end(JSON.stringify({ submissions: tokens.map((t) => results.get(t)) }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, r));
  process.env.JUDGE0_URL = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());
test.beforeEach(() => {
  seen = [];
});

const judgeLib = require("../services/codeJudge");
const coding = {
  languages: ["python", "cpp"],
  timeLimitMs: 1000,
  memoryLimitMb: 128,
  testCases: [
    { input: "1\n", expected: "2", sample: true },
    { input: "2\n", expected: "4", sample: true },
    { input: "3\n", expected: "6" },
    { input: "4\n", expected: "8" },
  ],
};

test("output comparison ignores trailing spaces and blank lines, not content", () => {
  assert.ok(judgeLib.outputsMatch("a  \r\nb\n\n", "a\nb"));
  assert.ok(!judgeLib.outputsMatch("a b", "a  b"));
  assert.ok(judgeLib.outputsMatch("a   b\n", "a b", "tokens"));
  assert.ok(!judgeLib.outputsMatch("1 2", "1 2 3", "tokens"));
});

test("fenced answers round-trip", () => {
  const text = judgeLib.toFenced("python", "print(1)\n```x");
  assert.deepStrictEqual(judgeLib.parseFenced(text), { language: "python", code: "print(1)\n```x" });
  assert.strictEqual(judgeLib.parseFenced("just words"), null);
});

test("all cases pass: full score and every case is sent with explicit limits and no network", async () => {
  const result = await judgeLib.judge({ language: "python", code: "good", coding });
  assert.strictEqual(result.passed, 4);
  assert.strictEqual(judgeLib.scoreOf(result), 5);
  assert.strictEqual(seen.length, 4);
  for (const s of seen) {
    assert.strictEqual(s.enable_network, false);
    assert.strictEqual(s.cpu_time_limit, 5); // 1 s x python factor 5
    assert.ok(s.wall_time_limit >= s.cpu_time_limit);
    assert.ok(s.memory_limit >= 128 * 1024);
    assert.ok(s.max_processes_and_or_threads > 0 && s.max_file_size > 0 && s.stack_limit > 0);
  }
});

test("trailing whitespace and CRLF from the program still count as correct", async () => {
  const result = await judgeLib.judge({ language: "python", code: "sloppy", coding });
  assert.strictEqual(result.passed, 4);
});

test("partial credit is capped below 5 and the rationale names verdicts, not data", async () => {
  const result = await judgeLib.judge({ language: "python", code: "half", coding });
  assert.strictEqual(result.passed, 2);
  assert.strictEqual(judgeLib.scoreOf(result), 2); // floor(2/4*5)
  const why = judgeLib.rationaleOf(result);
  assert.match(why, /Passed 2\/4/);
  assert.match(why, /hidden case 3/);
  assert.doesNotMatch(why, /\b6\b|\b8\b/); // expected outputs of hidden cases never appear
});

test("time limit, runtime error and compile error get their own verdicts", async () => {
  assert.strictEqual((await judgeLib.judge({ language: "python", code: "slow", coding })).cases[0].verdict, "time_limit");
  assert.strictEqual((await judgeLib.judge({ language: "python", code: "crash", coding })).cases[0].verdict, "runtime_error");
  const broken = await judgeLib.judge({ language: "python", code: "broken", coding });
  assert.ok(broken.compileError);
  assert.strictEqual(judgeLib.scoreOf(broken), 0);
});

test("a small compiled suite goes out as one batch", async () => {
  const broken = await judgeLib.judge({ language: "cpp", code: "broken", coding });
  assert.strictEqual(seen.length, 4);
  assert.ok(broken.cases.every((c) => c.verdict === "compile_error"));
});

test("a large compiled suite is probed with one run before the rest are queued", async () => {
  const big = { ...coding, testCases: Array.from({ length: 8 }, (_, i) => ({ input: `${i}
`, expected: String(i * 2) })) };
  const broken = await judgeLib.judge({ language: "cpp", code: "broken", coding: big });
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(broken.cases.length, 8);
  assert.ok(broken.cases.every((c) => c.verdict === "compile_error"));
  seen = [];
  await judgeLib.judge({ language: "cpp", code: "good", coding: big });
  assert.strictEqual(seen.length, 8);
});

test("samples scope runs only sample cases, and the public view hides hidden data", async () => {
  const samples = await judgeLib.judge({ language: "python", code: "good", coding, scope: "samples" });
  assert.strictEqual(samples.total, 2);
  assert.strictEqual(seen.length, 2);

  const all = await judgeLib.judge({ language: "python", code: "half", coding });
  const view = judgeLib.publicResult(all);
  const hidden = view.cases.filter((c) => !c.sample);
  assert.ok(hidden.length === 2 && hidden.every((c) => !("input" in c) && !("expected" in c) && !("actual" in c)));
  assert.ok(view.cases.filter((c) => c.sample).every((c) => "input" in c && "expected" in c));
  const stored = judgeLib.storedResult(2, all);
  assert.doesNotMatch(JSON.stringify(stored), /expected|input|actual/);
});

test("production refuses the shared public Judge0 unless explicitly allowed", async () => {
  const saved = { url: process.env.JUDGE0_URL, env: process.env.NODE_ENV };
  delete process.env.JUDGE0_URL;
  process.env.NODE_ENV = "production";
  const { runBatch } = require("../services/codeRunner");
  await assert.rejects(() => runBatch({ language: "python", code: "x", stdins: [""] }), /isn't configured/);
  process.env.JUDGE0_URL = saved.url;
  process.env.NODE_ENV = saved.env;
});

test("seeded problems have samples, bounded sizes and computed answers", () => {
  const { codingSequences } = require("../scripts/codingProblems");
  for (const seq of codingSequences("notes")) {
    for (const q of seq.questions) {
      assert.ok(q.coding.testCases.some((t) => t.sample), q.axis);
      assert.ok(q.coding.testCases.length <= judgeLib.MAX_TESTS, q.axis);
      assert.ok(q.prompt.length <= 2000, q.axis);
      assert.ok(q.coding.testCases.every((t) => t.input.length <= 1_000_000 && typeof t.expected === "string"), q.axis);
      for (const l of q.coding.languages) assert.ok(q.coding.starterCode[l]?.trim(), `${q.axis} ${l}`);
    }
  }
});

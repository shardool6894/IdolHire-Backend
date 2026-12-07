// Runs candidate code in a remote sandbox through the Judge0 API (https://ce.judge0.com/).
//
// Judge0 is open source, so "build our own later" just means pointing JUDGE0_URL at your own server:
// nothing else in the app changes. Env vars (all optional):
//   JUDGE0_URL          base URL, default https://ce.judge0.com (the shared public instance)
//   JUDGE0_AUTH_TOKEN   sent as a header if set. Self-hosted Judge0 expects X-Auth-Token by default
//   JUDGE0_AUTH_HEADER  header name for the token, default X-Auth-Token
//   JUDGE0_LANGUAGE_IDS JSON like {"python":100} to pin a language id instead of auto-detecting it
//
// Every error thrown has a user-safe `message` and an HTTP `status` for the route to relay.
//
// This file never executes candidate code itself: it only talks HTTP to the runner. In production the runner
// must be YOUR OWN Judge0 on a separate host (see deploy/judge0/README.md). The shared public instance is
// refused unless ALLOW_PUBLIC_JUDGE0=true, because it is rate limited, outside your control, and would
// receive the hidden test cases along with the candidate's code.
//
// Every submission is sent with explicit limits (CPU time, wall time, memory, stack, processes, file size)
// and with the network switched off, so the limits do not depend on how the runner happens to be configured.

const REQUEST_TIMEOUT_MS = 20_000;
// Results usually land within ~1 s, so the first look comes early and the gap widens up to POLL_MAX_MS.
// A flat 600 ms delay added up to 0.6 s to every run; Judge0's own wait=true mode checks only once a second.
const POLL_FIRST_MS = 150;
const POLL_MAX_MS = 600;
const pollDelay = (n) => Math.min(POLL_MAX_MS, Math.round(POLL_FIRST_MS * 1.5 ** n));
const POLL_BUDGET_MS = 15_000;
const LANGUAGE_CACHE_MS = 60 * 60 * 1000;
const BATCH_SIZE = 20; // Judge0's default MAX_SUBMISSION_BATCH_SIZE
const BATCH_POLL_BUDGET_MS = 60_000;
const MAX_BATCH_BYTES = 3_000_000;

// Defaults for the free-form "Run" button. Question-specific limits come from runBatch's `limits`.
// Units follow Judge0: seconds for times, kilobytes for memory/stack/file size.
const DEFAULT_LIMITS = Object.freeze({
  cpuTimeSec: 5,
  wallTimeSec: 10,
  memoryKb: 256_000,
  stackKb: 64_000,
  maxProcesses: 30, // bounds fork bombs; a JVM needs a few dozen threads, so don't set this too low
  maxFileSizeKb: 1024,
});

// Judge0 names its runtimes like "Python (3.12.5)". Language ids differ between Judge0 versions, so we look
// the id up by name and take the newest matching version instead of hard-coding numbers.
const LANGUAGE_NAMES = {
  javascript: /^JavaScript \(Node\.js ([\d.]+)\)$/,
  python: /^Python \((3[\d.]*)\)$/,
  java: /^Java \((?:OpenJDK|JDK) ([\d.]+)\)$/,
  cpp: /^C\+\+ \(GCC ([\d.]+)\)$/,
};

// Judge0 status ids: 1 queued, 2 running, 3 accepted (ran fine), 5 time limit, 6 compile error,
// 7-12 runtime errors, 13 internal error, 14 exec format error.
const { HttpError } = require("../middleware/errorHandler");

const STATUS = { ACCEPTED: 3, TIME_LIMIT: 5, COMPILE_ERROR: 6, INTERNAL_ERROR: 13 };

class CodeRunnerError extends HttpError {
  constructor(message, status = 502) {
    super(status, message);
    this.name = "CodeRunnerError";
  }
}

const PUBLIC_JUDGE0 = "https://ce.judge0.com";
const baseUrl = () => (process.env.JUDGE0_URL || PUBLIC_JUDGE0).replace(/\/$/, "");

// Production must point at an instance the team runs. Checked on every call so a missing env var can't be missed.
function assertRunnerAllowed() {
  const isPublic = baseUrl() === PUBLIC_JUDGE0;
  if (process.env.NODE_ENV === "production" && isPublic && process.env.ALLOW_PUBLIC_JUDGE0 !== "true") {
    console.error("JUDGE0_URL is not set: refusing to send candidate code to the shared public Judge0 in production.");
    throw new CodeRunnerError("The code runner isn't configured.", 503);
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const encode = (text) => Buffer.from(text, "utf8").toString("base64");
const decode = (b64) => (typeof b64 === "string" ? Buffer.from(b64, "base64").toString("utf8") : "");

function headers() {
  const h = { "Content-Type": "application/json" };
  if (process.env.JUDGE0_AUTH_TOKEN) h[process.env.JUDGE0_AUTH_HEADER || "X-Auth-Token"] = process.env.JUDGE0_AUTH_TOKEN;
  return h;
}

// fetch with a timeout, turning network failures into a CodeRunnerError.
async function call(path, options = {}) {
  assertRunnerAllowed();
  try {
    return await fetch(`${baseUrl()}${path}`, { ...options, headers: headers(), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    console.error(`Judge0 unreachable (${path}): ${err.name}`);
    throw new CodeRunnerError("The code runner isn't available right now.");
  }
}

// Turns a non-2xx response into a CodeRunnerError. 429 means the shared instance is rate limiting us.
async function fail(res, path) {
  const body = (await res.text().catch(() => "")).slice(0, 300);
  console.error(`Judge0 ${path} -> ${res.status}: ${body}`);
  if (res.status === 429) throw new CodeRunnerError("The code runner is busy. Try again in a few seconds.", 503);
  throw new CodeRunnerError("The code runner isn't available right now.");
}

const versionParts = (v) => v.split(".").map(Number);
function newerThan(a, b) {
  const [x, y] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

let languageCache = { ids: null, fetchedAt: 0 };

async function languageIds() {
  if (languageCache.ids && Date.now() - languageCache.fetchedAt < LANGUAGE_CACHE_MS) return languageCache.ids;

  const res = await call("/languages");
  if (!res.ok) await fail(res, "/languages");
  const list = await res.json().catch(() => []);

  const ids = {};
  for (const [key, pattern] of Object.entries(LANGUAGE_NAMES)) {
    let best = null;
    for (const lang of Array.isArray(list) ? list : []) {
      const match = pattern.exec(lang?.name ?? "");
      if (match && (!best || newerThan(match[1], best.version))) best = { id: lang.id, version: match[1] };
    }
    if (best) ids[key] = best.id;
  }
  languageCache = { ids, fetchedAt: Date.now() };
  return ids;
}

async function resolveLanguageId(language) {
  try {
    const pinned = JSON.parse(process.env.JUDGE0_LANGUAGE_IDS || "{}")[language];
    if (Number.isInteger(pinned)) return pinned;
  } catch {
    console.error("JUDGE0_LANGUAGE_IDS is not valid JSON, ignoring it");
  }
  const id = (await languageIds())[language];
  if (!id) throw new CodeRunnerError(`The code runner doesn't support ${language} right now.`);
  return id;
}

// Judge0 field names for a limits object. The network is always off; wall time is never below CPU time.
function limitFields(limits = {}) {
  const l = { ...DEFAULT_LIMITS, ...limits };
  return {
    cpu_time_limit: l.cpuTimeSec,
    wall_time_limit: Math.max(l.wallTimeSec, l.cpuTimeSec),
    memory_limit: l.memoryKb,
    stack_limit: l.stackKb,
    max_processes_and_or_threads: l.maxProcesses,
    max_file_size: l.maxFileSizeKb,
    enable_network: false,
  };
}

const statusIdOf = (r) => r?.status?.id ?? r?.status_id;
const isFinished = (r) => r && statusIdOf(r) > 2;

// Creates the submission and polls until it finishes. wait=true is avoided on purpose: Judge0 holds that request
// open and re-checks only once a second, which made a 40 ms program take 2 s end to end.
async function submit(payload) {
  const res = await call("/submissions?base64_encoded=true", { method: "POST", body: JSON.stringify(payload) });
  if (res.status === 400) {
    const text = await res.text().catch(() => "");
    console.error(`Judge0 /submissions -> 400: ${text.slice(0, 300)}`);
    throw new CodeRunnerError("The code runner rejected that request.", 400);
  }
  if (!res.ok) await fail(res, "/submissions");

  const created = await res.json().catch(() => ({}));
  if (isFinished(created)) return created;
  if (!created.token) throw new CodeRunnerError("The code runner isn't available right now.");

  const deadline = Date.now() + POLL_BUDGET_MS;
  for (let n = 0; Date.now() < deadline; n++) {
    await sleep(pollDelay(n));
    const poll = await call(`/submissions/${encodeURIComponent(created.token)}?base64_encoded=true`);
    if (!poll.ok) await fail(poll, "/submissions/:token");
    const latest = await poll.json().catch(() => ({}));
    if (isFinished(latest)) {
      forget([created.token]);
      return latest;
    }
  }
  throw new CodeRunnerError("The code runner took too long to respond.");
}

// Judge0 keeps every submission (source, input, output) in its Postgres for ever unless told otherwise. Once a result
// has been read nobody needs it again, so delete it. Best effort and fire-and-forget: it needs ENABLE_SUBMISSION_DELETE=true
// on the runner, and when that is off (400) we stop asking. Leftovers: see deploy/judge0/README.md for a purge query.
let deleteSupported = true;
function forget(tokens) {
  if (!deleteSupported) return;
  for (const token of tokens) {
    if (!token) continue;
    call(`/submissions/${encodeURIComponent(token)}?fields=token`, { method: "DELETE" })
      .then(async (res) => {
        if (res.status === 400) deleteSupported = false;
        else await res.arrayBuffer().catch(() => {});
      })
      .catch(() => {});
  }
}

// Same text the candidate would see in a terminal, plus a line for limits or crashes that print nothing.
function buildOutput(r) {
  const stdout = decode(r.stdout);
  const stderr = decode(r.stderr);
  const compile = decode(r.compile_output);
  const message = decode(r.message);
  const id = r.status.id;

  if (id === STATUS.COMPILE_ERROR) return compile || message || "Compilation failed.";
  if (id === STATUS.ACCEPTED) return stdout + stderr;

  const parts = [stdout, stderr, message].filter(Boolean);
  if (id === STATUS.TIME_LIMIT) parts.push("Time limit exceeded.");
  else if (!stderr && !message) parts.push(r.status.description);
  return parts.join(stdout && !stdout.endsWith("\n") ? "\n" : "");
}

// Runs `code` and returns { output, exitCode, error, status, timeMs, memoryKb }. `error` is true for anything
// other than a clean run (compile error, crash, time limit).
async function runCode({ language, code, stdin, limits }) {
  const result = await submit({
    language_id: await resolveLanguageId(language),
    source_code: encode(code),
    ...(stdin ? { stdin: encode(stdin) } : {}),
    ...limitFields(limits),
  });

  if (result.status.id === STATUS.INTERNAL_ERROR) {
    console.error(`Judge0 internal error: ${decode(result.message)}`);
    throw new CodeRunnerError("The code runner had a problem. Try again.");
  }

  const seconds = Number.parseFloat(result.time);
  return {
    output: buildOutput(result),
    exitCode: result.exit_code ?? null,
    error: result.status.id !== STATUS.ACCEPTED,
    status: result.status.description,
    timeMs: Number.isFinite(seconds) ? Math.round(seconds * 1000) : null,
    memoryKb: result.memory ?? null,
  };
}


// ---------- many runs of the same program (one per test case) ----------

// POST /submissions/batch with a couple of retries when the runner says its queue is full or busy.
async function createBatch(submissions) {
  for (let attempt = 0; ; attempt++) {
    const res = await call("/submissions/batch?base64_encoded=true", { method: "POST", body: JSON.stringify({ submissions }) });
    if (res.ok) {
      const list = await res.json().catch(() => []);
      if (!Array.isArray(list) || list.length !== submissions.length || list.some((s) => !s?.token)) {
        console.error("Judge0 /submissions/batch returned an unexpected body");
        throw new CodeRunnerError("The code runner isn't available right now.");
      }
      return list.map((s) => s.token);
    }
    if ((res.status === 503 || res.status === 429) && attempt < 3) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    await fail(res, "/submissions/batch");
  }
}

// Polls until every token has finished. Returns the results in token order.
async function collectBatch(tokens) {
  const done = new Map();
  const deadline = Date.now() + BATCH_POLL_BUDGET_MS;
  for (let n = 0; done.size < tokens.length; n++) {
    await sleep(pollDelay(n));
    if (Date.now() > deadline) throw new CodeRunnerError("The code runner took too long to respond.");
    const pending = tokens.filter((t) => !done.has(t));
    const res = await call(`/submissions/batch?base64_encoded=true&fields=*&tokens=${pending.map(encodeURIComponent).join(",")}`);
    if (!res.ok) await fail(res, "/submissions/batch (poll)");
    const body = await res.json().catch(() => ({}));
    for (const r of Array.isArray(body?.submissions) ? body.submissions : []) {
      if (r?.token && isFinished(r)) done.set(r.token, r);
    }
  }
  forget(tokens);
  return tokens.map((t) => done.get(t));
}

// Runs `code` once per entry of `stdins` (same limits for all) and returns one normalised result per entry:
// { statusId, status, stdout, stderr, compileOutput, message, timeMs, memoryKb, exitCode }.
// Nothing is compared here: the caller decides what counts as a correct output.
async function runBatch({ language, code, stdins, limits }) {
  const languageId = await resolveLanguageId(language);
  const fields = limitFields(limits);
  const source = encode(code);
  const out = [];
  // At most BATCH_SIZE runs and about 3 MB of input per request, so a few huge cases don't make one giant body.
  const chunks = [];
  for (let i = 0, bytes = 0; i < stdins.length; i++) {
    const size = (stdins[i] || "").length;
    if (!chunks.length || chunks[chunks.length - 1].length >= BATCH_SIZE || bytes + size > MAX_BATCH_BYTES) {
      chunks.push([]);
      bytes = 0;
    }
    chunks[chunks.length - 1].push(stdins[i]);
    bytes += size;
  }
  for (const chunk of chunks) {
    const tokens = await createBatch(
      chunk.map((stdin) => ({ language_id: languageId, source_code: source, ...(stdin ? { stdin: encode(stdin) } : {}), ...fields }))
    );
    for (const r of await collectBatch(tokens)) {
      if (statusIdOf(r) === STATUS.INTERNAL_ERROR) {
        console.error(`Judge0 internal error: ${decode(r.message)}`);
        throw new CodeRunnerError("The code runner had a problem. Try again.");
      }
      const seconds = Number.parseFloat(r.time);
      out.push({
        statusId: statusIdOf(r),
        status: r.status?.description ?? "",
        stdout: decode(r.stdout),
        stderr: decode(r.stderr),
        compileOutput: decode(r.compile_output),
        message: decode(r.message),
        timeMs: Number.isFinite(seconds) ? Math.round(seconds * 1000) : null,
        memoryKb: r.memory ?? null,
        exitCode: r.exit_code ?? null,
      });
    }
  }
  return out;
}

module.exports = { runCode, runBatch, STATUS, DEFAULT_LIMITS, CodeRunnerError, _resetLanguageCache: () => (languageCache = { ids: null, fetchedAt: 0 }) };

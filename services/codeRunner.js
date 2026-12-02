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

const REQUEST_TIMEOUT_MS = 20_000;
const POLL_INTERVAL_MS = 600;
const POLL_BUDGET_MS = 15_000;
const LANGUAGE_CACHE_MS = 60 * 60 * 1000;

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
const STATUS = { ACCEPTED: 3, WRONG_ANSWER: 4, TIME_LIMIT: 5, COMPILE_ERROR: 6, INTERNAL_ERROR: 13 };

class CodeRunnerError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

const baseUrl = () => (process.env.JUDGE0_URL || "https://ce.judge0.com").replace(/\/$/, "");
const encode = (text) => Buffer.from(text, "utf8").toString("base64");
const decode = (b64) => (typeof b64 === "string" ? Buffer.from(b64, "base64").toString("utf8") : "");

function headers() {
  const h = { "Content-Type": "application/json" };
  if (process.env.JUDGE0_AUTH_TOKEN) h[process.env.JUDGE0_AUTH_HEADER || "X-Auth-Token"] = process.env.JUDGE0_AUTH_TOKEN;
  return h;
}

// fetch with a timeout, turning network failures into a CodeRunnerError.
async function call(path, options = {}) {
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

const isFinished = (r) => r && r.status && r.status.id > 2;

// Creates the submission. Asks Judge0 to hold the request until the run finishes (wait=true); if the instance
// has switched that off, creates it normally and polls for the result instead.
async function submit(payload) {
  const send = (query) => call(`/submissions?base64_encoded=true${query}`, { method: "POST", body: JSON.stringify(payload) });

  let res = await send("&wait=true");
  if (res.status === 400) {
    const text = await res.text().catch(() => "");
    if (!/wait/i.test(text)) {
      console.error(`Judge0 /submissions -> 400: ${text.slice(0, 300)}`);
      throw new CodeRunnerError("The code runner rejected that request.", 400);
    }
    res = await send(""); // wait not allowed here
  }
  if (!res.ok) await fail(res, "/submissions");

  const result = await res.json().catch(() => ({}));
  if (isFinished(result)) return result;
  if (!result.token) throw new CodeRunnerError("The code runner isn't available right now.");

  const deadline = Date.now() + POLL_BUDGET_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    const poll = await call(`/submissions/${encodeURIComponent(result.token)}?base64_encoded=true`);
    if (!poll.ok) await fail(poll, "/submissions/:token");
    const latest = await poll.json().catch(() => ({}));
    if (isFinished(latest)) return latest;
  }
  throw new CodeRunnerError("The code runner took too long to respond.");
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
async function runCode({ language, code, stdin, expected, limits = {} }) {
  const result = await submit({
    language_id: await resolveLanguageId(language),
    source_code: encode(code),
    ...(stdin ? { stdin: encode(stdin) } : {}),
    ...(expected !== undefined ? { expected_output: encode(expected) } : {}),
    // Judge0 enforces these in its own sandbox (isolate): CPU/wall time in seconds, memory and file size in KB.
    // Network and filesystem access are off by default on Judge0 and are left that way.
    ...(limits.timeMs ? { cpu_time_limit: limits.timeMs / 1000, wall_time_limit: (limits.timeMs / 1000) * 2 + 1 } : {}),
    ...(limits.memoryKb ? { memory_limit: limits.memoryKb } : {}),
    max_file_size: 1024,
    max_processes_and_or_threads: 30,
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
    statusId: result.status.id,
    stdout: decode(result.stdout),
    timeMs: Number.isFinite(seconds) ? Math.round(seconds * 1000) : null,
    memoryKb: result.memory ?? null,
  };
}

module.exports = { runCode, CodeRunnerError, _resetLanguageCache: () => (languageCache = { ids: null, fetchedAt: 0 }) };

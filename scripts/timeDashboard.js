// Read-only: polls the live dashboard endpoints the way open recruiter tabs do and prints timings.
// It only sends GET requests, so it is safe to point at a real server.
//
//   ASSESSMENT_ID=<id> TOKEN=<recruiter JWT> node scripts/timeDashboard.js
//
// TOKEN is the value of the "token" cookie after a recruiter logs in (browser dev tools > Application > Cookies).
// Optional: API_URL (default http://localhost:8000/api), TABS (simulated open tabs, default 3),
// ROUNDS (polls per tab, default 20), INTERVAL_MS (gap between polls, default 1000; the real UI uses 10000),
// VERBOSE=1 (print every request's time; best with TABS=1, to see which requests are slow and when).

const API_URL = (process.env.API_URL || "http://localhost:8000/api").replace(/\/+$/, "");
const { ASSESSMENT_ID, TOKEN } = process.env;
const TABS = Number(process.env.TABS) || 3;
const ROUNDS = Number(process.env.ROUNDS) || 20;
const INTERVAL_MS = Number(process.env.INTERVAL_MS) || 1000;
const VERBOSE = process.env.VERBOSE === "1";
const T0 = performance.now();

if (!ASSESSMENT_ID || !TOKEN) {
  console.error("Set ASSESSMENT_ID and TOKEN (see the comment at the top of this file).");
  process.exit(1);
}

if (!/^[a-f0-9]{24}$/i.test(ASSESSMENT_ID)) {
  console.error(
    `ASSESSMENT_ID "${ASSESSMENT_ID}" is not a valid id (it must be 24 letters/digits, like 665f1c2a9b3e4a0012345678).\n` +
      "Copy it from the browser address bar on the assessment's page (.../recruiter/assessments/<id>/...).\n" +
      "Note: the short join code shown as \"Token\" on the dashboard is NOT the id."
  );
  process.exit(1);
}

const timings = { dashboard: [], students: [] };
const errors = new Map(); // "HTTP 400: Invalid id" -> count

async function timed(name, path) {
  const start = performance.now();
  try {
    const res = await fetch(`${API_URL}${path}`, { headers: { Cookie: `token=${TOKEN}` } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.error || "(no message)"}`);
    const ms = performance.now() - start;
    timings[name].push(ms);
    if (VERBOSE) console.log(`t+${((start - T0) / 1000).toFixed(1).padStart(5)}s  ${name.padEnd(9)} ${ms.toFixed(0)}ms`);
    return true;
  } catch (err) {
    const msg = `${name}: ${err.message}`;
    errors.set(msg, (errors.get(msg) || 0) + 1);
    return false;
  }
}

// One poll = the same two requests the dashboard page sends together.
const poll = () =>
  Promise.all([timed("dashboard", `/assessments/${ASSESSMENT_ID}/dashboard`), timed("students", `/assessments/${ASSESSMENT_ID}/students?page=1`)]);

async function tab() {
  for (let i = 0; i < ROUNDS; i++) {
    await poll();
    if (i < ROUNDS - 1) await new Promise((r) => setTimeout(r, INTERVAL_MS));
  }
}

function pct(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function reportErrors() {
  for (const [msg, n] of errors) console.error(`  ${n} x ${msg}`);
}

async function main() {
  console.log(`${TABS} tab(s) x ${ROUNDS} polls, every ${INTERVAL_MS} ms, against ${API_URL}`);

  // One test poll first, so a wrong id/token is reported once instead of on every request.
  await poll();
  if (errors.size) {
    console.error("The first test request failed, so nothing was timed:");
    reportErrors();
    console.error("401 = bad or expired TOKEN, 404 = assessment not found or not yours, 400 = malformed id.");
    process.exit(1);
  }
  timings.dashboard.length = 0; // don't count the warm-up poll
  timings.students.length = 0;

  await Promise.all(Array.from({ length: TABS }, tab));

  for (const [name, list] of Object.entries(timings)) {
    if (!list.length) {
      console.log(`${name}: no successful requests`);
      continue;
    }
    const s = [...list].sort((a, b) => a - b);
    console.log(
      `${name.padEnd(10)} n=${s.length}  p50=${pct(s, 50).toFixed(0)}ms  p95=${pct(s, 95).toFixed(0)}ms  max=${s.at(-1).toFixed(0)}ms`
    );
  }
  if (errors.size) {
    console.error("Some requests failed:");
    reportErrors();
  }
  process.exit(errors.size ? 1 : 0);
}

main();
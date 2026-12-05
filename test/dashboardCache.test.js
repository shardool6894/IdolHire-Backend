const test = require("node:test");
const assert = require("node:assert/strict");

const Attempt = require("../models/attempt");
const ProctorEvent = require("../models/proctorEvent");
const SessionLog = require("../models/sessionLog");
const User = require("../models/user");
const { getDashboardData, listPaginatedStudents, _cacheSize } = require("../services/assessmentAnalyticsService");

// Each test uses its own assessment id: the cache is module-level and keyed by assessment.
let nextId = 0;
const fakeAssessment = () => ({
  _id: `assessment-${++nextId}`,
  effectiveQuestions: () => [{}, {}],
  toPublic: () => ({}),
});

// What loadAttemptSummaries gets back from the aggregation (counts instead of answers) and from the user lookup.
const attemptRow = () => ({
  _id: "attempt-1",
  candidate: "user-1",
  startedAt: new Date("2026-01-01T10:00:00Z"),
  expiresAt: new Date("2026-01-01T11:00:00Z"),
  submittedAt: new Date("2026-01-01T10:30:00Z"),
  answered: 1,
  aiUsed: 0,
});
const userRow = { _id: "user-1", name: "Asha", email: "asha@example.com", session: {} };

// Replaces the DB calls the loader makes. Returns { loads } so tests can count real loads
// (one Attempt.aggregate per load).
function stubDb(t, { fail = false } = {}) {
  const state = { loads: 0, fail };
  const chainOf = (rows) => {
    const chain = {
      select: () => chain,
      populate: () => chain,
      limit: () => chain,
      sort: () => chain,
      lean: async () => rows(),
    };
    return chain;
  };
  t.mock.method(Attempt, "aggregate", async () => {
    state.loads++;
    if (state.fail) throw new Error("db down");
    return [attemptRow()];
  });
  t.mock.method(User, "find", () => chainOf(() => [userRow]));
  t.mock.method(ProctorEvent, "aggregate", async () => []);
  t.mock.method(SessionLog, "find", () => chainOf(() => []));
  return state;
}

// Lets a test move "now" forward to cross the cache TTL without waiting.
function fakeClock(t) {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  return (ms) => (now += ms);
}

test("dashboard and student list in the same poll share one load", async (t) => {
  const db = stubDb(t);
  const assessment = fakeAssessment();

  const [dash, students] = await Promise.all([getDashboardData(assessment), listPaginatedStudents(assessment, {})]);

  assert.equal(db.loads, 1);
  assert.equal(dash.counts.joined, 1);
  assert.equal(dash.counts.submitted, 1);
  assert.equal(students.total, 1);
  assert.equal(students.students[0].name, "Asha");
});

test("repeat requests inside the TTL are served from cache", async (t) => {
  const db = stubDb(t);
  const tick = fakeClock(t);
  const assessment = fakeAssessment();

  await getDashboardData(assessment);
  tick(4000);
  await getDashboardData(assessment);

  assert.equal(db.loads, 1);
});

test("the cache expires after the TTL", async (t) => {
  const db = stubDb(t);
  const tick = fakeClock(t);
  const assessment = fakeAssessment();

  await getDashboardData(assessment);
  tick(5001);
  await getDashboardData(assessment);

  assert.equal(db.loads, 2);
});

test("different assessments never share cached rows", async (t) => {
  const db = stubDb(t);

  await getDashboardData(fakeAssessment());
  await getDashboardData(fakeAssessment());

  assert.equal(db.loads, 2);
});

test("a failed load is not cached, so the next request retries", async (t) => {
  const db = stubDb(t, { fail: true });
  const assessment = fakeAssessment();

  await assert.rejects(getDashboardData(assessment), /db down/);

  db.fail = false;
  const dash = await getDashboardData(assessment);

  assert.equal(db.loads, 2);
  assert.equal(dash.counts.joined, 1);
});

test("expired entries are removed so the cache does not grow forever", async (t) => {
  stubDb(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const before = _cacheSize();

  await getDashboardData(fakeAssessment());
  assert.equal(_cacheSize(), before + 1);

  t.mock.timers.tick(30000); // kept up to the stale window so it can be served while reloading
  assert.equal(_cacheSize(), before);
});
test("a stale entry is served at once while one background reload runs", async (t) => {
  const db = stubDb(t);
  const tick = fakeClock(t);
  const assessment = fakeAssessment();

  await getDashboardData(assessment);
  tick(6000); // past the TTL, inside the stale window
  const [a, b] = await Promise.all([getDashboardData(assessment), getDashboardData(assessment)]);

  assert.equal(a.counts.joined, 1);
  assert.equal(b.counts.joined, 1);
  assert.equal(db.loads, 2); // the first load plus ONE refresh for both polls
});

test("a failed background reload keeps serving the stale rows", async (t) => {
  const db = stubDb(t);
  const tick = fakeClock(t);
  const assessment = fakeAssessment();

  await getDashboardData(assessment);
  db.fail = true;
  tick(6000);
  assert.equal((await getDashboardData(assessment)).counts.joined, 1); // stale, refresh fails quietly
  await new Promise((r) => setImmediate(r));
  assert.equal((await getDashboardData(assessment)).counts.joined, 1); // still stale-served, not an error
});

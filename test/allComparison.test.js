// /api/assessments/all/comparison must reach the handler (validateIdParams only guards routes that have :id),
// while a malformed :id is still rejected.
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const Module = require("node:module");
const http = require("node:http");

const fake = (p, exports) => {
  const id = require.resolve(path.join(__dirname, "..", p));
  const m = new Module(id);
  m.filename = id;
  m.exports = exports;
  m.loaded = true;
  require.cache[id] = m;
};
const noop = async (req, res) => res.json({ handler: true, id: req.params.id });
fake("controllers/assessments.js", Object.fromEntries(
  ["createAssessment", "draftFollowUps", "listAssessments", "updateAssessmentStatus", "getResults", "getDashboard", "getComparison", "downloadAiInteractionsCsv", "downloadCodingCsv", "listStudents", "downloadResultsCsv", "getAttemptDetail", "getCandidateResume"].map((n) => [n, noop])
));
fake("middleware/auth.js", { requireAuth: (req, res, next) => next(), requireAuthFast: (req, res, next) => next(), requireRole: () => (req, res, next) => next() });

const express = require("express");
const { errorHandler } = require("../middleware/errorHandler");

const get = (server, url) =>
  new Promise((resolve) => {
    http.get({ port: server.address().port, path: url }, (r) => {
      let b = "";
      r.on("data", (c) => (b += c));
      r.on("end", () => resolve({ status: r.statusCode, body: JSON.parse(b) }));
    });
  });

test("comparison across all assessments is not rejected as an invalid id", async () => {
  const app = express();
  app.use("/api/assessments", require("../routes/assessments"));
  app.use(errorHandler);
  const server = app.listen(0);
  try {
    const all = await get(server, "/api/assessments/all/comparison");
    assert.strictEqual(all.status, 200);
    assert.strictEqual(all.body.id, "all");
    assert.strictEqual((await get(server, "/api/assessments/nope/comparison")).status, 400);
    assert.strictEqual((await get(server, `/api/assessments/${"a".repeat(24)}/comparison`)).status, 200);
  } finally {
    server.close();
  }
});

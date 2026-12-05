const test = require("node:test");
const assert = require("node:assert/strict");
const Attempt = require("../models/attempt");
const User = require("../models/user");
const { sendResultsCsv } = require("../services/assessmentCsvService");

const chain = (rows) => {
  const c = { select: () => c, sort: () => c, limit: () => c, lean: async () => rows() };
  return c;
};

test("results CSV is streamed page by page with BOM and CRLF, never as one big string", async (t) => {
  const mkAttempt = (n) => ({
    _id: `a${n}`, candidate: `u${n}`, startedAt: new Date("2026-01-01T10:00:00Z"), submittedAt: new Date("2026-01-01T10:10:00Z"),
    expiresAt: new Date("2026-01-01T11:00:00Z"), answers: ["x"], evaluations: [{ stage: 0, score: 3, rationale: "r" }], aiUsedStages: [], helperMessages: [], aiTokensUsed: 5,
  });
  const pages = [Array.from({ length: 500 }, (_, i) => mkAttempt(i)), [mkAttempt(500)]];
  t.mock.method(Attempt, "find", () => chain(() => pages.shift() ?? []));
  t.mock.method(User, "find", () => chain(() => [{ _id: "u0", name: "Asha", email: "asha@example.com" }]));

  const writes = [];
  const res = { set() {}, write: (s) => writes.push(s), end: () => writes.push("END") };
  const assessment = { _id: "x", token: "T", typeOfInterview: "Non-SDE", effectiveQuestions: () => [{ prompt: "q" }] };
  await sendResultsCsv(res, assessment);

  assert.ok(writes[0].startsWith("﻿Candidate ID,Name,Email"));
  assert.equal(writes.at(-1), "END");
  assert.equal(writes.length, 4); // header, page 1, page 2, END
  assert.equal(writes[1].split("\r\n").length - 1, 500);
  assert.match(writes[1], /Asha,asha@example.com/);
  assert.match(writes[2], /\(deleted user\)/); // candidate not found for the second page
});

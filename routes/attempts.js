const express = require("express");
const { validateIdParams } = require("../middleware/validate");
const { HttpError } = require("../middleware/errorHandler");
const rateLimit = require("../middleware/rateLimit");
const { previewAssessment, joinAssessment, askHelperHint, lockHelper, saveAnswer, runSampleTests, skipQuestion, submitAttempt, getSummary, logProctorEvent } = require("../controllers/attempts");
const { requireAuthFast: requireAuth, requireRole } = require("../middleware/auth");
const { userKey } = require("../middleware/rateLimitKeys");

const router = express.Router();
validateIdParams(router, "id");

// Exam halls put many candidates behind one IP, so these are keyed per signed-in candidate (requireAuth
// runs first) with a generous per-IP ceiling on top. Preview is read-only and cheap; only FAILED joins
// (bad/guessed tokens) count toward the join limit.
const num = (name, fallback) => Number(process.env[name]) || fallback;
const tooMany = (req, res, next) => next(new HttpError(429, "Too many attempts, please try again later."));
const base = { windowMs: 15 * 60 * 1000, standardHeaders: true, legacyHeaders: false, handler: tooMany };
const previewLimiter = rateLimit({ ...base, name: "attempts-preview", limit: 120, keyGenerator: userKey });
const joinLimiter = rateLimit({ ...base, name: "attempts-join", limit: 30, keyGenerator: userKey, skipSuccessfulRequests: true });
const joinIpLimiter = rateLimit({ ...base, name: "attempts-join-ip", limit: num("JOIN_IP_LIMIT", 1500), skipSuccessfulRequests: true });

// Every Helper question is a paid AI call, so cap them per candidate (on top of the per-stage cap).
const helperLimiter = rateLimit({
  name: "attempts-helper",
  windowMs: 10 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  handler: (req, res, next) => next(new HttpError(429, "You're asking the Helper too quickly. Wait a moment.")),
});

// Each press of Run on a coding stage is a few runs on the code runner, so cap them per candidate.
const testRunLimiter = rateLimit({
  name: "attempts-run-tests",
  windowMs: 60 * 1000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  handler: (req, res, next) => next(new HttpError(429, "You're running tests too quickly. Wait a moment.")),
});

// Generous cap: tab switches and clipboard use can be frequent, but this stops log flooding.
const proctorLimiter = rateLimit({
  name: "attempts-proctor",
  windowMs: 60 * 1000,
  limit: 60,
  keyGenerator: (req) => String(req.user._id),
  handler: (req, res, next) => next(new HttpError(429, "Too many events")),
});

router.use(requireAuth, requireRole("candidate"));

router.post("/preview", previewLimiter, previewAssessment);
router.post("/join", joinIpLimiter, joinLimiter, joinAssessment);
router.post("/:id/helper", helperLimiter, askHelperHint);
router.post("/:id/lock", lockHelper);
router.post("/:id/answers", saveAnswer);
router.post("/:id/run-tests", testRunLimiter, runSampleTests);
router.post("/:id/skip", skipQuestion);
router.post("/:id/submit", submitAttempt);
const summaryLimiter = rateLimit({ ...base, name: "attempts-summary", windowMs: 60 * 1000, limit: 60, keyGenerator: userKey });
router.get("/:id/summary", summaryLimiter, getSummary);
router.post("/:id/proctor", proctorLimiter, logProctorEvent);

module.exports = router;

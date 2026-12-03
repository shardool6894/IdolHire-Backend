const express = require("express");
const { validateIdParams } = require("../middleware/validate");
const { HttpError } = require("../middleware/errorHandler");
const rateLimit = require("express-rate-limit");
const { previewAssessment, joinAssessment, askHelperHint, lockHelper, saveAnswer, runSampleTests, skipQuestion, submitAttempt, logProctorEvent } = require("../controllers/attempts");
const { requireAuth, requireRole } = require("../middleware/auth");

const router = express.Router();
validateIdParams(router, "id");

// Tokens are short, so slow down anyone trying to guess them.
const joinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next) => next(new HttpError(429, "Too many attempts, please try again later.")),
});

// Every Helper question is a paid AI call, so cap them per candidate (on top of the per-stage cap).
const helperLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  handler: (req, res, next) => next(new HttpError(429, "You're asking the Helper too quickly. Wait a moment.")),
});

// Each press of Run on a coding stage is a few runs on the code runner, so cap them per candidate.
const testRunLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  handler: (req, res, next) => next(new HttpError(429, "You're running tests too quickly. Wait a moment.")),
});

// Generous cap: tab switches and clipboard use can be frequent, but this stops log flooding.
const proctorLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  keyGenerator: (req) => String(req.user._id),
  handler: (req, res, next) => next(new HttpError(429, "Too many events")),
});

router.use(requireAuth, requireRole("candidate"));

router.post("/preview", joinLimiter, previewAssessment);
router.post("/join", joinLimiter, joinAssessment);
router.post("/:id/helper", helperLimiter, askHelperHint);
router.post("/:id/lock", lockHelper);
router.post("/:id/answers", saveAnswer);
router.post("/:id/run-tests", testRunLimiter, runSampleTests);
router.post("/:id/skip", skipQuestion);
router.post("/:id/submit", submitAttempt);
router.post("/:id/proctor", proctorLimiter, logProctorEvent);

module.exports = router;

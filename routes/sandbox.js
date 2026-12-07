// backend/routes/sandbox.js
const express = require("express");
const { HttpError } = require("../middleware/errorHandler");
const rateLimit = require("../middleware/rateLimit");
const { requireAuthFast: requireAuth, requireRole } = require("../middleware/auth");
const Attempt = require("../models/attempt");
const CodeRun = require("../models/codeRun");
const { runCode } = require("../services/codeRunner");
const { runInteractive: runLimited } = require("../services/codeJudge");

const router = express.Router();

// Allowlist: the client sends one of these keys, never a free-form language name. The runner service
// maps each key to the matching Judge0 language.
const LANGUAGES = new Set(["javascript", "python", "java", "cpp"]);
const MAX_CODE_CHARS = 10_000; // matches MAX_CODING_CHARS for test-case questions
const MAX_STDIN_CHARS = 2000;
const MAX_OUTPUT_CHARS = 10_000;

const runLimiter = rateLimit({
  name: "sandbox-run",
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  handler: (req, res, next) => next(new HttpError(429, "You're running code too quickly. Wait a moment.")),
});

async function recordRun(candidate, language, result) {
  const now = new Date();
  const attempt = await Attempt.findOne({ candidate, submittedAt: { $exists: false }, expiresAt: { $gt: now } }).select("answers").lean();
  if (!attempt) return;
  const run = {
    stage: attempt.answers.length, language, status: String(result.status ?? ""), error: !!result.error,
    exitCode: result.exitCode ?? undefined, timeMs: result.timeMs ?? undefined, output: String(result.output ?? "").slice(0, 2000), at: now,
  };
  await CodeRun.create({ ...run, attempt: attempt._id });
}

router.use(requireAuth, requireRole("candidate"));

// POST /api/sandbox/execute  { language, code, stdin? }
// Responds { output, exitCode, error, status, timeMs, memoryKb }. `error` is true for a compile error,
// a crash or a time limit, so the UI can colour the output.
router.post("/execute", runLimiter, async (req, res) => {
  const { language, code, stdin } = req.body;

  if (typeof language !== "string" || !LANGUAGES.has(language)) {
    throw new HttpError(400, "Unsupported language.");
  }
  if (typeof code !== "string" || !code.trim()) throw new HttpError(400, "Write some code first.");
  if (code.length > MAX_CODE_CHARS) {
    throw new HttpError(400, `Code can be at most ${MAX_CODE_CHARS} characters.`);
  }
  if (stdin !== undefined && (typeof stdin !== "string" || stdin.length > MAX_STDIN_CHARS)) {
    throw new HttpError(400, `Input can be at most ${MAX_STDIN_CHARS} characters.`);
  }

  const result = await runLimited(() => runCode({ language, code, stdin }));

  // Keep the run for the recruiter's coding export, against the attempt that is running now (its current
  // question is the one being worked on). Off the response path and best effort: it must never slow down or
  // break running code.
  recordRun(req.user._id, language, result).catch((err) => console.error("Could not record code run:", err.message));

  res.json({ ...result, output: result.output.slice(0, MAX_OUTPUT_CHARS) });
});

module.exports = router;

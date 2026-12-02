// backend/routes/sandbox.js
const express = require("express");
const rateLimit = require("express-rate-limit");
const { requireAuth, requireRole } = require("../middleware/auth");
const { runCode, CodeRunnerError } = require("../services/codeRunner");

const router = express.Router();

// Allowlist: the client sends one of these keys, never a free-form language name. The runner service
// maps each key to the matching Judge0 language.
const LANGUAGES = new Set(["javascript", "python", "java", "cpp"]);
const MAX_CODE_CHARS = 4000;
const MAX_STDIN_CHARS = 2000;
const MAX_OUTPUT_CHARS = 10_000;

const runLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  message: { error: "You're running code too quickly. Wait a moment." },
});

router.use(requireAuth, requireRole("candidate"));

// POST /api/sandbox/execute  { language, code, stdin? }
// Responds { output, exitCode, error, status, timeMs, memoryKb }. `error` is true for a compile error,
// a crash or a time limit, so the UI can colour the output.
router.post("/execute", runLimiter, async (req, res, next) => {
  try {
    const { language, code, stdin } = req.body;

    if (typeof language !== "string" || !LANGUAGES.has(language)) {
      return res.status(400).json({ error: "Unsupported language." });
    }
    if (typeof code !== "string" || !code.trim()) return res.status(400).json({ error: "Write some code first." });
    if (code.length > MAX_CODE_CHARS) {
      return res.status(400).json({ error: `Code can be at most ${MAX_CODE_CHARS} characters.` });
    }
    if (stdin !== undefined && (typeof stdin !== "string" || stdin.length > MAX_STDIN_CHARS)) {
      return res.status(400).json({ error: `Input can be at most ${MAX_STDIN_CHARS} characters.` });
    }

    let result;
    try {
      result = await runCode({ language, code, stdin });
    } catch (err) {
      if (err instanceof CodeRunnerError) return res.status(err.status).json({ error: err.message });
      throw err;
    }

    res.json({ ...result, output: result.output.slice(0, MAX_OUTPUT_CHARS) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;

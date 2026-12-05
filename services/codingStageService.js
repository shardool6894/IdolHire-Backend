const Attempt = require("../models/attempt");
const judgeLib = require("./codeJudge");
const { isCodingQuestion, MAX_CODING_CHARS } = require("../config/interviewTypes");
const { HttpError } = require("../middleware/errorHandler");

function formatCodingQuestion(question) {
  if (!isCodingQuestion(question)) return null;
  const { languages, starterCode, testCases, timeLimitMs, memoryLimitMb } = question.coding;

  return {
    languages,
    starterCode: Object.fromEntries(languages.map((l) => [l, starterCode?.[l] ?? ""])),
    samples: testCases.filter((t) => t.sample).map((t) => ({ input: t.input, expected: t.expected })),
    hiddenCount: testCases.filter((t) => !t.sample).length,
    timeLimitMs,
    memoryLimitMb,
  };
}

function prepareCodingAnswer(question, language, code) {
  if (typeof language !== "string" || !question.coding.languages.includes(language)) {
    throw new HttpError(400, "Unsupported language.");
  }
  if (code.length > MAX_CODING_CHARS) {
    throw new HttpError(400, `Code can be at most ${MAX_CODING_CHARS} characters`);
  }
  return judgeLib.toFenced(language, code);
}

async function evaluateCodingStage(question, rawAnswer, stage) {
  const parsed = judgeLib.parseFenced(rawAnswer);
  if (!parsed || !question.coding.languages.includes(parsed.language)) {
    return { score: 0, rationale: "No runnable code was submitted." };
  }

  const result = await judgeLib.judge({
    language: parsed.language,
    code: parsed.code,
    coding: question.coding,
    scope: "all",
  });

  return {
    score: judgeLib.scoreOf(result),
    rationale: judgeLib.rationaleOf(result),
    testResult: judgeLib.storedResult(stage, result),
  };
}

async function runSampleTests({ attemptId, stage, question, language, code }) {
  if (!isCodingQuestion(question)) {
    throw new HttpError(400, "This question has no test cases");
  }
  if (typeof language !== "string" || !question.coding.languages.includes(language)) {
    throw new HttpError(400, "Unsupported language.");
  }
  if (typeof code !== "string" || !code.trim()) {
    throw new HttpError(400, "Write some code first.");
  }
  if (code.length > MAX_CODING_CHARS) {
    throw new HttpError(400, `Code can be at most ${MAX_CODING_CHARS} characters.`);
  }

  // A CodeRunnerError is an HttpError, so the error handler answers it with the runner's own status.
  const result = await judgeLib.judge({ language, code, coding: question.coding, scope: "samples" });

  // Best-effort log for the recruiter's coding export; off the response path so the candidate isn't kept waiting.
  const run = {
    stage,
    language,
    status: `Samples ${result.passed}/${result.total} passed`,
    error: result.passed !== result.total,
    timeMs: Math.max(0, ...result.cases.map((c) => c.timeMs ?? 0)),
    output: judgeLib.rationaleOf(result).slice(0, 2000),
    at: new Date(),
  };
  Attempt.updateOne({ _id: attemptId }, { $push: { codeRuns: { $each: [run], $slice: -200 } } })
    .exec()
    .catch((err) => console.error("Could not record test run:", err.message));

  return judgeLib.publicResult(result);
}

module.exports = {
  formatCodingQuestion,
  prepareCodingAnswer,
  evaluateCodingStage,
  runSampleTests,
};
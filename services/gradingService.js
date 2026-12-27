const { topicScores } = require("./topicScores");
const Attempt = require("../models/attempt");
const { getAssessmentById } = require("./assessmentCache");
const ProctorEvent = require("../models/proctorEvent");
const ai = require("./aiService");
const { evaluateCodingStage } = require("./codingStageService");
const { isCodingQuestion, isMultipleChoice } = require("../config/interviewTypes");
const gradingQueue = require("./gradingQueue");

function gradeMultipleChoice(question, answer) {
  const picked = Number(answer);
  const correct = Number.isInteger(picked) && picked === question.correctIndex;
  return { score: correct ? 1 : 0, rationale: correct ? "Correct." : "Incorrect." };
}

async function evaluateStageOutcome(attempt, questions, stage) {
  const question = questions[stage];

  if (attempt.skippedStages?.includes(stage)) {
    return { score: 0, rationale: question?.notAsked ? "Not asked: the candidate skipped the question before it." : "Question skipped." };
  }
  if (isCodingQuestion(question)) {
    return evaluateCodingStage(question, attempt.answers[stage], stage);
  }
  if (isMultipleChoice(question)) {
    return gradeMultipleChoice(question, attempt.answers[stage]);
  }

  return ai.evaluateAnswer({ question, answer: attempt.answers[stage], previous: previousSummaries(attempt.evaluations, questions, stage) });
}

// Only the nearest few earlier scores go to the grader. Sending all of them made every prompt longer than the last,
// so a 25-question test cost about 6x the tokens of a 5-question one for no better scoring.
const MAX_PREVIOUS = Number(process.env.GRADING_PREVIOUS_STAGES) || 3;
function previousSummaries(evaluations, questions, stage) {
  return evaluations
    .filter((e) => e.stage < stage)
    .sort((a, b) => a.stage - b.stage)
    .slice(-MAX_PREVIOUS)
    .map((e) => ({ stage: e.stage, axis: questions[e.stage]?.axis, score: e.score, rationale: e.rationale }));
}

async function gradeStage(attempt, questions, stage) {
  const { score, rationale, testResult } = await evaluateStageOutcome(attempt, questions, stage);
  const evaluation = { stage, score, rationale };
  const push = testResult ? { evaluations: evaluation, testResults: testResult } : { evaluations: evaluation };

  const res = await Attempt.updateOne(
    { _id: attempt._id, "evaluations.stage": { $ne: stage } },
    { $push: push }
  );
  return res.modifiedCount > 0 ? evaluation : null;
}

// Grading started when an answer was saved but not finished yet, keyed "attemptId:stage". Submit waits for these
// instead of grading the same stage twice. A restart loses them; submit then grades whatever has no score.
const inFlight = new Map();

const RETRY_DELAYS_MS = [1000, 3000];
const isBusy = (err) => err instanceof ai.AiServiceError && [429, 502, 503].includes(err.status);

async function gradeWithRetry(attempt, questions, stage) {
  for (let i = 0; ; i++) {
    try {
      return await gradeStage(attempt, questions, stage);
    } catch (err) {
      if (i >= RETRY_DELAYS_MS.length || !isBusy(err)) throw err;
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[i] * (0.75 + Math.random() * 0.5))); // jitter: no stampede
    }
  }
}

// Queue worker entry: grade one stage by id (no document in hand after a restart). Safe to run twice.
async function gradeStageById(attemptId, stage) {
  const attempt = await Attempt.findById(attemptId).select("-codeRuns");
  if (!attempt || attempt.answers.length <= stage || attempt.evaluations.some((e) => e.stage === stage)) return;
  const assessment = await getAssessmentById(attempt.assessment);
  if (!assessment) return;
  await gradeStage(attempt, assessment.questionsFor(attempt), stage);
}

// Coding stages go through the durable queue when Redis is configured (global cap, retries, survives restarts).
// A queue that is down must not stop grading, so those fall back to grading in this process.
function runGrading(attempt, questions, stage) {
  const queued = gradingQueue.enabled() && isCodingQuestion(questions[stage]) && !attempt.skippedStages?.includes(stage);
  if (!queued) return gradeWithRetry(attempt, questions, stage);
  return gradingQueue.enqueue(attempt._id, stage).catch((err) => {
    if (err instanceof gradingQueue.QueueUnavailable) {
      console.error(`Grading queue unavailable (${err.message}); grading stage ${stage} in this process`);
      return gradeWithRetry(attempt, questions, stage);
    }
    throw err;
  });
}

// Fire and forget: never rejects.
function gradeInBackground(attempt, questions, stage) {
  const key = `${attempt._id}:${stage}`;
  if (inFlight.has(key)) return inFlight.get(key);
  const p = runGrading(attempt, questions, stage)
    .catch((err) => console.error(`Grading stage ${stage} failed: ${err.message}`))
    .finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

const waitForGrading = (attemptId) =>
  Promise.all([...inFlight].filter(([k]) => k.startsWith(`${attemptId}:`)).map(([, p]) => p));

async function gradeAndSummarize(attemptId) {
  await waitForGrading(attemptId);
  const attempt = await Attempt.findById(attemptId);
  const assessment = await getAssessmentById(attempt.assessment);
  const questions = assessment.questionsFor(attempt);
  const isPureAptitude = questions.length > 0 && questions.every(isMultipleChoice);

  for (let stage = 0; stage < attempt.answers.length; stage++) {
    if (attempt.evaluations.some((e) => e.stage === stage)) continue;
    try {
      if (gradingQueue.enabled() && isCodingQuestion(questions[stage])) {
        // Same queue (and same job id) as the background grading: a restart must not run the suite twice.
        await runGrading(attempt, questions, stage);
        const fresh = await Attempt.findById(attemptId).select("evaluations").lean();
        attempt.evaluations = fresh?.evaluations ?? attempt.evaluations;
      } else {
        const added = await gradeStage(attempt, questions, stage);
        if (added) attempt.evaluations.push(added);
      }
    } catch (err) {
      console.error(`Grading stage ${stage} failed at submit: ${err.message}`);
      break;
    }
  }

  const graded = [...attempt.evaluations].sort((a, b) => a.stage - b.stage);

  if (isPureAptitude && !attempt.overallFeedback) {
    const correct = graded.reduce((sum, e) => sum + e.score, 0);
    const overallFeedback = `You answered ${correct} of ${questions.length} questions correctly.`;
    await Attempt.updateOne({ _id: attemptId }, { $set: { overallFeedback } });
    attempt.overallFeedback = overallFeedback;
  }

  const written = graded.filter((e) => !isMultipleChoice(questions[e.stage]));
  if (!isPureAptitude && written.length > 0 && !attempt.overallFeedback) {
    try {
      const summary = await ai.finalizeSession({
        stages: written.map((e) => ({
          stage: e.stage,
          axis: questions[e.stage]?.axis,
          score: e.score,
          rationale: e.rationale,
        })),
        helperMessages: attempt.helperMessages.slice(-300).map((m) => ({ role: m.role, content: m.content })),
      });
      const mcq = graded.filter((e) => isMultipleChoice(questions[e.stage]));
      if (mcq.length && summary.overallFeedback) {
        summary.overallFeedback = `Aptitude: ${mcq.reduce((s, e) => s + e.score, 0)} of ${mcq.length} correct. ${summary.overallFeedback}`;
      }
      await Attempt.updateOne({ _id: attemptId }, { $set: summary });
      Object.assign(attempt, summary);
    } catch (err) {
      console.error(`Finalizing the summary failed: ${err.message}`);
    }
  }

  const flagTotal = await ProctorEvent.countDocuments({ attempt: attempt._id, type: { $ne: "window_focus" } });
  return {
    overallFeedback: attempt.overallFeedback ?? null,
    improvementAreas: attempt.improvementAreas ?? [],
    topics: topicScores(questions, attempt),
    flags: { total: flagTotal },
    aiUsage: {
      questionsAsked: attempt.helperMessages.filter((m) => m.role === "candidate").length,
      tokensUsed: attempt.aiTokensUsed ?? 0,
    },
  };
}

module.exports = {
  gradeStage,
  gradeStageById,
  gradeInBackground,
  gradeAndSummarize,
  previousSummaries, // exported for tests
};
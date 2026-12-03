const Attempt = require("../models/attempt");
const Assessment = require("../models/assessment");
const ProctorEvent = require("../models/proctorEvent");
const ai = require("./aiService");
const { evaluateCodingStage } = require("./codingStageService");
const { isCodingQuestion, isMultipleChoice } = require("../config/interviewTypes");

function gradeMultipleChoice(question, answer) {
  const picked = Number(answer);
  const correct = Number.isInteger(picked) && picked === question.correctIndex;
  return { score: correct ? 1 : 0, rationale: correct ? "Correct." : "Incorrect." };
}

async function evaluateStageOutcome(attempt, questions, stage) {
  const question = questions[stage];

  if (attempt.skippedStages?.includes(stage)) {
    return { score: 0, rationale: "Question skipped." };
  }
  if (isCodingQuestion(question)) {
    return evaluateCodingStage(question, attempt.answers[stage], stage);
  }
  if (isMultipleChoice(question)) {
    return gradeMultipleChoice(question, attempt.answers[stage]);
  }

  const previous = attempt.evaluations
    .filter((e) => e.stage < stage)
    .map((e) => ({
      stage: e.stage,
      axis: questions[e.stage]?.axis,
      score: e.score,
      rationale: e.rationale,
    }));

  return ai.evaluateAnswer({ question, answer: attempt.answers[stage], previous });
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

async function gradeAndSummarize(attemptId) {
  const attempt = await Attempt.findById(attemptId);
  const assessment = await Assessment.findById(attempt.assessment).populate("questionSequence");
  const questions = assessment.effectiveQuestions();
  const isPureAptitude = questions.length > 0 && questions.every(isMultipleChoice);

  for (let stage = 0; stage < attempt.answers.length; stage++) {
    if (attempt.evaluations.some((e) => e.stage === stage)) continue;
    try {
      const added = await gradeStage(attempt, questions, stage);
      if (added) attempt.evaluations.push(added);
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
    flags: { total: flagTotal },
    aiUsage: {
      questionsAsked: attempt.helperMessages.filter((m) => m.role === "candidate").length,
      tokensUsed: attempt.aiTokensUsed ?? 0,
    },
  };
}

module.exports = {
  gradeStage,
  gradeAndSummarize,
};
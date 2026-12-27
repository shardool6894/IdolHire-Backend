const Attempt = require("../models/attempt");
const ProctorEvent = require("../models/proctorEvent");
const { logEvent } = require("../services/proctor");
const { getAssessmentById, getOpenAssessmentByToken } = require("../services/assessmentCache");
const ai = require("../services/aiService");
const codingService = require("../services/codingStageService");
const { gradeInBackground, gradeAndSummarize } = require("../services/gradingService");
const { ensureFollowUp, slotsAfter, notAskedDocs } = require("../services/followUps");
const { HttpError } = require("../middleware/errorHandler");
const { topicScores } = require("../services/topicScores");
const {
  isCodingQuestion,
  sequenceMatchesType,
  isAptitude,
  usesAiSplit,
  isAiAllowed,
  validateSlots,
  sectionOf,
  noAiCount,
  isMultipleChoice,
} = require("../config/interviewTypes");

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const SUBMIT_GRACE_MS = 30 * 1000;
const GRADING_WAIT_MS = Number(process.env.GRADING_WAIT_MS) || 4 * 1000; // the results screen polls /summary for the rest
const MAX_ANSWER_CHARS = 4000;
const MAX_HELPER_MESSAGE_CHARS = 500;
const MAX_HELPER_QUESTIONS_PER_STAGE = 10;
const MISCONFIGURED_MSG = "This assessment is misconfigured. Please ask the recruiter to create a new one.";

// ---------- payload builders ----------

// A follow-up the AI hasn't written yet has no prompt: it is sent as null and filled in when the candidate gets there.
// difficulty, reason, basis and guidance are recruiter-only and are never listed here.
const questionsForCandidate = (questions, typeOfInterview) =>
  questions.map((q, i) => ({
    prompt: q.prompt ?? null,
    options: q.options || null,
    coding: codingService.formatCodingQuestion(q),
    trapClaim: q.trapClaim || null,
    aiAllowed: isAiAllowed(q, typeOfInterview),
    section: usesAiSplit(typeOfInterview) ? sectionOf(questions, i) : null,
  }));

const helperMessagesFor = (attempt, stage) =>
  attempt.helperMessages.filter((m) => m.stage === stage).map((m) => ({ role: m.role, content: m.content }));

function buildHelperState(attempt, question, typeOfInterview, stage) {
  const aiAllowed = isAiAllowed(question, typeOfInterview);
  return {
    available: aiAllowed,
    locked: !aiAllowed || attempt.lockedStages.includes(stage),
    messages: aiAllowed ? helperMessagesFor(attempt, stage) : [],
  };
}

// This candidate's questions, with the AI-written follow-ups filled in. If the stage they are on is a follow-up that
// hasn't been written yet (they reloaded before it was), write it now so they are never shown an empty question.
async function questionsWithCurrent(assessment, attempt) {
  const questions = assessment.questionsFor(attempt);
  const current = attempt.answers.length;
  if (questions[current]?.followUp && !questions[current].prompt) {
    questions[current] = await ensureFollowUp(attempt, questions, current);
  }
  return questions;
}

async function attemptPayload(attempt, assessment) {
  const questions = await questionsWithCurrent(assessment, attempt);
  const current = attempt.answers.length;
  const { typeOfInterview } = assessment;

  return {
    attempt: {
      id: attempt._id,
      startedAt: attempt.startedAt,
      expiresAt: attempt.expiresAt,
      typeOfInterview,
    },
    durationMinutes: assessment.durationMinutes,
    questions: questionsForCandidate(questions, typeOfInterview),
    format: usesAiSplit(typeOfInterview) ? assessment.toPublic().format : null,
    answers: attempt.answers,
    helper: buildHelperState(attempt, questions[current], typeOfInterview, current),
    now: new Date(),
  };
}

// ---------- shared loaders & validators ----------

async function findOpenAssessment(rawToken) {
  if (typeof rawToken !== "string" || !rawToken.trim()) {
    throw new HttpError(400, "Enter the assessment token");
  }
  if (rawToken.trim().length > 32) throw new HttpError(404, "Invalid or closed assessment token");
  const assessment = await getOpenAssessmentByToken(rawToken.trim().toUpperCase());
  if (!assessment) {
    throw new HttpError(404, "Invalid or closed assessment token");
  }
  if (assessment.startsAt && Date.now() < assessment.startsAt.getTime()) {
    throw new HttpError(403, "This assessment hasn't started yet.", "NOT_STARTED", { startsAt: assessment.startsAt });
  }
  return assessment;
}

function validateAssessmentConfig(assessment) {
  const { _id, typeOfInterview, questionSequence } = assessment;
  const questions = assessment.effectiveQuestions();

  if (!sequenceMatchesType(questionSequence, typeOfInterview)) {
    return `Assessment ${_id} is misconfigured: type=${typeOfInterview}, sequence domain=${questionSequence?.domain}`;
  }
  if (usesAiSplit(typeOfInterview)) {
    const splitError = validateSlots(questions);
    if (splitError) return `Assessment ${_id} has an invalid 5+5 AI split: ${splitError}`;
  }
  const invalidMcq = questions
    .filter((q) => isAptitude(typeOfInterview) || q.aptitude)
    .some((q) => !Array.isArray(q.options) || !Number.isInteger(q.correctIndex) || q.correctIndex >= q.options.length);

  if (invalidMcq) {
    return `Assessment ${_id} is an aptitude test with a question missing options or a correct answer`;
  }
  return null;
}

// codeRuns can hold hundreds of KB of program output and no exam step needs it.
async function findCandidateAttempt(req, projection = "-codeRuns") {
  if (!OBJECT_ID_RE.test(req.params.id)) {
    throw new HttpError(404, "Attempt not found");
  }
  const attempt = await Attempt.findOne({ _id: req.params.id, candidate: req.user._id }).select(projection);
  if (!attempt) {
    throw new HttpError(404, "Attempt not found");
  }
  return attempt;
}

async function loadActiveAttempt(req) {
  const attempt = await findCandidateAttempt(req);

  if (attempt.submittedAt) {
    throw new HttpError(409, "Already submitted");
  }
  if (Date.now() > attempt.expiresAt.getTime() + SUBMIT_GRACE_MS) {
    throw new HttpError(403, "Time is up for this assessment");
  }

  const assessment = await getAssessmentById(attempt.assessment);
  if (!assessment?.questionSequence) {
    throw new HttpError(404, "This assessment is no longer available");
  }

  const questions = await questionsWithCurrent(assessment, attempt);
  const current = attempt.answers.length;
  if (current >= questions.length) {
    throw new HttpError(409, "All stages are already answered");
  }

  return {
    attempt,
    sequence: assessment.questionSequence,
    questions,
    current,
    typeOfInterview: assessment.typeOfInterview,
  };
}

// ---------- controllers (candidate only) ----------

// POST /api/attempts/preview
exports.previewAssessment = async (req, res) => {
  const assessment = await findOpenAssessment(req.body.token);

  const attempt = await Attempt.findOne({ assessment: assessment._id, candidate: req.user._id }).select("submittedAt");
  if (attempt?.submittedAt) throw new HttpError(409, "You have already submitted this assessment");
  if (!attempt && assessment.endsAt && Date.now() >= assessment.endsAt.getTime()) {
    throw new HttpError(409, "This assessment has ended.", "ENDED");
  }

  const questions = assessment.effectiveQuestions();
  const type = assessment.typeOfInterview;
  const aiQuestions = questions.filter((q) => isAiAllowed(q, type)).length;
  const minutesToEnd = assessment.endsAt
    ? Math.max(1, Math.floor((assessment.endsAt.getTime() - Date.now()) / 60000))
    : Infinity;

  res.json({
    name: assessment.questionSequence?.name ?? "Assessment",
    typeOfInterview: type,
    durationMinutes: Math.min(assessment.durationMinutes, minutesToEnd),
    questionCount: questions.length,
    aiQuestions,
    aptitudeQuestions: questions.filter((q) => q.aptitude).length,
    firstAiQuestion: aiQuestions > 0 ? questions.length - aiQuestions + 1 : null,
    started: Boolean(attempt),
  });
};

// POST /api/attempts/join
exports.joinAssessment = async (req, res) => {
  const assessment = await findOpenAssessment(req.body.token);

  const configError = validateAssessmentConfig(assessment);
  if (configError) {
    console.error(configError);
    throw new HttpError(409, MISCONFIGURED_MSG);
  }

  let attempt = await Attempt.findOne({ assessment: assessment._id, candidate: req.user._id });

  if (!attempt) {
    if (assessment.endsAt && Date.now() >= assessment.endsAt.getTime()) {
      throw new HttpError(409, "This assessment has ended.", "ENDED");
    }
    const startedAt = new Date();
    const fullExpiry = startedAt.getTime() + assessment.durationMinutes * 60 * 1000;
    const expiresAt = new Date(assessment.endsAt ? Math.min(fullExpiry, assessment.endsAt.getTime()) : fullExpiry);

    try {
      attempt = await Attempt.create({
        assessment: assessment._id,
        candidate: req.user._id,
        startedAt,
        expiresAt,
      });
      return res.status(201).json(await attemptPayload(attempt, assessment));
    } catch (err) {
      if (err.code !== 11000) throw err;
      attempt = await Attempt.findOne({ assessment: assessment._id, candidate: req.user._id });
    }
  }

  if (attempt.submittedAt) {
    throw new HttpError(409, "You have already submitted this assessment");
  }
  if (Date.now() > attempt.expiresAt.getTime() + SUBMIT_GRACE_MS) {
    const closed = await Attempt.findOneAndUpdate(
      { _id: attempt._id, submittedAt: { $exists: false } },
      { $set: { submittedAt: attempt.expiresAt } }
    );
    if (closed) gradeAndSummarize(attempt._id).catch((err) => console.error(`Late finalize failed: ${err.message}`));
    throw new HttpError(409, "Time is up. The answers you gave were submitted automatically.");
  }

  return res.json(await attemptPayload(attempt, assessment));
};

// POST /api/attempts/:id/helper
exports.askHelperHint = async (req, res) => {
  const loaded = await loadActiveAttempt(req);
  const { attempt, sequence, questions, current, typeOfInterview } = loaded;

  if (isAptitude(typeOfInterview)) {
    throw new HttpError(403, "The Helper isn't available in aptitude tests");
  }
  if (!isAiAllowed(questions[current], typeOfInterview)) {
    throw new HttpError(
      403,
      `AI help is not allowed on question ${current + 1}. It is only enabled for questions ${noAiCount(questions) + 1}-${questions.length}.`,
      "AI_NOT_ALLOWED"
    );
  }

  const message = typeof req.body.message === "string" ? req.body.message.trim() : "";
  if (!message) throw new HttpError(400, "Type a question for the Helper");
  if (message.length > MAX_HELPER_MESSAGE_CHARS) {
    throw new HttpError(400, `Keep questions under ${MAX_HELPER_MESSAGE_CHARS} characters`);
  }
  if (attempt.lockedStages.includes(current)) {
    throw new HttpError(403, "The Helper is locked for this stage");
  }

  const history = helperMessagesFor(attempt, current);
  const asked = history.filter((m) => m.role === "candidate").length;
  if (asked >= MAX_HELPER_QUESTIONS_PER_STAGE) {
    throw new HttpError(429, "You've used all your Helper questions for this stage");
  }

  let reply;
  let tokens = 0;
  try {
    ({ reply, tokens } = await ai.askHelper({ sequence, prompt: questions[current].prompt, history, message }));
  } catch (err) {
    if (err instanceof ai.AiServiceError) {
      throw new HttpError(err.status, `The Helper isn't available right now (${err.message}).`);
    }
    throw err;
  }

  const saved = await Attempt.findOneAndUpdate(
    {
      _id: attempt._id,
      submittedAt: { $exists: false },
      answers: { $size: current },
      lockedStages: { $ne: current },
    },
    {
      $addToSet: { aiUsedStages: current },
      $inc: { aiTokensUsed: tokens },
      $push: {
        helperMessages: {
          $each: [
            { stage: current, role: "candidate", content: message },
            { stage: current, role: "helper", content: reply },
          ],
        },
      },
    }
  );
  if (!saved) throw new HttpError(409, "The Helper is locked for this stage");

  res.json({ reply, remaining: MAX_HELPER_QUESTIONS_PER_STAGE - asked - 1 });
};

// POST /api/attempts/:id/lock
exports.lockHelper = async (req, res) => {
  const loaded = await loadActiveAttempt(req);
  const { attempt, questions, current, typeOfInterview } = loaded;

  if (isAptitude(typeOfInterview)) {
    throw new HttpError(403, "The Helper isn't available in aptitude tests");
  }
  if (!isAiAllowed(questions[current], typeOfInterview)) return res.json({ locked: true });

  await Attempt.updateOne({ _id: attempt._id, submittedAt: { $exists: false } }, { $addToSet: { lockedStages: current } });
  res.json({ locked: true });
};

// The question for `stage` if it is a follow-up: { stage, prompt } for the candidate's screen, else null.
async function nextStageQuestion(attempt, questions, stage) {
  if (!questions[stage]?.followUp) return null;
  const q = await ensureFollowUp(attempt, questions, stage);
  return { stage, prompt: q.prompt };
}

// POST /api/attempts/:id/answers
exports.saveAnswer = async (req, res) => {
  const loaded = await loadActiveAttempt(req);
  const { attempt, questions, current } = loaded;
  const question = questions[current];

  const { questionIndex, answer, language } = req.body;
  if (!Number.isInteger(questionIndex)) throw new HttpError(400, "questionIndex must be a whole number");
  if (answer !== undefined && typeof answer !== "string") throw new HttpError(400, "Answer must be text");
  if (language !== undefined && typeof language !== "string") throw new HttpError(400, "Language must be text");
  if (questionIndex !== current) {
    throw new HttpError(409, "That isn't the current stage");
  }

  let text = typeof answer === "string" ? answer.trim() : "";
  if (!text) throw new HttpError(400, "Write an answer before submitting");

  if (isCodingQuestion(question)) {
    text = codingService.prepareCodingAnswer(question, language, text);
  } else if (text.length > MAX_ANSWER_CHARS) {
    throw new HttpError(400, `Answers can be at most ${MAX_ANSWER_CHARS} characters`);
  }

  if (isMultipleChoice(question)) {
    const optionCount = question.options?.length ?? 0;
    if (!/^\d+$/.test(text) || Number(text) >= optionCount) {
      throw new HttpError(400, "Pick one of the options");
    }
  }

  const updated = await Attempt.findOneAndUpdate(
    { _id: attempt._id, submittedAt: { $exists: false }, answers: { $size: current } },
    { $push: { answers: text, answeredAt: new Date() }, $addToSet: { lockedStages: current } },
    { returnDocument: "after", projection: "-codeRuns" }
  );
  if (!updated) throw new HttpError(409, "That stage was already answered");

  // Grading (an AI or code-runner call) must not hold the candidate on this question. The answer is already saved;
  // grading runs in the background, and submit waits for it or grades whatever is still missing.
  gradeInBackground(updated, questions, current);

  // If a follow-up comes next, the AI writes it now from THIS answer (difficulty chosen from how good the answer was),
  // so the candidate gets it straight away. If the AI is down it falls back to a standard question, never an error.
  const next = await nextStageQuestion(updated, questions, current + 1);
  res.json({ saved: true, graded: false, next });
};

// POST /api/attempts/:id/skip
exports.skipQuestion = async (req, res) => {
  const loaded = await loadActiveAttempt(req);
  const { attempt, questions, current } = loaded;

  if (req.body.questionIndex !== current) {
    throw new HttpError(409, "That isn't the current stage");
  }

  // Skipping a question also skips the follow-ups that would have been written from its answer: there is nothing to
  // build on. They are scored 0 like any skip and the recruiter sees them marked "not asked".
  const cascade = questions[current].followUp ? [] : slotsAfter(questions, current);
  const stages = [current, ...cascade];
  const now = new Date();

  const updated = await Attempt.findOneAndUpdate(
    { _id: attempt._id, submittedAt: { $exists: false }, answers: { $size: current } },
    {
      $push: {
        answers: { $each: stages.map(() => "") },
        answeredAt: { $each: stages.map(() => now) },
        ...(cascade.length ? { followUps: { $each: notAskedDocs(cascade) } } : {}),
      },
      $addToSet: { lockedStages: { $each: stages }, skippedStages: { $each: stages } },
    },
    { returnDocument: "after", projection: "-codeRuns" }
  );
  if (!updated) throw new HttpError(409, "That stage was already answered");

  for (const stage of stages) gradeInBackground(updated, questions, stage); // a skip scores 0 without any AI call

  // Skipping a follow-up itself does not skip the ones after it: the next is written from the main answer.
  const next = await nextStageQuestion(updated, questions, current + stages.length);
  res.json({ skipped: true, skippedStages: stages.length, next });
};

// POST /api/attempts/:id/submit
exports.submitAttempt = async (req, res) => {
  const attempt = await findCandidateAttempt(req);
  if (attempt.submittedAt) throw new HttpError(409, "Already submitted");

  const submittedAt = new Date(Math.min(Date.now(), attempt.expiresAt.getTime()));
  const saved = await Attempt.findOneAndUpdate(
    { _id: attempt._id, submittedAt: { $exists: false } },
    { $set: { submittedAt } }
  );
  if (!saved) throw new HttpError(409, "Already submitted");

  // Grading and the AI summary can take a while when many candidates finish together. Wait a bounded time so the
  // candidate usually sees their feedback, then answer anyway: grading carries on in the background and the
  // sweeper finishes anything left over. The UI shows "Feedback isn't available yet." for a missing summary.
  const grading = gradeAndSummarize(attempt._id);
  grading.catch((err) => console.error(`Grading at submit failed: ${err.message}`));
  const pending = {
    overallFeedback: null,
    improvementAreas: [],
    flags: { total: 0 },
    aiUsage: { questionsAsked: attempt.helperMessages.filter((m) => m.role === "candidate").length, tokensUsed: attempt.aiTokensUsed ?? 0 },
  };
  const results = await Promise.race([
    grading.catch(() => null),
    new Promise((resolve) => setTimeout(resolve, GRADING_WAIT_MS, null).unref()),
  ]);
  res.json({ submitted: true, results: results ?? pending });
};

// GET /api/attempts/:id/summary
// The feedback after a submit. AI grading can lag behind (provider rate limits), so the results screen asks
// again every few seconds until `ready` instead of the submit request holding the candidate.
exports.getSummary = async (req, res) => {
  const attempt = await findCandidateAttempt(req, "assessment submittedAt overallFeedback improvementAreas helperMessages aiTokensUsed answers evaluations followUps");
  if (!attempt.submittedAt) throw new HttpError(409, "This attempt hasn't been submitted");
  const flagTotal = await ProctorEvent.countDocuments({ attempt: attempt._id, type: { $ne: "window_focus" } });
  const assessment = attempt.overallFeedback ? await getAssessmentById(attempt.assessment) : null;
  res.json({
    ready: Boolean(attempt.overallFeedback),
    results: {
      overallFeedback: attempt.overallFeedback ?? null,
      improvementAreas: attempt.improvementAreas ?? [],
      topics: assessment ? topicScores(assessment.questionsFor(attempt), attempt) : [],
      flags: { total: flagTotal },
      aiUsage: { questionsAsked: attempt.helperMessages.filter((m) => m.role === "candidate").length, tokensUsed: attempt.aiTokensUsed ?? 0 },
    },
  });
};

// POST /api/attempts/:id/run-tests
exports.runSampleTests = async (req, res) => {
  const loaded = await loadActiveAttempt(req);
  const { attempt, questions, current } = loaded;

  const result = await codingService.runSampleTests({
    attemptId: attempt._id,
    stage: current,
    question: questions[current],
    language: req.body.language,
    code: req.body.code,
  });

  res.json(result);
};

// POST /api/attempts/:id/proctor
exports.logProctorEvent = async (req, res) => {
  const { type, at, details, meta } = req.body;
  if (!OBJECT_ID_RE.test(req.params.id)) throw new HttpError(404, "Attempt not found");
  if (typeof type !== "string" || !ProctorEvent.TYPES.includes(type)) {
    throw new HttpError(400, "Unknown event type");
  }
  if (at !== undefined && (typeof at !== "string" || Number.isNaN(new Date(at).getTime()))) {
    throw new HttpError(400, "Event time is invalid");
  }
  if (details !== undefined && typeof details !== "string") throw new HttpError(400, "Event details must be text");
  if (meta !== undefined && (meta === null || typeof meta !== "object" || Array.isArray(meta))) {
    throw new HttpError(400, "Event meta must be an object");
  }
  if (type === "window_focus") return res.status(200).json({ ok: true });

  const attempt = await findCandidateAttempt(req, "_id submittedAt");
  if (attempt.submittedAt) return res.status(200).json({ ok: true });

  if (type === "tab_switch" || type === "window_blur") {
    const recent = await ProctorEvent.exists({
      attempt: attempt._id,
      type: { $in: ["tab_switch", "window_blur"] },
      at: { $gt: new Date(Date.now() - 3000) },
    });
    if (recent) return res.status(200).json({ ok: true });
  }

  await logEvent({ userId: req.user._id, attemptId: attempt._id, type, details, meta, at, req });
  res.status(201).json({ ok: true });
};
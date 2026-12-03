const Assessment = require("../models/assessment");
const Attempt = require("../models/attempt");
const ProctorEvent = require("../models/proctorEvent");
const { logEvent } = require("../services/proctor");
const ai = require("../services/aiService");
const codingService = require("../services/codingStageService");
const { gradeStage, gradeAndSummarize } = require("../services/gradingService");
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
const MAX_ANSWER_CHARS = 4000;
const MAX_HELPER_MESSAGE_CHARS = 500;
const MAX_HELPER_QUESTIONS_PER_STAGE = 10;
const MISCONFIGURED_MSG = "This assessment is misconfigured. Please ask the recruiter to create a new one.";

// ---------- payload builders ----------

const questionsForCandidate = (questions, typeOfInterview) =>
  questions.map((q, i) => ({
    prompt: q.prompt,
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

function attemptPayload(attempt, assessment) {
  const questions = assessment.effectiveQuestions();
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

async function findOpenAssessment(rawToken, res) {
  if (typeof rawToken !== "string" || !rawToken.trim()) {
    res.status(400).json({ error: "Enter the assessment token" });
    return null;
  }
  const assessment = await Assessment.findOne({ token: rawToken.trim().toUpperCase(), status: "OPEN" }).populate(
    "questionSequence"
  );
  if (!assessment) {
    res.status(404).json({ error: "Invalid or closed assessment token" });
    return null;
  }
  if (assessment.startsAt && Date.now() < assessment.startsAt.getTime()) {
    res.status(403).json({
      error: "This assessment hasn't started yet.",
      code: "NOT_STARTED",
      startsAt: assessment.startsAt,
    });
    return null;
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

async function findCandidateAttempt(req, res, projection = null) {
  if (!OBJECT_ID_RE.test(req.params.id)) {
    res.status(404).json({ error: "Attempt not found" });
    return null;
  }
  const query = Attempt.findOne({ _id: req.params.id, candidate: req.user._id });
  const attempt = projection ? await query.select(projection) : await query;
  if (!attempt) {
    res.status(404).json({ error: "Attempt not found" });
    return null;
  }
  return attempt;
}

async function loadActiveAttempt(req, res) {
  const attempt = await findCandidateAttempt(req, res);
  if (!attempt) return null;

  if (attempt.submittedAt) {
    res.status(409).json({ error: "Already submitted" });
    return null;
  }
  if (Date.now() > attempt.expiresAt.getTime() + SUBMIT_GRACE_MS) {
    res.status(403).json({ error: "Time is up for this assessment" });
    return null;
  }

  const assessment = await Assessment.findById(attempt.assessment).populate("questionSequence");
  if (!assessment?.questionSequence) {
    res.status(404).json({ error: "This assessment is no longer available" });
    return null;
  }

  const questions = assessment.effectiveQuestions();
  const current = attempt.answers.length;
  if (current >= questions.length) {
    res.status(409).json({ error: "All stages are already answered" });
    return null;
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
exports.previewAssessment = async (req, res, next) => {
  try {
    const assessment = await findOpenAssessment(req.body.token, res);
    if (!assessment) return;

    const attempt = await Attempt.findOne({ assessment: assessment._id, candidate: req.user._id }).select("submittedAt");
    if (attempt?.submittedAt) return res.status(409).json({ error: "You have already submitted this assessment" });
    if (!attempt && assessment.endsAt && Date.now() >= assessment.endsAt.getTime()) {
      return res.status(409).json({ error: "This assessment has ended.", code: "ENDED" });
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
  } catch (err) {
    next(err);
  }
};

// POST /api/attempts/join
exports.joinAssessment = async (req, res, next) => {
  try {
    const assessment = await findOpenAssessment(req.body.token, res);
    if (!assessment) return;

    const configError = validateAssessmentConfig(assessment);
    if (configError) {
      console.error(configError);
      return res.status(409).json({ error: MISCONFIGURED_MSG });
    }

    let attempt = await Attempt.findOne({ assessment: assessment._id, candidate: req.user._id });

    if (!attempt) {
      if (assessment.endsAt && Date.now() >= assessment.endsAt.getTime()) {
        return res.status(409).json({ error: "This assessment has ended.", code: "ENDED" });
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
        return res.status(201).json(attemptPayload(attempt, assessment));
      } catch (err) {
        if (err.code !== 11000) throw err;
        attempt = await Attempt.findOne({ assessment: assessment._id, candidate: req.user._id });
      }
    }

    if (attempt.submittedAt) {
      return res.status(409).json({ error: "You have already submitted this assessment" });
    }
    if (Date.now() > attempt.expiresAt.getTime() + SUBMIT_GRACE_MS) {
      const closed = await Attempt.findOneAndUpdate(
        { _id: attempt._id, submittedAt: { $exists: false } },
        { $set: { submittedAt: attempt.expiresAt } }
      );
      if (closed) gradeAndSummarize(attempt._id).catch((err) => console.error(`Late finalize failed: ${err.message}`));
      return res.status(409).json({ error: "Time is up. The answers you gave were submitted automatically." });
    }

    return res.json(attemptPayload(attempt, assessment));
  } catch (err) {
    next(err);
  }
};

// POST /api/attempts/:id/helper
exports.askHelperHint = async (req, res, next) => {
  try {
    const loaded = await loadActiveAttempt(req, res);
    if (!loaded) return;
    const { attempt, sequence, questions, current, typeOfInterview } = loaded;

    if (isAptitude(typeOfInterview)) {
      return res.status(403).json({ error: "The Helper isn't available in aptitude tests" });
    }
    if (!isAiAllowed(questions[current], typeOfInterview)) {
      return res.status(403).json({
        error: `AI help is not allowed on question ${current + 1}. It is only enabled for questions ${noAiCount(questions) + 1}-${questions.length}.`,
        code: "AI_NOT_ALLOWED",
      });
    }

    const message = typeof req.body.message === "string" ? req.body.message.trim() : "";
    if (!message) return res.status(400).json({ error: "Type a question for the Helper" });
    if (message.length > MAX_HELPER_MESSAGE_CHARS) {
      return res.status(400).json({ error: `Keep questions under ${MAX_HELPER_MESSAGE_CHARS} characters` });
    }
    if (attempt.lockedStages.includes(current)) {
      return res.status(403).json({ error: "The Helper is locked for this stage" });
    }

    const history = helperMessagesFor(attempt, current);
    const asked = history.filter((m) => m.role === "candidate").length;
    if (asked >= MAX_HELPER_QUESTIONS_PER_STAGE) {
      return res.status(429).json({ error: "You've used all your Helper questions for this stage" });
    }

    let reply;
    let tokens = 0;
    try {
      ({ reply, tokens } = await ai.askHelper({ sequence, prompt: questions[current].prompt, history, message }));
    } catch (err) {
      if (err instanceof ai.AiServiceError) {
        return res.status(err.status).json({ error: `The Helper isn't available right now (${err.message}).` });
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
    if (!saved) return res.status(409).json({ error: "The Helper is locked for this stage" });

    res.json({ reply, remaining: MAX_HELPER_QUESTIONS_PER_STAGE - asked - 1 });
  } catch (err) {
    next(err);
  }
};

// POST /api/attempts/:id/lock
exports.lockHelper = async (req, res, next) => {
  try {
    const loaded = await loadActiveAttempt(req, res);
    if (!loaded) return;
    const { attempt, questions, current, typeOfInterview } = loaded;

    if (isAptitude(typeOfInterview)) {
      return res.status(403).json({ error: "The Helper isn't available in aptitude tests" });
    }
    if (!isAiAllowed(questions[current], typeOfInterview)) return res.json({ locked: true });

    await Attempt.updateOne({ _id: attempt._id, submittedAt: { $exists: false } }, { $addToSet: { lockedStages: current } });
    res.json({ locked: true });
  } catch (err) {
    next(err);
  }
};

// POST /api/attempts/:id/answers
exports.saveAnswer = async (req, res, next) => {
  try {
    const loaded = await loadActiveAttempt(req, res);
    if (!loaded) return;
    const { attempt, questions, current } = loaded;
    const question = questions[current];

    const { questionIndex, answer, language } = req.body;
    if (questionIndex !== current) {
      return res.status(409).json({ error: "That isn't the current stage" });
    }

    let text = typeof answer === "string" ? answer.trim() : "";
    if (!text) return res.status(400).json({ error: "Write an answer before submitting" });

    if (isCodingQuestion(question)) {
      const prepared = codingService.prepareCodingAnswer(question, language, text);
      if (!prepared.ok) return res.status(prepared.status).json({ error: prepared.error });
      text = prepared.value;
    } else if (text.length > MAX_ANSWER_CHARS) {
      return res.status(400).json({ error: `Answers can be at most ${MAX_ANSWER_CHARS} characters` });
    }

    if (isMultipleChoice(question)) {
      const optionCount = question.options?.length ?? 0;
      if (!/^\d+$/.test(text) || Number(text) >= optionCount) {
        return res.status(400).json({ error: "Pick one of the options" });
      }
    }

    const updated = await Attempt.findOneAndUpdate(
      { _id: attempt._id, submittedAt: { $exists: false }, answers: { $size: current } },
      { $push: { answers: text, answeredAt: new Date() }, $addToSet: { lockedStages: current } },
      { returnDocument: "after" }
    );
    if (!updated) return res.status(409).json({ error: "That stage was already answered" });

    let graded = true;
    try {
      await gradeStage(updated, questions, current);
    } catch (err) {
      graded = false;
      console.error(`Grading stage ${current} failed: ${err.message}`);
    }

    res.json({ saved: true, graded });
  } catch (err) {
    next(err);
  }
};

// POST /api/attempts/:id/skip
exports.skipQuestion = async (req, res, next) => {
  try {
    const loaded = await loadActiveAttempt(req, res);
    if (!loaded) return;
    const { attempt, questions, current } = loaded;

    if (req.body.questionIndex !== current) {
      return res.status(409).json({ error: "That isn't the current stage" });
    }

    const updated = await Attempt.findOneAndUpdate(
      { _id: attempt._id, submittedAt: { $exists: false }, answers: { $size: current } },
      { $push: { answers: "", answeredAt: new Date() }, $addToSet: { lockedStages: current, skippedStages: current } },
      { returnDocument: "after" }
    );
    if (!updated) return res.status(409).json({ error: "That stage was already answered" });

    await gradeStage(updated, questions, current);
    res.json({ skipped: true });
  } catch (err) {
    next(err);
  }
};

// POST /api/attempts/:id/submit
exports.submitAttempt = async (req, res, next) => {
  try {
    const attempt = await findCandidateAttempt(req, res);
    if (!attempt) return;
    if (attempt.submittedAt) return res.status(409).json({ error: "Already submitted" });

    const submittedAt = new Date(Math.min(Date.now(), attempt.expiresAt.getTime()));
    const saved = await Attempt.findOneAndUpdate(
      { _id: attempt._id, submittedAt: { $exists: false } },
      { $set: { submittedAt } }
    );
    if (!saved) return res.status(409).json({ error: "Already submitted" });

    res.json({ submitted: true, results: await gradeAndSummarize(attempt._id) });
  } catch (err) {
    next(err);
  }
};

// POST /api/attempts/:id/run-tests
exports.runSampleTests = async (req, res, next) => {
  try {
    const loaded = await loadActiveAttempt(req, res);
    if (!loaded) return;
    const { attempt, questions, current } = loaded;

    const result = await codingService.runSampleTests({
      attemptId: attempt._id,
      stage: current,
      question: questions[current],
      language: req.body.language,
      code: req.body.code,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error });

    res.json(result.data);
  } catch (err) {
    next(err);
  }
};

// POST /api/attempts/:id/proctor
exports.logProctorEvent = async (req, res, next) => {
  try {
    const { type, at, details, meta } = req.body;
    if (!OBJECT_ID_RE.test(req.params.id)) return res.status(404).json({ error: "Attempt not found" });
    if (typeof type !== "string" || !ProctorEvent.TYPES.includes(type)) {
      return res.status(400).json({ error: "Unknown event type" });
    }
    if (type === "window_focus") return res.status(200).json({ ok: true });

    const attempt = await findCandidateAttempt(req, res, "_id submittedAt");
    if (!attempt) return;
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
  } catch (err) {
    next(err);
  }
};
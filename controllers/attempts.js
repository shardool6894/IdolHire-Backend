const Assessment = require("../models/assessment");
const Attempt = require("../models/attempt");
const ProctorEvent = require("../models/proctorEvent");
const { logEvent } = require("../services/proctor");
const ai = require("../services/aiService");
const judgeLib = require("../services/codeJudge");
const { CodeRunnerError } = require("../services/codeRunner");
const { isCodingQuestion, MAX_CODING_CHARS, sequenceMatchesType, isAptitude, usesAiSplit, isAiAllowed, validateSlots, sectionOf, splitFor, noAiCount, AI_SPLIT, isMultipleChoice } = require("../config/interviewTypes");

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
// Network lag / slow clocks: accept an action that lands this long after expiry.
const SUBMIT_GRACE_MS = 30 * 1000;

const MAX_ANSWER_CHARS = 4000;
const MAX_HELPER_MESSAGE_CHARS = 500;
const MAX_HELPER_QUESTIONS_PER_STAGE = 10;

// What a candidate is allowed to see: the prompt (and any AI-copilot claim), never the recruiter's guidance.
// `aiAllowed` / `section` tell the UI whether the Helper is on for each question; the server enforces it regardless.
const questionsForCandidate = (questions, typeOfInterview) =>
  questions.map((q, i) => ({
    prompt: q.prompt,
    options: q.options || null,
    // Coding: starter code and the sample cases only. Hidden cases, expected outputs and limits' internals stay here.
    coding: isCodingQuestion(q)
      ? {
          languages: q.coding.languages,
          starterCode: Object.fromEntries(q.coding.languages.map((l) => [l, q.coding.starterCode?.[l] ?? ""])),
          samples: q.coding.testCases.filter((t) => t.sample).map((t) => ({ input: t.input, expected: t.expected })),
          hiddenCount: q.coding.testCases.filter((t) => !t.sample).length,
          timeLimitMs: q.coding.timeLimitMs,
          memoryLimitMb: q.coding.memoryLimitMb,
        }
      : null,
    trapClaim: q.trapClaim || null,
    aiAllowed: isAiAllowed(q, typeOfInterview),
    section: usesAiSplit(typeOfInterview) ? sectionOf(questions, i) : null,
  }));

const helperMessagesFor = (attempt, stage) =>
  attempt.helperMessages.filter((m) => m.stage === stage).map((m) => ({ role: m.role, content: m.content }));

function attemptPayload(attempt, assessment) {
  const current = attempt.answers.length; // stages are answered in order, so this is the current stage
  return {
    attempt: { id: attempt._id, startedAt: attempt.startedAt, expiresAt: attempt.expiresAt, typeOfInterview: assessment.typeOfInterview },
    durationMinutes: assessment.durationMinutes,
    questions: questionsForCandidate(assessment.effectiveQuestions(), assessment.typeOfInterview),
    format: usesAiSplit(assessment.typeOfInterview) ? assessment.toPublic().format : null,
    answers: attempt.answers, // already-submitted stages, so a refresh resumes where they left off
    // Helper state for the current stage only. On a no-AI stage it is permanently unavailable.
    helper: (() => {
      const aiAllowed = isAiAllowed(assessment.effectiveQuestions()[current], assessment.typeOfInterview);
      return {
        available: aiAllowed,
        locked: !aiAllowed || attempt.lockedStages.includes(current),
        messages: aiAllowed ? helperMessagesFor(attempt, current) : [],
      };
    })(),
    // Lets the browser correct for its own clock being off when showing the countdown.
    now: new Date(),
  };
}

// Shared by every in-test action: the attempt must be the caller's, not submitted, and not out of time.
// Sends the error response itself and returns null when any of that fails.
async function loadActiveAttempt(req, res) {
  if (!OBJECT_ID_RE.test(req.params.id)) {
    res.status(404).json({ error: "Attempt not found" });
    return null;
  }
  const attempt = await Attempt.findOne({ _id: req.params.id, candidate: req.user._id });
  if (!attempt) {
    res.status(404).json({ error: "Attempt not found" });
    return null;
  }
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

// Grades one answered stage through the AI service and stores the result. The filter makes it a
// no-op if that stage already has a score (e.g. the timer's final submit racing an in-flight save).
// Multiple choice: the stored answer is the picked option's index as a string. No AI involved.
function gradeMultipleChoice(question, answer) {
  const picked = Number(answer);
  const correct = Number.isInteger(picked) && picked === question.correctIndex;
  return { score: correct ? 1 : 0, rationale: correct ? "Correct." : "Incorrect." };
}

async function gradeStage(attempt, questions, stage, typeOfInterview) {
  const question = questions[stage];
  if (attempt.skippedStages?.includes(stage)) {
    await Attempt.updateOne(
      { _id: attempt._id, "evaluations.stage": { $ne: stage } },
      { $push: { evaluations: { stage, score: 0, rationale: "Question skipped." } } }
    );
    return;
  }
  if (isCodingQuestion(question)) {
    // Deterministic: the test cases decide the score, no AI call. A runner outage throws, so the caller treats the
    // stage as "not graded yet" and it is retried at the final submit.
    const parsed = judgeLib.parseFenced(attempt.answers[stage]);
    if (!parsed || !question.coding.languages.includes(parsed.language)) {
      await Attempt.updateOne(
        { _id: attempt._id, "evaluations.stage": { $ne: stage } },
        { $push: { evaluations: { stage, score: 0, rationale: "No runnable code was submitted." } } }
      );
      return;
    }
    const result = await judgeLib.judge({ language: parsed.language, code: parsed.code, coding: question.coding, scope: "all" });
    await Attempt.updateOne(
      { _id: attempt._id, "evaluations.stage": { $ne: stage } },
      {
        $push: {
          evaluations: { stage, score: judgeLib.scoreOf(result), rationale: judgeLib.rationaleOf(result) },
          testResults: judgeLib.storedResult(stage, result),
        },
      }
    );
    return;
  }
  if (isMultipleChoice(question)) {
    const { score, rationale } = gradeMultipleChoice(question, attempt.answers[stage]);
    await Attempt.updateOne(
      { _id: attempt._id, "evaluations.stage": { $ne: stage } },
      { $push: { evaluations: { stage, score, rationale } } }
    );
    return;
  }
  const previous = attempt.evaluations
    .filter((e) => e.stage < stage)
    .map((e) => ({ stage: e.stage, axis: questions[e.stage]?.axis, score: e.score, rationale: e.rationale }));
  const { score, rationale } = await ai.evaluateAnswer({ question, answer: attempt.answers[stage], previous });
  await Attempt.updateOne(
    { _id: attempt._id, "evaluations.stage": { $ne: stage } },
    { $push: { evaluations: { stage, score, rationale } } }
  );
}

// Run after the final submit: grades any answered stage that still has no score (its own grading
// failed earlier), then asks the service for the closing summary. Best effort: if the AI service is
// down the submission still stands, and the candidate just gets less feedback.
async function gradeAndSummarize(attemptId) {
  let attempt = await Attempt.findById(attemptId);
  const assessment = await Assessment.findById(attempt.assessment).populate("questionSequence");
  const questions = assessment.effectiveQuestions();
  // Pure multiple-choice (legacy Aptitude assessments) has no AI summary; mixed interviews do, over their written stages.
  const aptitude = questions.length > 0 && questions.every(isMultipleChoice);

  for (let stage = 0; stage < attempt.answers.length; stage++) {
    if (attempt.evaluations.some((e) => e.stage === stage)) continue;
    try {
      await gradeStage(attempt, questions, stage, assessment.typeOfInterview);
      attempt = await Attempt.findById(attemptId);
    } catch (err) {
      console.error(`Grading stage ${stage} failed at submit: ${err.message}`);
      break; // the service is probably down; don't make the candidate wait through every stage
    }
  }

  const graded = [...attempt.evaluations].sort((a, b) => a.stage - b.stage);

  // Aptitude has no AI summary: the closing line is just the tally.
  if (aptitude && !attempt.overallFeedback) {
    const correct = graded.reduce((sum, e) => sum + e.score, 0);
    const overallFeedback = `You answered ${correct} of ${questions.length} questions correctly.`;
    await Attempt.updateOne({ _id: attemptId }, { $set: { overallFeedback } });
    attempt = await Attempt.findById(attemptId);
  }

  const written = graded.filter((e) => !isMultipleChoice(questions[e.stage]));
  if (!aptitude && written.length > 0 && !attempt.overallFeedback) {
    try {
      const summary = await ai.finalizeSession({
        stages: written.map((e) => ({ stage: e.stage, axis: questions[e.stage]?.axis, score: e.score, rationale: e.rationale })),
        helperMessages: attempt.helperMessages.slice(-300).map((m) => ({ role: m.role, content: m.content })),
      });
      const mcq = graded.filter((e) => isMultipleChoice(questions[e.stage]));
      if (mcq.length && summary.overallFeedback) {
        summary.overallFeedback = `Aptitude: ${mcq.reduce((s, e) => s + e.score, 0)} of ${mcq.length} correct. ${summary.overallFeedback}`;
      }
      await Attempt.updateOne({ _id: attemptId }, { $set: summary });
      attempt = await Attempt.findById(attemptId);
    } catch (err) {
      console.error(`Finalizing the summary failed: ${err.message}`);
    }
  }

  // Only what the candidate may see: the closing summary, the flag count and how much they used the Helper.
  // No questions, answers or per-stage scores.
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

// ---------- controllers (candidate only) ----------

// POST /api/attempts/preview  { token }
// What the candidate sees on the instruction panel BEFORE starting: name, time, question count and AI help.
// Read-only: it never creates an attempt or starts the clock. `started` is true when they already have one
// running, so the page can resume it without showing the panel again.
exports.previewAssessment = async (req, res, next) => {
  try {
    const { token } = req.body;
    if (typeof token !== "string" || !token.trim()) {
      return res.status(400).json({ error: "Enter the assessment token" });
    }
    const assessment = await Assessment.findOne({ token: token.trim().toUpperCase(), status: "OPEN" }).populate(
      "questionSequence"
    );
    if (!assessment) return res.status(404).json({ error: "Invalid or closed assessment token" });
    if (assessment.startsAt && Date.now() < assessment.startsAt.getTime()) {
      return res.status(403).json({ error: "This assessment hasn't started yet.", code: "NOT_STARTED", startsAt: assessment.startsAt });
    }

    const attempt = await Attempt.findOne({ assessment: assessment._id, candidate: req.user._id }).select("submittedAt");
    if (attempt?.submittedAt) return res.status(409).json({ error: "You have already submitted this assessment" });
    if (!attempt && assessment.endsAt && Date.now() >= assessment.endsAt.getTime()) {
      return res.status(409).json({ error: "This assessment has ended.", code: "ENDED" });
    }

    const questions = assessment.effectiveQuestions();
    const type = assessment.typeOfInterview;
    const aiQuestions = questions.filter((q) => isAiAllowed(q, type)).length;
    // A scheduled end time caps the time a late starter gets.
    const minutesToEnd = assessment.endsAt ? Math.max(1, Math.floor((assessment.endsAt.getTime() - Date.now()) / 60000)) : Infinity;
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

// POST /api/attempts/join  { token }
// Starts the candidate's attempt (and the clock), or resumes it if already started.
exports.joinAssessment = async (req, res, next) => {
  try {
    const { token } = req.body;
    if (typeof token !== "string" || !token.trim()) {
      return res.status(400).json({ error: "Enter the assessment token" });
    }

    // Same message for "no such token" and "closed" so tokens can't be probed.
    const assessment = await Assessment.findOne({ token: token.trim().toUpperCase(), status: "OPEN" }).populate(
      "questionSequence"
    );
    if (!assessment) return res.status(404).json({ error: "Invalid or closed assessment token" });

    // Locked until the scheduled start. The server clock decides, never the browser's.
    if (assessment.startsAt && Date.now() < assessment.startsAt.getTime()) {
      return res.status(403).json({
        error: "This assessment hasn't started yet.",
        code: "NOT_STARTED",
        startsAt: assessment.startsAt,
      });
    }

    // Safety net for assessments created before type/domain was enforced: never show a candidate
    // questions from the wrong domain. Better to refuse than to run an invalid interview.
    if (!sequenceMatchesType(assessment.questionSequence, assessment.typeOfInterview)) {
      console.error(
        `Assessment ${assessment._id} is misconfigured: type=${assessment.typeOfInterview}, ` +
          `sequence domain=${assessment.questionSequence?.domain}`
      );
      return res.status(409).json({
        error: "This assessment is misconfigured. Please ask the recruiter to create a new one.",
      });
    }

    if (usesAiSplit(assessment.typeOfInterview)) {
      const problem = validateSlots(assessment.effectiveQuestions());
      if (problem) {
        console.error(`Assessment ${assessment._id} has an invalid 5+5 AI split: ${problem}`);
        return res.status(409).json({
          error: "This assessment is misconfigured. Please ask the recruiter to create a new one.",
        });
      }
    }

    if (
      !assessment.effectiveQuestions().filter((q) => isAptitude(assessment.typeOfInterview) || q.aptitude).every(
        (q) => Array.isArray(q.options) && Number.isInteger(q.correctIndex) && q.correctIndex < q.options.length
      )
    ) {
      console.error(`Assessment ${assessment._id} is an aptitude test with a question missing options or a correct answer`);
      return res.status(409).json({
        error: "This assessment is misconfigured. Please ask the recruiter to create a new one.",
      });
    }

    let attempt = await Attempt.findOne({ assessment: assessment._id, candidate: req.user._id });

    if (!attempt) {
      if (assessment.endsAt && Date.now() >= assessment.endsAt.getTime()) {
        return res.status(409).json({ error: "This assessment has ended.", code: "ENDED" });
      }
      const startedAt = new Date();
      // A scheduled end time is a hard stop: late starters get whatever time is left.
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
        // Double-click / two tabs: the other request won, so load its attempt.
        attempt = await Attempt.findOne({ assessment: assessment._id, candidate: req.user._id });
      }
    }

    if (attempt.submittedAt) {
      return res.status(409).json({ error: "You have already submitted this assessment" });
    }
    if (Date.now() > attempt.expiresAt.getTime() + SUBMIT_GRACE_MS) {
      // The candidate's browser never sent the final submit (closed tab, lost connection). Finalize
      // now so the recruiter sees a completed attempt and the answers already given still get graded.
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

// POST /api/attempts/:id/helper  { message }
// Ask the Helper for a hint on the current stage. Refused once the stage is locked.
exports.askHelperHint = async (req, res, next) => {
  try {
    const loaded = await loadActiveAttempt(req, res);
    if (!loaded) return;
    const { attempt, sequence, questions, current, typeOfInterview } = loaded;
    if (isAptitude(typeOfInterview)) {
      return res.status(403).json({ error: "The Helper isn't available in aptitude tests" });
    }
    // Server-side enforcement: no AI call is ever made for a question that isn't AI-enabled,
    // whatever the client does. Checked before any validation, rate use or AI service call.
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

    // Only kept if the stage is still unlocked and unanswered: answering/locking in another
    // tab while the Helper was thinking must not let a late hint through.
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
// "I'm ready to answer": locks the Helper for the current stage for good.
exports.lockHelper = async (req, res, next) => {
  try {
    const loaded = await loadActiveAttempt(req, res);
    if (!loaded) return;
    const { attempt, questions, current, typeOfInterview } = loaded;
    if (isAptitude(typeOfInterview)) {
      return res.status(403).json({ error: "The Helper isn't available in aptitude tests" });
    }
    // No-AI stage: the Helper is already permanently off, so there is nothing to lock.
    if (!isAiAllowed(questions[current], typeOfInterview)) return res.json({ locked: true });

    await Attempt.updateOne({ _id: attempt._id, submittedAt: { $exists: false } }, { $addToSet: { lockedStages: current } });
    res.json({ locked: true });
  } catch (err) {
    next(err);
  }
};

// POST /api/attempts/:id/answers  { questionIndex, answer }
// Submits the written answer for the current stage. Final: it can't be changed afterwards.
exports.saveAnswer = async (req, res, next) => {
  try {
    const loaded = await loadActiveAttempt(req, res);
    if (!loaded) return;
    const { attempt, questions, current, typeOfInterview } = loaded;

    const { questionIndex, answer, language } = req.body;
    if (questionIndex !== current) {
      return res.status(409).json({ error: "That isn't the current stage" });
    }
    let text = typeof answer === "string" ? answer.trim() : "";
    if (!text) return res.status(400).json({ error: "Write an answer before submitting" });
    if (isCodingQuestion(questions[current])) {
      // For a coding stage the client sends the raw code and the language; the server builds the stored form.
      if (!questions[current].coding.languages.includes(language)) return res.status(400).json({ error: "Unsupported language." });
      if (text.length > MAX_CODING_CHARS) return res.status(400).json({ error: `Code can be at most ${MAX_CODING_CHARS} characters` });
      text = judgeLib.toFenced(language, text);
    } else if (text.length > MAX_ANSWER_CHARS) {
      return res.status(400).json({ error: `Answers can be at most ${MAX_ANSWER_CHARS} characters` });
    }
    if (isMultipleChoice(questions[current])) {
      const picked = Number(text);
      const optionCount = questions[current].options?.length ?? 0;
      if (!/^\d+$/.test(text) || picked >= optionCount) {
        return res.status(400).json({ error: "Pick one of the options" });
      }
    }

    // `$size: current` makes this atomic: it only applies if exactly the earlier stages are
    // answered, so a double-click or second tab can't record the same stage twice.
    // Answering also locks the Helper for the stage.
    const saved = await Attempt.findOneAndUpdate(
      { _id: attempt._id, submittedAt: { $exists: false }, answers: { $size: current } },
      { $push: { answers: text, answeredAt: new Date() }, $addToSet: { lockedStages: current } }
    );
    if (!saved) return res.status(409).json({ error: "That stage was already answered" });

    // Grade it now so the work is spread over the test instead of piling up at the end. The answer is
    // already safely saved, so if grading fails the candidate carries on and it's retried at submit.
    let graded = true;
    try {
      await gradeStage(await Attempt.findById(attempt._id), questions, current, typeOfInterview);
    } catch (err) {
      graded = false;
      console.error(`Grading stage ${current} failed: ${err.message}`);
    }

    res.json({ saved: true, graded });
  } catch (err) {
    next(err);
  }
};

// POST /api/attempts/:id/skip  { questionIndex }
// Skips the current stage in any test mode (AI or not). Final, like an answer: it is recorded as an empty
// answer, scored 0 with no AI call, and the Helper locks for that stage.
exports.skipQuestion = async (req, res, next) => {
  try {
    const loaded = await loadActiveAttempt(req, res);
    if (!loaded) return;
    const { attempt, questions, current, typeOfInterview } = loaded;
    if (req.body.questionIndex !== current) return res.status(409).json({ error: "That isn't the current stage" });

    const saved = await Attempt.findOneAndUpdate(
      { _id: attempt._id, submittedAt: { $exists: false }, answers: { $size: current } },
      { $push: { answers: "", answeredAt: new Date() }, $addToSet: { lockedStages: current, skippedStages: current } }
    );
    if (!saved) return res.status(409).json({ error: "That stage was already answered" });

    await gradeStage(await Attempt.findById(attempt._id), questions, current, typeOfInterview);
    res.json({ skipped: true });
  } catch (err) {
    next(err);
  }
};

// POST /api/attempts/:id/submit
// Final submit (also used by "End test" and the timer running out): stages not answered stay blank.
// Responds with the candidate's results once grading is done, which can take a few seconds.
exports.submitAttempt = async (req, res, next) => {
  try {
    if (!OBJECT_ID_RE.test(req.params.id)) return res.status(404).json({ error: "Attempt not found" });
    const attempt = await Attempt.findOne({ _id: req.params.id, candidate: req.user._id });
    if (!attempt) return res.status(404).json({ error: "Attempt not found" });
    if (attempt.submittedAt) return res.status(409).json({ error: "Already submitted" });

    // Past the deadline no new answers are accepted (see loadActiveAttempt), but finalizing is always
    // allowed so the attempt can't be left "expired" and ungraded. A late submit is stamped at the deadline.
    const submittedAt = new Date(Math.min(Date.now(), attempt.expiresAt.getTime()));

    // Conditional update so two simultaneous submits can't both win.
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


// POST /api/attempts/:id/run-tests  { language, code }
// The Run button on a coding stage: runs the code against the SAMPLE cases of the current question only and
// shows input / expected / actual. Which question and which cases are decided here, never by the client.
exports.runSampleTests = async (req, res, next) => {
  try {
    const loaded = await loadActiveAttempt(req, res);
    if (!loaded) return;
    const { attempt, questions, current } = loaded;
    const question = questions[current];
    if (!isCodingQuestion(question)) return res.status(400).json({ error: "This question has no test cases" });

    const { language, code } = req.body;
    if (typeof language !== "string" || !question.coding.languages.includes(language)) {
      return res.status(400).json({ error: "Unsupported language." });
    }
    if (typeof code !== "string" || !code.trim()) return res.status(400).json({ error: "Write some code first." });
    if (code.length > MAX_CODING_CHARS) return res.status(400).json({ error: `Code can be at most ${MAX_CODING_CHARS} characters.` });

    let result;
    try {
      result = await judgeLib.judge({ language, code, coding: question.coding, scope: "samples" });
    } catch (err) {
      if (err instanceof CodeRunnerError) return res.status(err.status).json({ error: err.message });
      throw err;
    }

    // Keep the run for the recruiter's coding export. Best effort.
    try {
      const run = {
        stage: current, language, status: `Samples ${result.passed}/${result.total} passed`, error: result.passed !== result.total,
        timeMs: Math.max(0, ...result.cases.map((c) => c.timeMs ?? 0)), output: judgeLib.rationaleOf(result).slice(0, 2000), at: new Date(),
      };
      await Attempt.updateOne({ _id: attempt._id }, { $push: { codeRuns: { $each: [run], $slice: -200 } } });
    } catch (err) {
      console.error("Could not record test run:", err.message);
    }

    res.json(judgeLib.publicResult(result));
  } catch (err) {
    next(err);
  }
};

// POST /api/attempts/:id/proctor  { type, at?, details? }
// Records a flagged event. Purely informational: it never ends or alters the attempt.
exports.logProctorEvent = async (req, res, next) => {
  try {
    const { type, at, details, meta } = req.body;
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(404).json({ error: "Attempt not found" });
    if (typeof type !== "string" || !ProctorEvent.TYPES.includes(type)) {
      return res.status(400).json({ error: "Unknown event type" });
    }
    // "Window regained focus" isn't a violation and older clients sent it on every focus. Not stored.
    if (type === "window_focus") return res.status(200).json({ ok: true });
    const attempt = await Attempt.findOne({ _id: req.params.id, candidate: req.user._id }).select("_id submittedAt");
    if (!attempt) return res.status(404).json({ error: "Attempt not found" });
    if (attempt.submittedAt) return res.status(200).json({ ok: true }); // test is over: nothing to flag
    // One absence can fire both a blur and a tab switch: keep the first within 3 seconds.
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

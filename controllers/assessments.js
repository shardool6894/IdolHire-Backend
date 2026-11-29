const crypto = require("crypto");
const Assessment = require("../models/assessment");
const Attempt = require("../models/attempt");
const QuestionSequence = require("../models/questionSequence");
const User = require("../models/user");
const ProctorEvent = require("../models/proctorEvent");
const { sendResume, apiUrl } = require("../services/resume");
const {
  isInterviewType, domainFor, sequenceMatchesType, maxScorePerStage,
  usesAiSplit, isAiAllowed, validateAiSplit, sectionFor, AI_SPLIT, validateQuestionOverrides,
} = require("../config/interviewTypes");

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const MAX_MINUTES = 480;

// No 0/O/1/I so tokens are easy to read out loud. 32 characters, so
// `byte % 32` has no modulo bias.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateToken() {
  const bytes = crypto.randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += ALPHABET[bytes[i] % ALPHABET.length];
    if (i === 3) out += "-";
  }
  return out; // e.g. "K7QM-X2RT"
}

// Sum of the stage scores that exist, or null when nothing has been graded yet.
const totalScore = (attempt) =>
  attempt.evaluations.length ? attempt.evaluations.reduce((sum, e) => sum + e.score, 0) : null;

// Independent (Part 1, no AI) vs AI-assisted (Part 2) performance, or null for types without the split.
function splitBreakdown(attempt, questions, typeOfInterview) {
  if (!usesAiSplit(typeOfInterview)) return null;
  const perStage = maxScorePerStage(typeOfInterview);
  const part = (section) => {
    const idx = questions.map((_, i) => i).filter((i) => sectionFor(i) === section);
    const evals = attempt.evaluations.filter((e) => idx.includes(e.stage));
    return {
      total: idx.length,
      answered: idx.filter((i) => i < attempt.answers.length).length,
      score: evals.length ? evals.reduce((s, e) => s + e.score, 0) : null,
      maxScore: idx.length * perStage,
      aiQuestionsUsed: idx.filter((i) => attempt.aiUsedStages.includes(i)).length,
    };
  };
  return { noAi: part("no-ai"), ai: part("ai") };
}

// Not stored: derived from the timestamps so it can never go stale.
function attemptStatus(attempt, now = new Date()) {
  if (attempt.submittedAt) return "complete";
  return now > attempt.expiresAt ? "expired" : "in_progress";
}

// Loads an assessment only if it belongs to the logged-in recruiter.
// Returns null for "doesn't exist" and "isn't yours" alike, so ids can't be probed.
async function findOwned(req) {
  if (!OBJECT_ID_RE.test(req.params.id)) return null;
  return Assessment.findOne({ _id: req.params.id, recruiter: req.user._id }).populate(
    "questionSequence",
    "name questions"
  );
}

// ---------- controllers (recruiter only) ----------

// GET /api/question-sequences?typeOfInterview=SDE|Non-SDE|Aptitude
// The type is required: a missing or unknown value used to fall through to "return every
// sequence", which is how recruiters ended up picking questions from the wrong domain.
exports.listQuestionSequences = async (req, res, next) => {
  try {
    const { typeOfInterview } = req.query;
    if (!isInterviewType(typeOfInterview)) {
      return res.status(400).json({ error: "Pick an interview type" });
    }

    let sequences = await QuestionSequence.find({ domain: domainFor(typeOfInterview) })
      .select("name questions.aiAllowed questions.prompt questions.axis")
      .sort("name");
    // SDE / Non-SDE need exactly 5 no-AI + 5 AI questions; don't offer sequences that can't run.
    if (usesAiSplit(typeOfInterview)) sequences = sequences.filter((s) => !validateAiSplit(s.questions));
    res.json({
      sequences: sequences.map((s) => ({
        id: s._id,
        name: s.name,
        // Previews for the "replace with my own question" picker (SDE / Non-SDE only).
        questions: usesAiSplit(typeOfInterview)
          ? s.questions.map((q) => ({ prompt: q.prompt, axis: q.axis ?? null, aiAllowed: q.aiAllowed === true }))
          : undefined,
      })),
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/assessments  { typeOfInterview, questionSequenceId, durationMinutes }
exports.createAssessment = async (req, res, next) => {
  try {
    const { questionSequenceId, durationMinutes, typeOfInterview, customQuestions } = req.body;

    if (!isInterviewType(typeOfInterview)) {
      return res.status(400).json({ error: "Pick an interview type" });
    }

    if (typeof questionSequenceId !== "string" || !OBJECT_ID_RE.test(questionSequenceId)) {
      return res.status(400).json({ error: "Pick a question sequence" });
    }
    if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > MAX_MINUTES) {
      return res.status(400).json({ error: `Duration must be a whole number from 1 to ${MAX_MINUTES} minutes` });
    }
    const sequence = await QuestionSequence.findById(questionSequenceId).select("domain questions.aiAllowed").lean();
    if (!sequence) {
      return res.status(404).json({ error: "Question sequence not found" });
    }
    // The actual fix: the sequence must belong to the interview type being created.
    if (!sequenceMatchesType(sequence, typeOfInterview)) {
      return res.status(400).json({
        error: `That question sequence is for ${sequence.domain} interviews and can't be used in a ${typeOfInterview} assessment`,
      });
    }

    if (usesAiSplit(typeOfInterview)) {
      const problem = validateAiSplit(sequence.questions);
      if (problem) return res.status(400).json({ error: `That question sequence can't be used for a ${typeOfInterview} interview: ${problem}` });
    }

    // Optional own questions replacing seeded slots. Only for the 10-question types, and a replaced slot
    // keeps its aiAllowed value, so the interview stays 10 questions: 5 without AI, then 5 with AI.
    const overrides = validateQuestionOverrides(customQuestions);
    if (overrides.error) return res.status(400).json({ error: overrides.error });
    if (overrides.value.length && !usesAiSplit(typeOfInterview)) {
      return res.status(400).json({ error: "Custom questions are only supported for SDE and Non-SDE interviews" });
    }

    // Token collisions are very unlikely, but the unique index is the real guard: retry if one hits.
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const assessment = await Assessment.create({
          recruiter: req.user._id,
          typeOfInterview: typeOfInterview,
          questionSequence: questionSequenceId,
          durationMinutes,
          questionOverrides: overrides.value,
          token: generateToken(),
        });
        await assessment.populate("questionSequence", "name");
        return res.status(201).json({ assessment: assessment.toPublic() });
      } catch (err) {
        if (err.code !== 11000) throw err;
      }
    }
    return res.status(500).json({ error: "Could not generate a unique token, please try again" });
  } catch (err) {
    next(err);
  }
};

// GET /api/assessments   (the logged-in recruiter's assessments, newest first)
exports.listAssessments = async (req, res, next) => {
  try {
    const assessments = await Assessment.find({ recruiter: req.user._id })
      .sort({ createdAt: -1 })
      .populate("questionSequence", "name");
    res.json({ assessments: assessments.map((a) => a.toPublic()) });
  } catch (err) {
    next(err);
  }
};

// PATCH /api/assessments/:id  { status: "OPEN" | "CLOSED" }
// Closing stops new candidates from joining with the token; attempts already running continue.
exports.updateAssessmentStatus = async (req, res, next) => {
  try {
    const { status } = req.body;
    if (status !== "OPEN" && status !== "CLOSED") {
      return res.status(400).json({ error: "Status must be OPEN or CLOSED" });
    }
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Assessment not found" });

    assessment.status = status;
    await assessment.save();
    res.json({ assessment: assessment.toPublic() });
  } catch (err) {
    next(err);
  }
};

// GET /api/assessments/:id/results
exports.getResults = async (req, res, next) => {
  try {
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Assessment not found" });

    const attempts = await Attempt.find({ assessment: assessment._id })
      // Profile summary for the list lives on the user. resume.data is not selected, only the filename.
      .populate("candidate", "email name profile.headline profile.location profile.resume.filename")
      .sort({ createdAt: -1 });

    const flagCounts = Object.fromEntries(
      (
        await ProctorEvent.aggregate([
          { $match: { attempt: { $in: attempts.map((a) => a._id) } } },
          { $group: { _id: "$attempt", n: { $sum: 1 } } },
        ])
      ).map((r) => [String(r._id), r.n])
    );
    const now = new Date();
    const effective = assessment.effectiveQuestions();
    const total = effective.length;
    const perStage = maxScorePerStage(assessment.typeOfInterview);
    res.json({
      assessment: assessment.toPublic(),
      results: attempts.map((a) => ({
        id: a._id,
        email: a.candidate?.email ?? "(deleted user)",
        name: a.candidate?.name,
        headline: a.candidate?.profile?.headline || null,
        location: a.candidate?.profile?.location || null,
        hasResume: !!a.candidate?.profile?.resume?.filename,
        status: attemptStatus(a, now),
        answered: a.answers.length,
        total,
        score: totalScore(a),
        maxScore: total * perStage,
        breakdown: splitBreakdown(a, effective, assessment.typeOfInterview),
        startedAt: a.startedAt,
        submittedAt: a.submittedAt,
        flagCount: flagCounts[String(a._id)] ?? 0,
      })),
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/assessments/:id/results/:attemptId
// One candidate's written answers, AI scores and Helper conversation, stage by stage, next to the recruiter's guidance notes.
exports.getAttemptDetail = async (req, res, next) => {
  try {
    const assessment = await findOwned(req);
    if (!assessment || !OBJECT_ID_RE.test(req.params.attemptId)) {
      return res.status(404).json({ error: "Attempt not found" });
    }
    const attempt = await Attempt.findOne({ _id: req.params.attemptId, assessment: assessment._id }).populate(
      "candidate",
      "email name profile"
    );
    if (!attempt) return res.status(404).json({ error: "Attempt not found" });

    // The candidate's profile is visible here because they joined this recruiter's assessment.
    const candidate = attempt.candidate;
    const resumeUrl = apiUrl(req, `/api/assessments/${assessment._id}/results/${attempt._id}/resume`);

    const questions = assessment.effectiveQuestions();
    const perStage = maxScorePerStage(assessment.typeOfInterview);
    const proctorEvents = (await ProctorEvent.find({ attempt: attempt._id }).sort({ at: 1 }).limit(1000)).map((e) => ({
      type: e.type,
      at: e.at,
      userId: String(e.user),
      details: e.details || null,
      meta: e.meta?.pastedLength != null ? e.meta : null,
    }));
    res.json({
      proctorEvents,
      profile: candidate?.profile ? candidate.profileToPublic({ resumeUrl }) : null,
      attempt: {
        id: attempt._id,
        email: attempt.candidate?.email ?? "(deleted user)",
        name: attempt.candidate?.name,
        status: attemptStatus(attempt),
        answered: attempt.answers.length,
        total: questions.length,
        score: totalScore(attempt),
        maxScore: questions.length * perStage,
        breakdown: splitBreakdown(attempt, questions, assessment.typeOfInterview),
        overallFeedback: attempt.overallFeedback ?? null,
        aiSteeringScore: attempt.aiSteeringScore ?? null,
        aiSteeringRationale: attempt.aiSteeringRationale ?? null,
        startedAt: attempt.startedAt,
        submittedAt: attempt.submittedAt,
      },
      // One entry per stage: the question, what the candidate wrote (null if never reached),
      // and how they used the Helper on it.
      responses: questions.map((q, i) => {
        const evaluation = attempt.evaluations.find((e) => e.stage === i);
        const isMultipleChoice = Array.isArray(q.options) && q.options.length > 0;
        const raw = attempt.answers[i];
        // For multiple choice the stored answer is the picked option's index.
        const pickedIndex = isMultipleChoice && raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : null;
        return {
          aiAllowed: isAiAllowed(q, assessment.typeOfInterview),
          section: usesAiSplit(assessment.typeOfInterview) ? sectionFor(i) : null,
          aiUsed: attempt.aiUsedStages.includes(i),
          custom: q.custom === true,
          prompt: q.prompt,
          guidance: q.guidance ?? null,
          axis: q.axis ?? null,
          options: q.options ?? null,
          // Recruiter-only: this endpoint is behind requireRole("recruiter") and ownership checks.
          correctIndex: isMultipleChoice ? (q.correctIndex ?? null) : null,
          pickedIndex,
          autoGraded: isMultipleChoice,
          maxScore: perStage,
          trapClaim: q.trapClaim ?? null,
          skipped: attempt.skippedStages.includes(i),
          answer:
            attempt.skippedStages.includes(i)
              ? null
              : isMultipleChoice && pickedIndex !== null
              ? `${String.fromCharCode(65 + pickedIndex)}. ${q.options[pickedIndex] ?? ""}`
              : (raw ?? null),
          score: evaluation?.score ?? null,
          rationale: evaluation?.rationale ?? null,
          helper: attempt.helperMessages
            .filter((m) => m.stage === i)
            .map((m) => ({ role: m.role, content: m.content })),
        };
      }),
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/assessments/:id/results/:attemptId/resume
// Only the recruiter who owns the assessment can download a resume of someone who attempted it.
exports.getCandidateResume = async (req, res, next) => {
  try {
    const assessment = await findOwned(req);
    if (!assessment || !OBJECT_ID_RE.test(req.params.attemptId)) {
      return res.status(404).json({ error: "Resume not found" });
    }
    const attempt = await Attempt.findOne({ _id: req.params.attemptId, assessment: assessment._id }).select(
      "candidate"
    );
    if (!attempt) return res.status(404).json({ error: "Resume not found" });

    const candidate = await User.findById(attempt.candidate).select("+profile.resume.data");
    if (!candidate?.profile?.resume?.data) return res.status(404).json({ error: "Resume not found" });
    sendResume(res, candidate.profile.resume);
  } catch (err) {
    next(err);
  }
};

exports._internals = { generateToken, attemptStatus };

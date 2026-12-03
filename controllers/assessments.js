const crypto = require("crypto");
const Assessment = require("../models/assessment");
const Attempt = require("../models/attempt");
const QuestionSequence = require("../models/questionSequence");
const User = require("../models/user");
const ProctorEvent = require("../models/proctorEvent");
const SessionLog = require("../models/sessionLog");
const { SESSION_IDLE_MS } = require("../middleware/auth");
const { sendResume, apiUrl } = require("../services/resume");
const { compare } = require("../services/comparison");
const { aiInteractionRows, codingRows } = require("../services/exports");
const {
  isInterviewType, domainFor, sequenceMatchesType, maxScoreFor, sectionOf, APTITUDE_DOMAIN, MAX_APTITUDE_QUESTIONS, isMultipleChoice,
  usesAiSplit, isAiAllowed, validateAiSplit, sectionFor, AI_SPLIT, validateQuestionOverrides,
  MAX_QUESTIONS, noAiCount, buildSlots, validateSlots,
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
  const part = (section) => {
    const idx = questions.map((_, i) => i).filter((i) => sectionOf(questions, i) === section);
    const evals = attempt.evaluations.filter((e) => idx.includes(e.stage));
    return {
      total: idx.length,
      answered: idx.filter((i) => i < attempt.answers.length).length,
      score: evals.length ? evals.reduce((s, e) => s + e.score, 0) : null,
      maxScore: maxScoreFor(idx.map((i) => questions[i])),
      aiQuestionsUsed: idx.filter((i) => attempt.aiUsedStages.includes(i)).length,
    };
  };
  return { aptitude: part("aptitude"), noAi: part("no-ai"), ai: part("ai") };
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
    // "Aptitude" is accepted here only to list the multiple-choice banks offered as the first section.
    if (!isInterviewType(typeOfInterview) && typeOfInterview !== "Aptitude") {
      return res.status(400).json({ error: "Pick an interview type" });
    }

    let sequences = await QuestionSequence.find({ domain: domainFor(typeOfInterview) })
    .select("name questions.aiAllowed questions.prompt questions.axis")
    .sort("name")
    .lean();
    // SDE / Non-SDE need exactly 5 no-AI + 5 AI questions; don't offer sequences that can't run.
    if (usesAiSplit(typeOfInterview)) sequences = sequences.filter((s) => !validateSlots(buildSlots(s.questions, s.questions.length)));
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

// Reads optional startsAt/endsAt from a request body. `undefined` = not provided, `null` = cleared.
function parseSchedule(body, current = {}) {
  const out = {};
  for (const key of ["startsAt", "endsAt"]) {
    const v = body[key];
    if (v === undefined) continue;
    if (v === null || v === "") {
      out[key] = null;
      continue;
    }
    const d = typeof v === "string" ? new Date(v) : null;
    if (!d || Number.isNaN(d.getTime())) return { error: `${key === "startsAt" ? "Start" : "End"} time is not a valid date` };
    out[key] = d;
  }
  const startsAt = "startsAt" in out ? out.startsAt : current.startsAt;
  const endsAt = "endsAt" in out ? out.endsAt : current.endsAt;
  if (endsAt && endsAt.getTime() <= Date.now()) return { error: "End time must be in the future" };
  if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) return { error: "End time must be after the start time" };
  return { value: out };
}

// POST /api/assessments  { typeOfInterview, questionSequenceId, durationMinutes }
exports.createAssessment = async (req, res, next) => {
  try {
    const { questionSequenceId, durationMinutes, typeOfInterview, customQuestions, aptitudeSequenceId } = req.body;
    const requestedCount = req.body.questionCount;

    if (!isInterviewType(typeOfInterview)) {
      return res.status(400).json({ error: "Pick an interview type" });
    }

    if (typeof questionSequenceId !== "string" || !OBJECT_ID_RE.test(questionSequenceId)) {
      return res.status(400).json({ error: "Pick a question sequence" });
    }
    if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > MAX_MINUTES) {
      return res.status(400).json({ error: `Duration must be a whole number from 1 to ${MAX_MINUTES} minutes` });
    }
    const schedule = parseSchedule(req.body);
    if (schedule.error) return res.status(400).json({ error: schedule.error });
    const sequence = await QuestionSequence.findById(questionSequenceId).select("domain questions").lean();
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
      const problem = validateSlots(buildSlots(sequence.questions, sequence.questions.length));
      if (problem) return res.status(400).json({ error: `That question sequence can't be used for a ${typeOfInterview} interview: ${problem}` });
    }

    // Optional own questions replacing seeded slots. Only for the 10-question types, and a replaced slot
    // keeps its aiAllowed value, so the interview stays 10 questions: 5 without AI, then 5 with AI.
    // Number of questions: whole number 1..MAX (aptitude can't exceed what the sequence has). Default = whole sequence.
    const questionCount = requestedCount === undefined || requestedCount === null ? sequence.questions.length : requestedCount;
    if (!Number.isInteger(questionCount) || questionCount < 1 || questionCount > MAX_QUESTIONS) {
      return res.status(400).json({ error: `Number of questions must be a whole number from 1 to ${MAX_QUESTIONS}` });
    }
    if (!usesAiSplit(typeOfInterview) && questionCount > sequence.questions.length) {
      return res.status(400).json({ error: `This sequence only has ${sequence.questions.length} questions` });
    }

    const overrides = validateQuestionOverrides(customQuestions, questionCount);
    if (overrides.error) return res.status(400).json({ error: overrides.error });
    if (overrides.value.length && !usesAiSplit(typeOfInterview)) {
      return res.status(400).json({ error: "Custom questions are only supported for SDE and Non-SDE interviews" });
    }

    // Every slot beyond what the sequence can seed must come from the recruiter.
    if (usesAiSplit(typeOfInterview)) {
      const problem = validateSlots(buildSlots(sequence.questions, questionCount, overrides.value));
      if (problem) return res.status(400).json({ error: `${problem}. Write your own question for each slot the sequence can't fill.` });
    }

    // Aptitude section: the first questions of every interview, picked from an Aptitude (multiple-choice) bank.
    const requestedApt = req.body.aptitudeCount;
    if (typeof aptitudeSequenceId !== "string" || !OBJECT_ID_RE.test(aptitudeSequenceId)) {
      return res.status(400).json({ error: "Pick an aptitude question set" });
    }
    const aptSeq = await QuestionSequence.findById(aptitudeSequenceId).select("domain questions").lean();
    if (!aptSeq || aptSeq.domain !== APTITUDE_DOMAIN) return res.status(404).json({ error: "Aptitude question set not found" });
    const aptPool = aptSeq.questions.filter((q) => isMultipleChoice(q) && Number.isInteger(q.correctIndex) && q.correctIndex < q.options.length);
    const aptitudeCount = requestedApt === undefined || requestedApt === null ? aptPool.length : requestedApt;
    if (!Number.isInteger(aptitudeCount) || aptitudeCount < 1 || aptitudeCount > Math.min(aptPool.length, MAX_APTITUDE_QUESTIONS)) {
      return res.status(400).json({ error: `Aptitude questions must be a whole number from 1 to ${Math.min(aptPool.length, MAX_APTITUDE_QUESTIONS)}` });
    }
    const aptitudeQuestions = aptPool.slice(0, aptitudeCount).map((q) => ({ prompt: q.prompt, options: q.options, correctIndex: q.correctIndex, axis: q.axis, guidance: q.guidance }));

    // Token collisions are very unlikely, but the unique index is the real guard: retry if one hits.
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const assessment = await Assessment.create({
          recruiter: req.user._id,
          typeOfInterview: typeOfInterview,
          questionSequence: questionSequenceId,
          durationMinutes,
          questionCount,
          questionOverrides: overrides.value,
          aptitudeQuestions,
          ...schedule.value,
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

// PATCH /api/assessments/:id  { status?: "OPEN" | "CLOSED", startsAt?, endsAt? }  (null clears a time)
// Closing stops new candidates from joining with the token; attempts already running continue.
exports.updateAssessmentStatus = async (req, res, next) => {
  try {
    const { status } = req.body;
    if (status !== undefined && status !== "OPEN" && status !== "CLOSED") {
      return res.status(400).json({ error: "Status must be OPEN or CLOSED" });
    }
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Assessment not found" });

    const schedule = parseSchedule(req.body, assessment);
    if (schedule.error) return res.status(400).json({ error: schedule.error });
    if (status === undefined && !Object.keys(schedule.value).length) {
      return res.status(400).json({ error: "Nothing to update" });
    }
    if (status) assessment.status = status;
    Object.assign(assessment, schedule.value);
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
          { $match: { attempt: { $in: attempts.map((a) => a._id) }, type: { $ne: "window_focus" } } },
          { $group: { _id: "$attempt", n: { $sum: 1 } } },
        ])
      ).map((r) => [String(r._id), r.n])
    );
    const now = new Date();
    const effective = assessment.effectiveQuestions();
    const total = effective.length;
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
        maxScore: maxScoreFor(effective),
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

// One CSV cell. Quotes are doubled, and a leading = + - @ is defused so Excel can't run it as a formula.
function csvCell(value) {
  let s = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const formatDuration = (from, to) => {
  if (!from || !to) return "";
  const secs = Math.max(0, Math.round((new Date(to) - new Date(from)) / 1000));
  return `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s`;
};

// GET /api/assessments/:id/results.csv
// Candidate results as a CSV (opens in Excel): id, name, email, mode, score, section scores, time taken,
// submission status and AI usage (Helper questions asked and tokens used).
exports.downloadResultsCsv = async (req, res, next) => {
  try {
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Assessment not found" });

    const attempts = await Attempt.find({ assessment: assessment._id })
      .populate("candidate", "email name")
      .sort({ createdAt: 1 });
    const now = new Date();
    const effective = assessment.effectiveQuestions();
    const total = effective.length;
    const split = usesAiSplit(assessment.typeOfInterview);
    const part = (p) => (p && p.score != null ? `${p.score}/${p.maxScore}` : "");

    const header = [
      "Candidate ID", "Name", "Email", "Mode", "Score", "Max score", "Aptitude score", "Score without AI", "Score with AI",
      "Started at", "Submitted at", "Time taken", "Submission status", "Questions answered",
      "AI questions asked", "AI tokens used",
    ];
    const lines = [header.map(csvCell).join(",")];
    for (const a of attempts) {
      const breakdown = splitBreakdown(a, effective, assessment.typeOfInterview);
      lines.push(
        [
          a.candidate?._id ?? "",
          a.candidate?.name ?? "(deleted user)",
          a.candidate?.email ?? "",
          assessment.typeOfInterview,
          totalScore(a),
          maxScoreFor(effective),
          split ? part(breakdown?.aptitude) : "n/a",
          split ? part(breakdown?.noAi) : "n/a",
          split ? part(breakdown?.ai) : "n/a",
          a.startedAt?.toISOString() ?? "",
          a.submittedAt?.toISOString() ?? "",
          formatDuration(a.startedAt, a.submittedAt),
          { complete: "Submitted", in_progress: "In progress", expired: "Time expired" }[attemptStatus(a, now)],
          `${a.answers.length}/${total}`,
          a.helperMessages.filter((m) => m.role === "candidate").length,
          a.aiTokensUsed ?? 0,
        ]
          .map(csvCell)
          .join(",")
      );
    }

    res.set({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="results-${assessment.token ?? assessment._id}.csv"`,
      "Cache-Control": "no-store",
    });
    res.send("\uFEFF" + lines.join("\r\n") + "\r\n"); // BOM so Excel reads UTF-8 names correctly
  } catch (err) {
    next(err);
  }
};


function sendCsv(res, name, header, rows) {
  const lines = [header.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))];
  res.set({
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${name}.csv"`,
    "Cache-Control": "no-store",
  });
  res.send("\uFEFF" + lines.join("\r\n") + "\r\n");
}

// GET /api/assessments/:id/ai-interactions.csv  and  /coding.csv
// Separate exports: every Helper exchange, and every answer submitted as code with how it ran.
const exportFor = (build, suffix, header, toRow) => async (req, res, next) => {
  try {
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Assessment not found" });
    const questions = assessment.effectiveQuestions();
    const attempts = await Attempt.find({ assessment: assessment._id }).populate("candidate", "name").sort({ createdAt: 1 });
    const rows = attempts.flatMap((a) => build(a, questions).map((r) => toRow(a, r)));
    sendCsv(res, `${suffix}-${assessment.token ?? assessment._id}`, header, rows);
  } catch (err) {
    next(err);
  }
};

exports.downloadAiInteractionsCsv = exportFor(
  aiInteractionRows, "ai-interactions",
  ["Candidate ID", "Question ID", "Question #", "Prompt", "AI response", "Timestamp", "Interaction number"],
  (a, r) => [a.candidate?._id ?? "", r.questionId, r.question, r.prompt, r.response, r.timestamp, r.interaction]
);

exports.downloadCodingCsv = exportFor(
  codingRows, "coding",
  ["Candidate ID", "Question ID", "Question #", "Final code", "Language", "Test results", "Last run output", "Runs", "Execution time (ms)"],
  (a, r) => [a.candidate?._id ?? "", r.questionId, r.question, r.code, r.language, r.testResults, r.output, r.runs, r.executionMs]
);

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
    const proctorEvents = (await ProctorEvent.find({ attempt: attempt._id, type: { $ne: "window_focus" } }).sort({ at: 1 }).limit(1000)).map((e) => ({
      type: e.type,
      at: e.at,
      userId: String(e.user),
      details: e.details || null,
      meta: e.meta?.pastedLength != null ? e.meta : null,
    }));
    res.json({
      proctorEvents,
      sessions: (await loadSessionsByAttempt([attempt]))[String(attempt._id)] ?? [],
      profile: candidate?.profile ? candidate.profileToPublic({ resumeUrl }) : null,
      attempt: {
        id: attempt._id,
        email: attempt.candidate?.email ?? "(deleted user)",
        name: attempt.candidate?.name,
        status: attemptStatus(attempt),
        answered: attempt.answers.length,
        total: questions.length,
        score: totalScore(attempt),
        maxScore: maxScoreFor(questions),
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
          section: usesAiSplit(assessment.typeOfInterview) ? sectionOf(questions, i) : null,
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
          maxScore: isMultipleChoice ? 1 : 5,
          trapClaim: q.trapClaim ?? null,
          skipped: attempt.skippedStages.includes(i),
          // Coding stages: how the final submission did against the test cases (verdicts only, no hidden data).
          // Recruiter-only, but the test cases themselves are shown only as counts and verdicts.
          coding: q.coding
            ? {
                hiddenCount: q.coding.testCases.filter((t) => !t.sample).length,
                sampleCount: q.coding.testCases.filter((t) => t.sample).length,
                result: attempt.testResults.find((r) => r.stage === i) ?? null,
              }
            : null,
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

// ---------- live dashboard / student monitoring ----------

// Sign-ins of each attempt's candidate that overlap the attempt (login before it ended, logout after it began).
// An open session has no logout yet: for those, `loggedOutAt` is null and `lastSeenAt` is the live user's last activity.
async function loadSessionsByAttempt(attempts) {
  const ids = [...new Set(attempts.map((a) => String(a.candidate?._id ?? a.candidate)).filter(Boolean))];
  const logs = await SessionLog.find({ user: { $in: ids } }).sort({ loggedInAt: 1 }).lean();
  const byUser = {};
  for (const l of logs) (byUser[String(l.user)] ||= []).push(l);
  return Object.fromEntries(
    attempts.map((a) => {
      const end = new Date(a.submittedAt ?? a.expiresAt).getTime();
      const start = new Date(a.startedAt).getTime();
      const mine = (byUser[String(a.candidate?._id ?? a.candidate)] ?? []).filter(
        (l) => new Date(l.loggedInAt).getTime() <= end && (!l.loggedOutAt || new Date(l.loggedOutAt).getTime() >= start)
      );
      return [String(a._id), mine.map((l) => ({ loggedInAt: l.loggedInAt, loggedOutAt: l.loggedOutAt ?? null, endedBy: l.endedBy ?? null }))];
    })
  );
}

const MONITOR_STATUSES = ["attempting", "disconnected", "submitted", "time_up"];
const MONITOR_PAGE = 50;

// One row per candidate who has entered this assessment. Status is derived (never stored):
// submitted > time_up (clock ran out, not yet finalized) > attempting (session seen recently) > disconnected.
async function loadStudentRows(assessment) {
  const total = assessment.effectiveQuestions().length;
  const attempts = await Attempt.find({ assessment: assessment._id })
    .select("candidate startedAt expiresAt submittedAt answers aiUsedStages")
    .populate("candidate", "name email session")
    .lean();
  const flagCounts = Object.fromEntries(
    (
      await ProctorEvent.aggregate([
        { $match: { attempt: { $in: attempts.map((a) => a._id) }, type: { $ne: "window_focus" } } },
        { $group: { _id: "$attempt", n: { $sum: 1 } } },
      ])
    ).map((r) => [String(r._id), r.n])
  );
  const sessions = await loadSessionsByAttempt(attempts);
  const now = Date.now();
  return attempts.map((a) => {
    const logs = sessions[String(a._id)] ?? [];
    const lastSeen = a.candidate?.session?.lastSeenAt ? new Date(a.candidate.session.lastSeenAt).getTime() : 0;
    const online = now - lastSeen < SESSION_IDLE_MS;
    const status = a.submittedAt ? "submitted" : now > new Date(a.expiresAt).getTime() ? "time_up" : online ? "attempting" : "disconnected";
    return {
      attemptId: String(a._id),
      candidateId: String(a.candidate?._id ?? ""),
      name: a.candidate?.name ?? "(deleted user)",
      email: a.candidate?.email ?? "",
      loggedInAt: logs[0]?.loggedInAt ?? a.candidate?.session?.loggedInAt ?? null,
      loggedOutAt: logs.length ? (logs.at(-1).loggedOutAt ?? null) : null,
      sessions: logs,
      lastSeenAt: lastSeen ? new Date(lastSeen) : null,
      startedAt: a.startedAt,
      submittedAt: a.submittedAt ?? null,
      status,
      online,
      answered: a.answers.length,
      total,
      aiQuestionsUsed: a.aiUsedStages.length,
      flags: flagCounts[String(a._id)] ?? 0,
    };
  });
}

// GET /api/assessments/:id/dashboard
// Live counts. `registered` / `notStarted` are null until a candidate roster exists to count against.
exports.getDashboard = async (req, res, next) => {
  try {
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Assessment not found" });
    const rows = await loadStudentRows(assessment);
    const count = (status) => rows.filter((r) => r.status === status).length;
    res.json({
      assessment: assessment.toPublic(),
      counts: {
        registered: null,
        notStarted: null,
        joined: rows.length,
        online: rows.filter((r) => r.online).length,
        attempting: count("attempting"),
        disconnected: count("disconnected"),
        submitted: count("submitted"),
        timeUp: count("time_up"),
        aiUsers: rows.filter((r) => r.aiQuestionsUsed > 0).length,
        flaggedStudents: rows.filter((r) => r.flags > 0).length,
        totalFlags: rows.reduce((s, r) => s + r.flags, 0),
      },
      generatedAt: new Date(),
    });
  } catch (err) {
    next(err);
  }
};


// GET /api/assessments/:id/comparison   (id = an assessment id, or "all" for every AI-split assessment of this recruiter)
// The main experiment: No-AI section vs AI section across candidates. Attempts that never answered anything are left out.
exports.getComparison = async (req, res, next) => {
  try {
    let assessments;
    if (req.params.id === "all") {
      assessments = await Assessment.find({ recruiter: req.user._id, typeOfInterview: { $in: ["SDE", "Non-SDE"] } }).populate("questionSequence", "name questions");
    } else {
      const one = await findOwned(req);
      if (!one) return res.status(404).json({ error: "Assessment not found" });
      assessments = usesAiSplit(one.typeOfInterview) ? [one] : [];
      if (!assessments.length) return res.status(400).json({ error: "This assessment type has no AI / No-AI split to compare" });
    }
    const items = [];
    for (const a of assessments) {
      const questions = a.effectiveQuestions();
      const attempts = await Attempt.find({ assessment: a._id, "answers.0": { $exists: true } }).lean();
      for (const attempt of attempts) items.push({ attempt, questions });
    }
    res.json({ scope: req.params.id === "all" ? "all" : "assessment", assessments: assessments.length, ...compare(items), generatedAt: new Date() });
  } catch (err) {
    next(err);
  }
};

// GET /api/assessments/:id/students?q=&status=&flagged=1&page=1
// Search by name, email or candidate ID (full or the last characters shown in the UI).
exports.listStudents = async (req, res, next) => {
  try {
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Assessment not found" });
    const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase().slice(0, 100) : "";
    const status = MONITOR_STATUSES.includes(req.query.status) ? req.query.status : null;
    const flaggedOnly = req.query.flagged === "1";
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);

    let rows = await loadStudentRows(assessment);
    if (q) rows = rows.filter((r) => [r.name, r.email, r.candidateId].some((v) => v.toLowerCase().includes(q)));
    if (status) rows = rows.filter((r) => r.status === status);
    if (flaggedOnly) rows = rows.filter((r) => r.flags > 0);
    rows.sort((a, b) => b.flags - a.flags || new Date(b.startedAt) - new Date(a.startedAt));

    const pages = Math.max(1, Math.ceil(rows.length / MONITOR_PAGE));
    res.json({
      students: rows.slice((page - 1) * MONITOR_PAGE, page * MONITOR_PAGE),
      total: rows.length,
      page,
      pages,
    });
  } catch (err) {
    next(err);
  }
};

exports._csv = { csvCell };
exports._internals = { generateToken, attemptStatus };
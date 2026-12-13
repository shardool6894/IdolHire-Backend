const Attempt = require("../models/attempt");
const ProctorEvent = require("../models/proctorEvent");
const SessionLog = require("../models/sessionLog");
const User = require("../models/user");
const { SESSION_IDLE_MS } = require("../middleware/auth");
const { compare } = require("./comparison");
const { maxScoreFor, sectionOf, usesAiSplit, isAiAllowed } = require("../config/interviewTypes");

const MONITOR_STATUSES = ["attempting", "disconnected", "submitted", "time_up"];
const MONITOR_PAGE = 50;

const totalScore = (attempt) =>
  attempt.evaluations.length ? attempt.evaluations.reduce((sum, e) => sum + e.score, 0) : null;

function attemptStatus(attempt, now = new Date()) {
  if (attempt.submittedAt) return "complete";
  return now > attempt.expiresAt ? "expired" : "in_progress";
}

function splitBreakdown(attempt, questions, typeOfInterview) {
  if (!usesAiSplit(typeOfInterview)) return null;

  const answeredCount = attempt.answered ?? attempt.answers.length; // summaries carry the count instead of the answers
  const part = (section) => {
    const idx = questions.map((_, i) => i).filter((i) => sectionOf(questions, i) === section);
    const evals = attempt.evaluations.filter((e) => idx.includes(e.stage));
    return {
      total: idx.length,
      answered: idx.filter((i) => i < answeredCount).length,
      score: evals.length ? evals.reduce((s, e) => s + e.score, 0) : null,
      maxScore: maxScoreFor(idx.map((i) => questions[i])),
      aiQuestionsUsed: idx.filter((i) => attempt.aiUsedStages.includes(i)).length,
    };
  };

  return { aptitude: part("aptitude"), noAi: part("no-ai"), ai: part("ai") };
}

// Hard ceilings so one huge assessment can't pull the whole collection into memory.
const MAX_ATTEMPTS = 5000;
const MAX_SESSION_LOGS = 20000;

// Attempts for an assessment WITHOUT their answers: the database counts them ($size) and sends back a number.
// Answers can be thousands of characters each, so loading them just to count them moved hundreds of MB for 5,000
// attempts. Each row carries `answered` and `aiUsed` counts, plus the candidate document (null if deleted).
async function loadAttemptSummaries(assessmentId, { extra = {}, userFields, sort, skip = 0, limit = MAX_ATTEMPTS } = {}) {
  const pipeline = [{ $match: { assessment: assessmentId } }];
  if (sort) pipeline.push({ $sort: sort });
  if (skip) pipeline.push({ $skip: skip });
  pipeline.push(
    { $limit: Math.min(limit, MAX_ATTEMPTS) },
    {
      $project: {
        candidate: 1, startedAt: 1, expiresAt: 1, submittedAt: 1,
        answered: { $size: { $ifNull: ["$answers", []] } },
        aiUsed: { $size: { $ifNull: ["$aiUsedStages", []] } },
        ...extra,
      },
    }
  );
  const attempts = await Attempt.aggregate(pipeline, { allowDiskUse: true });
  const ids = [...new Set(attempts.map((a) => String(a.candidate)))];
  const users = ids.length ? await User.find({ _id: { $in: ids } }).select(userFields).lean() : [];
  const byId = new Map(users.map((u) => [String(u._id), u]));
  for (const a of attempts) a.candidate = byId.get(String(a.candidate)) ?? null;
  return attempts;
}

async function aggregateFlagCounts(attempts) {
  if (!attempts.length) return {};
  const rows = await ProctorEvent.aggregate([
    { $match: { attempt: { $in: attempts.map((a) => a._id) }, type: { $ne: "window_focus" } } },
    { $group: { _id: "$attempt", n: { $sum: 1 } } },
  ]);
  return Object.fromEntries(rows.map((r) => [String(r._id), r.n]));
}

async function loadSessionsByAttempt(attempts) {
  const ids = [...new Set(attempts.map((a) => String(a.candidate?._id ?? a.candidate)).filter(Boolean))];
  if (!ids.length) return {};

  const logs = await SessionLog.find({ user: { $in: ids } })
    .select("user loggedInAt loggedOutAt endedBy")
    .sort({ loggedInAt: -1 })
    .limit(MAX_SESSION_LOGS)
    .lean();
  logs.reverse(); // newest MAX_SESSION_LOGS, oldest first
  const byUser = {};
  for (const l of logs) (byUser[String(l.user)] ||= []).push(l);

  return Object.fromEntries(
    attempts.map((a) => {
      const end = new Date(a.submittedAt ?? a.expiresAt).getTime();
      const start = new Date(a.startedAt).getTime();
      const mine = (byUser[String(a.candidate?._id ?? a.candidate)] ?? []).filter(
        (l) => new Date(l.loggedInAt).getTime() <= end && (!l.loggedOutAt || new Date(l.loggedOutAt).getTime() >= start)
      );
      return [
        String(a._id),
        mine.map((l) => ({ loggedInAt: l.loggedInAt, loggedOutAt: l.loggedOutAt ?? null, endedBy: l.endedBy ?? null })),
      ];
    })
  );
}

// The dashboard polls /dashboard and /students together every few seconds from every open tab, and both need
// the same rows. One shared result (and one in-flight load) serves all of them.
//  - Fresh for ROWS_TTL_MS: served as is.
//  - Older but under ROWS_STALE_MS: served immediately while ONE background reload refreshes it, so a poll never
//    waits for the database (the UI refreshes every 10 s, so 5-35 s old data still feels live).
//  - Older than that, or never loaded: wait for the load.
// A failed load is never kept.
const ROWS_TTL_MS = 5000;
const ROWS_STALE_MS = 30000;
const rowsCache = new Map(); // assessmentId -> { at, promise, rows, refreshing }

function startLoad(key, assessment, previous) {
  const entry = { at: Date.now(), promise: null, rows: null, refreshing: false };
  entry.promise = computeStudentRows(assessment).then((rows) => {
    entry.rows = rows;
    return rows;
  });
  rowsCache.set(key, entry);
  entry.promise.catch(() => {
    // Drop the failure; if we were refreshing, keep serving the previous (stale) entry until it ages out.
    if (rowsCache.get(key) !== entry) return;
    if (previous?.rows) rowsCache.set(key, { ...previous, refreshing: false });
    else rowsCache.delete(key);
  });
  // Free the rows once they are too stale to serve. unref() so this timer never keeps the process alive.
  setTimeout(() => rowsCache.get(key) === entry && rowsCache.delete(key), ROWS_STALE_MS).unref();
  return entry;
}

function loadStudentRows(assessment) {
  const key = String(assessment._id);
  const hit = rowsCache.get(key);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit && age < ROWS_TTL_MS) return hit.promise;
  if (hit?.rows && age < ROWS_STALE_MS) {
    if (!hit.refreshing) {
      hit.refreshing = true;
      startLoad(key, assessment, hit);
    }
    return Promise.resolve(hit.rows);
  }
  return startLoad(key, assessment, null).promise;
}

// Counts and the default ordering depend only on the rows, so compute them once per load, not once per request.
const derived = new WeakMap(); // rows array -> { counts, sorted }
function derive(rows) {
  let d = derived.get(rows);
  if (!d) {
    const count = (status) => rows.filter((r) => r.status === status).length;
    d = {
      counts: {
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
      sorted: [...rows].sort((a, b) => b.flags - a.flags || new Date(b.startedAt) - new Date(a.startedAt)),
      generatedAt: new Date(),
    };
    derived.set(rows, d);
  }
  return d;
}

async function computeStudentRows(assessment) {
  const total = assessment.effectiveQuestions().length;
  const attempts = await loadAttemptSummaries(assessment._id, { userFields: "name email session" });

  const [flagCounts, sessions] = await Promise.all([
    aggregateFlagCounts(attempts),
    loadSessionsByAttempt(attempts),
  ]);

  const now = Date.now();
  return attempts.map((a) => {
    const logs = sessions[String(a._id)] ?? [];
    const lastSeen = a.candidate?.session?.lastSeenAt ? new Date(a.candidate.session.lastSeenAt).getTime() : 0;
    const online = now - lastSeen < SESSION_IDLE_MS;
    const status = a.submittedAt
      ? "submitted"
      : now > new Date(a.expiresAt).getTime()
      ? "time_up"
      : online
      ? "attempting"
      : "disconnected";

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
      answered: a.answered,
      total,
      aiQuestionsUsed: a.aiUsed,
      flags: flagCounts[String(a._id)] ?? 0,
    };
  });
}

// One page of results, newest first. Only the attempts on the page are read (the {assessment, createdAt} index
// serves the sort), so the cost does not grow with the number of candidates.
async function getAssessmentResults(assessment, { skip = 0, limit = 50, page = 1 } = {}) {
  const [attempts, totalAttempts] = await Promise.all([
    loadAttemptSummaries(assessment._id, {
      extra: { evaluations: 1, aiUsedStages: 1, createdAt: 1 },
      userFields: "email name profile.headline profile.location profile.resume.filename",
      sort: { createdAt: -1, _id: -1 },
      skip,
      limit,
    }),
    Attempt.countDocuments({ assessment: assessment._id }),
  ]);

  const flagCounts = await aggregateFlagCounts(attempts);
  const now = new Date();
  const effective = assessment.effectiveQuestions();
  const total = effective.length;

  return {
    assessment: assessment.toPublic(),
    total: totalAttempts,
    page,
    pages: Math.max(1, Math.ceil(totalAttempts / limit)),
    results: attempts.map((a) => ({
      id: a._id,
      email: a.candidate?.email ?? "(deleted user)",
      name: a.candidate?.name,
      headline: a.candidate?.profile?.headline || null,
      location: a.candidate?.profile?.location || null,
      hasResume: !!a.candidate?.profile?.resume?.filename,
      status: attemptStatus(a, now),
      answered: a.answered,
      total,
      score: totalScore(a),
      maxScore: maxScoreFor(effective),
      breakdown: splitBreakdown(a, effective, assessment.typeOfInterview),
      startedAt: a.startedAt,
      submittedAt: a.submittedAt,
      flagCount: flagCounts[String(a._id)] ?? 0,
    })),
  };
}

async function getAttemptDetail(assessment, attemptId, resumeUrl) {
  const attempt = await Attempt.findOne({ _id: attemptId, assessment: assessment._id }).populate(
    "candidate",
    "email name profile"
  );
  if (!attempt) return null;

  const [rawEvents, sessionsByAttempt] = await Promise.all([
    ProctorEvent.find({ attempt: attempt._id, type: { $ne: "window_focus" } }).sort({ at: 1 }).limit(1000),
    loadSessionsByAttempt([attempt]),
  ]);

  const proctorEvents = rawEvents.map((e) => ({
    type: e.type,
    at: e.at,
    userId: String(e.user),
    details: e.details || null,
    meta: e.meta?.pastedLength != null ? e.meta : null,
  }));

  const candidate = attempt.candidate;
  const questions = assessment.questionsFor(attempt); // follow-ups filled in with what the AI asked this candidate

  return {
    proctorEvents,
    sessions: sessionsByAttempt[String(attempt._id)] ?? [],
    profile: candidate?.profile ? candidate.profileToPublic({ resumeUrl }) : null,
    attempt: {
      id: attempt._id,
      email: candidate?.email ?? "(deleted user)",
      name: candidate?.name,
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
    responses: questions.map((q, i) => {
      const evaluation = attempt.evaluations.find((e) => e.stage === i);
      const isMcq = Array.isArray(q.options) && q.options.length > 0;
      const raw = attempt.answers[i];
      const pickedIndex = isMcq && raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : null;

      return {
        aiAllowed: isAiAllowed(q, assessment.typeOfInterview),
        section: usesAiSplit(assessment.typeOfInterview) ? sectionOf(questions, i) : null,
        aiUsed: attempt.aiUsedStages.includes(i),
        custom: q.custom === true,
        // AI follow-up: which main question it follows, how hard the AI judged it should be, why it asked, and what
        // in the candidate's earlier answer it was based on. null on ordinary questions.
        followUp: q.followUp
          ? {
              of: q.followUpOf + 1,
              number: q.followUpNumber,
              of_total: q.followUpTotal,
              difficulty: q.difficulty ?? null,
              reason: q.reason ?? null,
              basis: q.basis ?? null,
              fallback: q.fallback === true,
              notAsked: q.notAsked === true,
              asked: Boolean(q.prompt),
            }
          : null,
        followUpOf: Number.isInteger(q.followUpOf) ? q.followUpOf + 1 : null, // main question number this follow-up belongs to
        prompt: q.prompt ?? null,
        guidance: q.guidance ?? null,
        axis: q.axis ?? null,
        options: q.options ?? null,
        correctIndex: isMcq ? (q.correctIndex ?? null) : null,
        pickedIndex,
        autoGraded: isMcq,
        maxScore: isMcq ? 1 : 5,
        trapClaim: q.trapClaim ?? null,
        skipped: attempt.skippedStages.includes(i),
        coding: q.coding
          ? {
              hiddenCount: q.coding.testCases.filter((t) => !t.sample).length,
              sampleCount: q.coding.testCases.filter((t) => t.sample).length,
              result: attempt.testResults.find((r) => r.stage === i) ?? null,
            }
          : null,
        answer: attempt.skippedStages.includes(i)
          ? null
          : isMcq && pickedIndex !== null
          ? `${String.fromCharCode(65 + pickedIndex)}. ${q.options[pickedIndex] ?? ""}`
          : (raw ?? null),
        score: evaluation?.score ?? null,
        rationale: evaluation?.rationale ?? null,
        helper: attempt.helperMessages
          .filter((m) => m.stage === i)
          .map((m) => ({ role: m.role, content: m.content })),
      };
    }),
  };
}

async function getDashboardData(assessment) {
  const { counts, generatedAt } = derive(await loadStudentRows(assessment));
  return { assessment: assessment.toPublic(), counts: { registered: null, notStarted: null, ...counts }, generatedAt };
}

async function getComparisonData(assessments, scope) {
  const questionsById = new Map(assessments.map((a) => [String(a._id), a.effectiveQuestions()]));
  const attempts = await Attempt.find({
    assessment: { $in: assessments.map((a) => a._id) },
    "answers.0": { $exists: true },
  })
    // Only what compare() reads: codeRuns and testResults can be hundreds of KB per attempt.
    .select("assessment startedAt answers answeredAt evaluations aiUsedStages helperMessages aiTokensUsed")
    .limit(MAX_ATTEMPTS * 5)
    .lean();

  const items = attempts.map((attempt) => ({
    attempt,
    questions: questionsById.get(String(attempt.assessment)),
  }));

  return {
    scope,
    assessments: assessments.length,
    ...compare(items),
    generatedAt: new Date(),
  };
}

async function listPaginatedStudents(assessment, query) {
  const q = typeof query.q === "string" ? query.q.trim().toLowerCase().slice(0, 100) : "";
  const status = MONITOR_STATUSES.includes(query.status) ? query.status : null;
  const flaggedOnly = query.flagged === "1";
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);

  let rows = derive(await loadStudentRows(assessment)).sorted; // already ordered; filter() below never mutates it
  if (q) rows = rows.filter((r) => [r.name, r.email, r.candidateId].some((v) => v.toLowerCase().includes(q)));
  if (status) rows = rows.filter((r) => r.status === status);
  if (flaggedOnly) rows = rows.filter((r) => r.flags > 0);

  const pages = Math.max(1, Math.ceil(rows.length / MONITOR_PAGE));
  return {
    students: rows.slice((page - 1) * MONITOR_PAGE, page * MONITOR_PAGE),
    total: rows.length,
    page,
    pages,
  };
}

module.exports = {
  totalScore,
  attemptStatus,
  splitBreakdown,
  getAssessmentResults,
  getAttemptDetail,
  getDashboardData,
  getComparisonData,
  listPaginatedStudents,
  _cacheSize: () => rowsCache.size, // for tests
};
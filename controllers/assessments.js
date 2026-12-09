const Assessment = require("../models/assessment");
const Attempt = require("../models/attempt");
const QuestionSequence = require("../models/questionSequence");
const { invalidateAssessment } = require("../services/assessmentCache");
const { onInvalidate } = require("../services/cacheBus");
const User = require("../models/user");
const { sendResume, apiUrl } = require("../services/resume");
const { loadResume } = require("../services/resumeStore");
const { aiInteractionRows, codingRows } = require("../services/exports");
const { usesAiSplit } = require("../config/interviewTypes");
const assessmentService = require("../services/assessmentService");
const analyticsService = require("../services/assessmentAnalyticsService");
const csvService = require("../services/assessmentCsvService");
const { HttpError } = require("../middleware/errorHandler");

const { OBJECT_ID_RE } = assessmentService;
const { parsePaging } = require("../middleware/validate");

const MAX_COMPARED_ASSESSMENTS = 100;

// The polling endpoints (/dashboard, /students) re-check ownership on every poll from every open tab. The assessment
// (with its question sequence) barely changes, so keep it for a few seconds instead of two DB round trips per poll.
// Only the polling handlers use this; anything that edits or exports uses findOwned. Ownership is part of the key.
const OWNED_TTL_MS = 10000;
const MAX_OWNED_CACHED = 500;
const ownedCache = new Map(); // `${assessmentId}:${recruiterId}` -> { at, promise }

function dropOwned(assessmentId) {
  for (const k of ownedCache.keys()) if (k.startsWith(`${assessmentId}:`)) ownedCache.delete(k);
}

onInvalidate("assessment", dropOwned); // another API instance changed this assessment

async function findOwnedCached(req) {
  const id = req.params.id;
  if (!OBJECT_ID_RE.test(id)) return null;
  const key = `${id}:${req.user._id}`;
  let entry = ownedCache.get(key);
  if (!entry || Date.now() - entry.at >= OWNED_TTL_MS) {
    if (ownedCache.size >= MAX_OWNED_CACHED) ownedCache.delete(ownedCache.keys().next().value);
    entry = { at: Date.now(), promise: loadOwned(id, req.user._id) };
    ownedCache.set(key, entry);
    // Not found or failed: do not keep it.
    entry.promise.then((a) => a || ownedCache.get(key) !== entry || ownedCache.delete(key), () => ownedCache.get(key) === entry && ownedCache.delete(key));
  }
  return entry.promise;
}

// The cached document is shared by every poll, so the polling handlers must only read it (toPublic, effectiveQuestions).
async function loadOwned(id, recruiterId) {
  const raw = await Assessment.findOne({ _id: id, recruiter: recruiterId }).populate("questionSequence", "name questions").lean().exec();
  if (!raw) return null;
  const { questionSequence, ...rest } = raw;
  const doc = Assessment.hydrate(rest);
  doc.questionSequence = QuestionSequence.hydrate(questionSequence); // assigning a document marks the path as populated
  return doc;
}

async function findOwned(req) {
  if (!OBJECT_ID_RE.test(req.params.id)) return null;
  return Assessment.findOne({ _id: req.params.id, recruiter: req.user._id }).populate(
    "questionSequence",
    "name questions"
  );
}

// ---------- question sequences & assessments ----------

exports.listQuestionSequences = async (req, res, next) => {
  const sequences = await assessmentService.listSequencesForType(req.query.typeOfInterview);
  res.set("Cache-Control", "private, max-age=30");
  res.json({ sequences });
};

exports.createAssessment = async (req, res, next) => {
  const assessment = await assessmentService.createAssessment(req.user._id, req.body);
  res.status(201).json({ assessment });
};

exports.draftFollowUps = async (req, res) => {
  res.json(await assessmentService.draftFollowUps(req.body ?? {}));
};

exports.listAssessments = async (req, res, next) => {
  const { limit, skip } = parsePaging(req.query, { defaultLimit: 200, maxLimit: 500 });
  const assessments = await Assessment.find({ recruiter: req.user._id })
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
    .populate("questionSequence", "name");
  res.json({ assessments: assessments.map((a) => a.toPublic()) });
};

exports.updateAssessmentStatus = async (req, res, next) => {
  const assessment = await findOwned(req);
  if (!assessment) throw new HttpError(404, "Assessment not found");

  const updated = await assessmentService.updateAssessment(assessment, req.body);
  dropOwned(req.params.id); // the dashboard must show the change on its next poll
  invalidateAssessment(req.params.id); // candidates must see the new status/schedule soon
  res.json({ assessment: updated });
};

// ---------- results, exports & resumes ----------

exports.getResults = async (req, res, next) => {
  const assessment = await findOwned(req);
  if (!assessment) throw new HttpError(404, "Assessment not found");
  const { limit, skip, page } = parsePaging(req.query, { defaultLimit: 50, maxLimit: 200 });
  res.json(await analyticsService.getAssessmentResults(assessment, { limit, skip, page }));
};

exports.downloadResultsCsv = async (req, res, next) => {
  const assessment = await findOwned(req);
  if (!assessment) throw new HttpError(404, "Assessment not found");
  await csvService.sendResultsCsv(res, assessment);
};

const exportHandler = (config) => async (req, res, next) => {
  const assessment = await findOwned(req);
  if (!assessment) throw new HttpError(404, "Assessment not found");
  await csvService.sendAttemptExportCsv(res, assessment, config);
};

exports.downloadAiInteractionsCsv = exportHandler({
  buildRows: aiInteractionRows,
  suffix: "ai-interactions",
  header: ["Candidate ID", "Question ID", "Question #", "Prompt", "AI response", "Timestamp", "Interaction number"],
  mapRow: (a, r) => [a.candidate?._id ?? "", r.questionId, r.question, r.prompt, r.response, r.timestamp, r.interaction],
});

exports.downloadCodingCsv = exportHandler({
  buildRows: codingRows,
  withRuns: true,
  suffix: "coding",
  header: ["Candidate ID", "Question ID", "Question #", "Final code", "Language", "Test results", "Last run output", "Runs", "Execution time (ms)"],
  mapRow: (a, r) => [a.candidate?._id ?? "", r.questionId, r.question, r.code, r.language, r.testResults, r.output, r.runs, r.executionMs],
});

exports.getAttemptDetail = async (req, res, next) => {
  if (!OBJECT_ID_RE.test(req.params.attemptId)) {
    throw new HttpError(404, "Attempt not found");
  }
  const assessment = await findOwned(req);
  if (!assessment) throw new HttpError(404, "Attempt not found");

  const resumeUrl = apiUrl(req, `/api/assessments/${assessment._id}/results/${req.params.attemptId}/resume`);
  const detail = await analyticsService.getAttemptDetail(assessment, req.params.attemptId, resumeUrl);
  if (!detail) throw new HttpError(404, "Attempt not found");

  res.json(detail);
};

exports.getCandidateResume = async (req, res, next) => {
  if (!OBJECT_ID_RE.test(req.params.attemptId)) {
    throw new HttpError(404, "Resume not found");
  }
  const assessment = await findOwned(req);
  if (!assessment) throw new HttpError(404, "Resume not found");

  const attempt = await Attempt.findOne({ _id: req.params.attemptId, assessment: assessment._id }).select("candidate");
  if (!attempt) throw new HttpError(404, "Resume not found");

  const resume = await loadResume(attempt.candidate);
  if (!resume) throw new HttpError(404, "Resume not found");

  sendResume(res, resume);
};

// ---------- live dashboard & comparisons ----------

exports.getDashboard = async (req, res, next) => {
  const assessment = await findOwnedCached(req);
  if (!assessment) throw new HttpError(404, "Assessment not found");
  const data = await analyticsService.getDashboardData(assessment);
  res.json(data);
};

exports.getComparison = async (req, res, next) => {
  const isAll = req.params.id === "all";
  let assessments;

  if (isAll) {
    assessments = await Assessment.find({
      recruiter: req.user._id,
      typeOfInterview: { $in: ["SDE", "Non-SDE"] },
    })
      .sort({ createdAt: -1 })
      .limit(MAX_COMPARED_ASSESSMENTS)
      .populate("questionSequence", "name questions");
  } else {
    const one = await findOwned(req);
    if (!one) throw new HttpError(404, "Assessment not found");
    if (!usesAiSplit(one.typeOfInterview)) {
      throw new HttpError(400, "This assessment type has no AI / No-AI split to compare");
    }
    assessments = [one];
  }

  res.json(await analyticsService.getComparisonData(assessments, isAll ? "all" : "assessment"));
};

exports.listStudents = async (req, res, next) => {
  const assessment = await findOwnedCached(req);
  if (!assessment) throw new HttpError(404, "Assessment not found");
  const data = await analyticsService.listPaginatedStudents(assessment, req.query);
  res.json(data);
};

exports._csv = { csvCell: csvService.csvCell };
exports._internals = {
  generateToken: assessmentService.generateToken,
  attemptStatus: analyticsService.attemptStatus,
};
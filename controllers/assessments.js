const Assessment = require("../models/assessment");
const Attempt = require("../models/attempt");
const User = require("../models/user");
const { sendResume, apiUrl } = require("../services/resume");
const { aiInteractionRows, codingRows } = require("../services/exports");
const { usesAiSplit } = require("../config/interviewTypes");
const assessmentService = require("../services/assessmentService");
const analyticsService = require("../services/assessmentAnalyticsService");
const csvService = require("../services/assessmentCsvService");

const { OBJECT_ID_RE } = assessmentService;

async function findOwned(req) {
  if (!OBJECT_ID_RE.test(req.params.id)) return null;
  return Assessment.findOne({ _id: req.params.id, recruiter: req.user._id }).populate(
    "questionSequence",
    "name questions"
  );
}

// ---------- question sequences & assessments ----------

exports.listQuestionSequences = async (req, res, next) => {
  try {
    const result = await assessmentService.listSequencesForType(req.query.typeOfInterview);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json({ sequences: result.data });
  } catch (err) {
    next(err);
  }
};

exports.createAssessment = async (req, res, next) => {
  try {
    const result = await assessmentService.createAssessment(req.user._id, req.body);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.status(result.status).json({ assessment: result.data });
  } catch (err) {
    next(err);
  }
};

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

exports.updateAssessmentStatus = async (req, res, next) => {
  try {
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Assessment not found" });

    const result = await assessmentService.updateAssessment(assessment, req.body);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json({ assessment: result.data });
  } catch (err) {
    next(err);
  }
};

// ---------- results, exports & resumes ----------

exports.getResults = async (req, res, next) => {
  try {
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Assessment not found" });
    res.json(await analyticsService.getAssessmentResults(assessment));
  } catch (err) {
    next(err);
  }
};

exports.downloadResultsCsv = async (req, res, next) => {
  try {
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Assessment not found" });
    await csvService.sendResultsCsv(res, assessment);
  } catch (err) {
    next(err);
  }
};

const exportHandler = (config) => async (req, res, next) => {
  try {
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Assessment not found" });
    await csvService.sendAttemptExportCsv(res, assessment, config);
  } catch (err) {
    next(err);
  }
};

exports.downloadAiInteractionsCsv = exportHandler({
  buildRows: aiInteractionRows,
  suffix: "ai-interactions",
  header: ["Candidate ID", "Question ID", "Question #", "Prompt", "AI response", "Timestamp", "Interaction number"],
  mapRow: (a, r) => [a.candidate?._id ?? "", r.questionId, r.question, r.prompt, r.response, r.timestamp, r.interaction],
});

exports.downloadCodingCsv = exportHandler({
  buildRows: codingRows,
  suffix: "coding",
  header: ["Candidate ID", "Question ID", "Question #", "Final code", "Language", "Test results", "Last run output", "Runs", "Execution time (ms)"],
  mapRow: (a, r) => [a.candidate?._id ?? "", r.questionId, r.question, r.code, r.language, r.testResults, r.output, r.runs, r.executionMs],
});

exports.getAttemptDetail = async (req, res, next) => {
  try {
    if (!OBJECT_ID_RE.test(req.params.attemptId)) {
      return res.status(404).json({ error: "Attempt not found" });
    }
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Attempt not found" });

    const resumeUrl = apiUrl(req, `/api/assessments/${assessment._id}/results/${req.params.attemptId}/resume`);
    const detail = await analyticsService.getAttemptDetail(assessment, req.params.attemptId, resumeUrl);
    if (!detail) return res.status(404).json({ error: "Attempt not found" });

    res.json(detail);
  } catch (err) {
    next(err);
  }
};

exports.getCandidateResume = async (req, res, next) => {
  try {
    if (!OBJECT_ID_RE.test(req.params.attemptId)) {
      return res.status(404).json({ error: "Resume not found" });
    }
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Resume not found" });

    const attempt = await Attempt.findOne({ _id: req.params.attemptId, assessment: assessment._id }).select("candidate");
    if (!attempt) return res.status(404).json({ error: "Resume not found" });

    const candidate = await User.findById(attempt.candidate).select("+profile.resume.data");
    if (!candidate?.profile?.resume?.data) return res.status(404).json({ error: "Resume not found" });

    sendResume(res, candidate.profile.resume);
  } catch (err) {
    next(err);
  }
};

// ---------- live dashboard & comparisons ----------

exports.getDashboard = async (req, res, next) => {
  try {
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Assessment not found" });
    res.json(await analyticsService.getDashboardData(assessment));
  } catch (err) {
    next(err);
  }
};

exports.getComparison = async (req, res, next) => {
  try {
    const isAll = req.params.id === "all";
    let assessments;

    if (isAll) {
      assessments = await Assessment.find({
        recruiter: req.user._id,
        typeOfInterview: { $in: ["SDE", "Non-SDE"] },
      }).populate("questionSequence", "name questions");
    } else {
      const one = await findOwned(req);
      if (!one) return res.status(404).json({ error: "Assessment not found" });
      if (!usesAiSplit(one.typeOfInterview)) {
        return res.status(400).json({ error: "This assessment type has no AI / No-AI split to compare" });
      }
      assessments = [one];
    }

    res.json(await analyticsService.getComparisonData(assessments, isAll ? "all" : "assessment"));
  } catch (err) {
    next(err);
  }
};

exports.listStudents = async (req, res, next) => {
  try {
    const assessment = await findOwned(req);
    if (!assessment) return res.status(404).json({ error: "Assessment not found" });
    res.json(await analyticsService.listPaginatedStudents(assessment, req.query));
  } catch (err) {
    next(err);
  }
};

exports._csv = { csvCell: csvService.csvCell };
exports._internals = {
  generateToken: assessmentService.generateToken,
  attemptStatus: analyticsService.attemptStatus,
};
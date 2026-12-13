const express = require("express");
const { validateIdParams } = require("../middleware/validate");
const {
  createAssessment,
  listAssessments,
  updateAssessmentStatus,
  getResults, getDashboard, getComparison, downloadAiInteractionsCsv, downloadCodingCsv, listStudents, downloadResultsCsv,
  getAttemptDetail,
  getCandidateResume,
} = require("../controllers/assessments");
const { requireAuthFast: requireAuth, requireRole } = require("../middleware/auth");

const router = express.Router();
validateIdParams(router, "id", "attemptId");

// Everything here is recruiter-only; each handler also checks the assessment belongs to them.
router.use(requireAuth, requireRole("recruiter"));

router.get("/", listAssessments);
// Cross-assessment comparison. A literal path (no :id), so validateIdParams does not reject "all".
router.get("/all/comparison", (req, res, next) => {
  req.params.id = "all";
  return getComparison(req, res, next);
});
router.post("/", createAssessment);
router.patch("/:id", updateAssessmentStatus);
router.get("/:id/dashboard", getDashboard);
router.get("/:id/comparison", getComparison);
router.get("/:id/students", listStudents);
router.get("/:id/results", getResults);
router.get("/:id/results.csv", downloadResultsCsv);
router.get("/:id/ai-interactions.csv", downloadAiInteractionsCsv);
router.get("/:id/coding.csv", downloadCodingCsv);
router.get("/:id/results/:attemptId", getAttemptDetail);
router.get("/:id/results/:attemptId/resume", getCandidateResume);

module.exports = router;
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
const { requireAuth, requireRole } = require("../middleware/auth");

const router = express.Router();
validateIdParams(router, "id", "attemptId");

// Temporary diagnostics (DEBUG_DASHBOARD=1): total time per request, including the login check that runs before the handler.
if (process.env.DEBUG_DASHBOARD === "1") {
  router.use((req, res, next) => {
    const t = Date.now();
    res.on("finish", () => console.log(`[dash] ${req.method} ${req.path.replace(/^\/[a-f0-9]{24}/i, "/:id")} TOTAL ${Date.now() - t} ms (HTTP ${res.statusCode})`));
    next();
  });
}

// Everything here is recruiter-only; each handler also checks the assessment belongs to them.
router.use(requireAuth, requireRole("recruiter"));

router.get("/", listAssessments);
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
const express = require("express");
const { validateIdParams } = require("../middleware/validate");
const multer = require("multer");
const { HttpError } = require("../middleware/errorHandler");
const rateLimit = require("../middleware/rateLimit");
const {
  getProfile,
  updateProfile,
  uploadResume,
  downloadResume,
  deleteResume,
} = require("../controllers/candidates");
const { listInbox, getInboxThread, replyInThread } = require("../controllers/inbox");
const { requireAuth, requireRole } = require("../middleware/auth");
const { MAX_RESUME_BYTES } = require("../services/resume");

const router = express.Router();
validateIdParams(router, "recruiterId");

// Files are held in memory (5 MB max) and checked in the controller before anything is stored.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_RESUME_BYTES, files: 1, fields: 0 },
}).single("resume");

// Turns multer's errors into the same { error } JSON the rest of the API returns.
function receiveResume(req, res, next) {
  upload(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return next(new HttpError(413, "That file is larger than 5 MB"));
    }
    console.warn("Resume upload rejected:", err.message);
    next(new HttpError(400, "Upload one resume file in the \"resume\" field"));
  });
}

const uploadLimiter = rateLimit({
  name: "candidates-upload",
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  handler: (req, res, next) => next(new HttpError(429, "Too many uploads, please try again later.")),
});

// Candidates can only reply to recruiters who wrote first, but cap it anyway.
const replyLimiter = rateLimit({
  name: "candidates-reply",
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  handler: (req, res, next) => next(new HttpError(429, "You're sending messages too quickly. Please try again later.")),
});

router.use(requireAuth, requireRole("candidate"));

router.get("/me/profile", getProfile);
router.put("/me/profile", updateProfile);
router.get("/me/resume", downloadResume);
router.post("/me/resume", uploadLimiter, receiveResume, uploadResume);
router.delete("/me/resume", deleteResume);

// Messages from recruiters (usually a meeting code). :recruiterId is the other side of the conversation.
router.get("/me/conversations", listInbox);
router.get("/me/conversations/:recruiterId", getInboxThread);
router.post("/me/conversations/:recruiterId", replyLimiter, replyInThread);

module.exports = router;

const express = require("express");
const { validateIdParams } = require("../middleware/validate");
const { HttpError } = require("../middleware/errorHandler");
const rateLimit = require("../middleware/rateLimit");
const {
  searchCandidates,
  listConversations,
  getCandidate,
  downloadResume,
  getMessages,
  sendMessage,
} = require("../controllers/talent");
const { requireAuth, requireRole } = require("../middleware/auth");

const router = express.Router();
validateIdParams(router, "candidateId");

// Search fires (debounced) as the recruiter types, so this is generous.
const searchLimiter = rateLimit({
  name: "talent-search",
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  handler: (req, res, next) => next(new HttpError(429, "Searching too quickly. Wait a moment.")),
});

// Messages land in a candidate's inbox, so cap how fast one recruiter can send.
const sendLimiter = rateLimit({
  name: "talent-send",
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  handler: (req, res, next) => next(new HttpError(429, "You're sending messages too quickly. Please try again later.")),
});

// Everything here is recruiter-only.
router.use(requireAuth, requireRole("recruiter"));

// Fixed paths first so "search" and "conversations" are never read as a :candidateId.
router.get("/search", searchLimiter, searchCandidates);
router.get("/conversations", listConversations);
router.get("/:candidateId", getCandidate);
router.get("/:candidateId/resume", downloadResume);
router.get("/:candidateId/messages", getMessages);
router.post("/:candidateId/messages", sendLimiter, sendMessage);

module.exports = router;

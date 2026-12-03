// Recruiter side of candidate lookup and messaging. Mounted at /api/talent behind
// requireAuth + requireRole("recruiter") (see routes/talent.js).
//
// Who a recruiter may look up is controlled by TALENT_SEARCH_SCOPE:
//   mine  (default) only candidates who attempted one of this recruiter's assessments
//   all   any candidate account on the platform (must be set explicitly)
const { HttpError } = require("../middleware/errorHandler");
const Assessment = require("../models/assessment");
const Attempt = require("../models/attempt");
const Message = require("../models/message");
const User = require("../models/user");
const { rankByName } = require("../services/nameMatch");
const { cleanMessage } = require("../services/messageInput");
const { OBJECT_ID_RE, displayName, publicMessage, loadThread, listConversations: conversationsFor } = require("../services/messaging");
const { sendResume, apiUrl } = require("../services/resume");

const MAX_QUERY = 100;
const MAX_POOL = 5000; // candidate names scanned per search
const MAX_RESULTS = 10;
const MAX_CONVERSATIONS = 20;

// Anything other than an explicit "all" (including typos) stays restricted.
const scopeIsMine = () => (process.env.TALENT_SEARCH_SCOPE || "mine").trim().toLowerCase() !== "all";

const MAX_ASSESSMENTS = 1000;
const ownAssessmentIds = async (recruiterId) =>
  (await Assessment.find({ recruiter: recruiterId }).select("_id").sort({ createdAt: -1 }).limit(MAX_ASSESSMENTS).lean()).map((a) => a._id);

// Ids of candidates who attempted one of this recruiter's assessments.
async function candidatesOfRecruiter(recruiterId) {
  const assessmentIds = await ownAssessmentIds(recruiterId);
  const rows = await Attempt.find({ assessment: { $in: assessmentIds } }).select("candidate").limit(MAX_POOL).lean();
  return [...new Set(rows.map((r) => String(r.candidate)))];
}

// The candidate named in the URL, if this recruiter may see them. null for "doesn't exist",
// "isn't a candidate" and "not allowed" alike, so ids can't be probed.
async function findCandidate(req) {
  const id = req.params.candidateId;
  if (!OBJECT_ID_RE.test(id)) return null;

  const user = await User.findOne({ _id: id, role: "candidate" }).select("name email profile");
  if (!user) return null;

  if (scopeIsMine()) {
    const assessmentIds = await ownAssessmentIds(req.user._id);
    if (!(await Attempt.exists({ candidate: user._id, assessment: { $in: assessmentIds } }))) return null;
  }
  return user;
}

// GET /api/talent/search?q=jon   ->  { candidates: [{ id, name, headline, location }] }
exports.searchCandidates = async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, MAX_QUERY) : "";
  if (q.length < 2) return res.json({ candidates: [] });

  const filter = { role: "candidate", name: { $type: "string", $ne: "" } };
  if (scopeIsMine()) filter._id = { $in: await candidatesOfRecruiter(req.user._id) };

  // Typo-tolerant matching can't use an index, so names are scanned in memory.
  const pool = await User.find(filter).select("name profile.headline profile.location").limit(MAX_POOL).lean();
  const matches = rankByName(q, pool, MAX_RESULTS);

  res.json({
    candidates: matches.map((u) => ({
      id: u._id,
      name: u.name,
      headline: u.profile?.headline || "",
      location: u.profile?.location || "",
    })),
  });
};

// GET /api/talent/conversations
//   -> { conversations: [{ candidate: { id, name }, last: { sender, body, meetingCode, createdAt }, unread }] }
exports.listConversations = async (req, res) => {
  const rows = await conversationsFor({ side: "recruiter", userId: req.user._id, limit: MAX_CONVERSATIONS });
  res.json({
    conversations: rows.map((r) => ({ candidate: r.partner, last: r.last, unread: r.unread })),
  });
};

// GET /api/talent/:candidateId   ->  { candidate: { id, name }, profile, hasProfile }
// `profile` has the same shape as the profile on the assessment results page.
exports.getCandidate = async (req, res) => {
  const user = await findCandidate(req);
  if (!user) throw new HttpError(404, "Candidate not found");

  const pub = user.profileToPublic({ resumeUrl: apiUrl(req, `/api/talent/${user._id}/resume`) });

  res.json({ candidate: { id: user._id, name: displayName(user) }, profile: pub, hasProfile: !!user.profile });
};

// GET /api/talent/:candidateId/resume
exports.downloadResume = async (req, res) => {
  const user = await findCandidate(req);
  if (!user) throw new HttpError(404, "Resume not found");

  const withResume = await User.findById(user._id).select("+profile.resume.data");
  if (!withResume?.profile?.resume?.data) throw new HttpError(404, "Resume not found");
  sendResume(res, withResume.profile.resume);
};

// GET /api/talent/:candidateId/messages   ->  { messages: [...] }  (oldest first; marks the candidate's replies read)
exports.getMessages = async (req, res) => {
  const user = await findCandidate(req);
  if (!user) throw new HttpError(404, "Candidate not found");

  const messages = await loadThread({ recruiter: req.user._id, candidate: user._id, reader: "recruiter" });
  res.json({ messages });
};

// POST /api/talent/:candidateId/messages  { body, meetingCode }   ->  201 { message }
exports.sendMessage = async (req, res) => {
  const fields = cleanMessage(req.body, { allowCode: true });

  const user = await findCandidate(req);
  if (!user) throw new HttpError(404, "Candidate not found");

  const message = await Message.create({
    recruiter: req.user._id,
    candidate: user._id,
    sender: "recruiter",
    ...fields,
  });
  res.status(201).json({ message: publicMessage(message) });
};

exports._internals = { findCandidate, scopeIsMine };

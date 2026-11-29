// Recruiter side of candidate lookup and messaging. Mounted at /api/talent behind
// requireAuth + requireRole("recruiter") (see routes/talent.js).
//
// Who a recruiter may look up is controlled by TALENT_SEARCH_SCOPE:
//   all   (default) any candidate account on the platform
//   mine  only candidates who attempted one of this recruiter's assessments (the rule profiles
//         followed before search existed)
const Assessment = require("../models/assessment");
const Attempt = require("../models/attempt");
const CandidateProfile = require("../models/candidateProfile");
const Message = require("../models/message");
const User = require("../models/user");
const { rankByName } = require("../services/nameMatch");
const { cleanMessage, ValidationError } = require("../services/messageInput");
const { OBJECT_ID_RE, displayName, publicMessage, loadThread, listConversations: conversationsFor } = require("../services/messaging");
const { sendResume, apiUrl } = require("../services/resume");

const MAX_QUERY = 100;
const MAX_POOL = 5000; // candidate names scanned per search
const MAX_RESULTS = 10;
const MAX_CONVERSATIONS = 20;

const scopeIsMine = () => process.env.TALENT_SEARCH_SCOPE === "mine";

// Ids of candidates who attempted one of this recruiter's assessments.
async function candidatesOfRecruiter(recruiterId) {
  const assessmentIds = await Assessment.distinct("_id", { recruiter: recruiterId });
  return Attempt.distinct("candidate", { assessment: { $in: assessmentIds } });
}

// The candidate named in the URL, if this recruiter may see them. null for "doesn't exist",
// "isn't a candidate" and "not allowed" alike, so ids can't be probed.
async function findCandidate(req) {
  const id = req.params.candidateId;
  if (!OBJECT_ID_RE.test(id)) return null;

  const user = await User.findOne({ _id: id, role: "candidate" }).select("name email");
  if (!user) return null;

  if (scopeIsMine()) {
    const assessmentIds = await Assessment.distinct("_id", { recruiter: req.user._id });
    if (!(await Attempt.exists({ candidate: user._id, assessment: { $in: assessmentIds } }))) return null;
  }
  return user;
}

// GET /api/talent/search?q=jon   ->  { candidates: [{ id, name, headline, location }] }
exports.searchCandidates = async (req, res, next) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, MAX_QUERY) : "";
    if (q.length < 2) return res.json({ candidates: [] });

    const filter = { role: "candidate", name: { $type: "string", $ne: "" } };
    if (scopeIsMine()) filter._id = { $in: await candidatesOfRecruiter(req.user._id) };

    // Typo-tolerant matching can't use an index, so names are scanned in memory.
    const pool = await User.find(filter).select("name").limit(MAX_POOL).lean();
    const matches = rankByName(q, pool, MAX_RESULTS);

    const profiles = await CandidateProfile.find({ user: { $in: matches.map((u) => u._id) } })
      .select("user headline location")
      .lean();
    const profileByUser = new Map(profiles.map((p) => [String(p.user), p]));

    res.json({
      candidates: matches.map((u) => {
        const p = profileByUser.get(String(u._id));
        return { id: u._id, name: u.name, headline: p?.headline || "", location: p?.location || "" };
      }),
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/talent/conversations
//   -> { conversations: [{ candidate: { id, name }, last: { sender, body, meetingCode, createdAt }, unread }] }
exports.listConversations = async (req, res, next) => {
  try {
    const rows = await conversationsFor({ side: "recruiter", userId: req.user._id, limit: MAX_CONVERSATIONS });
    res.json({
      conversations: rows.map((r) => ({ candidate: r.partner, last: r.last, unread: r.unread })),
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/talent/:candidateId   ->  { candidate: { id, name }, profile, hasProfile }
// `profile` has the same shape as the profile on the assessment results page.
exports.getCandidate = async (req, res, next) => {
  try {
    const user = await findCandidate(req);
    if (!user) return res.status(404).json({ error: "Candidate not found" });

    const profile = await CandidateProfile.findOne({ user: user._id });
    const pub = profile
      ? profile.toPublic({ resumeUrl: apiUrl(req, `/api/talent/${user._id}/resume`) })
      : CandidateProfile.emptyPublic(user);
    // A profile created by uploading a resume first has no name yet: fall back to the account name.
    if (!pub.fullName) pub.fullName = user.name || "";

    res.json({ candidate: { id: user._id, name: displayName(user) }, profile: pub, hasProfile: !!profile });
  } catch (err) {
    next(err);
  }
};

// GET /api/talent/:candidateId/resume
exports.downloadResume = async (req, res, next) => {
  try {
    const user = await findCandidate(req);
    if (!user) return res.status(404).json({ error: "Resume not found" });

    const profile = await CandidateProfile.findOne({ user: user._id }).select("+resume.data");
    if (!profile?.resume?.data) return res.status(404).json({ error: "Resume not found" });
    sendResume(res, profile.resume);
  } catch (err) {
    next(err);
  }
};

// GET /api/talent/:candidateId/messages   ->  { messages: [...] }  (oldest first; marks the candidate's replies read)
exports.getMessages = async (req, res, next) => {
  try {
    const user = await findCandidate(req);
    if (!user) return res.status(404).json({ error: "Candidate not found" });

    const messages = await loadThread({ recruiter: req.user._id, candidate: user._id, reader: "recruiter" });
    res.json({ messages });
  } catch (err) {
    next(err);
  }
};

// POST /api/talent/:candidateId/messages  { body, meetingCode }   ->  201 { message }
exports.sendMessage = async (req, res, next) => {
  try {
    let fields;
    try {
      fields = cleanMessage(req.body, { allowCode: true });
    } catch (err) {
      if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
      throw err;
    }

    const user = await findCandidate(req);
    if (!user) return res.status(404).json({ error: "Candidate not found" });

    const message = await Message.create({
      recruiter: req.user._id,
      candidate: user._id,
      sender: "recruiter",
      ...fields,
    });
    res.status(201).json({ message: publicMessage(message) });
  } catch (err) {
    next(err);
  }
};

exports._internals = { findCandidate };

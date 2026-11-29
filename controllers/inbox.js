// Candidate side of messaging. Mounted under /api/candidates/me/conversations, behind
// requireAuth + requireRole("candidate") (see routes/candidates.js).
//
// Candidates can't start a conversation: they can only read and reply to recruiters who wrote first.
const Message = require("../models/message");
const { cleanMessage, ValidationError } = require("../services/messageInput");
const { OBJECT_ID_RE, publicMessage, loadThread, listConversations } = require("../services/messaging");

const MAX_CONVERSATIONS = 100;

// True if this recruiter has written to this candidate.
const hasConversation = (recruiterId, candidateId) =>
  Message.exists({ recruiter: recruiterId, candidate: candidateId, sender: "recruiter" });

// GET /api/candidates/me/conversations
//   -> { conversations: [{ recruiter: { id, name }, last: { sender, body, meetingCode, createdAt }, unread }], unread }
// `unread` at the top is the total across all conversations, for the "N new" badge.
exports.listInbox = async (req, res, next) => {
  try {
    const [rows, unread] = await Promise.all([
      listConversations({ side: "candidate", userId: req.user._id, limit: MAX_CONVERSATIONS }),
      Message.countDocuments({ candidate: req.user._id, sender: "recruiter", readAt: null }),
    ]);
    res.json({
      conversations: rows.map((r) => ({ recruiter: r.partner, last: r.last, unread: r.unread })),
      unread,
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/candidates/me/conversations/:recruiterId   ->  { messages: [...] }  (oldest first; marks them read)
exports.getInboxThread = async (req, res, next) => {
  try {
    const { recruiterId } = req.params;
    if (!OBJECT_ID_RE.test(recruiterId) || !(await hasConversation(recruiterId, req.user._id))) {
      return res.status(404).json({ error: "Conversation not found" });
    }
    const messages = await loadThread({ recruiter: recruiterId, candidate: req.user._id, reader: "candidate" });
    res.json({ messages });
  } catch (err) {
    next(err);
  }
};

// POST /api/candidates/me/conversations/:recruiterId  { body }   ->  201 { message }
exports.replyInThread = async (req, res, next) => {
  try {
    let fields;
    try {
      fields = cleanMessage(req.body, { allowCode: false });
    } catch (err) {
      if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
      throw err;
    }

    const { recruiterId } = req.params;
    if (!OBJECT_ID_RE.test(recruiterId) || !(await hasConversation(recruiterId, req.user._id))) {
      return res.status(404).json({ error: "Conversation not found" });
    }

    const message = await Message.create({
      recruiter: recruiterId,
      candidate: req.user._id,
      sender: "candidate",
      ...fields,
    });
    res.status(201).json({ message: publicMessage(message) });
  } catch (err) {
    next(err);
  }
};

// Database helpers shared by the recruiter side (controllers/talent.js) and the candidate side
// (controllers/inbox.js) of messaging.
const Message = require("../models/message");
const User = require("../models/user");

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const THREAD_LIMIT = 200; // newest messages returned for one conversation

// Recruiters and candidates who signed up with email + password have no name until they set one.
const displayName = (user) => user?.name || user?.email || "Unknown";

// The shape the frontend's MessageThread renders.
const publicMessage = (m) => ({
  id: m._id,
  sender: m.sender,
  body: m.body,
  meetingCode: m.meetingCode,
  createdAt: m.createdAt,
});

// One conversation, oldest first. Messages from the other side that were unread are marked read,
// by id, so a message that arrives between the read and the update stays unread.
//   reader  "recruiter" | "candidate": whose side is looking at the thread
async function loadThread({ recruiter, candidate, reader }) {
  const other = reader === "recruiter" ? "candidate" : "recruiter";
  const docs = await Message.find({ recruiter, candidate }).sort({ createdAt: -1 }).limit(THREAD_LIMIT);

  const unreadIds = docs.filter((m) => m.sender === other && !m.readAt).map((m) => m._id);
  if (unreadIds.length) {
    await Message.updateMany({ _id: { $in: unreadIds } }, { $set: { readAt: new Date() } });
  }
  return docs.reverse().map(publicMessage);
}

// Conversations for one user, most recently active first.
//   side  "recruiter" -> grouped by candidate, unread = candidate messages the recruiter hasn't opened
//         "candidate" -> grouped by recruiter, unread = recruiter messages the candidate hasn't opened
// Returns [{ partner: { id, name }, last: { sender, body, meetingCode, createdAt }, unread }]
async function listConversations({ side, userId, limit }) {
  const mine = side === "recruiter" ? "recruiter" : "candidate";
  const partnerField = side === "recruiter" ? "candidate" : "recruiter";
  const partnerSender = partnerField;

  const groups = await Message.aggregate([
    { $match: { [mine]: userId } },
    { $sort: { createdAt: -1 } },
    {
      $group: {
        _id: `$${partnerField}`,
        last: {
          $first: { sender: "$sender", body: "$body", meetingCode: "$meetingCode", createdAt: "$createdAt" },
        },
        lastAt: { $first: "$createdAt" },
        unread: {
          $sum: {
            $cond: [
              { $and: [{ $eq: ["$sender", partnerSender] }, { $eq: [{ $ifNull: ["$readAt", null] }, null] }] },
              1,
              0,
            ],
          },
        },
      },
    },
    { $sort: { lastAt: -1 } },
    { $limit: limit },
  ]);

  const users = await User.find({ _id: { $in: groups.map((g) => g._id) } })
    .select("name email")
    .lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));

  return groups
    .filter((g) => byId.has(String(g._id))) // the other account was deleted
    .map((g) => ({
      partner: { id: g._id, name: displayName(byId.get(String(g._id))) },
      last: g.last,
      unread: g.unread,
    }));
}

module.exports = { OBJECT_ID_RE, displayName, publicMessage, loadThread, listConversations };

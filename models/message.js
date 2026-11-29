const mongoose = require("mongoose");

// One message in a recruiter <-> candidate conversation. There is no separate "conversation"
// document: a conversation is simply every message sharing the same (recruiter, candidate) pair.
const messageSchema = new mongoose.Schema(
  {
    recruiter: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    candidate: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    // Who wrote it. Candidates can only reply, so the first message of a pair is always the recruiter's.
    sender: { type: String, enum: ["recruiter", "candidate"], required: true },
    body: { type: String, trim: true, maxlength: 1000, default: "" },
    // A meeting code or an https link. Recruiter messages only.
    meetingCode: { type: String, trim: true, maxlength: 200, default: "" },
    // When the recipient (the other side from `sender`) opened it. Unset = unread.
    readAt: { type: Date },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// Loading one thread.
messageSchema.index({ recruiter: 1, candidate: 1, createdAt: 1 });
// Listing each side's conversations (match one user, newest first, group by the other).
messageSchema.index({ recruiter: 1, createdAt: -1 });
messageSchema.index({ candidate: 1, createdAt: -1 });

module.exports = mongoose.models.Message || mongoose.model("Message", messageSchema);

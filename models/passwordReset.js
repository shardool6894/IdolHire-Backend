const mongoose = require("mongoose");

// Only the SHA-256 of the emailed token is stored. Documents are deleted when used and expire via TTL.
const schema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  tokenHash: { type: String, required: true, unique: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
  createdAt: { type: Date, default: Date.now },
});

module.exports = mongoose.models.PasswordReset || mongoose.model("PasswordReset", schema);

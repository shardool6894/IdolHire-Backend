const mongoose = require("mongoose");

// Failed password attempts per normalized email (whether or not the account exists), so attacks spread
// over many IPs still hit one counter. Documents expire on their own via the TTL index.
const schema = new mongoose.Schema({
  email: { type: String, required: true, unique: true },
  failures: { type: Number, default: 0 },
  lockedUntil: { type: Date },
  expireAt: { type: Date, required: true, index: { expires: 0 } },
});

module.exports = mongoose.models.LoginThrottle || mongoose.model("LoginThrottle", schema);

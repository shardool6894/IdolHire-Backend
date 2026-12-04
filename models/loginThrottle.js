const mongoose = require("mongoose");

// Failed password attempts per "ip|normalized email" (whether or not the account exists), so one client cannot
// lock another user out of their account. `account` is the email alone, used to clear every IP after a reset.
// Documents expire on their own via the TTL index.
const schema = new mongoose.Schema({
  email: { type: String, required: true, unique: true }, // the "ip|email" key
  account: { type: String, index: true },
  failures: { type: Number, default: 0 },
  lockedUntil: { type: Date },
  expireAt: { type: Date, required: true, index: { expires: 0 } },
});

module.exports = mongoose.models.LoginThrottle || mongoose.model("LoginThrottle", schema);

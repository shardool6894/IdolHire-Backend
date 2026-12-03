const { ipKeyGenerator } = require("express-rate-limit");

const emailOf = (req) => (typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 254) : "");

// IP + normalized email: one attacker can't burn the budget of a whole college lab, and a lab can't lock one student out.
const ipAndEmailKey = (req) => `${ipKeyGenerator(req.ip || "")}|${emailOf(req)}`;
// Signed-in candidates are limited per account, not per (shared) IP.
const userKey = (req) => (req.user ? `u:${req.user._id}` : ipKeyGenerator(req.ip || ""));

module.exports = { ipAndEmailKey, userKey, emailOf };

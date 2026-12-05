const express = require("express");
const { HttpError } = require("../middleware/errorHandler");
const rateLimit = require("../middleware/rateLimit");
const { register, login, googleAuth, me, logout, forgotPassword, resetPassword, releaseTab } = require("../controllers/auth");
const { requireAuth, requireAuthFast } = require("../middleware/auth");
const { ipAndEmailKey } = require("../middleware/rateLimitKeys");

const router = express.Router();
const WINDOW = 15 * 60 * 1000;
const num = (name, fallback) => Number(process.env[name]) || fallback;
const limiter = (opts) =>
  rateLimit({
    windowMs: WINDOW,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res, next) => next(new HttpError(429, "Too many attempts, please try again later.")),
    ...opts,
  });

// A whole exam hall can share one NAT IP, so the per-IP ceiling is high and counts only FAILED logins;
// the tight limits are per (IP + email) and, in the controller, per account (services/loginThrottle.js).
const loginIpLimiter = limiter({ name: "auth-login-ip", limit: num("AUTH_IP_LIMIT", 600), skipSuccessfulRequests: true });
const loginAccountLimiter = limiter({ name: "auth-login-account", limit: num("AUTH_ACCOUNT_LIMIT", 10), keyGenerator: ipAndEmailKey, skipSuccessfulRequests: true });
const registerLimiter = limiter({ name: "auth-register", limit: num("AUTH_REGISTER_LIMIT", 300) });
const googleLimiter = limiter({ name: "auth-google", limit: num("AUTH_IP_LIMIT", 600) });
const forgotLimiter = limiter({ name: "auth-forgot", windowMs: 60 * 60 * 1000, limit: 5, keyGenerator: ipAndEmailKey });
const forgotIpLimiter = limiter({ name: "auth-forgot-ip", windowMs: 60 * 60 * 1000, limit: 200 });
const resetLimiter = limiter({ name: "auth-reset", limit: 30 });

router.post("/register", registerLimiter, register);
router.post("/login", loginIpLimiter, loginAccountLimiter, login);
router.post("/google", googleLimiter, googleAuth);
router.post("/forgot-password", forgotIpLimiter, forgotLimiter, forgotPassword);
router.post("/reset-password", resetLimiter, resetPassword);
router.get("/me", requireAuth, me);
// Presence ping from the exam page. requireAuthFast validates the session (and records presence) from a short cache,
// so a ping costs no database read; 204 because nothing needs to come back.
router.post("/heartbeat", requireAuthFast, (req, res) => res.status(204).end());
router.post("/release-tab", requireAuthFast, releaseTab);
router.post("/logout", logout);

module.exports = router;

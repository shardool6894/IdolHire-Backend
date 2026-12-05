const test = require("node:test");
const assert = require("node:assert/strict");
const { stub, fakeJwt, fakeRateLimit, res } = require("../test-support/stubs");

process.env.JWT_SECRET = "x".repeat(32);
process.env.CLIENT_ORIGIN = "https://app.example.com/";
process.env.FRONTEND_URL = "https://other.example.com";
process.env.NODE_ENV = "test";

const run = (mw, req) => new Promise((resolve) => mw(req, res(), (err) => resolve(err)));

// ---------- CSRF ----------
test("CSRF: state-changing requests need an allowed Origin/Referer", async () => {
  stub({});
  const { originGuard } = require("../middleware/csrf");
  const post = (headers, method = "POST") => run(originGuard, { method, headers });
  assert.equal(await post({ origin: "https://app.example.com" }), undefined);
  assert.equal(await post({ origin: "https://other.example.com" }, "DELETE"), undefined);
  assert.equal(await post({ referer: "https://app.example.com/page?x=1" }), undefined);
  for (const headers of [{}, { origin: "https://evil.com" }, { origin: "null" }, { referer: "https://evil.com/" }, { origin: "https://evil.com", referer: "https://app.example.com/" }]) {
    assert.equal((await post(headers)).status, 403, JSON.stringify(headers));
  }
  assert.equal(await post({}, "GET"), undefined);
  // /logout has an empty body, so it relies on exactly this check
  assert.equal((await post({ cookie: "token=abc" })).status, 403);
});

// ---------- config ----------
test("cookie / proxy config", () => {
  stub({});
  const { cookieOptions, trustProxyHops } = require("../config/security");
  const prod = { NODE_ENV: "production", COOKIE_DOMAIN: ".example.com" };
  assert.deepEqual(cookieOptions(prod), { httpOnly: true, secure: true, sameSite: "lax", path: "/", domain: ".example.com" });
  assert.equal(cookieOptions({ NODE_ENV: "development", COOKIE_SAMESITE: "none" }).secure, true);
  assert.equal(cookieOptions({}).sameSite, "lax");
  assert.equal(trustProxyHops({ NODE_ENV: "production" }), 1);
  assert.equal(trustProxyHops({ TRUST_PROXY_HOPS: "2" }), 2);
  assert.equal(trustProxyHops({ NODE_ENV: "development" }), 0);
});

// ---------- shared-IP limiter keys ----------
test("shared IP: 60 candidates get 60 distinct limiter keys; same email on same IP shares one", () => {
  stub({ "express-rate-limit": fakeRateLimit });
  const { ipAndEmailKey, userKey } = require("../middleware/rateLimitKeys");
  const ip = "203.0.113.7";
  const keys = new Set(Array.from({ length: 60 }, (_, i) => ipAndEmailKey({ ip, body: { email: `S${i}@College.edu ` } })));
  assert.equal(keys.size, 60);
  assert.equal(ipAndEmailKey({ ip, body: { email: "A@x.com" } }), ipAndEmailKey({ ip, body: { email: " a@X.com" } }));
  assert.equal(new Set(Array.from({ length: 60 }, (_, i) => userKey({ ip, user: { _id: `id${i}` } }))).size, 60);
});

test("shared IP: route limits are high enough for a 60-candidate lab", () => {
  const calls = [];
  const fakeExpress = Object.assign(() => ({}), { Router: () => ({ use() {}, get() {}, post() {}, put() {}, patch() {}, delete() {}, param() {} }) });
  const rl = () => Object.assign((o) => (calls.push(o), (q, s, n) => n()), { ipKeyGenerator: (x) => x });
  const anyFns = new Proxy({}, { get: () => () => {} });
  stub({ express: fakeExpress, "express-rate-limit": rl(), "controllers/auth": anyFns, "middleware/auth": { requireAuth: () => {}, requireAuthFast: () => {}, requireRole: () => () => {} } });
  delete process.env.AUTH_IP_LIMIT;
  require("../routes/auth");
  const ipCeiling = calls.find((c) => c.skipSuccessfulRequests && !c.keyGenerator);
  assert.ok(ipCeiling.limit >= 300, "per-IP failed-login ceiling");
  assert.ok(calls.find((c) => c.keyGenerator && c.skipSuccessfulRequests), "per IP+email limiter present");
  calls.length = 0;
  stub({ express: fakeExpress, "express-rate-limit": rl(), "middleware/auth": { requireAuth: () => {}, requireAuthFast: () => {}, requireRole: () => () => {} }, "controllers/attempts": anyFns, "middleware/validate": anyFns });
  require("../routes/attempts");
  const perUser = calls.filter((c) => c.keyGenerator);
  assert.ok(perUser.length >= 2, "preview/join keyed per candidate, not per IP");
  assert.ok(calls.some((c) => !c.keyGenerator && c.limit >= 1000), "generous IP ceiling for joins");
});

// ---------- in-memory User for session tests ----------
function makeUserModel(doc) {
  const apply = (u, upd) => {
    for (const [op, f] of Object.entries(upd)) {
      if (op === "$set") Object.assign(u, f);
      if (op === "$unset") for (const k of Object.keys(f)) delete u[k];
      if (op === "$pull") for (const [k, cond] of Object.entries(f)) u[k] = u[k].filter((x) => x.id !== cond.id);
      if (op === "$push") for (const [k, v] of Object.entries(f)) u[k] = [...(u[k] || []), ...v.$each].slice(v.$slice);
    }
  };
  return {
    findById: async () => doc,
    findOne: () => ({ select: async () => doc }),
    updateOne: async (q, upd) => (apply(doc, upd), {}),
    findOneAndUpdate: async () => doc,
    create: async () => doc,
  };
}

const recruiter = () => ({
  _id: "r1", id: "r1", role: "recruiter", email: "r@x.com", name: "R", recruiterSessions: [],
  toPublic() { return { id: this.id, role: this.role }; },
  async save() {},
});

test("recruiter session: login stores sid, logout revokes the token immediately", async () => {
  const doc = { ...recruiter(), passwordHash: "hash" };
  stub({ jsonwebtoken: fakeJwt, "services/password": { hashPassword: async () => "h", verifyPassword: async () => true, needsRehash: () => false }, "google-auth-library": { OAuth2Client: class {} },
    "models/user": makeUserModel(doc), "models/passwordReset": {}, "services/loginThrottle": { lockRemaining: async () => 0, recordFailure: async () => {}, clear: async () => {} },
    "services/proctor": { logEvent: async () => {} }, "services/sessionLog": { trackLogin: (f) => f, trackLogout: (f) => f }, "services/mailer": {} });
  const auth = require("../controllers/auth");
  const { requireAuth } = require("../middleware/auth");

  const r = res();
  await auth.login({ body: { email: "r@x.com", password: "password1", role: "recruiter" }, cookies: {} }, r);
  const token = r.cookies.token;
  assert.equal(doc.recruiterSessions.length, 1);

  const authed = async () => run(requireAuth, { headers: {}, cookies: { token } });
  assert.equal(await authed(), undefined);

  await auth.logout({ cookies: { token }, headers: {} }, res());
  assert.equal(doc.recruiterSessions.length, 0);
  const err = await authed();
  assert.equal(err.status, 401);
  assert.equal(err.code, "SESSION_INVALID");
});

test("recruiter session: Google linking invalidates earlier JWTs and removes the old password", async () => {
  const doc = { ...recruiter(), passwordHash: "attacker-pw", googleId: undefined, authProvider: "local", recruiterSessions: [{ id: "old" }] };
  stub({ jsonwebtoken: fakeJwt, "services/password": { hashPassword: async () => "h", verifyPassword: async () => true, needsRehash: () => false }, "google-auth-library": { OAuth2Client: class { async verifyIdToken() { return { getPayload: () => ({ sub: "g1", email: "r@x.com", email_verified: true, name: "R" }) }; } } },
    "models/user": { ...makeUserModel(doc), findOne: () => ({ select: async () => doc }) }, "models/passwordReset": {}, "services/loginThrottle": {},
    "services/proctor": { logEvent: async () => {} }, "services/sessionLog": { trackLogin: (f) => f, trackLogout: (f) => f }, "services/mailer": {} });
  const auth = require("../controllers/auth");
  const { requireAuth } = require("../middleware/auth");
  const oldToken = fakeJwt.sign({ sub: "r1", role: "recruiter", sid: "old" });
  assert.equal(await run(requireAuth, { headers: {}, cookies: { token: oldToken } }), undefined); // valid before linking

  const r = res();
  await auth.googleAuth({ body: { credential: "c", role: "recruiter" }, cookies: {} }, r);
  assert.equal(doc.passwordHash, undefined);
  assert.equal((await run(requireAuth, { headers: {}, cookies: { token: oldToken } })).status, 401);
  assert.equal(await run(requireAuth, { headers: {}, cookies: { token: r.cookies.token } }), undefined);
});

test("login: Google-linked account gets the same generic error as a wrong password", async () => {
  const doc = { ...recruiter(), passwordHash: undefined };
  stub({ jsonwebtoken: fakeJwt, "services/password": { hashPassword: async () => "h", verifyPassword: async () => false, needsRehash: () => false }, "google-auth-library": { OAuth2Client: class {} },
    "models/user": makeUserModel(doc), "models/passwordReset": {}, "services/loginThrottle": { lockRemaining: async () => 0, recordFailure: async () => {}, clear: async () => {} },
    "services/proctor": {}, "services/sessionLog": { trackLogin: (f) => f, trackLogout: (f) => f }, "services/mailer": {} });
  const auth = require("../controllers/auth");
  await assert.rejects(auth.login({ body: { email: "r@x.com", password: "whatever1", role: "recruiter" }, cookies: {} }, res()), (e) => e.status === 401 && e.message === "Invalid email or password");
});

// ---------- talent scope ----------
test("TALENT_SEARCH_SCOPE defaults to mine and is enforced in findCandidate", async () => {
  const cand = { _id: "507f1f77bcf86cd799439011", role: "candidate" };
  const attempted = new Set();
  const query = (v) => ({ select: () => ({ sort: () => ({ limit: () => ({ lean: async () => v }) }) }) });
  stub({
    "models/user": { findOne: () => ({ select: async () => cand }) },
    "models/assessment": { find: () => query([{ _id: "a1" }]) },
    "models/attempt": { exists: async (q) => attempted.has(q.candidate) },
    "models/message": {}, "services/nameMatch": {}, "services/messageInput": {},
    "services/messaging": { OBJECT_ID_RE: /^[a-f0-9]{24}$/, displayName: () => "", publicMessage: () => ({}), loadThread: async () => [], listConversations: async () => [] },
    "services/resume": {},
  });
  const { _internals } = require("../controllers/talent");
  const req = { params: { candidateId: cand._id }, user: { _id: "r1" } };

  delete process.env.TALENT_SEARCH_SCOPE;
  assert.equal(_internals.scopeIsMine(), true);
  assert.equal(await _internals.findCandidate(req), null, "stranger hidden by default");
  attempted.add(cand._id);
  assert.equal(await _internals.findCandidate(req), cand, "own candidate visible");
  attempted.clear();
  process.env.TALENT_SEARCH_SCOPE = "typo";
  assert.equal(await _internals.findCandidate(req), null, "unknown value stays restricted");
  process.env.TALENT_SEARCH_SCOPE = "all";
  assert.equal(await _internals.findCandidate(req), cand, "explicit all widens");
  delete process.env.TALENT_SEARCH_SCOPE;
});

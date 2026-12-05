// POST /api/auth/heartbeat answers 204 behind the cached auth, and never reaches the controllers.
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const Module = require("node:module");
const http = require("node:http");

const fake = (p, exports) => {
  const id = require.resolve(path.join(__dirname, "..", p));
  const m = new Module(id);
  m.filename = id;
  m.exports = exports;
  m.loaded = true;
  require.cache[id] = m;
};
const noop = async (req, res) => res.json({});
fake("controllers/auth.js", { register: noop, login: noop, googleAuth: noop, me: noop, logout: noop, forgotPassword: noop, resetPassword: noop, releaseTab: noop });
let authed = 0;
fake("middleware/auth.js", {
  requireAuth: (req, res, next) => next(),
  requireAuthFast: (req, res, next) => (authed++, req.headers["x-deny"] ? res.status(401).json({ error: "no" }) : next()),
});

const express = require("express");

const post = (server, headers = {}) =>
  new Promise((resolve) => {
    const r = http.request({ port: server.address().port, path: "/api/auth/heartbeat", method: "POST", headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    r.end();
  });

test("heartbeat: 204 when signed in, 401 from the auth middleware otherwise", async () => {
  const app = express();
  app.use("/api/auth", require("../routes/auth"));
  const server = app.listen(0);
  try {
    assert.strictEqual(await post(server), 204);
    assert.strictEqual(await post(server, { "x-deny": "1" }), 401);
    assert.strictEqual(authed, 2);
  } finally {
    server.close();
  }
});

// Lets the tests run without MongoDB or installed packages: swaps third-party modules and models for fakes.
const Module = require("node:module");
const path = require("node:path");

const root = path.join(__dirname, "..");
const originalLoad = Module._load;
let overrides = {};

Module._load = function (request, parent, isMain) {
  if (Object.hasOwn(overrides, request)) return overrides[request];
  if (parent && request.startsWith(".")) {
    const abs = path.resolve(path.dirname(parent.filename), request);
    for (const [k, v] of Object.entries(overrides)) if (path.isAbsolute(k) && (abs === k || abs + ".js" === k)) return v;
  }
  return originalLoad.call(this, request, parent, isMain);
};

// keys: package names, or repo-relative paths like "models/user" for local modules.
function stub(map) {
  overrides = {};
  for (const [k, v] of Object.entries(map)) overrides[/^(models|services|middleware|config|controllers)\//.test(k) ? path.join(root, k) : k] = v;
  for (const f of Object.keys(require.cache)) if (f.startsWith(root) && !f.includes("node_modules") && !f.includes(path.sep + "test" + path.sep)) delete require.cache[f];
}

const fakeJwt = {
  sign: (p) => "t." + Buffer.from(JSON.stringify(p)).toString("base64url"),
  verify: (t) => {
    if (!t.startsWith("t.")) throw Object.assign(new Error("bad"), { name: "JsonWebTokenError" });
    return JSON.parse(Buffer.from(t.slice(2), "base64url").toString());
  },
};
const fakeRateLimit = Object.assign(() => (req, res, next) => next(), {
  ipKeyGenerator: (ip) => ip,
});

const res = () => {
  const r = { statusCode: 200, cookies: {}, headers: {} };
  r.status = (c) => ((r.statusCode = c), r);
  r.json = (b) => ((r.body = b), r);
  r.cookie = (n, v) => ((r.cookies[n] = v), r);
  r.clearCookie = (n) => ((r.cleared = n), r);
  return r;
};

module.exports = { stub, fakeJwt, fakeRateLimit, res };

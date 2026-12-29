// Users and candidate profiles are one collection now; name is required at registration.
const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");

const created = [];
const orig = Module._load;
Module._load = function (req, ...a) {
  if (req === "mongoose") {
    class Schema {
      constructor(def) { this.def = def; this.methods = {}; }
      index() { return this; }
      pre() { return this; }
    }
    Schema.Types = { ObjectId: "ObjectId" };
    return { Schema, models: {}, model: (name, schema) => ({ schema, findOne: () => Object.assign(Promise.resolve(null), { select: async () => null }), findOneAndUpdate: async () => ({}), create: async (d) => (created.push(d), { id: "u1", role: d.role, toPublic: () => ({ name: d.name }) }) }) };
  }
  if (req === "dotenv") return { config() {} };
  if (req === "bcrypt") return { hash: async () => "h", compare: async () => false, getRounds: () => 10 };
  if (req === "jsonwebtoken") return { sign: () => "t", verify: () => ({}) };
  if (req === "google-auth-library") return { OAuth2Client: class {} };
  return orig.call(this, req, ...a);
};
process.env.JWT_SECRET = "x";

const User = require("../models/user");
const { register } = require("../controllers/auth");
const { buildProfile, nameFromEmail } = require("../scripts/mergeProfilesIntoUsers");
const profileToPublic = User.schema.methods.profileToPublic;

const run = async (body) => {
  const out = { status: 200, body: null };
  const res = { status: (c) => ((out.status = c), res), json: (b) => ((out.body = b), res), cookie() {} };
  await register({ body }, res, (e) => { throw e; });
  return out;
};
const good = { email: "a@b.co", password: "password1", role: "candidate" };

test("registration requires a name", async () => {
  const rejects400 = (name, re) => assert.rejects(run({ ...good, name }), (e) => e.status === 400 && re.test(e.message));
  for (const name of [undefined, "", "   ", 42, { $gt: "" }]) await rejects400(name, /name/i);
  await rejects400("x".repeat(101), /name/i);
});

test("registration stores the cleaned name", async () => {
  const r = await run({ ...good, name: "  Ada   Lovelace " });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(created.find((d) => d.name).name, "Ada Lovelace");
});

test("profile view: blank when no profile, name comes from the user", () => {
  const p = profileToPublic.call({ name: "Ada", profile: undefined });
  assert.strictEqual(p.fullName, "Ada");
  assert.deepStrictEqual([p.headline, p.skills, p.resume, p.updatedAt], ["", [], null, null]);
});

test("profile view: reads the embedded profile and resume metadata", () => {
  const user = { name: "Ada", profile: { headline: "Eng", skills: ["js"], links: { github: "g" }, experience: [], education: [], resume: { filename: "cv.pdf", size: 5, uploadedAt: "d" }, updatedAt: "t" } };
  const p = profileToPublic.call(user, { resumeUrl: "/r" });
  assert.deepStrictEqual([p.headline, p.skills, p.links.github, p.resume, p.updatedAt], ["Eng", ["js"], "g", { name: "cv.pdf", url: "/r", size: 5, uploadedAt: "d" }, "t"]);
});

test("migration: copies profile fields, drops fullName and the old user pointer", () => {
  const p = buildProfile({ _id: 1, user: 2, fullName: "Old", headline: "H", skills: ["a"], resume: { filename: "f" }, updatedAt: "u" });
  assert.deepStrictEqual(Object.keys(p).sort(), ["headline", "resume", "skills", "updatedAt"]);
  assert.strictEqual(p.updatedAt, "u");
  assert.strictEqual(nameFromEmail("jane.doe@x.com"), "jane.doe");
});
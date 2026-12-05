const test = require("node:test");
const assert = require("node:assert/strict");
const { stub, fakeJwt, res } = require("../test-support/stubs");

process.env.JWT_SECRET = "x".repeat(32);
process.env.NODE_ENV = "test";

const run = (mw, req) => new Promise((resolve) => mw(req, res(), (err) => resolve(err)));

// In-memory candidate whose updateOne honours the compare-and-set filter on session.tab.
function setup(session) {
  const doc = {
    _id: "c1", id: "c1", role: "candidate",
    session: { id: "sid1", lastSeenAt: new Date(), loggedInAt: new Date(), ...session },
  };
  const User = {
    findById: async () => doc,
    updateOne: async (q, upd) => {
      const owner = q["session.tab"];
      if (q["session.id"] !== doc.session.id || (owner ?? null) !== (doc.session.tab ?? null)) return { modifiedCount: 0 };
      for (const [k, v] of Object.entries(upd.$set ?? {})) doc.session[k.replace("session.", "")] = v;
      for (const k of Object.keys(upd.$unset ?? {})) delete doc.session[k.replace("session.", "")];
      return { modifiedCount: 1 };
    },
  };
  stub({ jsonwebtoken: fakeJwt, "models/user": User, "services/cacheBus": { onInvalidate() {}, publishInvalidate() {} } });
  const { requireAuth } = require("../middleware/auth");
  const token = fakeJwt.sign({ sub: "c1", sid: "sid1" });
  const call = (tab) => run(requireAuth, { headers: tab ? { "x-tab-id": tab } : {}, cookies: { token } });
  return { doc, call };
}

test("the first tab to use a session owns it; a second tab with the same cookie is refused", async () => {
  const { doc, call } = setup({});
  assert.equal(await call("tab-aaaaaaaa"), undefined);
  assert.equal(doc.session.tab, "tab-aaaaaaaa");
  const err = await call("tab-bbbbbbbb");
  assert.equal(err.status, 423);
  assert.equal(err.code, "SESSION_OTHER_TAB");
  assert.equal(await call("tab-aaaaaaaa"), undefined, "the owner is unaffected");
});

test("another tab can take over once the owner has been silent past the idle window", async () => {
  const { doc, call } = setup({ tab: "tab-aaaaaaaa", lastSeenAt: new Date(Date.now() - 3 * 60 * 1000) });
  assert.equal(await call("tab-bbbbbbbb"), undefined);
  assert.equal(doc.session.tab, "tab-bbbbbbbb");
  assert.equal((await call("tab-aaaaaaaa")).status, 423, "the old tab is now the one that is refused");
});

test("requests without a usable tab id are not tied to a tab", async () => {
  const { doc, call } = setup({ tab: "tab-aaaaaaaa" });
  assert.equal(await call(null), undefined);
  assert.equal(await call("x"), undefined); // malformed ids are ignored, not trusted
  assert.equal(doc.session.tab, "tab-aaaaaaaa");
});

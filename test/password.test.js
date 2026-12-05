const test = require("node:test");
const assert = require("node:assert/strict");
const { hashPassword, verifyPassword, needsRehash } = require("../services/password");

test("candidates hash at cost 10, recruiters at 12, and both verify", async () => {
  const c = await hashPassword("secret-pass", "candidate");
  const r = await hashPassword("secret-pass", "recruiter");
  assert.match(c, /^\$2b\$10\$/);
  assert.match(r, /^\$2b\$12\$/);
  assert.equal(await verifyPassword("secret-pass", c, "candidate"), true);
  assert.equal(await verifyPassword("wrong-pass", c, "candidate"), false);
});

test("a missing hash never verifies (unknown email / Google-only account)", async () => {
  assert.equal(await verifyPassword("anything", undefined, "candidate"), false);
});

test("existing bcrypt hashes ($2a$/$2b$ from the old bcryptjs) still verify", async () => {
  // Standard bcrypt test vector: "U*U" with cost 5.
  assert.equal(await verifyPassword("U*U", "$2a$05$CCCCCCCCCCCCCCCCCCCCC.E5YPO9kmyuRGyh0XouQYb4YMJKvyOeW", "candidate"), true);
});

test("only hashes costlier than the role's cost are upgraded", async () => {
  const c12 = await hashPassword("p", "recruiter");
  assert.equal(needsRehash(c12, "candidate"), true);
  assert.equal(needsRehash(c12, "recruiter"), false);
  assert.equal(needsRehash(undefined, "candidate"), false);
});

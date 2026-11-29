const test = require("node:test");
const assert = require("node:assert");
const { splitFor, buildSlots, validateSlots, validateQuestionOverrides } = require("../config/interviewTypes");

const pool = Array.from({ length: 10 }, (_, i) => ({ prompt: `Seeded ${i + 1}`, aiAllowed: i >= 5 }));

test("split is the first half without AI, rounded up", () => {
  assert.deepStrictEqual(splitFor(10), { noAi: 5, ai: 5, total: 10 });
  assert.deepStrictEqual(splitFor(7), { noAi: 4, ai: 3, total: 7 });
  assert.deepStrictEqual(splitFor(1), { noAi: 1, ai: 0, total: 1 });
});

test("fewer questions than the sequence take from each pool in order", () => {
  const slots = buildSlots(pool, 6);
  assert.deepStrictEqual(slots.map((s) => s.prompt), ["Seeded 1", "Seeded 2", "Seeded 3", "Seeded 6", "Seeded 7", "Seeded 8"]);
  assert.deepStrictEqual(slots.map((s) => s.aiAllowed), [false, false, false, true, true, true]);
  assert.strictEqual(validateSlots(slots), null);
});

test("more questions than the sequence need custom ones for the extra slots", () => {
  const slots = buildSlots(pool, 12);
  assert.ok(validateSlots(slots)); // slots 6 and 12 have no text
  const filled = buildSlots(pool, 12, [{ index: 5, prompt: "mine A" }, { index: 11, prompt: "mine B" }]);
  assert.strictEqual(validateSlots(filled), null);
  assert.strictEqual(filled[11].aiAllowed, true);
});

test("override slots are bounded by the chosen count", () => {
  assert.ok(validateQuestionOverrides([{ index: 6, prompt: "x" }], 6).error);
  assert.ok(!validateQuestionOverrides([{ index: 5, prompt: "x" }], 6).error);
});

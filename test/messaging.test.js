const test = require("node:test");
const assert = require("node:assert/strict");
const { rankByName, distance } = require("../services/nameMatch");
const { cleanMessage, ValidationError } = require("../services/messageInput");

const people = (...names) => names.map((name, i) => ({ id: i, name }));
const names = (query, list, limit) => rankByName(query, people(...list), limit).map((p) => p.name);

test("distance counts a swap of neighbours as one typo", () => {
  assert.equal(distance("smith", "smtih"), 1);
  assert.equal(distance("jon", "john"), 1);
  assert.equal(distance("abc", "abc"), 0);
});

test("prefix and case-insensitive matches", () => {
  assert.deepEqual(names("JO", ["John Smith", "Priya Rao", "Joanna Lee"]), ["Joanna Lee", "John Smith"]);
});

test("forgives small typos but not on very short words", () => {
  assert.deepEqual(names("jon", ["John Smith", "Priya Rao"]), ["John Smith"]);
  assert.deepEqual(names("smtih", ["John Smith", "Priya Rao"]), ["John Smith"]);
  assert.deepEqual(names("pryia", ["Priya Rao"]), ["Priya Rao"]);
  assert.deepEqual(names("xo", ["John Smith"]), []); // 2 letters: no typo allowance
  assert.deepEqual(names("zzzz", ["John Smith", "Priya Rao"]), []);
});

test("every typed word must match a different word of the name", () => {
  const list = ["John Smith", "John Johnson", "Priya Rao"];
  assert.deepEqual(names("john smith", list), ["John Smith"]);
  assert.deepEqual(names("smith john", list), ["John Smith"]); // order doesn't matter
  assert.deepEqual(names("john john", list), ["John Johnson"]); // one name word can't be used twice
});

test("accents are ignored; other scripts still match", () => {
  assert.deepEqual(names("jose", ["José García"]), ["José García"]);
  assert.deepEqual(names("garcia", ["José García"]), ["José García"]);
  assert.deepEqual(names("प्रिया", ["प्रिया शर्मा", "Priya Rao"]), ["प्रिया शर्मा"]);
});

test("better matches rank first and limit applies", () => {
  assert.deepEqual(names("ann", ["Ann Marie Lee-Jones", "Anna Kay", "Ann Lee", "Joann Ray"], 3), [
    "Ann Lee",
    "Anna Kay",
    "Ann Marie Lee-Jones",
  ]);
});

test("empty, symbol-only and nameless input return nothing", () => {
  assert.deepEqual(names("", ["John"]), []);
  assert.deepEqual(names("!!", ["John"]), []);
  assert.deepEqual(rankByName("jo", [{ name: "" }, { name: undefined }, {}]), []);
});

test("recruiter message: body, code, or both; trims", () => {
  assert.deepEqual(cleanMessage({ body: "  Hi  ", meetingCode: " abc-defg-hij " }, { allowCode: true }), {
    body: "Hi",
    meetingCode: "abc-defg-hij",
  });
  assert.deepEqual(cleanMessage({ body: "", meetingCode: "123 4567 8901" }, { allowCode: true }), {
    body: "",
    meetingCode: "123 4567 8901",
  });
  assert.equal(cleanMessage({ body: "Hi" }, { allowCode: true }).meetingCode, "");
});

test("message must have something in it", () => {
  assert.throws(() => cleanMessage({ body: "  ", meetingCode: "" }, { allowCode: true }), ValidationError);
  assert.throws(() => cleanMessage({}, { allowCode: false }), ValidationError);
  assert.throws(() => cleanMessage(undefined, { allowCode: false }), ValidationError);
});

test("rejects non-string values (NoSQL operators) and over-long input", () => {
  assert.throws(() => cleanMessage({ body: { $gt: "" } }, { allowCode: true }), ValidationError);
  assert.throws(() => cleanMessage({ body: "x", meetingCode: ["a"] }, { allowCode: true }), ValidationError);
  assert.throws(() => cleanMessage({ body: "x".repeat(1001) }, { allowCode: true }), ValidationError);
  assert.throws(() => cleanMessage({ meetingCode: "x".repeat(201) }, { allowCode: true }), ValidationError);
  assert.doesNotThrow(() => cleanMessage({ body: "x".repeat(1000), meetingCode: "y".repeat(200) }, { allowCode: true }));
});

test("meeting links: https ok, other schemes and line breaks rejected", () => {
  const ok = (c) => cleanMessage({ meetingCode: c }, { allowCode: true }).meetingCode;
  assert.equal(ok("https://meet.google.com/abc-defg-hij"), "https://meet.google.com/abc-defg-hij");
  assert.equal(ok("http://example.com/room"), "http://example.com/room");
  assert.equal(ok("Meeting ID: 123 456"), "Meeting ID: 123 456");
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "JaVaScRiPt:alert(1)", "zoommtg://x", "abc\ndef"]) {
    assert.throws(() => ok(bad), ValidationError, bad);
  }
});

test("a candidate's reply ignores any meeting code they send", () => {
  assert.deepEqual(cleanMessage({ body: "Thanks!", meetingCode: "javascript:alert(1)" }, { allowCode: false }), {
    body: "Thanks!",
    meetingCode: "",
  });
  assert.throws(() => cleanMessage({ meetingCode: "abc-defg-hij" }, { allowCode: false }), ValidationError);
});

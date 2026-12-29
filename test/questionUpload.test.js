const test = require("node:test");
const assert = require("node:assert");
const { extractFromPdf } = require("../controllers/questionUpload");

const pdf = Buffer.from("%PDF-1.4 sample");
const call = async (buffer) => {
  let body;
  await extractFromPdf({ file: buffer && { buffer } }, { json: (b) => (body = b) });
  return body;
};

test("rejects a missing file and a file that is not a PDF", async () => {
  await assert.rejects(call(undefined), { status: 400 });
  await assert.rejects(call(Buffer.from("plain text")), { status: 400, message: "Upload a PDF, JPG or PNG" });
});

test("sends the PDF bytes to the AI service and returns its questions", async (t) => {
  process.env.AI_SERVICE_URL = "http://ai.test";
  const seen = [];
  t.mock.method(global, "fetch", async (url, options) => {
    seen.push({ url, options });
    return Response.json({ questions: [{ prompt: " What is casting? ", guidance: "" }], truncated: false });
  });
  assert.deepStrictEqual(await call(pdf), { questions: [{ prompt: "What is casting?", guidance: "", options: [], correctIndex: null }], truncated: false });
  assert.strictEqual(seen[0].url, "http://ai.test/questions/extract");
  assert.strictEqual(seen[0].options.headers["content-type"], "application/pdf");
  assert.strictEqual(seen[0].options.body, pdf);
});

test("passes on the AI service's message about an unreadable PDF", async (t) => {
  process.env.AI_SERVICE_URL = "http://ai.test";
  t.mock.method(console, "error", () => {});
  t.mock.method(global, "fetch", async () => Response.json({ error: "We couldn't read any text in that file." }, { status: 400 }));
  await assert.rejects(call(pdf), { status: 400, message: "We couldn't read any text in that file." });
});

test("a custom PDF test is built from the recruiter's questions alone", async (t) => {
  const QuestionSequence = require("../models/questionSequence");
  const Assessment = require("../models/assessment");
  const { createAssessment } = require("../services/assessmentService");
  const chain = (value) => ({ select: () => ({ lean: async () => value }) });
  const mcq = { prompt: "1+1?", options: ["1", "2"], correctIndex: 1 };
  t.mock.method(QuestionSequence, "findOneAndUpdate", () => chain({ _id: "custom-id", domain: "Manufacturing", questions: [] }));
  t.mock.method(QuestionSequence, "findById", () => chain({ domain: "Aptitude", questions: [mcq] }));
  let saved;
  t.mock.method(Assessment, "create", async (doc) => {
    saved = doc;
    return { populate: async () => {}, toPublic: () => ({}) };
  });
  const body = {
    typeOfInterview: "Non-SDE",
    questionSequenceId: "custom",
    durationMinutes: 60,
    aptitudeSequenceId: "a".repeat(24),
    questionCount: 2,
    customQuestions: [{ index: 0, prompt: "Explain casting." }, { index: 1, prompt: "Explain forging." }],
  };
  await createAssessment("recruiter", body);
  assert.strictEqual(saved.questionSequence, "custom-id");
  assert.strictEqual(saved.questionOverrides.length, 2);
  await assert.rejects(createAssessment("recruiter", { ...body, customQuestions: [body.customQuestions[0]] }), { status: 400 });
});

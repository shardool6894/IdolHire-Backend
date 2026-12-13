// AI follow-up questions, written live for each candidate.
//
// The examiner only chooses how many follow-ups each main question gets. The test then has that many follow-up
// SLOTS straight after the main question (see config/interviewTypes.js). When a candidate answers a question and the
// next slot is a follow-up, the AI writes that follow-up from THEIR answer: it judges how correct and deep the answer
// was, picks easy / medium / hard from that, and says why it asks. The result is stored on the attempt (followUps), so
// the candidate sees an ordinary question and the recruiter sees the question, its difficulty, the reason, the answer
// and the marks after the test.
const Attempt = require("../models/attempt");
const ai = require("./aiService");

// Used only when the AI can't write one (service down or busy), so a candidate is never stuck and is still graded
// like everyone else. Marked `fallback` so the recruiter can see it was not written from the answer.
const FALLBACK_QUESTIONS = [
  "Walk me through your reasoning in more detail: why did you choose that approach, and what alternatives did you consider?",
  "What are the main limitations or edge cases of the approach you described, and how would you handle them?",
  "How would your answer change if the requirements or the scale were very different?",
  "How would you check that your solution is correct, and what could go wrong in practice?",
];
const FALLBACK_REASON = "The AI could not write a follow-up from the answer, so a standard question was used.";

const isFollowUp = (questions, stage) => questions[stage]?.followUp === true;

// The written question this follow-up belongs to: the nearest earlier stage that is not itself a follow-up.
function mainStageOf(questions, stage) {
  let m = stage;
  while (m > 0 && isFollowUp(questions, m)) m--;
  return m;
}

// The follow-up slots right after `stage` that belong to the same group. When a candidate skips a question, these are
// not asked: there is no answer to build on.
function slotsAfter(questions, stage) {
  const slots = [];
  for (let s = stage + 1; isFollowUp(questions, s); s++) slots.push(s);
  return slots;
}

// What a stage looks like once the AI has written it (the slot merged with the stored question).
function resolved(slot, doc) {
  return {
    ...slot,
    prompt: doc.prompt,
    guidance: doc.guidance,
    difficulty: doc.difficulty,
    reason: doc.reason,
    basis: doc.basis,
    fallback: doc.fallback === true,
    notAsked: doc.notAsked === true,
  };
}

function fallbackDoc(stage, main, number) {
  return {
    stage,
    prompt: FALLBACK_QUESTIONS[(number - 1) % FALLBACK_QUESTIONS.length],
    guidance: main.guidance || "",
    difficulty: "medium",
    reason: FALLBACK_REASON,
    basis: "",
    fallback: true,
  };
}

// Writing the same stage twice (a reload racing the answer request) must cost one AI call.
const inFlight = new Map();

async function write(attempt, questions, stage) {
  const slot = questions[stage];
  const mainStage = mainStageOf(questions, stage);
  const main = questions[mainStage];
  const earlier = [];
  for (let s = mainStage + 1; s < stage; s++) {
    const doc = attempt.followUps?.find((f) => f.stage === s);
    earlier.push({ prompt: doc?.prompt ?? questions[s].prompt, answer: attempt.answers[s] });
  }

  try {
    const q = await ai.nextQuestion({
      main,
      mainAnswer: attempt.answers[mainStage],
      followUps: earlier,
      number: slot.followUpNumber,
      total: slot.followUpTotal,
    });
    return { stage, ...q, fallback: false };
  } catch (err) {
    console.error(`AI follow-up for stage ${stage} failed (${err.message}); using a standard question`);
    return fallbackDoc(stage, main, slot.followUpNumber);
  }
}

// The follow-up question at `stage`, written now if it hasn't been. `attempt` must already hold the answers before
// `stage`. Safe to call twice; never throws because of the AI (it falls back). Resolves to the merged question.
async function ensureFollowUp(attempt, questions, stage) {
  const slot = questions[stage];
  if (!slot?.followUp) return slot;
  const stored = attempt.followUps?.find((f) => f.stage === stage);
  if (stored) return resolved(slot, stored);

  const key = `${attempt._id}:${stage}`;
  if (!inFlight.has(key)) {
    const job = (async () => {
      const doc = await write(attempt, questions, stage);
      // Only the first writer wins: a second request for the same stage keeps the stored question.
      const saved = await Attempt.findOneAndUpdate(
        { _id: attempt._id, "followUps.stage": { $ne: stage } },
        { $push: { followUps: doc } },
        { returnDocument: "after", projection: "followUps" }
      );
      if (saved) return doc;
      const fresh = await Attempt.findById(attempt._id).select("followUps").lean();
      return fresh?.followUps?.find((f) => f.stage === stage) ?? doc;
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, job);
  }
  return resolved(slot, await inFlight.get(key));
}

// Records follow-up slots that are not asked because the candidate skipped the question before them.
const notAskedDocs = (stages) => stages.map((stage) => ({ stage, notAsked: true, reason: "Not asked: the candidate skipped an earlier question in this group." }));

module.exports = { ensureFollowUp, slotsAfter, notAskedDocs, mainStageOf, FALLBACK_QUESTIONS, FALLBACK_REASON };

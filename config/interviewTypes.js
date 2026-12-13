// The one place that decides which question-sequence domain belongs to which interview type.
// Used when listing sequences, when creating an assessment, and when a candidate joins, so the
// three can never disagree about what an "SDE" interview is allowed to contain.
//
// Note: "General" sequences are intentionally not mapped to either type. If you want them usable
// in both, change domainsFor() to return ["SDE", "General"] / ["Manufacturing", "General"].

const DOMAIN_FOR_TYPE = {
  SDE: "SDE",
  "Non-SDE": "Manufacturing",
  Aptitude: "Aptitude",
};

// Aptitude is no longer an interview type of its own: it is the first section of every SDE / Non-SDE
// interview (flow: Aptitude -> without AI -> with AI). "Aptitude" stays in DOMAIN_FOR_TYPE only so
// assessments created before this change keep working, and so the aptitude question banks can be listed.
const CREATABLE_TYPES = ["SDE", "Non-SDE"];
const INTERVIEW_TYPES = CREATABLE_TYPES;

const isInterviewType = (value) => typeof value === "string" && CREATABLE_TYPES.includes(value);
const APTITUDE_DOMAIN = "Aptitude";
const MAX_APTITUDE_QUESTIONS = 30;
const isCodingQuestion = (q) => Array.isArray(q?.coding?.testCases) && q.coding.testCases.length > 0;
const MAX_CODING_CHARS = 10_000;
const isMultipleChoice = (q) => Array.isArray(q?.options) && q.options.length > 0;
// 1 point for a multiple-choice question, 5 for a written one.
const maxScoreFor = (questions) => questions.reduce((sum, q) => sum + (isMultipleChoice(q) ? 1 : 5), 0);
// "aptitude" | "no-ai" | "ai" for question i of a built list.
const sectionOf = (questions, i) => (questions[i]?.aptitude === true ? "aptitude" : questions[i]?.aiAllowed === true ? "ai" : "no-ai");

const domainFor = (typeOfInterview) => DOMAIN_FOR_TYPE[typeOfInterview];

// True when a sequence (anything with a `domain`) is allowed in an interview of this type.
const sequenceMatchesType = (sequence, typeOfInterview) =>
  Boolean(sequence) && isInterviewType(typeOfInterview) && sequence.domain === domainFor(typeOfInterview);

// Aptitude interviews are multiple choice: graded automatically (no AI), no Helper, 1 point per question.
// Every other type is scored 0-5 per stage by the AI service.
const isAptitude = (typeOfInterview) => typeOfInterview === "Aptitude";
const maxScorePerStage = (typeOfInterview) => (isAptitude(typeOfInterview) ? 1 : 5);

// ---- 10-question AI split (SDE and Non-SDE) ----
// Part 1 (Q1-Q5) has the AI Helper locked; Part 2 (Q6-Q10) has it enabled. Each question carries an
// explicit `aiAllowed` boolean in its sequence, and the sequence must be exactly this shape.
const AI_SPLIT = Object.freeze({ noAi: 5, ai: 5, total: 10 });
const usesAiSplit = (typeOfInterview) => typeOfInterview === "SDE" || typeOfInterview === "Non-SDE";

// ---- Dynamic length ----
// The recruiter picks the number of questions. SDE / Non-SDE are split in half: the first ceil(n/2) have the
// Helper locked, the rest have it on. Seeded questions fill the slots from the sequence's no-AI and AI pools in
// order; a slot the pool can't fill must be supplied by the recruiter as a custom question.
const MAX_QUESTIONS = 50;
const splitFor = (total) => {
  const noAi = Math.ceil(total / 2);
  return { noAi, ai: total - noAi, total };
};
const noAiCount = (questions) => questions.filter((q) => q.aiAllowed !== true && q.aptitude !== true).length;

// The n question slots of an interview of a split type. `overrides` are { index, prompt, guidance, axis }.
// A slot with nothing seeded and no override has no `prompt`.
function buildSlots(seqQuestions, total, overrides = []) {
  const { noAi } = splitFor(total);
  const poolNo = seqQuestions.filter((q) => q.aiAllowed === false);
  const poolAi = seqQuestions.filter((q) => q.aiAllowed === true);
  const slots = Array.from({ length: total }, (_, i) => {
    const aiAllowed = i >= noAi;
    const src = aiAllowed ? poolAi[i - noAi] : poolNo[i];
    return src ? { ...src, aiAllowed } : { aiAllowed };
  });
  for (const o of overrides) {
    if (o.index >= 0 && o.index < total) {
      slots[o.index] = { aiAllowed: slots[o.index].aiAllowed, prompt: o.prompt, guidance: o.guidance, axis: o.axis, custom: true };
    }
  }
  return slots;
}

// ---- AI follow-up questions ----
// The examiner only picks HOW MANY follow-ups (0-4) each main written question gets, and every question can differ.
// The follow-up TEXT is written live, per candidate, by the AI from that candidate's own answer (services/followUps.js).
// Here each follow-up is just a slot placed straight after its main question, so the test length, the "no AI first,
// then AI" order and every score total are fixed up front: 5 main questions with 4 follow-ups each = 25 stages.
// A follow-up inherits its main question's aiAllowed. Coding and multiple-choice questions get none.
const MAX_FOLLOW_UPS = 4;
const MAX_TOTAL_QUESTIONS = 100; // main + follow-ups, a guard on grading load and test length
const canHaveFollowUps = (slot) => typeof slot?.prompt === "string" && slot.prompt.trim() !== "" && !isCodingQuestion(slot) && !isMultipleChoice(slot);

// `counts` = how many follow-ups after each main question: [n0, n1, ...], each 0-4 (missing = 0).
// Returns { value } (the cleaned list, [] when nobody wants follow-ups) or { error }.
function validateFollowUpCounts(counts, slots) {
  if (counts === undefined || counts === null) return { value: [] };
  if (!Array.isArray(counts)) return { error: "followUpCounts must be a list" };
  if (counts.length > slots.length) return { error: "followUpCounts has more entries than there are questions" };
  const perSlot = slots.map((_, i) => counts[i] ?? 0);
  for (let i = 0; i < perSlot.length; i++) {
    const n = perSlot[i];
    if (!Number.isInteger(n) || n < 0 || n > MAX_FOLLOW_UPS) return { error: `Follow-ups for question ${i + 1} must be a whole number from 1 to ${MAX_FOLLOW_UPS} (or 0 for none)` };
    if (n > 0 && !canHaveFollowUps(slots[i])) return { error: `Question ${i + 1} can't have follow-ups (coding and multiple-choice questions don't)` };
  }
  const total = slots.length + perSlot.reduce((a, b) => a + b, 0);
  if (total > MAX_TOTAL_QUESTIONS) {
    return { error: `That makes ${total} questions; the most a test can have is ${MAX_TOTAL_QUESTIONS}. Use fewer questions or fewer follow-ups.` };
  }
  return { value: perSlot.some((n) => n > 0) ? perSlot : [] };
}

// Main slots with one empty follow-up slot per wanted follow-up, placed straight after its main question.
// `followUpOf` is the main question's number among the written questions (0-based).
function expandWithFollowUps(slots, counts = []) {
  if (!counts.some((n) => n > 0)) return slots;
  return slots.flatMap((slot, i) => {
    const n = counts[i] ?? 0;
    const placeholders = Array.from({ length: n }, (_, k) => ({
      aiAllowed: slot.aiAllowed,
      axis: slot.axis,
      followUp: true,
      followUpOf: i,
      followUpNumber: k + 1,
      followUpTotal: n,
    }));
    return [slot, ...placeholders];
  });
}

// Error string when a built question list can't be run, else null.
function validateSlots(questions) {
  if (!Array.isArray(questions) || questions.length < 1) return "Has no questions";
  const missing = questions.findIndex((q) => !q.followUp && (typeof q.prompt !== "string" || !q.prompt.trim())); // follow-ups are written live
  if (missing !== -1) return `Question ${missing + 1} has no text`;
  const firstAi = questions.findIndex((q) => q.aiAllowed === true);
  if (firstAi !== -1 && questions.slice(firstAi).some((q) => q.aiAllowed !== true)) return "No-AI questions must come before AI questions";
  return null;
}

// Default-deny: the Helper is only available when the question says so explicitly AND the type allows it.
const isAiAllowed = (question, typeOfInterview) => usesAiSplit(typeOfInterview) && question?.aiAllowed === true;

// Returns an error string when the questions aren't Q1-Q5 aiAllowed:false then Q6-Q10 aiAllowed:true, else null.
function validateAiSplit(questions) {
  if (!Array.isArray(questions) || questions.length !== AI_SPLIT.total) {
    return `Must have exactly ${AI_SPLIT.total} questions (${AI_SPLIT.noAi} without AI, then ${AI_SPLIT.ai} with AI)`;
  }
  const ok = questions.every((q, i) => (i < AI_SPLIT.noAi ? q.aiAllowed === false : q.aiAllowed === true));
  return ok ? null : `Questions 1-${AI_SPLIT.noAi} must be aiAllowed:false and ${AI_SPLIT.noAi + 1}-${AI_SPLIT.total} aiAllowed:true`;
}

// Recruiter-written questions that replace seeded slots. A slot is a position 0-9; the slot keeps its
// aiAllowed value, so the 5 + 5 split and the total of 10 can never change.
// Returns { error } or { value } (cleaned, sorted by slot).
function validateQuestionOverrides(input, total = AI_SPLIT.total) {
  if (input === undefined || input === null) return { value: [] };
  if (!Array.isArray(input)) return { error: "customQuestions must be a list" };
  if (input.length > total) return { error: `You can supply at most ${total} questions` };
  const seen = new Set();
  const value = [];
  for (const item of input) {
    const slot = item?.index;
    if (!Number.isInteger(slot) || slot < 0 || slot >= total) return { error: `Each custom question needs a slot from 1 to ${total}` };
    if (seen.has(slot)) return { error: `Question ${slot + 1} is replaced more than once` };
    seen.add(slot);
    const clean = (v, max) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
    const prompt = typeof item.prompt === "string" ? item.prompt.trim() : "";
    if (!prompt) return { error: `Write the text for custom question ${slot + 1}` };
    if (prompt.length > 2000) return { error: `Custom question ${slot + 1} is too long (max 2000 characters)` };
    if (typeof item.guidance === "string" && item.guidance.trim().length > 2000) return { error: `Guidance for question ${slot + 1} is too long (max 2000 characters)` };
    value.push({ index: slot, prompt, guidance: clean(item.guidance, 2000), axis: clean(item.axis, 60) });
  }
  return { value: value.sort((a, b) => a.index - b.index) };
}

const sectionFor = (index, noAi = AI_SPLIT.noAi) => (index < noAi ? "no-ai" : "ai");

module.exports = {
  INTERVIEW_TYPES, CREATABLE_TYPES, isCodingQuestion, MAX_CODING_CHARS, APTITUDE_DOMAIN, MAX_APTITUDE_QUESTIONS, isMultipleChoice, maxScoreFor, sectionOf, isInterviewType, domainFor, sequenceMatchesType, isAptitude, maxScorePerStage,
  AI_SPLIT, MAX_QUESTIONS, MAX_FOLLOW_UPS, MAX_TOTAL_QUESTIONS, canHaveFollowUps, validateFollowUpCounts, expandWithFollowUps, splitFor, noAiCount, buildSlots, validateSlots, usesAiSplit, isAiAllowed, validateAiSplit, sectionFor, validateQuestionOverrides,
};
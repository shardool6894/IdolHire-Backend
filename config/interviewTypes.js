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

// ---- Examiner-approved follow-up questions ----
// The examiner picks 0-4 follow-ups for each main written question, and every question can have a different number. The AI drafts them, the examiner approves each one,
// and they are stored on the assessment. A candidate then gets every main question followed by its follow-ups:
// 5 main questions with 4 follow-ups each = 25 questions; with 1, 4, 0, 2 and 3 it is 15. A follow-up inherits its main question's aiAllowed, so
// the "no AI first, then AI" order never breaks. Coding and multiple-choice questions get none.
const MAX_FOLLOW_UPS = 4;
const MAX_TOTAL_QUESTIONS = 100; // main + follow-ups, a guard on grading load and test length
const canHaveFollowUps = (slot) => typeof slot?.prompt === "string" && slot.prompt.trim() !== "" && !isCodingQuestion(slot) && !isMultipleChoice(slot);

// `counts` is how many follow-ups the examiner wants after each main question: [n0, n1, ...], each 0-4 (missing = 0),
// and each question can differ. `input` is the flat list [{ index, prompt, guidance }] the examiner approved (order
// within a question is kept); question i must carry exactly counts[i] of them. Returns { value, counts } or { error }.
function validateFollowUps(input, counts, slots) {
  if (counts !== undefined && counts !== null && !Array.isArray(counts)) return { error: "followUpCounts must be a list" };
  if ((counts?.length ?? 0) > slots.length) return { error: "followUpCounts has more entries than there are questions" };
  const perSlot = slots.map((_, i) => counts?.[i] ?? 0);
  for (let i = 0; i < perSlot.length; i++) {
    const n = perSlot[i];
    if (!Number.isInteger(n) || n < 0 || n > MAX_FOLLOW_UPS) return { error: `Follow-ups for question ${i + 1} must be a whole number from 1 to ${MAX_FOLLOW_UPS} (or 0 for none)` };
    if (n > 0 && !canHaveFollowUps(slots[i])) return { error: `Question ${i + 1} can't have follow-ups (coding and multiple-choice questions don't)` };
  }
  const list = input ?? [];
  if (!Array.isArray(list)) return { error: "followUps must be a list" };

  const byIndex = new Map();
  for (const item of list) {
    const i = item?.index;
    if (!Number.isInteger(i) || i < 0 || i >= slots.length) return { error: "A follow-up points at a question that does not exist" };
    const prompt = typeof item.prompt === "string" ? item.prompt.trim() : "";
    if (!prompt) return { error: `A follow-up to question ${i + 1} has no text` };
    if (prompt.length > 2000) return { error: `A follow-up to question ${i + 1} is too long (max 2000 characters)` };
    const guidance = typeof item.guidance === "string" && item.guidance.trim() ? item.guidance.trim() : undefined;
    if (guidance && guidance.length > 2000) return { error: `Guidance for a follow-up to question ${i + 1} is too long (max 2000 characters)` };
    byIndex.set(i, [...(byIndex.get(i) ?? []), { index: i, prompt, guidance }]);
  }
  const value = [];
  for (let i = 0; i < slots.length; i++) {
    const got = byIndex.get(i) ?? [];
    if (got.length !== perSlot[i]) {
      return { error: `Question ${i + 1} needs exactly ${perSlot[i]} approved follow-up${perSlot[i] === 1 ? "" : "s"} (it has ${got.length})` };
    }
    value.push(...got);
  }
  if (slots.length + value.length > MAX_TOTAL_QUESTIONS) {
    return { error: `That makes ${slots.length + value.length} questions; the most a test can have is ${MAX_TOTAL_QUESTIONS}. Use fewer questions or fewer follow-ups.` };
  }
  return { value, counts: perSlot.some((n) => n > 0) ? perSlot : [] };
}

// Main slots with each one's follow-ups placed straight after it.
function expandWithFollowUps(slots, followUps = []) {
  if (!followUps.length) return slots;
  const by = new Map();
  for (const f of followUps) by.set(f.index, [...(by.get(f.index) ?? []), f]);
  return slots.flatMap((slot, i) => [
    slot,
    ...(by.get(i) ?? []).map((f) => ({ aiAllowed: slot.aiAllowed, prompt: f.prompt, guidance: f.guidance, axis: slot.axis, followUp: true, followUpOf: i })),
  ]);
}

// Error string when a built question list can't be run, else null.
function validateSlots(questions) {
  if (!Array.isArray(questions) || questions.length < 1) return "Has no questions";
  const missing = questions.findIndex((q) => typeof q.prompt !== "string" || !q.prompt.trim());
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
  AI_SPLIT, MAX_QUESTIONS, MAX_FOLLOW_UPS, MAX_TOTAL_QUESTIONS, canHaveFollowUps, validateFollowUps, expandWithFollowUps, splitFor, noAiCount, buildSlots, validateSlots, usesAiSplit, isAiAllowed, validateAiSplit, sectionFor, validateQuestionOverrides,
};
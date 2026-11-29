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

const INTERVIEW_TYPES = Object.keys(DOMAIN_FOR_TYPE);

const isInterviewType = (value) => typeof value === "string" && Object.hasOwn(DOMAIN_FOR_TYPE, value);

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
function validateQuestionOverrides(input) {
  if (input === undefined || input === null) return { value: [] };
  if (!Array.isArray(input)) return { error: "customQuestions must be a list" };
  if (input.length > AI_SPLIT.total) return { error: `You can replace at most ${AI_SPLIT.total} questions` };
  const seen = new Set();
  const value = [];
  for (const item of input) {
    const slot = item?.index;
    if (!Number.isInteger(slot) || slot < 0 || slot >= AI_SPLIT.total) return { error: "Each custom question needs a slot from 1 to 10" };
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

const sectionFor = (index) => (index < AI_SPLIT.noAi ? "no-ai" : "ai");

module.exports = {
  INTERVIEW_TYPES, isInterviewType, domainFor, sequenceMatchesType, isAptitude, maxScorePerStage,
  AI_SPLIT, usesAiSplit, isAiAllowed, validateAiSplit, sectionFor, validateQuestionOverrides,
};
const crypto = require("crypto");
const Assessment = require("../models/assessment");
const QuestionSequence = require("../models/questionSequence");
const { HttpError } = require("../middleware/errorHandler");
const {
  isInterviewType,
  domainFor,
  sequenceMatchesType,
  APTITUDE_DOMAIN,
  isMultipleChoice,
  usesAiSplit,
  validateQuestionOverrides,
  MAX_QUESTIONS,
  buildSlots,
  validateSlots,
  validateFollowUpCounts,
} = require("../config/interviewTypes");

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const MAX_MINUTES = 480;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars (no 0/O/1/I, zero modulo bias)

function generateToken() {
  const bytes = crypto.randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += ALPHABET[bytes[i] % ALPHABET.length];
    if (i === 3) out += "-";
  }
  return out;
}

function parseSchedule(body, current = {}) {
  const out = {};
  for (const key of ["startsAt", "endsAt"]) {
    const v = body[key];
    if (v === undefined) continue;
    if (v === null || v === "") {
      out[key] = null;
      continue;
    }
    const d = typeof v === "string" ? new Date(v) : null;
    if (!d || Number.isNaN(d.getTime())) {
      return { error: `${key === "startsAt" ? "Start" : "End"} time is not a valid date` };
    }
    out[key] = d;
  }

  const startsAt = "startsAt" in out ? out.startsAt : current.startsAt;
  const endsAt = "endsAt" in out ? out.endsAt : current.endsAt;
  if (endsAt && endsAt.getTime() <= Date.now()) return { error: "End time must be in the future" };
  if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) {
    return { error: "End time must be after the start time" };
  }
  return { value: out };
}

const MAX_SEQUENCES = 100;

// The sequence list is the same for every recruiter and only changes when sequences are seeded, so keep it a minute.
const SEQUENCE_CACHE_MS = 60_000;
const sequenceCache = new Map(); // typeOfInterview -> { at, promise }
function listSequencesForType(typeOfInterview) {
  const hit = sequenceCache.get(typeOfInterview);
  if (hit && Date.now() - hit.at < SEQUENCE_CACHE_MS) return hit.promise;
  const entry = { at: Date.now(), promise: loadSequencesForType(typeOfInterview) };
  sequenceCache.set(typeOfInterview, entry);
  entry.promise.catch(() => sequenceCache.get(typeOfInterview) === entry && sequenceCache.delete(typeOfInterview)); // never keep a failure
  return entry.promise;
}

async function loadSequencesForType(typeOfInterview) {
  if (!isInterviewType(typeOfInterview) && typeOfInterview !== "Aptitude") {
    throw new HttpError(400, "Pick an interview type");
  }

  let sequences = await QuestionSequence.find({ domain: domainFor(typeOfInterview) })
    .select("name questions.aiAllowed questions.prompt questions.axis questions.options questions.coding.testCases.sample")
    .sort("name")
    .limit(MAX_SEQUENCES)
    .lean();

  if (usesAiSplit(typeOfInterview)) {
    sequences = sequences.filter((s) => !validateSlots(buildSlots(s.questions, s.questions.length)));
  }

  return sequences.map((s) => ({
    id: s._id,
    name: s.name,
    questions: usesAiSplit(typeOfInterview)
      ? s.questions.map((q) => ({
          prompt: q.prompt,
          axis: q.axis ?? null,
          aiAllowed: q.aiAllowed === true,
          // Only written questions can have AI follow-ups; the form disables the choice for the others.
          written: !q.coding && !(q.options?.length > 0),
        }))
      : undefined,
  }));
}

// The main written questions of an assessment, before follow-ups: loads the sequence, checks it fits the interview
// type and the requested count, applies the recruiter's own questions. Shared by create and follow-up drafting.
// "Custom PDF" in the form: a test made only of the recruiter's own questions. Every assessment needs a sequence, so
// each interview type gets one with no questions and no Helper material, created the first time it is used.
// It has nothing seeded, so the list of sequences leaves it out and every slot must be supplied.
const CUSTOM_SEQUENCE = "custom";
async function customSequence(typeOfInterview) {
  return QuestionSequence.findOneAndUpdate(
    { name: `Custom PDF (${typeOfInterview})` },
    { $setOnInsert: { domain: domainFor(typeOfInterview), questions: [] } },
    { upsert: true, returnDocument: "after" }
  )
    .select("domain questions")
    .lean();
}

async function resolveMainSlots({ typeOfInterview, questionSequenceId, questionCount: requestedCount, customQuestions }) {
  const custom = questionSequenceId === CUSTOM_SEQUENCE;
  if (custom && !usesAiSplit(typeOfInterview)) throw new HttpError(400, "Pick a question sequence");
  const sequence = custom
    ? await customSequence(typeOfInterview)
    : await QuestionSequence.findById(questionSequenceId).select("domain questions").lean();
  if (!sequence) throw new HttpError(404, "Question sequence not found");

  if (!sequenceMatchesType(sequence, typeOfInterview)) {
    throw new HttpError(400, `That question sequence is for ${sequence.domain} interviews and can't be used in a ${typeOfInterview} assessment`);
  }

  if (usesAiSplit(typeOfInterview) && !custom) {
    const problem = validateSlots(buildSlots(sequence.questions, sequence.questions.length));
    if (problem) {
      throw new HttpError(400, `That question sequence can't be used for a ${typeOfInterview} interview: ${problem}`);
    }
  }

  const questionCount = requestedCount ?? (custom ? customQuestions?.length : sequence.questions.length);
  if (!Number.isInteger(questionCount) || questionCount < 1 || questionCount > MAX_QUESTIONS) {
    throw new HttpError(400, `Number of questions must be a whole number from 1 to ${MAX_QUESTIONS}`);
  }
  if (!usesAiSplit(typeOfInterview) && questionCount > sequence.questions.length) {
    throw new HttpError(400, `This sequence only has ${sequence.questions.length} questions`);
  }

  const overrides = validateQuestionOverrides(customQuestions, questionCount);
  if (overrides.error) throw new HttpError(400, overrides.error);
  if (overrides.value.length && !usesAiSplit(typeOfInterview)) {
    throw new HttpError(400, "Custom questions are only supported for SDE and Non-SDE interviews");
  }

  if (usesAiSplit(typeOfInterview)) {
    const problem = validateSlots(buildSlots(sequence.questions, questionCount, overrides.value));
    if (problem) {
      throw new HttpError(400, `${problem}. Write your own question for each slot the sequence can't fill.`);
    }
  }

  return { sequence, questionCount, overrides, slots: buildSlots(sequence.questions, questionCount, overrides.value) };
}

async function createAssessment(recruiterId, body) {
  const {
    questionSequenceId,
    durationMinutes,
    typeOfInterview,
    customQuestions,
    aptitudeSequenceId,
    questionCount: requestedCount,
    aptitudeCount: requestedApt,
    customAptitude = [],
  } = body;

  if (!isInterviewType(typeOfInterview)) {
    throw new HttpError(400, "Pick an interview type");
  }
  if (questionSequenceId !== CUSTOM_SEQUENCE && (typeof questionSequenceId !== "string" || !OBJECT_ID_RE.test(questionSequenceId))) {
    throw new HttpError(400, "Pick a question sequence");
  }
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > MAX_MINUTES) {
    throw new HttpError(400, `Duration must be a whole number from 1 to ${MAX_MINUTES} minutes`);
  }

  const schedule = parseSchedule(body);
  if (schedule.error) throw new HttpError(400, schedule.error);

  const { sequence, questionCount, overrides, slots } = await resolveMainSlots({ typeOfInterview, questionSequenceId, questionCount: requestedCount, customQuestions });

  const followUpCounts = validateFollowUpCounts(body.followUpCounts, slots);
  if (followUpCounts.error) throw new HttpError(400, followUpCounts.error);

  if (typeof aptitudeSequenceId !== "string" || !OBJECT_ID_RE.test(aptitudeSequenceId)) {
    throw new HttpError(400, "Pick an aptitude question set");
  }
  const aptSeq = await QuestionSequence.findById(aptitudeSequenceId).select("domain questions").lean();
  if (!aptSeq || aptSeq.domain !== APTITUDE_DOMAIN) {
    throw new HttpError(404, "Aptitude question set not found");
  }

  const aptPool = aptSeq.questions.filter(
    (q) => isMultipleChoice(q) && Number.isInteger(q.correctIndex) && q.correctIndex < q.options.length
  );
  const validCustom = (q) =>
    typeof q?.prompt === "string" && q.prompt.trim() && q.prompt.length <= 2000 &&
    Array.isArray(q.options) && q.options.length >= 2 && q.options.length <= 8 &&
    q.options.every((o) => typeof o === "string" && o.trim() && o.length <= 500) &&
    Number.isInteger(q.correctIndex) && q.correctIndex >= 0 && q.correctIndex < q.options.length;
  if (!Array.isArray(customAptitude) || !customAptitude.every(validCustom)) {
    throw new HttpError(400, "Each scanned MCQ needs text, 2 to 8 options and a correct answer");
  }
  const aptitudeCount = requestedApt ?? aptPool.length;
  if (!Number.isInteger(aptitudeCount) || aptitudeCount < 0 || aptitudeCount > aptPool.length) {
    throw new HttpError(400, `This set has ${aptPool.length} aptitude questions`);
  }
  if (aptitudeCount + customAptitude.length < 1) throw new HttpError(400, "Add at least one aptitude question");

  const aptitudeQuestions = [...aptPool.slice(0, aptitudeCount), ...customAptitude].map((q) => ({
    prompt: q.prompt,
    options: q.options,
    correctIndex: q.correctIndex,
    axis: q.axis,
    guidance: q.guidance,
  }));

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const assessment = await Assessment.create({
        recruiter: recruiterId,
        typeOfInterview,
        questionSequence: sequence._id,
        durationMinutes,
        questionCount,
        questionOverrides: overrides.value,
        followUpCounts: followUpCounts.value,
        aptitudeQuestions,
        ...schedule.value,
        token: generateToken(),
      });
      await assessment.populate("questionSequence", "name");
      return assessment.toPublic();
    } catch (err) {
      if (err.code !== 11000) throw err;
    }
  }

  throw new HttpError(500, "Could not generate a unique token, please try again");
}

async function updateAssessment(assessment, body) {
  const { status } = body;
  if (status !== undefined && status !== "OPEN" && status !== "CLOSED") {
    throw new HttpError(400, "Status must be OPEN or CLOSED");
  }

  const schedule = parseSchedule(body, assessment);
  if (schedule.error) throw new HttpError(400, schedule.error);
  if (status === undefined && !Object.keys(schedule.value).length) {
    throw new HttpError(400, "Nothing to update");
  }

  if (status) assessment.status = status;
  Object.assign(assessment, schedule.value);
  await assessment.save();
  return assessment.toPublic();
}

module.exports = {
  OBJECT_ID_RE,
  generateToken,
  listSequencesForType,
  createAssessment,
  updateAssessment,
};
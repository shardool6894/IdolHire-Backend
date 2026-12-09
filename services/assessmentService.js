const crypto = require("crypto");
const Assessment = require("../models/assessment");
const QuestionSequence = require("../models/questionSequence");
const { HttpError } = require("../middleware/errorHandler");
const ai = require("./aiService");
const {
  isInterviewType,
  domainFor,
  sequenceMatchesType,
  APTITUDE_DOMAIN,
  MAX_APTITUDE_QUESTIONS,
  isMultipleChoice,
  usesAiSplit,
  validateQuestionOverrides,
  MAX_QUESTIONS,
  buildSlots,
  validateSlots,
  canHaveFollowUps,
  validateFollowUps,
  MAX_FOLLOW_UPS,
  MAX_TOTAL_QUESTIONS,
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
    .select("name questions.aiAllowed questions.prompt questions.axis")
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
      ? s.questions.map((q) => ({ prompt: q.prompt, axis: q.axis ?? null, aiAllowed: q.aiAllowed === true }))
      : undefined,
  }));
}

// The main written questions of an assessment, before follow-ups: loads the sequence, checks it fits the interview
// type and the requested count, applies the recruiter's own questions. Shared by create and follow-up drafting.
async function resolveMainSlots({ typeOfInterview, questionSequenceId, questionCount: requestedCount, customQuestions }) {
  const sequence = await QuestionSequence.findById(questionSequenceId).select("domain questions").lean();
  if (!sequence) throw new HttpError(404, "Question sequence not found");

  if (!sequenceMatchesType(sequence, typeOfInterview)) {
    throw new HttpError(400, `That question sequence is for ${sequence.domain} interviews and can't be used in a ${typeOfInterview} assessment`);
  }

  if (usesAiSplit(typeOfInterview)) {
    const problem = validateSlots(buildSlots(sequence.questions, sequence.questions.length));
    if (problem) {
      throw new HttpError(400, `That question sequence can't be used for a ${typeOfInterview} interview: ${problem}`);
    }
  }

  const questionCount = requestedCount ?? sequence.questions.length;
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

// Runs `fn` over `items` with at most `limit` in flight, so one request can't flood the AI service.
async function mapLimited(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    })
  );
  return out;
}

const textList = (v, max) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim().slice(0, 1500)).slice(0, max) : []);

// Drafts follow-up questions for the examiner to approve (nothing is saved here). The body is the assessment form so
// far (type, sequence, count, own questions) plus `followUpCounts`: how many follow-ups each main question should get,
// [n for Q1, n for Q2, ...], each 0-4 and free to differ. Only questions with a count above 0 are drafted.
// With `regenerate` it redoes one main question instead: { index, count (1-4), existing: [approved ones to keep],
// rejected: [turned-down ones], note }.
// Resolves to { followUps: [{ index, items: [{ prompt, guidance }] }], failed: [{ index, message }],
// skipped: [index of a coding / multiple-choice question that was given a count but can't have follow-ups] }.
async function draftFollowUps(body) {
  const { typeOfInterview, questionSequenceId, questionCount, customQuestions, regenerate, followUpCounts } = body;
  if (!isInterviewType(typeOfInterview)) throw new HttpError(400, "Pick an interview type");
  if (typeof questionSequenceId !== "string" || !OBJECT_ID_RE.test(questionSequenceId)) throw new HttpError(400, "Pick a question sequence");
  const badCount = (n) => !Number.isInteger(n) || n < 1 || n > MAX_FOLLOW_UPS;
  if (regenerate && badCount(regenerate.count ?? 1)) throw new HttpError(400, `Follow-ups per question must be a whole number from 1 to ${MAX_FOLLOW_UPS}`);
  if (!regenerate && !Array.isArray(followUpCounts)) throw new HttpError(400, "Choose how many follow-ups each question should get");

  const { slots } = await resolveMainSlots({ typeOfInterview, questionSequenceId, questionCount, customQuestions });
  const wanted = regenerate ? [] : slots.map((_, i) => followUpCounts[i] ?? 0);
  if (wanted.some((n) => !Number.isInteger(n) || n < 0 || n > MAX_FOLLOW_UPS)) {
    throw new HttpError(400, `Follow-ups per question must be a whole number from 1 to ${MAX_FOLLOW_UPS} (or 0 for none)`);
  }
  if (followUpCounts?.length > slots.length) throw new HttpError(400, "followUpCounts has more entries than there are questions");

  const targets = regenerate
    ? slots.map((slot, index) => ({ slot, index, count: regenerate.count ?? 1 })).filter((t) => t.index === regenerate.index && canHaveFollowUps(t.slot))
    : slots.map((slot, index) => ({ slot, index, count: wanted[index] })).filter((t) => t.count > 0 && canHaveFollowUps(t.slot));
  const skipped = regenerate ? [] : slots.map((slot, index) => index).filter((i) => wanted[i] > 0 && !canHaveFollowUps(slots[i]));
  if (regenerate && !targets.length) throw new HttpError(400, "That question can't have follow-ups");
  if (!targets.length) throw new HttpError(400, "Choose at least 1 follow-up for a written question");

  const total = slots.length + (regenerate ? 0 : targets.reduce((sum, t) => sum + t.count, 0));
  if (total > MAX_TOTAL_QUESTIONS) {
    throw new HttpError(400, `That would make ${total} questions; the most a test can have is ${MAX_TOTAL_QUESTIONS}. Use fewer questions or fewer follow-ups.`);
  }

  const draft = async ({ slot, index, count }, extra = {}) => {
    try {
      return { index, items: await ai.generateFollowUps({ main: slot, count, ...extra }) };
    } catch (err) {
      return { index, failed: err.message || "Could not draft follow-ups" };
    }
  };

  const results = regenerate
    ? [
        await draft(targets[0], {
          existing: textList(regenerate.existing, MAX_FOLLOW_UPS),
          rejected: textList(regenerate.rejected, 10),
          note: typeof regenerate.note === "string" ? regenerate.note.trim().slice(0, 300) : undefined,
        }),
      ]
    : await mapLimited(targets, 4, (t) => draft(t));

  // Only a total failure is an error: a few failed questions can be retried one by one from the form.
  if (results.every((r) => r.failed)) throw new HttpError(502, results[0].failed);
  return {
    followUps: results.filter((r) => r.items).map(({ index, items }) => ({ index, items })),
    failed: results.filter((r) => r.failed).map(({ index, failed }) => ({ index, message: failed })),
    skipped,
  };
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
  } = body;

  if (!isInterviewType(typeOfInterview)) {
    throw new HttpError(400, "Pick an interview type");
  }
  if (typeof questionSequenceId !== "string" || !OBJECT_ID_RE.test(questionSequenceId)) {
    throw new HttpError(400, "Pick a question sequence");
  }
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > MAX_MINUTES) {
    throw new HttpError(400, `Duration must be a whole number from 1 to ${MAX_MINUTES} minutes`);
  }

  const schedule = parseSchedule(body);
  if (schedule.error) throw new HttpError(400, schedule.error);

  const { questionCount, overrides, slots } = await resolveMainSlots({ typeOfInterview, questionSequenceId, questionCount: requestedCount, customQuestions });

  const followUps = validateFollowUps(body.followUps, body.followUpCounts, slots);
  if (followUps.error) throw new HttpError(400, followUps.error);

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
  const maxApt = Math.min(aptPool.length, MAX_APTITUDE_QUESTIONS);
  const aptitudeCount = requestedApt ?? aptPool.length;
  if (!Number.isInteger(aptitudeCount) || aptitudeCount < 1 || aptitudeCount > maxApt) {
    throw new HttpError(400, `Aptitude questions must be a whole number from 1 to ${maxApt}`);
  }

  const aptitudeQuestions = aptPool.slice(0, aptitudeCount).map((q) => ({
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
        questionSequence: questionSequenceId,
        durationMinutes,
        questionCount,
        questionOverrides: overrides.value,
        followUpCounts: followUps.counts,
        followUps: followUps.value,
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
  draftFollowUps,
  updateAssessment,
};
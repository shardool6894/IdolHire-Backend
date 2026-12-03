const crypto = require("crypto");
const Assessment = require("../models/assessment");
const QuestionSequence = require("../models/questionSequence");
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

async function listSequencesForType(typeOfInterview) {
  if (!isInterviewType(typeOfInterview) && typeOfInterview !== "Aptitude") {
    return { ok: false, status: 400, error: "Pick an interview type" };
  }

  let sequences = await QuestionSequence.find({ domain: domainFor(typeOfInterview) })
    .select("name questions.aiAllowed questions.prompt questions.axis")
    .sort("name")
    .lean();

  if (usesAiSplit(typeOfInterview)) {
    sequences = sequences.filter((s) => !validateSlots(buildSlots(s.questions, s.questions.length)));
  }

  return {
    ok: true,
    data: sequences.map((s) => ({
      id: s._id,
      name: s.name,
      questions: usesAiSplit(typeOfInterview)
        ? s.questions.map((q) => ({ prompt: q.prompt, axis: q.axis ?? null, aiAllowed: q.aiAllowed === true }))
        : undefined,
    })),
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
    return { ok: false, status: 400, error: "Pick an interview type" };
  }
  if (typeof questionSequenceId !== "string" || !OBJECT_ID_RE.test(questionSequenceId)) {
    return { ok: false, status: 400, error: "Pick a question sequence" };
  }
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > MAX_MINUTES) {
    return { ok: false, status: 400, error: `Duration must be a whole number from 1 to ${MAX_MINUTES} minutes` };
  }

  const schedule = parseSchedule(body);
  if (schedule.error) return { ok: false, status: 400, error: schedule.error };

  const sequence = await QuestionSequence.findById(questionSequenceId).select("domain questions").lean();
  if (!sequence) return { ok: false, status: 404, error: "Question sequence not found" };

  if (!sequenceMatchesType(sequence, typeOfInterview)) {
    return {
      ok: false,
      status: 400,
      error: `That question sequence is for ${sequence.domain} interviews and can't be used in a ${typeOfInterview} assessment`,
    };
  }

  if (usesAiSplit(typeOfInterview)) {
    const problem = validateSlots(buildSlots(sequence.questions, sequence.questions.length));
    if (problem) {
      return {
        ok: false,
        status: 400,
        error: `That question sequence can't be used for a ${typeOfInterview} interview: ${problem}`,
      };
    }
  }

  const questionCount = requestedCount ?? sequence.questions.length;
  if (!Number.isInteger(questionCount) || questionCount < 1 || questionCount > MAX_QUESTIONS) {
    return { ok: false, status: 400, error: `Number of questions must be a whole number from 1 to ${MAX_QUESTIONS}` };
  }
  if (!usesAiSplit(typeOfInterview) && questionCount > sequence.questions.length) {
    return { ok: false, status: 400, error: `This sequence only has ${sequence.questions.length} questions` };
  }

  const overrides = validateQuestionOverrides(customQuestions, questionCount);
  if (overrides.error) return { ok: false, status: 400, error: overrides.error };
  if (overrides.value.length && !usesAiSplit(typeOfInterview)) {
    return { ok: false, status: 400, error: "Custom questions are only supported for SDE and Non-SDE interviews" };
  }

  if (usesAiSplit(typeOfInterview)) {
    const problem = validateSlots(buildSlots(sequence.questions, questionCount, overrides.value));
    if (problem) {
      return {
        ok: false,
        status: 400,
        error: `${problem}. Write your own question for each slot the sequence can't fill.`,
      };
    }
  }

  if (typeof aptitudeSequenceId !== "string" || !OBJECT_ID_RE.test(aptitudeSequenceId)) {
    return { ok: false, status: 400, error: "Pick an aptitude question set" };
  }
  const aptSeq = await QuestionSequence.findById(aptitudeSequenceId).select("domain questions").lean();
  if (!aptSeq || aptSeq.domain !== APTITUDE_DOMAIN) {
    return { ok: false, status: 404, error: "Aptitude question set not found" };
  }

  const aptPool = aptSeq.questions.filter(
    (q) => isMultipleChoice(q) && Number.isInteger(q.correctIndex) && q.correctIndex < q.options.length
  );
  const maxApt = Math.min(aptPool.length, MAX_APTITUDE_QUESTIONS);
  const aptitudeCount = requestedApt ?? aptPool.length;
  if (!Number.isInteger(aptitudeCount) || aptitudeCount < 1 || aptitudeCount > maxApt) {
    return { ok: false, status: 400, error: `Aptitude questions must be a whole number from 1 to ${maxApt}` };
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
        aptitudeQuestions,
        ...schedule.value,
        token: generateToken(),
      });
      await assessment.populate("questionSequence", "name");
      return { ok: true, status: 201, data: assessment.toPublic() };
    } catch (err) {
      if (err.code !== 11000) throw err;
    }
  }

  return { ok: false, status: 500, error: "Could not generate a unique token, please try again" };
}

async function updateAssessment(assessment, body) {
  const { status } = body;
  if (status !== undefined && status !== "OPEN" && status !== "CLOSED") {
    return { ok: false, status: 400, error: "Status must be OPEN or CLOSED" };
  }

  const schedule = parseSchedule(body, assessment);
  if (schedule.error) return { ok: false, status: 400, error: schedule.error };
  if (status === undefined && !Object.keys(schedule.value).length) {
    return { ok: false, status: 400, error: "Nothing to update" };
  }

  if (status) assessment.status = status;
  Object.assign(assessment, schedule.value);
  await assessment.save();
  return { ok: true, data: assessment.toPublic() };
}

module.exports = {
  OBJECT_ID_RE,
  generateToken,
  listSequencesForType,
  createAssessment,
  updateAssessment,
};
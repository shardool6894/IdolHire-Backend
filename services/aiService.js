const { HttpError } = require("../middleware/errorHandler");
// Client for the separate Python AI service (the idolHire-AI repo).
// Needs AI_SERVICE_URL (e.g. http://localhost:8100) and AI_SERVICE_KEY (must match the service's).
// Every error thrown here has a user-safe `message` and an HTTP `status` for the controller to relay.

// Grading runs in the background (nobody waits on it) and queues behind the Helper when the model is busy, so give it room.
const TIMEOUT_MS = { helper: 30_000, evaluate: 300_000, finalize: 300_000, nextq: Number(process.env.FOLLOWUP_TIMEOUT_MS) || 8_000, extract: 120_000 };

class AiServiceError extends HttpError {
  constructor(message, status = 502) {
    super(status, message);
    this.name = "AiServiceError";
  }
}

// `body` is sent as JSON, or as it is when it is a file (a Buffer) with its `contentType`.
async function post(path, body, label, contentType) {
  const base = process.env.AI_SERVICE_URL;
  if (!base) throw new AiServiceError("The AI service isn't set up on this server", 503);

  let res;
  try {
    res = await fetch(`${base.replace(/\/$/, "")}${path}`, {
      method: "POST",
      headers: { "content-type": contentType || "application/json", "x-ai-key": process.env.AI_SERVICE_KEY || "" },
      body: contentType ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS[label]),
    });
  } catch (err) {
    console.error(`AI service ${path} unreachable: ${err.name}`);
    throw new AiServiceError(
      err.name === "TimeoutError" ? "The AI service took too long to respond" : "Couldn't reach the AI service"
    );
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // 401 = AI_SERVICE_KEY differs between the two servers; 422 = we sent something the service rejects.
    console.error(`AI service ${path} -> ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
    // 503/429 are the service's own "busy, try again" answers, so pass those on.
    const busy = res.status === 503 || res.status === 429;
    // An upload the service can't use (no text, locked PDF) comes back with a message written for the user.
    if (contentType && res.status === 400 && data.error) throw new AiServiceError(data.error, 400);
    throw new AiServiceError(busy ? data.error || "The AI service is busy" : "The AI service had a problem", busy ? res.status : 502);
  }
  return data;
}

// Hint for the current stage. Resolves to { reply, tokens } (tokens = what the model call used).
// `sequence` is a QuestionSequence document, `history` is this stage's
// earlier chat as [{ role: "candidate" | "helper", content }]. Sends only the question text and the
// sequence's background material: never the recruiter's guidance.
async function askHelper({ sequence, prompt, history, message }) {
  const data = await post(
    "/helper",
    {
      prompt,
      sequence: { id: String(sequence._id), title: sequence.name, source_material: sequence.sourceMaterial || null },
      history,
      message,
    },
    "helper"
  );
  if (typeof data.reply !== "string" || !data.reply.trim()) throw new AiServiceError("The Helper didn't return an answer");
  return { reply: data.reply, tokens: Number.isFinite(data.tokens) ? Math.max(0, Math.round(data.tokens)) : 0 };
}

// Scores one written answer 0-5. `question` is a stage from the sequence, `previous` the already-graded
// earlier stages as [{ stage, axis, score, rationale }]. Always asks for a final score (force_final),
// so the service never replies with a follow-up question.
async function evaluateAnswer({ question, answer, previous }) {
  const data = await post(
    "/evaluate",
    {
      question: {
        prompt: question.prompt,
        guidance: question.guidance || null,
        trap_claim: question.trapClaim || null,
        axis: question.axis || null,
      },
      answer,
      previous: previous.map((p) => ({
        order_index: p.stage + 1,
        stage_type: p.axis || "Answer Quality",
        score: p.score,
        rationale: p.rationale,
      })),
      force_final: true,
    },
    "evaluate"
  );
  if (data.decision !== "final" || !Number.isInteger(data.score)) throw new AiServiceError("The AI service returned no score");
  return { score: data.score, rationale: data.rationale };
}

// Closing summary: overall feedback plus how well the candidate used the Helper.
// `stages` is [{ stage, axis, score, rationale }], `helperMessages` is [{ role, content }].
async function finalizeSession({ stages, helperMessages }) {
  const data = await post(
    "/finalize",
    {
      stages: stages.map((s) => ({ stage: s.stage, axis: s.axis || null, score: s.score, rationale: s.rationale })),
      helper_messages: helperMessages,
    },
    "finalize"
  );
  return {
    overallFeedback: data.overall_feedback,
    improvementAreas: Array.isArray(data.improvement_areas) ? data.improvement_areas.filter((x) => typeof x === "string").slice(0, 4) : [],
    aiSteeringScore: data.ai_steering_score,
    aiSteeringRationale: data.ai_steering_rationale,
  };
}

// The next follow-up for a main question, written from THIS candidate's latest answer. Uses the same model as grading.
// `main` is { prompt, guidance, axis }; `followUps` is [{ prompt, answer }] already asked for it; `number` is which
// follow-up this is and `total` how many the examiner chose. A candidate waits for this call, so it has a short timeout
// and the caller falls back to a standard question when it fails.
// Resolves to { prompt, guidance, difficulty: "easy"|"medium"|"hard", reason, basis }.
async function nextQuestion({ main, mainAnswer, followUps, number, total }) {
  const data = await post(
    "/next-question",
    {
      main: { prompt: main.prompt, guidance: main.guidance || null, axis: main.axis || null },
      main_answer: mainAnswer || "",
      followups: followUps.map((f) => ({ prompt: f.prompt, answer: f.answer || "" })),
      number,
      total,
    },
    "nextq"
  );
  if (typeof data.prompt !== "string" || !data.prompt.trim()) throw new AiServiceError("The AI didn't return a follow-up question");
  return {
    prompt: data.prompt.trim(),
    guidance: typeof data.guidance === "string" ? data.guidance.trim() : "",
    difficulty: ["easy", "medium", "hard"].includes(data.difficulty) ? data.difficulty : "medium",
    reason: typeof data.reason === "string" ? data.reason.trim().slice(0, 500) : "",
    basis: typeof data.assessment === "string" ? data.assessment.trim().slice(0, 800) : "",
  };
}

// Splits a recruiter's question sheet (PDF bytes) into questions: { questions: [{ prompt, guidance }], truncated }.
async function extractQuestions(pdf, type = "application/pdf") {
  const data = await post("/questions/extract", pdf, "extract", type);
  if (!Array.isArray(data.questions)) throw new AiServiceError("The AI service returned no questions");
  return {
    questions: data.questions
      .filter((q) => typeof q?.prompt === "string" && q.prompt.trim())
      .map((q) => ({
        prompt: q.prompt.trim(),
        guidance: typeof q.guidance === "string" ? q.guidance.trim() : "",
        options: Array.isArray(q.options) ? q.options.filter((o) => typeof o === "string") : [],
        correctIndex: Number.isInteger(q.correctIndex) ? q.correctIndex : null,
      })),
    truncated: data.truncated === true,
  };
}

module.exports = { AiServiceError, extractQuestions, askHelper, evaluateAnswer, finalizeSession, nextQuestion };

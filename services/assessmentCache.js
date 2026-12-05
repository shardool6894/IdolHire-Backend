// Short-lived in-process cache of assessments (with their question sequence) for the candidate hot paths.
// Joining, answering and submitting each used to re-read the assessment AND its whole sequence from the database
// on every request, which at exam scale is most of the database load. An assessment's questions never change
// after it is created; only its status and schedule do, and those writes call invalidateAssessment().
//
// The cached documents are shared by every request: treat them as read-only (never save() them).
// Not found and failures are never cached. With several API instances a status change can take up to the TTL to
// reach the other instances.
const Assessment = require("../models/assessment");
const QuestionSequence = require("../models/questionSequence");
const { onInvalidate, publishInvalidate } = require("./cacheBus");

const BY_ID_TTL_MS = 30_000;
const BY_TOKEN_TTL_MS = 10_000; // joins check status/schedule, so keep this short
const MAX_ENTRIES = 200;

function makeCache(ttlMs) {
  const map = new Map(); // key -> { at, promise }
  return {
    map,
    get(key, load) {
      let entry = map.get(key);
      if (!entry || Date.now() - entry.at >= ttlMs) {
        if (map.size >= MAX_ENTRIES) map.delete(map.keys().next().value); // oldest first
        entry = { at: Date.now(), promise: load() };
        map.set(key, entry);
        const drop = () => map.get(key) === entry && map.delete(key);
        entry.promise.then((v) => v || drop(), drop);
      }
      return entry.promise;
    },
  };
}

const byId = makeCache(BY_ID_TTL_MS);
const byToken = makeCache(BY_TOKEN_TTL_MS);

async function hydrate(query) {
  const raw = await query.lean().exec();
  if (!raw) return null;
  const { questionSequence, ...rest } = raw;
  const doc = Assessment.hydrate(rest);
  if (questionSequence) doc.questionSequence = QuestionSequence.hydrate(questionSequence); // marks the path as populated
  return doc;
}

const getAssessmentById = (id) => byId.get(String(id), () => hydrate(Assessment.findById(id).populate("questionSequence")));

const getOpenAssessmentByToken = (token) =>
  byToken.get(token, () => hydrate(Assessment.findOne({ token, status: "OPEN" }).populate("questionSequence")));

const dropAssessment = (id) => {
  byId.map.delete(String(id));
  byToken.map.clear(); // tokens are cheap to reload; clearing avoids tracking id -> token
};
onInvalidate("assessment", dropAssessment); // another API instance changed this assessment

// Call after any write to an assessment (status, schedule, ...): drops it here and tells the other instances.
function invalidateAssessment(id) {
  dropAssessment(id);
  publishInvalidate("assessment", id);
}

module.exports = { getAssessmentById, getOpenAssessmentByToken, invalidateAssessment };

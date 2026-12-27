const { isMultipleChoice, sectionOf } = require("../config/interviewTypes");

// What the submission screen charts: points per topic. A topic is a question's rubric axis where it has one,
// otherwise the question itself, with its AI follow-ups counted in. Only the label and the points leave the
// server: no guidance, grader comments or correct options.
function topicScores(questions, attempt) {
  const topics = new Map();
  let last = null;
  questions.forEach((q, i) => {
    const section = sectionOf(questions, i);
    const key = q.followUp && last ? last : `${section}|${q.axis || `Q${i + 1}`}`;
    last = key;
    const answered = i < attempt.answers.length;
    if (!topics.has(key)) {
      // A question the candidate never reached is not quoted to them.
      const words = answered ? String(q.prompt ?? "").split(/\s+/) : [];
      const short = words.length > 8 ? `${words.slice(0, 8).join(" ")}\u2026` : words.join(" ");
      topics.set(key, { key, section, label: q.axis || short || `Question ${i + 1}`, score: 0, max: 0 });
    }
    const evaluation = attempt.evaluations.find((e) => e.stage === i);
    if (!evaluation && answered) return; // still waiting for its score
    const topic = topics.get(key);
    topic.score += evaluation?.score ?? 0;
    topic.max += isMultipleChoice(q) ? 1 : 5;
  });
  return [...topics.values()];
}

module.exports = { topicScores };

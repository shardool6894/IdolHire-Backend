// Row builders for the recruiter data exports. Pure functions (no database access) so they are easy to test.

const qId = (questions, stage) => String(questions[stage]?._id ?? `custom-Q${stage + 1}`);

// AI interaction data: one row per candidate prompt, paired with the Helper's reply to it.
// "Interaction number" counts the candidate's Helper exchanges across the whole attempt, starting at 1.
function aiInteractionRows(attempt, questions) {
  const msgs = attempt.helperMessages ?? [];
  const rows = [];
  msgs.forEach((m, i) => {
    if (m.role !== "candidate") return;
    const reply = msgs.slice(i + 1).find((x) => x.stage === m.stage && x.role === "helper");
    rows.push({
      questionId: qId(questions, m.stage),
      question: m.stage + 1,
      prompt: m.content,
      response: reply?.content ?? "",
      timestamp: m.at ? new Date(m.at).toISOString() : "",
      interaction: rows.length + 1,
    });
  });
  return rows;
}

const FENCE = /^```([^\n`]*)\n([\s\S]*?)\n?```\s*$/;

// Coding data: one row per answer submitted as code. For test-case questions "test results" is the graded
// pass count; for older free-form questions it is how the candidate's last Run on that question ended.
function codingRows(attempt, questions) {
  const rows = [];
  (attempt.answers ?? []).forEach((answer, stage) => {
    const m = typeof answer === "string" ? answer.trimStart().match(FENCE) : null;
    if (!m) return;
    const runs = (attempt.codeRuns ?? []).filter((r) => r.stage === stage);
    const last = runs[runs.length - 1];
    const graded = (attempt.testResults ?? []).find((r) => r.stage === stage);
    rows.push({
      questionId: qId(questions, stage),
      question: stage + 1,
      code: m[2],
      language: m[1].trim(),
      testResults: graded
        ? `${graded.passed}/${graded.total} test cases passed`
        : !last ? "Not run" : last.error ? `Failed: ${last.status || "error"}` : "Ran without errors",
      output: last?.output ?? "",
      runs: runs.length,
      executionMs: last?.timeMs ?? "",
    });
  });
  return rows;
}

module.exports = { aiInteractionRows, codingRows };

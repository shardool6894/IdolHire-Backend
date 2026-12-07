const Attempt = require("../models/attempt");
const User = require("../models/user");
const CodeRun = require("../models/codeRun");
const { maxScoreFor, usesAiSplit } = require("../config/interviewTypes");
const { totalScore, attemptStatus, splitBreakdown } = require("./assessmentAnalyticsService");

function csvCell(value) {
  let s = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const formatDuration = (from, to) => {
  if (!from || !to) return "";
  const secs = Math.max(0, Math.round((new Date(to) - new Date(from)) / 1000));
  return `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s`;
};

const csvLine = (cells) => cells.map(csvCell).join(",");

// Streams the file instead of building it in memory: an export of 10,000 attempts with full answers is hundreds of MB.
// `writeRows(write)` calls write(rows) for each batch.
async function streamCsv(res, filename, header, writeRows) {
  res.set({
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename}.csv"`,
    "Cache-Control": "no-store",
  });
  res.write("\uFEFF" + csvLine(header) + "\r\n");
  try {
    await writeRows((rows) => rows.length && res.write(rows.map(csvLine).join("\r\n") + "\r\n"));
  } catch (err) {
    // Headers are already sent, so the best we can do is end the stream; the client sees a truncated file.
    console.error(`CSV export failed: ${err.message}`);
  }
  res.end();
}

const MAX_EXPORT_ATTEMPTS = 10000;
const PAGE = 500;

// Attempts of an assessment in pages of PAGE (oldest first), each with its candidate document (null if deleted).
// Memory stays bounded by one page, whatever the assessment size.
async function eachAttemptPage(assessmentId, { select, userFields, withRuns = false }, handle) {
  let last = null;
  let seen = 0;
  while (seen < MAX_EXPORT_ATTEMPTS) {
    const page = await Attempt.find({ assessment: assessmentId, ...(last && { _id: { $gt: last } }) })
      .select(select)
      .sort({ _id: 1 })
      .limit(Math.min(PAGE, MAX_EXPORT_ATTEMPTS - seen))
      .lean();
    if (!page.length) return;
    last = page.at(-1)._id;
    seen += page.length;
    const users = await User.find({ _id: { $in: page.map((a) => a.candidate) } }).select(userFields).lean();
    const byId = new Map(users.map((u) => [String(u._id), u]));
    // Runs now live in their own collection; runs saved inside older attempts (a.codeRuns) are kept in front.
    const runsBy = new Map();
    if (withRuns) {
      for (const r of await CodeRun.find({ attempt: { $in: page.map((a) => a._id) } }).sort({ at: 1 }).lean()) {
        const key = String(r.attempt);
        runsBy.set(key, [...(runsBy.get(key) ?? []), r]);
      }
    }
    await handle(
      page.map((a) => ({
        ...a,
        ...(withRuns && { codeRuns: [...(a.codeRuns ?? []), ...(runsBy.get(String(a._id)) ?? [])] }),
        candidate: byId.get(String(a.candidate)) ?? null,
      }))
    );
    if (page.length < PAGE) return;
  }
}

async function sendResultsCsv(res, assessment) {
  const now = new Date();
  const effective = assessment.effectiveQuestions();
  const total = effective.length;
  const split = usesAiSplit(assessment.typeOfInterview);
  const part = (p) => (p && p.score != null ? `${p.score}/${p.maxScore}` : "");
  const statusLabels = { complete: "Submitted", in_progress: "In progress", expired: "Time expired" };

  const header = [
    "Candidate ID", "Name", "Email", "Mode", "Score", "Max score", "Aptitude score", "Score without AI", "Score with AI",
    "Started at", "Submitted at", "Time taken", "Submission status", "Questions answered",
    "AI questions asked", "AI tokens used",
  ];

  const toRow = (a) => {
    const breakdown = splitBreakdown(a, effective, assessment.typeOfInterview);
    return [
      a.candidate?._id ?? "",
      a.candidate?.name ?? "(deleted user)",
      a.candidate?.email ?? "",
      assessment.typeOfInterview,
      totalScore(a),
      maxScoreFor(effective),
      split ? part(breakdown?.aptitude) : "n/a",
      split ? part(breakdown?.noAi) : "n/a",
      split ? part(breakdown?.ai) : "n/a",
      a.startedAt?.toISOString() ?? "",
      a.submittedAt?.toISOString() ?? "",
      formatDuration(a.startedAt, a.submittedAt),
      statusLabels[attemptStatus(a, now)],
      `${a.answers.length}/${total}`,
      a.helperMessages.filter((m) => m.role === "candidate").length,
      a.aiTokensUsed ?? 0,
    ];
  };

  await streamCsv(res, `results-${assessment.token ?? assessment._id}`, header, (write) =>
    eachAttemptPage(
      assessment._id,
      { select: "candidate startedAt submittedAt expiresAt answers evaluations aiUsedStages helperMessages aiTokensUsed", userFields: "email name" },
      (page) => write(page.map(toRow))
    )
  );
}

async function sendAttemptExportCsv(res, assessment, { buildRows, suffix, header, mapRow, withRuns = false }) {
  const questions = assessment.effectiveQuestions();
  await streamCsv(res, `${suffix}-${assessment.token ?? assessment._id}`, header, (write) =>
    eachAttemptPage(assessment._id, { select: "", userFields: "name", withRuns }, (page) =>
      write(page.flatMap((a) => buildRows(a, questions).map((r) => mapRow(a, r))))
    )
  );
}

module.exports = {
  csvCell,
  sendResultsCsv,
  sendAttemptExportCsv,
};
const Attempt = require("../models/attempt");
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

function sendCsv(res, filename, header, rows) {
  const lines = [header.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))];
  res.set({
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename}.csv"`,
    "Cache-Control": "no-store",
  });
  res.send("\uFEFF" + lines.join("\r\n") + "\r\n");
}

const MAX_EXPORT_ATTEMPTS = 10000;

async function sendResultsCsv(res, assessment) {
  const attempts = await Attempt.find({ assessment: assessment._id })
    .populate("candidate", "email name")
    .sort({ createdAt: 1 })
    .limit(MAX_EXPORT_ATTEMPTS);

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

  const rows = attempts.map((a) => {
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
  });

  sendCsv(res, `results-${assessment.token ?? assessment._id}`, header, rows);
}

async function sendAttemptExportCsv(res, assessment, { buildRows, suffix, header, mapRow }) {
  const questions = assessment.effectiveQuestions();
  const attempts = await Attempt.find({ assessment: assessment._id })
    .populate("candidate", "name")
    .sort({ createdAt: 1 })
    .limit(MAX_EXPORT_ATTEMPTS);

  const rows = attempts.flatMap((a) => buildRows(a, questions).map((r) => mapRow(a, r)));
  sendCsv(res, `${suffix}-${assessment.token ?? assessment._id}`, header, rows);
}

module.exports = {
  csvCell,
  sendResultsCsv,
  sendAttemptExportCsv,
};
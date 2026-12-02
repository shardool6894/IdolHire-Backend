// AI vs No-AI comparison. Every SDE / Non-SDE attempt has a no-AI section (Helper locked) and an AI section
// (Helper on), so each candidate is measured under both conditions. Pure functions: no database access.
const { sectionOf, maxScoreFor } = require("../config/interviewTypes");

const PASS = 3; // a written answer scoring >= 3 / 5 counts as "accurate"
const r1 = (n) => (n === null || n === undefined || Number.isNaN(n) ? null : Math.round(n * 10) / 10);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const isCode = (a) => typeof a === "string" && a.trimStart().startsWith("```"); // SDE code answers are fenced

// Everything we can say about one attempt in one section ("aptitude" | "no-ai" | "ai").
function sectionStats(attempt, questions, section) {
  const idx = questions.map((_, i) => i).filter((i) => sectionOf(questions, i) === section);
  if (!idx.length) return null;
  const evals = idx.map((i) => attempt.evaluations.find((e) => e.stage === i)).filter(Boolean);
  const max = maxScoreFor(idx.map((i) => questions[i]));
  const answered = idx.filter((i) => (attempt.answers[i] ?? "") !== "");
  const times = attempt.answeredAt ?? [];
  const timed = idx.every((i) => times[i]);
  const secs = idx.reduce((sum, i) => {
    const from = i === 0 ? attempt.startedAt : times[i - 1];
    return timed && from ? sum + (new Date(times[i]) - new Date(from)) / 1000 : sum;
  }, 0);
  const codeIdx = answered.filter((i) => isCode(attempt.answers[i]));
  const codeEvals = codeIdx.map((i) => attempt.evaluations.find((e) => e.stage === i)).filter(Boolean);
  const good = answered.filter((i) => {
    const e = attempt.evaluations.find((x) => x.stage === i);
    return e && e.score >= (questions[i].options?.length ? 1 : PASS);
  });
  const scored = evals.length > 0;
  const stageSet = new Set(idx);
  return {
    pct: scored && max ? (evals.reduce((s, e) => s + e.score, 0) / max) * 100 : null,
    completion: (answered.length / idx.length) * 100,
    attempted: answered.length,
    accuracy: answered.length ? (good.length / answered.length) * 100 : null,
    minutes: timed && answered.length ? secs / 60 : null,
    codePct: codeEvals.length ? (codeEvals.reduce((s, e) => s + e.score, 0) / (5 * codeEvals.length)) * 100 : null,
    codeCount: codeIdx.length,
    aiUsedRate: (attempt.aiUsedStages ?? []).filter((s) => stageSet.has(s)).length / idx.length * 100,
    helperMessages: (attempt.helperMessages ?? []).filter((m) => m.role === "candidate" && stageSet.has(m.stage)).length,
  };
}

const summarise = (rows) => {
  const pick = (k) => rows.map((r) => r?.[k]).filter((v) => v !== null && v !== undefined);
  return {
    attempts: rows.filter(Boolean).length,
    avgScore: r1(mean(pick("pct"))),
    medianScore: r1(median(pick("pct"))),
    avgMinutes: r1(mean(pick("minutes"))),
    completion: r1(mean(pick("completion"))),
    avgAttempted: r1(mean(pick("attempted"))),
    accuracy: r1(mean(pick("accuracy"))),
    coding: { avgScore: r1(mean(pick("codePct"))), attempts: pick("codePct").length, avgQuestions: r1(mean(pick("codeCount"))) },
    aiUsage: { rate: r1(mean(pick("aiUsedRate"))), avgHelperMessages: r1(mean(pick("helperMessages"))) },
  };
};

// `items` = [{ attempt, questions, type }] for attempts of AI-split assessments.
function compare(items) {
  const rows = items.map(({ attempt, questions }) => ({
    attempt,
    questions,
    no: sectionStats(attempt, questions, "no-ai"),
    ai: sectionStats(attempt, questions, "ai"),
    apt: sectionStats(attempt, questions, "aptitude"),
  }));

  const noAi = summarise(rows.map((r) => r.no));
  const ai = summarise(rows.map((r) => r.ai));
  ai.aiUsage.avgTokens = r1(mean(rows.map((r) => r.attempt.aiTokensUsed).filter((v) => typeof v === "number")));
  ai.aiUsage.usedAtAll = rows.length ? r1((rows.filter((r) => (r.ai?.aiUsedRate ?? 0) > 0).length / rows.length) * 100) : null;
  noAi.aiUsage = { rate: 0, avgHelperMessages: 0 }; // locked by the server, so always zero

  // AI-assisted improvement: each candidate against themselves (AI section % minus No-AI section %).
  const both = rows.filter((r) => r.no?.pct != null && r.ai?.pct != null);
  const delta = (rs) => rs.map((r) => r.ai.pct - r.no.pct);
  const users = both.filter((r) => r.ai.aiUsedRate > 0);
  const nonUsers = both.filter((r) => r.ai.aiUsedRate === 0);
  const steering = rows.map((r) => r.attempt.aiSteeringScore).filter((v) => typeof v === "number");
  const improvement = {
    candidates: both.length,
    avgDelta: r1(mean(delta(both))),
    improvedShare: both.length ? r1((delta(both).filter((d) => d > 0).length / both.length) * 100) : null,
    usedAi: { candidates: users.length, avgDelta: r1(mean(delta(users))) },
    didNotUseAi: { candidates: nonUsers.length, avgDelta: r1(mean(delta(nonUsers))) },
    avgSteeringScore: r1(mean(steering)),
  };

  // Section-wise: aptitude is a control (same for both groups), then each question position.
  const aptitude = r1(mean(rows.map((r) => r.apt?.pct).filter((v) => v != null)));
  const longest = items.reduce((m, i) => (i.questions.length > m.length ? i.questions : m), []);
  const perQuestion = [];
  longest.forEach((_, i) => {
    const section = sectionOf(longest, i);
    if (section === "aptitude") return;
    const vals = items
      .filter(({ questions }) => sectionOf(questions, i) === section)
      .map(({ attempt, questions }) => {
        const e = attempt.evaluations.find((x) => x.stage === i);
        return e ? (e.score / maxScoreFor([questions[i]])) * 100 : null;
      })
      .filter((v) => v !== null);
    perQuestion.push({ question: i + 1, group: section === "ai" ? "ai" : "noAi", avgScore: r1(mean(vals)), n: vals.length });
  });

  return { attempts: items.length, noAi, ai, improvement, sections: { aptitudeAvg: aptitude, perQuestion } };
}

module.exports = { compare, sectionStats, summarise, PASS };

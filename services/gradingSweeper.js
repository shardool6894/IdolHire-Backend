// Safety net for grading. Answers are graded in the background and the final summary can outlive the submit request
// (AI busy, slow, or the API restarted), so a submitted attempt may still lack its summary. Every minute this picks up
// recently submitted attempts without one and finishes them. A claim stamp keeps several API instances from grading
// the same attempt, and an attempt is tried at most MAX_TRIES times so a permanent AI failure cannot loop forever.
const Attempt = require("../models/attempt");
const { gradeAndSummarize } = require("./gradingService");

const EVERY_MS = 60_000;
const SETTLE_MS = 2 * 60_000; // leave fresh submits to the request that is still grading them
const LOOKBACK_MS = 24 * 60 * 60_000;
const CLAIM_MS = 5 * 60_000;
const MAX_TRIES = 5;
const BATCH = 20;

async function sweepOnce() {
  const now = Date.now();
  for (let i = 0; i < BATCH; i++) {
    const claimed = await Attempt.findOneAndUpdate(
      {
        submittedAt: { $gt: new Date(now - LOOKBACK_MS), $lt: new Date(now - SETTLE_MS) },
        overallFeedback: { $exists: false },
        gradingTries: { $not: { $gte: MAX_TRIES } },
        $or: [{ gradingClaimedAt: { $exists: false } }, { gradingClaimedAt: { $lt: new Date(now - CLAIM_MS) } }],
      },
      { $set: { gradingClaimedAt: new Date() }, $inc: { gradingTries: 1 } },
      { projection: "_id" }
    );
    if (!claimed) return;
    await gradeAndSummarize(claimed._id).catch((err) => console.error(`Regrade ${claimed._id} failed: ${err.message}`));
  }
}

function startGradingSweeper() {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await sweepOnce();
    } catch (err) {
      console.error(`Grading sweep failed: ${err.message}`);
    } finally {
      running = false;
    }
  }, EVERY_MS);
  timer.unref(); // never keeps the process alive on shutdown
  return timer;
}

module.exports = { startGradingSweeper, sweepOnce };

// Durable queue for grading coding stages (BullMQ on the shared Redis, REDIS_URL).
//
// A coding stage is up to ~20 Judge0 runs, so a cohort finishing together would flood the runner. Queued here, the
// work survives an API restart, is retried with backoff when the runner is busy, and is capped across ALL API
// instances (JUDGE_GRADING_GLOBAL jobs at once), not just per process. Without REDIS_URL nothing is queued and
// grading runs in the process as before (enabled() is false).
//
// Sits in the "low" lane in spirit: the Run buttons call Judge0 directly and are served first by codeJudge's limiter.
const NAME = "grade-code";
const PER_INSTANCE = Number(process.env.JUDGE_GRADING_CONCURRENCY) || 3;
const GLOBAL = Number(process.env.JUDGE_GRADING_GLOBAL) || 8;

const ADD_TIMEOUT_MS = 3000; // with Redis down, ioredis queues commands for ever: don't let grading hang on that
const WAIT_CEILING_MS = 10 * 60 * 1000;

class QueueUnavailable extends Error {}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const enabled = () => Boolean(process.env.REDIS_URL);

let queue = null;
let events = null;
let worker = null;
const connections = [];

function connect() {
  const Redis = require("ioredis");
  const conn = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null }); // BullMQ requires this
  conn.on("error", (err) => console.error(`Grading queue Redis error: ${err.message}`));
  connections.push(conn);
  return conn;
}

function getQueue() {
  if (!queue) {
    const { Queue, QueueEvents } = require("bullmq");
    queue = new Queue(NAME, { connection: connect() });
    events = new QueueEvents(NAME, { connection: connect() });
    queue.on("error", (err) => console.error(`Grading queue error: ${err.message}`));
    events.on("error", (err) => console.error(`Grading queue events error: ${err.message}`));
  }
  return queue;
}

// Adds the job (a second add for the same attempt and stage is ignored) and resolves when it has finished.
// Rejects with QueueUnavailable only when it could not be queued, so the caller can grade in-process instead;
// any other rejection means the job ran and failed after its retries.
async function enqueue(attemptId, stage) {
  let job;
  try {
    job = await withTimeout(getQueue().add(
      "grade",
      { attemptId: String(attemptId), stage },
      {
        jobId: `${attemptId}-${stage}`,
        attempts: 4,
        backoff: { type: "exponential", delay: 2000 },
        removeOnComplete: { age: 3600, count: 5000 },
        removeOnFail: { age: 24 * 3600 },
      }
    ), ADD_TIMEOUT_MS);
  } catch (err) {
    throw new QueueUnavailable(err.message);
  }
  // A dropped Redis connection would otherwise leave this pending forever. Past the ceiling the sweeper takes over.
  return withTimeout(job.waitUntilFinished(events), WAIT_CEILING_MS);
}

// `process(attemptId, stage)` grades one stage; it must be safe to run twice and must throw to be retried.
async function startCodingWorker(process) {
  if (!enabled() || worker) return null;
  const { Worker } = require("bullmq");
  const q = getQueue();
  try {
    await q.setGlobalConcurrency(GLOBAL); // shared by every instance through Redis
  } catch (err) {
    console.error(`Could not set the grading queue's global limit: ${err.message}`);
  }
  worker = new Worker(NAME, (job) => process(job.data.attemptId, job.data.stage), { connection: connect(), concurrency: PER_INSTANCE });
  worker.on("error", (err) => console.error(`Grading worker error: ${err.message}`));
  worker.on("failed", (job, err) => console.error(`Grading job ${job?.id} failed (attempt ${job?.attemptsMade}): ${err.message}`));
  return worker;
}

async function closeGradingQueue() {
  await Promise.allSettled([worker?.close(), events?.close(), queue?.close()]);
  for (const c of connections) c.disconnect();
}

module.exports = { enabled, enqueue, startCodingWorker, closeGradingQueue, QueueUnavailable };

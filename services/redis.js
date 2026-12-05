// Optional shared Redis (REDIS_URL). With several API instances behind a load balancer it holds the rate-limit
// counters and carries cache-invalidation messages; without it everything falls back to per-process memory, which is
// fine for a single instance or local development.
let client = null;
let created = false;

function getRedis() {
  if (created) return client;
  created = true;
  if (!process.env.REDIS_URL) return null;
  const Redis = require("ioredis");
  client = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 2, enableOfflineQueue: false, lazyConnect: false });
  client.on("error", (err) => console.error(`Redis error: ${err.message}`)); // never crash the API over the cache layer
  return client;
}

// A separate connection is needed for subscribing.
const duplicateRedis = () => getRedis()?.duplicate({ enableOfflineQueue: true }) ?? null; // a subscriber may queue until connected

function warnIfUnshared() {
  if (process.env.NODE_ENV === "production" && !process.env.REDIS_URL) {
    console.warn(
      "REDIS_URL is not set: rate limits and cache invalidation are per process. Fine for ONE instance; " +
        "set REDIS_URL before running several."
    );
  }
}

module.exports = { getRedis, duplicateRedis, warnIfUnshared };

// Tells every API instance to drop a cached entry. Each instance keeps small in-process caches (users, assessments);
// when one instance changes something (login, logout, password reset, assessment status), it publishes here so the
// others forget their copy at once instead of waiting for the cache to expire. Without REDIS_URL this is a no-op
// and the instance simply forgets its own entries, as before.
const { getRedis, duplicateRedis } = require("./redis");

const CHANNEL = "idolhire:invalidate";
const handlers = new Map(); // type -> [fn(id)]
let subscribed = false;

// Register what to do when `type` ("user", "assessment", ...) is invalidated anywhere.
function onInvalidate(type, fn) {
  if (!handlers.has(type)) handlers.set(type, []);
  handlers.get(type).push(fn);
}

function publishInvalidate(type, id) {
  const redis = getRedis();
  if (!redis) return;
  redis.publish(CHANNEL, JSON.stringify({ type, id: String(id) })).catch((err) => console.error(`Cache bus publish failed: ${err.message}`));
}

// Call once at startup. Also fires for this instance's own messages, which is harmless (deleting twice).
function startCacheBus() {
  if (subscribed) return;
  const sub = duplicateRedis();
  if (!sub) return;
  subscribed = true;
  sub.on("error", (err) => console.error(`Cache bus error: ${err.message}`));
  sub.subscribe(CHANNEL).catch((err) => console.error(`Cache bus subscribe failed: ${err.message}`));
  sub.on("message", (channel, raw) => {
    try {
      const { type, id } = JSON.parse(raw);
      for (const fn of handlers.get(type) ?? []) fn(id);
    } catch (err) {
      console.error(`Cache bus message ignored: ${err.message}`);
    }
  });
}

module.exports = { onInvalidate, publishInvalidate, startCacheBus };

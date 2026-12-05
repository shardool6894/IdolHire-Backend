// express-rate-limit with a shared Redis store when REDIS_URL is set, so limits hold across API instances
// (a memory store multiplies every limit by the number of instances). Every limiter needs a unique `name`: it becomes
// part of the Redis key. If Redis is unreachable the request is let through rather than failed (passOnStoreError).
const rateLimit = require("express-rate-limit");
const { getRedis } = require("../services/redis");

// A fixed-window counter per key: INCR, and set the expiry on the first hit of a window.
// Plain commands only (no Lua scripts to load at startup), so a Redis outage can never crash the API.
class RedisCounterStore {
  constructor(redis, prefix) {
    this.redis = redis;
    this.prefix = prefix;
    this.windowMs = 60_000;
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  async increment(key) {
    const k = this.prefix + key;
    const [[, hits], [, ttl]] = await this.redis.multi().incr(k).pttl(k).exec();
    let remaining = ttl;
    if (ttl < 0) {
      // First hit of the window (or a key that lost its expiry): start the window now.
      await this.redis.pexpire(k, this.windowMs);
      remaining = this.windowMs;
    }
    return { totalHits: hits, resetTime: new Date(Date.now() + remaining) };
  }

  async decrement(key) {
    await this.redis.decr(this.prefix + key);
  }

  async resetKey(key) {
    await this.redis.del(this.prefix + key);
  }
}

module.exports = function limiter({ name, ...options }) {
  if (!name) throw new Error("rate limiter needs a name");
  const redis = getRedis();
  if (!redis) return rateLimit(options);
  return rateLimit({ ...options, store: new RedisCounterStore(redis, `idolhire:rl:${name}:`), passOnStoreError: true });
};

module.exports.RedisCounterStore = RedisCounterStore;

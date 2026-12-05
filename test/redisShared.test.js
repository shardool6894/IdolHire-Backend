// Shared state across API instances, checked with an in-memory Redis stand-in (no server needed).
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { RedisCounterStore } = require("../middleware/rateLimit");

// The few Redis commands the store uses, backed by a Map. Two stores given the same FakeRedis behave like two API
// instances sharing one Redis.
class FakeRedis {
  constructor() {
    this.data = new Map(); // key -> { n, expiresAt }
    this.bus = new EventEmitter();
  }
  live(key) {
    const e = this.data.get(key);
    if (e?.expiresAt && e.expiresAt <= Date.now()) this.data.delete(key);
    return this.data.get(key);
  }
  async incr(key) {
    const e = this.live(key) ?? { n: 0, expiresAt: null };
    e.n += 1;
    this.data.set(key, e);
    return e.n;
  }
  async decr(key) {
    const e = this.live(key);
    if (e) e.n -= 1;
  }
  async pttl(key) {
    const e = this.live(key);
    return !e ? -2 : e.expiresAt ? e.expiresAt - Date.now() : -1;
  }
  async pexpire(key, ms) {
    const e = this.live(key);
    if (e) e.expiresAt = Date.now() + ms;
  }
  async del(key) {
    this.data.delete(key);
  }
  multi() {
    const ops = [];
    const m = { incr: (k) => (ops.push(() => this.incr(k)), m), pttl: (k) => (ops.push(() => this.pttl(k)), m), exec: async () => Promise.all(ops.map(async (f) => [null, await f()])) };
    return m;
  }
  async publish(channel, msg) {
    this.bus.emit(channel, msg);
  }
}

test("two instances sharing Redis see one counter (the limit is not multiplied by instance count)", async () => {
  const shared = new FakeRedis();
  const a = new RedisCounterStore(shared, "t:");
  const b = new RedisCounterStore(shared, "t:");
  a.init({ windowMs: 60_000 });
  b.init({ windowMs: 60_000 });

  assert.equal((await a.increment("ip1")).totalHits, 1);
  assert.equal((await b.increment("ip1")).totalHits, 2);
  const third = await a.increment("ip1");
  assert.equal(third.totalHits, 3);
  assert.ok(third.resetTime.getTime() > Date.now() && third.resetTime.getTime() <= Date.now() + 60_000);
  assert.equal((await a.increment("ip2")).totalHits, 1); // other keys are independent

  await b.decrement("ip1");
  assert.equal((await a.increment("ip1")).totalHits, 3);
  await a.resetKey("ip1");
  assert.equal((await b.increment("ip1")).totalHits, 1);
});

test("the window expires on its own", async () => {
  const redis = new FakeRedis();
  const store = new RedisCounterStore(redis, "t:");
  store.init({ windowMs: 50 });
  await store.increment("k");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal((await store.increment("k")).totalHits, 1);
});

test("cacheBus: publishing an invalidation runs the registered handlers (as other instances would)", async () => {
  const path = require("node:path");
  const Module = require("node:module");
  const fake = (p, exports) => {
    const id = require.resolve(path.join(__dirname, "..", p));
    const m = new Module(id);
    m.filename = id;
    m.exports = exports;
    m.loaded = true;
    require.cache[id] = m;
  };
  const sub = new EventEmitter();
  sub.subscribe = async () => {};
  const pub = { publish: async (channel, raw) => sub.emit("message", channel, raw) };
  fake("services/redis.js", { getRedis: () => pub, duplicateRedis: () => sub });
  delete require.cache[require.resolve("../services/cacheBus")];
  const { onInvalidate, publishInvalidate, startCacheBus } = require("../services/cacheBus");

  const seen = [];
  onInvalidate("user", (id) => seen.push(["user", id]));
  onInvalidate("assessment", (id) => seen.push(["assessment", id]));
  startCacheBus();
  publishInvalidate("user", "u1");
  publishInvalidate("assessment", "a1");
  publishInvalidate("other", "zzz"); // no handler: ignored
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen, [["user", "u1"], ["assessment", "a1"]]);
});

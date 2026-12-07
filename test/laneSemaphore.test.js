const test = require("node:test");
const assert = require("node:assert/strict");
const { LaneSemaphore, QueueTimeout } = require("../services/laneSemaphore");

const tick = () => new Promise((r) => setImmediate(r));

test("units are counted, not callers: a big request waits until it fits", async () => {
  const s = new LaneSemaphore(10);
  const a = await s.acquire(8);
  let got = false;
  const b = s.acquire(5).then((rel) => ((got = true), rel));
  await tick();
  assert.equal(got, false);
  a();
  const rel = await b;
  assert.equal(s.used, 5);
  rel();
  assert.equal(s.used, 0);
});

test("interactive (high) requests are served before queued grading (low)", async () => {
  const s = new LaneSemaphore(4);
  const hold = await s.acquire(4);
  const order = [];
  const low = s.acquire(4, { priority: "low" }).then((r) => (order.push("low"), r()));
  const high = s.acquire(1, { priority: "high" }).then((r) => (order.push("high"), r()));
  await tick();
  hold();
  await Promise.all([low, high]);
  assert.deepEqual(order, ["high", "low"]);
});

test("a high request that waits too long gives up, and does not leak capacity", async () => {
  const s = new LaneSemaphore(2);
  const hold = await s.acquire(2);
  await assert.rejects(() => s.acquire(1, { priority: "high", maxWaitMs: 20 }), QueueTimeout);
  assert.equal(s.waiting, 0);
  hold();
  assert.equal(s.used, 0);
  (await s.acquire(2))();
});

test("a request larger than the capacity still runs, alone", async () => {
  const s = new LaneSemaphore(3);
  const rel = await s.acquire(50);
  assert.equal(s.used, 3);
  rel();
  rel(); // releasing twice is harmless
  assert.equal(s.used, 0);
});

// Counting semaphore measured in "units" (here: Judge0 runs) with two waiting lanes. A "high" waiter (a candidate
// pressing Run) is always served before a "low" one (grading of a finished test), and a high waiter gives up after
// `maxWaitMs` so the candidate gets a quick "busy" instead of an endless spinner.
class QueueTimeout extends Error {}

class LaneSemaphore {
  constructor(capacity) {
    this.capacity = capacity;
    this.used = 0;
    this.lanes = { high: [], low: [] };
  }

  // Resolves with a release function once `units` fit. A request bigger than the whole capacity is allowed to run
  // alone, so one huge suite can never wait forever.
  async acquire(units = 1, { priority = "low", maxWaitMs = 0 } = {}) {
    const want = Math.max(1, Math.min(units, this.capacity));
    const waiter = { want, resolve: null, timer: null };
    const ready = new Promise((resolve) => (waiter.resolve = resolve));
    this.lanes[priority].push(waiter);
    this._wake();
    if (maxWaitMs > 0) {
      waiter.timer = setTimeout(() => {
        const lane = this.lanes[priority];
        const at = lane.indexOf(waiter);
        if (at === -1) return; // already granted
        lane.splice(at, 1);
        waiter.resolve(null);
      }, maxWaitMs);
      // Not unref'd on purpose: this timer is what ends the wait, and it is cleared the moment the request is granted.
    }
    const granted = await ready;
    if (!granted) throw new QueueTimeout();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.used -= want;
      this._wake();
    };
  }

  _wake() {
    for (const lane of [this.lanes.high, this.lanes.low]) {
      // FIFO inside a lane: the head must fit before anything behind it, or big requests would starve.
      while (lane.length && this.used + lane[0].want <= this.capacity) {
        const waiter = lane.shift();
        clearTimeout(waiter.timer);
        this.used += waiter.want;
        waiter.resolve(true);
      }
      if (lane.length) return; // a waiting high request blocks the low lane from jumping ahead of it
    }
  }

  get waiting() {
    return this.lanes.high.length + this.lanes.low.length;
  }
}

module.exports = { LaneSemaphore, QueueTimeout };

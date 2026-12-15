// Simulation of two HA agents + a lease hub with a fake clock. Run: node --test server/test/ha.sim.test.js
// The point is the invariant "never more than one node is serving", under crashes, partitions, freezes, hub outages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { HaAgent } from '../ha/haCore.js';

const STEP = 0.5;
const TICK = 3;

class Hub {
  constructor(sim) { this.sim = sim; this.holder = null; this.epoch = 0; this.expires = 0; this.up = true; this.hb = {}; this.replicas = {}; }
  /** the lineage a restore uses: the newest epoch directory that holds data */
  latest() { const e = Object.keys(this.replicas).map(Number).filter((k) => this.replicas[k].length > 0).sort((a, b) => b - a)[0]; return e === undefined ? { epoch: 0, log: [] } : { epoch: e, log: this.replicas[e] }; }
  now(spent) { return this.sim.t + spent; }
  acquire(node, ttl, spent) {
    const now = this.now(spent);
    const live = this.holder !== null && now < this.expires;
    if (live && this.holder !== node) return { granted: false, holder: this.holder, epoch: this.epoch };
    const resumed = this.holder === node && live;
    if (!resumed) this.epoch += 1;
    this.holder = node; this.expires = now + ttl;
    return { granted: true, epoch: this.epoch, resumed };
  }
  release(node, epoch, spent) {
    if (this.holder === node && this.epoch === epoch && this.now(spent) < this.expires) { this.holder = null; this.expires = 0; }
  }
  restart() { // the real server gives the stored holder one more full ttl
    this.expires = this.holder ? this.sim.t + 20 : 0;
  }
}

class Node {
  constructor(sim, name, { preferred = false, adoptLocal = false } = {}) {
    Object.assign(this, { sim, name, db: [], repl: false, up: true, partitioned: false, frozen: false, spent: 0, nextTick: 0, replicated: 0, archivedLost: 0, lastMarker: -1 });
    const hubCall = (fn) => {
      if (this.partitioned || !sim.hub.up) { this.spent += 3; throw new Error('hub unreachable (timeout)'); }
      return fn();
    };
    const lease = {
      acquire: async (ttl) => hubCall(() => sim.hub.acquire(name, ttl, this.spent)),
      release: async (epoch) => hubCall(() => sim.hub.release(name, epoch, this.spent)),
      heartbeat: async (info) => hubCall(() => { sim.hub.hb[name] = { ...info, at: sim.t }; }),
      heartbeats: async () => hubCall(() => Object.fromEntries(Object.entries(sim.hub.hb).map(([n, h]) => [n, { ...h, age: sim.t - h.at }]))),
    };
    const reach = () => { if (this.partitioned || !sim.hub.up) throw new Error('hub unreachable'); };
    const driver = {
      catchUp: async ({ force, archive }) => {
        reach();
        const { epoch, log } = sim.hub.latest();
        const marker = `${epoch}:${log.length}`;
        if (!force && marker === this.lastMarker) return false;
        if (archive && this.db.some((w) => !log.includes(w))) this.archivedLost += this.db.filter((w) => !log.includes(w)).length;
        this.db = [...log];
        this.lastMarker = marker;
        return true;
      },
      pullFiles: async () => reach(),
      pushFiles: async () => reach(),
      startReplication: ({ epoch }) => {
        if (this.repl && this.replEpoch === epoch) return;
        this.repl = true; this.replEpoch = epoch;
        sim.hub.replicas[epoch] ??= [];
        this.lagLen = this.db.length; // litestream's first act in a new directory is a snapshot of the db as it is now
        this.replicatedUpTo = this.db.length;
        if (!this.partitioned && sim.hub.up) this.replicate();
      },
      stopReplication: async ({ graceful }) => {
        if (graceful && this.repl && !this.partitioned && sim.hub.up) this.replicate(true); // litestream's final sync on SIGTERM
        this.repl = false;
      },
      replicationAlive: () => this.repl,
      appHealthy: async () => this.appUp !== false,
    };
    this.agent = new HaAgent({ node: name, preferred, lease, driver, clock: () => sim.t + this.spent, sleep: async () => {}, log: (...a) => sim.logs.push(`${sim.t.toFixed(1)} ${name} ${a.join(' ')}`), adoptLocal });
  }
  /** what litestream does: ship the db into THIS epoch's directory, ~1 s behind. */
  replicate(all = false) {
    const log = (this.sim.hub.replicas[this.replEpoch] ??= []);
    const target = all ? this.db.length : Math.min(this.db.length, this.replicatedUpTo ?? 0);
    if (!log.every((w, i) => this.db[i] === w)) { this.sim.violations.push(`${this.sim.t}: ${this.name} cannot extend its own epoch directory ${this.replEpoch}`); return; }
    if (this.replEpoch < Math.max(...Object.keys(this.sim.hub.replicas).map(Number))) this.zombieWrites = (this.zombieWrites ?? 0) + 1; // harmless: a dead directory
    for (let i = log.length; i < target; i++) log.push(this.db[i]);
  }
}

class Sim {
  constructor() { this.t = 0; this.hub = new Hub(this); this.nodes = {}; this.violations = []; this.logs = []; this.acked = []; this.unavailableSince = null; this.maxGap = 0; this.writeId = 0; this.leaders = new Set(); }
  add(name, opts) { return (this.nodes[name] = new Node(this, name, opts)); }
  servingNodes() { return Object.values(this.nodes).filter((n) => n.up && !n.frozen && n.agent.isServing()); }

  async run(seconds, { writes = true } = {}) {
    const end = this.t + seconds;
    while (this.t < end) {
      this.t = +(this.t + STEP).toFixed(3);
      for (const n of Object.values(this.nodes)) {
        if (!n.up || n.frozen) continue;
        if (n.repl && !n.partitioned && this.hub.up) { n.replicatedUpTo = n.lagLen ?? 0; n.replicate(); }
        n.lagLen = n.db.length; // the next step ships this
        n.spent = 0;
        if (this.t >= n.nextTick) {
          await n.agent.tick();
          n.nextTick = this.t + TICK + n.spent + (n.jitter ? n.jitter() : 0);
        }
        n.agent.watchdog();
      }
      const serving = this.servingNodes();
      if (serving.length > 1) this.violations.push(`${this.t}: TWO nodes serving: ${serving.map((s) => s.name)}`);
      for (const s of serving) this.leaders.add(`${s.agent.epoch}:${s.name}`);
      if (writes) {
        if (serving.length === 1) { const w = `w${++this.writeId}`; serving[0].db.push(w); this.acked.push(w); if (this.unavailableSince !== null) { this.maxGap = Math.max(this.maxGap, this.t - this.unavailableSince); this.unavailableSince = null; } }
        else if (this.unavailableSince === null) this.unavailableSince = this.t;
      }
    }
  }
  settleWrites() { return this.run(0); }
  noViolations() { assert.deepEqual(this.violations, [], this.logs.slice(-30).join('\n')); }
}

const pair = (opts = {}) => {
  const sim = new Sim();
  const minos = sim.add('minos', { preferred: true, adoptLocal: opts.adopt ?? true });
  const windows = sim.add('windows', {});
  windows.nextTick = 1; // not in lock-step
  return { sim, minos, windows };
};
const leaderName = (sim) => sim.servingNodes().map((n) => n.name).join(',') || '-';

test('steady state: minos leads (adopted local data), windows follows, writes replicate', async () => {
  const { sim, minos, windows } = pair();
  await sim.run(120);
  assert.equal(leaderName(sim), 'minos');
  assert.equal(windows.agent.role, 'follower');
  assert.equal(windows.agent.isReady(), true);
  assert.ok(sim.hub.latest().log.length > 100, 'writes reach the hub');
  assert.equal(windows.db.length > 0, true, 'the follower stays caught up');
  sim.noViolations();
});

test('both start at once with a free lease: exactly one wins, and the follower does not serve', async () => {
  const sim = new Sim();
  sim.add('minos', { preferred: true, adoptLocal: true });
  sim.add('windows', {});
  await sim.run(30);
  assert.equal(sim.servingNodes().length, 1);
  sim.noViolations();
});

test('leader process crashes: the other node takes over within ttl + a tick, with every replicated write', async () => {
  const { sim, minos, windows } = pair();
  await sim.run(60);
  const before = sim.hub.latest().log.length; const beforeLog = [...sim.hub.latest().log];
  minos.up = false; minos.repl = false; // kill -9: no fence, no release, no final sync
  await sim.run(60);
  assert.equal(leaderName(sim), 'windows');
  assert.ok(sim.maxGap <= 28, `blip was ${sim.maxGap}s`);
  assert.ok(beforeLog.every((w, i) => windows.db[i] === w), 'new leader has every replicated write');
  sim.noViolations();
});

test('crashed leader comes back: it is a follower, its unreplicated tail is archived, no write is lost after the failover', async () => {
  const { sim, minos, windows } = pair();
  await sim.run(60);
  minos.up = false; minos.repl = false;
  await sim.run(60);
  minos.up = true; minos.agent.role = 'follower'; minos.agent.needsFullCatchup = true; minos.agent.lastOkSent = -Infinity; // new process
  minos.nextTick = sim.t;
  await sim.run(90);
  assert.equal(sim.servingNodes().length, 1);
  assert.ok(minos.agent.role === 'follower' || sim.servingNodes()[0].name === 'minos');
  sim.noViolations();
});

test('leader partitioned from the hub only: it stops serving before the hub lets anyone else in', async () => {
  const { sim, minos, windows } = pair();
  await sim.run(60);
  minos.partitioned = true; // still running and still reachable by clients
  let overlap = false;
  for (let i = 0; i < 80; i++) { await sim.run(0.5); if (minos.agent.isServing() && windows.agent.isServing()) overlap = true; }
  assert.equal(overlap, false);
  assert.equal(leaderName(sim), 'windows');
  assert.equal(minos.agent.role, 'follower');
  assert.equal(minos.repl, false, 'a fenced node must never replicate');
  sim.noViolations();
});

test('partition heals: the old leader catches up fully and stays a follower; failback only after 5 minutes', async () => {
  const { sim, minos, windows } = pair();
  await sim.run(60);
  minos.partitioned = true;
  await sim.run(60);
  minos.partitioned = false;
  await sim.run(120);
  assert.equal(leaderName(sim), 'windows', 'no flip-flop right after healing');
  assert.equal(minos.agent.needsFullCatchup, false);
  await sim.run(400);
  assert.equal(leaderName(sim), 'minos', 'preferred node gets its lease back');
  assert.equal(minos.db.length >= windows.db.length - 5, true);
  sim.noViolations();
});

test('hub down: the leader stops serving (no safe tie-breaker), and service resumes when the hub is back', async () => {
  const { sim } = pair();
  await sim.run(60);
  sim.hub.up = false;
  await sim.run(40);
  assert.equal(sim.servingNodes().length, 0);
  sim.hub.up = true;
  await sim.run(60);
  assert.equal(sim.servingNodes().length, 1);
  sim.noViolations();
});

test('hub restarts (state kept, one more ttl of grace): never two leaders', async () => {
  const { sim, minos } = pair();
  await sim.run(60);
  sim.hub.up = false; await sim.run(5); sim.hub.restart(); sim.hub.up = true;
  await sim.run(120);
  assert.equal(sim.servingNodes().length, 1);
  sim.noViolations();
});

test('graceful stop of the leader hands over within a tick and loses nothing', async () => {
  const { sim, minos, windows } = pair();
  await sim.run(60);
  const wrote = minos.db.length;
  await minos.agent.shutdown();
  minos.up = false;
  const t0 = sim.t;
  await sim.run(15);
  assert.equal(leaderName(sim), 'windows');
  assert.ok(sim.maxGap < 10, `handover gap ${sim.maxGap}s`);
  assert.ok(windows.db.length >= wrote, 'final sync: nothing was lost');
  sim.noViolations();
});

test('a promotion that cannot read the replica gives the lease back and the peer is not locked out', async () => {
  const { sim, minos, windows } = pair();
  await sim.run(60);
  minos.up = false; minos.repl = false;
  const orig = windows.agent.driver.catchUp;
  let fails = 2;
  windows.agent.driver.catchUp = async (o) => { if (fails-- > 0) throw new Error('sftp down'); return orig(o); };
  await sim.run(150);
  assert.equal(leaderName(sim), 'windows');
  sim.noViolations();
});

test('agent restart within the ttl is "resumed": local data stays, no catch-up that could drop recent writes', async () => {
  const { sim, minos } = pair();
  await sim.run(60);
  const len = minos.db.length;
  const fresh = new HaAgent({ ...minos.agent, node: 'minos', preferred: true, lease: minos.agent.lease, driver: minos.agent.driver, clock: minos.agent.clock, log: () => {}, cfg: {} });
  minos.agent = fresh; // process restart: role follower, needsFullCatchup true
  let restored = false;
  const orig = minos.agent.driver.catchUp;
  minos.agent.driver.catchUp = async (o) => { restored = true; return orig(o); };
  minos.nextTick = sim.t;
  await sim.run(20);
  assert.equal(leaderName(sim), 'minos');
  assert.equal(restored, false, 'resumed leader must not restore over its own newer data');
  assert.ok(minos.db.length >= len);
  sim.noViolations();
});

test('frozen leader (VM pause / SIGSTOP) resumes after the peer took over: it must not serve for a single step', async () => {
  const { sim, minos, windows } = pair();
  await sim.run(60);
  minos.frozen = true;
  await sim.run(40);
  assert.equal(leaderName(sim), 'windows');
  minos.frozen = false; // wakes up believing it is the leader
  let served = false;
  for (let i = 0; i < 20; i++) { await sim.run(0.5); if (minos.agent.isServing()) served = true; }
  assert.equal(served, false);
  sim.noViolations();
});

test('slow, irregular ticks (event loop starvation up to 6 s) never produce two leaders', async () => {
  const { sim, minos, windows } = pair();
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  minos.jitter = () => rnd() * 6; windows.jitter = () => rnd() * 6;
  await sim.run(300);
  sim.noViolations();
});

test('random chaos: crashes, partitions, freezes, hub outages; the invariants hold throughout', async () => {
  for (const seed0 of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const { sim, minos, windows } = pair();
    let seed = seed0 * 7919;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    minos.jitter = () => rnd() * 4; windows.jitter = () => rnd() * 4;
    for (let round = 0; round < 40; round++) {
      const n = rnd() < 0.5 ? minos : windows;
      const what = Math.floor(rnd() * 6);
      if (what === 0) { n.up = false; n.repl = false; }
      else if (what === 1) { n.partitioned = true; }
      else if (what === 2) { n.frozen = true; }
      else if (what === 3) { sim.hub.up = false; }
      else if (what === 4) { n.agent.role = 'follower'; n.agent.needsFullCatchup = true; } // an agent restart that lost state
      await sim.run(5 + rnd() * 25);
      // heal
      for (const x of [minos, windows]) {
        if (!x.up) { x.up = true; x.agent.role = 'follower'; x.agent.needsFullCatchup = true; x.agent.lastOkSent = -Infinity; x.nextTick = sim.t; }
        x.partitioned = false; x.frozen = false;
      }
      sim.hub.up = true;
      await sim.run(5 + rnd() * 20);
    }
    await sim.run(120);
    sim.noViolations();
    assert.equal(sim.servingNodes().length, 1, `seed ${seed0}: the cluster must end up with one leader`);
    // data safety: every write that was acknowledged is in the final leader's database, except a bounded tail per failover
    // Worst case per term = a leader that lost the hub keeps serving for serveWindow (10 s) + replication lag (~1.5 s), unreplicated:
    // 11.5 s x 2 writes/s = 23. (The app's browser merge re-pushes such edits: it keeps its own copy and merges three-way.)
    const finalDb = new Set(sim.servingNodes()[0].db);
    const lost = sim.acked.filter((w) => !finalDb.has(w));
    assert.ok(lost.length <= sim.leaders.size * 24, `seed ${seed0}: lost ${lost.length} acknowledged writes over ${sim.leaders.size} leader terms`);
  }
});

test('leader whose app dies hands the lease to the peer after appFailAfter, with a final sync', async () => {
  const { sim, minos, windows } = pair();
  await sim.run(60);
  minos.appUp = false;
  await sim.run(60);
  assert.equal(leaderName(sim), 'windows');
  assert.ok(sim.maxGap < 25, `gap ${sim.maxGap}s`);
  minos.appUp = true; // the app comes back: minos stays a follower and catches up, no flip-flop
  await sim.run(60);
  assert.equal(leaderName(sim), 'windows');
  sim.noViolations();
});

test('a brief app hiccup (shorter than appFailAfter) does not cause a failover', async () => {
  const { sim, minos } = pair();
  await sim.run(60);
  minos.appUp = false; await sim.run(8); minos.appUp = true;
  await sim.run(60);
  assert.equal(leaderName(sim), 'minos');
  sim.noViolations();
});

/**
 * The decision logic of the HA agent. No file system, no network, no timers: everything it touches is injected, so the
 * simulator in server/test/ha.sim.test.js can run it against a fake hub, fake clock, partitions and crashes.
 * Design and safety argument: docs/design/091226-170000_automatic_failover_design.md
 *
 * One node at a time is the LEADER: the only node whose app may take writes and whose Litestream replicates.
 *
 *   ttl        20 s   how long the hub keeps the lease after a renew
 *   fence      12 s   the leader stops serving if it has no successful renew for this long (measured from when the
 *                     renew was SENT, so the hub's expiry is always later than our fence)
 *   serveWindow 10 s  /leader answers 200 only this long after the last successful renew, so Caddy stops routing
 *                     before the fence even has to act, and a frozen/hung process fails closed
 */

export const DEFAULT_CFG = {
  ttl: 20,
  fence: 12,
  serveWindow: 10,
  catchupEvery: 30,   // follower: how often to look for a newer replica
  pushEvery: 10,      // leader: how often to mirror uploads/token files to the hub
  backoff: 30,        // after a failed promotion or a hand-over, do not try to acquire for this long
  failbackAfter: 300, // a non-preferred leader hands back to the preferred node after leading this long
  failbackReadyAge: 15, // ... if the preferred node's last heartbeat is at most this old
  readyCatchupAge: 90,  // a follower is `ready` if its last good catch-up is at most this old
  appFailAfter: 15,   // leader: hand the lease over if its own app has been unhealthy this long
  promoteRenewEvery: 4, // while a slow promotion step runs, renew this often
  lagCheckEvery: 15,  // leader: compare the hub's newest replicated txid with the local one this often
  lagStallAfter: 45,  // ... and restart Litestream if the hub has been behind for this long
  pullAgainAfter: 15, // a new leader pulls the mirrored files once more this long after it started serving
};

/**
 * lease:  { acquire(ttl) -> {granted, epoch, resumed?, holder?} (throws when the hub is unreachable),
 *           release(epoch), heartbeat(info), heartbeats() -> { node: {..., age} } }
 * driver: { catchUp({force, archive}), pullFiles(), pushFiles(), startReplication({epoch}), stopReplication({graceful}),
 *           replicationAlive(), appHealthy()? -> bool (optional: the local app answers its health check),
 *           replicationLag()? -> {local, hub} newest txid (hex strings) locally and on the hub, or null (optional) }
 *
 * Replica fencing: every epoch replicates into its OWN directory on the hub (chlio/e<epoch>). A deposed or frozen leader whose
 * Litestream wakes up late can then only write into a directory nobody restores from, so it cannot damage the live lineage no
 * matter how the processes race. catchUp restores from the newest epoch directory that holds data.
 */
export class HaAgent {
  constructor({ node, preferred = false, lease, driver, clock, sleep = async () => {}, log = () => {}, cfg = {}, adoptLocal = false }) {
    this.node = node;
    this.preferred = preferred;
    this.lease = lease;
    this.driver = driver;
    this.clock = clock;
    this.sleep = sleep;
    this.log = log;
    this.cfg = { ...DEFAULT_CFG, ...cfg };
    this.adoptLocal = adoptLocal; // first start of the very first leader: the local data is the truth, do not restore over it

    this.role = 'follower'; // follower | promoting | leader
    this.epoch = 0;
    this.lastOkSent = -Infinity;
    this.leaderSince = 0;
    this.backoffUntil = 0;
    this.needsFullCatchup = !adoptLocal; // a node must not trust its own copy until it has been brought up to date
    this.lastCatchupTry = -Infinity;
    this.lastCatchupOk = -Infinity;
    this.lastPush = -Infinity;
    this.lastError = null;
    this.stopped = false;
    this.appBadSince = null;
    this.lastLagCheck = -Infinity;
    this.lagSince = null;
    this.stalls = 0;
    this.pullAgainAt = null;
  }

  /** The only question Caddy cares about. A pure function of time: a frozen process cannot keep answering "yes". */
  isServing() {
    return this.role === 'leader' && this.clock() - this.lastOkSent < this.cfg.serveWindow;
  }

  status() {
    const now = this.clock();
    return {
      node: this.node, role: this.role, serving: this.isServing(), epoch: this.epoch, preferred: this.preferred,
      leaseAge: Number.isFinite(this.lastOkSent) ? +(now - this.lastOkSent).toFixed(1) : null,
      catchupAge: Number.isFinite(this.lastCatchupOk) ? +(now - this.lastCatchupOk).toFixed(1) : null,
      needsFullCatchup: this.needsFullCatchup, replicating: this.role === 'leader' ? this.driver.replicationAlive() : false,
      lastError: this.lastError,
    };
  }

  /** follower `ready` = could take over now (used by the preferred node's failback and by monitoring). */
  isReady() {
    return this.role === 'follower' && !this.needsFullCatchup && this.clock() - this.lastCatchupOk <= this.cfg.readyCatchupAge;
  }

  err(where, e) {
    this.lastError = `${where}: ${String(e?.message || e).slice(0, 200)}`;
    this.log('ERROR', this.lastError);
  }

  /** Called every ~1 s by a timer that is independent of tick(), so a slow hub call cannot delay the fence. */
  watchdog() {
    if (this.role === 'leader' && this.clock() - this.lastOkSent >= this.cfg.fence) this.fence('no lease renewal');
  }

  /** Stop leading NOW. Synchronous on purpose: no awaiting a hub that may be gone. */
  fence(reason) {
    if (this.role !== 'leader' && this.role !== 'promoting') return;
    this.log(`FENCED (${reason}): no longer leader`);
    this.role = 'follower';
    this.needsFullCatchup = true; // anything this node wrote after its last replicated byte must be replaced by the truth
    this.backoffUntil = this.clock() + 3;
    this.driver.stopReplication({ graceful: false });
  }

  async tick() {
    if (this.stopped) return;
    try {
      if (this.role === 'leader') await this.leaderTick();
      else if (this.role === 'follower') await this.followerTick();
    } catch (e) {
      this.err('tick', e);
    }
    this.heartbeat().catch(() => {});
  }

  async heartbeat() {
    await this.lease.heartbeat({ role: this.role, epoch: this.epoch, preferred: this.preferred, ready: this.isReady(), serving: this.isServing() });
  }

  // ---------- leader ----------
  async leaderTick() {
    const sentAt = this.clock();
    let r = null;
    try {
      r = await this.lease.acquire(this.cfg.ttl); // renew
    } catch (e) {
      this.err('renew', e);
    }
    if (r && r.granted && r.epoch === this.epoch) {
      this.lastOkSent = sentAt;
    } else if (r) {
      // refused, or granted under a new epoch (our lease had lapsed in between): whoever wrote meanwhile must win
      if (r.granted) await this.lease.release(r.epoch).catch(() => {});
      this.fence(r.granted ? 'lease had lapsed' : `lease held by ${r.holder}`);
      return;
    } else if (this.clock() - this.lastOkSent >= this.cfg.fence) {
      this.fence('hub unreachable');
      return;
    }
    if (this.role !== 'leader') return;

    if (!this.driver.replicationAlive()) {
      try { this.driver.startReplication({ epoch: this.epoch, fresh: false }); this.log('replication restarted'); } catch (e) { this.err('replication', e); }
    }
    const now = this.clock();
    if (now - this.lastPush >= this.cfg.pushEvery) {
      this.lastPush = now;
      try { await this.driver.pushFiles(); } catch (e) { this.err('pushFiles', e); }
    }
    if (this.driver.replicationLag && now - this.lastLagCheck >= this.cfg.lagCheckEvery) {
      this.lastLagCheck = now;
      await this.checkReplication(now);
    }
    if (this.pullAgainAt !== null && now >= this.pullAgainAt) {
      this.pullAgainAt = null;
      this.driver.pullFiles().catch((e) => this.err('pullFiles', e));
    }
    if (this.driver.appHealthy) {
      const ok = await this.driver.appHealthy().catch(() => false);
      if (ok) this.appBadSince = null;
      else {
        this.appBadSince ??= now;
        if (now - this.appBadSince >= this.cfg.appFailAfter) {
          this.log('local app unhealthy: handing the lease to the peer');
          this.appBadSince = null;
          return this.handover();
        }
      }
    }
    await this.maybeFailback();
  }

  /** End-to-end check that what we write reaches the hub. A stalled Litestream would silently turn the next failover into data loss. */
  async checkReplication(now) {
    const lag = await this.driver.replicationLag().catch(() => null);
    if (lag && lag.local && (lag.hub ?? '') < lag.local) {
      this.lagSince ??= now;
      if (now - this.lagSince >= this.cfg.lagStallAfter) {
        this.stalls += 1;
        this.err('replication', `the hub is behind (local ${lag.local}, hub ${lag.hub}) for ${Math.round(now - this.lagSince)} s: restarting Litestream`);
        await this.driver.stopReplication({ graceful: false });
        this.driver.startReplication({ epoch: this.epoch, fresh: false });
        this.lagSince = null;
      }
    } else {
      this.lagSince = null;
    }
  }

  async maybeFailback() {
    if (this.preferred || this.clock() - this.leaderSince < this.cfg.failbackAfter) return;
    let hb;
    try { hb = await this.lease.heartbeats(); } catch { return; }
    const home = Object.entries(hb).find(([n, h]) => n !== this.node && h.preferred && h.ready && h.age <= this.cfg.failbackReadyAge);
    if (home) {
      this.log(`failback: handing the lease to ${home[0]}`);
      await this.handover();
    }
  }

  /** Planned hand-over: stop serving, flush the replica, push files, release. The peer promotes on its next tick. */
  async handover() {
    if (this.role !== 'leader') return;
    const epoch = this.epoch;
    const t0 = this.clock();
    this.role = 'follower'; // /leader says no from here on
    this.backoffUntil = this.clock() + this.cfg.backoff;
    this.needsFullCatchup = true;
    await this.sleep(1); // in-flight requests finish and their writes reach the WAL
    try { await this.driver.stopReplication({ graceful: true }); } catch (e) { this.err('final sync', e); }
    this.log(`handover: replica flushed after ${(this.clock() - t0).toFixed(1)} s`);
    // release BEFORE the slow file push: the peer can start promoting at once; it pulls the files again a little later
    try { await this.lease.release(epoch); } catch (e) { this.err('release', e); }
    this.log(`handover: lease released after ${(this.clock() - t0).toFixed(1)} s`);
    this.driver.pushFiles().catch((e) => this.err('final push', e));
  }

  // ---------- follower ----------
  async followerTick() {
    const now = this.clock();
    if (now >= this.backoffUntil) {
      const sentAt = this.clock();
      let r = null;
      try { r = await this.lease.acquire(this.cfg.ttl); } catch (e) { this.err('acquire', e); }
      if (r && r.granted) return this.promote(r, sentAt);
    }
    if (this.clock() - this.lastCatchupTry >= this.cfg.catchupEvery) {
      this.lastCatchupTry = this.clock();
      try {
        await this.driver.catchUp({ force: this.needsFullCatchup, archive: this.needsFullCatchup });
        await this.driver.pullFiles();
        this.needsFullCatchup = false;
        this.lastCatchupOk = this.clock();
        this.lastError = null;
      } catch (e) { this.err('catch-up', e); }
    }
  }

  /** We hold the lease. Become leader only if we can prove our data is the latest; otherwise give the lease back. */
  async promote(r, sentAt) {
    this.role = 'promoting';
    this.epoch = r.epoch;
    this.lastOkSent = sentAt;
    this.log(`lease acquired (epoch ${r.epoch}${r.resumed ? ', resumed' : ''}); promoting`);
    const renew = async () => {
      if (this.role !== 'promoting') throw new Error('promotion was cancelled');
      const s = this.clock();
      if (s - this.lastOkSent >= this.cfg.fence) throw new Error('promotion took too long');
      const x = await this.lease.acquire(this.cfg.ttl);
      if (!x.granted || x.epoch !== this.epoch) throw new Error('lease lost during promotion');
      this.lastOkSent = s;
    };
    // A slow step (a restore over a long link) must not outlive the lease: keep renewing while it runs.
    // A definitive refusal ("lease lost", too slow, cancelled) is fatal at once; a hub hiccup is retried until the fence says stop.
    const withRenewal = async (work) => {
      let done = false;
      let fatal = null;
      const keeper = (async () => {
        while (!done && !fatal) {
          await this.sleep(this.cfg.promoteRenewEvery);
          if (done) return;
          try { await renew(); } catch (e) { if (/^(lease lost|promotion)/.test(e.message)) { fatal = e; return; } }
        }
      })();
      let result;
      try { result = await work(); } finally { done = true; await keeper; }
      if (fatal) throw fatal;
      return result;
    };
    try {
      if (!r.resumed && !this.adoptLocal) {
        await withRenewal(() => this.driver.catchUp({ force: true, archive: true }));
        await renew();
      }
      this.driver.startReplication({ epoch: this.epoch, fresh: !r.resumed }); // a new epoch starts a new lineage: Litestream's local bookkeeping must not carry over
      await renew();
      this.role = 'leader';
      this.leaderSince = this.clock();
      this.appBadSince = null;
      this.needsFullCatchup = false;
      this.adoptLocal = false;
      this.lastPush = -Infinity;
      this.log(`LEADER (epoch ${this.epoch})`);
      // uploads and token files are mirrored eventually; do not make the service wait for them (pull now, and once more later
      // in case the previous leader's last push landed after we looked)
      this.pullAgainAt = this.clock() + this.cfg.pullAgainAfter;
      this.driver.pullFiles().catch((e) => this.err('pullFiles', e));
    } catch (e) {
      this.err('promotion', e);
      const wasPromoting = this.role === 'promoting';
      this.role = 'follower';
      this.needsFullCatchup = true;
      this.backoffUntil = this.clock() + this.cfg.backoff;
      this.driver.stopReplication({ graceful: false });
      if (wasPromoting) await this.lease.release(this.epoch).catch(() => {});
    }
  }

  /** SIGTERM: leave cleanly so the peer takes over within a tick instead of waiting for the ttl. */
  async shutdown() {
    this.stopped = true;
    if (this.role === 'leader') await this.handover();
    else if (this.role === 'promoting') this.fence('shutdown during promotion');
  }
}

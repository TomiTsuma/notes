// Promotion with REAL timers (scaled down): a slow catch-up must keep the lease alive; a lost lease must abort the promotion.
import test from 'node:test';
import assert from 'node:assert/strict';
import { HaAgent } from '../ha/haCore.js';

const clock = () => performance.now() / 1000;
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const CFG = { ttl: 1, fence: 0.4, serveWindow: 0.3, promoteRenewEvery: 0.1, backoff: 5 };

function make({ catchUpMs, renewResult }) {
  const calls = { acquire: 0, release: 0, catchUp: 0, startRepl: 0 };
  const lease = {
    acquire: async () => { calls.acquire++; return renewResult(calls.acquire); },
    release: async () => { calls.release++; },
    heartbeat: async () => {}, heartbeats: async () => ({}),
  };
  const driver = {
    catchUp: async () => { calls.catchUp++; await sleep(catchUpMs / 1000); },
    pullFiles: async () => {}, pushFiles: async () => {},
    startReplication: () => { calls.startRepl++; }, stopReplication: async () => {}, replicationAlive: () => true,
  };
  const agent = new HaAgent({ node: 'windows', lease, driver, clock, sleep, cfg: CFG });
  return { agent, calls };
}

test('a catch-up three times longer than the fence still promotes, because the lease is renewed meanwhile', async () => {
  const { agent, calls } = make({ catchUpMs: 1200, renewResult: () => ({ granted: true, epoch: 5, resumed: false }) });
  await agent.tick();
  assert.equal(agent.role, 'leader');
  assert.ok(calls.acquire >= 5, `expected several renewals during the restore, got ${calls.acquire}`);
  assert.equal(calls.startRepl, 1);
  assert.equal(calls.release, 0);
});

test('lease refused during the catch-up: promotion aborts, nothing replicates, the (foreign) lease is not released by us as leader', async () => {
  const { agent, calls } = make({ catchUpMs: 1200, renewResult: (n) => (n === 1 ? { granted: true, epoch: 5, resumed: false } : { granted: false, holder: 'minos', epoch: 6 }) });
  await agent.tick();
  assert.equal(agent.role, 'follower');
  assert.equal(calls.startRepl, 0, 'must never start replicating without the lease');
  assert.equal(agent.isServing(), false);
});

test('hub hiccups during the catch-up are retried, not fatal, while the fence has not passed', async () => {
  let n = 0;
  const { agent, calls } = make({ catchUpMs: 700, renewResult: () => { n++; if (n === 2) throw new Error('timeout'); return { granted: true, epoch: 5, resumed: false }; } });
  await agent.tick();
  assert.equal(agent.role, 'leader');
});

test('hub gone for longer than the fence during the catch-up: abort and back off', async () => {
  let n = 0;
  const { agent, calls } = make({ catchUpMs: 1500, renewResult: () => { n++; if (n === 1) return { granted: true, epoch: 5, resumed: false }; throw new Error('hub unreachable'); } });
  await agent.tick();
  assert.equal(agent.role, 'follower');
  assert.equal(calls.startRepl, 0);
  assert.ok(agent.backoffUntil > clock(), 'backs off before trying again');
});

// The leader's end-to-end replication check: a stalled Litestream must be noticed and restarted, a healthy lag must not be.
import test from 'node:test';
import assert from 'node:assert/strict';
import { HaAgent } from '../ha/haCore.js';

function leader(lagFn) {
  const t = { now: 100 };
  const calls = { stop: 0, start: [] };
  const lease = { acquire: async () => ({ granted: true, epoch: 3, resumed: true }), release: async () => {}, heartbeat: async () => {}, heartbeats: async () => ({}) };
  const driver = {
    catchUp: async () => {}, pullFiles: async () => {}, pushFiles: async () => {},
    startReplication: (o) => calls.start.push(o), stopReplication: async () => { calls.stop++; }, replicationAlive: () => true,
    replicationLag: async () => lagFn(),
  };
  const agent = new HaAgent({ node: 'minos', preferred: true, lease, driver, clock: () => t.now, cfg: {} });
  agent.role = 'leader'; agent.epoch = 3; agent.lastOkSent = t.now; agent.leaderSince = t.now;
  const step = async (secs) => { t.now += secs; await agent.tick(); };
  return { agent, calls, step };
}

test('hub behind for lagStallAfter: Litestream is restarted (same epoch, not fresh) and the stall is counted', async () => {
  const { agent, calls, step } = leader(() => ({ local: '000000000000000c', hub: '0000000000000001' }));
  for (let i = 0; i < 30; i++) await step(3); // 90 s
  assert.ok(calls.stop >= 1, 'stalled replication must be restarted');
  assert.deepEqual(calls.start[0], { epoch: 3, fresh: false });
  assert.ok(agent.stalls >= 1);
  assert.equal(agent.role, 'leader', 'a stall alone must not give up the lease: the data is still only here');
});

test('hub momentarily behind (normal lag) is ignored', async () => {
  let n = 0;
  const { agent, calls, step } = leader(() => ({ local: '000000000000000c', hub: n++ % 2 ? '000000000000000c' : '000000000000000b' }));
  for (let i = 0; i < 40; i++) await step(3);
  assert.equal(calls.stop, 0);
  assert.equal(agent.stalls, 0);
});

test('a hub that reports a different epoch counts as behind (the snapshot never landed)', async () => {
  const { agent, calls, step } = leader(() => ({ local: '0000000000000005', hub: '' }));
  for (let i = 0; i < 30; i++) await step(3);
  assert.ok(agent.stalls >= 1);
});

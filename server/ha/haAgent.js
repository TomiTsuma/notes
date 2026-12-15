#!/usr/bin/env node
/**
 * HA agent entrypoint (one per node). Wires haCore.js to the lease server, Litestream/rclone and an HTTP port Caddy checks.
 *
 *   GET /leader   200 while this node is the leader and its lease is fresh, else 503   (Caddy's health check; fails closed)
 *   GET /status   JSON for people and monitors
 *
 * Environment (all HA_*): NODE, PREFERRED=1, LEASE_URL, LEASE_NAME, LEASE_TOKEN_FILE, DATA_DIR, STATE_DIR, HUB_HOST, HUB_PORT,
 * HUB_USER, HUB_KEY, HUB_HOSTKEY, REPLICA_BASE, FILES_BASE, PORT, ADOPT_LOCAL=1 (first start of the first leader only),
 * KUMA_PUSH_URL (optional Uptime Kuma push monitor).
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { HaAgent } from './haCore.js';
import { LeaseClient } from './leaseClient.js';
import { HubDrivers } from './drivers.js';

const env = (k, d) => process.env[`HA_${k}`] ?? d;
const need = (k) => { const v = env(k); if (!v) { console.error(`HA_${k} is required`); process.exit(2); } return v; };
const log = (...a) => console.log(new Date().toISOString(), ...a);

const node = need('NODE');
const stateDir = env('STATE_DIR', '/state');
const lease = new LeaseClient({ url: need('LEASE_URL'), token: fs.readFileSync(need('LEASE_TOKEN_FILE'), 'utf8').trim(), name: env('LEASE_NAME', 'chlio'), node });
const driver = new HubDrivers({
  dataDir: env('DATA_DIR', '/data'), stateDir, host: need('HUB_HOST'), port: Number(env('HUB_PORT', '22')), user: env('HUB_USER', 'litestream'),
  keyFile: env('HUB_KEY', '/etc/ha/id_hub'), hostKey: need('HUB_HOSTKEY'),
  replicaBase: env('REPLICA_BASE', '/data/chlio-ha'), filesBase: env('FILES_BASE', '/data/chlio-files'),
  appUrl: env('APP_URL', 'http://127.0.0.1:4190/api/health'), lease, log,
});

// ADOPT_LOCAL is a one-shot: honoured only while no marker file says it was already used on this node
const adoptMarker = path.join(stateDir, 'adopted');
const adoptLocal = env('ADOPT_LOCAL') === '1' && !fs.existsSync(adoptMarker);
const agent = new HaAgent({
  node, preferred: env('PREFERRED') === '1', lease, driver, clock: () => performance.now() / 1000, adoptLocal,
  sleep: (s) => new Promise((r) => setTimeout(r, s * 1000)), log: (...a) => log(`[${node}]`, ...a),
  cfg: JSON.parse(env('CFG_JSON', '{}')), // timing overrides for tests, e.g. {"failbackAfter":30}
});

const server = http.createServer((req, res) => {
  const body = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.url === '/leader') return agent.isServing() ? body(200, { leader: true }) : body(503, { leader: false });
  if (req.url === '/status') return body(200, agent.status());
  body(404, { error: 'not found' });
});
server.listen(Number(env('PORT', '9100')), '0.0.0.0', () => log(`HA agent ${node} up; /leader and /status on :${env('PORT', '9100')}${adoptLocal ? '; adopting local data as the first leader' : ''}`));

setInterval(() => agent.watchdog(), 1000); // independent of tick(): a hung hub call cannot delay the fence

const kuma = env('KUMA_PUSH_URL', '');
const TICK_MS = 3000;
let stopping = false;
const loop = async () => {
  if (stopping) return;
  const before = agent.role;
  await agent.tick().catch((e) => log('tick failed', e));
  if (agent.role === 'leader' && before !== 'leader' && adoptLocal) fs.writeFileSync(adoptMarker, new Date().toISOString());
  fs.writeFileSync(path.join(stateDir, 'status.json'), JSON.stringify({ at: new Date().toISOString(), ...agent.status() }));
  if (kuma) {
    const s = agent.status();
    const ok = (s.role === 'leader' && s.serving && s.replicating) || (s.role === 'follower' && agent.isReady());
    fetch(`${kuma}${kuma.includes('?') ? '&' : '?'}status=${ok ? 'up' : 'down'}&msg=${encodeURIComponent(`${s.role}${s.lastError ? ` ${s.lastError}` : ''}`)}`, { signal: AbortSignal.timeout(4000) }).catch(() => {});
  }
  setTimeout(loop, TICK_MS);
};
loop();

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    log(`${sig}: leaving cleanly`);
    await agent.shutdown().catch((e) => log('shutdown error', e));
    process.exit(0);
  });
}

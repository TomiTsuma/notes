#!/usr/bin/env node
/**
 * Edge agent for the STANDBY host (the Windows node). One small process next to the standby's clio-app / clio-mcp.
 *
 *   run       the loop: keep the standby close to the primary (catch-up) and notice when it took writes (promotion)
 *   status    print /state/status.json
 *   report    dry run: what merging this node's local changes into the primary would do (writes nothing but a report file)
 *   demote --confirm   after a reconcile: archive this node's data, take the primary's data again, go back to following
 *
 * Design and failure analysis: docs/design/071226-*_failover_reconcile_design.md
 *
 * Files in STATE_DIR: state.json (mode and counters), base.db + base.fp.json + base.uploads.json (the standby as of
 * the last catch-up: the common ancestor for a three-way comparison), promoted (flag file: Caddy sends ALL traffic to
 * this node while it exists), status.json, reports/, archive-*.db.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { fingerprint, fingerprintDiff } from './fingerprint.js';
import { decide, applySnapshot } from './edgeLogic.js';
import { buildReport, renderMarkdown } from './report.js';
import { buildMerged } from './merge.js';

const run = promisify(execFile);
const env = (k, d) => process.env[k] ?? d;
const DATA_DIR = env('CLIO_DATA_DIR', '/data');
const STATE_DIR = env('EDGE_STATE_DIR', '/state');
const LIVE = path.join(DATA_DIR, 'clio.db');
const UPLOADS = path.join(DATA_DIR, 'uploads');
const LS_CONFIG = env('LITESTREAM_CONFIG', '/etc/litestream.yml');
const LS_DB = env('LITESTREAM_DB_PATH', '/data/clio.db'); // the db path as written in the Litestream config
const MINOS_HEALTH = env('MINOS_HEALTH_URL', 'http://100.79.34.33:4191/api/health');
const TICK_S = Number(env('CHECK_INTERVAL_S', '30'));
const CATCHUP_EVERY_S = Number(env('CATCHUP_MIN_INTERVAL_S', '300'));
const OUTAGE_AFTER = Number(env('OUTAGE_AFTER_FAILURES', '3')); // consecutive failed checks before an outage counts
const KUMA_PUSH_URL = env('KUMA_PUSH_URL', '');

const P = (n) => path.join(STATE_DIR, n);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, v) => { fs.writeFileSync(`${f}.tmp`, JSON.stringify(v, null, 2)); fs.renameSync(`${f}.tmp`, f); };

const loadState = () => ({
  mode: fs.existsSync(P('promoted')) ? 'promoted' : 'follower',
  stray: false, outageSeen: false, outageSince: null, failures: 0, base: null, lastCatchupAt: null, lastCatchupTry: 0,
  lastAlertAt: 0, lastError: null, ...readJson(P('state.json'), {}),
});
const saveState = (s) => writeJson(P('state.json'), s);

async function minosHealthy() {
  try {
    const r = await fetch(MINOS_HEALTH, { signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch { return false; }
}

/** Hash of what the hub currently holds for this database; changes when the primary wrote something new. */
async function replicaMarker() {
  try {
    const { stdout } = await run('litestream', ['ltx', '-config', LS_CONFIG, LS_DB], { timeout: 60000 });
    // columns: level min_txid max_txid size created. The highest max_txid moves only when the primary wrote something
    // (compaction on the hub rewrites the listing without new data, so a hash of the whole listing would be noisy).
    const ids = stdout.split('\n').slice(1).map((l) => l.trim().split(/\s+/)[2]).filter((x) => /^[0-9a-f]+$/i.test(x || ''));
    if (!ids.length) return null;
    return ids.sort().at(-1);
  } catch { return null; } // unknown: the caller then restores on every interval
}

async function restoreReplica(out) {
  fs.rmSync(out, { force: true });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await run('litestream', ['restore', '-config', LS_CONFIG, '-o', out, LS_DB], { timeout: 300000 });
  const db = new Database(out, { readonly: true });
  try {
    if (db.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('restored replica failed integrity_check');
    if (!db.prepare('SELECT 1 FROM app_state WHERE id = 1').get()) throw new Error('restored replica has no app_state row');
  } finally { db.close(); }
}

const listUploads = () => (fs.existsSync(UPLOADS) ? fs.readdirSync(UPLOADS).sort() : []);

async function snapshotLive(out) {
  fs.rmSync(out, { force: true });
  const db = new Database(LIVE, { readonly: true, fileMustExist: true });
  try { await db.backup(out); } finally { db.close(); }
}

function liveFingerprint() {
  const db = new Database(LIVE, { readonly: true, fileMustExist: true });
  try { return fingerprint(db); } finally { db.close(); }
}

const fileFp = (f) => { const db = new Database(f, { readonly: true }); try { return fingerprint(db); } finally { db.close(); } };

/** Record `snapshot` as the new common ancestor. */
function writeBase(snapshot, st, marker) {
  fs.copyFileSync(snapshot, P('base.db'));
  writeJson(P('base.fp.json'), fileFp(P('base.db')));
  writeJson(P('base.uploads.json'), listUploads());
  st.base = { at: new Date().toISOString(), marker };
  st.outageSeen = false; st.outageSince = null; st.stray = false;
}

async function catchUp(st, { force = false } = {}) {
  const marker = await replicaMarker();
  const scratch = P('scratch/clio.db');
  await restoreReplica(scratch);
  const baseFp = readJson(P('base.fp.json'), null);
  if (!force && fingerprintDiff(baseFp, liveFingerprint()).length) { log('catch-up skipped: local data changed while restoring'); return false; }
  if (force) {
    await snapshotLive(P(`archive-${new Date().toISOString().replace(/[:.]/g, '-')}.db`));
    log('archived this node\'s data before replacing it');
  }
  const changed = force || fingerprintDiff(fileFp(scratch), baseFp).length > 0;
  if (changed) await applySnapshot(LIVE, scratch);
  writeBase(scratch, st, marker);
  st.lastCatchupAt = new Date().toISOString();
  fs.rmSync(P('scratch'), { recursive: true, force: true });
  log(changed ? 'caught up: the standby now matches the primary' : 'checked: the standby already matches the primary');
  return changed;
}

async function bootstrap(st) {
  await snapshotLive(P('base.db'));
  writeJson(P('base.fp.json'), fileFp(P('base.db')));
  writeJson(P('base.uploads.json'), listUploads());
  // marker null on purpose: the data on disk is of unknown age, so the first check must pull the replica
  st.base = { at: new Date().toISOString(), marker: null };
  log('no baseline yet: recorded the current data as the baseline (age unknown, will catch up)');
}

let dirtyCache = { key: '', value: false };
function isDirty() {
  const stat = (f) => { try { const s = fs.statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return '-'; } };
  const key = `${stat(LIVE)}|${stat(`${LIVE}-wal`)}`;
  if (key !== dirtyCache.key) {
    dirtyCache = { key, value: fingerprintDiff(readJson(P('base.fp.json'), {}), liveFingerprint()).length > 0 };
  }
  return dirtyCache.value;
}

async function tick() {
  const st = loadState();
  const healthy = await minosHealthy();
  st.failures = healthy ? 0 : st.failures + 1;
  if (st.failures >= OUTAGE_AFTER && !st.outageSeen) { st.outageSeen = true; st.outageSince = new Date().toISOString(); log('minos has been unreachable: outage noted'); }
  if (!st.base || !fs.existsSync(P('base.db'))) await bootstrap(st);

  const dirty = isDirty();
  if (!dirty) st.stray = false;
  const due = Date.now() - st.lastCatchupTry >= CATCHUP_EVERY_S * 1000;
  let markerChanged = false;
  if (st.mode === 'follower' && !dirty && healthy && due) {
    st.lastCatchupTry = Date.now();
    const m = await replicaMarker();
    markerChanged = m === null || m !== st.base.marker;
  }
  const action = decide({ mode: st.mode, minosHealthy: healthy, outageSeen: st.outageSeen, dirty, stray: st.stray, markerChanged });
  try {
    if (action === 'promote') {
      st.mode = 'promoted'; st.promotedAt = new Date().toISOString();
      fs.writeFileSync(P('promoted'), JSON.stringify({ at: st.promotedAt }));
      log('PROMOTED: this node took local writes while minos was down; all traffic now goes here until a reconcile');
    } else if (action === 'flag-stray') {
      st.stray = true; st.strayAt = new Date().toISOString();
      log('WARNING: this node was written to while minos is healthy (not promoting). Those writes will not be on minos.');
    } else if (action === 'catchup') {
      await catchUp(st);
    } else if (action === 'alert-reconcile' && Date.now() - st.lastAlertAt > 3600e3) {
      st.lastAlertAt = Date.now();
      log('ACTION NEEDED: minos is back but this node holds changes it lacks. Run: report, then the reconcile steps.');
    }
    st.lastError = null;
  } catch (e) {
    st.lastError = String(e.message || e).slice(0, 300);
    log('ERROR', action, st.lastError);
  }
  saveState(st);
  const status = { at: new Date().toISOString(), mode: st.mode, minosHealthy: healthy, outageSeen: st.outageSeen, localChanges: dirty, stray: st.stray, base: st.base, lastCatchupAt: st.lastCatchupAt, lastError: st.lastError };
  writeJson(P('status.json'), status);
  if (KUMA_PUSH_URL) {
    const ok = st.mode === 'follower' && !st.stray && !st.lastError;
    const msg = encodeURIComponent(ok ? `following, base ${st.base?.at}` : `${st.mode}${st.stray ? ', stray writes' : ''}${st.lastError ? `, ${st.lastError}` : ''}`);
    fetch(`${KUMA_PUSH_URL}${KUMA_PUSH_URL.includes('?') ? '&' : '?'}status=${ok ? 'up' : 'down'}&msg=${msg}`, { signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
}

async function cmdReport() {
  const dir = P('reports'); fs.mkdirSync(dir, { recursive: true });
  const mine = path.join(dir, 'mine.db'); const theirs = path.join(dir, 'theirs.db');
  await snapshotLive(mine);
  await restoreReplica(theirs);
  const baseNames = new Set(readJson(P('base.uploads.json'), []));
  const r = buildReport({ base: P('base.db'), mine, theirs, mineUploads: UPLOADS, baseUploads: [...baseNames] });
  const md = renderMarkdown(r);
  fs.writeFileSync(path.join(dir, `report-${new Date().toISOString().replace(/[:.]/g, '-')}.md`), md);
  fs.rmSync(mine, { force: true }); fs.rmSync(theirs, { force: true });
  process.stdout.write(md);
}

/**
 * Build the merged database (primary's data + this node's changes) into STATE_DIR/merge/. Offline: touches no live
 * database. Refuses on conflicts unless `--conflicts standby|primary` is given.
 */
async function cmdMerge(args) {
  const i = args.indexOf('--conflicts');
  const policy = i >= 0 ? args[i + 1] : 'refuse';
  if (!['refuse', 'standby', 'primary'].includes(policy)) throw new Error('--conflicts must be standby or primary');
  const dir = P('merge');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
  const mine = path.join(dir, 'mine.db'); const theirs = path.join(dir, 'theirs.db');
  await snapshotLive(mine);
  await restoreReplica(theirs);
  const r = await buildMerged({ base: P('base.db'), mine, theirs, out: path.join(dir, 'merged.db'), conflicts: policy, baseUploads: readJson(P('base.uploads.json'), []), mineUploads: listUploads() });
  fs.rmSync(mine, { force: true }); fs.rmSync(theirs, { force: true });
  if (!r.ok) {
    console.log(`REFUSED: ${r.conflicts.length} conflict(s). Nothing was written. Decide per side with --conflicts standby|primary:`);
    for (const c of r.conflicts) console.log(`  - ${c}`);
    process.exit(3);
  }
  for (const f of r.uploadsToCopy) fs.copyFileSync(path.join(UPLOADS, f), path.join(dir, 'uploads', f));
  writeJson(path.join(dir, 'merge-result.json'), r);
  console.log(`Merged database written to ${path.join(dir, 'merged.db')} (state revision ${r.stateRevision}).`);
  console.log(`Conflicts resolved by "${policy}": ${r.conflicts.length}. Re-numbered/joined ids: ${JSON.stringify(r.idMap)}`);
  console.log(`Rows carried over: ${JSON.stringify(r.counts)}`);
  console.log(`Uploads to copy to the primary: ${r.uploadsToCopy.length} (staged in ${path.join(dir, 'uploads')})`);
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'run') {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  log(`edge agent started: minos=${MINOS_HEALTH} every ${TICK_S}s, catch-up check every ${CATCHUP_EVERY_S}s`);
  const loop = async () => { try { await tick(); } catch (e) { log('tick failed', e); } setTimeout(loop, TICK_S * 1000); };
  loop();
} else if (cmd === 'status') {
  process.stdout.write(JSON.stringify(readJson(P('status.json'), { note: 'no status yet' }), null, 2) + '\n');
} else if (cmd === 'report') {
  cmdReport().catch((e) => { console.error(e); process.exit(1); });
} else if (cmd === 'merge') {
  cmdMerge(args).catch((e) => { console.error(e); process.exit(1); });
} else if (cmd === 'demote' && args.includes('--confirm')) {
  (async () => {
    const st = loadState();
    await catchUp(st, { force: true });
    fs.rmSync(P('promoted'), { force: true });
    st.mode = 'follower'; st.promotedAt = null;
    saveState(st);
    log('demoted: following the primary again; the old local data is archived in the state directory');
  })().catch((e) => { console.error(e); process.exit(1); });
} else {
  console.error('usage: edgeAgent.js run | status | report | merge [--conflicts standby|primary] | demote --confirm');
  process.exit(2);
}

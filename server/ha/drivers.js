/**
 * The real side effects of the HA agent: Litestream (replica per lease epoch), rclone (uploads + token files), SQLite.
 * Everything talks to the hub's chrooted SFTP user. Logic that decides WHEN is in haCore.js.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { applySnapshot } from '../reconcile/edgeLogic.js';

const run = promisify(execFile);
const KEEP_ARCHIVES = 5;
const KEEP_EPOCH_DIRS = 3;

export class HubDrivers {
  /**
   * cfg: { dataDir, stateDir, host, port, user, keyFile, hostKey, replicaBase, filesBase, appUrl, lease, log }
   * replicaBase e.g. /data/chlio-ha  -> each epoch replicates into <replicaBase>/e<epoch>
   */
  constructor(cfg) {
    this.c = cfg;
    this.live = path.join(cfg.dataDir, 'clio.db');
    this.child = null;
    this.childEpoch = null;
    this.lastKey = null;
    this.lease = cfg.lease; // the lease client: also serves replica info and the replica bundle
    this.log = cfg.log || (() => {});
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    // rclone needs a known_hosts file; the pinned key is the same one the old sidecar used
    this.knownHosts = path.join(cfg.stateDir, 'known_hosts');
    const hostRef = cfg.port === 22 ? cfg.host : `[${cfg.host}]:${cfg.port}`;
    fs.writeFileSync(this.knownHosts, `${hostRef} ${cfg.hostKey}\n`);
    this.rcloneEnv = {
      ...process.env,
      RCLONE_CONFIG_HUB_TYPE: 'sftp', RCLONE_CONFIG_HUB_HOST: cfg.host, RCLONE_CONFIG_HUB_PORT: String(cfg.port),
      RCLONE_CONFIG_HUB_USER: cfg.user, RCLONE_CONFIG_HUB_KEY_FILE: cfg.keyFile,
      RCLONE_CONFIG_HUB_KNOWN_HOSTS_FILE: this.knownHosts, RCLONE_CONFIG_HUB_SHELL_TYPE: 'none',
      RCLONE_CONFIG_HUB_MD5SUM_COMMAND: 'none', RCLONE_CONFIG_HUB_SHA1SUM_COMMAND: 'none',
      RCLONE_CONFIG: '/dev/null',
    };
  }

  // ---------- litestream ----------
  lsConfig(epoch) {
    const f = path.join(this.c.stateDir, `litestream-e${epoch}.yml`);
    fs.writeFileSync(f, `dbs:
  - path: ${this.live}
    replica:
      type: sftp
      host: ${this.c.host}:${this.c.port}
      user: ${this.c.user}
      path: ${this.c.replicaBase}/e${epoch}
      key-path: ${this.c.keyFile}
      host-key: "${this.c.hostKey}"
`);
    return f;
  }

  /** epoch directories on the hub, newest first (used only to prune old ones: it is slow over a long link) */
  async listEpochs() {
    try {
      const { stdout } = await run('rclone', ['lsf', '--dirs-only', `hub:${this.c.replicaBase}`], { env: this.rcloneEnv, timeout: 60000 });
      return stdout.split('\n').map((l) => /^e(\d+)\/?$/.exec(l.trim())).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => b - a);
    } catch (e) {
      if (e.code === 3 || /directory not found/i.test(String(e.stderr))) return []; // nothing replicated yet
      throw e;
    }
  }

  archiveLive() {
    if (!fs.existsSync(this.live)) return null;
    const out = path.join(this.c.stateDir, `archive-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
    const db = new Database(this.live, { readonly: true, fileMustExist: true });
    return db.backup(out).then(() => {
      db.close();
      const all = fs.readdirSync(this.c.stateDir).filter((f) => f.startsWith('archive-')).sort();
      for (const old of all.slice(0, Math.max(0, all.length - KEEP_ARCHIVES))) fs.rmSync(path.join(this.c.stateDir, old));
      return out;
    });
  }

  /**
   * Bring the live database to the hub's newest replica. The hub does the listing and packs the newest epoch directory into
   * one tar (lease_server.py), so this costs ~2 round trips instead of dozens over the 190 ms link; the restore itself is
   * local (Litestream's `file` replica on the unpacked tree).
   * force=false: skip when nothing changed since the last catch-up. force=true (promotion, or a node that cannot trust its copy):
   * always restore.
   */
  async catchUp({ force, archive }) {
    const info = await this.lease.replica();
    if (!info.epoch) {
      if (force) throw new Error('no replica on the hub to restore from');
      return false;
    }
    const key = `${info.epoch}:${info.txid}`;
    if (!force && key === this.lastKey) return false;
    const scratchDir = path.join(this.c.stateDir, 'scratch');
    const tarFile = path.join(scratchDir, 'replica.tar');
    const replicaDir = path.join(scratchDir, 'replica');
    const scratch = path.join(scratchDir, 'clio.db');
    fs.rmSync(scratchDir, { recursive: true, force: true });
    fs.mkdirSync(replicaDir, { recursive: true });
    try {
      const got = await this.lease.replicaBundle(tarFile);
      await run('tar', ['xf', tarFile, '-C', replicaDir], { timeout: 60000 });
      const cfg = path.join(scratchDir, 'restore.yml');
      fs.writeFileSync(cfg, `dbs:\n  - path: ${this.live}\n    replica:\n      type: file\n      path: ${replicaDir}\n`);
      await run('litestream', ['restore', '-config', cfg, '-o', scratch, this.live], { timeout: 300000 });
      const chk = new Database(scratch, { readonly: true });
      try {
        if (chk.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('restored replica failed integrity_check');
        if (!chk.prepare('SELECT 1 FROM app_state WHERE id = 1').get()) throw new Error('restored replica has no app_state row');
      } finally { chk.close(); }
      if (archive) await this.archiveLive();
      await applySnapshot(this.live, scratch);
      this.lastKey = `${got.epoch}:${got.txid}`;
      this.log(`caught up from epoch ${got.epoch} (txid ${got.txid})`);
    } finally {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
    return true;
  }

  /** Litestream keeps bookkeeping (its own copy of recent LTX files and positions) next to the database. After the database was
   *  replaced by a restore it describes a different history; left in place it silently stops incremental uploads. */
  get metaDir() { return path.join(this.c.dataDir, '.clio.db-litestream'); }

  startReplication({ epoch, fresh = false }) {
    if (this.child && this.childEpoch === epoch) return;
    this.child?.kill('SIGKILL');
    if (fresh) fs.rmSync(this.metaDir, { recursive: true, force: true });
    const cfg = this.lsConfig(epoch);
    const child = spawn('litestream', ['replicate', '-config', cfg], { stdio: ['ignore', 'pipe', 'pipe'] });
    const tag = (d) => String(d).split('\n').filter(Boolean).forEach((l) => /level=(WARN|ERROR)/.test(l) && this.log(`litestream: ${l.slice(0, 300)}`));
    child.stdout.on('data', tag);
    child.stderr.on('data', tag);
    child.on('exit', (code, sig) => { if (this.child === child) { this.child = null; this.log(`litestream exited (${code ?? sig})`); } });
    this.child = child;
    this.childEpoch = epoch;
    this.log(`replicating into ${this.c.replicaBase}/e${epoch}`);
    this.prune(epoch).catch((e) => this.log(`prune failed: ${e.message}`));
  }

  /** Never throws and never waits for a graceful exit unless asked: the hard fence must be instant. */
  async stopReplication({ graceful }) {
    const c = this.child;
    this.child = null;
    if (!c) return;
    if (!graceful) { c.kill('SIGKILL'); return; }
    await new Promise((resolve) => {
      const t = setTimeout(() => { c.kill('SIGKILL'); resolve(); }, 8000); // SIGTERM makes litestream do a final sync
      c.once('exit', () => { clearTimeout(t); resolve(); });
      c.kill('SIGTERM');
    });
  }

  replicationAlive() { return !!this.child; }

  /** newest transaction id Litestream has locally vs. what the hub holds for this epoch (hex strings), or null if unknown */
  async replicationLag() {
    if (!this.child) return null;
    let local = '';
    const walk = (dir) => {
      for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
        if (e.isDirectory()) walk(path.join(dir, e.name));
        else { const m = /^([0-9a-f]{16})-([0-9a-f]{16})\.ltx$/.exec(e.name); if (m && m[2] > local) local = m[2]; }
      }
    };
    walk(path.join(this.metaDir, 'ltx'));
    if (!local) return null;
    const info = await this.lease.replica();
    return { local, hub: info.epoch === this.childEpoch ? info.txid : '' };
  }

  /** the local app answers its health check (the leader hands the lease over if it does not for a while) */
  async appHealthy() {
    try { return (await fetch(this.c.appUrl, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; }
  }

  async prune(epoch) {
    for (const e of await this.listEpochs()) {
      if (e <= epoch - KEEP_EPOCH_DIRS) await run('rclone', ['purge', `hub:${this.c.replicaBase}/e${e}`], { env: this.rcloneEnv, timeout: 60000 });
    }
  }

  // ---------- files: uploads and token json. `copy` only: nothing is ever deleted by a sync, so a bug cannot wipe a side. ----------
  async rclone(args) {
    try {
      await run('rclone', [...args, '-q', '--retries', '2', '--low-level-retries', '2', '--transfers', '4'], { env: this.rcloneEnv, timeout: 120000 });
    } catch (e) {
      if (e.code === 3 || /directory not found/i.test(String(e.stderr))) return; // nothing there yet
      throw new Error(String(e.stderr || e.message).slice(0, 300));
    }
  }

  static META = ['google_tokens.json', 'firebase_auth_session.json'];

  async pushFiles() {
    const uploads = path.join(this.c.dataDir, 'uploads');
    // --update: a stale (deposed) leader must never overwrite a newer file on the hub
    if (fs.existsSync(uploads)) await this.rclone(['copy', uploads, `hub:${this.c.filesBase}/uploads`, '--update']);
    await this.rclone(['copy', this.c.dataDir, `hub:${this.c.filesBase}/meta`, '--update', ...HubDrivers.META.flatMap((f) => ['--include', `/${f}`])]);
  }

  async pullFiles() {
    const uploads = path.join(this.c.dataDir, 'uploads');
    fs.mkdirSync(uploads, { recursive: true });
    await this.rclone(['copy', `hub:${this.c.filesBase}/uploads`, uploads]);
    await this.rclone(['copy', `hub:${this.c.filesBase}/meta`, this.c.dataDir, ...HubDrivers.META.flatMap((f) => ['--include', `/${f}`])]);
  }
}

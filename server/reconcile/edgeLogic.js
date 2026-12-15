/**
 * The testable core of the standby's edge agent (edgeAgent.js): what to do now, and how to put a restored
 * snapshot into a database the app still has open.
 */
import Database from 'better-sqlite3';

/**
 * Decide the next action from what the agent observed. Pure.
 *
 *   mode          'follower' (normal: minos writes, this node follows) | 'promoted' (this node took writes during an outage)
 *   minosHealthy  minos' /api/health answers now
 *   outageSeen    minos was unreachable for a while since the last catch-up (a failover could have happened)
 *   dirty         this node's data differs from the last caught-up copy (meaningful tables only)
 *   stray         a local write was already flagged while minos was up
 *   markerChanged the replica on the hub changed since the last catch-up
 *
 * Why "dirty" alone does not promote: the standby can also be written through its own address
 * (http://<tailnet-ip>:4191) while minos is fine. Flipping production to a stale copy because of that would be
 * worse than the outage. A write only promotes the node when minos was actually down.
 */
export function decide({ mode, minosHealthy, outageSeen, dirty, stray, markerChanged }) {
  if (mode === 'promoted') return minosHealthy ? 'alert-reconcile' : 'stay-promoted';
  if (dirty) return outageSeen ? 'promote' : stray ? 'idle' : 'flag-stray';
  if (minosHealthy && markerChanged) return 'catchup';
  return 'idle';
}

/**
 * Replace the content of `livePath` with `snapshotPath` through SQLite's online backup API, so the app's open
 * connections stay valid (they see the new content on their next statement) and no file is swapped under them.
 * Readers wait on the busy timeout while it runs (a few MB: well under a second).
 */
export async function applySnapshot(livePath, snapshotPath) {
  const src = new Database(snapshotPath, { readonly: true, fileMustExist: true });
  try {
    const ok = src.pragma('integrity_check', { simple: true });
    if (ok !== 'ok') throw new Error(`snapshot failed integrity_check: ${ok}`);
    await src.backup(livePath);
  } finally {
    src.close();
  }
  const dst = new Database(livePath, { fileMustExist: true });
  try {
    dst.pragma('journal_mode = WAL'); // the app expects WAL; a snapshot taken in another mode must not change that
    const ok = dst.pragma('integrity_check', { simple: true });
    if (ok !== 'ok') throw new Error(`database failed integrity_check after the swap: ${ok}`);
  } finally {
    dst.close();
  }
}

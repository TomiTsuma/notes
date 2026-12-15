#!/usr/bin/env node
/**
 * Swap a merged database into a live Chlio database (run on the PRIMARY, with its app containers stopped).
 *   node apply.js <live.db> <merged.db>
 * Uses SQLite's online backup API (not a file replace), so Litestream sees ordinary page writes and keeps replicating.
 * Verifies the result has the same content fingerprint as the merged file.
 */
import Database from 'better-sqlite3';
import { applySnapshot } from './edgeLogic.js';
import { fingerprint, fingerprintDiff } from './fingerprint.js';

const [, , live, merged] = process.argv;
if (!live || !merged) { console.error('usage: apply.js <live.db> <merged.db>'); process.exit(2); }

const fp = (f) => { const d = new Database(f, { readonly: true }); try { return fingerprint(d); } finally { d.close(); } };
const revision = (f) => { const d = new Database(f, { readonly: true }); try { return d.prepare('SELECT revision r FROM app_state WHERE id = 1').get().r; } finally { d.close(); } };

await applySnapshot(live, merged);
const diff = fingerprintDiff(fp(merged), fp(live));
if (diff.length) { console.error(`MISMATCH after the swap in: ${diff.join(', ')}`); process.exit(1); }
console.log(`applied: ${live} now holds the merged data (state revision ${revision(live)}); fingerprints match.`);

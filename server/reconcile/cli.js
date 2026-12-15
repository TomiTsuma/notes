#!/usr/bin/env node
/**
 * node server/reconcile/cli.js report --base base.db --mine standby.db --theirs primary.db
 *        [--uploads-mine DIR --uploads-theirs DIR [--uploads-base DIR]] [--json]
 *
 * Read-only. `fingerprint --db file.db` prints the per-table fingerprint used to detect local writes.
 */
import { buildReport, renderMarkdown } from './report.js';
import { fingerprint } from './fingerprint.js';
import Database from 'better-sqlite3';

const [, , cmd, ...rest] = process.argv;
const opt = {};
for (let i = 0; i < rest.length; i += 1) {
  if (rest[i].startsWith('--')) {
    const k = rest[i].slice(2);
    opt[k] = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true;
  }
}

if (cmd === 'report' && opt.base && opt.mine && opt.theirs) {
  const r = buildReport({
    base: opt.base, mine: opt.mine, theirs: opt.theirs,
    mineUploads: opt['uploads-mine'], theirsUploads: opt['uploads-theirs'], baseUploads: opt['uploads-base'],
  });
  process.stdout.write(opt.json ? JSON.stringify(r, null, 2) + '\n' : renderMarkdown(r));
} else if (cmd === 'fingerprint' && opt.db) {
  const db = new Database(opt.db, { readonly: true, fileMustExist: true });
  process.stdout.write(JSON.stringify(fingerprint(db), null, 2) + '\n');
  db.close();
} else {
  console.error('usage: cli.js report --base F --mine F --theirs F [--uploads-mine D --uploads-theirs D] [--json]\n       cli.js fingerprint --db F');
  process.exit(2);
}

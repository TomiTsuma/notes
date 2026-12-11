#!/usr/bin/env node
/**
 * Host-side admin CLI. Run inside the container:
 *
 *   docker exec -it clio-app node server/cli.js token create claude-desktop --days 365
 *   docker exec -it clio-app node server/cli.js token create ci-readonly --scope read
 *   docker exec -it clio-app node server/cli.js token list
 *   docker exec -it clio-app node server/cli.js token revoke <id>
 *   docker exec -it clio-app node server/cli.js sessions revoke-all
 *
 * Literature reviews (see docs/design/021226-143000_scoping_review_screening_design.md):
 *   node server/cli.js review create "BiB scoping review"
 *   node server/cli.js review list
 *   node server/cli.js review import <review_id> <file.csv|.ris|.bib> --database Scopus  *        [--meta search_metadata.json] [--query-file search_query.txt] [--query-confirmed] [--reported N] [--run-at ISO]
 *   node server/cli.js fulltext retrieve <review_id> [--limit N] [--retry-failed]   Claude's keep + maybe list
 *   node server/cli.js fulltext status <review_id>
 *
 * This is also the break-glass path: whoever can `docker exec` on the host can always mint a token,
 * even if Google sign-in is misconfigured. The token is printed once and only its hash is stored.
 */
import { db } from './db.js';
import fs from 'node:fs';
import { createAuth, createGoogleClient } from './auth.js';
import { createScreeningService, ServiceError } from './screening/service.js';

const auth = createAuth({ db, google: createGoogleClient({}), allowedEmails: new Set(), publicUrl: '' });
const [, , group, action, ...rest] = process.argv;

function flag(name, fallback) {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : fallback;
}

function usage() {
  console.error('usage: cli.js review create <title> | review list | review import <review_id> <file> --database <name> [--meta f.json] [--query-file f] [--query-confirmed]\n       cli.js token create <name> [--scope read|write] [--days N]\n       cli.js token list\n       cli.js token revoke <id>\n       cli.js sessions revoke-all\n       cli.js fulltext retrieve|status <review_id> [--limit N] [--retry-failed]');
  process.exit(2);
}

if (group === 'token' && action === 'create') {
  const name = rest[0];
  if (!name || name.startsWith('--')) usage();
  const t = auth.createAccessToken({ name, scope: flag('scope', 'write'), expiresInDays: flag('days', null), createdBy: 'cli' });
  console.log(`Created token "${t.name}" (${t.scope}${t.expiresAt ? `, expires ${new Date(t.expiresAt).toISOString().slice(0, 10)}` : ', no expiry'})`);
  console.log('Copy it now; it cannot be shown again:\n');
  console.log(t.token);
} else if (group === 'token' && action === 'list') {
  for (const t of auth.listTokens()) {
    const state = t.revoked_at ? 'revoked' : t.expires_at && t.expires_at < Date.now() ? 'expired' : 'active';
    console.log(`${t.id}  ${state.padEnd(7)}  ${t.scope.padEnd(5)}  ${t.prefix}…  ${t.name}  (by ${t.created_by})`);
  }
} else if (group === 'token' && action === 'revoke' && rest[0]) {
  console.log(auth.revokeToken(rest[0]) ? 'Revoked.' : 'No active token with that id.');
} else if (group === 'review') {
  const svc = createScreeningService(db);
  try {
    if (action === 'create' && rest[0]) {
      const r = svc.createReview({ title: rest[0] });
      console.log(`Created review [${r.id}] ${r.title}`);
    } else if (action === 'list') {
      for (const r of svc.listReviews()) console.log(`[${r.id}] ${r.title}  identified ${r.counts.identified}, duplicates ${r.counts.duplicates}, keep ${r.counts.keep}, drop ${r.counts.drop}, maybe ${r.counts.maybe}, undecided ${r.counts.undecided}`);
    } else if (action === 'import' && rest[0] && rest[1]) {
      const file = rest[1];
      let meta = {};
      if (flag('meta')) meta = JSON.parse(fs.readFileSync(flag('meta'), 'utf8'));
      const queryText = flag('query-file') ? fs.readFileSync(flag('query-file'), 'utf8').trim() : meta.query || '';
      const database = flag('database') || meta.database;
      const reported = flag('reported') ?? meta.reported_total_results ?? meta.reported_count;
      const report = svc.importFile(rest[0], {
        filename: file.split(/[\/]/).pop(),
        text: fs.readFileSync(file, 'utf8'),
        database,
        queryText,
        queryConfirmed: rest.includes('--query-confirmed'),
        runAt: flag('run-at') || meta.search_date || null,
        reportedCount: reported == null ? undefined : Number(reported),
        meta,
      });
      console.log(JSON.stringify(report, null, 2));
    } else usage();
  } catch (e) {
    if (e instanceof ServiceError) {
      console.error(`Error: ${e.message}`);
      process.exit(1);
    }
    throw e;
  }
} else if (group === 'fulltext' && (action === 'retrieve' || action === 'status') && rest[0]) {
  const svc = createScreeningService(db);
  const reviewId = Number(rest[0]);
  if (action === 'retrieve') {
    let ids = svc.pendingRetrieval(reviewId, { includeFailed: rest.includes('--retry-failed') });
    if (flag('limit')) ids = ids.slice(0, Number(flag('limit')));
    console.log(`${ids.length} record(s) to retrieve`);
    let done = 0;
    await svc.retrieve(reviewId, ids, {
      force: rest.includes('--retry-failed'),
      onResult: (r) => console.log(`${++done}/${ids.length} [${r.recordId}] ${r.status ?? 'not recorded'}${r.route ? ` via ${r.route}` : ''}${r.note ? ` (${r.note})` : ''}`),
    });
  }
  console.log(JSON.stringify(svc.fulltextStats(reviewId)));
} else if (group === 'sessions' && action === 'revoke-all') {
  console.log(`Signed out ${db.prepare('DELETE FROM auth_sessions').run().changes} session(s).`);
} else {
  usage();
}

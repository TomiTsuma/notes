import { useCallback, useEffect, useState } from 'react';
import { ViewHeader, SectionHeader, SegmentedControl, Button, Card, Tag, Modal, TextField, Switch } from '../UI/clio';
import {
  reviewsApi,
  type CriterionKind,
  type Review,
  type ReviewSummary,
  type SearchRow,
  type DupPair,
  type RankResult,
  type Stats,
} from '../../services/reviewsApi';
import { useAppStore } from '../../store/appStore';
import Screening from './Screening';
import ChartTab from './Chart';
import ReportTab from './Report';

type Tab = 'screen' | 'overview' | 'chart' | 'report' | 'setup';
const TAG_COLORS = ['rose', 'sky', 'sage', 'amber', 'lilac', 'stone'];
const err = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Literature-review screening: reviews list, then Screen / Overview / Criteria & tags for the open one. */
export default function ReviewsView() {
  const [reviews, setReviews] = useState<ReviewSummary[] | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');

  const loadList = useCallback(async () => {
    try { setReviews(await reviewsApi.list()); setError(''); } catch (e) { setError(err(e)); }
  }, []);
  useEffect(() => { void loadList(); }, [loadList]);

  if (openId !== null) return <ReviewPage id={openId} onBack={() => { setOpenId(null); void loadList(); }} />;

  return (
    <div style={{ padding: '24px 32px', overflowY: 'auto', height: '100%', boxSizing: 'border-box' }}>
      <ViewHeader
        overline="Literature"
        title="Reviews"
        subtitle="Import search results, remove duplicates, and screen records against your eligibility criteria. Claude Desktop can suggest decisions through the Chlio MCP (screening group); you make every decision."
        actions={<Button variant="primary" icon="plus" onClick={() => setCreating(true)}>New review</Button>}
      />
      {error && <div role="alert" style={{ color: 'var(--rose-ink, #b3261e)', margin: '8px 0' }}>{error}</div>}
      {reviews === null ? <p className="cl-faint">Loading…</p> : reviews.length === 0 ? (
        <p className="cl-faint" style={{ marginTop: 24 }}>No reviews yet. Create one, add your criteria, then import the CSV/RIS/BibTeX exports from your searches.</p>
      ) : (
        <div className="cl-col" style={{ gap: 12, marginTop: 16 }}>
          {reviews.map((r) => (
            <Card key={r.id} hover onClick={() => setOpenId(r.id)} style={{ cursor: 'pointer' }}>
              <div className="cl-row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                <div style={{ minWidth: 0 }}>
                  <b style={{ fontSize: 15 }}>{r.title}</b>
                  <div className="cl-faint" style={{ fontSize: 12, marginTop: 4 }}>
                    {r.counts.unique} unique records ({r.counts.duplicates} duplicates merged) · criteria v{r.criteriaVersion}
                  </div>
                </div>
                <div className="cl-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  <Tag tone="sage">keep {r.counts.keep}</Tag>
                  <Tag tone="amber">maybe {r.counts.maybe}</Tag>
                  <Tag tone="rose">drop {r.counts.drop}</Tag>
                  <Tag outline>to screen {r.counts.undecided}</Tag>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
      {creating && (
        <Modal title="New review" onClose={() => setCreating(false)}
          footer={<><Button variant="ghost" onClick={() => setCreating(false)}>Cancel</Button>
            <Button variant="primary" disabled={!title.trim()} onClick={async () => {
              try { const r = await reviewsApi.create(title.trim()); setCreating(false); setTitle(''); setOpenId(r.id); } catch (e) { setError(err(e)); }
            }}>Create</Button></>}>
          <TextField label="Title" value={title} autoFocus onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Diffusion models for molecule generation: a scoping review" />
        </Modal>
      )}
    </div>
  );
}

function ReviewPage({ id, onBack }: { id: number; onBack: () => void }) {
  const [review, setReview] = useState<Review | null>(null);
  const [tab, setTab] = useState<Tab>('screen');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try { setReview(await reviewsApi.get(id)); setError(''); } catch (e) { setError(err(e)); }
  }, [id]);
  useEffect(() => { void refresh(); }, [refresh]);

  if (!review) return <div style={{ padding: 32 }}>{error ? <span role="alert">{error}</span> : <span className="cl-faint">Loading…</span>}</div>;

  const noCriteria = review.criteria.length === 0;
  return (
    <div style={{ padding: '20px 32px', overflow: 'hidden', height: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column' }}>
      <ViewHeader
        overline="Review"
        title={review.title}
        subtitle={`${review.counts.unique} unique · keep ${review.counts.keep} · maybe ${review.counts.maybe} · drop ${review.counts.drop} · to screen ${review.counts.undecided} · criteria v${review.criteriaVersion}`}
        actions={<><SegmentedControl value={tab} onChange={(v: string) => setTab(v as Tab)} options={[{ value: 'screen', label: 'Screen' }, { value: 'overview', label: 'Overview' }, { value: 'chart', label: 'Chart' }, { value: 'report', label: 'Report' }, { value: 'setup', label: 'Criteria & tags' }]} /><Button variant="ghost" onClick={onBack}>All reviews</Button></>}
      />
      {error && <div role="alert" style={{ color: 'var(--rose-ink, #b3261e)' }}>{error}</div>}
      {noCriteria && tab === 'screen' && (
        <div style={{ padding: '8px 12px', border: '1px solid var(--line)', borderRadius: 8, marginBottom: 8, fontSize: 13 }}>
          No eligibility criteria yet. Add them under <b>Criteria &amp; tags</b> (or ask Claude Desktop to, via the MCP) so decisions and AI suggestions can cite them.
        </div>
      )}
      <div style={{ flex: 1, minHeight: 0, overflowY: tab === 'screen' ? 'hidden' : 'auto', paddingTop: 8 }}>
        {tab === 'screen' && <Screening review={review} onChanged={refresh} />}
        {tab === 'overview' && <Overview review={review} onChanged={refresh} onDeleted={onBack} />}
        {tab === 'chart' && <ChartTab review={review} onChanged={refresh} />}
        {tab === 'report' && <ReportTab review={review} />}
        {tab === 'setup' && <Setup review={review} onChanged={refresh} />}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------ overview + import
function Overview({ review, onChanged, onDeleted }: { review: Review; onChanged: () => void; onDeleted: () => void }) {
  const [stats, setStats] = useState<Stats | null>(null);
  const [searches, setSearches] = useState<SearchRow[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const [database, setDatabase] = useState('');
  const [query, setQuery] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [method, setMethod] = useState<'database' | 'other'>('database');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [s, se] = await Promise.all([reviewsApi.stats(review.id), reviewsApi.searches(review.id)]);
      setStats(s); setSearches(se);
    } catch (e) { setMsg(err(e)); }
  }, [review.id]);
  useEffect(() => { void load(); }, [load, review.counts.keep, review.counts.drop, review.counts.maybe]);

  const doImport = async () => {
    if (!file || !database.trim()) return;
    setBusy(true); setMsg('');
    try {
      const r = await reviewsApi.importFile(review.id, { filename: file.name, text: await file.text(), database: database.trim(), method, queryText: query, queryConfirmed: confirmed });
      setMsg(`Imported ${r.added} records from ${database.trim()}: ${r.duplicates.doi} duplicates by DOI and ${r.duplicates.title} by title merged into earlier records; ${r.missingDoi} without DOI, ${r.missingAbstract} without abstract.`);
      setFile(null); setDatabase(''); setQuery(''); setConfirmed(false); setMethod('database');
      onChanged(); await load();
    } catch (e) { setMsg(err(e)); } finally { setBusy(false); }
  };

  const patchSearch = async (searchId: number, patch: { queryText?: string; queryConfirmed?: boolean }) => {
    try { await reviewsApi.updateSearch(review.id, searchId, patch); onChanged(); await load(); } catch (e) { setMsg(err(e)); }
  };
  const addQuery = (searchId: number) => {
    const q = window.prompt('Exact search string, or how these records were found:');
    if (q?.trim()) void patchSearch(searchId, { queryText: q.trim() });
  };

  const f = stats?.flow;
  const ai = stats?.ai;
  return (
    <div className="cl-col" style={{ gap: 24, maxWidth: 920 }}>
      <section>
        <SectionHeader title="Records identified" icon="search" />
        <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse' }}>
          <thead><tr className="cl-faint" style={{ textAlign: 'left' }}><th>Database</th><th>Retrieved</th><th>Reported</th><th>Merged as duplicates</th><th>Query</th></tr></thead>
          <tbody>
            {searches.map((s) => (
              <tr key={s.id} style={{ borderTop: '1px solid var(--line)' }}>
                <td style={{ padding: '6px 0' }}>{s.database}{s.status !== 'ok' && <Tag tone="rose">{s.status}</Tag>}{s.method === 'other' && <Tag outline>other method</Tag>}{s.via === 'mcp' && <Tag tone="lilac" outline>added by assistant</Tag>}{s.via === 'sync' && <Tag tone="sky" outline>synced</Tag>}</td>
                <td>{s.retrieved}</td>
                <td>{s.reportedCount ?? '–'}</td>
                <td>{s.duplicates}</td>
                <td>{s.queryConfirmed ? <Tag tone="sage">confirmed</Tag> : <Tag tone="amber">unconfirmed</Tag>}{s.queryText && <details style={{ display: 'inline-block', marginLeft: 6 }}><summary className="cl-faint" style={{ cursor: 'pointer' }}>show</summary><pre style={{ whiteSpace: 'pre-wrap', fontSize: 11, maxWidth: 420 }}>{s.queryText}</pre></details>}{!s.queryConfirmed && (s.queryText
                  ? <Button size="sm" variant="ghost" onClick={() => window.confirm(`Confirm that this is the query actually run?

${s.queryText}`) && void patchSearch(s.id, { queryConfirmed: true })}>Confirm</Button>
                  : <Button size="sm" variant="ghost" onClick={() => addQuery(s.id)}>Add query</Button>)}</td>
              </tr>
            ))}
            {searches.length === 0 && <tr><td colSpan={5} className="cl-faint" style={{ padding: 8 }}>Nothing imported yet.</td></tr>}
          </tbody>
        </table>
        {f && <p style={{ fontSize: 13, marginTop: 10 }}>
          <b>{f.identified}</b> identified − <b>{f.duplicatesRemoved}</b> duplicates = <b>{f.screened}</b> screened → keep <b>{f.keep}</b> · maybe <b>{f.maybe}</b> · drop <b>{f.drop}</b> · still to screen <b>{f.undecided}</b>
        </p>}
        {f && f.dropReasons.length > 0 && <p className="cl-faint" style={{ fontSize: 12 }}>Drop reasons: {f.dropReasons.map((r) => `${r.reason} × ${r.count}`).join(' · ')}</p>}
      </section>

      <section>
        <SectionHeader title="Import a search" icon="upload" />
        <p className="cl-faint" style={{ fontSize: 12, margin: '0 0 8px' }}>CSV (title, abstract, doi, authors, year… columns are matched by name), RIS or BibTeX. Records with the same DOI, or the same title and a year within one, are merged and counted as duplicates; nothing is deleted.</p>
        <div className="cl-col" style={{ gap: 8 }}>
          <input type="file" accept=".csv,.ris,.bib,.bibtex,.txt" onChange={(e) => setFile(e.target.files?.[0] ?? null)} aria-label="Search results file" />
          <TextField label="Database" placeholder="e.g. PubMed, Scopus, ACM Digital Library" value={database} onChange={(e) => setDatabase(e.target.value)} />
          <select aria-label="How were these records identified?" value={method} onChange={(e) => setMethod(e.target.value as 'database' | 'other')} style={{ alignSelf: 'flex-start' }}>
            <option value="database">Database search</option>
            <option value="other">Other method (citation chasing, hand search…)</option>
          </select>
          <TextField label="Query as run" multiline rows={3} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Paste the exact search string (needed to report the search)" />
          <div className="cl-row" style={{ gap: 8, alignItems: 'center' }}><Switch on={confirmed} onChange={setConfirmed} label="Query confirmed" /><span style={{ fontSize: 13 }}>This is the query that was actually run</span></div>
          <div><Button variant="primary" icon="upload" disabled={!file || !database.trim() || busy} onClick={doImport}>{busy ? 'Importing…' : 'Import'}</Button></div>
          {msg && <p role="status" style={{ fontSize: 13 }}>{msg}</p>}
        </div>
      </section>

      <section>
        <SectionHeader title="Priority ranking" icon="spark" />
        <p className="cl-faint" style={{ fontSize: 12, margin: '0 0 8px' }}>
          Learns from the records you have kept and dropped (TF-IDF + logistic regression, in your own database) and orders the undecided ones, so likely keeps come first (Screen → Order). It only changes the order: nothing is hidden or decided for you. Recompute as you decide more; it needs 5 kept and 5 dropped.
        </p>
        <div className="cl-row" style={{ gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <Button disabled={busy} onClick={async () => {
            setBusy(true); setMsg('');
            try { const r: RankResult = await reviewsApi.computeRanking(review.id); setMsg(r.ready ? `Ranked ${r.scored} records (cross-validated AUC ${r.auc ?? 'n/a'}).` : r.reason); await load(); } catch (e) { setMsg(err(e)); } finally { setBusy(false); }
          }}>{stats?.ranking?.computedAt ? 'Recompute ranking' : 'Compute ranking'}</Button>
          {stats?.ranking?.computedAt && <span style={{ fontSize: 13 }}>Last computed {stats.ranking.computedAt.slice(0, 16).replace('T', ' ')} from {stats.ranking.nKeep} keeps and {stats.ranking.nDrop} drops · cross-validated AUC <b>{stats.ranking.auc ?? 'n/a'}</b> (0.5 = no better than chance; 1 = perfect)</span>}
        </div>
      </section>

      <Duplicates review={review} onChanged={() => { onChanged(); void load(); }} />

      {ai && (
        <section>
          <SectionHeader title="Claude's list" icon="spark" />
          <p style={{ fontSize: 13 }}>
            Keep <b>{ai.counts.keep}</b> · maybe <b>{ai.counts.maybe}</b> · drop <b>{ai.counts.drop}</b> · to screen <b>{ai.counts.undecided}</b>. A reference only: none of it is counted in your results or the PRISMA diagram.
          </p>
          {ai.dropReasons.length > 0 && <p className="cl-faint" style={{ fontSize: 12 }}>Claude&apos;s drop reasons: {ai.dropReasons.map((r) => `${r.reason} × ${r.count}`).join(' · ')}</p>}
          <div className="cl-row" style={{ gap: 8, marginBottom: 6 }}>
            <a href={reviewsApi.exportUrl(review.id, 'all', 'ai')}><Button size="sm" icon="download">All records with Claude&apos;s list (CSV)</Button></a>
          </div>
          <p style={{ fontSize: 13 }}>
            {ai.stale ? `${ai.stale} of Claude's decisions are stale because the criteria changed. ` : ''}
            {ai.compared > 0
              ? <>On the {ai.compared} you decided, the AI agreed {Math.round((ai.agreement ?? 0) * 100)}% of the time (kappa {ai.kappa ?? 'n/a'}). It said <b>drop</b> where you kept {ai.aiDropHumanKeep}×, and <b>keep</b> where you dropped {ai.aiKeepHumanDrop}×.</>
              : 'Once you have decided some of them, agreement with your decisions appears here.'}
          </p>
        </section>
      )}

      <section>
        <SectionHeader title="Export" icon="download" />
        <div className="cl-row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {(['keep', 'maybe', 'drop', 'undecided', 'all', 'ft-keep', 'ft-drop'] as const).map((v) => <a key={v} href={reviewsApi.exportUrl(review.id, v)}><Button size="sm">{v} (CSV)</Button></a>)}
        </div>
      </section>

      <section>
        <Button variant="danger" size="sm" onClick={async () => {
          if (window.confirm(`Delete "${review.title}" with all its records, decisions, tags and notes? This cannot be undone.`)) { await reviewsApi.remove(review.id); onDeleted(); }
        }}>Delete this review</Button>
      </section>
    </div>
  );
}

// ------------------------------------------------------------------------------------------ possible duplicates
/** Near-duplicates (small spelling differences, subtitles) that the exact DOI/title match missed. Nothing merges without a click. */
function Duplicates({ review, onChanged }: { review: Review; onChanged: () => void }) {
  const [pairs, setPairs] = useState<DupPair[] | null>(null);
  const [total, setTotal] = useState(0);
  const [msg, setMsg] = useState('');
  const check = async () => {
    try { const r = await reviewsApi.duplicateCandidates(review.id); setPairs(r.pairs); setTotal(r.total); setMsg(''); } catch (e) { setMsg(err(e)); }
  };
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); await check(); onChanged(); } catch (e) { setMsg(err(e)); } };
  return (
    <section>
      <SectionHeader title="Possible duplicates" icon="link" />
      <p className="cl-faint" style={{ fontSize: 12, margin: '0 0 8px' }}>
        Pairs with very similar titles whose DOIs or exact titles did not match. Merging keeps the record on the left, moves any decision, notes and tags across, and counts the other as a duplicate in the PRISMA numbers. You can undo it from the duplicate record.
      </p>
      <Button onClick={check}>{pairs ? 'Check again' : 'Find possible duplicates'}</Button>
      {msg && <p role="alert" style={{ color: 'var(--rose-ink, #b3261e)', fontSize: 13 }}>{msg}</p>}
      {pairs && pairs.length === 0 && <p className="cl-faint" style={{ fontSize: 13 }}>No further candidates.</p>}
      {pairs && pairs.length > 0 && <p className="cl-faint" style={{ fontSize: 12 }}>{total} candidate pair{total === 1 ? '' : 's'}{total > pairs.length ? ` (showing ${pairs.length})` : ''}.</p>}
      {pairs?.map((p) => (
        <div key={`${p.a.id}-${p.b.id}`} style={{ border: '1px solid var(--line)', borderRadius: 8, padding: 10, margin: '8px 0' }}>
          <div className="cl-row" style={{ gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
            {[p.a, p.b].map((r) => (
              <div key={r.id} style={{ flex: '1 1 280px', fontSize: 13 }}>
                <b>{r.title}</b>
                <div className="cl-faint" style={{ fontSize: 12 }}>{r.year ?? 'n.d.'} · {r.source}{r.doi ? ` · ${r.doi}` : ' · no DOI'}{r.decision ? ` · ${r.decision}` : ''}</div>
              </div>
            ))}
          </div>
          <div className="cl-row" style={{ gap: 8, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <Tag outline>{Math.round(p.similarity * 100)}% similar</Tag>
            {p.proposedBy && <span style={{ fontSize: 12 }}>Proposed by Claude{p.reason ? `: ${p.reason}` : ''}</span>}
            <Button size="sm" variant="primary" onClick={() => act(() => reviewsApi.merge(review.id, p.a.id, p.b.id))}>Merge into left</Button>
            <Button size="sm" onClick={() => act(() => reviewsApi.merge(review.id, p.b.id, p.a.id))}>Merge into right</Button>
            <Button size="sm" variant="ghost" onClick={() => act(() => reviewsApi.dismissDuplicate(review.id, p.a.id, p.b.id))}>Not a duplicate</Button>
          </div>
        </div>
      ))}
    </section>
  );
}

// ------------------------------------------------------------------------------------------ criteria, keywords, tags
function Setup({ review, onChanged }: { review: Review; onChanged: () => void }) {
  const [protocol, setProtocol] = useState(review.protocol);
  const [inc, setInc] = useState(review.includeTerms.join(', '));
  const [exc, setExc] = useState(review.excludeTerms.join(', '));
  const [draft, setDraft] = useState<{ kind: CriterionKind; text: string }>({ kind: 'inclusion', text: '' });
  const [editing, setEditing] = useState<{ code: string; text: string } | null>(null);
  const [newTag, setNewTag] = useState('');
  const [msg, setMsg] = useState('');
  const projects = useAppStore((s) => s.projects);
  const run = async (fn: () => Promise<unknown>) => { try { setMsg(''); await fn(); onChanged(); } catch (e) { setMsg(err(e)); } };
  const terms = (s: string) => s.split(/[\n,;]/).map((t) => t.trim()).filter(Boolean);

  return (
    <div className="cl-col" style={{ gap: 24, maxWidth: 820 }}>
      {msg && <div role="alert" style={{ color: 'var(--rose-ink, #b3261e)' }}>{msg}</div>}
      <section>
        <SectionHeader title="Research question / protocol" icon="file" />
        <TextField multiline rows={3} value={protocol} onChange={(e) => setProtocol(e.target.value)} onBlur={() => protocol !== review.protocol && run(() => reviewsApi.update(review.id, { protocol }))} placeholder="Population, concept, context, and the question the review answers" />
      </section>

      <section>
        <SectionHeader title="Linked project" icon="file" />
        <p className="cl-faint" style={{ fontSize: 12, margin: '0 0 8px' }}>Papers on the project&apos;s reading list are added to this review automatically (reported as &quot;other methods&quot;). Removing a paper from the list keeps its record here.</p>
        <select aria-label="Linked project" value={review.projectId ?? ''} onChange={(e) => void run(() => reviewsApi.update(review.id, { projectId: e.target.value || null }))}>
          <option value="">Not linked</option>
          {review.projectId && !projects.some((p) => p.id === review.projectId) && <option value={review.projectId}>{review.reading?.projectName ?? 'Deleted project'}</option>}
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {review.reading && <p role="status" style={{ fontSize: 12, marginTop: 6 }}>{review.reading.synced} of {review.reading.onList} listed papers are in the review{review.reading.noLongerOnList > 0 ? `; ${review.reading.noLongerOnList} synced earlier are no longer on the list` : ''}.</p>}
      </section>

      <section>
        <SectionHeader title="Eligibility criteria" icon="check" />
        <p className="cl-faint" style={{ fontSize: 12, margin: '0 0 8px' }}>
          Keep a record only if <b>all</b> inclusion criteria are met; drop it if <b>any</b> exclusion criterion is met. Codes are permanent. Editing a criterion marks existing AI suggestions as stale (currently version {review.criteriaVersion}). Claude Desktop can read these and add them too.
        </p>
        {review.criteria.map((c) => (
          <div key={c.code} className="cl-row" style={{ gap: 8, alignItems: 'flex-start', padding: '6px 0', borderTop: '1px solid var(--line)', flexWrap: 'nowrap' }}>
            <Tag tone={c.kind === 'inclusion' ? 'sage' : 'rose'}>{c.code}</Tag>
            {editing?.code === c.code ? (
              <>
                <input aria-label={`Edit ${c.code}`} value={editing.text} autoFocus onChange={(e) => setEditing({ code: c.code, text: e.target.value })} style={{ flex: 1 }} />
                <Button size="sm" variant="primary" onClick={() => run(async () => { await reviewsApi.updateCriterion(review.id, c.code, editing.text); setEditing(null); })}>Save</Button>
                <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
              </>
            ) : (
              <>
                <span style={{ flex: 1, fontSize: 13.5 }}>{c.text}</span>
                <Button size="sm" variant="ghost" icon="pencil" onClick={() => setEditing({ code: c.code, text: c.text })}>Edit</Button>
                <Button size="sm" variant="ghost" icon="trash" onClick={() => window.confirm(`Remove ${c.code}? Its code is retired and never reused.`) && run(() => reviewsApi.removeCriterion(review.id, c.code))}>Remove</Button>
              </>
            )}
          </div>
        ))}
        <div className="cl-row" style={{ gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'nowrap' }}>
          <select aria-label="Criterion type" value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as CriterionKind })}>
            <option value="inclusion">Inclusion</option>
            <option value="exclusion">Exclusion</option>
          </select>
          <input aria-label="New criterion" placeholder="e.g. Generates small molecules with a diffusion or flow-matching model" value={draft.text}
            onChange={(e) => setDraft({ ...draft, text: e.target.value })} style={{ flex: 1 }}
            onKeyDown={(e) => { if (e.key === 'Enter' && draft.text.trim()) void run(async () => { await reviewsApi.addCriterion(review.id, draft.kind, draft.text); setDraft({ ...draft, text: '' }); }); }} />
          <Button variant="primary" icon="plus" disabled={!draft.text.trim()} onClick={() => run(async () => { await reviewsApi.addCriterion(review.id, draft.kind, draft.text); setDraft({ ...draft, text: '' }); })}>Add</Button>
        </div>
      </section>

      <section>
        <SectionHeader title="Highlight keywords" icon="bulb" />
        <p className="cl-faint" style={{ fontSize: 12, margin: '0 0 8px' }}>Shown in the abstract while screening: include terms in green, exclude terms in red. Separate with commas.</p>
        <TextField label="Include terms" value={inc} onChange={(e) => setInc(e.target.value)} onBlur={() => run(() => reviewsApi.update(review.id, { includeTerms: terms(inc) }))} placeholder="diffusion, flow matching, de novo design" />
        <TextField label="Exclude terms" value={exc} onChange={(e) => setExc(e.target.value)} onBlur={() => run(() => reviewsApi.update(review.id, { excludeTerms: terms(exc) }))} placeholder="protein folding, antibody, survey" />
      </section>

      <section>
        <SectionHeader title="Tags" icon="tag" />
        <p className="cl-faint" style={{ fontSize: 12, margin: '0 0 8px' }}>Your own categories (e.g. method, dataset, review paper). Assign them to records while screening.</p>
        {review.tags.map((t) => (
          <div key={t.id} className="cl-row" style={{ gap: 8, alignItems: 'center', padding: '4px 0', flexWrap: 'nowrap' }}>
            <Tag tone={t.color || 'stone'}>{t.name}</Tag>
            <span className="cl-faint" style={{ fontSize: 12 }}>{t.count ?? 0} records</span>
            <span style={{ flex: 1 }} />
            <select aria-label={`Colour of ${t.name}`} value={t.color || 'stone'} onChange={(e) => run(() => reviewsApi.updateTag(review.id, t.id, { color: e.target.value }))}>
              {TAG_COLORS.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <Button size="sm" variant="ghost" icon="pencil" onClick={() => { const n = window.prompt('Rename tag', t.name); if (n && n.trim()) void run(() => reviewsApi.updateTag(review.id, t.id, { name: n.trim() })); }}>Rename</Button>
            <Button size="sm" variant="ghost" icon="trash" onClick={() => window.confirm(`Delete tag "${t.name}" from ${t.count ?? 0} records?`) && run(() => reviewsApi.deleteTag(review.id, t.id))}>Delete</Button>
          </div>
        ))}
        <div className="cl-row" style={{ gap: 8, marginTop: 8, flexWrap: 'nowrap' }}>
          <input aria-label="New tag name" placeholder="new tag…" value={newTag} onChange={(e) => setNewTag(e.target.value)} style={{ flex: 1 }}
            onKeyDown={(e) => { if (e.key === 'Enter' && newTag.trim()) void run(async () => { await reviewsApi.createTag(review.id, newTag.trim()); setNewTag(''); }); }} />
          <Button icon="plus" disabled={!newTag.trim()} onClick={() => run(async () => { await reviewsApi.createTag(review.id, newTag.trim()); setNewTag(''); })}>Add tag</Button>
        </div>
      </section>

      <section>
        <SectionHeader title="Claude Desktop" icon="spark" />
        <div className="cl-row" style={{ gap: 10, alignItems: 'center' }}>
          <Switch on={review.allowAi} onChange={(v) => run(() => reviewsApi.update(review.id, { allowAi: v }))} label="Allow AI suggestions" />
          <span style={{ fontSize: 13 }}>Allow AI suggestions for this review</span>
        </div>
        <p className="cl-faint" style={{ fontSize: 12, marginTop: 6 }}>
          Connect Claude Desktop with an access token and include <code>screening</code> in the connector&apos;s groups. Claude keeps its own list (decisions with a reason, tags and notes), shown in the second row on the Screen tab. It never changes your decisions, tags or notes.
        </p>
      </section>
    </div>
  );
}

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Tag, SearchField, Kbd } from '../UI/clio';
import { useAppStore } from '../../store/appStore';
import {
  reviewsApi,
  type Decision,
  type RecordView,
  type Review,
  type ReviewRecord,
} from '../../services/reviewsApi';

const PAGE = 50;
const VIEWS: { id: RecordView; label: string; key: 'undecided' | 'keep' | 'drop' | 'maybe' | 'total' | 'duplicates' }[] = [
  { id: 'undecided', label: 'To screen', key: 'undecided' },
  { id: 'keep', label: 'Keep', key: 'keep' },
  { id: 'maybe', label: 'Maybe', key: 'maybe' },
  { id: 'drop', label: 'Drop', key: 'drop' },
  { id: 'all', label: 'All', key: 'total' },
  { id: 'duplicates', label: 'Duplicates', key: 'duplicates' },
];
const FT_VIEWS: { id: RecordView; label: string; key: 'ftTodo' | 'ftKeep' | 'ftMaybe' | 'ftDrop' }[] = [
  { id: 'ft-todo', label: 'To assess', key: 'ftTodo' },
  { id: 'ft-keep', label: 'Include', key: 'ftKeep' },
  { id: 'ft-maybe', label: 'Maybe', key: 'ftMaybe' },
  { id: 'ft-drop', label: 'Exclude', key: 'ftDrop' },
];
// Claude's own list: the same views, minus duplicates (those are shared)
const AI_VIEWS: { id: RecordView; label: string; key: 'undecided' | 'keep' | 'drop' | 'maybe' | 'total' }[] = [
  { id: 'undecided', label: 'To screen', key: 'undecided' },
  { id: 'keep', label: 'Keep', key: 'keep' },
  { id: 'maybe', label: 'Maybe', key: 'maybe' },
  { id: 'drop', label: 'Drop', key: 'drop' },
  { id: 'all', label: 'All', key: 'total' },
];
type List = 'mine' | 'ai';
type Stage = 'abstract' | 'fulltext';
const DECISION_TONE: Record<Decision, string> = { keep: 'sage', drop: 'rose', maybe: 'amber' };
const Stars = ({ n }: { n: number }) => <span title={`Priority ${n}/5 (ordering aid only, from your own decisions)`} aria-label={`priority ${n} of 5`} style={{ fontSize: 11, letterSpacing: 1, color: 'var(--amber-ink, #b7791f)' }}>{'★'.repeat(n)}{'☆'.repeat(5 - n)}</span>;
const safeHttp = (u?: string | null) => (u && /^https?:\/\//i.test(u) ? u : undefined);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Abstract text with include terms marked green and exclude terms marked red. */
function Highlighted({ text, include, exclude }: { text: string; include: string[]; exclude: string[] }) {
  const parts = useMemo(() => {
    const terms = [...include, ...exclude].filter(Boolean);
    if (!terms.length) return [text];
    const re = new RegExp(`(${terms.sort((a, b) => b.length - a.length).map(escapeRe).join('|')})`, 'gi');
    return text.split(re);
  }, [text, include, exclude]);
  const inc = useMemo(() => new Set(include.map((t) => t.toLowerCase())), [include]);
  const exc = useMemo(() => new Set(exclude.map((t) => t.toLowerCase())), [exclude]);
  return (
    <>
      {parts.map((p, i) => {
        const l = p.toLowerCase();
        if (inc.has(l)) return <mark key={i} style={{ background: 'color-mix(in srgb, var(--sage, #7bb661) 35%, transparent)', color: 'inherit', borderRadius: 3 }}>{p}</mark>;
        if (exc.has(l)) return <mark key={i} style={{ background: 'color-mix(in srgb, var(--rose, #e07a7a) 35%, transparent)', color: 'inherit', borderRadius: 3 }}>{p}</mark>;
        return <React.Fragment key={i}>{p}</React.Fragment>;
      })}
    </>
  );
}

interface Props {
  review: Review;
  /** Called after anything that changes counts so the page header can refresh. */
  onChanged: () => void;
}

export default function Screening({ review, onChanged }: Props) {
  const [stage, setStage] = useState<Stage>('abstract');
  const [view, setView] = useState<RecordView>('undecided');
  const [list, setList] = useState<List>('mine'); // whose decisions and tags the views and tag filter refer to
  const [order, setOrder] = useState<'' | 'rank'>('');
  const files = useAppStore((s) => s.files);
  const [tag, setTag] = useState('');
  const [ai, setAi] = useState('');
  const [q, setQ] = useState('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<{ total: number; records: ReviewRecord[] }>({ total: 0, records: [] });
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<ReviewRecord | null>(null);
  const [notes, setNotes] = useState('');
  const [reason, setReason] = useState('');
  const [newTag, setNewTag] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const notesRef = useRef<HTMLTextAreaElement>(null);

  const exclusion = useMemo(() => review.criteria.filter((c) => c.kind === 'exclusion'), [review.criteria]);

  const load = useCallback(async () => {
    try {
      const aiDisagrees = ai === 'disagree';
      const res = await reviewsApi.records(review.id, { list, view, tag: tag || undefined, q: q || undefined, ai: aiDisagrees ? undefined : ai || undefined, aiDisagrees, offset, limit: PAGE, order: order || undefined });
      setPage({ total: res.total, records: res.records });
      setError('');
      return res.records;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return [];
    }
  }, [review.id, list, view, tag, ai, q, offset, order]);

  // reload when filters change; pick the first record if nothing valid is selected
  useEffect(() => {
    let live = true;
    load().then((recs) => {
      if (!live) return;
      setSelectedId((cur) => (cur !== null && recs.some((r) => r.id === cur) ? cur : recs[0]?.id ?? null));
    });
    return () => { live = false; };
  }, [load]);

  // refresh when the tab regains focus: Claude (MCP) may have added suggestions meanwhile
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible') { void load(); if (selectedId) void reviewsApi.record(selectedId).then(setDetail).catch(() => undefined); } };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [load, selectedId]);

  useEffect(() => {
    if (selectedId === null) { setDetail(null); return; }
    let live = true;
    reviewsApi.record(selectedId).then((r) => { if (live) { setDetail(r); setNotes(r.notes); setReason(''); } }).catch((e) => setError(String(e.message || e)));
    return () => { live = false; };
  }, [selectedId]);

  const move = useCallback((delta: number) => {
    const recs = page.records;
    const i = recs.findIndex((r) => r.id === selectedId);
    const next = recs[Math.min(recs.length - 1, Math.max(0, (i < 0 ? 0 : i) + delta))];
    if (next) setSelectedId(next.id);
  }, [page.records, selectedId]);

  const decide = useCallback(async (decision: Decision | null, why = '') => {
    if (!detail || busy || detail.dupOf) return;
    setBusy(true);
    try {
      const i = page.records.findIndex((r) => r.id === detail.id);
      const text = why || (decision === 'drop' ? reason : '');
      const updated = stage === 'fulltext' ? await reviewsApi.decideFulltext(detail.id, decision, text) : await reviewsApi.decide(detail.id, decision, text);
      setDetail(updated);
      onChanged();
      const recs = await load();
      // in the "To screen" / "To assess" view the decided record leaves the list: land on the record that took its place
      const viewKey = view.startsWith('ft-') ? view.slice(3) : view;
      if (list === 'mine' && (view === 'undecided' || view === 'ft-todo' || (viewKey !== 'all' && viewKey !== decision))) setSelectedId(recs[Math.min(i, recs.length - 1)]?.id ?? null);
      else if (i >= 0 && recs[i + 1]) setSelectedId(recs[i + 1].id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [detail, busy, page.records, load, onChanged, view, list, reason, stage]);

  const switchStage = (s: Stage) => { setStage(s); setList('mine'); setView(s === 'fulltext' ? 'ft-todo' : 'undecided'); setOffset(0); setSelectedId(null); };
  const linkPdf = async (fileId: string | null) => {
    if (!detail) return;
    try { await reviewsApi.setPdf(detail.id, fileId); setDetail(await reviewsApi.record(detail.id)); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };

  const accept = async () => {
    if (!detail) return;
    try {
      setDetail(await reviewsApi.accept(detail.id));
      onChanged();
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };

  const showView = (l: List, v: RecordView) => { setList(l); setView(v); setOffset(0); };
  const clearClaude = async () => {
    if (!detail || !window.confirm("Remove Claude's decision, tags and notes for this record? Yours are not affected.")) return;
    try {
      setDetail(await reviewsApi.clearClaudeEntry(detail.id));
      onChanged();
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };

  const toggleTag = async (id: number, on: boolean) => {
    if (!detail) return;
    await reviewsApi.setTags(detail.id, on ? { add: [id] } : { remove: [id] });
    setDetail(await reviewsApi.record(detail.id));
    void load();
    onChanged();
  };
  const addNewTag = async () => {
    const name = newTag.trim();
    if (!name || !detail) return;
    await reviewsApi.setTags(detail.id, { add: [name] });
    setNewTag('');
    setDetail(await reviewsApi.record(detail.id));
    onChanged();
  };
  const saveNotes = async () => {
    if (detail && notes !== detail.notes) { await reviewsApi.setNotes(detail.id, notes); setDetail({ ...detail, notes }); void load(); }
  };

  // keyboard: K keep, D drop, M maybe, U clear, J/ArrowDown next, P/ArrowUp previous, 1-9 drop with that exclusion criterion
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'k') void decide('keep');
      else if (k === 'd') void decide('drop');
      else if (k === 'm') void decide('maybe');
      else if (k === 'u') void decide(null);
      else if (k === 'j' || k === 'arrowdown') { e.preventDefault(); move(1); }
      else if (k === 'p' || k === 'arrowup') { e.preventDefault(); move(-1); }
      else if (k === 'n') { e.preventDefault(); notesRef.current?.focus(); }
      else if (/^[1-9]$/.test(k) && exclusion[Number(k) - 1]) void decide('drop', exclusion[Number(k) - 1].code);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [decide, move, exclusion]);

  const counts = review.counts;
  const countOf = (k: (typeof VIEWS)[number]['key']) => (k === 'total' ? counts.unique : counts[k]);
  const pages = Math.max(1, Math.ceil(page.total / PAGE));
  const sel = detail;
  const curDecision = sel ? (stage === 'fulltext' ? sel.ftDecision ?? null : sel.decision) : null;
  const curReason = sel ? (stage === 'fulltext' ? sel.ftReason ?? '' : sel.decisionReason) : '';
  const reasonLabel = (code: string) => exclusion.find((c) => c.code === code)?.text;

  return (
    <div style={{ display: 'flex', gap: 16, alignItems: 'stretch', minHeight: 0, height: 'calc(100vh - 230px)', minWidth: 0 }}>
      {/* ---------------- list ---------------- */}
      <div style={{ width: 'min(420px, 40%)', display: 'flex', flexDirection: 'column', minWidth: 0, borderRight: '1px solid var(--line)', paddingRight: 12 }}>
        <div className="cl-row" style={{ gap: 6, marginBottom: 8 }} role="tablist" aria-label="Screening stage">
          <Button size="sm" variant={stage === 'abstract' ? 'primary' : 'secondary'} onClick={() => switchStage('abstract')}>Title &amp; abstract</Button>
          <Button size="sm" variant={stage === 'fulltext' ? 'primary' : 'secondary'} onClick={() => switchStage('fulltext')}>Full text {counts.keep ? `(${counts.keep})` : ''}</Button>
        </div>
        <div className="cl-row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 6, alignItems: 'center' }} role="group" aria-label="My list">
          <span className="cl-faint" style={{ fontSize: 11, width: 44 }}>Mine</span>
          {stage === 'abstract'
            ? VIEWS.map((v) => (
              <Button key={v.id} size="sm" variant={list === 'mine' && view === v.id ? 'primary' : 'ghost'} onClick={() => showView('mine', v.id)}>
                {v.label} {countOf(v.key)}
              </Button>
            ))
            : FT_VIEWS.map((v) => (
              <Button key={v.id} size="sm" variant={view === v.id ? 'primary' : 'ghost'} onClick={() => showView('mine', v.id)}>
                {v.label} {counts[v.key] ?? 0}
              </Button>
            ))}
        </div>
        {stage === 'abstract' && (
          <div className="cl-row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 8, alignItems: 'center' }} role="group" aria-label="Claude's list">
            <span className="cl-faint" style={{ fontSize: 11, width: 44 }}>Claude</span>
            {AI_VIEWS.map((v) => (
              <Button key={v.id} size="sm" icon={v.id === 'undecided' ? 'spark' : undefined} variant={list === 'ai' && view === v.id ? 'primary' : 'ghost'} onClick={() => showView('ai', v.id)}>
                {v.label} {counts.ai?.[v.key] ?? 0}
              </Button>
            ))}
          </div>
        )}
        <SearchField placeholder="Search title, abstract, notes" value={q} onChange={(e) => { setQ(e.target.value); setOffset(0); }} />
        <div className="cl-row" style={{ gap: 6, margin: '8px 0', flexWrap: 'nowrap' }}>
          <select aria-label="Tag filter" value={tag} onChange={(e) => { setTag(e.target.value); setOffset(0); }} style={{ flex: 1, minWidth: 0 }}>
            <option value="">{list === 'ai' ? "All of Claude's tags" : 'All tags'}</option>
            <option value="untagged">Untagged</option>
            {review.tags.map((t) => <option key={t.id} value={t.id}>{t.name} ({(list === 'ai' ? t.aiCount : t.count) ?? 0})</option>)}
          </select>
          <select aria-label="Claude filter" value={ai} onChange={(e) => { setAi(e.target.value); setOffset(0); }} style={{ flex: 1, minWidth: 0 }}>
            <option value="">Any Claude state</option>
            <option value="none">Not in Claude's list</option>
            <option value="any">In Claude's list</option>
            <option value="keep">Claude: keep</option>
            <option value="drop">Claude: drop</option>
            <option value="maybe">Claude: maybe</option>
            <option value="stale">Claude: stale (criteria changed)</option>
            <option value="disagree">Claude disagrees with me</option>
          </select>
        </div>
        <select aria-label="Order" value={order} onChange={(e) => { setOrder(e.target.value as '' | 'rank'); setOffset(0); }} style={{ marginBottom: 8 }}>
          <option value="">Newest first</option>
          <option value="rank">Most likely keep first (ranked)</option>
        </select>
        {order === 'rank' && <p className="cl-faint" style={{ fontSize: 11, margin: '0 0 6px' }}>Scores come from your own keep/drop decisions; compute or refresh them on the Overview tab (needs 5 kept and 5 dropped). Unscored records stay last.</p>}
        {error && <div role="alert" style={{ color: 'var(--rose-ink, #b3261e)', fontSize: 12, margin: '4px 0' }}>{error}</div>}
        <div style={{ flex: 1, overflowY: 'auto', minHeight: 0 }} role="listbox" aria-label="Records">
          {page.records.length === 0 && <p className="cl-faint" style={{ fontSize: 13, padding: 8 }}>{view === 'undecided' && !q && !tag && !ai ? (list === 'ai' ? 'Claude has no records left to screen.' : 'Nothing left to screen. 🎉') : 'No records match.'}</p>}
          {page.records.map((r) => (
            <div
              key={r.id}
              role="option"
              aria-selected={r.id === selectedId}
              tabIndex={0}
              onClick={() => setSelectedId(r.id)}
              onKeyDown={(e) => { if (e.key === 'Enter') setSelectedId(r.id); }}
              style={{ padding: '8px 8px', borderTop: '1px solid var(--line)', cursor: 'pointer', background: r.id === selectedId ? 'var(--surface-2, rgba(10,122,255,0.08))' : undefined, borderRadius: 6 }}
            >
              <div style={{ fontSize: 13, fontWeight: 600, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{r.title}</div>
              <div className="cl-row" style={{ gap: 4, marginTop: 4, flexWrap: 'wrap', alignItems: 'center' }}>
                <span className="cl-faint" style={{ fontSize: 11 }}>{r.year ?? 'n.d.'} · {r.source}</span>
                {r.stars ? <Stars n={r.stars} /> : null}
                {r.decision && <Tag tone={DECISION_TONE[r.decision]}>{r.decision}</Tag>}
                {r.ftDecision && <Tag tone={DECISION_TONE[r.ftDecision]} outline>full text: {r.ftDecision}</Tag>}
                {r.suggestion && <Tag tone="lilac" outline icon="spark">{r.suggestion.decision}{r.suggestion.reason ? ` ${r.suggestion.reason}` : ''}{r.suggestion.stale ? ' (stale)' : ''}</Tag>}
                {(list === 'ai' ? r.aiTags : r.tags).slice(0, 3).map((t) => <Tag key={t.id} tone={list === 'ai' ? 'lilac' : undefined} outline>{t.name}</Tag>)}
                {!r.hasAbstract && <Tag tone="stone" outline>no abstract</Tag>}
              </div>
            </div>
          ))}
        </div>
        <div className="cl-row" style={{ justifyContent: 'space-between', paddingTop: 8, fontSize: 12 }}>
          <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Prev</Button>
          <span className="cl-faint">{page.total ? `${offset + 1}-${Math.min(offset + PAGE, page.total)} of ${page.total}` : '0'} · page {Math.floor(offset / PAGE) + 1}/{pages}</span>
          <Button size="sm" variant="ghost" disabled={offset + PAGE >= page.total} onClick={() => setOffset(offset + PAGE)}>Next</Button>
        </div>
      </div>

      {/* ---------------- detail ---------------- */}
      <div style={{ flex: 1, overflowY: 'auto', minWidth: 0, paddingRight: 4 }}>
        {!sel ? (
          <p className="cl-faint" style={{ fontSize: 13 }}>Select a record.</p>
        ) : (
          <div className="cl-col" style={{ gap: 12 }}>
            <div>
              <h2 style={{ fontSize: 17, margin: 0, lineHeight: 1.3 }}>
                {safeHttp(sel.url) ? <a href={safeHttp(sel.url)} target="_blank" rel="noopener noreferrer" style={{ color: 'inherit' }}>{sel.title}</a> : sel.title}
              </h2>
              <div className="cl-faint" style={{ fontSize: 12, marginTop: 4 }}>
                {sel.authors}{sel.venue ? ` · ${sel.venue}` : ''}{sel.year ? ` · ${sel.year}` : ''}
                {sel.doi && <> · <a href={`https://doi.org/${sel.doi}`} target="_blank" rel="noopener noreferrer" style={{ color: 'inherit' }}>{sel.doi}</a></>}
              </div>
              <div className="cl-row" style={{ gap: 4, marginTop: 6, flexWrap: 'wrap' }}>
                {sel.source && <Tag outline>{sel.source}</Tag>}
                {sel.alsoIn.map((s) => <Tag key={s} outline icon="link">also {s}</Tag>)}
                {sel.keywords && <span className="cl-faint" style={{ fontSize: 11 }}>{sel.keywords}</span>}
              </div>
            </div>

            {sel.dupOf && (
              <div className="cl-row" style={{ gap: 8, padding: 8, border: '1px solid var(--line)', borderRadius: 8, alignItems: 'center' }}>
                <span style={{ fontSize: 13 }}>Merged into record {sel.dupOf} ({sel.dupReason === 'doi' ? 'same DOI' : 'same title, possibly a preprint/published pair'}). Decide on that one.</span>
                <Button size="sm" onClick={async () => { await reviewsApi.unmerge(sel.id); onChanged(); await load(); setDetail(await reviewsApi.record(sel.id)); }}>Not a duplicate</Button>
                <Button size="sm" variant="ghost" onClick={() => { setView('all'); setSelectedId(sel.dupOf); }}>Go to it</Button>
              </div>
            )}

            <div style={{ fontSize: 13.5, lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>
              {sel.hasAbstract ? <Highlighted text={sel.abstract} include={review.includeTerms} exclude={review.excludeTerms} /> : <span className="cl-faint">No abstract in the record. Decide from the title or open the link.</span>}
            </div>

            {(sel.suggestion || sel.aiTags.length > 0 || sel.aiNotes) && (
              <div role="region" aria-label="Claude's list" style={{ border: '1px dashed var(--line)', borderRadius: 10, padding: 10 }}>
                <div className="cl-row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <Tag tone="lilac" icon="spark">Claude: {sel.suggestion?.decision ?? 'not decided'}</Tag>
                  {sel.suggestion?.reason && <Tag tone="rose" outline>{sel.suggestion.reason}</Tag>}
                  {sel.suggestion?.confidence != null && <span className="cl-faint" style={{ fontSize: 12 }}>confidence {Math.round(sel.suggestion.confidence * 100)}%</span>}
                  {sel.suggestion?.stale && <Tag tone="amber">criteria changed since</Tag>}
                  <span style={{ flex: 1 }} />
                  {sel.suggestion && !sel.dupOf && sel.decision !== sel.suggestion.decision && <Button size="sm" onClick={accept}>Use as my decision: {sel.suggestion.decision}</Button>}
                  <Button size="sm" variant="ghost" icon="trash" onClick={clearClaude}>Clear Claude&apos;s entry</Button>
                </div>
                {sel.suggestion?.reason && reasonLabel(sel.suggestion.reason) && <p className="cl-faint" style={{ fontSize: 12, margin: '6px 0 0' }}>{sel.suggestion.reason}: {reasonLabel(sel.suggestion.reason)}</p>}
                {sel.suggestion?.rationale && <p style={{ fontSize: 13, margin: '6px 0 4px' }}>{sel.suggestion.rationale}</p>}
                {sel.suggestion && (
                  <div className="cl-row" style={{ gap: 4, flexWrap: 'wrap' }}>
                    {sel.suggestion.criteria.map((c) => <Tag key={c.code} tone={c.met === 'yes' ? 'sage' : c.met === 'no' ? 'rose' : 'stone'} outline>{c.code}: {c.met}</Tag>)}
                  </div>
                )}
                {sel.aiTags.length > 0 && (
                  <div className="cl-row" style={{ gap: 4, flexWrap: 'wrap', marginTop: 6, alignItems: 'center' }}>
                    <span className="cl-faint" style={{ fontSize: 12 }}>Claude&apos;s tags:</span>
                    {sel.aiTags.map((t) => <Tag key={t.id} tone="lilac" outline>{t.name}</Tag>)}
                  </div>
                )}
                {sel.aiNotes && <p style={{ fontSize: 13, margin: '6px 0 0', whiteSpace: 'pre-wrap' }}><span className="cl-faint">Claude&apos;s notes: </span>{sel.aiNotes}</p>}
              </div>
            )}

            {stage === 'fulltext' && !sel.dupOf && (
              <div style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 10 }}>
                <div className="cl-row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <b style={{ fontSize: 13 }}>Full text</b>
                  {sel.pdfFileId && files.find((f) => f.id === sel.pdfFileId)
                    ? <a href={files.find((f) => f.id === sel.pdfFileId)?.serverStored ? `/api/files/${sel.pdfFileId}/content` : files.find((f) => f.id === sel.pdfFileId)?.dataUrl} target="_blank" rel="noopener noreferrer">Open PDF: {files.find((f) => f.id === sel.pdfFileId)?.name}</a>
                    : <span className="cl-faint" style={{ fontSize: 12 }}>No PDF linked</span>}
                  {sel.fulltext && sel.fulltext.route !== 'linked-pdf' && (
                    <span style={{ fontSize: 12 }}>
                      Retrieval: {sel.fulltext.status.replace(/_/g, ' ')}{sel.fulltext.license ? ` · ${sel.fulltext.license}` : ''}{' '}
                      {sel.fulltext.fileId && <a href={`/api/files/${sel.fulltext.fileId}/content`} target="_blank" rel="noopener noreferrer">Open retrieved PDF</a>}
                      {!sel.fulltext.fileId && /^https?:/.test(sel.fulltext.sourceUrl) && <a href={sel.fulltext.sourceUrl} target="_blank" rel="noopener noreferrer">Source</a>}
                    </span>
                  )}
                  <select aria-label="Link a PDF from your library" value={sel.pdfFileId ?? ''} onChange={(e) => void linkPdf(e.target.value || null)} style={{ maxWidth: 240 }}>
                    <option value="">{sel.pdfFileId ? 'Unlink PDF' : 'Link a PDF from your library…'}</option>
                    {files.filter((f) => /pdf/i.test(f.type) || /\.pdf$/i.test(f.name)).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                  </select>
                </div>
                {sel.decision !== 'keep' && <p className="cl-faint" style={{ fontSize: 12, margin: '6px 0 0' }}>Only records kept at title/abstract stage are assessed at full text.</p>}
              </div>
            )}

            {!sel.dupOf && (
              <div>
                <div className="cl-row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span className="cl-faint" style={{ fontSize: 12 }}>{stage === 'fulltext' ? 'My full-text decision:' : 'My decision:'}</span>
                  <Button variant={curDecision === 'keep' ? 'primary' : 'secondary'} icon="check" onClick={() => decide('keep')} disabled={busy}>{stage === 'fulltext' ? 'Include' : 'Keep'} <Kbd>K</Kbd></Button>
                  <Button variant={curDecision === 'maybe' ? 'primary' : 'secondary'} icon="flag" onClick={() => decide('maybe')} disabled={busy}>Maybe <Kbd>M</Kbd></Button>
                  <Button variant={curDecision === 'drop' ? 'danger' : 'secondary'} icon="x" onClick={() => decide('drop')} disabled={busy}>{stage === 'fulltext' ? 'Exclude' : 'Drop'} <Kbd>D</Kbd></Button>
                  {curDecision && <Button variant="ghost" icon="undo" onClick={() => decide(null)} disabled={busy}>Clear <Kbd>U</Kbd></Button>}
                </div>
                <div className="cl-row" style={{ gap: 6, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <span className="cl-faint" style={{ fontSize: 12 }}>Drop because:</span>
                  {exclusion.map((c, i) => (
                    <Button key={c.code} size="sm" variant={curDecision === 'drop' && curReason === c.code ? 'danger' : 'ghost'} title={c.text} onClick={() => decide('drop', c.code)} disabled={busy}>
                      {c.code}{i < 9 ? ` (${i + 1})` : ''}
                    </Button>
                  ))}
                  <input aria-label="Other drop reason" placeholder="other reason…" value={reason} onChange={(e) => setReason(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && reason.trim()) void decide('drop', reason.trim()); }} style={{ minWidth: 140 }} />
                </div>
                {curDecision && (
                  <p className="cl-faint" style={{ fontSize: 12, margin: '6px 0 0' }}>
                    {stage === 'fulltext' ? 'Full-text: ' : 'Decided '}{curDecision}{curReason ? ` · ${curReason}${reasonLabel(curReason) ? `: ${reasonLabel(curReason)}` : ''}` : ''}
                  </p>
                )}
              </div>
            )}

            <div>
              <div className="cl-row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <span className="cl-faint" style={{ fontSize: 12 }}>My tags:</span>
                {review.tags.map((t) => {
                  const on = sel.tags.some((x) => x.id === t.id);
                  return <Button key={t.id} size="sm" variant={on ? 'primary' : 'ghost'} onClick={() => toggleTag(t.id, !on)}>{t.name}</Button>;
                })}
                <input aria-label="New tag" placeholder="new tag…" value={newTag} onChange={(e) => setNewTag(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') void addNewTag(); }} style={{ minWidth: 110 }} />
              </div>
            </div>

            <div>
              <label className="cl-faint" style={{ fontSize: 12 }} htmlFor="rec-notes">My notes <Kbd>N</Kbd></label>
              <textarea id="rec-notes" ref={notesRef} value={notes} rows={4} onChange={(e) => setNotes(e.target.value)} onBlur={saveNotes}
                placeholder="Why it matters, what to check in the full text…" style={{ width: '100%', resize: 'vertical', boxSizing: 'border-box' }} />
            </div>

            {sel.mergedDuplicates && sel.mergedDuplicates.length > 0 && (
              <div className="cl-faint" style={{ fontSize: 12 }}>
                Merged duplicates: {sel.mergedDuplicates.map((d) => `${d.source}${d.doi ? ` (${d.doi})` : ''} by ${d.reason}`).join('; ')}
              </div>
            )}
            {sel.log && sel.log.length > 0 && (
              <details style={{ fontSize: 12 }}>
                <summary className="cl-faint">Decision history ({sel.log.length})</summary>
                {sel.log.map((l, i) => <div key={i} className="cl-faint">{l.at} · {l.decision ?? 'cleared'}{l.reason ? ` · ${l.reason}` : ''}</div>)}
              </details>
            )}
            <p className="cl-faint" style={{ fontSize: 11 }}>
              <Kbd>J</Kbd>/<Kbd>P</Kbd> next/previous · <Kbd>K</Kbd> keep · <Kbd>M</Kbd> maybe · <Kbd>D</Kbd> drop · <Kbd>1</Kbd>-<Kbd>9</Kbd> drop with that exclusion criterion · <Kbd>U</Kbd> clear
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ViewHeader, SectionHeader, Button, Card, Tag, Modal, TextField } from '../UI/clio';
import { useAppStore } from '../../store/appStore';
import { reviewsApi, type ReviewSummary } from '../../services/reviewsApi';
import {
  writingApi, ROLES,
  type Check, type Citation, type CiteKind, type Doc, type DocSummary, type Op, type Paragraph, type Section, type Status, type TemplateInfo, type Unit,
} from '../../services/writingApi';

const err = (e: unknown) => (e instanceof Error ? e.message : String(e));
const STATUSES: Status[] = ['planned', 'drafting', 'done'];
const STATUS_TONE: Record<Status, string> = { planned: 'stone', drafting: 'amber', done: 'sage' };

/** A text box that saves when you leave it, and resets when the saved value changes. */
function Field({ label, value, onSave, rows = 2, placeholder }: { label: string; value: string; onSave: (v: string) => void; rows?: number; placeholder?: string }) {
  return (
    <label style={{ display: 'block', fontSize: 12 }}>
      <span className="cl-faint">{label}</span>
      <textarea key={value} defaultValue={value} rows={rows} placeholder={placeholder} aria-label={label}
        onBlur={(e) => e.target.value !== value && onSave(e.target.value)}
        style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', marginTop: 2, fontSize: 13 }} />
    </label>
  );
}

const citeLabel = (c: Citation) => (c.status === 'needed' ? `needed: ${c.label}` : c.resolved ? `${c.resolved.authors.split(/[,;]/)[0] || 'n.a.'} ${c.resolved.year ?? ''} ${c.resolved.title.slice(0, 40)}` : c.label || c.ref);

/** Citations on a section or unit, with a small form to add one. */
function Citations({ list, owner, doc, edit }: { list: Citation[]; owner: { unitId?: number; sectionId?: number }; doc: Doc; edit: (ops: Op[]) => void }) {
  const readingList = useAppStore((s) => s.readingList);
  const papers = useMemo(() => (doc.projectId ? readingList.filter((r) => r.projectId === doc.projectId) : readingList), [readingList, doc.projectId]);
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<CiteKind | 'gap'>('reading');
  const [ref, setRef] = useState('');
  const [label, setLabel] = useState('');
  const add = () => {
    const gap = kind === 'gap';
    if (gap ? !label.trim() : !ref.trim()) return;
    edit([{ op: 'cite', ...owner, citations: [gap ? { needed: true, label } : { kind, ref, label }] }]);
    setRef(''); setLabel(''); setOpen(false);
  };
  return (
    <div className="cl-row" style={{ gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
      {list.map((c) => (
        <Tag key={c.id} tone={c.missing ? 'rose' : c.status === 'needed' ? 'amber' : 'sky'} outline>
          <span title={c.supports || c.ref}>{citeLabel(c)}{c.missing ? ' (missing)' : ''}</span>
          <button aria-label={`Remove citation ${citeLabel(c)}`} onClick={() => edit([{ op: 'uncite', id: c.id }])} style={{ marginLeft: 4, border: 0, background: 'none', cursor: 'pointer', color: 'inherit' }}>×</button>
        </Tag>
      ))}
      {open ? (
        <span className="cl-row" style={{ gap: 4, flexWrap: 'wrap' }}>
          <select aria-label="Citation kind" value={kind} onChange={(e) => { setKind(e.target.value as CiteKind | 'gap'); setRef(''); }}>
            <option value="reading">Reading list</option><option value="doi">DOI</option><option value="zotero">Zotero key</option><option value="gap">Gap: source needed</option>
          </select>
          {kind === 'reading' && (
            <select aria-label="Reading-list paper" value={ref} onChange={(e) => setRef(e.target.value)} style={{ maxWidth: 220 }}>
              <option value="">Choose a paper…</option>
              {papers.map((p) => <option key={p.id} value={p.id}>{p.title.slice(0, 60)}</option>)}
            </select>
          )}
          {(kind === 'doi' || kind === 'zotero') && <input aria-label="Reference" placeholder={kind === 'doi' ? '10.xxxx/…' : 'Zotero item key'} value={ref} onChange={(e) => setRef(e.target.value)} style={{ width: 150 }} />}
          <input aria-label="Label" placeholder={kind === 'gap' ? 'What source is missing?' : 'label (optional)'} value={label} onChange={(e) => setLabel(e.target.value)} style={{ width: 170 }} />
          <Button size="sm" variant="primary" onClick={add}>Add</Button>
          <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
        </span>
      ) : <Button size="sm" variant="ghost" icon="plus" onClick={() => setOpen(true)}>cite</Button>}
    </div>
  );
}

function RoleSelect({ value, onChange }: { value: string | null; onChange: (v: string) => void }) {
  return (
    <select aria-label="Role" value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
      <option value="">role…</option>
      {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
    </select>
  );
}

function UnitRow({ u, doc, edit, sentence }: { u: Unit; doc: Doc; edit: (ops: Op[]) => void; sentence?: boolean }) {
  const set = (patch: Record<string, unknown>) => edit([{ op: 'unit', id: u.id, ...patch }]);
  return (
    <div style={{ borderTop: sentence ? undefined : '1px solid var(--line)', padding: sentence ? '4px 0 4px 14px' : '8px 0' }}>
      <div className="cl-row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <b style={{ fontSize: 12 }}>{sentence ? 'Sentence' : 'Paragraph'} {u.position}</b>
        <RoleSelect value={u.role} onChange={(v) => set({ role: v })} />
        <select aria-label="Status" value={u.status} onChange={(e) => set({ status: e.target.value })}>{STATUSES.map((s) => <option key={s}>{s}</option>)}</select>
        <span style={{ flex: 1 }} />
        <Button size="sm" variant="ghost" onClick={() => edit([{ op: 'move_unit', id: u.id, position: u.position - 1 }])} disabled={u.position <= 1}>↑</Button>
        <Button size="sm" variant="ghost" onClick={() => edit([{ op: 'move_unit', id: u.id, position: u.position + 1 }])}>↓</Button>
        <Button size="sm" variant="ghost" icon="trash" onClick={() => window.confirm(`Delete this ${sentence ? 'sentence' : 'paragraph and its sentences'}?`) && edit([{ op: 'delete_unit', id: u.id }])}>Delete</Button>
      </div>
      <Field label={sentence ? 'What the sentence must say' : 'Point: what this paragraph must establish'} value={u.point} onSave={(v) => set({ point: v })} rows={sentence ? 1 : 2} />
      {!sentence && <Field label="Evidence or analysis needed" value={u.evidence} onSave={(v) => set({ evidence: v })} rows={1} />}
      <Field label="Draft wording (optional)" value={u.text} onSave={(v) => set({ text: v })} rows={sentence ? 1 : 2} />
      <Citations list={u.citations} owner={{ unitId: u.id }} doc={doc} edit={edit} />
    </div>
  );
}

function ParagraphCard({ p, doc, edit }: { p: Paragraph; doc: Doc; edit: (ops: Op[]) => void }) {
  const [open, setOpen] = useState(p.sentences.length > 0);
  return (
    <div>
      <UnitRow u={p} doc={doc} edit={edit} />
      <div style={{ marginLeft: 8 }}>
        <Button size="sm" variant="ghost" onClick={() => setOpen(!open)}>{open ? '▾' : '▸'} Sentence plan ({p.sentences.length})</Button>
        {open && (
          <div style={{ borderLeft: '2px solid var(--line)', marginLeft: 6 }}>
            {p.sentences.map((s) => <UnitRow key={s.id} u={s} doc={doc} edit={edit} sentence />)}
            <Button size="sm" variant="ghost" icon="plus" onClick={() => edit([{ op: 'add_sentences', paragraphId: p.id, sentences: [{ point: 'New sentence' }] }])}>Add sentence</Button>
          </div>
        )}
      </div>
    </div>
  );
}

function SectionEditor({ s, doc, edit, onSelect, siblings }: { s: Section; doc: Doc; edit: (ops: Op[]) => void; onSelect: (id: number | null) => void; siblings: number }) {
  const set = (patch: Record<string, unknown>) => edit([{ op: 'section', id: s.id, ...patch }]);
  return (
    <div className="cl-col" style={{ gap: 10 }}>
      <div className="cl-row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <h3 style={{ margin: 0, fontSize: 16, flex: 1 }}>{s.title}</h3>
        <select aria-label="Section status" value={s.status} onChange={(e) => set({ status: e.target.value })}>{STATUSES.map((x) => <option key={x}>{x}</option>)}</select>
        <Button size="sm" variant="ghost" disabled={s.position <= 1} onClick={() => edit([{ op: 'move_section', id: s.id, position: s.position - 1 }])}>↑</Button>
        <Button size="sm" variant="ghost" disabled={s.position >= siblings} onClick={() => edit([{ op: 'move_section', id: s.id, position: s.position + 1 }])}>↓</Button>
        <Button size="sm" variant="ghost" icon="trash" onClick={() => window.confirm(`Delete "${s.title}" with everything in it?`) && (edit([{ op: 'delete_section', id: s.id }]), onSelect(null))}>Delete</Button>
      </div>
      <Field label="Title" value={s.title} onSave={(v) => v.trim() && set({ title: v })} rows={1} />
      <Field label="Purpose: what this section must achieve for the argument" value={s.purpose} onSave={(v) => set({ purpose: v })} />
      {s.guidance && <p className="cl-faint" style={{ fontSize: 12, margin: 0, whiteSpace: 'pre-wrap' }}>Template guidance: {s.guidance}</p>}
      <label style={{ fontSize: 12 }}><span className="cl-faint">Word target </span>
        <input type="number" min={0} key={s.wordTarget ?? ''} defaultValue={s.wordTarget ?? ''} aria-label="Word target" style={{ width: 90 }}
          onBlur={(e) => Number(e.target.value || 0) !== (s.wordTarget ?? 0) && set({ wordTarget: Number(e.target.value) || null })} /></label>
      <Field label="Notes" value={s.notes} onSave={(v) => set({ notes: v })} rows={1} />
      <div><span className="cl-faint" style={{ fontSize: 12 }}>Sources for the whole section: </span><Citations list={s.citations} owner={{ sectionId: s.id }} doc={doc} edit={edit} /></div>

      <SectionHeader title={`Paragraph plan (${s.paragraphs.length})`} icon="list" />
      {s.paragraphs.map((p) => <ParagraphCard key={p.id} p={p} doc={doc} edit={edit} />)}
      <div className="cl-row" style={{ gap: 8 }}>
        <Button size="sm" icon="plus" onClick={() => edit([{ op: 'add_paragraphs', sectionId: s.id, paragraphs: [{ point: 'New paragraph' }] }])}>Add paragraph</Button>
        <Button size="sm" icon="plus" variant="ghost" onClick={() => { const t = window.prompt('Subsection title'); if (t?.trim()) edit([{ op: 'add_section', parentId: s.id, title: t.trim() }]); }}>Add subsection</Button>
      </div>
    </div>
  );
}

const findSection = (list: Section[], id: number | null): Section | null => {
  for (const s of list) { if (s.id === id) return s; const f = findSection(s.children, id); if (f) return f; }
  return null;
};

function Outline({ sections, selected, onSelect, depth = 0 }: { sections: Section[]; selected: number | null; onSelect: (id: number) => void; depth?: number }) {
  return (
    <>
      {sections.map((s) => (
        <div key={s.id}>
          <div role="button" tabIndex={0} onClick={() => onSelect(s.id)} onKeyDown={(e) => e.key === 'Enter' && onSelect(s.id)}
            style={{ paddingLeft: 8 + depth * 14, padding: '5px 8px 5px ' + (8 + depth * 14) + 'px', cursor: 'pointer', borderRadius: 6, fontSize: 13, background: s.id === selected ? 'var(--surface-2, rgba(10,122,255,0.08))' : undefined }}>
            <span style={{ fontWeight: depth === 0 ? 600 : 400 }}>{s.title}</span>{' '}
            <Tag tone={STATUS_TONE[s.status]} outline>{s.paragraphs.length}¶</Tag>
          </div>
          <Outline sections={s.children} selected={selected} onSelect={onSelect} depth={depth + 1} />
        </div>
      ))}
    </>
  );
}

const PROMPT = (id: number) => `Plan the paper in writing space ${id}. Read it with writing_get, then use writing_plan, one section at a time, to give every section a purpose and a paragraph plan: for each paragraph the point it must establish, its role, the evidence it needs, and a sentence-by-sentence breakdown. Cite only papers from my reading list (kind=reading) or screened records (kind=record); where a source is needed but not chosen, mark a gap with needed=true. Finish with writing_check and fix the high and medium issues.`;

function DocPage({ id, onBack }: { id: number; onBack: () => void }) {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [check, setCheck] = useState<Check | null>(null);
  const [msg, setMsg] = useState('');

  const load = useCallback(async () => {
    try { const d = await writingApi.get(id); setDoc(d); setSelected((cur) => (cur !== null && findSection(d.sections, cur) ? cur : d.sections[0]?.id ?? null)); } catch (e) { setMsg(err(e)); }
  }, [id]);
  useEffect(() => { void load(); }, [load]);
  // Claude (MCP) may have changed the plan while this tab was in the background
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [load]);

  const edit = useCallback(async (ops: Op[]) => {
    try { setMsg(''); await writingApi.edit(id, ops); await load(); if (check) setCheck(await writingApi.check(id)); } catch (e) { setMsg(err(e)); }
  }, [id, load, check]);

  if (!doc) return <div style={{ padding: 32 }}>{msg ? <span role="alert">{msg}</span> : <span className="cl-faint">Loading…</span>}</div>;
  const sel = findSection(doc.sections, selected);
  const siblings = sel ? (sel.parentId ? findSection(doc.sections, sel.parentId)?.children.length : doc.sections.length) ?? 1 : 1;
  const docOp = (patch: Record<string, unknown>) => void edit([{ op: 'doc', ...patch }]);
  const c = doc.counts;

  return (
    <div style={{ padding: '20px 32px', overflowY: 'auto', height: '100%', boxSizing: 'border-box' }}>
      <ViewHeader overline="Paper" title={doc.title}
        subtitle={`${c.sections} sections · ${c.paragraphs} paragraph plans · ${c.sentences} sentence plans · ${c.neededCitations} citation gaps${doc.template ? ` · from ${doc.template}` : ''}`}
        actions={<>
          <Button size="sm" onClick={async () => setCheck(await writingApi.check(id))}>Check plan</Button>
          <a href={writingApi.exportUrl(id, 'plan')}><Button size="sm" icon="download">Plan (.md)</Button></a>
          <a href={writingApi.exportUrl(id, 'draft')}><Button size="sm" icon="download">Draft (.md)</Button></a>
          <Button size="sm" variant="ghost" onClick={onBack}>All papers</Button>
        </>} />
      {msg && <div role="alert" style={{ color: 'var(--rose-ink, #b3261e)', margin: '8px 0' }}>{msg}</div>}

      <Card>
        <div className="cl-col" style={{ gap: 8 }}>
          <Field label="Central argument: the one claim the paper defends" value={doc.thesis} onSave={(v) => docOp({ thesis: v })} />
          <div className="cl-row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: 200 }}><Field label="Audience" value={doc.audience} onSave={(v) => docOp({ audience: v })} rows={1} /></div>
            <div style={{ flex: 1, minWidth: 200 }}><Field label="Venue" value={doc.venue} onSave={(v) => docOp({ venue: v })} rows={1} /></div>
            <div style={{ flex: 1, minWidth: 200 }}><Field label="Citation style" value={doc.citationStyle} onSave={(v) => docOp({ citationStyle: v })} rows={1} /></div>
          </div>
          <details>
            <summary className="cl-faint" style={{ fontSize: 12, cursor: 'pointer' }}>Ask Claude Desktop to plan this paper</summary>
            <p style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{PROMPT(doc.id)}</p>
            <Button size="sm" icon="copy" onClick={() => void navigator.clipboard.writeText(PROMPT(doc.id))}>Copy prompt</Button>
            <p className="cl-faint" style={{ fontSize: 11 }}>Needs the <code>writing</code> group in the connector URL. If a Zotero connector is attached too, Claude can cite its items by key (kind zotero).</p>
          </details>
        </div>
      </Card>

      {check && (
        <Card style={{ marginTop: 12 }}>
          <b style={{ fontSize: 13 }}>{check.ready ? 'Ready: no high or medium issues, no citation gaps.' : `${check.issues.filter((i) => i.severity === 'high').length} high · ${check.issues.filter((i) => i.severity === 'medium').length} medium · ${check.neededCitations} citation gaps`}</b>
          <ul style={{ margin: '6px 0 0 18px', padding: 0, fontSize: 12, maxHeight: 180, overflowY: 'auto' }}>
            {check.issues.slice(0, 80).map((i, k) => <li key={k}><Tag tone={i.severity === 'high' ? 'rose' : i.severity === 'medium' ? 'amber' : 'stone'} outline>{i.severity}</Tag> {i.where}: {i.message}</li>)}
          </ul>
        </Card>
      )}

      <div style={{ display: 'flex', gap: 20, marginTop: 16, alignItems: 'flex-start' }}>
        <div style={{ width: 'min(300px, 32%)', flexShrink: 0 }}>
          <div className="cl-row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <SectionHeader title="Outline" icon="list" />
            <Button size="sm" icon="plus" onClick={() => { const t = window.prompt('Section title'); if (t?.trim()) edit([{ op: 'add_section', title: t.trim() }]); }}>Section</Button>
          </div>
          {doc.sections.length === 0 && <p className="cl-faint" style={{ fontSize: 13 }}>No sections yet. Add one, or ask Claude to plan the paper.</p>}
          <Outline sections={doc.sections} selected={selected} onSelect={setSelected} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          {sel ? <SectionEditor key={sel.id} s={sel} doc={doc} edit={edit} onSelect={setSelected} siblings={siblings} /> : <p className="cl-faint">Select a section.</p>}
        </div>
      </div>
    </div>
  );
}

export default function WritingView() {
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  const [reviews, setReviews] = useState<ReviewSummary[]>([]);
  const [form, setForm] = useState({ title: '', template: 'imrad', thesis: '', reviewId: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const loadList = useCallback(async () => {
    try { setDocs(await writingApi.docs()); setError(''); } catch (e) { setError(err(e)); }
  }, []);
  useEffect(() => { void loadList(); }, [loadList]);
  useEffect(() => {
    if (!creating) return;
    void writingApi.templates().then(setTemplates).catch((e) => setError(err(e)));
    void reviewsApi.list().then(setReviews).catch(() => undefined);
  }, [creating]);

  const importTemplate = async (file: File | undefined) => {
    if (!file) return;
    try {
      setBusy(true);
      const t = await writingApi.importTemplate(file);
      setTemplates(await writingApi.templates());
      setForm((f) => ({ ...f, template: t.id }));
      setError('');
    } catch (e) { setError(err(e)); } finally { setBusy(false); }
  };
  const create = async () => {
    try {
      const d = await writingApi.create({ title: form.title.trim(), template: form.template, thesis: form.thesis.trim() || undefined, reviewId: form.reviewId ? Number(form.reviewId) : null });
      setCreating(false); setForm({ title: '', template: 'imrad', thesis: '', reviewId: '' }); setOpenId(d.id);
    } catch (e) { setError(err(e)); }
  };

  if (openId !== null) return <DocPage id={openId} onBack={() => { setOpenId(null); void loadList(); }} />;

  return (
    <div style={{ padding: '24px 32px', overflowY: 'auto', height: '100%', boxSizing: 'border-box' }}>
      <ViewHeader overline="Writing" title="Paper planner"
        subtitle="Plan a paper from a template: sections, then paragraph and sentence plans with the argument, evidence and citations for each. Claude Desktop can build and edit the plan through the Chlio MCP (writing group)."
        actions={<Button variant="primary" icon="plus" onClick={() => setCreating(true)}>New paper</Button>} />
      {error && <div role="alert" style={{ color: 'var(--rose-ink, #b3261e)', margin: '8px 0' }}>{error}</div>}
      {docs === null ? <p className="cl-faint">Loading…</p> : docs.length === 0 ? <p className="cl-faint" style={{ marginTop: 24 }}>No papers yet. Create one from a template.</p> : (
        <div className="cl-col" style={{ gap: 12, marginTop: 16 }}>
          {docs.map((d) => (
            <Card key={d.id} hover onClick={() => setOpenId(d.id)} style={{ cursor: 'pointer' }}>
              <div className="cl-row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                <div style={{ minWidth: 0 }}>
                  <b style={{ fontSize: 15 }}>{d.title}</b>
                  <div className="cl-faint" style={{ fontSize: 12, marginTop: 4 }}>{[d.paperType, d.venue, d.template].filter(Boolean).join(' · ')}</div>
                </div>
                <div className="cl-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  <Tag outline>{d.counts.sections} sections</Tag><Tag outline>{d.counts.paragraphs}¶</Tag><Tag outline>{d.counts.sentences} sentences</Tag>
                  {d.counts.neededCitations > 0 && <Tag tone="amber">{d.counts.neededCitations} citation gaps</Tag>}
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
      {creating && (
        <Modal title="New paper" onClose={() => setCreating(false)}
          footer={<><Button variant="ghost" onClick={() => setCreating(false)}>Cancel</Button><Button variant="primary" disabled={!form.title.trim() || busy} onClick={create}>Create</Button></>}>
          <div className="cl-col" style={{ gap: 10 }}>
            <TextField label="Title" value={form.title} autoFocus onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Working title" />
            <label style={{ fontSize: 12 }}><span className="cl-faint">Template</span>
              <select aria-label="Template" value={form.template} onChange={(e) => setForm({ ...form, template: e.target.value })} style={{ display: 'block', width: '100%' }}>
                {templates.length === 0 && <option value="imrad">Research article (IMRaD)</option>}
                {templates.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.source})</option>)}
              </select></label>
            <label style={{ fontSize: 12 }}><span className="cl-faint">Or import a Word template (.docx / .dotx; headings become sections)</span>
              <input type="file" accept=".docx,.dotx" aria-label="Word template" onChange={(e) => void importTemplate(e.target.files?.[0])} style={{ display: 'block' }} /></label>
            <TextField label="Central argument (optional)" multiline rows={2} value={form.thesis} onChange={(e) => setForm({ ...form, thesis: e.target.value })} />
            <label style={{ fontSize: 12 }}><span className="cl-faint">Literature review this paper reports (optional)</span>
              <select aria-label="Literature review" value={form.reviewId} onChange={(e) => setForm({ ...form, reviewId: e.target.value })} style={{ display: 'block', width: '100%' }}>
                <option value="">None</option>
                {reviews.map((r) => <option key={r.id} value={r.id}>{r.title}</option>)}
              </select></label>
          </div>
        </Modal>
      )}
    </div>
  );
}

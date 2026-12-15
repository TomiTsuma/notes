import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ViewHeader, SectionHeader, Button, Card, Tag, Modal, TextField } from '../UI/clio';
import { useAppStore } from '../../store/appStore';
import { reviewsApi, type ReviewSummary } from '../../services/reviewsApi';
import { humanizePaperIds } from '../../utils/paperRefs';
import {
  writingApi, ROLES, FIGURE_KINDS,
  type Check, type Citation, type CiteKind, type Doc, type DocSummary, type Figure, type Op, type Paragraph, type Section, type Status, type TemplateInfo, type Unit,
} from '../../services/writingApi';

const err = (e: unknown) => (e instanceof Error ? e.message : String(e));
const STATUSES: Status[] = ['planned', 'drafting', 'done'];
const countWords = (s: string) => (s.trim() ? s.trim().split(/\s+/).length : 0);
/** Edits go through DocPage.edit, which reports whether the server accepted them. */
type Edit = (ops: Op[]) => Promise<boolean>;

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
function Citations({ list, owner, doc, edit }: { list: Citation[]; owner: { unitId?: number; sectionId?: number }; doc: Doc; edit: Edit }) {
  const readingList = useAppStore((s) => s.readingList);
  const papers = useMemo(() => (doc.projectId ? readingList.filter((r) => r.projectId === doc.projectId) : readingList), [readingList, doc.projectId]);
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<CiteKind | 'gap'>('reading');
  const [ref, setRef] = useState('');
  const [label, setLabel] = useState('');
  const add = () => {
    const gap = kind === 'gap';
    if (gap ? !label.trim() : !ref.trim()) return;
    void edit([{ op: 'cite', ...owner, citations: [gap ? { needed: true, label } : { kind, ref, label }] }]);
    setRef(''); setLabel(''); setOpen(false);
  };
  return (
    <div className="cl-row" style={{ gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
      {list.map((c) => (
        <Tag key={c.id} tone={c.missing ? 'rose' : c.status === 'needed' ? 'amber' : 'sky'} outline>
          <span title={c.supports || c.ref}>{citeLabel(c)}{c.missing ? ' (missing)' : ''}</span>
          <button aria-label={`Remove citation ${citeLabel(c)}`} onClick={() => void edit([{ op: 'uncite', id: c.id }])} style={{ marginLeft: 4, border: 0, background: 'none', cursor: 'pointer', color: 'inherit' }}>×</button>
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

function UnitRow({ u, doc, edit, sentence }: { u: Unit; doc: Doc; edit: Edit; sentence?: boolean }) {
  const set = (patch: Record<string, unknown>) => void edit([{ op: 'unit', id: u.id, ...patch }]);
  return (
    <div style={{ borderTop: sentence ? undefined : '1px solid var(--line)', padding: sentence ? '4px 0 4px 14px' : '8px 0' }}>
      <div className="cl-row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <b style={{ fontSize: 12 }}>{sentence ? 'Sentence' : 'Paragraph'} {u.position}</b>
        <RoleSelect value={u.role} onChange={(v) => set({ role: v })} />
        <select aria-label="Status" value={u.status} onChange={(e) => set({ status: e.target.value })}>{STATUSES.map((s) => <option key={s}>{s}</option>)}</select>
        <span style={{ flex: 1 }} />
        <Button size="sm" variant="ghost" onClick={() => void edit([{ op: 'move_unit', id: u.id, position: u.position - 1 }])} disabled={u.position <= 1}>↑</Button>
        <Button size="sm" variant="ghost" onClick={() => void edit([{ op: 'move_unit', id: u.id, position: u.position + 1 }])}>↓</Button>
        <Button size="sm" variant="ghost" icon="trash" onClick={() => window.confirm(`Delete this ${sentence ? 'sentence' : 'paragraph and its sentences'}?`) && void edit([{ op: 'delete_unit', id: u.id }])}>Delete</Button>
      </div>
      <Field label={sentence ? 'What the sentence must say' : 'Point: what this paragraph must establish'} value={u.point} onSave={(v) => set({ point: v })} rows={sentence ? 1 : 2} />
      {!sentence && <Field label="Evidence or analysis needed" value={u.evidence} onSave={(v) => set({ evidence: v })} rows={1} />}
      <Field label="Draft wording (optional)" value={u.text} onSave={(v) => set({ text: v })} rows={sentence ? 1 : 2} />
      <Citations list={u.citations} owner={{ unitId: u.id }} doc={doc} edit={edit} />
    </div>
  );
}

function ParagraphCard({ p, doc, edit }: { p: Paragraph; doc: Doc; edit: Edit }) {
  const [open, setOpen] = useState(p.sentences.length > 0);
  return (
    <div>
      <UnitRow u={p} doc={doc} edit={edit} />
      <div style={{ marginLeft: 8 }}>
        <Button size="sm" variant="ghost" onClick={() => setOpen(!open)}>{open ? '▾' : '▸'} Sentence plan ({p.sentences.length})</Button>
        {open && (
          <div style={{ borderLeft: '2px solid var(--line)', marginLeft: 6 }}>
            {p.sentences.map((s) => <UnitRow key={s.id} u={s} doc={doc} edit={edit} sentence />)}
            <Button size="sm" variant="ghost" icon="plus" onClick={() => void edit([{ op: 'add_sentences', paragraphId: p.id, sentences: [{ point: 'New sentence' }] }])}>Add sentence</Button>
          </div>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ prompts for Claude Desktop
const PLAN_STYLE = 'a detailed multi-line plan: an ordered outline of 8 to 25 lines saying what to cover and why, the evidence or analysis to use, which of my reading-list papers to cite (name each as "Author Year, short title", never by its paper-… id), and how each step leads to the next';
const PAPER_PROMPT = (id: number) => `Plan the paper in writing space ${id}. Read it with writing_get. For every section that has no plan, use writing_edit (op=section, id=<section id>) to write ${PLAN_STYLE}. Add the figures, diagrams and tables each section needs with writing_edit (op=add_figure): say what each must show and how to build it. Do not write the prose: I write each section myself in Chlio. Cite only papers from my reading list (kind=reading) or screened records (kind=record); where a source is needed but not chosen, mark a gap with needed=true. Finish with writing_check and fix the high and medium issues.`;
const SECTION_PROMPT = (docId: number, s: Section) => `In writing space ${docId}, read the section "${s.title}" (section_id ${s.id}) with writing_get. Then use writing_edit (op=section, id=${s.id}) to write its plan: ${PLAN_STYLE}. Add the figures, diagrams and tables it needs with op=add_figure. Do not write the prose; I will write it myself. Cite only my reading-list papers, or mark a gap with needed=true.${s.draft ? ' I have already written a draft: read it with include_draft=true and adjust the plan to what is missing.' : ''}`;

function CopyPrompt({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button size="sm" icon={copied ? 'check' : 'copy'} onClick={() => { void navigator.clipboard.writeText(text); setCopied(true); window.setTimeout(() => setCopied(false), 1800); }}>
      {copied ? 'Copied' : label}
    </Button>
  );
}

// ------------------------------------------------------------------------------------------------ the plan (read here, written by Claude, editable)
/** **bold**, *italic*, _italic_ and `code` inside one line of a plan. Anything else is shown as typed. */
function inline(text: string): React.ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|\*[^*\n]+\*|_[^_\n]+_|`[^`]+`)/g).map((part, i) => {
    if (/^\*\*[^*]+\*\*$/.test(part)) return <b key={i}>{part.slice(2, -2)}</b>;
    if (/^(\*[^*]+\*|_[^_]+_)$/.test(part)) return <i key={i}>{part.slice(1, -1)}</i>;
    if (/^`[^`]+`$/.test(part)) return <code key={i}>{part.slice(1, -1)}</code>;
    return part;
  });
}

/** Renders a plan the way it was written: numbered steps, nested bullets with their indentation, blank lines as gaps. */
function PlanText({ text }: { text: string }) {
  const readingList = useAppStore((s) => s.readingList);
  // Plans written by Claude may name papers by id; show author, year and title instead.
  const shown = useMemo(() => humanizePaperIds(text, readingList), [text, readingList]);
  const lines = shown.replace(/\r\n?/g, '\n').split('\n');
  return (
    <div style={{ fontSize: 14, lineHeight: 1.6 }}>
      {lines.map((raw, i) => {
        if (!raw.trim()) return <div key={i} style={{ height: 8 }} />;
        const indent = raw.length - raw.trimStart().length;
        const m = /^(\d+[.)]|[-*•])\s+(.*)$/.exec(raw.trim());
        const level = Math.floor(indent / 2);
        return (
          <div key={i} style={{ display: 'flex', gap: 6, paddingLeft: level * 14, marginTop: m && /^\d/.test(m[1]) && i ? 6 : 0 }}>
            {m ? <span style={{ flexShrink: 0, minWidth: /^\d/.test(m[1]) ? 22 : 12, color: /^\d/.test(m[1]) ? undefined : 'var(--text-faint, #888)', fontWeight: /^\d/.test(m[1]) ? 600 : 400 }}>{/^\d/.test(m[1]) ? m[1] : '•'}</span> : null}
            <span style={{ minWidth: 0, overflowWrap: 'anywhere', fontWeight: m && /^\d/.test(m[1]) ? 500 : 400 }}>{inline(m ? m[2] : raw.trim())}</span>
          </div>
        );
      })}
    </div>
  );
}

function PlanPanel({ s, docId, edit }: { s: Section; docId: number; edit: Edit }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(s.plan);
  const begin = () => { setText(s.plan); setEditing(true); };
  const save = async () => { if (await edit([{ op: 'section', id: s.id, plan: text }])) setEditing(false); };
  const words = countWords(s.plan);
  return (
    <Card>
      <div className="cl-col" style={{ gap: 10 }}>
        <div className="cl-row" style={{ alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <b style={{ fontSize: 14, flex: 1 }}>Plan {words > 0 && <span className="cl-faint" style={{ fontWeight: 400, fontSize: 12 }}>· {words} words</span>}</b>
          {!editing && <Button size="sm" variant="ghost" icon="pencil" onClick={begin}>{s.plan ? 'Edit plan' : 'Write plan'}</Button>}
          <CopyPrompt text={SECTION_PROMPT(docId, s)} label="Prompt for Claude" />
        </div>
        {s.purpose && <p style={{ margin: 0, fontSize: 13 }}><span className="cl-faint">Purpose: </span>{s.purpose}</p>}
        {editing ? (
          <>
            <textarea aria-label="Section plan" value={text} onChange={(e) => setText(e.target.value)} rows={Math.min(30, Math.max(12, text.split('\n').length + 2))} autoFocus
              placeholder={'1. What to cover first, and why\n   - evidence or data to use\n   - sources to cite\n2. Next step …'}
              style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', fontSize: 13, lineHeight: 1.55, fontFamily: 'inherit' }} />
            <div className="cl-row" style={{ gap: 8 }}>
              <Button size="sm" variant="primary" onClick={() => void save()}>Save plan</Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
            </div>
          </>
        ) : s.plan ? (
          <PlanText text={s.plan} />
        ) : (
          <p className="cl-faint" style={{ fontSize: 13, margin: 0 }}>
            No plan for this section yet. Use <b>Prompt for Claude</b> and paste it into Claude Desktop (with the <code>writing</code> group on the connector), or write the plan yourself.
          </p>
        )}
        {s.guidance && (
          <details>
            <summary className="cl-faint" style={{ fontSize: 12, cursor: 'pointer' }}>Template guidance for this section</summary>
            <p className="cl-faint" style={{ fontSize: 12, margin: '4px 0 0', whiteSpace: 'pre-wrap' }}>{s.guidance}</p>
          </details>
        )}
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------------------------------------ figures and diagrams
function FigureRow({ f, index, last, edit }: { f: Figure; index: number; last: boolean; edit: Edit }) {
  const set = (patch: Record<string, unknown>) => void edit([{ op: 'figure', id: f.id, ...patch }]);
  return (
    <div style={{ borderTop: index ? '1px solid var(--line)' : undefined, paddingTop: index ? 8 : 0 }}>
      <div className="cl-row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <select aria-label="Figure kind" value={f.kind} onChange={(e) => set({ kind: e.target.value })}>{FIGURE_KINDS.map((k) => <option key={k}>{k}</option>)}</select>
        <Tag tone={f.status === 'made' ? 'sage' : 'amber'} outline>{f.status === 'made' ? 'made' : 'to make'}</Tag>
        <span style={{ flex: 1 }} />
        <Button size="sm" variant="ghost" onClick={() => set({ status: f.status === 'made' ? 'planned' : 'made' })}>{f.status === 'made' ? 'Mark as to make' : 'Mark as made'}</Button>
        <Button size="sm" variant="ghost" disabled={index === 0} onClick={() => void edit([{ op: 'move_figure', id: f.id, position: f.position - 1 }])}>↑</Button>
        <Button size="sm" variant="ghost" disabled={last} onClick={() => void edit([{ op: 'move_figure', id: f.id, position: f.position + 1 }])}>↓</Button>
        <Button size="sm" variant="ghost" icon="trash" onClick={() => window.confirm('Delete this figure plan?') && void edit([{ op: 'delete_figure', id: f.id }])}>Delete</Button>
      </div>
      <Field label="Title (becomes the caption)" value={f.title} onSave={(v) => set({ title: v })} rows={1} />
      <Field label="What it must show, and how to build it" value={f.description} onSave={(v) => set({ description: v })} rows={3} />
    </div>
  );
}

function FiguresPanel({ s, edit }: { s: Section; edit: Edit }) {
  return (
    <Card>
      <div className="cl-col" style={{ gap: 10 }}>
        <div className="cl-row" style={{ alignItems: 'center', gap: 8 }}>
          <b style={{ fontSize: 14, flex: 1 }}>Figures and diagrams <span className="cl-faint" style={{ fontWeight: 400, fontSize: 12 }}>· {s.figures.filter((f) => f.status === 'made').length}/{s.figures.length} made</span></b>
          <Button size="sm" icon="plus" onClick={() => void edit([{ op: 'add_figure', sectionId: s.id, kind: 'figure', title: 'New figure', description: 'What it must show' }])}>Add</Button>
        </div>
        {s.figures.length === 0 && <p className="cl-faint" style={{ fontSize: 13, margin: 0 }}>None planned for this section.</p>}
        {s.figures.map((f, i) => <FigureRow key={f.id} f={f} index={i} last={i === s.figures.length - 1} edit={edit} />)}
        {s.figures.length > 0 && <p className="cl-faint" style={{ fontSize: 11, margin: 0 }}>In the Word file each one appears as a numbered caption and a highlighted placeholder for you to replace with the real figure.</p>}
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------------------------------------ your writing
type SaveState = 'saved' | 'unsaved' | 'saving' | 'failed';

/** The section's own prose. Saves itself shortly after you stop typing and when you leave the box; never overwritten while you have unsaved text. */
function DraftEditor({ s, edit, tall }: { s: Section; edit: Edit; tall?: boolean }) {
  const [value, setValue] = useState(s.draft);
  const [state, setState] = useState<SaveState>('saved');
  const saved = useRef(s.draft);      // what the server has
  const latest = useRef(s.draft);     // what is in the box
  const timer = useRef<number | undefined>(undefined);
  const meta = useRef({ id: s.id, status: s.status, edit });
  useEffect(() => { meta.current = { id: s.id, status: s.status, edit }; });   // what a save needs, kept current without reading refs while rendering

  // pick up changes made elsewhere (another tab), but only while nothing here is unsaved
  useEffect(() => {
    if (s.draft !== saved.current && latest.current === saved.current) { saved.current = s.draft; latest.current = s.draft; setValue(s.draft); }
  }, [s.draft]);

  const flush = useCallback(async () => {
    window.clearTimeout(timer.current);
    const text = latest.current;
    if (text === saved.current) return;
    setState('saving');
    const { id, status, edit: doEdit } = meta.current;
    // starting to write moves a planned section to "drafting"
    const ok = await doEdit([{ op: 'section', id, draft: text, ...(status === 'planned' && text.trim() ? { status: 'drafting' } : {}) }]);
    if (ok) { saved.current = text; setState(latest.current === text ? 'saved' : 'unsaved'); } else setState('failed');
  }, []);

  useEffect(() => () => { void flush(); }, [flush]);   // leaving the section or the page saves what is typed (flush never changes, so this runs on unmount only)
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (latest.current !== saved.current) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  const words = countWords(value);
  const target = s.wordTarget;
  const label = state === 'saving' ? 'Saving…' : state === 'unsaved' ? 'Unsaved changes' : state === 'failed' ? 'Could not save: your text is still here, try again' : 'Saved';
  return (
    <Card>
      <div className="cl-col" style={{ gap: 8 }}>
        <div className="cl-row" style={{ alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <b style={{ fontSize: 14, flex: 1 }}>Your writing</b>
          <span className="cl-faint" style={{ fontSize: 12 }} aria-live="polite">{label}</span>
          {state === 'failed' && <Button size="sm" onClick={() => void flush()}>Retry</Button>}
        </div>
        <textarea aria-label={`Write the ${s.title} section`} value={value} placeholder={`Write the ${s.title} section here. The plan is beside you. A blank line starts a new paragraph.`}
          onChange={(e) => {
            latest.current = e.target.value; setValue(e.target.value); setState('unsaved');
            window.clearTimeout(timer.current); timer.current = window.setTimeout(() => void flush(), 1200);
          }}
          onBlur={() => void flush()}
          style={{ width: '100%', boxSizing: 'border-box', minHeight: tall ? 'max(480px, calc(100vh - 380px))' : 420, resize: 'vertical', fontSize: 15, lineHeight: 1.65, fontFamily: 'inherit', padding: 10 }} />
        <div className="cl-row" style={{ alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12 }}><b>{words}</b>{target ? <> / {target} words</> : ' words'}</span>
          {target ? <div style={{ flex: 1, minWidth: 80, height: 4, borderRadius: 2, background: 'var(--line)' }}><div style={{ width: `${Math.min(100, Math.round((words / target) * 100))}%`, height: '100%', borderRadius: 2, background: words > target * 1.15 ? 'var(--rose-ink, #b3261e)' : 'var(--sage-ink, #3f7d58)' }} /></div> : <span style={{ flex: 1 }} />}
          <label style={{ fontSize: 12 }}><span className="cl-faint">Word target </span>
            <input type="number" min={0} key={s.wordTarget ?? ''} defaultValue={s.wordTarget ?? ''} aria-label="Word target" style={{ width: 80 }}
              onBlur={(e) => Number(e.target.value || 0) !== (s.wordTarget ?? 0) && void edit([{ op: 'section', id: s.id, wordTarget: Number(e.target.value) || null }])} /></label>
        </div>
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------------------------------------ one section: plan beside the writing
type Pane = 'both' | 'write' | 'plan';
const PANES: { id: Pane; label: string; hint: string }[] = [
  { id: 'both', label: 'Plan + writing', hint: 'Plan and your writing side by side (stacked when the window is narrow)' },
  { id: 'write', label: 'Focus on writing', hint: 'A large writing area, with the plan one click away' },
  { id: 'plan', label: 'Plan only', hint: 'Just the plan, figures and notes' },
];
/** The view the researcher picked last time, or null if they never chose (then the available width decides). */
const savedPane = (): Pane | null => { try { const v = window.localStorage.getItem('chlio.writing.pane'); return v === 'both' || v === 'write' || v === 'plan' ? v : null; } catch { return null; } };
/** Width of an element, kept up to date as the window or the side panels change. */
function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(1000);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}
/** Below this width the plan and the writing box cannot sit side by side. */
const SIDE_BY_SIDE_MIN = 760;

function SectionWorkspace({ s, doc, edit, onSelect, siblings }: { s: Section; doc: Doc; edit: Edit; onSelect: (id: number | null) => void; siblings: number }) {
  const set = (patch: Record<string, unknown>) => void edit([{ op: 'section', id: s.id, ...patch }]);
  const [rootRef, width] = useWidth<HTMLDivElement>();
  const [chosen, setChosen] = useState<Pane | null>(savedPane);
  const [planOpen, setPlanOpen] = useState(true);
  // with room: plan beside writing. Without: writing first, the plan open above it. A choice you made always wins.
  const pane: Pane = chosen ?? (width >= SIDE_BY_SIDE_MIN ? 'both' : 'write');
  const setPane = (p: Pane) => { setChosen(p); try { window.localStorage.setItem('chlio.writing.pane', p); } catch { /* private mode: the choice just is not remembered */ } };
  const planColumn = (
    <div className="cl-col" style={{ gap: 14, flex: pane === 'both' ? '1 1 300px' : '1 1 auto', minWidth: 0 }}>
      <PlanPanel key={`${s.id}:${s.plan}`} s={s} docId={doc.id} edit={edit} />
      <FiguresPanel s={s} edit={edit} />
      <Card>
        <div className="cl-col" style={{ gap: 8 }}>
          <Field label="Purpose: what this section must achieve for the argument" value={s.purpose} onSave={(v) => set({ purpose: v })} />
          <Field label="Notes" value={s.notes} onSave={(v) => set({ notes: v })} rows={1} />
          <div><span className="cl-faint" style={{ fontSize: 12 }}>Sources for the whole section: </span><Citations list={s.citations} owner={{ sectionId: s.id }} doc={doc} edit={edit} /></div>
        </div>
      </Card>
    </div>
  );
  return (
    <div ref={rootRef} className="cl-col" style={{ gap: 14 }}>
      <div className="cl-row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <h3 style={{ margin: 0, fontSize: 18, flex: 1 }}>{s.title}</h3>
        <select aria-label="Section status" value={s.status} onChange={(e) => set({ status: e.target.value })}>{STATUSES.map((x) => <option key={x}>{x}</option>)}</select>
        <Button size="sm" variant="ghost" disabled={s.position <= 1} onClick={() => void edit([{ op: 'move_section', id: s.id, position: s.position - 1 }])}>↑</Button>
        <Button size="sm" variant="ghost" disabled={s.position >= siblings} onClick={() => void edit([{ op: 'move_section', id: s.id, position: s.position + 1 }])}>↓</Button>
        <Button size="sm" variant="ghost" icon="plus" onClick={() => { const t = window.prompt('Subsection title'); if (t?.trim()) void edit([{ op: 'add_section', parentId: s.id, title: t.trim() }]); }}>Subsection</Button>
        <Button size="sm" variant="ghost" icon="trash" onClick={() => window.confirm(s.draft ? `Delete "${s.title}" with everything in it, including the ${s.draftWords} words you wrote?` : `Delete "${s.title}" with everything in it?`) && (void edit([{ op: 'delete_section', id: s.id }]), onSelect(null))}>Delete</Button>
      </div>

      <div className="cl-row" role="group" aria-label="Section view" style={{ gap: 6 }}>
        {PANES.map((p) => <Button key={p.id} size="sm" variant={pane === p.id ? 'primary' : 'ghost'} title={p.hint} aria-pressed={pane === p.id} onClick={() => setPane(p.id)}>{p.label}</Button>)}
      </div>

      {pane === 'both' && (
        <div className="cl-row" style={{ gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          {planColumn}
          <div style={{ flex: '1.2 1 340px', minWidth: 0 }}><DraftEditor key={s.id} s={s} edit={edit} /></div>
        </div>
      )}
      {pane === 'write' && (
        <div className="cl-col" style={{ gap: 12 }}>
          <details style={{ fontSize: 13 }} open={planOpen} onToggle={(e) => setPlanOpen((e.currentTarget as HTMLDetailsElement).open)}>
            <summary style={{ cursor: 'pointer' }}><b>Plan for this section</b> <span className="cl-faint">({countWords(s.plan)} words{s.figures.length ? `, ${s.figures.length} figures` : ''}): {planOpen ? 'click to hide' : 'click to show'}</span></summary>
            <Card style={{ marginTop: 8 }}>
              {s.plan ? <PlanText text={s.plan} /> : <span className="cl-faint">No plan yet.</span>}
              {s.figures.length > 0 && (
                <div style={{ marginTop: 12, paddingTop: 8, borderTop: '1px solid var(--line)' }}>
                  <b style={{ fontSize: 13 }}>Figures and diagrams</b>
                  {s.figures.map((f) => (
                    <div key={f.id} style={{ fontSize: 13, marginTop: 4 }}>
                      <Tag tone={f.status === 'made' ? 'sage' : 'amber'} outline>{f.kind}{f.status === 'made' ? ' · made' : ''}</Tag>{' '}
                      {f.title && <b>{f.title}. </b>}<span className="cl-faint">{f.description}</span>
                    </div>
                  ))}
                  <span className="cl-faint" style={{ fontSize: 11 }}>Edit them in the "Plan + writing" or "Plan only" view.</span>
                </div>
              )}
            </Card>
          </details>
          <DraftEditor key={s.id} s={s} edit={edit} tall />
        </div>
      )}
      {pane === 'plan' && planColumn}

      <details open={s.paragraphs.length > 0}>
        <summary style={{ cursor: 'pointer', fontSize: 13 }}><b>Paragraph-by-paragraph breakdown</b> <span className="cl-faint">(optional, {s.paragraphs.length})</span></summary>
        <div className="cl-col" style={{ gap: 6, marginTop: 8 }}>
          {s.paragraphs.map((p) => <ParagraphCard key={p.id} p={p} doc={doc} edit={edit} />)}
          <div><Button size="sm" icon="plus" onClick={() => void edit([{ op: 'add_paragraphs', sectionId: s.id, paragraphs: [{ point: 'New paragraph' }] }])}>Add paragraph</Button></div>
        </div>
      </details>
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
      {sections.map((s) => {
        const noPlan = !s.plan && !s.paragraphs.length && !s.children.length;
        return (
          <div key={s.id}>
            <div role="button" tabIndex={0} onClick={() => onSelect(s.id)} onKeyDown={(e) => e.key === 'Enter' && onSelect(s.id)}
              style={{ padding: '5px 8px 5px ' + (8 + depth * 14) + 'px', cursor: 'pointer', borderRadius: 6, fontSize: 13, background: s.id === selected ? 'var(--surface-2, rgba(10,122,255,0.08))' : undefined }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span title={s.status} aria-label={`status ${s.status}`} style={{ width: 8, height: 8, borderRadius: 4, flexShrink: 0, background: s.status === 'done' ? 'var(--sage-ink, #3f7d58)' : s.status === 'drafting' ? 'var(--amber-ink, #c58a00)' : 'var(--line, #bbb)' }} />
                <span style={{ fontWeight: depth === 0 ? 600 : 400, minWidth: 0, overflowWrap: 'anywhere' }}>{s.title}</span>
              </div>
              <div className="cl-faint" style={{ fontSize: 11, marginLeft: 14 }}>
                {s.draftWords}{s.wordTarget ? `/${s.wordTarget}` : ''} words
                {noPlan && <span title="This section has no plan yet"> · no plan</span>}
                {s.figures.some((f) => f.status === 'planned') && <span title="Figures still to make"> · {s.figures.filter((f) => f.status === 'planned').length} fig to make</span>}
              </div>
            </div>
            <Outline sections={s.children} selected={selected} onSelect={onSelect} depth={depth + 1} />
          </div>
        );
      })}
    </>
  );
}

// ------------------------------------------------------------------------------------------------ one paper
function DocPage({ id, onBack }: { id: number; onBack: () => void }) {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [check, setCheck] = useState<Check | null>(null);
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { const d = await writingApi.get(id); setDoc(d); setSelected((cur) => (cur !== null && findSection(d.sections, cur) ? cur : d.sections[0]?.id ?? null)); } catch (e) { setMsg(err(e)); }
  }, [id]);
  useEffect(() => { void load(); void writingApi.templates().then(setTemplates).catch(() => undefined); }, [load]);
  // Claude (MCP) may have changed the plan while this tab was in the background or open: look again on focus and every 20 s
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', onVis);
    const t = window.setInterval(onVis, 20000);
    return () => { document.removeEventListener('visibilitychange', onVis); window.clearInterval(t); };
  }, [load]);

  const edit = useCallback<Edit>(async (ops) => {
    try { setMsg(''); await writingApi.edit(id, ops); await load(); if (check) setCheck(await writingApi.check(id)); return true; } catch (e) { setMsg(err(e)); return false; }
  }, [id, load, check]);

  const attach = async (templateId: string | null) => {
    try { setMsg(''); await writingApi.attachTemplate(id, templateId); await load(); } catch (e) { setMsg(err(e)); }
  };
  const importAndAttach = async (file: File | undefined) => {
    if (!file) return;
    try { setBusy(true); setMsg(''); const t = await writingApi.importTemplate(file); setTemplates(await writingApi.templates()); await writingApi.attachTemplate(id, t.id); await load(); } catch (e) { setMsg(err(e)); } finally { setBusy(false); }
  };

  if (!doc) return <div style={{ padding: 32 }}>{msg ? <span role="alert">{msg}</span> : <span className="cl-faint">Loading…</span>}</div>;
  const sel = findSection(doc.sections, selected);
  const siblings = sel ? (sel.parentId ? findSection(doc.sections, sel.parentId)?.children.length : doc.sections.length) ?? 1 : 1;
  const docOp = (patch: Record<string, unknown>) => void edit([{ op: 'doc', ...patch }]);
  const c = doc.counts;
  const wordTemplates = templates.filter((t) => t.wordExport);

  return (
    <div style={{ padding: '20px 32px', overflowY: 'auto', height: '100%', boxSizing: 'border-box' }}>
      <ViewHeader overline="Paper" title={doc.title}
        subtitle={`${c.sections} sections · ${c.planned} planned · ${c.drafted} written (${c.words} words) · ${c.figures} figures (${c.figuresMade} made) · ${c.neededCitations} citation gaps`}
        actions={<>
          <Button size="sm" onClick={async () => setCheck(await writingApi.check(id))}>Check plan</Button>
          <a href={writingApi.exportUrl(id, 'plan')}><Button size="sm" icon="download">Plan (.md)</Button></a>
          <a href={writingApi.exportUrl(id, 'draft')}><Button size="sm" icon="download">Draft (.md)</Button></a>
          <a href={writingApi.exportDocxUrl(id)}><Button size="sm" variant="primary" icon="download">Word (.docx)</Button></a>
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
          <div className="cl-row" style={{ gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 }}>
            <span className="cl-faint">Word template for the .docx:</span>
            <select aria-label="Word template" value={doc.templateRef} onChange={(e) => void attach(e.target.value || null)} style={{ maxWidth: 260 }}>
              <option value="">Plain default layout</option>
              {wordTemplates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <label className="cl-faint" style={{ cursor: busy ? 'wait' : 'pointer' }}>or upload a .dotx / .docx:{' '}
              <input type="file" accept=".docx,.dotx" aria-label="Upload a Word template" disabled={busy} onChange={(e) => { void importAndAttach(e.target.files?.[0]); e.target.value = ''; }} /></label>
          </div>
          <p className="cl-faint" style={{ fontSize: 11, margin: 0 }}>The Word file uses the template's own styles, page layout, headers and footers. Sections you have not written yet are highlighted in yellow in it.</p>
          <details>
            <summary className="cl-faint" style={{ fontSize: 12, cursor: 'pointer' }}>Ask Claude Desktop to plan the whole paper</summary>
            <p style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{PAPER_PROMPT(doc.id)}</p>
            <CopyPrompt text={PAPER_PROMPT(doc.id)} label="Copy prompt" />
            <p className="cl-faint" style={{ fontSize: 11 }}>Needs the <code>writing</code> group in the connector URL. Claude plans; it cannot write or delete your text. If a Zotero connector is attached too, Claude can cite its items by key (kind zotero).</p>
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
        <div style={{ width: 'min(260px, 24%)', flexShrink: 0 }}>
          <div className="cl-row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <SectionHeader title="Sections" icon="list" />
            <Button size="sm" icon="plus" onClick={() => { const t = window.prompt('Section title'); if (t?.trim()) void edit([{ op: 'add_section', title: t.trim() }]); }}>Section</Button>
          </div>
          {doc.sections.length === 0 && <p className="cl-faint" style={{ fontSize: 13 }}>No sections yet. Add one, or ask Claude to plan the paper.</p>}
          <Outline sections={doc.sections} selected={selected} onSelect={setSelected} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          {sel ? <SectionWorkspace key={sel.id} s={sel} doc={doc} edit={edit} onSelect={setSelected} siblings={siblings} /> : <p className="cl-faint">Select a section.</p>}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ the list of papers, and creating one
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
        subtitle="Claude plans each section of your paper (what to write, which figures and diagrams to include). You read the plan beside the section and write it yourself. When you are done, export a Word file in your journal's template."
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
                  <Tag outline>{d.counts.planned}/{d.counts.sections} planned</Tag><Tag outline>{d.counts.words} words</Tag>
                  {d.counts.figures > 0 && <Tag outline>{d.counts.figuresMade}/{d.counts.figures} figures</Tag>}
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
                {templates.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.source}{t.wordExport ? ', Word export' : ''})</option>)}
              </select></label>
            <label style={{ fontSize: 12 }}><span className="cl-faint">Or import your journal's Word template (.docx / .dotx). Its headings become the sections, and the finished paper is exported into it.</span>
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

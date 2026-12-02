import { useCallback, useEffect, useState } from 'react';
import { Button, Tag, SectionHeader } from '../UI/clio';
import { reviewsApi, type Checklist, type Methods, type PrismaFlow, type Review } from '../../services/reviewsApi';

const err = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Reporting: PRISMA-ScR flow diagram (SVG), the 22-item PRISMA-ScR checklist, and a methods-section draft. */
export default function ReportTab({ review }: { review: Review }) {
  const [flow, setFlow] = useState<PrismaFlow | null>(null);
  const [checklist, setChecklist] = useState<Checklist | null>(null);
  const [methods, setMethods] = useState<Methods | null>(null);
  const [msg, setMsg] = useState('');
  const [copied, setCopied] = useState(false);
  // bump to re-fetch the diagram image after the underlying numbers change
  const [stamp, setStamp] = useState(0);

  const load = useCallback(async () => {
    try {
      const [f, c, m] = await Promise.all([reviewsApi.prisma(review.id), reviewsApi.checklist(review.id), reviewsApi.methods(review.id)]);
      setFlow(f); setChecklist(c); setMethods(m); setStamp(Date.now()); setMsg('');
    } catch (e) { setMsg(err(e)); }
  }, [review.id]);
  useEffect(() => { void load(); }, [load]);

  const toggle = async (id: number, done: boolean, note: string) => {
    try { setChecklist(await reviewsApi.setChecklistItem(review.id, id, { done, note })); } catch (e) { setMsg(err(e)); }
  };
  const copy = async () => {
    if (!methods) return;
    try { await navigator.clipboard.writeText(methods.markdown); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { setMsg('Copy failed: select the text and copy it manually.'); }
  };

  const sections = checklist ? [...new Set(checklist.items.map((i) => i.section))] : [];
  return (
    <div className="cl-col" style={{ gap: 28, maxWidth: 920 }}>
      {msg && <div role="alert" style={{ color: 'var(--rose-ink, #b3261e)' }}>{msg}</div>}

      <section>
        <div className="cl-row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <SectionHeader title="PRISMA-ScR flow diagram" icon="chart" />
          <div className="cl-row" style={{ gap: 8 }}>
            <Button size="sm" onClick={() => void load()}>Refresh</Button>
            <a href={reviewsApi.prismaSvgUrl(review.id, true)}><Button size="sm" icon="download" variant="primary">Download SVG</Button></a>
          </div>
        </div>
        <p className="cl-faint" style={{ fontSize: 12, margin: '0 0 8px' }}>
          Generated from your recorded decisions (identification → screening → eligibility → included). It updates as you screen. Open the SVG in any vector editor, or insert it into Word/LaTeX.
        </p>
        {stamp > 0 && (
          <div style={{ background: '#fff', border: '1px solid var(--line)', borderRadius: 8, padding: 8, overflowX: 'auto' }}>
            <img key={stamp} src={`${reviewsApi.prismaSvgUrl(review.id)}${`?t=${stamp}`}`} alt="PRISMA-ScR flow diagram" style={{ maxWidth: '100%', height: 'auto', display: 'block', margin: '0 auto' }} />
          </div>
        )}
        {flow && (flow.screening.pending > 0 || flow.eligibility.pending > 0) && (
          <p className="cl-faint" style={{ fontSize: 12, marginTop: 6 }}>
            Not final: {flow.screening.pending} record{flow.screening.pending === 1 ? '' : 's'} still undecided or maybe at title/abstract stage; {flow.eligibility.pending} awaiting a full-text decision.
          </p>
        )}
      </section>

      <section>
        <SectionHeader title={`PRISMA-ScR checklist${checklist ? ` (${checklist.done}/${checklist.total})` : ''}`} icon="check" />
        <p className="cl-faint" style={{ fontSize: 12, margin: '0 0 8px' }}>
          Items marked <Tag tone="sage" outline>auto</Tag> are detected from what is recorded in Chlio; tick the rest yourself once the manuscript covers them. Item wording is a short paraphrase of Tricco et al. (2018): check it against the official checklist before submission.
        </p>
        {sections.map((sec) => (
          <div key={sec} style={{ marginBottom: 10 }}>
            <div className="cl-faint" style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, margin: '8px 0 2px' }}>{sec}</div>
            {checklist!.items.filter((i) => i.section === sec).map((i) => (
              <div key={i.id} className="cl-row" style={{ gap: 8, alignItems: 'flex-start', padding: '4px 0', borderTop: '1px solid var(--line)', flexWrap: 'nowrap' }}>
                <input type="checkbox" aria-label={`Item ${i.id} ${i.title}`} checked={i.status === 'done'} disabled={!!i.auto?.met && !i.manualDone} title={i.auto?.met && !i.manualDone ? 'Detected automatically' : undefined}
                  onChange={(e) => void toggle(i.id, e.target.checked, i.note)} style={{ marginTop: 3 }} />
                <div style={{ flex: 1, fontSize: 13 }}>
                  <b>{i.id}. {i.title}</b> <span className="cl-faint">{i.hint}</span>
                  {i.auto && <div style={{ fontSize: 12, color: i.auto.met ? 'var(--sage-ink, #2f6b3a)' : 'var(--amber-ink, #b7791f)' }}>{i.auto.met ? <Tag tone="sage" outline>auto</Tag> : <Tag tone="amber" outline>to do</Tag>} {i.auto.detail}</div>}
                </div>
                <input aria-label={`Note for item ${i.id}`} placeholder="page / note" defaultValue={i.note} onBlur={(e) => e.target.value !== i.note && void toggle(i.id, i.manualDone || i.status === 'done', e.target.value)} style={{ width: 130 }} />
              </div>
            ))}
          </div>
        ))}
      </section>

      <section>
        <div className="cl-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <SectionHeader title="Methods text (draft)" icon="file" />
          <Button size="sm" icon="copy" onClick={copy}>{copied ? 'Copied' : 'Copy markdown'}</Button>
        </div>
        {methods && methods.warnings.length > 0 && (
          <div style={{ border: '1px solid var(--amber, #e0b34a)', borderRadius: 8, padding: '8px 12px', margin: '6px 0', fontSize: 13 }}>
            <b>Check before you use this text</b>
            <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>{methods.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
          </div>
        )}
        {methods && <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 13, lineHeight: 1.55, border: '1px solid var(--line)', borderRadius: 8, padding: 12 }}>{methods.markdown}</pre>}
      </section>
    </div>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { Button, Tag, SectionHeader } from '../UI/clio';
import { reviewsApi, type Chart, type ChartField, type ChartRow, type Review } from '../../services/reviewsApi';

const PAGE = 100;
const err = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Data charting: one row per included source, one column per field you define. Values proposed by Claude Desktop
 * (charting MCP group) show as drafts with the quote they rest on, until you confirm or edit them.
 */
export default function ChartTab({ review, onChanged }: { review: Review; onChanged: () => void }) {
  const [chart, setChart] = useState<Chart | null>(null);
  const [offset, setOffset] = useState(0);
  const [msg, setMsg] = useState('');
  const [draft, setDraft] = useState({ name: '', description: '', kind: 'text' as 'text' | 'select', options: '' });
  const [editing, setEditing] = useState<ChartField | null>(null);

  const load = useCallback(async () => {
    try { setChart(await reviewsApi.chart(review.id, offset, PAGE)); setMsg(''); } catch (e) { setMsg(err(e)); }
  }, [review.id, offset]);
  useEffect(() => { void load(); }, [load, review.counts.keep]);

  const run = async (fn: () => Promise<unknown>) => { try { setMsg(''); await fn(); await load(); onChanged(); } catch (e) { setMsg(err(e)); } };
  const opts = (s: string) => s.split(/[\n,;]/).map((x) => x.trim()).filter(Boolean);

  const save = (row: ChartRow, f: ChartField, value: string) => {
    const cur = row.values[f.id];
    if ((cur?.value ?? '') === value && cur?.source !== 'ai-draft') return;
    void run(() => reviewsApi.setChartValue(row.id, f.id, value));
  };

  if (!chart) return <p className="cl-faint">{msg || 'Loading…'}</p>;
  const drafts = chart.rows.reduce((n, r) => n + Object.values(r.values).filter((v) => v.source === 'ai-draft').length, 0);

  return (
    <div className="cl-col" style={{ gap: 20 }}>
      {msg && <div role="alert" style={{ color: 'var(--rose-ink, #b3261e)' }}>{msg}</div>}

      <section>
        <SectionHeader title="Charting form" icon="table" />
        <p className="cl-faint" style={{ fontSize: 12, margin: '0 0 8px' }}>
          The columns you extract for every included source (e.g. model family, dataset, evaluation metric). A select field limits values to its options. Claude Desktop can read the form and propose values from the abstracts through the <code>charting</code> group; its proposals stay drafts until you confirm them.
        </p>
        {chart.fields.map((f) => (
          <div key={f.id} className="cl-row" style={{ gap: 8, alignItems: 'center', padding: '5px 0', borderTop: '1px solid var(--line)', flexWrap: 'nowrap' }}>
            {editing?.id === f.id ? (
              <>
                <input aria-label="Field name" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} style={{ width: 160 }} />
                <input aria-label="Field description" value={editing.description} onChange={(e) => setEditing({ ...editing, description: e.target.value })} placeholder="what to record" style={{ flex: 1 }} />
                {f.kind === 'select' && <input aria-label="Field options" value={editing.options.join(', ')} onChange={(e) => setEditing({ ...editing, options: opts(e.target.value) })} placeholder="option, option" style={{ flex: 1 }} />}
                <Button size="sm" variant="primary" onClick={() => run(async () => { await reviewsApi.updateField(review.id, f.id, { name: editing.name, description: editing.description, options: f.kind === 'select' ? editing.options : undefined }); setEditing(null); })}>Save</Button>
                <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
              </>
            ) : (
              <>
                <b style={{ fontSize: 13, minWidth: 140 }}>{f.name}</b>
                <Tag outline>{f.kind}</Tag>
                <span className="cl-faint" style={{ flex: 1, fontSize: 12 }}>{f.description}{f.kind === 'select' ? ` · ${f.options.join(' | ')}` : ''}</span>
                <Button size="sm" variant="ghost" icon="pencil" onClick={() => setEditing(f)}>Edit</Button>
                <Button size="sm" variant="ghost" icon="trash" onClick={() => window.confirm(`Hide "${f.name}"? Values are kept but no longer shown or exported.`) && run(() => reviewsApi.removeField(review.id, f.id))}>Remove</Button>
              </>
            )}
          </div>
        ))}
        <div className="cl-row" style={{ gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <input aria-label="New field name" placeholder="Field name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} style={{ width: 170 }} />
          <input aria-label="New field description" placeholder="what to record (optional)" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} style={{ flex: 1, minWidth: 160 }} />
          <select aria-label="Field type" value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as 'text' | 'select' })}>
            <option value="text">Free text</option>
            <option value="select">Select one</option>
          </select>
          {draft.kind === 'select' && <input aria-label="Options" placeholder="option, option, …" value={draft.options} onChange={(e) => setDraft({ ...draft, options: e.target.value })} style={{ flex: 1, minWidth: 160 }} />}
          <Button variant="primary" icon="plus" disabled={!draft.name.trim()} onClick={() => run(async () => { await reviewsApi.addField(review.id, { name: draft.name, description: draft.description, kind: draft.kind, options: opts(draft.options) }); setDraft({ name: '', description: '', kind: 'text', options: '' }); })}>Add field</Button>
        </div>
      </section>

      <section>
        <div className="cl-row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <SectionHeader title={`Included sources (${chart.total})`} icon="check" />
          <div className="cl-row" style={{ gap: 8, alignItems: 'center' }}>
            {drafts > 0 && <Tag tone="lilac" icon="spark">{drafts} unconfirmed AI draft{drafts === 1 ? '' : 's'}</Tag>}
            <a href={reviewsApi.chartCsvUrl(review.id)}><Button size="sm" icon="download">Chart (CSV)</Button></a>
          </div>
        </div>
        <p className="cl-faint" style={{ fontSize: 12, margin: '0 0 8px' }}>Rows are the records you kept: {chart.basis}.</p>
        {chart.fields.length === 0 ? <p className="cl-faint" style={{ fontSize: 13 }}>Add at least one field above to start charting.</p>
          : chart.rows.length === 0 ? <p className="cl-faint" style={{ fontSize: 13 }}>No included sources yet. Keep records while screening (and include them at the full-text stage).</p>
            : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ borderCollapse: 'collapse', fontSize: 13, minWidth: '100%' }}>
                  <thead>
                    <tr className="cl-faint" style={{ textAlign: 'left' }}>
                      <th style={{ padding: '6px 8px', minWidth: 260 }}>Source</th>
                      {chart.fields.map((f) => <th key={f.id} style={{ padding: '6px 8px', minWidth: 160 }} title={f.description}>{f.name}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {chart.rows.map((r) => (
                      <tr key={r.id} style={{ borderTop: '1px solid var(--line)', verticalAlign: 'top' }}>
                        <td style={{ padding: '8px' }}>
                          <div style={{ fontWeight: 600 }}>{r.title}</div>
                          <div className="cl-faint" style={{ fontSize: 11 }}>{r.authors.split(/;\s*/)[0]}{r.authors.includes(';') ? ' et al.' : ''}{r.year ? ` · ${r.year}` : ''}</div>
                          {r.notes && <details><summary className="cl-faint" style={{ fontSize: 11, cursor: 'pointer' }}>notes</summary><div style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{r.notes}</div></details>}
                        </td>
                        {chart.fields.map((f) => {
                          const v = r.values[f.id];
                          const isDraft = v?.source === 'ai-draft';
                          return (
                            <td key={f.id} style={{ padding: '6px 8px', background: isDraft ? 'color-mix(in srgb, var(--lilac, #b39ddb) 14%, transparent)' : undefined }}>
                              {f.kind === 'select' ? (
                                <select aria-label={`${f.name} for ${r.title}`} value={v?.value ?? ''} onChange={(e) => save(r, f, e.target.value)} style={{ width: '100%' }}>
                                  <option value="">–</option>
                                  {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
                                </select>
                              ) : (
                                <textarea aria-label={`${f.name} for ${r.title}`} defaultValue={v?.value ?? ''} key={`${r.id}-${f.id}-${v?.value ?? ''}-${v?.source ?? ''}`} rows={2}
                                  onBlur={(e) => save(r, f, e.target.value)} style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical' }} />
                              )}
                              {isDraft && (
                                <div className="cl-row" style={{ gap: 6, alignItems: 'center', marginTop: 2 }}>
                                  <Tag tone="lilac" outline icon="spark">draft</Tag>
                                  <Button size="sm" variant="ghost" onClick={() => save(r, f, v.value)}>Confirm</Button>
                                  {v.evidence && <span className="cl-faint" style={{ fontSize: 11 }} title={v.evidence}>“{v.evidence.length > 60 ? `${v.evidence.slice(0, 60)}…` : v.evidence}”</span>}
                                </div>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
        {chart.total > PAGE && (
          <div className="cl-row" style={{ justifyContent: 'space-between', paddingTop: 8, fontSize: 12 }}>
            <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Prev</Button>
            <span className="cl-faint">{offset + 1}-{Math.min(offset + PAGE, chart.total)} of {chart.total}</span>
            <Button size="sm" variant="ghost" disabled={offset + PAGE >= chart.total} onClick={() => setOffset(offset + PAGE)}>Next</Button>
          </div>
        )}
      </section>
    </div>
  );
}

/**
 * Data charting: the extraction table of a scoping review. The researcher defines the fields (columns); every
 * included record is a row. Values entered by the researcher are 'human'; values proposed by Claude through MCP are
 * 'ai-draft' (with the quoted evidence they rest on) and never overwrite a human value. Confirming or editing a
 * draft makes it 'human'.
 *
 * "Included" means kept at full-text stage; if no full-text decisions have been made yet, kept at title/abstract level.
 */
export function createCharting({ db, tx, requireReview, requireRecord, ServiceError }) {
  const MAX_FIELDS = 40;

  const shapeField = (f) => ({ id: f.id, name: f.name, description: f.description, kind: f.kind, options: JSON.parse(f.options_json || '[]'), position: f.position });
  const cleanOptions = (opts) => [...new Set((Array.isArray(opts) ? opts : String(opts || '').split(/[\n,;]/)).map((o) => String(o).trim()).filter(Boolean))].slice(0, 50);

  function listChartFields(reviewId) {
    return db.prepare('SELECT * FROM charting_fields WHERE review_id = ? AND retired = 0 ORDER BY position, id').all(Number(reviewId)).map(shapeField);
  }

  function addChartField(reviewId, { name, description = '', kind = 'text', options = [] }) {
    const r = requireReview(reviewId);
    const n = String(name || '').trim().slice(0, 80);
    if (!n) throw new ServiceError('A field needs a name.');
    if (!['text', 'select'].includes(kind)) throw new ServiceError('kind must be "text" or "select".');
    const opts = cleanOptions(options);
    if (kind === 'select' && opts.length < 2) throw new ServiceError('A select field needs at least two options.');
    if (listChartFields(r.id).length >= MAX_FIELDS) throw new ServiceError(`At most ${MAX_FIELDS} fields.`);
    if (listChartFields(r.id).some((f) => f.name.toLowerCase() === n.toLowerCase())) throw new ServiceError(`A field named "${n}" already exists.`, 409);
    const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM charting_fields WHERE review_id = ?').get(r.id).p;
    db.prepare('INSERT INTO charting_fields (review_id, name, description, kind, options_json, position) VALUES (?, ?, ?, ?, ?, ?)')
      .run(r.id, n, String(description).slice(0, 500), kind, JSON.stringify(kind === 'select' ? opts : []), pos);
    return listChartFields(r.id);
  }

  function requireField(reviewId, fieldId) {
    const f = db.prepare('SELECT * FROM charting_fields WHERE id = ? AND review_id = ? AND retired = 0').get(Number(fieldId), Number(reviewId));
    if (!f) throw new ServiceError(`No field ${fieldId} in review ${reviewId}.`, 404);
    return f;
  }

  function updateChartField(reviewId, fieldId, patch) {
    const f = requireField(reviewId, fieldId);
    const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 80) : f.name;
    if (!name) throw new ServiceError('A field needs a name.');
    const options = patch.options !== undefined && f.kind === 'select' ? cleanOptions(patch.options) : JSON.parse(f.options_json);
    if (f.kind === 'select' && options.length < 2) throw new ServiceError('A select field needs at least two options.');
    db.prepare('UPDATE charting_fields SET name = ?, description = ?, options_json = ? WHERE id = ?')
      .run(name, patch.description !== undefined ? String(patch.description).slice(0, 500) : f.description, JSON.stringify(options), f.id);
    return listChartFields(reviewId);
  }

  /** Retired, not deleted: the values stay in the database but are no longer shown or exported. */
  function removeChartField(reviewId, fieldId) {
    const f = requireField(reviewId, fieldId);
    db.prepare('UPDATE charting_fields SET retired = 1 WHERE id = ?').run(f.id);
    return listChartFields(reviewId);
  }

  /** SQL condition and basis label for "the included records". */
  function inclusion(reviewId) {
    const anyFt = db.prepare('SELECT 1 FROM review_records WHERE review_id = ? AND dup_of IS NULL AND ft_decision IS NOT NULL LIMIT 1').get(Number(reviewId));
    return anyFt
      ? { basis: 'full-text keep', sql: "ft_decision = 'keep'" }
      : { basis: 'title/abstract keep (no full-text decisions yet)', sql: "decision = 'keep'" };
  }

  const valuesFor = (ids) => {
    const map = new Map();
    if (!ids.length) return map;
    const rows = db
      .prepare(
        `SELECT v.record_id, v.field_id, v.value, v.evidence, v.source FROM charting_values v
         JOIN charting_fields f ON f.id = v.field_id AND f.retired = 0 WHERE v.record_id IN (${ids.map(() => '?').join(',')})`
      )
      .all(...ids);
    for (const v of rows) {
      if (!map.has(v.record_id)) map.set(v.record_id, {});
      map.get(v.record_id)[v.field_id] = { value: v.value, evidence: v.evidence, source: v.source };
    }
    return map;
  };

  /** The chart: fields plus one row per included record with its values. */
  function getChart(reviewId, { offset = 0, limit = 100, abstractChars = 0 } = {}) {
    const r = requireReview(reviewId);
    const inc = inclusion(r.id);
    const total = db.prepare(`SELECT COUNT(*) AS n FROM review_records WHERE review_id = ? AND dup_of IS NULL AND ${inc.sql}`).get(r.id).n;
    const rows = db
      .prepare(`SELECT id, title, authors, year, venue, doi, url, abstract, notes, pdf_file_id FROM review_records WHERE review_id = ? AND dup_of IS NULL AND ${inc.sql} ORDER BY id LIMIT ? OFFSET ?`)
      .all(r.id, Math.min(Math.max(Number(limit) || 100, 1), 200), Math.max(Number(offset) || 0, 0));
    const values = valuesFor(rows.map((x) => x.id));
    return {
      basis: inc.basis,
      total,
      fields: listChartFields(r.id),
      rows: rows.map((x) => ({
        id: x.id, title: x.title, authors: x.authors, year: x.year, venue: x.venue, doi: x.doi, url: x.url, notes: x.notes, pdfFileId: x.pdf_file_id,
        abstract: abstractChars > 0 ? x.abstract.slice(0, abstractChars) : undefined,
        values: values.get(x.id) || {},
      })),
    };
  }

  function normaliseValue(field, value) {
    const v = String(value ?? '').trim().slice(0, 4000);
    if (field.kind !== 'select' || v === '') return v;
    const opts = JSON.parse(field.options_json || '[]');
    const hit = opts.find((o) => o.toLowerCase() === v.toLowerCase());
    if (!hit) throw new ServiceError(`"${v}" is not one of the options for "${field.name}": ${opts.join(', ')}.`);
    return hit;
  }

  /** The researcher's own entry (or confirmation of a draft). */
  function setChartValue(recordId, fieldId, value) {
    const rec = requireRecord(recordId);
    const f = requireField(rec.review_id, fieldId);
    const v = normaliseValue(f, value);
    if (v === '') db.prepare('DELETE FROM charting_values WHERE record_id = ? AND field_id = ?').run(rec.id, f.id);
    else {
      db.prepare(
        `INSERT INTO charting_values (record_id, field_id, value, evidence, source) VALUES (?, ?, ?, '', 'human')
         ON CONFLICT (record_id, field_id) DO UPDATE SET value = excluded.value, evidence = charting_values.evidence, source = 'human', updated_at = datetime('now')`
      ).run(rec.id, f.id, v);
    }
    return { recordId: rec.id, fieldId: f.id, value: v, source: 'human' };
  }

  /** AI drafts (MCP). Never replaces a value the researcher entered. */
  function suggestChart(reviewId, items) {
    const review = requireReview(reviewId);
    if (!review.allow_ai) throw new ServiceError('AI suggestions are switched off for this review.', 403);
    if (!Array.isArray(items) || !items.length) throw new ServiceError('No values given.');
    if (items.length > 20) throw new ServiceError('At most 20 records per call.');
    const inc = inclusion(review.id);
    const fields = new Map(listChartFields(review.id).map((f) => [f.id, db.prepare('SELECT * FROM charting_fields WHERE id = ?').get(f.id)]));
    const saved = [];
    const skipped = [];
    tx(() => {
      for (const it of items) {
        const rec = db.prepare(`SELECT id, review_id FROM review_records WHERE id = ? AND dup_of IS NULL AND ${inc.sql}`).get(Number(it.recordId));
        if (!rec || rec.review_id !== review.id) {
          skipped.push({ recordId: it.recordId, reason: `not an included record (${inc.basis})` });
          continue;
        }
        for (const val of it.values || []) {
          const f = fields.get(Number(val.fieldId));
          if (!f) { skipped.push({ recordId: rec.id, fieldId: val.fieldId, reason: 'unknown field' }); continue; }
          let v;
          try { v = normaliseValue(f, val.value); } catch (e) { skipped.push({ recordId: rec.id, fieldId: f.id, reason: e.message }); continue; }
          if (!v) continue;
          const have = db.prepare('SELECT source, value FROM charting_values WHERE record_id = ? AND field_id = ?').get(rec.id, f.id);
          if (have && have.source === 'human' && have.value !== '') { skipped.push({ recordId: rec.id, fieldId: f.id, reason: 'the researcher already filled this' }); continue; }
          db.prepare(
            `INSERT INTO charting_values (record_id, field_id, value, evidence, source) VALUES (?, ?, ?, ?, 'ai-draft')
             ON CONFLICT (record_id, field_id) DO UPDATE SET value = excluded.value, evidence = excluded.evidence, source = 'ai-draft', updated_at = datetime('now')`
          ).run(rec.id, f.id, v, String(val.evidence || '').slice(0, 600));
          saved.push([rec.id, f.id]);
        }
      }
    })();
    return { saved: saved.length, skipped };
  }

  /** Included records that still have at least one empty field, for Claude (or the researcher) to chart next. */
  function chartNext(reviewId, { n = 5, abstractChars = 2500 } = {}) {
    const r = requireReview(reviewId);
    const inc = inclusion(r.id);
    const fields = listChartFields(r.id);
    if (!fields.length) return { basis: inc.basis, fields, remaining: 0, rows: [] };
    const all = db
      .prepare(`SELECT id, title, authors, year, venue, doi, abstract, notes FROM review_records WHERE review_id = ? AND dup_of IS NULL AND ${inc.sql} ORDER BY id`)
      .all(r.id);
    const vals = valuesFor(all.map((x) => x.id));
    const open = all.filter((x) => fields.some((f) => !(vals.get(x.id) || {})[f.id]?.value));
    return {
      basis: inc.basis,
      fields,
      remaining: open.length,
      rows: open.slice(0, Math.min(Math.max(n, 1), 20)).map((x) => ({ ...x, abstract: x.abstract.slice(0, abstractChars), values: vals.get(x.id) || {} })),
    };
  }

  return { listChartFields, addChartField, updateChartField, removeChartField, getChart, setChartValue, suggestChart, chartNext };
}

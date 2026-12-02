/**
 * Priority ranking for screening: TF-IDF text features + L2-regularised logistic regression, trained on the
 * researcher's own keep/drop decisions and used to order the records that are still undecided.
 *
 * It is an ordering aid only (same idea as Rayyan's relevance ranking, Ouzzani et al. 2016, and ASReview-style
 * active learning, van de Schoot et al. 2021): it never decides anything and never hides a record. Pure,
 * deterministic, no dependencies, so it is cheap to run in the API process for a few thousand records.
 *
 *   rank({ labeled: [{text, label: 1|0}], unlabeled: [{id, text}] })
 *     -> { ready, reason?, nKeep, nDrop, auc, scores: Map(id -> probability of keep) }
 */
const STOP = new Set(('a an and are as at be been but by can for from has have in into is it its of on or that the their these this to was were which with we our us not no than then there they also such using use used based via over under between both each other more most may might however while within without among about after before during per et al new novel approach method methods paper study results show shows propose proposed present presents').split(' '));

export const MIN_PER_CLASS = 5;

export function tokenize(text) {
  const words = String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !STOP.has(w));
  const out = words.slice();
  for (let i = 0; i + 1 < words.length; i++) out.push(`${words[i]}_${words[i + 1]}`); // bigrams
  return out;
}

/** Sparse TF-IDF vectors (sublinear tf, smoothed idf, L2 normalised) over a vocabulary built from all documents. */
function vectorise(docs, { minDf = 2, maxDfRatio = 0.9, maxFeatures = 30000 } = {}) {
  const toks = docs.map(tokenize);
  const df = new Map();
  for (const t of toks) for (const w of new Set(t)) df.set(w, (df.get(w) || 0) + 1);
  const n = docs.length;
  const vocab = [...df.entries()]
    .filter(([, c]) => c >= minDf && c <= maxDfRatio * n)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, maxFeatures);
  const index = new Map(vocab.map(([w], i) => [w, i]));
  const idf = vocab.map(([, c]) => Math.log((1 + n) / (1 + c)) + 1);
  const vecs = toks.map((t) => {
    const tf = new Map();
    for (const w of t) {
      const i = index.get(w);
      if (i !== undefined) tf.set(i, (tf.get(i) || 0) + 1);
    }
    const idx = [...tf.keys()].sort((a, b) => a - b);
    const val = idx.map((i) => (1 + Math.log(tf.get(i))) * idf[i]);
    const norm = Math.sqrt(val.reduce((s, v) => s + v * v, 0)) || 1;
    return { idx: Int32Array.from(idx), val: Float64Array.from(val.map((v) => v / norm)) };
  });
  return { vecs, dim: vocab.length };
}

const sigmoid = (z) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
const dot = (w, x) => {
  let s = 0;
  for (let k = 0; k < x.idx.length; k++) s += w[x.idx[k]] * x.val[k];
  return s;
};

/** Full-batch gradient descent with class-balanced weights; deterministic (zero initialisation). */
function train(vecs, y, dim, { lambda = 1e-3, epochs = 150, lr = 2.0 } = {}) {
  const n = vecs.length;
  const pos = y.reduce((s, v) => s + v, 0);
  const wPos = n / (2 * Math.max(1, pos));
  const wNeg = n / (2 * Math.max(1, n - pos));
  const w = new Float64Array(dim);
  let b = 0;
  const g = new Float64Array(dim);
  for (let e = 0; e < epochs; e++) {
    g.fill(0);
    let gb = 0;
    for (let i = 0; i < n; i++) {
      const x = vecs[i];
      const err = (sigmoid(dot(w, x) + b) - y[i]) * (y[i] ? wPos : wNeg);
      for (let k = 0; k < x.idx.length; k++) g[x.idx[k]] += err * x.val[k];
      gb += err;
    }
    const step = lr / (1 + e / 50);
    for (let j = 0; j < dim; j++) w[j] -= step * (g[j] / n + lambda * w[j]);
    b -= step * (gb / n);
  }
  return { w, b };
}

/** Area under the ROC curve = P(score of a random positive > score of a random negative); ties count half. */
export function auc(scores, y) {
  const pos = [];
  const neg = [];
  scores.forEach((s, i) => (y[i] ? pos : neg).push(s));
  if (!pos.length || !neg.length) return null;
  let wins = 0;
  for (const p of pos) for (const q of neg) wins += p > q ? 1 : p === q ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}

/** k-fold cross-validated AUC with a deterministic, class-stratified fold assignment. */
function crossValidate(vecs, y, dim, k = 5) {
  const fold = new Array(y.length).fill(0);
  for (const cls of [0, 1]) {
    let c = 0;
    y.forEach((v, i) => { if (v === cls) fold[i] = c++ % k; });
  }
  const heldScores = new Array(y.length).fill(0);
  for (let f = 0; f < k; f++) {
    const tr = [];
    y.forEach((_, i) => { if (fold[i] !== f) tr.push(i); });
    const m = train(tr.map((i) => vecs[i]), tr.map((i) => y[i]), dim);
    y.forEach((_, i) => { if (fold[i] === f) heldScores[i] = sigmoid(dot(m.w, vecs[i]) + m.b); });
  }
  return auc(heldScores, y);
}

export function rank({ labeled, unlabeled }) {
  const nKeep = labeled.filter((d) => d.label === 1).length;
  const nDrop = labeled.length - nKeep;
  if (nKeep < MIN_PER_CLASS || nDrop < MIN_PER_CLASS) {
    return { ready: false, reason: `Needs at least ${MIN_PER_CLASS} kept and ${MIN_PER_CLASS} dropped records to learn from (you have ${nKeep} kept, ${nDrop} dropped).`, nKeep, nDrop, auc: null, scores: new Map() };
  }
  const docs = [...labeled, ...unlabeled];
  const { vecs, dim } = vectorise(docs.map((d) => d.text));
  const lv = vecs.slice(0, labeled.length);
  const y = labeled.map((d) => d.label);
  const cv = crossValidate(lv, y, dim);
  const model = train(lv, y, dim);
  const scores = new Map();
  unlabeled.forEach((d, i) => scores.set(d.id, sigmoid(dot(model.w, vecs[labeled.length + i]) + model.b)));
  return { ready: true, nKeep, nDrop, auc: cv === null ? null : Number(cv.toFixed(3)), scores };
}

/** 1-5 stars from the probability of "keep" (5 = most likely a keep). */
export const stars = (p) => Math.max(1, Math.min(5, Math.ceil(p * 5)));

/**
 * Client for the literature-review screening API (server/screening/routes.js).
 * Data lives in its own tables, not in the synced app state, so these calls go straight to the server.
 */
export type Decision = 'keep' | 'drop' | 'maybe';
export type CriterionKind = 'inclusion' | 'exclusion';

export interface Criterion { code: string; kind: CriterionKind; text: string }
export interface ReviewTag { id: number; name: string; color: string | null; count?: number; aiCount?: number }
/** Claude's own list, counted separately from the researcher's. */
export interface AiCounts { undecided: number; keep: number; drop: number; maybe: number; total: number }
export interface Counts { identified: number; duplicates: number; unique: number; undecided: number; keep: number; drop: number; maybe: number; ftTodo?: number; ftKeep?: number; ftMaybe?: number; ftDrop?: number; ai?: AiCounts }

export interface ReviewSummary {
  id: number;
  projectId: string | null;
  title: string;
  protocol: string;
  includeTerms: string[];
  excludeTerms: string[];
  criteriaVersion: number;
  allowAi: boolean;
  createdAt: string;
  updatedAt: string;
  counts: Counts;
}
export interface ReadingInfo { projectName: string | null; onList: number; synced: number; noLongerOnList: number }
export interface Review extends ReviewSummary { criteria: Criterion[]; tags: ReviewTag[]; reading: ReadingInfo | null }

export interface Suggestion {
  source: string;
  decision: Decision;
  reason: string;
  criteria: { code: string; met: 'yes' | 'no' | 'unclear' }[];
  rationale: string;
  confidence: number | null;
  criteriaVersion: number;
  stale: boolean;
  createdAt: string;
}

export interface ReviewRecord {
  id: number;
  reviewId: number;
  title: string;
  authors: string;
  year: number | null;
  venue: string;
  doi: string | null;
  url: string;
  keywords: string;
  source: string | null;
  searchId: number | null;
  abstract: string;
  hasAbstract: boolean;
  decision: Decision | null;
  decisionReason: string;
  decisionAt: string | null;
  notes: string;
  dupOf: number | null;
  dupReason: 'doi' | 'title' | null;
  tags: { id: number; name: string; color: string | null }[];
  suggestion: Suggestion | null;
  aiTags: { id: number; name: string; color: string | null }[];
  aiNotes: string;
  ftDecision?: Decision | null;
  ftReason?: string;
  ftAt?: string | null;
  pdfFileId?: string | null;
  fulltext?: { status: string; route: string; license: string; sourceUrl: string; fileId: string | null } | null;
  rank?: number | null;
  stars?: number | null;
  alsoIn: string[];
  log?: { decision: Decision | null; reason: string; at: string }[];
  mergedDuplicates?: { id: number; source: string; sourceId: string | null; doi: string | null; reason: string }[];
}

export interface SearchRow {
  id: number; database: string; queryText: string; queryConfirmed: boolean; runAt: string | null; method: 'database' | 'other'; via: string | null;
  reportedCount: number | null; retrieved: number; status: string; error: string | null; sourceFile: string | null; duplicates: number;
}

export interface Stats {
  criteriaVersion: number;
  flow: {
    identifiedBySearch: { searchId: number; database: string; retrieved: number; reported: number | null; queryConfirmed: boolean; status: string }[];
    identified: number; duplicatesRemoved: number; screened: number; keep: number; drop: number; maybe: number; undecided: number;
    dropReasons: { reason: string; count: number }[];
    fulltext: { toAssess: number; pending: number; keep: number; maybe: number; drop: number; dropReasons: { reason: string; count: number }[] };
  };
  tags: { name: string; count: number }[];
  ranking?: RankInfo;
  ai: { counts: AiCounts; dropReasons: { reason: string; count: number }[]; suggested: number; withoutSuggestion: number; stale: number; compared: number; agreement: number | null; kappa: number | null; aiDropHumanKeep: number; aiKeepHumanDrop: number };
}

export type RecordView = 'undecided' | 'keep' | 'drop' | 'maybe' | 'all' | 'duplicates' | 'ft-todo' | 'ft-keep' | 'ft-maybe' | 'ft-drop';

export interface RankInfo { computedAt?: string; nKeep?: number; nDrop?: number; auc?: number | null; scored?: number }
export type RankResult = ({ ready: true } & Required<Pick<RankInfo, 'computedAt' | 'nKeep' | 'nDrop' | 'scored'>> & { auc: number | null }) | { ready: false; reason: string; nKeep: number; nDrop: number };
export interface DupSide { id: number; title: string; year: number | null; doi: string | null; source: string | null; decision: Decision | null }
export interface DupPair { similarity: number; a: DupSide; b: DupSide; proposedBy?: 'claude'; reason?: string }
export interface ChartField { id: number; name: string; description: string; kind: 'text' | 'select'; options: string[]; position: number }
export interface ChartValue { value: string; evidence: string; source: 'human' | 'ai-draft' }
export interface ChartRow { id: number; title: string; authors: string; year: number | null; venue: string; doi: string | null; url: string; notes: string; pdfFileId: string | null; values: Record<number, ChartValue> }
export interface Chart { basis: string; total: number; fields: ChartField[]; rows: ChartRow[] }
export interface PrismaFlow {
  identification: { perDatabase: { database: string; retrieved: number }[]; identified: number; duplicatesRemoved: number };
  screening: { screened: number; excluded: number; excludedReasons: { reason: string; count: number }[]; pending: number; maybe: number; undecided: number };
  eligibility: { sought: number; assessed: number; excluded: number; excludedReasons: { reason: string; count: number }[]; pending: number };
  included: number;
}
export interface ChecklistItem { id: number; section: string; title: string; hint: string; manualDone: boolean; note: string; auto: { met: boolean; detail: string } | null; status: 'done' | 'todo' }
export interface Checklist { items: ChecklistItem[]; done: number; total: number }
export interface Methods { markdown: string; warnings: string[] }
export interface RecordQuery { list?: 'mine' | 'ai'; view: RecordView; tag?: string; q?: string; ai?: string; aiDisagrees?: boolean; source?: string; offset?: number; limit?: number; order?: string }

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
  return data as T;
}

const qs = (o: Record<string, string | number | boolean | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== '' && v !== false) p.set(k, v === true ? '1' : String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

export const reviewsApi = {
  list: () => req<ReviewSummary[]>('GET', '/reviews'),
  create: (title: string, protocol = '') => req<Review>('POST', '/reviews', { title, protocol }),
  get: (id: number) => req<Review>('GET', `/reviews/${id}`),
  update: (id: number, patch: Partial<Pick<Review, 'title' | 'protocol' | 'includeTerms' | 'excludeTerms' | 'allowAi' | 'projectId'>>) => req<Review>('PATCH', `/reviews/${id}`, patch),
  remove: (id: number) => req<{ deleted: number }>('DELETE', `/reviews/${id}`),

  addCriterion: (id: number, kind: CriterionKind, text: string) => req<Review>('POST', `/reviews/${id}/criteria`, { kind, text }),
  updateCriterion: (id: number, code: string, text: string) => req<Review>('PATCH', `/reviews/${id}/criteria/${code}`, { text }),
  removeCriterion: (id: number, code: string) => req<Review>('DELETE', `/reviews/${id}/criteria/${code}`),

  tags: (id: number) => req<ReviewTag[]>('GET', `/reviews/${id}/tags`),
  createTag: (id: number, name: string, color?: string) => req<ReviewTag>('POST', `/reviews/${id}/tags`, { name, color }),
  updateTag: (id: number, tagId: number, patch: { name?: string; color?: string | null }) => req<ReviewTag>('PATCH', `/reviews/${id}/tags/${tagId}`, patch),
  deleteTag: (id: number, tagId: number) => req<{ deleted: number }>('DELETE', `/reviews/${id}/tags/${tagId}`),

  searches: (id: number) => req<SearchRow[]>('GET', `/reviews/${id}/searches`),
  updateSearch: (id: number, searchId: number, patch: { queryText?: string; queryConfirmed?: boolean }) => req<SearchRow>('PATCH', `/reviews/${id}/searches/${searchId}`, patch),
  importFile: (id: number, p: { filename: string; text: string; database: string; method?: 'database' | 'other'; queryText?: string; queryConfirmed?: boolean }) =>
    req<{ searchId: number; rows: number; added: number; duplicates: { doi: number; title: number }; missingDoi: number; missingAbstract: number }>('POST', `/reviews/${id}/import`, p),
  stats: (id: number) => req<Stats>('GET', `/reviews/${id}/stats`),
  exportUrl: (id: number, view: RecordView | 'all', list: 'mine' | 'ai' = 'mine') => `/api/reviews/${id}/export.csv?view=${view}${list === 'ai' ? '&list=ai' : ''}`,

  records: (id: number, q: RecordQuery) =>
    req<{ total: number; offset: number; limit: number; records: ReviewRecord[] }>('GET', `/reviews/${id}/records${qs({ ...q })}`),
  record: (rid: number) => req<ReviewRecord>('GET', `/records/${rid}`),
  decide: (rid: number, decision: Decision | null, reason = '') => req<ReviewRecord>('PUT', `/records/${rid}/decision`, { decision, reason }),
  setNotes: (rid: number, notes: string) => req<{ id: number; notes: string }>('PUT', `/records/${rid}/notes`, { notes }),
  setTags: (rid: number, p: { add?: (string | number)[]; remove?: (string | number)[] }) => req<{ id: number; name: string; color: string | null }[]>('POST', `/records/${rid}/tags`, p),
  accept: (rid: number) => req<ReviewRecord>('POST', `/records/${rid}/accept-suggestion`),
  updateClaudeEntry: (rid: number, patch: { decision?: Decision | null; reason?: string; rationale?: string; notes?: string; addTags?: string[]; removeTags?: string[] }) => req<ReviewRecord>('PUT', `/records/${rid}/claude`, patch),
  clearClaudeEntry: (rid: number) => req<ReviewRecord>('DELETE', `/records/${rid}/claude`),
  unmerge: (rid: number) => req<ReviewRecord>('POST', `/records/${rid}/unmerge`),

  // full-text stage, PDF link
  decideFulltext: (rid: number, decision: Decision | null, reason = '') => req<ReviewRecord>('PUT', `/records/${rid}/fulltext`, { decision, reason }),
  setPdf: (rid: number, fileId: string | null) => req<{ id: number; pdfFileId: string | null }>('PUT', `/records/${rid}/pdf`, { fileId }),

  // priority ranking and duplicate review
  computeRanking: (id: number) => req<RankResult>('POST', `/reviews/${id}/rank`),
  duplicateCandidates: (id: number) => req<{ total: number; pairs: DupPair[] }>('GET', `/reviews/${id}/duplicate-candidates`),
  merge: (id: number, into: number, dup: number) => req<ReviewRecord>('POST', `/reviews/${id}/merge`, { into, dup }),
  dismissDuplicate: (id: number, a: number, b: number) => req<{ dismissed: number[] }>('POST', `/reviews/${id}/dismiss-duplicate`, { a, b }),

  // data charting
  chart: (id: number, offset = 0, limit = 100) => req<Chart>('GET', `/reviews/${id}/chart${qs({ offset, limit })}`),
  addField: (id: number, f: { name: string; description?: string; kind?: 'text' | 'select'; options?: string[] }) => req<ChartField[]>('POST', `/reviews/${id}/chart-fields`, f),
  updateField: (id: number, fid: number, f: { name?: string; description?: string; options?: string[] }) => req<ChartField[]>('PATCH', `/reviews/${id}/chart-fields/${fid}`, f),
  removeField: (id: number, fid: number) => req<ChartField[]>('DELETE', `/reviews/${id}/chart-fields/${fid}`),
  setChartValue: (rid: number, fid: number, value: string) => req<{ recordId: number; fieldId: number; value: string; source: 'human' }>('PUT', `/records/${rid}/chart/${fid}`, { value }),
  chartCsvUrl: (id: number) => `/api/reviews/${id}/chart.csv`,

  // reporting
  prisma: (id: number) => req<PrismaFlow>('GET', `/reviews/${id}/prisma`),
  prismaSvgUrl: (id: number, download = false) => `/api/reviews/${id}/prisma.svg${download ? '?download=1' : ''}`,
  checklist: (id: number) => req<Checklist>('GET', `/reviews/${id}/checklist`),
  setChecklistItem: (id: number, item: number, p: { done: boolean; note?: string }) => req<Checklist>('PUT', `/reviews/${id}/checklist/${item}`, p),
  methods: (id: number) => req<Methods>('GET', `/reviews/${id}/methods`),
};

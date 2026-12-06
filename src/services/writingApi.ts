/** Client for the paper writing planner REST API (server/writing/routes.js). */

export type Role = 'context' | 'definition' | 'claim' | 'evidence' | 'method' | 'result' | 'comparison' | 'counterpoint' | 'limitation' | 'transition' | 'summary';
export const ROLES: Role[] = ['context', 'definition', 'claim', 'evidence', 'method', 'result', 'comparison', 'counterpoint', 'limitation', 'transition', 'summary'];
export type Status = 'planned' | 'drafting' | 'done';
export type CiteKind = 'reading' | 'record' | 'zotero' | 'doi' | 'other';
export const FIGURE_KINDS = ['figure', 'diagram', 'table', 'chart', 'equation', 'other'] as const;
export type FigureKind = (typeof FIGURE_KINDS)[number];
/** A figure, diagram or table a section should contain. Claude plans them; you mark them made. */
export interface Figure { id: number; sectionId: number; position: number; kind: FigureKind; title: string; description: string; status: 'planned' | 'made' }

export interface Citation {
  id: number; kind: CiteKind; ref: string; label: string; supports: string; status: 'cited' | 'needed';
  unitId: number | null; sectionId: number | null; missing?: boolean;
  resolved?: { title: string; authors: string; year: number | null; doi: string | null } | null;
}
export interface Unit {
  id: number; sectionId: number; parentId: number | null; level: 'paragraph' | 'sentence'; position: number;
  role: Role | null; point: string; text: string; evidence: string; status: Status; citations: Citation[];
}
export interface Paragraph extends Unit { sentences: Unit[] }
export interface Section {
  id: number; parentId: number | null; position: number; title: string; purpose: string; guidance: string;
  wordTarget: number | null; status: Status; notes: string; citations: Citation[]; paragraphs: Paragraph[]; children: Section[];
  /** Multi-line outline of what to write (Claude plans, you edit). */
  plan: string;
  /** Your own prose for this section. Only this app writes it. */
  draft: string; draftWords: number;
  figures: Figure[];
}
export interface DocCounts {
  sections: number; paragraphs: number; sentences: number; neededCitations: number;
  figures: number; figuresMade: number; planned: number; drafted: number; words: number;
}
export interface DocSummary {
  id: number; title: string; projectId: string | null; reviewId: number | null; template: string; templateRef: string; paperType: string; venue: string;
  audience: string; thesis: string; wordTarget: number | null; citationStyle: string; createdAt: string; updatedAt: string;
  counts: DocCounts;
}
export interface Doc extends DocSummary { sections: Section[] }
/** wordExport: this template includes a Word file the paper can be exported into. */
export interface TemplateInfo { id: string; name: string; source: string; wordExport: boolean }
export interface Issue { severity: 'high' | 'medium' | 'low' | 'info'; where: string; message: string }
export interface Check { counts: DocCounts; neededCitations: number; issues: Issue[]; ready: boolean }
export type CitationInput = { kind?: CiteKind; ref?: string; label?: string; supports?: string; needed?: boolean };
export type Op = { op: string } & Record<string, unknown>;

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/writing${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
  return data as T;
}

const toBase64 = (bytes: Uint8Array) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

export const writingApi = {
  templates: () => req<TemplateInfo[]>('GET', '/templates'),
  importTemplate: async (file: File) => req<{ id: string; name: string; sections: number }>('POST', '/templates', { filename: file.name, base64: toBase64(new Uint8Array(await file.arrayBuffer())) }),
  docs: () => req<DocSummary[]>('GET', '/docs'),
  create: (p: { title: string; template?: string; thesis?: string; audience?: string; reviewId?: number | null }) => req<Doc>('POST', '/docs', p),
  get: (id: number) => req<Doc>('GET', `/docs/${id}`),
  remove: (id: number) => req<{ deleted: number }>('DELETE', `/docs/${id}`),
  edit: (id: number, ops: Op[]) => req<{ applied: number }>('POST', `/docs/${id}/edit`, { ops }),
  check: (id: number) => req<Check>('GET', `/docs/${id}/check`),
  /** Choose the Word template the paper exports into; null goes back to the plain default layout. */
  attachTemplate: (id: number, templateId: string | null) => req<Doc>('POST', `/docs/${id}/template`, { templateId }),
  exportUrl: (id: number, mode: 'plan' | 'draft') => `/api/writing/docs/${id}/export.md?mode=${mode}`,
  exportDocxUrl: (id: number) => `/api/writing/docs/${id}/export.docx`,
};

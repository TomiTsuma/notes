/**
 * Claude writes plans through MCP and only sees reading-list ids ("paper-mx6k2-ab12"), so it sometimes puts those ids
 * into the plan prose. Nobody can tell them apart, so show "Author Year (Title…)" instead. Only ids that exist on the
 * reading list are replaced, so ordinary text is never touched.
 */
export interface PaperLike { id: string; title: string; authors?: string; year?: number }

export function paperLabel(p: PaperLike): string {
  const first = (p.authors || '').split(/[,;]/)[0].trim();
  const title = p.title.length > 50 ? `${p.title.slice(0, 50).trimEnd()}…` : p.title;
  return `${first || 'n.a.'}${p.year ? ` ${p.year}` : ''} (${title})`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Replaces every known paper id in `text` (optionally wrapped in backticks) with its readable label. */
export function humanizePaperIds(text: string, papers: PaperLike[]): string {
  if (!text || !papers.length) return text;
  const byId = new Map(papers.map((p) => [p.id, p]));
  // Longest ids first so one id that is a prefix of another cannot win.
  const alt = [...byId.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join('|');
  return text.replace(new RegExp(`\`?(?<![\\w-])(${alt})(?![\\w-])\`?`, 'g'), (_m, id: string) => paperLabel(byId.get(id)!));
}

/**
 * Reads the heading structure of a Word template (.docx / .dotx) without any dependency:
 * a minimal zip reader (central directory + zlib) and a regex pass over word/document.xml.
 *
 * Result: { title, tree: [{ title, guidance, children }] }. Headings become sections; the other paragraphs under a
 * heading (the journal's grey guidance text, placeholder body text) become that section's guidance.
 * Legacy binary .doc / .dot files are not supported: save them as .docx / .dotx first.
 */
import zlib from 'node:zlib';

const MAX_UNCOMPRESSED = 30 * 1024 * 1024;

/** Returns the bytes of one file inside a zip buffer, or null. */
export function readZipEntry(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('This is not a Word file (.docx / .dotx).');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name !== wanted) continue;
    if (size > MAX_UNCOMPRESSED) throw new Error('The Word file is too large to read.');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + compSize);
    if (method === 0) return raw;
    if (method === 8) return zlib.inflateRawSync(raw, { maxOutputLength: MAX_UNCOMPRESSED });
    throw new Error('Unsupported compression in the Word file.');
  }
  return null;
}

const unxml = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');

const SKIP_STYLE = /table|reference|caption|biograph|keypoint|placement|alttext|header|footer|toc|author|affiliation|correspondence/i;
const PLACEHOLDER_HEADING = /^(sub)*section heading|^subsection heading|^sub-subsection heading/i;
const PLACEHOLDER_BODY = /^(body text\.?|text\.?)$/i;

export function parseDocxTemplate(buf) {
  const doc = readZipEntry(buf, 'word/document.xml');
  if (!doc) throw new Error('No document body found. Is this a .docx / .dotx file?');
  const stylesXml = readZipEntry(buf, 'word/styles.xml')?.toString('utf8') || '';

  // style id -> display name, so "Heading1" and a localised "Überschrift 1" both resolve through the built-in id
  const names = new Map();
  for (const m of stylesXml.matchAll(/<w:style\b[^>]*w:styleId="([^"]+)"[^>]*>[\s\S]*?<w:name w:val="([^"]+)"/g)) names.set(m[1], m[2]);
  const levelOf = (id, pXml) => {
    const name = names.get(id) || id || '';
    const m = /^heading\s*([1-9])$/i.exec(name) || /^heading\s*([1-9])$/i.exec(id || '');
    if (m) return Number(m[1]);
    const o = /<w:outlineLvl w:val="(\d)"/.exec(pXml);
    return o ? Number(o[1]) + 1 : 0;
  };

  const roots = [];
  const stack = []; // [{level, node}]
  let title = '';
  let current = null;
  const guide = new Map();
  for (const m of doc.toString('utf8').matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)) {
    const p = m[0];
    const style = /<w:pStyle w:val="([^"]+)"/.exec(p)?.[1] || '';
    const text = unxml([...p.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((t) => t[1]).join('')).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (/^title$/i.test(names.get(style) || style)) { title = title || text; continue; }
    const level = levelOf(style, p);
    if (level) {
      if (PLACEHOLDER_HEADING.test(text)) { current = null; continue; }
      const node = { title: text.slice(0, 200), guidance: '', children: [] };
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      (stack.length ? stack[stack.length - 1].node.children : roots).push(node);
      stack.push({ level, node });
      current = node;
      guide.set(node, []);
      continue;
    }
    if (!current || SKIP_STYLE.test(`${names.get(style) || ''} ${style}`) || PLACEHOLDER_BODY.test(text)) continue;
    guide.get(current).push(text.replace(/^TEMPLATE GUIDANCE \([^)]*\):\s*/i, ''));
  }
  for (const [node, lines] of guide) node.guidance = lines.join('\n').slice(0, 2000);
  if (!roots.length) throw new Error('No headings found in this template. Use the heading styles (Heading 1, Heading 2...) for the sections.');
  return { title, tree: roots };
}

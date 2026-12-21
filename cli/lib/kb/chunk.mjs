// Чанкер kb: markdown → куски по заголовкам # / ## / ###, большой кусок - по абзацам.
// Факт (файл в папке kb/) - frontmatter даёт kind и tags и в тело не идёт.
import { createHash } from 'node:crypto';
import { basename } from 'node:path';

export const MAX_CHUNK = 2048;
const FACT_KINDS = new Set(['fact', 'decision', 'report']);

// kind по пути от корня проекта; vault - файл вольта (ноты), а не репо.
export function kindOf(relPath, frontKind, { vault = false } = {}) {
  const p = relPath.replaceAll('\\', '/');
  if (/(^|\/)kb\//.test(p)) return FACT_KINDS.has(frontKind) ? frontKind : 'fact';
  if (/(^|\/)docs\/(superpowers\/)?(specs|plans)\/|^Log\//.test(p)) return 'history';
  // Ноты вольта `тема - план.md` (и с датой или номером) отработаны; `- head` и прочие - note.
  if (vault && / [-–—] (план|дизайн|разбор)( \d[\d.-]*)?\.md$/.test(p)) return 'history';
  if (/^docs\/adr\//.test(p)) return 'adr';
  if (/^(CLAUDE|AGENTS)\.md$/.test(p) || /^docs\/rules\//.test(p)) return 'rule';
  return vault ? 'note' : 'doc';
}

export function chunkId(project, relPath, headingPath, part = 0) {
  // # в заголовке экранирован: `## A#1` не совпадёт с частью 1 раздела `## A`.
  const key = `${project}:${relPath}#${headingPath.map((h) => h.replaceAll('#', '%23')).join('/')}${part ? `#${part}` : ''}`;
  return createHash('sha1').update(key).digest('hex').slice(0, 10);
}

// Простой frontmatter `key: value` / `key: [a, b]`: yaml-библиотеки у CLI нет.
export function parseFront(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { front: {}, rest: text };
  const front = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([\w-]+):\s*(.*?)\s*(#.*)?$/.exec(line);
    if (kv) front[kv[1]] = kv[2];
  }
  return { front, rest: text.slice(m[0].length) };
}

const tagsOf = (s) => (s ? s.replace(/^\[|\]$/g, '').split(',').map((t) => t.trim().replace(/^["']|["']$/g, '')).filter(Boolean) : []);

// Кусок больше MAX_CHUNK - по абзацам; абзац больше MAX_CHUNK режется по байтам строки.
function splitBody(body) {
  if (Buffer.byteLength(body) <= MAX_CHUNK) return [body];
  const parts = [];
  let cur = '';
  const push = () => { if (cur.trim()) parts.push(cur.trim()); cur = ''; };
  for (let para of body.split(/\n\s*\n/)) {
    while (Buffer.byteLength(para) > MAX_CHUNK) {
      push();
      let cut = MAX_CHUNK;
      while (Buffer.byteLength(para.slice(0, cut)) > MAX_CHUNK) cut = Math.floor(cut * 0.9);
      parts.push(para.slice(0, cut).trim());
      para = para.slice(cut);
    }
    if (cur && Buffer.byteLength(`${cur}\n\n${para}`) > MAX_CHUNK) push();
    cur = cur ? `${cur}\n\n${para}` : para;
  }
  push();
  return parts;
}

export function chunkMarkdown(text, relPath, project, { vault = false } = {}) {
  const { front, rest } = parseFront(text);
  const kind = kindOf(relPath, front.kind, { vault });
  const tags = tagsOf(front.tags);
  const sections = [];
  let path = [];
  let lines = [];
  let fence = false;
  const flush = () => { sections.push({ path, body: lines.join('\n').trim() }); lines = []; };
  for (const line of rest.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = fence ? null : /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!h) { lines.push(line); continue; }
    flush();
    path = [...path.slice(0, h[1].length - 1), h[2]];
    while (path.length < h[1].length) path.splice(path.length - 1, 0, ''); // ### без ## над ним
  }
  flush();
  const seen = new Map();
  const out = [];
  for (const s of sections) {
    if (!s.body) continue;
    const chain = s.path.filter(Boolean);
    const key = chain.join('/');
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    const idPath = n > 1 ? [...chain, `@${n}`] : chain;
    const heading = chain.length ? chain.join(' / ') : basename(relPath);
    const bodies = splitBody(s.body);
    bodies.forEach((body, i) => {
      const part = bodies.length > 1 ? i + 1 : 0;
      out.push({ id: chunkId(project, relPath, idPath, part), heading, body, kind, tags, part });
    });
  }
  return out;
}

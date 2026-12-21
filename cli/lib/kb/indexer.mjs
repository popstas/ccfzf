// Ленивый индексатор kb: stat → mtime совпал - мимо; иначе sha1 → совпал - только mtime; иначе куски заново.
// Факты docs/kb/ живых worktree проекта индексируются тем же relPath (основная копия главнее).
import { createHash } from 'node:crypto';
import { globSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { chunkMarkdown } from './chunk.mjs';
import { liveWorktrees, sourcesOf } from './projects.mjs';
import { dropFile, fileState, replaceFile, touchFile } from './store.mjs';

const utf8 = new TextDecoder('utf-8', { fatal: true });
const stderrWarn = (w) => process.stderr.write(`claude-wt: kb: ${w}\n`);

function sourcesWithWorktrees(project, home) {
  const out = new Map(sourcesOf(project, { home }).map((s) => [s.relPath, s]));
  for (const wt of liveWorktrees(project.cwd)) {
    for (const f of globSync('docs/kb/*.md', { cwd: wt })) {
      if (!out.has(f)) out.set(f, { absPath: join(wt, f), relPath: f, vault: false });
    }
  }
  return [...out.values()];
}

// Текст или null с причиной в warn: бинарь, не UTF-8.
function textOf(buf, absPath, warn) {
  if (buf.includes(0)) { warn(`skip ${absPath}: binary`); return null; }
  try { return utf8.decode(buf); } catch { warn(`skip ${absPath}: not UTF-8`); return null; }
}

export function syncProjects(db, projects, { rebuild = false, home = process.env.HOME, warn = stderrWarn } = {}) {
  const t0 = Date.now();
  let scanned = 0;
  let changed = 0;
  let dropped = 0;
  for (const p of projects) {
    const state = fileState(db, p.name);
    const seen = new Set();
    for (const s of sourcesWithWorktrees(p, home)) {
      let st;
      try { st = statSync(s.absPath); } catch (e) { warn(`skip ${s.absPath}: ${e.code || e.message}`); continue; }
      if (!st.isFile()) continue;
      scanned++;
      seen.add(s.relPath);
      const mtime = Math.floor(st.mtimeMs);
      const prev = state.get(s.relPath);
      const same = !rebuild && prev?.absPath === s.absPath;
      if (same && prev.mtime === mtime) continue;
      let buf;
      try { buf = readFileSync(s.absPath); } catch (e) { warn(`skip ${s.absPath}: ${e.code || e.message}`); continue; }
      const hash = createHash('sha1').update(buf).digest('hex');
      if (same && prev.hash === hash) { touchFile(db, p.name, s.relPath, mtime); continue; }
      // Нечитаемый файл - запись без кусков: старые куски уходят, предупреждение - раз на mtime.
      const text = textOf(buf, s.absPath, warn);
      try {
        replaceFile(db, { project: p.name, grp: p.grp, relPath: s.relPath, absPath: s.absPath, mtime, hash },
          text === null ? [] : chunkMarkdown(text, s.relPath, p.name, { vault: s.vault }));
        if (text !== null) changed++;
      } catch (e) {
        warn(`skip ${s.absPath}: ${e.message}`); // один файл не валит индекс группы
      }
    }
    for (const relPath of state.keys()) {
      if (!seen.has(relPath)) { dropFile(db, p.name, relPath); dropped++; }
    }
  }
  return { scanned, changed, dropped, ms: Date.now() - t0 };
}

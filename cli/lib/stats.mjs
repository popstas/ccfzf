// Журнал запусков детей (~/.ccfzf/stats/spawn-models.jsonl) и сводка по нему: пишет session spawn и бэкфилл,
// читает claude-wt stats models. Спека: docs/superpowers/specs/2026-12-04-model-stats-design.md.
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export const statsFile = (home) => join(home, '.ccfzf', 'stats', 'spawn-models.jsonl');

function firstLine(path) {
  try { return readFileSync(path, 'utf8').split('\n')[0].trim(); } catch { return null; }
}

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

// Ближайший запомненный worktree, внутри которого лежит cwd (как _wt_recall в ccfzf).
function recalled(cwd, recall) {
  let best = '';
  for (const root of Object.keys(recall ?? {})) {
    if ((cwd === root || cwd.startsWith(`${root}/`)) && root.length > best.length) best = root;
  }
  return best ? recall[best].main : undefined;
}

// Проект запуска: basename основного репо. Тот же алгоритм, что _worktree_at() / worktree_of() в ccfzf
// (тесты tests/test_worktree_owner.py): от cwd вверх до первого .git. Каталог .git - обычный клон;
// файл с gitdir: - worktree или подмодуль, различает их commondir в gitdir: у worktree он указывает на
// общий .git основного репо, основной репо - его родитель; общий каталог с другим именем - голый репо.
// Gitdir пропал (git worktree prune) - память пикера worktrees.json (recall), если её дали.
// Отличия от пикера: каталог .git без HEAD пропускается; у обычного клона и подмодуля проект - корень репо, а не сам cwd.
export function projectOf(cwd, { recall } = {}) {
  const start = resolve(cwd);
  if (!isDir(start)) {
    const main = recalled(start, recall);
    return basename(main ?? start);
  }
  for (let d = start; ; d = dirname(d)) {
    const dotgit = join(d, '.git');
    // Каталог .git без HEAD - не репо (git идёт выше; на pc-virt лежит пустой /.git).
    if (isDir(dotgit)) {
      if (isFile(join(dotgit, 'HEAD'))) return basename(d) || basename(start);
      if (dirname(d) === d) return basename(start);
      continue;
    }
    if (isFile(dotgit)) {
      const line = firstLine(dotgit) ?? '';
      if (!line.startsWith('gitdir:')) return basename(d);
      const gitdir = resolve(d, line.slice('gitdir:'.length).trim());
      if (!isDir(gitdir)) return basename(recalled(start, recall) ?? d);
      const common = firstLine(join(gitdir, 'commondir'));
      if (!common) return basename(d);
      const shared = resolve(gitdir, common);
      if (basename(shared) !== '.git') return basename(d);
      return basename(dirname(shared));
    }
    if (dirname(d) === d) return basename(start);
  }
}

// codex важнее имени: coord на codex не открывают, но если откроют - это codex.
export function roleOf({ name, agent }) {
  if (agent) return 'codex';
  if (typeof name === 'string' && name.startsWith('co-')) return 'coord';
  return 'executor';
}

export function statLine({ at, ok, sessionId, name, headId, project, cwd, agent, model, noAdvisor, effort, fork }) {
  return {
    at,
    ok,
    sessionId,
    name,
    headId,
    project: project ?? projectOf(cwd),
    cwd,
    role: roleOf({ name, agent }),
    model: model ?? null,
    noAdvisor: Boolean(noAdvisor),
    effort: effort ?? null,
    fork: Boolean(fork),
  };
}

// Одна запись O_APPEND на строку: строки параллельных spawn не перемешиваются. Не бросает:
// ребёнок уже открыт, и сбой журнала не должен превратить успех в отказ (и повторный spawn).
export function appendStat(home, line) {
  const file = statsFile(home);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    return undefined;
  } catch (e) {
    return `spawn-models journal not written (${file}): ${e.code ?? e.message}`;
  }
}

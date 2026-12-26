// claude-wt why ФАЙЛ:СТРОКА: git blame → смерженный PR → сессия из prs.jsonl → промпт из её транскрипта.
// Только чтение. Цепочка может оборваться на любом звене: печатается найденное и причина, без догадок.
// Правила — docs/claude-wt.md, раздел "why".
import { execFileSync } from 'node:child_process';
import { createReadStream, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { EXIT } from '../out.mjs';
import { readTree } from '../decisions.mjs';
import { ghRunner } from '../gh-pr.mjs';
import { transcriptIndex } from '../outcomes.mjs';
import { INTRO } from '../outcomes-history.mjs';
import { prsFile, readPrs } from '../outcomes-log.mjs';
import { repoFromUrl } from '../review-log.mjs';

const USAGE = 'usage: why <file>:<line> [--json]';
const MIN_NEEDLE = 8;
const TEXT_MAX = 600;
const PEOPLE = new Set(['human', 'peer']);

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
const short = (sha) => sha.slice(0, 7);

// Коммит и имя файла в нём для строки рабочей копии; null - строка не закоммичена.
function blame(dir, name, n) {
  try { git(dir, 'ls-files', '--error-unmatch', '--', name); } catch { return null; }
  const out = git(dir, '-c', 'core.quotePath=false', 'blame', '--porcelain', '-L', `${n},${n}`, '--', name);
  const sha = out.slice(0, out.indexOf(' '));
  if (/^0+$/.test(sha)) return null;
  const header = (key) => new RegExp(`^${key} (.*)$`, 'm').exec(out)?.[1] ?? '';
  const at = Number(header('committer-time'));
  return { sha, at, file: header('filename'), date: new Date(at * 1000).toISOString(), subject: header('summary') };
}

// Текст промпта из записи транскрипта или null. Письмо посреди хода пишется не type:user, а вложением queued_command.
function promptOf(r) {
  const queued = r.type === 'attachment' && r.attachment?.type === 'queued_command';
  if (!queued && r.type !== 'user') return null;
  const kind = (queued ? r.attachment.origin : r.origin)?.kind;
  if (!PEOPLE.has(kind)) return null;
  const c = queued ? r.attachment.prompt : r.message?.content;
  let text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '';
  if (kind === 'peer') text = /<cross-session-message[^>]*>([\s\S]*?)<\/cross-session-message>/.exec(text)?.[1] ?? text;
  text = text.trim();
  // Команда: с аргументами это задача («/snoozed-task <текст>»), без них (/compact) - нет.
  if (/^<command-(message|name)>/.test(text)) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1].trim();
    const name = /<command-name>\/?([\s\S]*?)<\/command-name>/.exec(text)?.[1];
    return args ? `/${name} ${args}` : null;
  }
  if (!text || text === '.' || text.includes('<agent-message') || text.startsWith(INTRO)) return null;
  return text;
}

// Правка строки: вызов инструмента со строкой в input, который называет файл. old_string - то, что заменяли.
// shortcut: команда Bash, только читающая строку (grep по тому же файлу), тоже сойдёт за правку; разбирать shell,
// когда это даст неверный промпт.
function editsLine(r, needle, name) {
  if (r.type !== 'assistant' || !Array.isArray(r.message?.content)) return false;
  return r.message.content.some((b) => {
    if (b?.type !== 'tool_use') return false;
    const { file_path: path, command } = b.input ?? {};
    const named = typeof path === 'string' ? basename(path) === name : typeof command === 'string' && command.includes(name);
    return named && Object.entries(b.input).some(([k, v]) => k !== 'old_string' && typeof v === 'string' && v.includes(needle));
  });
}

// Строки только по \n: readline режет ещё и по U+2028/U+2029, а JSON.stringify их не экранирует.
// Куски длинной строки копятся массивом и склеиваются один раз.
async function* linesOf(file) {
  let parts = [];
  for await (const chunk of createReadStream(file, 'utf8')) {
    let from = 0;
    for (let i = chunk.indexOf('\n'); i >= 0; i = chunk.indexOf('\n', from)) {
      parts.push(chunk.slice(from, i));
      yield parts.join('');
      parts = [];
      from = i + 1;
    }
    parts.push(chunk.slice(from));
  }
  yield parts.join('');
}

// Транскрипты бывают в сотни мегабайт: построчно, разбираются только нужные записи.
async function eachRecord(file, visit) {
  for await (const line of linesOf(file)) {
    if (!/"type":"(user|queued_command|custom-title)"|"tool_use"/.test(line)) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    visit(r);
  }
}

const subagents = (file) => {
  const dir = join(file.slice(0, -'.jsonl'.length), 'subagents');
  try { return readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.jsonl')).map((f) => join(dir, f)); } catch { return []; }
};

// { title, task, prompt, found }: задание - первый промпт сессии, prompt - последний перед последней правкой
// строки до коммита (своей или субагента). needle = null - правку не искать.
async function readSession(file, { needle, name, commitAt }) {
  const prompts = [];
  let title = null;
  let edit = null;
  // Секунды: у committer-time нет долей, правка и коммит одной командой Bash попадают в одну секунду.
  const see = (r) => {
    const t = Date.parse(r.timestamp);
    if (needle && Math.floor(t / 1000) <= commitAt && !(edit >= t) && editsLine(r, needle, name)) edit = t;
  };
  await eachRecord(file, (r) => {
    if (r.type === 'custom-title') { title = r.customTitle || title; return; }
    const text = promptOf(r);
    if (text) prompts.push({ t: Date.parse(r.timestamp), text });
    else see(r);
  });
  for (const sub of subagents(file)) await eachRecord(sub, see);
  return {
    title,
    task: prompts[0]?.text ?? null,
    prompt: edit === null ? null : prompts.findLast((p) => p.t <= edit)?.text ?? null,
    found: edit !== null,
  };
}

const cut = (s) => (s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX)}…` : s);

function render({ file, line, content, commit, pr, session, task, prompt, reason }) {
  const out = [`${file}:${line}  ${content.trim()}`];
  if (commit) out.push(`commit ${short(commit.sha)} ${commit.date.slice(0, 10)} ${commit.subject}`);
  if (pr) out.push(`PR #${pr.number} ${pr.title} ${pr.url}`);
  if (session) out.push(`session ${session.name ?? '?'} (${session.id}), head ${session.headId ?? 'none'}`);
  if (task) out.push('', `task: ${cut(task)}`);
  if (prompt && prompt !== task) out.push('', `prompt: ${cut(prompt)}`);
  out.push('', reason ?? `claude --resume ${session.id}`);
  return out.join('\n');
}

export default async function why(args, opts, env = process.env) {
  const m = args.length === 1 && /^(.+):([1-9]\d*)$/.exec(args[0]);
  if (!m) return { code: EXIT.REFUSED, error: USAGE };
  const path = resolve(m[1]);
  const line = Number(m[2]);
  let lines;
  try {
    if (!statSync(path).isFile()) return { code: EXIT.NOT_FOUND, error: `not a file: ${m[1]}` };
    lines = readFileSync(path, 'utf8').split('\n');
  } catch { return { code: EXIT.NOT_FOUND, error: `no such file: ${m[1]}` }; }
  if (lines.at(-1) === '') lines.pop();
  if (line > lines.length) return { code: EXIT.NOT_FOUND, error: `${m[1]} has ${lines.length} lines, no line ${line}` };

  const dir = dirname(path);
  let prefix;
  let commit;
  try {
    prefix = git(dir, 'rev-parse', '--show-prefix').trim();
    commit = blame(dir, basename(path), line);
  } catch (e) { return { code: EXIT.REFUSED, error: `git: ${String(e.stderr || e.message).trim().split('\n')[0]}` }; }

  const out = {
    code: EXIT.OK, file: `${prefix}${basename(path)}`, line, content: lines[line - 1].replace(/\r$/, ''),
    commit: commit && { sha: commit.sha, date: commit.date, subject: commit.subject },
    pr: null, session: null, task: null, prompt: null, break: null, reason: null,
  };
  const done = (brk, reason) => {
    Object.assign(out, { break: brk, reason });
    return { ...out, text: render(out) };
  };
  if (!commit) return done('uncommitted', 'the line is not committed yet');

  let origin = null;
  try { origin = git(dir, 'remote', 'get-url', 'origin').trim(); } catch { /* без origin PR искать негде */ }
  const repo = /(^|[@/.])github\.com[:/]/.test(origin ?? '') ? repoFromUrl(origin) : null;
  if (!repo) return done('no-pr', `origin is not a GitHub repository: ${origin ?? 'no origin'}`);

  // Один повтор: api.github.com отвечает не всегда.
  let res;
  let pulls;
  for (let i = 0; i < 2 && !Array.isArray(pulls); i++) {
    res = await ghRunner(env)(['api', `repos/${repo}/commits/${commit.sha}/pulls`]);
    try { pulls = res.ok ? JSON.parse(res.stdout) : null; } catch { pulls = null; }
  }
  if (!res.ok) return done('gh', res.error);
  if (!Array.isArray(pulls)) return done('gh', 'gh api gave no list of PRs');
  const pr = pulls.filter((p) => p.merged_at).sort((a, b) => a.merged_at.localeCompare(b.merged_at))[0];
  if (!pr) return done('no-pr', `no merged PR for commit ${short(commit.sha)} in ${repo}`);
  out.pr = { number: pr.number, title: pr.title, url: pr.html_url };

  const journal = prsFile(env);
  const row = readPrs(journal).rows.find((r) => r.repo?.toLowerCase() === repo.toLowerCase() && r.number === pr.number);
  if (!row) return done('no-session', `PR #${pr.number} of ${repo} is not in ${journal || 'the PR journal (off)'}`);
  const id = row.sessionId;
  const tree = readTree(env);
  out.session = { id, name: tree.nameOf(id), headId: row.headId ?? tree.headOf(id), agent: tree.records.get(id)?.agent ?? 'claude' };

  const transcript = transcriptIndex(join(env.HOME || homedir(), '.claude', 'projects')).get(id);
  if (!transcript) return done('no-transcript', `no Claude Code transcript of session ${id} (codex and agy are not searched)`);
  const needle = out.content.trim();
  const found = await readSession(transcript, { needle: needle.length < MIN_NEEDLE ? null : needle, name: basename(commit.file), commitAt: commit.at });
  out.session.name ??= found.title;
  Object.assign(out, { task: found.task, prompt: found.prompt });
  if (needle.length < MIN_NEEDLE) return done('edit', `the line is shorter than ${MIN_NEEDLE} characters, its edit is not searched`);
  if (!found.found) return done('edit', 'no edit with this line in the session transcript');
  return done(null, null);
}

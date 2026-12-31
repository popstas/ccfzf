// История журналов prs.jsonl и messages.jsonl по транскриптам Claude Code (~/.claude/projects/*/<id>.jsonl):
// вызовы `gh pr create` с подтверждённой ссылкой на PR и успешные SendMessage между head и его ребёнком.
// Пишет cli/scripts/outcomes-backfill.mjs; живые строки - хук hooks/outcomes.py. Ключи строк те же, что у хука:
// PR - url, письмо - sessionId + toolUseId, поэтому живая строка и строка истории схлопываются на чтении.
// Дизайн: docs/superpowers/specs/2026-12-06-efficiency-metrics-design.md, часть 3.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { groupBy } from './report-table.mjs';
import { projectOf } from './stats.mjs';

export const INTRO = 'Ты дочерняя сессия head-сессии';
export const FORK_INTRO = 'Ты НЕ head. Ты дочерняя сессия-форк';
// Вступление spawn называет head по имени и sessionId: «head-сессии "co-x" (sessionId <uuid>)».
const INTRO_HEAD = /head-сессии\s+"([^"]+)"\s+\(sessionId\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/i;
const CROSS = /<cross-session-message\s+([^>]*)>/g;
const ATTR = /([\w-]+)="([^"]*)"/g;
const SID_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
export const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)\/?$/;
const PR_URL_ANY = /https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+/g;
const GH_CREATE = /(?:^|[\s;&|(])gh\s+pr\s+create(?=\s|$)/g;
// Грубый фильтр строки транскрипта (JSON): пробелы между словами любые, как у хука.
const GH_CREATE_LOOSE = /gh(?:\s|\\[tn])+pr(?:\s|\\[tn])+create/;

const str = (v) => (typeof v === 'string' && v ? v : null);

// Начало текста письма без пробельной разницы: по нему письмо отправителя находится среди полученных адресатом.
export const brief = (t) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n');
}

// Адрес SendMessage: сокет `uds:.../<pid>.sock` или имя (хвост ` [ref]` отрезается) - как parse_address в
// hooks/decisions.py.
export function parseAddress(to) {
  if (typeof to !== 'string' || !to.trim()) return null;
  const t = to.trim();
  if (t.startsWith('uds:')) return { socket: t.split('/').pop() };
  return { name: t.replace(/\s+\[[^\]]*\]$/, '') };
}

// PR, который подтверждает результат `gh pr create`. Первый признак - структурный `gitOperation.pr` с
// `action: created` (Claude Code кладёт его в результат Bash); без него - stdout: последняя непустая строка -
// ссылка на PR, и других ссылок на PR в выводе нет. Команда - ровно один `gh pr create` (составные `cd x && gh pr
// create ...` можно). «already exists» - это чужой существующий PR, не созданный: ничего.
// Текст команды без тел heredoc и строк в кавычках: «gh pr create» в теле PR - не вторая команда. Тот же разбор,
// что shell_code в hooks/outcomes.py.
export function shellCode(command) {
  let cmd = command;
  const doc = /<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n/g;
  for (let m = doc.exec(cmd); m; m = doc.exec(cmd)) {
    const start = m.index + m[0].length;
    const end = new RegExp(`^[ \\t]*${m[2]}[ \\t]*$`, 'm').exec(cmd.slice(start));
    cmd = cmd.slice(0, start) + (end ? cmd.slice(start + end.index) : '');
    doc.lastIndex = start;
  }
  let out = '';
  let q = null;
  let esc = false;
  // Комментарий - «#» в начале слова: в нём и команда не считается, и апостроф не открывает строку.
  let comment = false;
  let prev = '\n';
  for (const ch of cmd) {
    comment = ch !== '\n' && (comment || (q === null && ch === '#' && ' \t\n;&|'.includes(prev)));
    prev = ch;
    if (comment) {
      out += ' ';
    } else if (q === null) {
      if (ch === "'" || ch === '"') { q = ch; out += ' '; } else out += ch;
    } else if (q === "'") {
      if (ch === "'") q = null;
      out += ' ';
    } else {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') q = null;
      out += ' ';
    }
  }
  return out;
}

export function prFromBash(command, result) {
  if (typeof command !== 'string' || !result || typeof result !== 'object') return null;
  if ((shellCode(command).match(GH_CREATE) ?? []).length !== 1) return null;
  if (result.interrupted === true) return null;
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  if (/already exists/i.test(stdout) || /already exists/i.test(stderr)) return null;
  const op = result.gitOperation?.pr;
  let url = null;
  if (op && op.action === 'created' && typeof op.url === 'string' && PR_URL.test(op.url)) url = op.url;
  if (!url) {
    const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    const last = lines.at(-1) ?? '';
    if (!PR_URL.test(last) || (stdout.match(PR_URL_ANY) ?? []).length !== 1) return null;
    url = last;
  }
  url = url.replace(/\/$/, '');
  const m = PR_URL.exec(url);
  const head = /(?:^|\s)(?:--head|-H)[\s=]+["']?([^\s"']+)/.exec(command)?.[1] ?? null;
  return { url, repo: m[1], number: Number(m[2]), head };
}

// Разбор одного транскрипта. События до последнего вступления форка - копия чужой истории, не берутся;
// записи субагентов (isSidechain, agentId) - тоже. Отдаёт письма (успешные SendMessage с текстом), созданные PR,
// полученные письма (`from`, `from-name`) и вступления spawn (имя и id head).
export function scanTranscript(raw) {
  const recs = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const want = line.includes('"SendMessage"') || GH_CREATE_LOOSE.test(line) || line.includes('cross-session-message')
      || line.includes('"tool_use_id"') || line.includes(INTRO) || line.includes(FORK_INTRO);
    if (!want) continue;
    try { recs.push(JSON.parse(line)); } catch { /* оборванная строка */ }
  }
  let anchor = -1;
  recs.forEach((r, i) => {
    if (r.type === 'user' && textOf(r.message?.content).startsWith(FORK_INTRO)) anchor = i;
  });
  const uses = new Map();
  const sends = [];
  const prs = [];
  const received = [];
  const intros = [];
  for (const r of recs.slice(anchor + 1)) {
    if (r.isSidechain || r.agentId) continue;
    const at = str(r.timestamp);
    const content = r.message?.content;
    if (r.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type !== 'tool_use' || typeof b.id !== 'string') continue;
        if (b.name === 'SendMessage' || (b.name === 'Bash' && typeof b.input?.command === 'string' && GH_CREATE_LOOSE.test(b.input.command))) {
          uses.set(b.id, { name: b.name, input: b.input ?? {}, cwd: str(r.cwd), gitBranch: str(r.gitBranch) });
        }
      }
      continue;
    }
    let text = '';
    if (r.type === 'user') {
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b?.type !== 'tool_result' || !uses.has(b.tool_use_id)) continue;
          const use = uses.get(b.tool_use_id);
          uses.delete(b.tool_use_id);
          if (b.is_error === true) continue;
          const res = r.toolUseResult;
          if (use.name === 'SendMessage') {
            const message = use.input.message;
            if (res?.success !== true || typeof message !== 'string' || !message.trim()) continue;
            sends.push({ toolUseId: b.tool_use_id, at, to: use.input.to, message });
          } else {
            const pr = prFromBash(use.input.command, res);
            if (pr) prs.push({ ...pr, toolUseId: b.tool_use_id, at, cwd: use.cwd, gitBranch: use.gitBranch });
          }
        }
      }
      text = textOf(content);
    } else if (r.type === 'attachment' && typeof r.attachment?.prompt === 'string') {
      text = r.attachment.prompt;
    }
    if (!text) continue;
    if (r.type === 'user' && text.startsWith(INTRO)) {
      const m = INTRO_HEAD.exec(text);
      if (m) intros.push({ at, headName: m[1], headId: m[2].toLowerCase() });
    }
    if (text.includes('<cross-session-message')) {
      for (const m of text.matchAll(CROSS)) {
        const attrs = Object.fromEntries([...m[1].matchAll(ATTR)].map((a) => [a[1], a[2]]));
        const body = brief(text.slice(m.index + m[0].length).split('</cross-session-message>')[0]);
        if (attrs.from) received.push({ at, from: attrs.from, fromName: attrs['from-name'] ?? null, body });
      }
    }
  }
  return { sends, prs, received, intros };
}

// Транскрипты сессий: { sessionId, file, mtimeMs } по каталогам проектов, без subagents/ (они глубже).
export function listTranscripts(projectsDir, { sinceMs = 0 } = {}) {
  const out = [];
  let dirs = [];
  try { dirs = readdirSync(projectsDir); } catch { return out; }
  for (const d of dirs) {
    let names = [];
    try { names = readdirSync(join(projectsDir, d)); } catch { continue; }
    for (const n of names) {
      const m = SID_FILE.exec(n);
      if (!m) continue;
      const file = join(projectsDir, d, n);
      let st;
      try { st = statSync(file); } catch { continue; }
      if (!st.isFile() || st.mtimeMs < sinceMs) continue;
      out.push({ sessionId: m[1].toLowerCase(), file, mtimeMs: st.mtimeMs });
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

// Есть ли в письмах пронумерованные вопросы - тем же choices.questions, что у хука (decisions.py up): один
// запуск python на все письма. Нет python - все false и предупреждение.
const HOOKS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'hooks');
export function questionsFlags(messages, { python = 'python3' } = {}) {
  if (!messages.length) return { flags: [] };
  const code = 'import sys, json\nsys.path.insert(0, sys.argv[1])\nimport choices\n'
    + 'for line in sys.stdin:\n    print("1" if choices.questions(json.loads(line)) else "0")\n';
  try {
    const out = execFileSync(python, ['-I', '-c', code, HOOKS], {
      input: messages.map((m) => `${JSON.stringify(m)}\n`).join(''), encoding: 'utf8', maxBuffer: 1 << 24, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const flags = out.split('\n').filter(Boolean).map((x) => x === '1');
    if (flags.length !== messages.length) return { flags: null, warning: 'choices.py gave a short answer: questions unknown, up letters not written (run again)' };
    return { flags };
  } catch (e) {
    return { flags: null, warning: `choices.py failed (${e.code ?? e.message}): questions unknown, up letters not written (run again)` };
  }
}

const sec = (v) => (typeof v === 'number' && Number.isFinite(v) ? (v > 1e12 ? v / 1000 : v) : null);

// Имена сессий дерева: запись ребёнка, метка head, поле `head` записей её детей (имя head при spawn) и вступления
// spawn её детей. Head переименовывают, поэтому имён у сессии бывает несколько.
export function namesOf({ children, heads, intros }) {
  const names = new Map();
  const add = (id, n) => {
    if (!id || typeof n !== 'string' || !n) return;
    if (!names.has(id)) names.set(id, new Set());
    names.get(id).add(n);
  };
  for (const c of children) {
    add(c.sessionId, c.name);
    if (c.headId) add(c.headId, c.head);
  }
  for (const h of heads) add(h.sessionId, h.name);
  for (const i of intros) add(i.headId, i.headName);
  return names;
}

// Пара head ↔ ребёнок для письма отправителя S: up - адресат его head по записи ребёнка, down - ровно один его
// ребёнок, созданный до письма. Имена сессии расширяются псевдонимами из писем, пришедших самому S: если с сокета
// приходило письмо под известным именем, другие имена с того же сокета - та же сессия (head переименовали).
// Сокет `uds:` адресата - это имя последнего письма с него до отправки (pid переиспользуются, поэтому карта
// сокетов - только своя, внутри транскрипта S). Отдаёт { dir, toId } | { unresolved: причина } | null (не пара).
export function resolveSend(send, { sender, received, byId, kidsOf, names, known = new Map() }) {
  const addr = parseAddress(send.to);
  if (!addr) return null;
  const sock = (m) => m.from.split('/').pop();
  // known: id сессии → сокеты, с которых S получал её письма (найдены по тексту письма, см. linkReplies).
  const mine = known.get(sender) ?? new Map();
  let name = addr.name;
  if (addr.socket) {
    // Сокет за одной сессией - она; за несколькими (pid переиспользован) - решает последнее письмо с него до
    // отправки, ниже: у known нет времени.
    const owners = [...mine].filter(([, socks]) => socks.has(addr.socket)).map(([id]) => id);
    if (owners.length === 1) {
      const id = owners[0];
      if (id === byId.get(sender)?.headId) return { dir: 'up', toId: id };
      // Сокет мог стать известен по письму позже: ребёнок, созданный после отправки, - не адресат.
      const at = send.at ? Date.parse(send.at) / 1000 : Infinity;
      const kid = (kidsOf.get(sender) ?? []).find((c) => c.sessionId === id && (sec(c.createdAt) == null || sec(c.createdAt) <= at + 60));
      if (kid) return { dir: 'down', toId: id };
    }
    const hits = received.filter((m) => sock(m) === addr.socket && m.fromName && (!send.at || !m.at || m.at <= send.at));
    if (!hits.length) return { unresolved: 'socket' };
    name = hits.at(-1).fromName;
  }
  const aliases = (id) => {
    const base = names.get(id) ?? new Set();
    const socks = new Set([...received.filter((m) => m.fromName && base.has(m.fromName)).map(sock), ...(mine.get(id) ?? [])]);
    const out = new Set(base);
    for (const m of received) if (m.fromName && socks.has(sock(m))) out.add(m.fromName);
    return out;
  };
  const head = byId.get(sender)?.headId;
  if (head && (name === head || aliases(head).has(name))) return { dir: 'up', toId: head };
  const atSec = send.at ? Date.parse(send.at) / 1000 : Infinity;
  const kids = (kidsOf.get(sender) ?? []).filter((c) => (sec(c.createdAt) == null || sec(c.createdAt) <= atSec + 60)
    && (name === c.sessionId || aliases(c.sessionId).has(name)));
  if (kids.length === 1) return { dir: 'down', toId: kids[0].sessionId };
  if (kids.length > 1) return { unresolved: 'ambiguous' };
  return null;
}

// Письмо, которое отправитель S адресовал сессии T, приходит к T как <cross-session-message> с тем же текстом:
// найденное по тексту полученное письмо говорит, с какого сокета и под каким именем T получала письма S. Так
// связываются переименованные head (ребёнок ни разу не видел прежнего имени) и ответы на `uds:` адрес.
// known: адресат → (отправитель → его сокеты в транскрипте адресата).
export function linkReplies(resolved, scanOf, known = new Map()) {
  for (const { from, to, message, at } of resolved) {
    const scan = scanOf.get(to);
    const b = brief(message);
    if (!scan || b.length < 12) continue;
    // Одинаковые тексты («готов, cwd ...») шлют многие дети: связь - только если все совпадения с одного сокета
    // и пришли не раньше отправки.
    const socks = new Set();
    const t = at ? Date.parse(at) - 5000 : -Infinity;
    for (const m of scan.received) {
      if (!m.body || !(m.body.startsWith(b) || b.startsWith(m.body))) continue;
      if (m.at && Date.parse(m.at) < t) continue;
      socks.add(m.from.split('/').pop());
    }
    if (socks.size !== 1) continue;
    if (!known.has(to)) known.set(to, new Map());
    const map = known.get(to);
    if (!map.has(from)) map.set(from, new Set());
    map.get(from).add([...socks][0]);
  }
  return known;
}

const isMissingDir = (p) => { try { return !statSync(p).isDirectory(); } catch { return true; } };

// Проект строки PR: основной репо cwd (worktree - по worktrees.json, если его каталога уже нет); каталога нет и
// пикер его не помнит - имя репо из ссылки на PR.
export function prProject(cwd, repo, recall) {
  if (!cwd) return repo ? repo.split('/')[1] : null;
  if (isMissingDir(cwd)) {
    const known = Object.keys(recall ?? {}).some((root) => cwd === root || cwd.startsWith(`${root}/`));
    if (!known) return repo ? repo.split('/')[1] : projectOf(cwd);
  }
  return projectOf(cwd, { recall });
}

// История за период: { prs, messages, counts }. Строки в формате хука, с `backfill: true`, `source: backfill`.
export function buildHistory({ transcripts, children, heads, recall = {}, sinceMs = 0, python }) {
  const byId = new Map(children.map((c) => [c.sessionId, c]));
  const kidsOf = new Map(groupBy(children.filter((c) => c.headId), (c) => c.headId));
  const headIds = new Set(heads.map((h) => h.sessionId));
  const scans = [];
  for (const t of transcripts) {
    let raw;
    try { raw = readFileSync(t.file, 'utf8'); } catch { continue; }
    scans.push({ sessionId: t.sessionId, ...scanTranscript(raw) });
  }
  const names = namesOf({ children, heads, intros: scans.flatMap((s) => s.intros) });
  const inPeriod = (at) => at && Date.parse(at) >= sinceMs;
  // Два прохода: письма, разрешённые по именам, дают сокеты отправителей в транскриптах адресатов (linkReplies),
  // второй проход разрешает по ним остальное.
  const scanOf = new Map(scans.map((s) => [s.sessionId, s]));
  const ctx = (s, known) => ({ sender: s.sessionId, received: s.received, byId, kidsOf, names, known });
  const first = [];
  for (const s of scans) {
    for (const m of s.sends) {
      const r = resolveSend(m, ctx(s));
      if (r?.dir) first.push({ from: s.sessionId, to: r.toId, message: m.message, at: m.at });
    }
  }
  const known = linkReplies(first, scanOf);
  const prs = [];
  const pending = [];
  const counts = { prs: 0, messages: 0, unresolved: 0, unresolvedBy: {}, notPair: 0 };
  for (const s of scans) {
    for (const p of s.prs) {
      if (!inPeriod(p.at)) continue;
      prs.push({
        at: p.at, sessionId: s.sessionId, headId: byId.get(s.sessionId)?.headId ?? null,
        project: prProject(p.cwd, p.repo, recall), cwd: p.cwd, branch: p.head ?? p.gitBranch ?? null,
        branchSource: p.head ? 'command' : p.gitBranch ? 'transcript' : null,
        repo: p.repo, number: p.number, url: p.url, toolUseId: p.toolUseId, source: 'backfill', backfill: true,
      });
    }
    const inTree = byId.has(s.sessionId) || kidsOf.has(s.sessionId) || headIds.has(s.sessionId);
    if (!inTree) continue;
    for (const m of s.sends) {
      if (!inPeriod(m.at)) continue;
      const r = resolveSend(m, ctx(s, known));
      if (!r) { counts.notPair++; continue; }
      if (r.unresolved) {
        counts.unresolved++;
        counts.unresolvedBy[r.unresolved] = (counts.unresolvedBy[r.unresolved] ?? 0) + 1;
        continue;
      }
      pending.push({ row: {
        at: m.at, sessionId: s.sessionId, toolUseId: m.toolUseId, fromId: s.sessionId, toId: r.toId, dir: r.dir,
        questions: false, source: 'backfill', backfill: true,
      }, message: m.message });
    }
  }
  const ups = pending.filter((p) => p.row.dir === 'up');
  const q = questionsFlags(ups.map((p) => p.message), { python });
  // Вопросы не разобраны - письма up не пишутся: иначе questions: false легло бы навсегда (ключ уже в журнале).
  if (q.flags) ups.forEach((p, i) => { p.row.questions = q.flags[i]; });
  const messages = pending.filter((p) => q.flags || p.row.dir !== 'up').map((p) => p.row);
  prs.sort((a, b) => a.at.localeCompare(b.at));
  messages.sort((a, b) => a.at.localeCompare(b.at));
  counts.prs = prs.length;
  counts.messages = messages.length;
  return { prs, messages, counts, warnings: q.warning ? [q.warning] : [] };
}

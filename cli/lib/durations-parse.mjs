// Разбор транскриптов для claude-wt stats durations: ходы сессии (интервалы работы) и то, что нужно для ожидания
// человека. Результат по файлу кешируется в ~/.ccfzf/stats/cache/durations-v1.json по (путь, размер, mtime):
// транскрипты бывают по сотни мегабайт, а повторный отчёт читает только изменившиеся.
//
// Ход - от внешнего входа (промпт, письмо, уведомление, промпт из очереди) до последней записи работы перед
// следующим входом. Записи работы - ответ модели, результат инструмента, system turn_duration; служебные записи
// (custom-title, last-prompt, ...) пишутся и вне хода и конец хода не двигают. Пауза AskUserQuestion /
// ExitPlanMode (tool_use → tool_result) - ожидание человека, а не работа: она сохраняется в asks хода.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { shellCode } from './outcomes-history.mjs';
import { writeJson } from './bus/store.mjs';

// Служебные записи, по началу текста. Список явный: незнакомое - от человека (вставленный пользователем текст и письма
// шины начинаются с «[» и «<», а письма других сессий помечены isMeta - по ним резать нельзя). agent-message -
// отчёт своего субагента, а не письмо: из очереди он приходит голым, user-записью - в обёртке.
const SERVICE_PREFIXES = [
  '[Cross-session idle notice]', '[Cross-session delivery notice]', '[Image: original ', '[Usage limit reached;',
  '[Earlier usage-limit notes no longer apply.', '[Your previous response had no visible output',
  '<task-notification>', '<system-reminder', '<local-command-caveat>', '<local-command-stdout>', '<command-name>',
  '<bash-input>', '<bash-stdout>', '(Re-invocation of ', 'Your claude.ai usage limit has reset.', '## Context Usage',
  '<agent-message', 'Another Claude session sent a message:\n<agent-message',
];

export const CACHE_VERSION = 5;
const ASK_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const WAIT_SET = /claude-wt\s+wait\s+set\b[^\n]*?--kind[ =]+["']?(decision|review|external)\b/g;
// `msg send … --wait` - тоже внешнее ожидание. Ищется в коде команды без строк, heredoc и комментариев: «--wait» в тексте
// письма не в счёт. Последним объявленным считается то, что стоит в команде позже (группа 1 - это send).
const LAST_WAIT = /claude-wt\s+(?:wait\s+set\b|msg\s+send\b[^\n;&|]*\s(--wait)(?=[\s=]|$))/gm;
const sendWaits = (command) => command.includes('--wait')
  && Boolean([...shellCode(command.replace(/\\\n/g, ' ')).matchAll(LAST_WAIT)].at(-1)?.[1]);
// Команда Bash вызывает `claude-wt deploy claim --wait`, а не упоминает его (grep, echo, heredoc, комментарий).
// Команда стоит в начале строки или после ; & | ( { do then; claude-wt - по имени, пути или переменной.
const HEREDOC = /<<-?\s*(["']?)([A-Za-z_]\w*)\1[^\n]*\n[\s\S]*?\n\t*\2(?=\n|$)/g;
const DEPLOY_WAIT = /(?:^|[;&|({]|\bdo\s|\bthen\s)[ \t]*(?:[A-Za-z_]\w*=\S*[ \t]+)*(?:node[ \t]+)?["']?(?:(?:[^\s"';&|]*\/)?claude-wt(?:\.mjs)?|\$\{?\w+\}?)["']?[ \t]+deploy[ \t]+claim\b[^;&|\n]*[ \t]--wait\b/m;
export const deployWaitCall = (command) => DEPLOY_WAIT.test(String(command ?? '').replace(/\\\n/g, ' ').replace(HEREDOC, ''));
// claim --wait не фоном: вызов держит ход, но это очередь, а не работа (queue_s; work_* не меняются).
const isDeployWait = (b) => b.name === 'Bash' && b.input?.run_in_background !== true && deployWaitCall(b.input?.command);
// Пронумерованный вопрос - жирный номер с точкой в начале строки (формат вопросов Стаса, CLAUDE.md).
const QUESTION = /^\*\*\d+\.\*\*(.*)$/gm;
const OK_MARK = /\(ок\)\s*$/;
const CLOSE_CMD = '<command-name>/close-task</command-name>';

const ms = (at) => {
  const t = Date.parse(at ?? '');
  return Number.isFinite(t) ? t : null;
};

const blocksText = (blocks) => blocks.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n');

// Вид ожидания по последнему тексту хода: вопрос без (ок) - decision, только с (ок) - ok, иначе read.
export function kindOfText(text) {
  let ask = false;
  let ok = false;
  for (const m of String(text ?? '').matchAll(QUESTION)) {
    if (OK_MARK.test(m[1])) ok = true; else ask = true;
  }
  return ask ? 'decision' : ok ? 'ok' : 'read';
}

// Кто прислал вход: human (Стас), dot (пинг продления кеша от пикера), other (письмо, уведомление, служебное).
// У новых записей есть origin.kind; у старых - по тексту (SERVICE_PREFIXES).
function sourceOf(origin, text) {
  const kind = origin?.kind;
  const human = kind ? kind === 'human' : !(text.startsWith('<cross-session-message') || SERVICE_PREFIXES.some((p) => text.startsWith(p)));
  if (!human) return 'other';
  return text.trim() === '.' ? 'dot' : 'human';
}

// Вход хода или null.
function inputOf(d) {
  if (d?.type === 'user') {
    if (d.isCompactSummary) return null;
    const c = d.message?.content;
    let text;
    if (typeof c === 'string') text = c;
    else if (Array.isArray(c) && !c.some((b) => b?.type === 'tool_result')) text = blocksText(c);
    else return null;
    // isMeta - и тело скилла или подпись картинки внутри хода, и письмо другой сессии или служебное извещение
    // (у них origin или promptSource system): только вторые - вход.
    if (d.isMeta && !d.origin?.kind && d.promptSource !== 'system' && !text.startsWith('Another Claude session sent a message')) return null;
    return { src: d.isMeta ? 'other' : sourceOf(d.origin, text) };
  }
  if (d?.type === 'attachment' && d.attachment?.type === 'queued_command') {
    const p = d.attachment.prompt;
    const text = typeof p === 'string' ? p : Array.isArray(p) ? blocksText(p) : '';
    return { src: sourceOf(d.attachment.origin ?? d.origin, text) };
  }
  return null;
}

const isToolResult = (d) => d?.type === 'user' && Array.isArray(d.message?.content) && d.message.content.some((b) => b?.type === 'tool_result');

// Транскрипт Claude Code -> { names, cwd, entrypoint, turns: [{ u, s, e, src, kind, asks }], closes, bad }.
// closes - времена (мс) вызовов close-task: tool_use Skill или команда /close-task в записи пользователя.
// u - uuid записи входа (по нему склеиваются копии истории форка и resume); kind - вид ожидания после хода:
// decision | ok | read | external (последний `claude-wt wait set --kind` хода важнее текста). fg хода - вызовы
// `deploy claim --wait` не фоном (tool_use → tool_result).
export function parseTranscript(text) {
  const out = { names: [], cwd: null, entrypoint: null, turns: [], closes: [], bad: 0 };
  let cur = null;
  const asks = new Map();
  const waiting = new Map();
  const close = () => {
    if (!cur) return;
    if (cur.e > cur.s || cur.act) {
      const kind = cur.wait ?? kindOfText(cur.text);
      out.turns.push({ u: cur.u, s: cur.s, e: cur.e, src: cur.src, kind, ...(cur.asks.length ? { asks: cur.asks } : {}), ...(cur.fg.length ? { fg: cur.fg } : {}) });
    }
    cur = null;
    asks.clear();
    waiting.clear();
  };
  const open = (d, t, src) => { cur = { u: d.uuid ?? `${t}`, s: t, e: t, src, text: '', wait: null, asks: [], fg: [], act: false }; };
  for (const line of text.split('\n')) {
    if (!line) continue;
    // Без разбора - строки, которые не вход, не работа и не имя.
    if (!line.includes('"user"') && !line.includes('"assistant"') && !line.includes('"queued_command"')
      && !line.includes('"turn_duration"') && !line.includes('"custom-title"')) continue;
    let d;
    try { d = JSON.parse(line); } catch { out.bad++; continue; }
    if (d?.type === 'custom-title') {
      if (typeof d.customTitle === 'string' && d.customTitle && out.names.at(-1) !== d.customTitle) out.names.push(d.customTitle);
      continue;
    }
    const t = ms(d?.timestamp);
    if (t == null) continue;
    if (!out.cwd && typeof d.cwd === 'string' && d.cwd) out.cwd = d.cwd;
    if (!out.entrypoint && typeof d.entrypoint === 'string') out.entrypoint = d.entrypoint;
    // Команда - запись-строка, что сама начинается с <command-…>: письмо другой сессии, tool_result и блоки text с
    // маркером внутри (пример в задании) - не команда.
    if (d.type === 'user' && !d.isMeta && line.includes(CLOSE_CMD)) {
      const c = d.message?.content;
      if (typeof c === 'string' && c.trimStart().startsWith('<command-') && c.includes(CLOSE_CMD)) out.closes.push(t);
    }
    const input = inputOf(d);
    if (input) { close(); open(d, t, input.src); continue; }
    const work = d.type === 'assistant' || isToolResult(d) || (d.type === 'system' && d.subtype === 'turn_duration');
    if (!work) continue;
    // Работа без входа: начало файла после компакта или обрыва, или вход незнакомого вида после конца хода
    // (turn_duration) - новый ход от этой записи, иначе пауза между ходами стала бы работой.
    if (cur?.ended) close();
    if (!cur) open(d, t, 'other');
    if (t > cur.e) cur.e = t;
    cur.act = true;
    if (d.type === 'system') { cur.ended = true; continue; }
    if (d.type === 'assistant') {
      const content = Array.isArray(d.message?.content) ? d.message.content : [];
      const said = blocksText(content);
      if (said.trim()) cur.text = said;
      for (const b of content) {
        if (b?.type !== 'tool_use') continue;
        if (ASK_TOOLS.has(b.name) && b.id) asks.set(b.id, t);
        if (b.id && isDeployWait(b)) waiting.set(b.id, t);
        if (b.name === 'Skill' && b.input?.skill === 'close-task') out.closes.push(t);
        const cmd = b.name === 'Bash' ? String(b.input?.command ?? '') : '';
        for (const m of cmd.matchAll(WAIT_SET)) cur.wait = m[1] === 'review' ? 'read' : m[1];
        if (sendWaits(cmd)) cur.wait = 'external';
      }
    } else if (isToolResult(d)) {
      for (const b of d.message.content) {
        const a = b?.type === 'tool_result' ? asks.get(b.tool_use_id) : undefined;
        if (a != null) { if (t > a) cur.asks.push([a, t]); asks.delete(b.tool_use_id); }
        const w = b?.type === 'tool_result' ? waiting.get(b.tool_use_id) : undefined;
        if (w != null) { if (t > w) cur.fg.push([w, t]); waiting.delete(b.tool_use_id); }
      }
    }
  }
  close();
  return out;
}

// Rollout codex: ходы - пары task_started → task_complete по turn_id (вход и вид ожидания не нужны: codex в
// деревьях - исполнитель, говорит со Стасом head).
export function parseRollout(text) {
  const out = { names: [], cwd: null, entrypoint: 'codex', turns: [], bad: 0 };
  const started = new Map();
  for (const line of text.split('\n')) {
    if (!line.includes('"task_started"') && !line.includes('"task_complete"') && !line.includes('"session_meta"')) continue;
    let d;
    try { d = JSON.parse(line); } catch { out.bad++; continue; }
    const p = d?.payload ?? {};
    if (d?.type === 'session_meta') { out.cwd ??= typeof p.cwd === 'string' ? p.cwd : null; continue; }
    const t = ms(d?.timestamp);
    if (t == null || d.type !== 'event_msg') continue;
    const id = p.turn_id ?? p.turn_attribution?.turn_id ?? '?';
    if (p.type === 'task_started') started.set(id, t);
    else if (p.type === 'task_complete' && started.has(id)) {
      const s = started.get(id);
      started.delete(id);
      if (t >= s) out.turns.push({ u: `codex:${id}`, s, e: t, src: 'other', kind: 'read' });
    }
  }
  return out;
}

// --- файлы и кеш ---

export const gone = (e) => e.code === 'ENOENT' || e.code === 'ENOTDIR';

// Все транскрипты: { file, sid, sub, born, mtime, size }; sub - субагент сессии sid (каталог <sid>/subagents).
// only - Set id сессий: чужие файлы не читаются и не stat-ятся (claude-wt task summary).
export function listTranscripts(root, fail = () => {}, only = null) {
  const out = [];
  const entries = (dir) => { try { return readdirSync(dir); } catch (e) { if (!gone(e)) fail(); return []; } };
  const add = (file, sid, sub) => {
    let s;
    try { s = statSync(file); } catch (e) { if (!gone(e)) fail(); return; }
    out.push({ file, sid, sub, born: s.birthtimeMs || s.mtimeMs, mtime: s.mtimeMs, size: s.size });
  };
  const walk = (dir, sid) => {
    for (const name of entries(dir)) {
      if (name.endsWith('.jsonl')) add(join(dir, name), sid, true);
      else if (!name.endsWith('.json')) walk(join(dir, name), sid);
    }
  };
  for (const proj of entries(root)) {
    for (const name of entries(join(root, proj))) {
      if (only && !only.has(name.endsWith('.jsonl') ? name.slice(0, -'.jsonl'.length) : name)) continue;
      if (name.endsWith('.jsonl')) add(join(root, proj, name), name.slice(0, -'.jsonl'.length), false);
      else walk(join(root, proj, name, 'subagents'), name);
    }
  }
  return out.sort((a, b) => a.born - b.born || a.mtime - b.mtime || a.file.localeCompare(b.file));
}

export const cacheFile = (dir) => join(dir, `durations-v${CACHE_VERSION}.json`);

export function loadCache(dir) {
  try {
    const v = JSON.parse(readFileSync(cacheFile(dir), 'utf8'));
    if (v?.version === CACHE_VERSION && v.files && typeof v.files === 'object') return v;
  } catch { /* нет или битый - промах */ }
  return { version: CACHE_VERSION, files: {} };
}

// Целиком: временный файл и rename. Не бросает: кеш - ускорение, без него отчёт тот же.
export function saveCache(dir, cache) {
  try {
    writeJson(cacheFile(dir), cache);
    return undefined;
  } catch (e) {
    return `durations cache not written (${dir}): ${e.code ?? e.message}`;
  }
}

// Разбор файла через кеш. parse - parseTranscript или parseRollout; stats считает попадания и промахи.
export function parsedFile(f, cache, parse, stats) {
  const hit = cache.files[f.file];
  if (hit && hit.size === f.size && hit.mtime === f.mtime) { stats.hits++; return hit.data; }
  let text;
  try { text = readFileSync(f.file, 'utf8'); } catch (e) { if (!gone(e)) stats.unreadable++; return null; }
  const data = parse(text);
  cache.files[f.file] = { size: f.size, mtime: f.mtime, data };
  stats.misses++;
  stats.dirty = true;
  return data;
}

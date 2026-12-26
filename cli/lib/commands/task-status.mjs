// claude-wt task status --session-id <uuid> [--detect [--auto | --force --write --min-confidence <0..1>] | --set | --undo]:
// статус задачи сессии по её последнему ответу. Зовут пикер по ssh из окна Answer и stop-хук (--auto).
// stdin - {text}, у --set ещё name, у --auto ещё questions и (хук) at ответа и attention: true - тогда тем же
// запросом метка «что делать человеку» в <sid>.attention.json: {at, choice, p, quiet} или {at, why}.
// Ответ - одна строка JSON. Память - <каталог состояний>/<sid>.task-status.json, её читает `ccfzf --state`.
// Текст ответа не хранится: в памяти только его sha256, в журнале и его нет.
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseLegacyArgs } from '../args.mjs';
import { exit } from '../legacy.mjs';
import { UUID, paths, readJson } from '../sources.mjs';
import { appendJsonl } from '../journal.mjs';
import { vaultList } from '../durations.mjs';
import { withLock, writeJson } from '../bus/store.mjs';
import { detect, JevError, mask } from '../task-status/jev.mjs';
import { quietBy } from '../task-status/attention.mjs';
import { colorOf, loadStatuses } from '../task-status/statuses.mjs';
import { findTask, futureDate, parseStatus, sessionInfo, statusLine, writeStatus } from '../task-status/task-file.mjs';
import { readCapped } from './msg-hook.mjs';

const MIN_CONFIDENCE = 0.6;
// Второй вызов по той же сессии ждёт, пока первый спросит Jev (до 10 с).
const LOCK_MS = 30000;
const USAGE = 'usage: claude-wt task status --session-id <uuid> [--detect [--auto | --force --write --min-confidence <0..1>] | --set | --undo], stdin: {"text"} (--set: {"text","name"}; --auto: {"text","questions","at","attention"})';

const no = (error, why, extra) => exit(1, { ok: false, error, why, ...extra });

function parse(argv) {
  const { flags } = parseLegacyArgs(argv, { bool: ['detect', 'auto', 'force', 'write', 'set', 'undo'] });
  const modes = ['detect', 'set', 'undo'].filter((m) => flags[m]);
  const min = flags['min-confidence'] === undefined ? MIN_CONFIDENCE : Number(flags['min-confidence']);
  const manual = flags.force || flags.write || flags['min-confidence'] !== undefined;
  const detectOnly = manual || flags.auto;
  const sid = flags['session-id'];
  if (typeof sid !== 'string' || !UUID.test(sid) || modes.length > 1 || (detectOnly && !flags.detect) || (flags.auto && manual)
    || !(typeof flags['min-confidence'] !== 'boolean' && min >= 0 && min <= 1)) no('usage', USAGE);
  return { sid, mode: modes[0] ?? 'read', auto: flags.auto, force: flags.force, write: flags.write, min };
}

function readBody() {
  try {
    const body = JSON.parse(readCapped(0, 1024 * 1024).toString('utf8'));
    if (typeof body?.text === 'string' && body.text.trim()) return body;
  } catch { /* не JSON */ }
  return no('usage', USAGE);
}

// Чем опознаётся последний ответ сессии: хук и пикер собирают его текст по-разному, sha256 мало.
// id - `at` из <sid>.answer.json (пишет stop-хук), у codex с вопросами - turnId из asked.json.
// has(text) - текст пикера это он же: сам ответ или кадр с вопросами (message из asked.json и варианты).
function lastAnswer(env, sid) {
  const read = (kind) => readJson(join(paths(env).stateDir, `${sid}.${kind}.json`));
  const answer = read('answer');
  const asked = read('asked');
  const flat = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
  return {
    id: answer?.at ?? asked?.turnId ?? null,
    has: (text) => flat(text) === flat(answer?.text) || (Boolean(flat(asked?.message)) && flat(text).startsWith(flat(asked.message))),
  };
}

export default async function taskStatus(argv, env) {
  const args = parse(argv);
  const body = readBody();
  const run = () => status(env, args, body);
  if (args.mode === 'read') return run();
  try {
    return await withLock({ dir: join(env.HOME || homedir(), '.ccfzf'), env }, `task-status-${args.sid}`, run, { waitMs: LOCK_MS });
  } catch (e) {
    if (e.message === 'lock timeout') no('busy', 'another task status call for this session is still running');
    throw e;
  }
}

async function status(env, { sid, mode, auto, force, write, min }, { text, name, questions, at: hookAt, attention }) {
  const home = env.HOME || homedir();
  const info = sessionInfo(env, sid);
  if (!info.known) no('unknown-session', 'no process, bus member or transcript for this session');
  const { owner, statuses, settings, turns } = loadStatuses(env);
  const vaults = vaultList(env, home);
  const byId = (id) => statuses.find((s) => s.id === id);

  const memoryFile = join(paths(env).stateDir, `${sid}.task-status.json`);
  const hash = createHash('sha256').update(text).digest('hex');
  const saved = readJson(memoryFile);
  // Снимок до запроса: пока Jev отвечает, может выйти новый ответ - статус останется за этим.
  const latest = lastAnswer(env, sid);
  // Хук называет `at` своего ответа: пока процесс ждал, вышел другой - чужую память не трогаем.
  const stale = auto && hookAt !== undefined && hookAt !== latest.id;
  // Память - о том же последнем ответе; read бывает и по прошлым ответам - там сверяется ещё и текст.
  // Один текст годится, только если ответ опознать нечем или это чтение прошлого ответа: «Готово.» двух ходов - разные.
  const known = latest.id !== null && saved?.answer != null;
  const same = !stale && saved && ((known && saved.answer === latest.id && (mode !== 'read' || latest.has(text)))
    || (saved.hash === hash && (!known || saved.answer === latest.id || (mode === 'read' && !latest.has(text)))));
  // Статус, удалённый из списка, спрашивается заново.
  let memory = same && byId(saved.id) ? saved : null;

  // Метку хук ждёт не дольше секунды: пишется сразу после Jev, раньше tasks.md и памяти статуса. Пока
  // спрашивали, мог начаться новый ход - тогда файл уже о другом ответе и не наш.
  const labelled = auto && attention === true;
  const mark = (body) => {
    const label = { at: latest.id, ...body };
    if (labelled && lastAnswer(env, sid).id === latest.id) {
      try { writeJson(join(paths(env).stateDir, `${sid}.attention.json`), label); } catch { /* хук подождёт и позовёт */ }
    }
    return label;
  };
  const journal = async (name, row) => {
    // Сбой журнала не отменяет уже сделанное.
    try { await appendJsonl(join(home, '.ccfzf', 'stats', name), [row]); } catch { /* без строки */ }
  };

  let found = findTask(vaults, info.names, statuses);
  const view = () => {
    const file = found.task?.status;
    const canUndo = Boolean(memory?.line && file && file.body === memory.line);
    const whose = (s) => ({ turn: s?.turn ?? null, color: colorOf(turns, s?.turn) });
    const named = (n) => statuses.find((s) => s.name.toLowerCase() === n.toLowerCase());
    return {
      session: info.current,
      task: found.task && {
        title: found.task.title, vault: found.task.vault, vaultPath: found.task.vaultPath,
        status: file ? { name: file.name, ...whose(named(file.name)), detail: file.detail } : null,
      },
      taskWhy: found.why,
      detected: memory && {
        name: byId(memory.id).name, ...whose(byId(memory.id)), confidence: memory.confidence, manual: memory.manual,
        top: memory.top.filter((t) => byId(t.id)).map((t) => ({ name: byId(t.id).name, ...whose(byId(t.id)), p: t.p })),
      },
      written: false,
      canUndo,
      previous: canUndo && memory.previous ? parseStatus(memory.previous).name : null,
    };
  };

  // Названию в файле: то же - строку не трогаем (подробность, написанная агентом, остаётся).
  const differs = (s) => found.task.status?.name.toLowerCase() !== s.name.toLowerCase();
  const put = async (line, opts) => {
    try {
      return await writeStatus(found.task, info.names, line, { env, ...opts });
    } catch (e) {
      if (!['busy', 'changed', 'failed'].includes(e.code)) throw e;
      if (memory) writeJson(memoryFile, memory); // ответ Jev уже есть - второй раз не спрашивать
      found = findTask(vaults, info.names, statuses); // в ответе - то, что в файле сейчас
      return no(e.code, e.message, view());
    }
  };
  const record = async (s, opts) => {
    const at = new Date();
    const r = await put(statusLine(s, { session: info.current, at, date: futureDate(text, at) }), opts);
    memory = { ...memory, line: r.line, previous: r.previous };
  };

  const was = found.task?.status?.id ?? null;
  let written = false;
  let asked = false;
  const skip = (skipped) => ({ code: 0, out: { ok: true, ...view(), written: false, skipped } });
  if (stale) return skip('stale');
  if (mode !== 'read' && memory) memory = { ...memory, answer: latest.id ?? memory.answer };

  if (mode === 'set') {
    const s = typeof name === 'string' && statuses.find((x) => x.name.toLowerCase() === name.trim().toLowerCase());
    if (!s || s.turn === 'done') no('usage', 'name must be a status of `claude-wt task statuses`, not the done one');
    if (!found.task) no('failed', `no single task for this session: ${found.why}`, view());
    memory = { hash, answer: latest.id, id: s.id, confidence: 1, top: memory?.top ?? [], at: new Date().toISOString(), manual: true, line: memory?.line ?? null, previous: memory?.previous ?? null };
    if (differs(s)) { await record(s); written = true; }
  } else if (mode === 'undo') {
    if (!memory?.line || !found.task) no('changed', 'nothing to undo for this message', view());
    await put(memory.previous, { expect: memory.line });
    // Откат - тоже ручная правка: это же сообщение больше не переписывает.
    memory = { ...memory, manual: true, line: null, previous: null };
    written = true;
  } else if (mode === 'detect') {
    if (!memory || (force && !memory.manual)) {
      if (auto && settings.onlyLinked && !found.task) { mark({ why: 'not-linked' }); return skip('not-linked'); }
      // Сессия ждёт ответа на вопросы - статус decide без модели; метке (прежний вопрос на экране) она нужна.
      const byRule = auto && questions === true && settings.skipQuestions;
      let r;
      if (!byRule || labelled) {
        try {
          r = await detect(env, text, { owner, statuses, attention: labelled });
          if (labelled) {
            const label = mark(r.attention ? { ...r.attention, quiet: quietBy(r.attention) } : { why: 'failed' });
            await journal('attention.jsonl', { ...label, sid, ms: r.ms, head: [...mask(text)].slice(0, 200).join('') });
          }
        } catch (e) {
          if (!(e instanceof JevError)) throw e;
          mark({ why: e.error });
          if (!byRule) no(e.error, e.message, view());
        }
      }
      if (byRule) {
        if (!byId('decide')) return skip('questions');
        r = { id: 'decide', confidence: null, top: [] };
      }
      asked = true;
      memory = { hash, answer: latest.id, id: r.id, confidence: r.confidence, top: r.top, at: new Date().toISOString(), manual: false, line: memory?.line ?? null, previous: memory?.previous ?? null };
    } else {
      mark({ why: 'known' });
    }
    const s = byId(memory.id);
    // --auto пишет только свой свежий статус: повторное открытие не затирает ручную правку строки.
    const wanted = auto ? settings.autoWrite && asked : write;
    const sure = memory.confidence === null || memory.confidence >= (auto ? settings.minConfidence : min);
    // Пока спрашивали Jev, мог начаться новый ход - статус прошлого ответа в файл задачи не идёт.
    const moved = asked && lastAnswer(env, sid).id !== latest.id;
    if (wanted && !moved && !memory.manual && sure && s.turn !== 'done' && found.task && differs(s)) {
      // Пока спрашивали Jev, строку могли править руками или агентом - тогда не пишем.
      await record(s, { expect: found.task.status?.body ?? null });
      written = true;
    }
  }

  if (mode !== 'read') {
    writeJson(memoryFile, memory);
    if (written) found = findTask(vaults, info.names, statuses);
    if (asked || written || mode !== 'detect') {
      const row = { at: new Date().toISOString(), sid, mode, id: memory.id, confidence: memory.confidence, top: memory.top, written, manual: memory.manual, was };
      await journal('task-status.jsonl', row);
    }
  }
  return { code: 0, out: { ok: true, ...view(), written } };
}

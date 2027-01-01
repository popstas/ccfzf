// Набрать текст в поле ввода любой сессии и нажать Enter — общее у
// `session compact` (текст `/compact`, просьба таймера пикера) и бота
// claude-wt (ответы Стаса из Telegram, docs/adr/0001-claude-wt-bot.md).
//
// Механика session type (готовность по реестру и state.json хуков, проба окна
// WezTerm, пустое поле `❯`, вставка, Enter после повторной проверки, журнал
// ~/.ccfzf/typed.jsonl с намерением перед каждой отправкой), но без вызывающей
// сессии и без проверки «только дети». Поэтому это не команда для агентов:
// агенты печатают только детям (`session type`), а сюда текст приходит либо
// фиксированный (compact), либо набранный самим Стасом (бот).
//
// Отказы машинно различимы: поле `reason` (slug), `error` — текст для
// человека. RETRY — отказы, после которых ничего не ушло в панель и сессия
// может освободиться сама: их бот повторяет.
import { join } from 'node:path';
import { EXIT } from './out.mjs';
import { picture } from './commands/tree.mjs';
import { readAgents, readJson } from './sources.mjs';
import { resolveSession, resolveError } from './resolve.mjs';
import { checkText, registryRecord, readiness, pickPane, inputBox, boxIsText, journal, leftInBox } from './type.mjs';
import { where, trackerWindow, call, landed } from './commands/session-type.mjs';

export const RETRY = new Set(['not-idle', 'question', 'dialog', 'input-busy']);

// Отказ готовности → slug. Порядок проверок — как в readiness.
function readySlug(r, rec, hook) {
  if (/not running/.test(r.reason)) return 'not-running';
  if (rec?.status === 'waiting' || hook?.state === 'question') return 'question';
  return 'not-idle';
}

const brief = (t) => (t.length > 40 ? `${t.slice(0, 40)}…` : t);

// ref — id, префикс или имя сессии (resolveSession). opts:
//   entry      — поля строки журнала (`command`, откуда текст);
//   dry        — только проба, без печати и журнала;
//   already    — ровно этот текст уже в поле (прошлая попытка вставила, а
//                Enter не прошёл): не печатать второй раз, нажать только Enter.
//                Без него то же самое делается, если последняя запись журнала
//                об этой сессии — not-landed этого текста (leftInBox);
//   before(row)      — свой отказ до проверки готовности или null;
//   afterReady(row)  — свой отказ после неё или null.
// Отказ — {code, ok: false, result: 'refused', reason, error}.
export function typeSession(env, ref, text, { entry: extra = {}, dry = false, already = false, before = null, afterReady = null } = {}) {
  const w = where(env);
  const entry = { ...extra, id: null, name: null, host: null, text };
  const short = brief(text);

  // Результат → строка журнала (кроме dry) и сам результат.
  const line = (o) => {
    const { code, ok: _ok, text: _human, warnings, error, id: _id, name: _name, host: _host, ...rest } = o;
    return { ...entry, ...rest, ...(error ? { error } : {}), ...(warnings?.length ? { warnings } : {}), atSec: Math.floor(Date.now() / 1000) };
  };
  const log = (o) => {
    if (dry || !entry.id) return o;
    try {
      journal(w.log, line(o));
      return o;
    } catch (e) {
      return { ...o, warnings: [...(o.warnings ?? []), `journal ${w.log} not written: ${e.message}`] };
    }
  };
  const intend = (step) => {
    try {
      journal(w.log, line({ result: 'sending', step }));
      return null;
    } catch (e) {
      return { code: EXIT.REFUSED, ok: false, result: 'refused', reason: 'journal', error: `journal ${w.log} not writable (${e.message}); nothing typed` };
    }
  };
  const base = () => ({ id: entry.id, name: entry.name, host: entry.host });
  const refuse = (reason, error, more = {}, code = EXIT.REFUSED) => log({ ...base(), code, ok: false, result: 'refused', reason, error, ...more });
  const unknown = (step, error) => log({ ...base(), code: EXIT.UNKNOWN, ok: false, result: 'unknown', reason: 'unknown', step, error: `${error}; do not resend: look at the input box first` });

  const bad = checkText(text);
  if (bad) return refuse('text', bad);

  let pic;
  try { pic = picture(env); } catch (e) { return refuse('state', e.message); }
  const res = resolveSession(ref, { state: pic.state, agents: () => readAgents({ bin: pic.p.claudeBin }) });
  if (res.error === 'not found') return refuse('not-found', resolveError(ref, res), {}, EXIT.NOT_FOUND);
  if (res.error) return refuse('ambiguous', resolveError(ref, res), { candidates: res.candidates });
  const row = (pic.state.sessions ?? []).find((x) => x.id === res.id) ?? { id: res.id };
  const rec = registryRecord(w.sessionsDir, row.id);
  entry.id = row.id;
  entry.name = rec?.name ?? row.title ?? null;

  const own = before?.(row);
  if (own) return refuse(own.reason, own.error);

  const ready = () => {
    const r1 = registryRecord(w.sessionsDir, row.id);
    const hook = readJson(join(w.hookDir, `${row.id}.state.json`));
    const r = readiness(r1, hook);
    return r.ok ? r : { ok: false, slug: readySlug(r, r1, hook), reason: r.reason.replace(/^child\b/, 'session') };
  };
  const r0 = ready();
  if (!r0.ok) return refuse(r0.slug, r0.reason);

  const own2 = afterReady?.(row);
  if (own2) return refuse(own2.reason, own2.error);

  const host = row.window?.host;
  if (!host) return refuse('no-window', 'session has no window', {}, EXIT.NOT_FOUND);
  entry.host = host;
  const tw = trackerWindow(pic.p.windowsDir, host, row.id);
  if (tw.error) return refuse('no-window', tw.error, {}, tw.code);
  const app = String(tw.win.app ?? '');
  if (!/wezterm/i.test(app)) return refuse('not-wezterm', `unsupported terminal: ${app || 'unknown (old tracker?)'}; only WezTerm windows are typed into`);
  const pid = tw.win.pid;
  if (!Number.isInteger(pid) || pid <= 0) return refuse('not-wezterm', `tracker of ${host} gives no pid for the window (old manager?)`);

  // 1. Проба: окно то, поле ввода на экране и пустое.
  const pr = call(w, tw.sshHost, 'probe', { pid });
  if (!pr.ok) return refuse('ssh', pr.error, {}, pr.code);
  const names = [rec?.name, row.title, row.window?.title].filter(Boolean);
  const pane = pickPane(pr.result.list, names);
  if (pane.error) return refuse('wrong-window', pane.error);
  const box0 = inputBox(pr.result.screen);
  if (box0 === null) return refuse('dialog', 'no input box on screen: a dialog may be open');
  // Ровно этот текст уже в поле, и он разрешён или наш с прошлой попытки —
  // второй раз не печатается. Свой по журналу — только знак в знак: `/com pact`
  // набрал человек.
  const inBox = Boolean(box0) && ((already && boxIsText(box0, text)) || (box0 === text && leftInBox(w.log, row.id, text)));
  // Любой другой текст в поле — человек здесь: печатать поверх незачем.
  if (box0 && !inBox) return refuse('input-busy', `input box is not empty: "${box0.slice(0, 80)}"`);
  if (dry) return { ...base(), code: EXIT.OK, ok: true, result: 'dry-run', pane: pane.pane, text: `would type ${short} into ${entry.name ?? row.id} and press Enter` };

  // 2. Текст.
  if (!inBox) {
    const r1 = ready();
    if (!r1.ok) return refuse(r1.slug, r1.reason);
    const no1 = intend('text');
    if (no1) return no1;
    const tx = call(w, tw.sshHost, 'text', { pid, pane: pane.pane, text });
    if (!tx.ok) {
      if (tx.code === EXIT.UNKNOWN) return unknown('text', tx.error);
      return refuse('ssh', tx.error, { step: 'text' }, tx.code);
    }
    if (!landed(w, tw.sshHost, { pid, pane: pane.pane, names }, tx.result.screen, text)) {
      return refuse('not-landed', `${short} is not seen in the input box; Enter not sent`, { step: 'enter', typed: true });
    }
  }

  // 3. Enter: снова idle. Строка-намерение — маркер автокомпакта для хука.
  const r2 = ready();
  if (!r2.ok) return refuse(r2.slug, `${r2.reason}; Enter not sent, ${short} stays in the input box`, { step: 'enter', typed: true });
  const no2 = intend('enter');
  if (no2) return no2;
  const en = call(w, tw.sshHost, 'enter', { pid, pane: pane.pane });
  if (!en.ok) {
    if (en.code === EXIT.UNKNOWN) return unknown('enter', en.error);
    return refuse('ssh', `${en.error}; ${short} stays in the input box`, { step: 'enter', typed: true }, en.code);
  }
  const box2 = inputBox(en.result.screen);
  const warnings = box2 === '' ? [] : ['the input box is not empty after Enter'];
  return log({ ...base(), code: EXIT.OK, ok: true, result: 'ok', ...(inBox ? { already: true } : {}), warnings, text: `${short} sent to ${entry.name ?? row.id}` });
}

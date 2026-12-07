// Синтетические транскрипты Claude Code для истории исходов задач (не тест): записи того же вида, что пишет
// Claude Code, - assistant с tool_use, user с tool_result и toolUseResult, полученные письма
// <cross-session-message>, вступления spawn. Ни реальных id, ни текстов переписки.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const HEAD = 'aaaaaaaa-0000-4000-8000-000000000001';
export const KID = 'aaaaaaaa-0000-4000-8000-000000000002';
export const KID2 = 'aaaaaaaa-0000-4000-8000-000000000003';
export const PEER = 'aaaaaaaa-0000-4000-8000-000000000004';

export function transcript() {
  const recs = [];
  let n = 0;
  let clock = Date.parse('2026-12-03T10:00:00Z');
  const at = (t) => {
    if (t) clock = Date.parse(t);
    else clock += 60000;
    return new Date(clock).toISOString();
  };
  const t = {
    recs,
    user(text, o = {}) { recs.push({ type: 'user', timestamp: at(o.at), cwd: o.cwd ?? '/work/demo', message: { role: 'user', content: text }, ...(o.extra ?? {}) }); return t; },
    intro(headName, headId, o) { return t.user(`Ты дочерняя сессия head-сессии "${headName}" (sessionId ${headId}). Задачу head пришлёт отдельным сообщением.`, o); },
    fork(o) { return t.user('Ты НЕ head. Ты дочерняя сессия-форк. Работай.', o); },
    received(from, fromName, body, o = {}) {
      const text = `Another Claude session sent a message:\n<cross-session-message from="${from}" from-name="${fromName}" from-mode="prompting">\n${body}\n</cross-session-message>`;
      if (o.queued) recs.push({ type: 'attachment', timestamp: at(o.at), attachment: { type: 'queued_command', prompt: text } });
      else t.user(text, o);
      return t;
    },
    tool(name, input, result, o = {}) {
      const id = o.id ?? `toolu_${String(++n).padStart(4, '0')}`;
      const side = o.sidechain ? { isSidechain: true } : {};
      recs.push({ type: 'assistant', timestamp: at(o.at), cwd: o.cwd ?? '/work/demo', gitBranch: o.gitBranch ?? 'main', ...side,
        message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
      recs.push({ type: 'user', timestamp: at(), ...side,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: typeof result === 'string' ? result : JSON.stringify(result), ...(o.isError ? { is_error: true } : {}) }] },
        toolUseResult: result });
      return t;
    },
    send(to, message, o = {}) { return t.tool('SendMessage', { to, message }, o.result ?? { success: true, message: 'sent' }, o); },
    prCreate(url, o = {}) {
      return t.tool('Bash', { command: o.command ?? 'gh pr create --title t --body b' },
        o.result ?? { stdout: `${url}\n`, stderr: '', interrupted: false }, o);
    },
    write(projectsDir, sid, dir = '-work-demo') {
      mkdirSync(join(projectsDir, dir), { recursive: true });
      const file = join(projectsDir, dir, `${sid}.jsonl`);
      writeFileSync(file, recs.map((r) => `${JSON.stringify(r)}\n`).join(''));
      return file;
    },
  };
  return t;
}

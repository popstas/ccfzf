// claude-wt decision count --self N [--up M] [--veto K] [--consultant C] [--session <id>] [--json]: решения без события -
// дельта за отчёт head или coord, строками журнала решений (cli/lib/decisions.mjs). Заменяет текстовый
// счётчик «решил сам / ушло вверх / вето» в отчётах. Роль и дерево CLI берёт сам (~/.ccfzf/children).
//
// --self - решено самим без вопроса снизу: ADR (их пишет notify) и ответы на вопросы детей (их пишет
// хук) сюда не входят, иначе двойной счёт. --up и --veto - самоотчёт для сверки: отчёт stats decisions
// показывает их отдельно от тех же событий, записанных хуком, и не складывает.
// --consultant - ответы консультанта head-session: строка `by: consultant` от сессии, которая его спросила.
import { join } from 'node:path';
import { agentOfEnv } from '../agents.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { currentMember } from '../bus/members.mjs';
import { EXIT } from '../out.mjs';
import { callerSessionId } from '../own.mjs';
import { paths, readJson, UUID } from '../sources.mjs';
import { appendDecisions, decisionRow, decisionsFile, readTree } from '../decisions.mjs';

const USAGE = 'usage: decision count --self N [--up M] [--veto K] [--consultant C] [--session <id>]';
const COUNT = /^\d{1,4}$/;

export async function count(args, opts, env) {
  const refuse = (error) => ({ code: EXIT.REFUSED, error });
  if (args.length) return refuse(`unexpected argument ${args[0]}; ${USAGE}`);
  const given = ['self', 'up', 'veto', 'consultant'].filter((k) => opts[k] !== undefined);
  if (!given.length) return refuse(`give at least one of --self, --up, --veto, --consultant; ${USAGE}`);
  const n = {};
  for (const k of given) {
    if (!COUNT.test(opts[k])) return refuse(`--${k} needs a whole number 0-9999, got: ${opts[k]}`);
    n[k] = Number(opts[k]);
  }
  let session = opts.session ?? callerSessionId(env);
  if (!session) return refuse('no session: give --session <sessionId> or run inside an agent session (CLAUDE_CODE_SESSION_ID / CODEX_THREAD_ID / ANTIGRAVITY_CONVERSATION_ID)');
  if (!UUID.test(session)) return refuse(`--session needs a session id (UUID), got: ${session}`);
  const callerAgent = !opts.session ? agentOfEnv(env) : null;
  if (callerAgent?.followsMovedTo) {
    try {
      const m = currentMember(openBus(env), session);
      if (m?.tool === callerAgent.key && m.id && UUID.test(m.id)) session = m.id;
    } catch { /* шина недоступна - пишем исходный id */ }
  }
  const sid = session.toLowerCase();

  const p = paths(env);
  const tree = readTree(env);
  // cwd сессии: meta.json хука, запись ребёнка, иначе каталог вызова.
  const cwd = readJson(join(p.stateDir, `${sid}.meta.json`))?.cwd ?? tree.records.get(sid)?.cwd ?? process.cwd();
  const at = new Date().toISOString();
  const role = tree.roleOf(sid);
  const rows = [];
  if (n.self) rows.push(decisionRow(tree, { sessionId: sid, cwd, kind: 'self', n: n.self, by: role, source: 'cli', at }));
  if (n.up) rows.push(decisionRow(tree, { sessionId: sid, cwd, kind: 'up', n: n.up, by: role, source: 'cli', at }));
  // Вето - решение Стаса; кто о нём доложил - reportedBy.
  if (n.veto) rows.push(decisionRow(tree, { sessionId: sid, cwd, kind: 'veto', n: n.veto, by: 'stas', source: 'cli', at, reportedBy: role }));
  if (n.consultant) rows.push(decisionRow(tree, { sessionId: sid, cwd, kind: 'self', n: n.consultant, by: 'consultant', source: 'cli', at }));
  const file = decisionsFile(env);
  if (!rows.length) {
    return { code: EXIT.OK, file, role, rows, text: `nothing to record: all counts are 0 (${role} ${sid.slice(0, 8)})` };
  }
  const error = appendDecisions(file, rows);
  if (error) return { code: EXIT.REFUSED, error };
  const parts = rows.map((r) => `${r.by === 'consultant' ? r.by : r.kind} ${r.n}`).join(', ');
  return { code: EXIT.OK, file, role, rows, text: `recorded for ${role} ${sid.slice(0, 8)}: ${parts}` };
}

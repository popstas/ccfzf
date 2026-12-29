// Журнал вызовов команд claude-wt (~/.ccfzf/stats/calls.jsonl): что используется. Пишет диспетчер, читает
// stats calls (calls-stats.mjs). Только время, команда и кто вызвал - аргументов и текстов здесь нет.
// Модуль грузится при каждом запуске, в том числе из хуков: без тяжёлых импортов.
// Спека: docs/superpowers/specs/2026-12-29-call-counter-design.md.
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { agentOfEnv } from './agents.mjs';

export const callsFile = (home) => join(home, '.ccfzf', 'stats', 'calls.jsonl');

// Пометка «процесс запустил хук»: ставит тот, кто зовёт команду отдельным процессом (msg deliver адаптера codex).
export const AUTO_ENV = 'CLAUDE_WT_AUTO_CALL';

// Команды, которые зовут только хуки: в отчёте их нет и среди «без вызовов».
export const NEVER_COUNTED = ['msg hook'];

// Те же команды от руки - обычные вызовы; из хука их отличает флаг.
const HOOK_FLAG = { neighbors: '--hook', 'task status': '--auto' };

export function callerOf(env, tty) {
  if (agentOfEnv(env)) return 'agent';
  return tty ? 'terminal' : 'script';
}

const isTty = () => Boolean(process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY);

// Не бросает и ничего не печатает: сбой журнала не должен менять вывод и код выхода команды.
export function logCall(cmd, argv, env, tty = isTty()) {
  // Пометка только для этого процесса: снимается, чтобы дочерние её не унаследовали.
  const auto = Boolean(env[AUTO_ENV]);
  delete env[AUTO_ENV];
  if (auto || NEVER_COUNTED.includes(cmd) || argv.includes(HOOK_FLAG[cmd])) return;
  try {
    const file = callsFile(env.HOME || homedir());
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), cmd, caller: callerOf(env, tty) })}\n`, { mode: 0o600 });
  } catch {
    // счётчик не стоит ни строки в выводе, ни кода выхода
  }
}

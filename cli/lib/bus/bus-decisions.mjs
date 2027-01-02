// Журнал решений для писем шины (`claude-wt msg send`): вопросы вверх (`bus-up`) и ответы head (`bus-answer`).
// Быстрый префильтр отсекает обычные письма без запуска Python. Строго fail-open, таймаут 2 с.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decisionsFile, readTree } from '../decisions.mjs';
import { paths } from '../sources.mjs';

const DECISIONS_PY = fileURLToPath(new URL('../../../hooks/decisions.py', import.meta.url));
const HAS_NUMBER = /(?:^|\n)\s*(?:\*\*)?\d{1,3}(?:\*\*)?[.)]/;
const HAS_OPTION_A = /(?:^|\n)\s*(?:[-*]\s+)?(?:\*\*)?a(?:\*\*)?[).:]/i;

function runDecisions(args, body, env) {
  spawnSync('python3', ['-I', '-B', env.DECISIONS_PY || DECISIONS_PY, ...args], {
    input: body,
    encoding: 'utf8',
    timeout: 2000,
    stdio: ['pipe', 'ignore', 'ignore'],
    env,
  });
}

export function recordBusDecision(bus, sender, recipients, body) {
  try {
    const env = bus?.env;
    if (!env || !sender?.id || !Array.isArray(recipients) || !recipients.length || typeof body !== 'string' || !body) {
      return;
    }
    const log = decisionsFile(env);
    if (!log) return;
    const tree = readTree(env);
    const p = paths(env);
    const senderHead = tree.headOf(sender.id);
    const mayHaveQuestions = HAS_NUMBER.test(body) && HAS_OPTION_A.test(body);
    const upDir = join(dirname(log), 'up');

    for (const rec of recipients) {
      const toId = typeof rec === 'string' ? rec : rec?.id;
      if (!toId) continue;
      if (senderHead === toId && mayHaveQuestions) {
        runDecisions([
          'bus-up',
          '--session', sender.id,
          '--to', toId,
          '--cwd', sender.cwd || '',
          '--log', log,
          '--children', p.childrenDir,
          '--heads', p.headsDir,
          '--sessions', p.sessionsDir,
        ], body, env);
      } else if (tree.headOf(toId) === sender.id) {
        const pending = join(upDir, `${toId}.json`);
        const asked = join(p.stateDir, `${toId}.asked.json`);
        if (existsSync(pending) || existsSync(asked)) {
          runDecisions([
            'bus-answer',
            '--session', toId,
            '--cwd', (typeof rec === 'object' && rec?.cwd) || sender.cwd || '',
            '--asked', asked,
            '--log', log,
            '--children', p.childrenDir,
            '--heads', p.headsDir,
            '--sessions', p.sessionsDir,
          ], body, env);
        }
      }
    }
  } catch { /* журнал решений не ломает отправку письма */ }
}

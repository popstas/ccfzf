// Квота codex перед claude-wt review: при малом остатке недели или 5h ревью не запускается (решение Стаса 18.12).
// Источник - команда `llm-usage codex --json` из PATH. Нет данных или они старые - только предупреждение: сбой
// чужой команды не должен останавливать ревью.
import { execFile } from 'node:child_process';

const MIN_WEEK = 10;
const MIN_5H = 15;
const STALE_MIN = 60;
const TIMEOUT_MS = 5000;

const skip = (why) => ({ warning: `codex limit: ${why} - ревью идёт без проверки лимита` });

function duration(minutes) {
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  if (d) return `${d}д${h}ч`;
  return h ? `${h}ч${String(minutes % 60).padStart(2, '0')}м` : `${minutes}м`;
}

// Решение по разобранному выводу llm-usage: {refuse: текст} | {warning: текст} | {} - пускать. Остаток там уже с
// учётом прошедшего сброса; null у окна - нет данных, оно не блокирует.
export function limitVerdict(usage) {
  const five = { left: usage?.fiveHourLeft, reset: usage?.fiveHourResetMin, min: MIN_5H, name: '5h' };
  const week = { left: usage?.weeklyLeft, reset: usage?.weeklyResetMin, min: MIN_WEEK, name: 'недели' };
  const known = [five, week].filter((w) => Number.isFinite(w.left));
  if (!known.length) return skip('нет данных (нет остатка ни по одному окну)');
  if (!Number.isFinite(usage.ageMin)) return skip('возраст данных неизвестен');
  if (usage.ageMin > STALE_MIN) return skip(`данные старше ${STALE_MIN} мин (${duration(usage.ageMin)})`);
  const low = known.filter((w) => w.left < w.min);
  if (!low.length) return {};
  const pct = (w) => (Number.isFinite(w.left) ? `${w.left}%` : 'н/д');
  const resets = low.filter((w) => Number.isFinite(w.reset)).map((w) => `${w.name} через ${duration(w.reset)}`);
  return {
    refuse: `codex limit: осталось 5h ${pct(five)}, неделя ${pct(week)}${resets.length ? `; сброс ${resets.join(', ')}` : ''} - ревью не запущено (--ignore-limit, чтобы обойти)`,
  };
}

// Вывод команды; SIGKILL по таймауту, чтобы зависшая не держала ревью.
function run(env) {
  return new Promise((done, fail) => {
    execFile('llm-usage', ['codex', '--json'], { env, timeout: TIMEOUT_MS, killSignal: 'SIGKILL' }, (e, stdout, stderr) => {
      if (!e) return done(stdout);
      if (e.code === 'ENOENT') return fail(new Error('нет команды llm-usage в PATH'));
      if (e.killed) return fail(new Error(`llm-usage не ответил за ${TIMEOUT_MS / 1000} с`));
      const said = stderr.trim().split('\n').pop();
      return fail(new Error(typeof e.code === 'number' ? `llm-usage: код ${e.code}${said ? `: ${said}` : ''}` : `llm-usage не запустился: ${e.code ?? e.message}`));
    });
  });
}

export async function codexLimit(env) {
  let out;
  try {
    out = await run(env);
  } catch (e) {
    return skip(`нет данных (${e.message})`);
  }
  let usage;
  try { usage = JSON.parse(out); } catch { return skip('нет данных (вывод llm-usage не разобрать)'); }
  return limitVerdict(usage);
}

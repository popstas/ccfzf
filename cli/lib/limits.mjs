// Пятичасовой лимит агента: уровень по остатку и темпу расхода и тексты подсказки
// (docs/adr/0013-agent-limits-in-bot.md). Только расчёт: файлы читает и пишет limits-sweep.mjs.
// Все времена - секунды Unix.

import { perAgent } from './agents.mjs';

// Остаток окна в процентах, «не больше порога» - пора останавливаться.
export const THRESHOLDS = perAgent({
  claude: 2,
  codex: 15,
  agy: 10,
});
const STALE_SEC = 15 * 60; // старше и выше порога - остаток неизвестен
const RATE_WINDOW_SEC = 30 * 60; // темп считается по замерам за это время
const RATE_MIN_SAMPLES = 3;
const RATE_MIN_SPAN_SEC = 10 * 60;
const SOON_SEC = 30 * 60;
const SAME_WINDOW_SEC = 600; // время сброса плавает на секунды между замерами
const RESUME_AFTER_SEC = 60;

// Файл остатка -> {left, resetsAt, at} или null, когда чисел нет.
export function readUsage(json, now) {
  const five = json?.fiveHour;
  const at = Math.floor(Date.parse(json?.updated_at) / 1000);
  if (!Number.isFinite(five?.remainingPercent) || !Number.isFinite(five?.resetsAtUnix) || !Number.isFinite(at)) return null;
  const resetsAt = five.resetsAtUnix;
  return { left: resetsAt <= now ? 100 : five.remainingPercent, resetsAt, at };
}

// Замеры одного окна: новый - только при новом `at`, смена окна начинает список заново.
export function addSample(samples, usage) {
  const last = samples.at(-1);
  const sample = { left: usage.left, resetsAt: usage.resetsAt, at: usage.at };
  if (!last) return [sample];
  if (usage.at === last.at) return samples;
  if (Math.abs(usage.resetsAt - last.resetsAt) > SAME_WINDOW_SEC) return [sample];
  return [...samples, sample].filter((x) => usage.at - x.at <= RATE_WINDOW_SEC);
}

// Когда остаток дойдёт до порога по темпу замеров; null - по ним этого не видно.
function hitTime(samples, usage, threshold, now) {
  const fresh = samples.filter((x) => usage.at - x.at <= RATE_WINDOW_SEC);
  if (fresh.length < RATE_MIN_SAMPLES) return null;
  const span = fresh.at(-1).at - fresh[0].at;
  const spent = fresh[0].left - fresh.at(-1).left;
  if (span < RATE_MIN_SPAN_SEC || spent <= 0) return null;
  const hitAt = Math.max(now, usage.at + Math.round((usage.left - threshold) * span / spent));
  return hitAt - now <= SOON_SEC && hitAt < usage.resetsAt ? hitAt : null;
}

export function limitLevel({ agent, usage, samples, now, prev }) {
  const threshold = THRESHOLDS[agent];
  if (!usage || threshold === undefined || usage.resetsAt <= now) return null;
  let level = 'stop';
  let hitAt = null;
  if (usage.left > threshold) {
    if (now - usage.at > STALE_SEC) return null;
    hitAt = hitTime(samples, usage, threshold, now);
    if (hitAt === null) return null;
    level = 'soon';
  }
  let until = usage.resetsAt + RESUME_AFTER_SEC;
  if (Number.isFinite(prev?.until) && Math.abs(prev.until - until) < SAME_WINDOW_SEC) until = prev.until;
  return { level, left: usage.left, resetsAt: usage.resetsAt, until, ...(hitAt === null ? {} : { hitAt }) };
}

const clock = (sec) => {
  const d = new Date(sec * 1000);
  return [d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');
};

const byLetter = (until) => ({
  text: `В ${until} тебя разбудит письмо, тогда продолжай с этого места.`,
  textAlone: `Сам ты не проснёшься: скажи Стасу, что продолжить можно после ${until}.`,
});
const bySelf = (until) => {
  const text = `До этого поставь себе разовый CronCreate на ${until} с текстом «Лимит вернулся, продолжай с места остановки». Откажут в CronCreate - не обходи отказ, скажи Стасу, что продолжить можно после ${until}.`;
  return { text, textAlone: text };
};
// Чем кончается подсказка stop: claude будит себя сам, codex и agy - письмом шины, вне шины никто.
const RESUME = perAgent({
  claude: bySelf,
  codex: byLetter,
  agy: byLetter,
});

// text - сессии, которую разбудят; textAlone - той, что сама не проснётся (codex и agy вне шины).
export function limitTexts(agent, verdict) {
  if (verdict.level === 'soon') {
    // Без времени сброса и без «не начинай»: с ними агент ждал сброса при 35% остатка (31.12.2026).
    const text = `Прогноз по лимиту ${agent}: при нынешнем темпе к ${clock(verdict.hitAt)} останется ${THRESHOLDS[agent]}%. Это прогноз, не остановка: продолжай, но небольшими шагами с коммитом после каждого. Останавливайся только по отдельной подсказке «Останови работу».`;
    return { text, textAlone: text };
  }
  const reset = clock(verdict.resetsAt);
  const until = clock(verdict.until);
  const head = `Лимит ${agent} на исходе: осталось ${Math.floor(verdict.left)}% пятичасового окна, сброс в ${reset}. Останови работу и жди до ${until}: новых команд и детей не запускай, своё незакоммиченное закоммить в рабочую ветку, выполни \`claude-wt wait set --kind external --ask "лимит ${agent} до ${until}"\` и закончи ход.`;
  const { text, textAlone } = RESUME[agent](until);
  return { text: `${head} ${text}`, textAlone: `${head} ${textAlone}` };
}

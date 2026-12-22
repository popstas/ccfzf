// Чистые части бота claude-wt: шапка и нарезка уведомления, кнопки, разбор
// callback_data, ответ из отмеченных вариантов.
//
// Всё, что бот печатает по кнопке, собирается здесь из записи сообщения
// (store), а не из callback_data и не из текста агента: в сессию по кнопке
// уходят только `1a`, `1a 2b`, `вето NNNN`, `/remote-control`.

export const TG_MAX = 4096;
const CHUNK = 4000;

// Шапка `[имя]`: Стас видит, в какую сессию уйдёт ответ. Если текст уже
// начинается с имени сессии (`wt-bot-head: ...`), шапка не дублируется. Имя —
// целым словом: у сессии `wt-bot` текст `wt-bot-head: …` шапку получает.
export function headerOf(name, text) {
  if (!name) return '';
  const first = String(text).replace(/^\s+/, '');
  const after = first.slice(name.length, name.length + 1);
  if (first.startsWith(name) && (after === '' || after === ':' || /\s/.test(after))) return '';
  return `[${name}]\n\n`;
}
export const withHeader = (name, text) => `${headerOf(name, text)}${text}`;

// Первая строка с `ADR NNNN` → номер для кнопки «Вето».
export function vetoOf(text) {
  const first = String(text).replace(/^\s+/, '').split('\n')[0] ?? '';
  const m = first.match(/\bADR[ -](\d{4})\b/);
  return m ? m[1] : null;
}

// Текст длиннее предела Telegram — на части по строкам (а длинная строка — по
// символам). Кнопки — у последней части.
export function splitText(text, max = CHUNK) {
  const out = [];
  let cur = '';
  const push = () => { if (cur) out.push(cur); cur = ''; };
  for (const line of String(text).split('\n')) {
    let l = line;
    while (l.length > max) {
      push();
      out.push(l.slice(0, max));
      l = l.slice(max);
    }
    const next = cur ? `${cur}\n${l}` : l;
    if (next.length > max) { push(); cur = l; } else cur = next;
  }
  push();
  return out.length ? out : [''];
}

// Вопросы из choices.py --questions → то, что хранится в записи.
export const storeQuestions = (qs) => (Array.isArray(qs) ? qs : [])
  .filter((q) => Number.isInteger(q?.n) && q.n >= 1 && q.n <= 999 && q.options && typeof q.options === 'object')
  .map((q) => ({ n: q.n, options: Object.keys(q.options).filter((l) => /^[a-z]$/.test(l)), recommended: /^[a-z]$/.test(q.recommended ?? '') ? q.recommended : null }))
  .filter((q) => q.options.length >= 2);

const btn = (text, data) => ({ text, callback_data: data });

// Клавиатура по записи; null — кнопок нет.
export function keyboard(rec) {
  const rows = [];
  const qs = rec.questions ?? [];
  const multi = qs.length > 1;
  // retired — новое уведомление той же сессии: ответ на старые вопросы ушёл бы
  // в новый контекст, поэтому кнопок ответа нет. «Вето» остаётся: номер ADR в
  // силе и позже. Кнопки «/rc» нет (решение Стаса 05.12): Remote Control —
  // командой `/rc [имя]`; callback `rc` со старых сообщений по-прежнему
  // разбирается (parseData, core.mjs).
  if (!rec.answer && !rec.retired && qs.length) {
    for (const q of qs) {
      rows.push(q.options.map((l) => {
        const picked = multi && rec.selected?.[q.n] === l;
        const label = `${picked ? '✅ ' : ''}${q.n}${l}${q.recommended === l ? ' ⭐' : ''}`;
        return btn(label, `p:${q.n}${l}`);
      }));
    }
    if (multi) rows.push([btn('Отправить', 's')]);
  }
  if (rec.veto && !rec.vetoSent) rows.push([btn('Вето', 'v')]);
  return rows.length ? { inline_keyboard: rows } : null;
}

// callback_data → действие; чужое и кривое → null.
export function parseData(data) {
  const s = String(data ?? '');
  let m;
  if ((m = s.match(/^p:([1-9]\d{0,2})([a-z])$/))) return { kind: 'pick', n: Number(m[1]), letter: m[2] };
  if (s === 's') return { kind: 'send' };
  if (s === 'v') return { kind: 'veto' };
  if (s === 'rc') return { kind: 'rc' };
  return null;
}

// Есть ли такой вариант у вопроса записи.
export const hasOption = (rec, n, letter) => (rec.questions ?? []).some((q) => q.n === n && q.options.includes(letter));

// Отмеченное → `1a 2b` в порядке вопросов; не всё отмечено → {missing}.
export function answerOf(rec) {
  const qs = rec.questions ?? [];
  const missing = qs.filter((q) => !q.options.includes(rec.selected?.[q.n])).map((q) => q.n);
  if (missing.length) return { missing };
  return { text: qs.map((q) => `${q.n}${rec.selected[q.n]}`).join(' ') };
}

export const ANSWER = /^[1-9]\d{0,2}[a-z](?: [1-9]\d{0,2}[a-z])*$/;

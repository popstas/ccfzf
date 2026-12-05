// Markdown агента → HTML Telegram (parse_mode HTML) для уведомлений бота
// claude-wt. Свой небольшой конвертер без зависимостей: MarkdownV2 отвергнут —
// его экранирование ломается на произвольном тексте агента.
//
// Что разбирается: **x** / __x__ → <b>, *x* / _x_ → <i>, `x` → <code>,
// ``` блоки → <pre>, [t](https://…) → <a>, заголовок # → жирная строка.
// Остальное (списки `- `, цитаты, таблицы) — текстом, с экранированием & < >.
//
// Правила Telegram (Bot API, Formatting options): code и pre не содержат
// других сущностей и сами не бывают внутри b/i — поэтому жирный вокруг кода
// режется на соседние теги: `**a `x` b**` → <b>a </b><code>x</code><b> b</b>.
// Сомнительное не форматируется: тексты агентов полны путей и глобов
// (`tests/**/*.mjs`, `__init__.py`, `2*3`, snake_case).
//
// Нарезка: по исходному тексту (splitText), каждая часть конвертируется
// отдельно; блок кода, разрезанный границей, закрывается в одной части и
// открывается заново в следующей. HTML длиннее исходника (&amp;, теги) —
// часть, которая после конвертации не влезла в 4096, режется мельче.
import { splitText, TG_MAX } from './message.mjs';

export const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s) => escapeHtml(s).replace(/"/g, '&quot;');

// Границы выделения: открывающий знак — после начала строки, пробела или
// открывающей скобки/кавычки; закрывающий — перед концом, пробелом или
// знаком препинания (точка — только если за ней не буква: `__init__.py`).
const OPEN = String.raw`(?<=^|[\s(\[{"'«])`;
const CLOSE = String.raw`(?=$|[\s,!?:;)\]}"'»]|\.(?!\w))`;
// edge — знак выделения: сразу за открывающим и перед закрывающим нет ни
// пробела, ни такого же знака.
const emph = (mark, edge, inner) => new RegExp(`${OPEN}${mark}(?=[^\\s${edge}])(${inner})(?<=[^\\s${edge}])${mark}${CLOSE}`, 'gu');
const UNDER_BOLD = emph('__', '_', '.+?');
const BOLD = [emph(String.raw`\*\*`, '*', '.+?'), UNDER_BOLD];
// `__init__`, `__name__` — имена Python, не жирный.
const DUNDER = /^[A-Za-z0-9_]+$/;
const ITALIC = [emph(String.raw`\*`, '*', '[^*]+?'), emph('_', '_', '[^_]+?')];
const CODE = /(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;
const LINK = /\[([^\]\n]+)\]\((https?:\/\/[^\s()<>]+)\)/g;
const URL = /\bhttps?:\/\/[^\s<>]+/g;
const SLOT = /\u0001(\d+)\u0002/g;

// Сегменты → они же, обёрнутые тегом; code остаётся снаружи, соседним тегом.
function wrap(tag, segs) {
  const out = [];
  let run = '';
  const flush = () => { if (run) out.push({ html: run.trim() ? `<${tag}>${run}</${tag}>` : run }); run = ''; };
  for (const x of segs) { if (x.code) { flush(); out.push(x); } else run += x.html; }
  flush();
  return out;
}

// Строка → HTML. Каждая найденная конструкция сразу прячется за меткой
// (\u0001N\u0002), её содержимое разбирается отдельно: теги не перекрываются.
// Сегмент: { html, code } — code: это <code>, его нельзя класть внутрь b/i/a.
function inline(line) {
  const slots = [];
  const put = (segs) => `\u0001${slots.push(segs) - 1}\u0002`;
  const expand = (s) => {
    const out = [];
    let at = 0;
    for (const m of s.matchAll(SLOT)) {
      if (m.index > at) out.push({ html: escapeHtml(s.slice(at, m.index)) });
      out.push(...slots[Number(m[1])]);
      at = m.index + m[0].length;
    }
    if (at < s.length) out.push({ html: escapeHtml(s.slice(at)) });
    return out;
  };
  function emphasis(s) {
    for (const re of BOLD) s = s.replace(re, (m, x) => (re === UNDER_BOLD && DUNDER.test(x) ? m : put(wrap('b', expand(emphasis(x))))));
    for (const re of ITALIC) s = s.replace(re, (_, x) => put(wrap('i', expand(x))));
    return s;
  }

  let s = String(line).replace(/[\u0001\u0002]/g, '');
  s = s.replace(CODE, (_, _ticks, c) => put([{ html: `<code>${escapeHtml(c)}</code>`, code: true, text: c }]));
  s = s.replace(LINK, (_, t, url) => {
    // Ссылка не содержит code: код в тексте ссылки — просто текстом.
    const body = expand(emphasis(t)).map((x) => (x.code ? escapeHtml(x.text) : x.html)).join('');
    return put([{ html: `<a href="${escapeAttr(url)}">${body}</a>` }]);
  });
  // Голый URL — как есть (Telegram сам сделает ссылку), `_` в нём не курсив.
  s = s.replace(URL, (u) => put([{ html: escapeHtml(u) }]));
  return expand(emphasis(s));
}

const join = (segs) => segs.map((x) => x.html).join('');
const FENCE_OPEN = /^ {0,3}(`{3,})\s*([^\s`]*)[^`]*$/;
// Регэксп закрытия по длине открывающей ограды: строится один раз на длину, а не на каждую строку блока.
const closers = new Map();
const fenceClose = (ticks) => {
  let re = closers.get(ticks.length);
  if (!re) { re = new RegExp(`^ {0,3}\`{${ticks.length},}\\s*$`); closers.set(ticks.length, re); }
  return re;
};

// Markdown → HTML Telegram. Незакрытый блок кода закрывается в конце.
export function mdToHtml(text) {
  const out = [];
  let code = null; // { ticks, lang, lines }
  const endCode = () => {
    const body = code.lines.join('\n');
    if (body) {
      const lang = /^[\w+#.-]{1,24}$/.test(code.lang) ? code.lang : '';
      out.push(lang ? `<pre><code class="language-${escapeAttr(lang)}">${escapeHtml(body)}</code></pre>` : `<pre>${escapeHtml(body)}</pre>`);
    }
    code = null;
  };
  for (const line of String(text).split('\n')) {
    if (code) {
      if (fenceClose(code.ticks).test(line)) endCode(); else code.lines.push(line);
      continue;
    }
    const f = line.match(FENCE_OPEN);
    if (f) { code = { ticks: f[1], lang: f[2], lines: [] }; continue; }
    const h = line.match(/^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/);
    if (h) { out.push(join(wrap('b', inline(h[1].replace(/\*\*|__/g, ''))))); continue; }
    out.push(join(inline(line)));
  }
  if (code) endCode();
  return out.join('\n');
}

// Нарезка с учётом блоков кода: часть, кончившаяся внутри блока, его
// закрывает, следующая открывает заново тем же языком.
const FENCE_ROOM = 40;
export function splitFenced(text, max) {
  const parts = splitText(text, max - FENCE_ROOM);
  let open = null; // { ticks, lang }
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    let lines = parts[i].split('\n');
    const prefix = open ? `${open.ticks}${open.lang.length <= 24 ? open.lang : ''}` : null;
    for (const line of lines) {
      if (open) { if (fenceClose(open.ticks).test(line)) open = null; continue; }
      const f = line.match(FENCE_OPEN);
      if (f) open = { ticks: f[1], lang: f[2] };
    }
    if (prefix) lines = [prefix, ...lines];
    if (open) {
      // Граница прямо перед закрывающей строкой: она переезжает сюда, чтобы в
      // следующей части не открылся пустой блок.
      const next = parts[i + 1]?.split('\n');
      if (next && fenceClose(open.ticks).test(next[0])) {
        lines.push(next[0]);
        parts[i + 1] = next.slice(1).join('\n');
        open = null;
      } else {
        lines.push(open.ticks);
      }
    }
    out.push(lines.join('\n'));
  }
  return out.filter((p) => p.trim());
}

// Текст уведомления → части для sendMessage: { html, plain }. html — для
// parse_mode HTML (null — слать только простым текстом), plain — исходный
// markdown той же части для повтора при «can't parse entities». header —
// шапка `[имя]\n\n` (простой текст, экранируется), только у первой части.
export function renderParts(text, { header = '', max = 4000 } = {}) {
  const out = [];
  const go = (src, lim) => {
    for (const p of splitFenced(src, lim)) {
      const hdr = out.length ? '' : header;
      const body = mdToHtml(p);
      const html = escapeHtml(hdr) + body;
      if (body.trim() && html.length <= TG_MAX) out.push({ html, plain: hdr + p });
      else if (body.trim() && lim > 400) go(p, Math.floor(lim / 2));
      else out.push({ html: null, plain: hdr + p });
    }
  };
  go(String(text), max - header.length);
  return out.length ? out : [{ html: null, plain: header + text }];
}

// Отказ Telegram разобрать HTML: та же часть уходит простым текстом.
export const isParseError = (e) => e?.delivered === false && Number(e?.code) === 400 && /can't parse entities/i.test(e?.message ?? '');

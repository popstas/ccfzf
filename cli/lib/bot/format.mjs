// Markdown агента → Rich HTML Telegram (sendRichMessage, поле rich_message.html)
// для уведомлений бота claude-wt. Свой небольшой конвертер без зависимостей:
// поле `markdown` того же метода и MarkdownV2 отвергнуты - они портят
// произвольный текст агента (`<sessionId>`, `__init__.py`, `**/`, переводы строк).
//
// Что разбирается: **x** / __x__ → <b>, *x* / _x_ → <i>, `x` → <code>,
// ``` блоки → <pre>, [t](https://…) → <a>, # → <h1>-<h6>, списки (вложенные,
// чекбоксы, номера) → <ul>/<ol>, `>` → <blockquote>, таблицы → <table>,
// --- → <hr/>, <details>/<summary> в начале строки. Остальное - абзацы <p>,
// одиночный перевод строки - <br>. Любой другой HTML агента экранируется.
//
// Правила Telegram: code и pre не содержат других сущностей и сами не бывают
// внутри b/i — поэтому жирный вокруг кода режется на соседние теги:
// `**a `x` b**` → <b>a </b><code>x</code><b> b</b>.
// Сомнительное не форматируется: тексты агентов полны путей и глобов
// (`tests/**/*.mjs`, `__init__.py`, `2*3`, snake_case).
//
// Нарезка: по исходному тексту (splitText), каждая часть конвертируется
// отдельно; блок кода, разрезанный границей, закрывается в одной части и
// открывается заново в следующей. Часть, не влезшая после конвертации в
// 32768 знаков или 500 блоков, режется мельче.
import { splitText } from './message.mjs';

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
const FENCE_OPEN = /^\s*(`{3,})\s*([^\s`]*)[^`]*$/; // любой отступ: код под пунктом списка
// Регэксп закрытия по длине открывающей ограды: строится один раз на длину, а не на каждую строку блока.
const closers = new Map();
const fenceClose = (ticks) => {
  let re = closers.get(ticks.length);
  if (!re) { re = new RegExp(`^\\s*\`{${ticks.length},}\\s*$`); closers.set(ticks.length, re); }
  return re;
};

const ITEM = /^(\s*)(?:[-*+]|(\d{1,9})\.)\s+(.*)$/;
const CHECKBOX = /^\[([ xX])\](?:\s+|$)(.*)$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>(?![\d=])\s?(.*)$/; // `>500 мс` - не цитата
const TABLE_SEP = /^(?=.*\|)\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const DETAILS = /^<details( open)?>\s*(|<summary>.*)$/; // иначе это проза о теге
const SUMMARY = /^<summary>(.*?)<\/summary>\s*(.*)$/;
const DETAILS_END = /^\s*<\/details>\s*(.*)$/;
const MAX_COLUMNS = 20;

const rich = (s) => join(inline(s));
const indentOf = (s) => s.length - s.trimStart().length;
// Ячейки строки таблицы; `\|` и `|` внутри кода не разделяют.
const cellsOf = (row) => row.replace(/`[^`]*`/g, (c) => c.replace(/(?<!\\)\|/g, '\\|'))
  .trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '')
  .split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
const rowOf = (cells, tag) => `<tr>${cells.map((c) => `<${tag}>${rich(c)}</${tag}>`).join('')}</tr>`;

// Markdown → Rich HTML. Незакрытые блок кода и <details> закрываются в конце.
export function mdToRich(text) {
  const lines = String(text).split(/\r?\n/);
  const out = [];
  const lists = []; // открытые списки { indent, tag }, в каждом открыт <li>
  let buf = null; // { tag: 'p' | 'blockquote', lines }
  let code = null; // { ticks, lang, indent, lines }
  let details = 0;
  let blank = false; // пустая строка внутри списка: продолжить его может только пункт
  const flush = () => { if (buf) out.push(`<${buf.tag}>${buf.lines.join('<br>')}</${buf.tag}>`); buf = null; };
  const closeList = () => out.push(`</li></${lists.pop().tag}>`);
  const end = () => { flush(); while (lists.length) closeList(); };
  const add = (tag, html) => {
    if (buf?.tag !== tag) { end(); buf = { tag, lines: [] }; }
    buf.lines.push(html);
  };
  const endCode = () => {
    const body = code.lines.join('\n');
    if (body) {
      const lang = /^[\w+#.-]{1,24}$/.test(code.lang) ? code.lang : '';
      out.push(lang ? `<pre><code class="language-${escapeAttr(lang)}">${escapeHtml(body)}</code></pre>` : `<pre>${escapeHtml(body)}</pre>`);
    }
    code = null;
  };

  // Внутри <details> закрывающий тег вне кода режет строку: не заметить его -
  // значит спрятать в свёрнутом блоке весь остаток сообщения.
  const cut = (n) => {
    if (!details || n >= lines.length) return;
    const at = lines[n].replace(CODE, (m) => ' '.repeat(m.length)).indexOf('</details>');
    if (at > 0) lines.splice(n, 1, lines[n].slice(0, at), lines[n].slice(at));
  };

  // lines растёт по ходу: остаток строки после тега details разбирается как своя строка.
  for (let i = 0; i < lines.length; i++) {
    if (!code) cut(i);
    const line = lines[i];
    const rest = (s) => { if (s) lines.splice(i + 1, 0, s); };
    if (code) {
      // Отступ ограды снимается и с тела блока.
      if (fenceClose(code.ticks).test(line)) endCode();
      else code.lines.push(line.slice(Math.min(code.indent, indentOf(line))));
      continue;
    }
    const open = line.match(DETAILS);
    if (open) { end(); out.push(`<details${open[1] ?? ''}>`); details++; rest(open[2]); continue; }
    const summary = out.at(-1)?.startsWith('<details') && line.match(SUMMARY);
    if (summary) { out.push(`<summary>${rich(summary[1])}</summary>`); rest(summary[2]); continue; }
    const close = line.match(DETAILS_END);
    if (close) {
      if (details) { end(); out.push('</details>'); details--; }
      rest(close[1]);
      continue;
    }
    if (!line.trim()) { flush(); blank = true; continue; }
    const f = line.match(FENCE_OPEN);
    if (f) { end(); code = { ticks: f[1], lang: f[2], indent: indentOf(line), lines: [] }; continue; }
    if (RULE.test(line)) { end(); out.push('<hr/>'); continue; }
    const h = line.match(HEADING);
    if (h) {
      end();
      // Заголовок и так жирный; <b> здесь только наши - HTML агента экранирован.
      out.push(`<h${h[1].length}>${rich(h[2]).replace(/<\/?b>/g, '')}</h${h[1].length}>`);
      continue;
    }
    const item = line.match(ITEM);
    if (item) {
      const [, space, num, body] = item;
      const indent = space.replace(/\t/g, '  ').length;
      const tag = num ? 'ol' : 'ul';
      flush();
      while (lists.length > 1 && indent <= lists.at(-2).indent) closeList();
      const top = lists.at(-1);
      if (!top || indent >= top.indent + 2) {
        out.push(`<${tag}>`);
        lists.push({ indent, tag });
      } else {
        out.push(top.tag === tag ? '</li>' : `</li></${top.tag}><${tag}>`);
        Object.assign(top, { indent, tag });
      }
      const box = body.match(CHECKBOX);
      const value = num ? ` value="${Number(num)}"` : '';
      out.push(`<li${value}>${box ? `<input type="checkbox"${box[1] === ' ' ? '' : ' checked'}>${rich(box[2])}` : rich(body)}`);
      blank = false;
      continue;
    }
    const q = line.match(QUOTE);
    if (q) { add('blockquote', rich(q[1])); continue; }
    if (line.includes('|') && TABLE_SEP.test(lines[i + 1] ?? '') && cellsOf(line).length <= MAX_COLUMNS) {
      end();
      const rows = [rowOf(cellsOf(line), 'th')];
      for (i += 2; ; i++) {
        cut(i);
        const row = lines[i];
        if (!row?.includes('|') || DETAILS_END.test(row) || ITEM.test(row) || HEADING.test(row)) break;
        rows.push(rowOf(cellsOf(row), 'td'));
      }
      i--;
      out.push(`<table bordered>${rows.join('')}</table>`);
      continue;
    }
    if (lists.length && !blank) out.push(`<br>${rich(line.trim())}`);
    else add('p', rich(line));
  }
  if (code) endCode();
  end();
  while (details--) out.push('</details>');
  return out.join('');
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

// Пределы Rich Message. Длина и число блоков считаются по HTML - с запасом.
const MAX_HTML = 32768;
const MAX_BLOCKS = 500;
const BLOCK = /<(?:p|h[1-6]|pre|ul|ol|li|tr|table|blockquote|details|hr)\b/g;

// Текст уведомления → части: { html, plain }. html — для sendRichMessage (null —
// слать только простым текстом), plain — исходный markdown той же части для
// sendMessage при отказе (длиннее 4096 режет отправитель). header — шапка
// `[имя]\n\n`, только у первой части; в html это абзац с именем.
export function renderParts(text, { header = '', max = 30000 } = {}) {
  const title = header ? `<p><code>${escapeHtml(header.trim().slice(1, -1))}</code></p>` : '';
  const out = [];
  const go = (src, lim) => {
    for (const p of splitFenced(src, lim)) {
      const [hdr, top] = out.length ? ['', ''] : [header, title];
      const body = mdToRich(p);
      const html = top + body;
      if (!body) continue; // пустой блок кода на границе частей - не слать
      if (html.length <= MAX_HTML && (html.match(BLOCK)?.length ?? 0) <= MAX_BLOCKS) out.push({ html, plain: hdr + p });
      else if (lim > 400) go(p, Math.floor(lim / 2));
      else out.push({ html: null, plain: hdr + p });
    }
  };
  go(String(text), max - header.length);
  return out.length ? out : [{ html: null, plain: header + text }];
}

// Telegram отказал (400): та же часть уходит простым текстом. Обрыв сети сюда
// не входит - сообщение могло уйти, повтор дал бы дубль.
export const isRefusal = (e) => e?.delivered === false && Number(e?.code) === 400;

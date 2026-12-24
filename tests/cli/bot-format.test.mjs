// Markdown агента → Rich HTML Telegram (cli/lib/bot/format.mjs) и нарезка с ним.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, isRefusal, mdToRich, renderParts, splitFenced } from '../../cli/lib/bot/format.mjs';
import { TelegramError } from '../../cli/lib/bot/api.mjs';

const P = (s) => `<p>${s}</p>`;

test('жирный, курсив, код, ссылка', () => {
  assert.equal(mdToRich('**1.** Мержим?'), P('<b>1.</b> Мержим?'));
  assert.equal(mdToRich('__важно__, да'), P('<b>важно</b>, да'));
  assert.equal(mdToRich('*курсив* и _тоже_.'), P('<i>курсив</i> и <i>тоже</i>.'));
  assert.equal(mdToRich('запусти `npm test`'), P('запусти <code>npm test</code>'));
  assert.equal(mdToRich('``a ` b``'), P('<code>a ` b</code>'));
  assert.equal(mdToRich('[PR #5](https://github.com/x/y?a=1&b=2)'), P('<a href="https://github.com/x/y?a=1&amp;b=2">PR #5</a>'));
  assert.equal(mdToRich('[**PR**](https://x.y)'), P('<a href="https://x.y"><b>PR</b></a>'));
});

test('заголовки: уровень сохраняется, жирный внутри снимается, __init__ остаётся', () => {
  assert.equal(mdToRich('## Итог **дня**'), '<h2>Итог дня</h2>');
  assert.equal(mdToRich('## Итог **сессии** ##'), '<h2>Итог сессии</h2>');
  assert.equal(mdToRich('# Про C#'), '<h1>Про C#</h1>');
  assert.equal(mdToRich('### Правим __init__.py'), '<h3>Правим __init__.py</h3>');
  assert.equal(mdToRich('a\n## b\nc'), '<p>a</p><h2>b</h2><p>c</p>');
});

test('вложенность: code не внутри b/i и a — соседние теги', () => {
  assert.equal(mdToRich('**жирный с `код`**'), P('<b>жирный с </b><code>код</code>'));
  assert.equal(mdToRich('**a `x` b**'), P('<b>a </b><code>x</code><b> b</b>'));
  assert.equal(mdToRich('**жирный _и курсив_**'), P('<b>жирный <i>и курсив</i></b>'));
  assert.equal(mdToRich('[см. `x`](https://x.y)'), P('<a href="https://x.y">см. x</a>'));
  // Перекрёстная разметка не даёт перекрёстных тегов.
  assert.equal(mdToRich('*a **b* c**'), P('*a <b>b* c</b>'));
});

test('экранирование: & < > в тексте, коде и шапке; HTML агента виден текстом', () => {
  assert.equal(mdToRich('a < b && c > d'), P('a &lt; b &amp;&amp; c &gt; d'));
  assert.equal(mdToRich('`<div>&`'), P('<code>&lt;div&gt;&amp;</code>'));
  assert.equal(mdToRich('<sessionId> и <b>x</b>'), P('&lt;sessionId&gt; и &lt;b&gt;x&lt;/b&gt;'));
  assert.equal(mdToRich('- <summary>y</summary>\n\n<br> <hr/>'), '<ul><li>&lt;summary&gt;y&lt;/summary&gt;</li></ul><p>&lt;br&gt; &lt;hr/&gt;</p>');
  assert.equal(escapeHtml('[a<b&c>]'), '[a&lt;b&amp;c&gt;]');
  const [p] = renderParts('текст', { header: '[a<&>]\n\n' });
  assert.equal(p.html, '<p><code>a&lt;&amp;&gt;</code></p><p>текст</p>');
  assert.equal(p.plain, '[a<&>]\n\nтекст');
});

test('сомнительное не форматируется: пути, глобы, snake_case, арифметика', () => {
  for (const t of [
    'snake_case_name', 'MAX_INPUT_LEN', '2*3', '2 * 3 * 4', 'a*b*c', 'tests/cli/**/*.test.mjs',
    'a/*.js b/*.py', '__init__.py', 'метод __init__ класса', "if __name__ == '__main__':", 'a/**/b/**/c', '~/.ccfzf/_tmp_/x',
    '24.12 выкатили', 'a | b', '**', '-1 градус',
  ]) assert.equal(mdToRich(t), P(escapeHtml(t)), t);
  assert.equal(mdToRich('см. https://x.y/_a_/b'), P('см. https://x.y/_a_/b'));
});

test('абзацы: одиночный перевод строки - <br>, пустая строка - новый абзац', () => {
  assert.equal(mdToRich('a\nb\n\nc'), '<p>a<br>b</p><p>c</p>');
  assert.equal(mdToRich('Абзац один.\n\nАбзац **два**.\n\n\nТри'), '<p>Абзац один.</p><p>Абзац <b>два</b>.</p><p>Три</p>');
  assert.equal(mdToRich('a\n\n---\n\nb'), '<p>a</p><hr/><p>b</p>');
});

test('списки: маркеры, вложенность, чекбоксы, номера, продолжение строки', () => {
  assert.equal(mdToRich('- **x** y\n- z'), '<ul><li><b>x</b> y</li><li>z</li></ul>');
  assert.equal(mdToRich('* a\n+ b'), '<ul><li>a</li><li>b</li></ul>');
  assert.equal(mdToRich('- a\n  - b\n- c'), '<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>');
  assert.equal(mdToRich('- a\n  - b\n    - c\nd'), '<ul><li>a<ul><li>b<ul><li>c<br>d</li></ul></li></ul></li></ul>');
  assert.equal(mdToRich('- [ ] a\n- [x] b'), '<ul><li><input type="checkbox">a</li><li><input type="checkbox" checked>b</li></ul>');
  assert.equal(mdToRich('15. Вопрос\na) Да'), '<ol><li value="15">Вопрос<br>a) Да</li></ol>');
  assert.equal(mdToRich('**1.** Мержим?\n- a) Да (рекомендую)\n- b) Нет'), '<p><b>1.</b> Мержим?</p><ul><li>a) Да (рекомендую)</li><li>b) Нет</li></ul>');
  assert.equal(mdToRich('1. a\n- b'), '<ol><li value="1">a</li></ol><ul><li>b</li></ul>');
  // Пустая строка между пунктами список не рвёт, перед обычным текстом - закрывает.
  assert.equal(mdToRich('- a\n\n  - b\n\n- c\n\nтекст'), '<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul><p>текст</p>');
});

test('цитата и таблица', () => {
  assert.equal(mdToRich('> a\n> b'), '<blockquote>a<br>b</blockquote>');
  assert.equal(mdToRich('| A | B |\n|---|---|\n| 1 | `x` |'), '<table bordered><tr><th>A</th><th>B</th></tr><tr><td>1</td><td><code>x</code></td></tr></table>');
  assert.equal(mdToRich('A | B\n:--|--:\n`a|b` | c \\| d\n\nпосле'), '<table bordered><tr><th>A</th><th>B</th></tr><tr><td><code>a|b</code></td><td>c | d</td></tr></table><p>после</p>');
  // Без строки-разделителя - обычный абзац; больше 20 колонок Telegram не берёт - тоже.
  assert.equal(mdToRich('| A | B |\n| 1 | 2 |'), P('| A | B |<br>| 1 | 2 |'));
  const wide = `|${'a|'.repeat(21)}\n|${'-|'.repeat(21)}`;
  assert.ok(!mdToRich(wide).includes('<table'));
});

test('details: только в начале строки, незакрытый закрывается, лишний закрывающий пропадает', () => {
  assert.equal(mdToRich('<details><summary>Ещё</summary>\n\n- a\n\n</details>'), '<details><summary>Ещё</summary><ul><li>a</li></ul></details>');
  assert.equal(mdToRich('<details open><summary>**Ещё**</summary>\nтекст\n</details>\nпосле'), '<details open><summary><b>Ещё</b></summary><p>текст</p></details><p>после</p>');
  assert.equal(mdToRich('<details><summary>Ещё</summary>\nтекст'), '<details><summary>Ещё</summary><p>текст</p></details>');
  assert.equal(mdToRich('a\n</details>'), '<p>a</p>');
  // Всё на одной строке и </details> в конце строки: остаток сообщения не прячется в свёрнутый блок.
  assert.equal(mdToRich('<details><summary>Ещё</summary>коротко</details>\nпосле'), '<details><summary>Ещё</summary><p>коротко</p></details><p>после</p>');
  assert.equal(mdToRich('<details>\n<summary>Ещё</summary>\n- a</details>\nпосле'), '<details><summary>Ещё</summary><ul><li>a</li></ul></details><p>после</p>');
  assert.equal(mdToRich('см. <details> тут'), P('см. &lt;details&gt; тут'));
  assert.equal(mdToRich('```\n<details>\n```'), '<pre>&lt;details&gt;</pre>');
});

test('details: </details> посреди строки и в таблице не прячет остаток сообщения', () => {
  const A = '<details><summary>A</summary>';
  assert.equal(mdToRich(`${A}\n\n| a | b |\n|---|---|\n| 1 | 2 |</details>\nВАЖНО`),
    `${A}<table bordered><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table></details><p>ВАЖНО</p>`);
  assert.equal(mdToRich(`${A}\nx</details>.\nВАЖНО`), `${A}<p>x</p></details><p>.<br>ВАЖНО</p>`);
  assert.equal(mdToRich(`${A}\n<details><summary>B</summary>\ny</details></details>\nВАЖНО`),
    `${A}<details><summary>B</summary><p>y</p></details></details><p>ВАЖНО</p>`);
  assert.equal(mdToRich(`${A}\nx</details><details><summary>B</summary>\ny</details>`),
    `${A}<p>x</p></details><details><summary>B</summary><p>y</p></details>`);
  assert.equal(mdToRich(`${A}\nтег \`</details>\` тут\n</details>`), `${A}<p>тег <code>&lt;/details&gt;</code> тут</p></details>`);
});

test('details: строка прозы, начатая с <details>, - текст, а не свёрнутый блок', () => {
  assert.equal(mdToRich('тег\n<details> - сворачиваемый блок.\n\nОт тебя'), '<p>тег<br>&lt;details&gt; - сворачиваемый блок.</p><p>От тебя</p>');
});

test('блок кода с отступом под пунктом списка: <pre>, отступ ограды снят', () => {
  assert.equal(mdToRich('1. Конфиг:\n   - yaml\n     ```yaml\n     a:\n       - name: x\n     ```\n2. дальше'),
    '<ol><li value="1">Конфиг:<ul><li>yaml</li></ul></li></ol><pre><code class="language-yaml">a:\n  - name: x</code></pre><ol><li value="2">дальше</li></ol>');
});

test('знак > перед числом, CRLF, табы, строка после таблицы', () => {
  assert.equal(mdToRich('Время\n>500 мс\n>= 5'), '<p>Время<br>&gt;500 мс<br>&gt;= 5</p>');
  assert.equal(mdToRich('- a\r\n- b\r\n'), '<ul><li>a</li><li>b</li></ul>');
  assert.equal(mdToRich('1. a\n\t- b'), '<ol><li value="1">a<ul><li>b</li></ul></li></ol>');
  const table = '<table bordered><tr><th>a</th></tr><tr><td>1</td></tr></table>';
  assert.equal(mdToRich('| a |\n|---|\n| 1 |\n## Итог | дня'), `${table}<h2>Итог | дня</h2>`);
  assert.equal(mdToRich('| a |\n|---|\n| 1 |\n- пункт | x'), `${table}<ul><li>пункт | x</li></ul>`);
});

test('блок кода: <pre>, язык, разметка внутри не разбирается', () => {
  assert.equal(mdToRich('```js\nif (a<b && c) { **x** }\n```'), '<pre><code class="language-js">if (a&lt;b &amp;&amp; c) { **x** }</code></pre>');
  assert.equal(mdToRich('до\n```\n_x_ `y`\n```\nпосле **z**'), '<p>до</p><pre>_x_ `y`</pre><p>после <b>z</b></p>');
  // Незакрытый — закрывается в конце; пустой — пропадает.
  assert.equal(mdToRich('```sh\nls <x>'), '<pre><code class="language-sh">ls &lt;x&gt;</code></pre>');
  assert.equal(mdToRich('a\n```\n```\nb'), '<p>a</p><p>b</p>');
});

test('нарезка: блок кода через границу закрывается и открывается заново', () => {
  const code = Array.from({ length: 60 }, (_, i) => `line ${i} <${'x'.repeat(20)}>`).join('\n');
  const text = `Начало\n\n\`\`\`py\n${code}\n\`\`\`\n\nКонец **жирный**`;
  const parts = splitFenced(text, 600);
  assert.ok(parts.length >= 3, `parts: ${parts.length}`);
  for (const p of parts) {
    const fences = p.split('\n').filter((l) => /^```/.test(l)).length;
    assert.equal(fences % 2, 0, `непарные заборы в части:\n${p}`);
    assert.ok(p.length <= 600, `длина ${p.length}`);
  }
  assert.ok(parts.slice(1, -1).every((p) => p.startsWith('```py\n')), 'продолжение блока — с тем же языком');
  const html = renderParts(text, { max: 600 }).map((p) => p.html);
  assert.ok(html.every((h) => (h.match(/<pre>/g) ?? []).length === (h.match(/<\/pre>/g) ?? []).length));
  assert.ok(html.at(-1).endsWith('<p>Конец <b>жирный</b></p>'));
  // Весь код дошёл, строка за строкой.
  const got = html.join('\n').match(/line \d+/g);
  assert.equal(got.length, 60);
});

test('нарезка: граница прямо перед закрывающей ``` не даёт пустого блока', () => {
  const body = 'y'.repeat(100);
  const text = `\`\`\`\n${body}\n\`\`\`\nпосле`;
  // max - запас под ``` = длина первой части ровно до закрывающей строки.
  const parts = splitFenced(text, 4 + body.length + 40);
  assert.equal(parts[0], `\`\`\`\n${body}\n\`\`\``);
  assert.ok(parts.every((p) => p.trim()));
  assert.ok(!parts.some((p) => /^```\n```/.test(p)));
});

test('нарезка: каждая html ≤ 32768 и ≤ 500 блоков, шапка только у первой, текст цел', () => {
  const texts = [
    'слово '.repeat(10000), '&'.repeat(30000), `${'a & b < c\n'.repeat(5000)}`, `\`\`\`\n${'<&>'.repeat(9000)}\n\`\`\``,
    '- x\n'.repeat(1200),
  ];
  for (const text of texts) {
    const parts = renderParts(text, { header: '[имя]\n\n' });
    for (const p of parts) {
      assert.ok(p.plain.trim(), 'часть не пустая');
      assert.ok(p.html !== null && p.html.length <= 32768, `html ${p.html?.length}`);
      assert.ok((p.html.match(/<(p|h\d|pre|li|tr|blockquote|details|ul|ol|table|hr)\b/g) ?? []).length <= 500, 'блоков больше 500');
    }
    assert.ok(parts[0].html.startsWith('<p><code>имя</code></p>') && parts[0].plain.startsWith('[имя]\n\n'));
    assert.ok(parts.slice(1).every((p) => !p.html.includes('<code>имя</code>') && !p.plain.startsWith('[имя]')), 'шапка только у первой');
  }
  assert.equal(renderParts('- x\n'.repeat(1200)).map((p) => p.html).join('').match(/<li>x/g).length, 1200);
});

test('нарезка: пустое тело - только простой текст', () => {
  assert.deepEqual(renderParts('```\n```', { header: '[s]\n\n' }), [{ html: null, plain: '[s]\n\n```\n```' }]);
});

test('отказ Telegram: любой 400, а не обрыв и не другой код', () => {
  assert.ok(isRefusal(new TelegramError("telegram sendRichMessage: 400 Bad Request: can't parse rich message", { code: 400 })));
  assert.ok(isRefusal(new TelegramError('telegram sendRichMessage: 400 Bad Request: chat not found', { code: 400 })));
  assert.ok(!isRefusal(new TelegramError('telegram sendRichMessage: 429 Too Many Requests', { code: 429 })));
  assert.ok(!isRefusal(new TelegramError('telegram sendRichMessage: timeout', { delivered: null, code: 400 })));
});

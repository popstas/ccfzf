// Markdown агента → HTML Telegram (cli/lib/bot/format.mjs) и нарезка с ним.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, isParseError, mdToHtml, renderParts, splitFenced } from '../../cli/lib/bot/format.mjs';
import { TelegramError } from '../../cli/lib/bot/api.mjs';

test('жирный, курсив, код, ссылка, заголовок', () => {
  assert.equal(mdToHtml('**1.** Мержим?'), '<b>1.</b> Мержим?');
  assert.equal(mdToHtml('__важно__, да'), '<b>важно</b>, да');
  assert.equal(mdToHtml('*курсив* и _тоже_.'), '<i>курсив</i> и <i>тоже</i>.');
  assert.equal(mdToHtml('запусти `npm test`'), 'запусти <code>npm test</code>');
  assert.equal(mdToHtml('``a ` b``'), '<code>a ` b</code>');
  assert.equal(mdToHtml('[PR #5](https://github.com/x/y?a=1&b=2)'), '<a href="https://github.com/x/y?a=1&amp;b=2">PR #5</a>');
  assert.equal(mdToHtml('[**PR**](https://x.y)'), '<a href="https://x.y"><b>PR</b></a>');
  assert.equal(mdToHtml('## Итог **сессии** ##'), '<b>Итог сессии</b>');
  assert.equal(mdToHtml('# Про C#'), '<b>Про C#</b>');
});

test('вложенность: code не внутри b/i и a — соседние теги', () => {
  assert.equal(mdToHtml('**жирный с `код`**'), '<b>жирный с </b><code>код</code>');
  assert.equal(mdToHtml('**a `x` b**'), '<b>a </b><code>x</code><b> b</b>');
  assert.equal(mdToHtml('**жирный _и курсив_**'), '<b>жирный <i>и курсив</i></b>');
  assert.equal(mdToHtml('[см. `x`](https://x.y)'), '<a href="https://x.y">см. x</a>');
  // Перекрёстная разметка не даёт перекрёстных тегов.
  const h = mdToHtml('*a **b* c**');
  assert.equal(h, '*a <b>b* c</b>');
});

test('экранирование: & < > в тексте, коде и шапке', () => {
  assert.equal(mdToHtml('a < b && c > d'), 'a &lt; b &amp;&amp; c &gt; d');
  assert.equal(mdToHtml('`<div>&`'), '<code>&lt;div&gt;&amp;</code>');
  assert.equal(mdToHtml('<b>не тег</b>'), '&lt;b&gt;не тег&lt;/b&gt;');
  assert.equal(escapeHtml('[a<b&c>]'), '[a&lt;b&amp;c&gt;]');
  const [p] = renderParts('текст', { header: '[a<&>]\n\n' });
  assert.equal(p.html, '[a&lt;&amp;&gt;]\n\nтекст');
  assert.equal(p.plain, '[a<&>]\n\nтекст');
});

test('сомнительное не форматируется: пути, глобы, snake_case, арифметика, списки', () => {
  for (const t of [
    'snake_case_name', 'MAX_INPUT_LEN', '2*3', '2 * 3 * 4', 'a*b*c', 'tests/cli/**/*.test.mjs',
    'a/*.js b/*.py', '__init__.py', 'метод __init__ класса', "if __name__ == '__main__':", 'a/**/b/**/c', '* пункт списка', '- a) Да (рекомендую)', '~/.ccfzf/_tmp_/x',
  ]) assert.equal(mdToHtml(t), escapeHtml(t), t);
  assert.equal(mdToHtml('см. https://x.y/_a_/b'), 'см. https://x.y/_a_/b');
});

test('блок кода: <pre>, язык, разметка внутри не разбирается', () => {
  assert.equal(mdToHtml('```js\nif (a<b && c) { **x** }\n```'), '<pre><code class="language-js">if (a&lt;b &amp;&amp; c) { **x** }</code></pre>');
  assert.equal(mdToHtml('до\n```\n_x_ `y`\n```\nпосле **z**'), 'до\n<pre>_x_ `y`</pre>\nпосле <b>z</b>');
  // Незакрытый — закрывается в конце; пустой — пропадает.
  assert.equal(mdToHtml('```sh\nls <x>'), '<pre><code class="language-sh">ls &lt;x&gt;</code></pre>');
  assert.equal(mdToHtml('a\n```\n```\nb'), 'a\nb');
});

test('пустые строки между абзацами сохраняются', () => {
  assert.equal(mdToHtml('Абзац один.\n\nАбзац **два**.\n\n\nТри'), 'Абзац один.\n\nАбзац <b>два</b>.\n\n\nТри');
  const [p] = renderParts('a\n\nb', { header: '[s]\n\n' });
  assert.equal(p.html, '[s]\n\na\n\nb');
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
  assert.ok(html.at(-1).endsWith('Конец <b>жирный</b>'));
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

test('нарезка: HTML части ≤ 4096 и исходник ≤ 4096 даже при раздувании', () => {
  for (const text of ['&'.repeat(4000), '<'.repeat(9000), `${'a & b < c\n'.repeat(1500)}`, `\`\`\`\n${'<&>'.repeat(3000)}\n\`\`\``]) {
    const parts = renderParts(text, { header: '[имя]\n\n' });
    for (const p of parts) {
      assert.ok(p.plain.trim(), 'часть не пустая');
      assert.ok(p.plain.length <= 4096, `plain ${p.plain.length}`);
      if (p.html !== null) assert.ok(p.html.length <= 4096, `html ${p.html.length}`);
    }
    assert.ok(parts[0].plain.startsWith('[имя]\n\n'));
    assert.ok(parts.slice(1).every((p) => !p.plain.startsWith('[имя]')), 'шапка только у первой');
  }
});

test('отказ разбора: только 400 can\'t parse entities', () => {
  assert.ok(isParseError(new TelegramError("telegram sendMessage: 400 Bad Request: can't parse entities: unclosed tag", { code: 400 })));
  assert.ok(!isParseError(new TelegramError('telegram sendMessage: 400 Bad Request: chat not found', { code: 400 })));
  assert.ok(!isParseError(new TelegramError("telegram sendMessage: can't parse entities", { delivered: null })));
});

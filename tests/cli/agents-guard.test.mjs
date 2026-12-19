// Сторож: развилки по агенту живут в таблице cli/lib/agents.mjs и адаптерах шины. Литерал 'claude' / 'codex' /
// 'agy' в сравнении вне них - только значение провода из списка ниже; карта «агент → ...» - только под perAgent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI_DIR = fileURLToPath(new URL('../../cli', import.meta.url));
const AGENT = '(claude|codex|agy)';
const COMPARE = [
  new RegExp(`[!=]==?\\s*['"]${AGENT}['"]`),
  new RegExp(`['"]${AGENT}['"]\\s*[!=]==?`),
  new RegExp(`case\\s+['"]${AGENT}['"]`),
  /\[\s*['"](codex|agy)['"]\s*,\s*['"](codex|agy)['"]\s*\]\.includes/,
];
const MAP_KEY = new RegExp(`^\\s*${AGENT}\\s*:`);

// Разрешённые строки: значения провода и имена, а не развилки по агенту.
const ALLOWED = [
  { file: 'lib/commands/msg-hook.mjs', pattern: /rest\[0\] === 'claude'/, why: 'имя подкоманды msg hook claude: быстрый выход только для его адаптера' },
  { file: 'lib/commands/session-end.mjs', pattern: /st\?\.source === '(agy|codex)'/, why: 'значение source в state.json (пишет хук)' },
  { file: 'lib/commands/session-end.mjs', pattern: /(proc\.comm|proc\.argv\[0\] \?\? ''\)) === 'agy'/, why: 'removed in Task 8' },
  { file: 'lib/commands/deploy.mjs', pattern: /(comm|argv0\.split\('\/'\)\.pop\(\)) === 'agy'/, why: 'removed in Task 8' },
  { file: 'lib/commands/session-close.mjs', pattern: /(record\?\.agent|member\?\.tool) === '(codex|agy)'/, why: 'removed in Task 9' },
  { file: 'lib/stats.mjs', pattern: /r\.role === 'codex'/, why: 'removed in Task 10' },
  { file: 'lib/spend.mjs', pattern: /(c\.agent|r\.role|sr) === 'codex'/, why: 'removed in Task 10' },
  { file: 'lib/tree-cost.mjs', pattern: /(n\.agent !==|n\.agent ===|s\.reason ===) 'codex'/, why: 'removed in Task 10' },
];

const files = readdirSync(CLI_DIR, { recursive: true })
  .map((f) => f.split('\\').join('/'))
  .filter((f) => f.endsWith('.mjs') && f !== 'lib/agents.mjs' && !f.startsWith('lib/bus/adapters/'))
  .sort();

const indent = (line) => line.length - line.trimStart().length;

// Строка, открывающая объект с этим ключом: ближайшая выше с меньшим отступом.
function opener(lines, i) {
  for (let j = i - 1; j >= 0; j -= 1) {
    if (lines[j].trim() && indent(lines[j]) < indent(lines[i])) return lines[j];
  }
  return '';
}

function violations(file) {
  const lines = readFileSync(join(CLI_DIR, file), 'utf8').split('\n');
  return lines.flatMap((line, i) => {
    if (line.trim().startsWith('//')) return [];
    const bad = COMPARE.some((re) => re.test(line)) || (MAP_KEY.test(line) && !opener(lines, i).includes('perAgent('));
    return bad ? [{ file, at: `${file}:${i + 1}`, line: line.trim() }] : [];
  });
}

const allows = (entry, v) => entry.file === v.file && entry.pattern.test(v.line);

test('литералы агентов - только в таблице, адаптерах и списке значений провода', () => {
  const found = files.flatMap(violations);
  const bad = found.filter((v) => !ALLOWED.some((a) => allows(a, v)));
  assert.deepEqual(bad.map((v) => `${v.at}  ${v.line}`), []);
  const stale = ALLOWED.filter((a) => !found.some((v) => allows(a, v)));
  assert.deepEqual(stale.map((a) => `${a.file} ${a.pattern}`), [], 'запись списка не совпала ни с одной строкой');
});

test('сторож видит развилку и карту без perAgent', () => {
  for (const line of ["if (x === 'codex') {", "if ('agy' !== x) {", "case 'claude':", "['codex', 'agy'].includes(x)"]) {
    assert.ok(COMPARE.some((re) => re.test(line)), line);
  }
  const lines = ['const M = {', '  codex: 1,', '};', 'const N = perAgent({', '  codex: {', '    a: 1,', '  },', '  agy: {'];
  assert.equal(opener(lines, 1).includes('perAgent('), false);
  assert.equal(opener(lines, 4).includes('perAgent('), true);
  assert.equal(opener(lines, 7).includes('perAgent('), true);
});

// tree, команды окон и type не грузят адаптеры шины: проверки «вызывающий - codex/agy» живут в таблице агентов.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LIB = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli', 'lib');

// Отдельный node: что из адаптеров шины загрузилось при импорте модуля и кто это потянул.
function adaptersLoadedBy(file) {
  const script = `
    import { registerHooks } from 'node:module';
    const seen = [];
    registerHooks({ resolve(spec, ctx, next) {
      const r = next(spec, ctx);
      if (r.url.includes('/cli/lib/bus/adapters/')) seen.push(r.url.split('/cli/')[1] + ' <- ' + ctx.parentURL.split('/cli/')[1]);
      return r;
    } });
    await import(${JSON.stringify(pathToFileURL(join(LIB, file)).href)});
    process.stdout.write(JSON.stringify(seen));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('проверка ловит загрузку адаптеров', () => {
  assert.notDeepEqual(adaptersLoadedBy('bus-sessions.mjs'), []);
});

for (const file of [
  'commands/tree.mjs', 'commands/window-focus.mjs', 'commands/window-layout.mjs', 'commands/window-place.mjs',
  'commands/window-icon.mjs', 'commands/window-icons.mjs', 'commands/window-taskbar.mjs', 'commands/snapshot.mjs',
  'commands/session-open.mjs', 'commands/session-mark.mjs', 'commands/session-type.mjs', 'commands/session-compact.mjs',
  'type-session.mjs',
]) {
  test(`${file} не грузит адаптеры шины`, () => assert.deepEqual(adaptersLoadedBy(file), []));
}

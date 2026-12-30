// Отложенные сессии (cli/lib/snoozed.mjs): кого откладывали и когда это видели в последний раз -
// для пометки `snoozed` в divergence.jsonl и отсева ждущих в hooks/away.py.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_TMP } from './tmp.mjs';
import { createSnoozed } from '../../cli/lib/snoozed.mjs';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const NOW = 1_800_000_000;
const DAY = 24 * 3600;

function world(t) {
  const dir = mkdtempSync(join(TEST_TMP, 'snoozed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    HOME: dir, CCFZF_HINTS_DIR: join(dir, 'hints'), CLAUDE_WT_STATE_DIR: join(dir, 'state'), CCFZF_WINDOWS_DIR: join(dir, 'windows'),
  };
  mkdirSync(env.CLAUDE_WT_STATE_DIR);
  mkdirSync(env.CCFZF_WINDOWS_DIR);
  const w = {
    env, now: NOW,
    snooze: (id, data) => writeFileSync(join(env.CLAUDE_WT_STATE_DIR, `${id}.snooze.json`), typeof data === 'string' ? data : JSON.stringify(data)),
    tracker: (name, data) => writeFileSync(join(env.CCFZF_WINDOWS_DIR, name), typeof data === 'string' ? data : JSON.stringify(data)),
    async sweep() {
      await createSnoozed(env, { now: () => w.now }).sweep();
      return JSON.parse(readFileSync(join(env.CCFZF_HINTS_DIR, 'snoozed.json'), 'utf8'));
    },
  };
  return w;
}

test('просьба агента и отсрочка из трекера, в том числе часовой давности', async (t) => {
  const w = world(t);
  w.snooze(A, { until: NOW + 600, at: NOW - 10 });
  w.tracker('popstas-nb.json', { generated: NOW - 3600, snoozed: { [B]: NOW + 900 }, windows: {} });
  assert.deepEqual(await w.sweep(), { [A]: { until: NOW + 600, seen: NOW }, [B]: { until: NOW + 900, seen: NOW } });
});

test('два источника - больший until', async (t) => {
  const w = world(t);
  w.snooze(A, { until: NOW + 600, at: NOW });
  w.tracker('a.json', { snoozed: { [A]: NOW + 1200 } });
  w.tracker('b.json', { snoozed: { [A]: NOW + 60 } });
  assert.deepEqual(await w.sweep(), { [A]: { until: NOW + 1200, seen: NOW } });
});

test('срок прошёл или снят - seen не растёт, снятая раньше срока кончается на seen, запись живёт 7 дней', async (t) => {
  const w = world(t);
  w.snooze(A, { until: NOW + 600, at: NOW });
  w.tracker('a.json', { snoozed: { [B]: NOW + 60 } });
  await w.sweep();
  unlinkSync(join(w.env.CLAUDE_WT_STATE_DIR, `${A}.snooze.json`));
  w.now = NOW + 120;
  assert.deepEqual(await w.sweep(), { [A]: { until: NOW, seen: NOW }, [B]: { until: NOW + 60, seen: NOW } });
  w.now = NOW + 7 * DAY + 1;
  assert.deepEqual(await w.sweep(), {});
});

test('кривые значения пропускаются', async (t) => {
  const w = world(t);
  w.snooze(A, '{');
  w.snooze(B, { until: 'завтра' });
  w.tracker('a.json', { snoozed: { [B]: String(NOW + 60), '../x': NOW + 60, [A]: null } });
  w.tracker('b.json', '[1');
  w.tracker('c.json', { snoozed: [NOW + 60] });
  assert.deepEqual(await w.sweep(), {});
});

test('битый прежний файл и пустой мир', async (t) => {
  const w = world(t);
  mkdirSync(w.env.CCFZF_HINTS_DIR);
  writeFileSync(join(w.env.CCFZF_HINTS_DIR, 'snoozed.json'), '{"x":');
  assert.deepEqual(await w.sweep(), {});
});

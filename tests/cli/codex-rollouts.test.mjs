// Чтение rollout-файлов codex (cli/lib/codex-rollouts.mjs): фикстуры - синтетические, tests/cli/codex-fixtures.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_TMP } from './tmp.mjs';
import { findRolloutById, listRollouts, readRollout, rolloutsDir } from '../../cli/lib/codex-rollouts.mjs';
import { codexRolloutState, isCodexRolloutBusy } from '../../cli/lib/codex-busy.mjs';
import { idN, planPromptText, reviewPromptText, writeRollout } from './codex-fixtures.mjs';

function withDir(fn) {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-rollouts-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const R1 = 1796603814; // resets_at окна 5 ч
const W1 = 1796892389; // resets_at недельного окна

test('readRollout: ревью - id, cwd, git, модель, токены, квота, промпт ревью, итог', () => withDir((dir) => {
  const f = writeRollout(dir, {
    id: idN(1), start: '2026-12-02T10:00:00Z', cwd: '/work/demo', model: 'gpt-6.2-sol', effort: 'high',
    prompts: [reviewPromptText()], text: 'MINOR: a.js:3 - nit\n',
    snaps: [{ p: [40, R1], s: [50, W1] }, { p: [44, R1], s: [51, W1] }, { p: [47, R1], s: [51, W1] }],
    tokens: [{ input: 1000, cached: 500, output: 10 }, { input: 3000, cached: 2000, output: 40, reasoning: 5 }, { input: 5000, cached: 4000, output: 90, reasoning: 20 }],
  });
  const r = readRollout(f);
  assert.equal(r.id, idN(1));
  assert.equal(r.originator, 'codex_exec');
  assert.equal(r.cwd, '/work/demo');
  assert.equal(r.git.repositoryUrl, 'git@github.com:demo/app.git');
  assert.equal(r.git.branch, 'feat/demo');
  assert.equal(r.model, 'gpt-6.2-sol');
  assert.equal(r.effort, 'high');
  assert.deepEqual(r.tokens, { input: 5000, cached: 4000, output: 90, reasoning: 20 });
  assert.equal(r.quota.primary.start, 40);
  assert.equal(r.quota.primary.end, 47);
  assert.equal(r.quota.primary.used, 7);
  assert.equal(r.quota.secondary.used, 1);
  assert.equal(r.isReviewPrompt, true);
  assert.equal(r.completed, true);
  assert.equal(r.error, null);
  assert.equal(r.lastAgentText, 'MINOR: a.js:3 - nit\n');
  assert.equal(r.startAt, '2026-12-02T10:00:00.000Z');
  assert.equal(r.durationMs, 7000);
}));

test('readRollout: прочий codex_exec и codex-tui - не ревью', () => withDir((dir) => {
  const a = readRollout(writeRollout(dir, { id: idN(2), start: '2026-12-02T10:00:00Z', prompts: ['Fix the bug in a.js'], snaps: [{ p: [1, R1] }] }));
  assert.equal(a.isReviewPrompt, false);
  const b = readRollout(writeRollout(dir, { id: idN(3), start: '2026-12-02T11:00:00Z', originator: 'codex-tui' }));
  assert.equal(b.originator, 'codex-tui');
  assert.equal(b.isReviewPrompt, false);
}));

test('readRollout: ревью плана - тоже ревью, промпт отдаётся для разбора', () => withDir((dir) => {
  const r = readRollout(writeRollout(dir, { id: idN(4), start: '2026-12-02T10:00:00Z', prompts: [planPromptText()] }));
  assert.equal(r.isReviewPrompt, true);
  assert.match(r.reviewPrompt, /Review the implementation plan at \/work\/demo\/docs\/plan\.md/);
}));

test('readRollout: сброс окна посередине (другой resets_at) - used null, даже если процент вырос', () => withDir((dir) => {
  const r = readRollout(writeRollout(dir, {
    id: idN(5), start: '2026-12-02T10:00:00Z',
    snaps: [{ p: [20, R1], s: [30, W1] }, { p: [35, R1 + 18000], s: [31, W1] }],
  }));
  assert.equal(r.quota.primary.start, 20);
  assert.equal(r.quota.primary.end, 35);
  assert.equal(r.quota.primary.used, null);
  assert.equal(r.quota.secondary.used, 1);
}));

test('readRollout: процент упал внутри окна - used null, не отрицательный', () => withDir((dir) => {
  const r = readRollout(writeRollout(dir, { id: idN(6), start: '2026-12-02T10:00:00Z', snaps: [{ p: [11, R1] }, { p: [4, R1] }] }));
  assert.equal(r.quota.primary.used, null);
}));

test('readRollout: resets_at дрожит на секунды внутри окна - это не сброс', () => withDir((dir) => {
  const r = readRollout(writeRollout(dir, { id: idN(7), start: '2026-12-02T10:00:00Z', snaps: [{ p: [10, R1] }, { p: [12, R1 + 2] }] }));
  assert.equal(r.quota.primary.used, 2);
}));

test('readRollout: один снимок квоты - не измерение, used null (не ноль)', () => withDir((dir) => {
  const r = readRollout(writeRollout(dir, { id: idN(40), start: '2026-12-02T10:00:00Z', snaps: [{ p: [10, R1], s: [5, W1] }] }));
  assert.equal(r.quota.primary.start, 10);
  assert.equal(r.quota.primary.used, null);
  assert.equal(r.quota.secondary.used, null);
}));

test('readRollout: без rate_limits - quota null; токены без info - tokens null', () => withDir((dir) => {
  const r = readRollout(writeRollout(dir, { id: idN(8), start: '2026-12-02T10:00:00Z' }));
  assert.equal(r.quota, null);
  assert.equal(r.tokens, null);
  const q = readRollout(writeRollout(dir, { id: idN(9), start: '2026-12-02T11:00:00Z', snaps: [null] }));
  assert.equal(q.quota, null);
}));

test('readRollout: снимок с null rate_limits среди прочих не ломает квоту', () => withDir((dir) => {
  const r = readRollout(writeRollout(dir, { id: idN(10), start: '2026-12-02T10:00:00Z', snaps: [null, { p: [5, R1] }, null, { p: [9, R1] }] }));
  assert.equal(r.quota.primary.used, 4);
}));

test('readRollout: лимит - error "limit" только из task_complete.error', () => withDir((dir) => {
  const lim = readRollout(writeRollout(dir, {
    id: idN(11), start: '2026-12-02T10:00:00Z', prompts: [reviewPromptText()],
    error: 'You’ve hit your usage limit. Try again at 7:36 PM.', errorInfo: 'usage_limit_exceeded',
  }));
  assert.equal(lim.error, 'limit');
  assert.equal(lim.lastAgentText, null);
  const other = readRollout(writeRollout(dir, { id: idN(12), start: '2026-12-02T11:00:00Z', error: 'stream disconnected' }));
  assert.equal(other.error, 'stream disconnected');
  // Слова про лимит в ответе агента - не ошибка запуска.
  const talk = readRollout(writeRollout(dir, { id: idN(13), start: '2026-12-02T12:00:00Z', text: 'MINOR: a.js:1 - says "You’ve hit your usage limit" in a message' }));
  assert.equal(talk.error, null);
}));

test('readRollout: недописанный файл - строки целые читаются, обрезанная пропускается, без исключения', () => withDir((dir) => {
  const r = readRollout(writeRollout(dir, {
    id: idN(14), start: '2026-12-02T10:00:00Z', prompts: [reviewPromptText()], snaps: [{ p: [1, R1] }, { p: [3, R1] }], tokens: [{ input: 10 }, { input: 20 }],
    cut: true,
  }));
  assert.notEqual(r, null);
  assert.equal(r.id, idN(14));
  assert.equal(r.completed, false);
  assert.equal(r.tokens.input, 20);
  assert.equal(r.quota.primary.used, 2);
}));

test('readRollout: нет файла или нет session_meta - null', () => withDir((dir) => {
  assert.equal(readRollout(join(dir, 'nope.jsonl')), null);
}));

test('rolloutsDir: CODEX_HOME, иначе ~/.codex', () => {
  assert.equal(rolloutsDir({ CODEX_HOME: '/x/codex', HOME: '/h' }), '/x/codex/sessions');
  assert.equal(rolloutsDir({ HOME: '/h' }), '/h/.codex/sessions');
});

test('listRollouts: sinceMs отбрасывает каталоги дней раньше, по пути, а не по mtime', () => withDir((dir) => {
  const old = writeRollout(dir, { id: idN(20), start: '2026-11-20T10:00:00Z', mtime: '2026-12-05T10:00:00Z' });
  const near = writeRollout(dir, { id: idN(21), start: '2026-12-02T10:00:00Z' });
  const late = writeRollout(dir, { id: idN(22), start: '2026-12-04T10:00:00Z' });
  const all = listRollouts(dir);
  assert.deepEqual(all, [old, near, late]);
  assert.deepEqual(listRollouts(dir, { sinceMs: Date.parse('2026-12-02T00:00:00Z') }), [near, late]);
  assert.deepEqual(listRollouts(dir, { sinceMs: Date.parse('2026-12-01T00:00:00Z'), untilMs: Date.parse('2026-12-03T00:00:00Z') }), [near]);
  assert.deepEqual(listRollouts(join(dir, 'нет')), []);
}));

test('findRolloutById: id из имени файла подтверждается session_meta', () => withDir((dir) => {
  writeRollout(dir, { id: idN(30), start: '2026-12-02T10:00:00Z' });
  writeRollout(dir, { id: idN(31), start: '2026-12-02T10:05:00Z' });
  assert.equal(findRolloutById(dir, idN(31))?.id, idN(31));
  assert.equal(findRolloutById(dir, idN(32)), null);
  assert.equal(findRolloutById(dir, 'не-id'), null);
}));

test('readRollout: обрезанная последняя запись, кончающаяся на внутреннюю }, не сдвигает конец запуска', () => withDir((dir) => {
  const f = writeRollout(dir, { id: idN(50), start: '2026-12-02T10:00:00Z', snaps: [{ p: [1, R1] }, { p: [2, R1] }] });
  const before = readRollout(f);
  // Запись оборвана перед закрывающей скобкой: строка начинается с { и кончается на }, но не разбирается.
  appendFileSync(f, '{"timestamp":"2026-12-02T10:30:00.000Z","type":"event_msg","payload":{"type":"x","a":{}}');
  const after = readRollout(f);
  assert.equal(after.endAt, before.endAt);
  assert.equal(after.durationMs, before.durationMs);
  // Целая запись без \n в конце - берётся.
  const g = writeRollout(dir, { id: idN(51), start: '2026-12-02T11:00:00Z' });
  appendFileSync(g, '{"timestamp":"2026-12-02T11:30:00.000Z","type":"event_msg","payload":{"type":"x"}}');
  assert.equal(readRollout(g).endAt, '2026-12-02T11:30:00.000Z');
}));

test('codexRolloutState: task_started -> active, task_complete -> review, turn_aborted -> idle, иначе null', () => withDir((dir) => {
  const env = { CODEX_HOME: dir };
  const sessions = join(dir, 'sessions');
  const writeEvent = (n, kind) => {
    const id = idN(n);
    const f = writeRollout(sessions, { id, start: '2026-12-02T10:00:00Z', snaps: [] });
    if (kind) appendFileSync(f, `${JSON.stringify({ type: 'event_msg', payload: { type: kind } })}\n`);
    return id;
  };
  const started = writeEvent(60, 'task_started');
  assert.equal(codexRolloutState(env, started), 'active');
  assert.equal(isCodexRolloutBusy(env, started), true);

  const completed = writeEvent(61, 'task_complete');
  assert.equal(codexRolloutState(env, completed), 'review');
  assert.equal(isCodexRolloutBusy(env, completed), false);

  const aborted = writeEvent(62, 'turn_aborted');
  assert.equal(codexRolloutState(env, aborted), 'idle');
  assert.equal(isCodexRolloutBusy(env, aborted), false);

  assert.equal(codexRolloutState(env, idN(99)), null);
  assert.equal(isCodexRolloutBusy(env, idN(99)), false);

  const cleanId = idN(66);
  const cleanDir = join(sessions, '2026', '12', '03');
  mkdirSync(cleanDir, { recursive: true });
  writeFileSync(
    join(cleanDir, `rollout-2026-12-03T11-00-00-${cleanId}.jsonl`),
    `${JSON.stringify({ type: 'session_meta', payload: { id: cleanId } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'token_count' } })}\n`,
  );
  assert.equal(codexRolloutState(env, cleanId), null);
  assert.equal(isCodexRolloutBusy(env, cleanId), false);
}));

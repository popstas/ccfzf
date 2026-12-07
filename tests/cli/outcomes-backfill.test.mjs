// История журналов prs.jsonl и messages.jsonl (cli/scripts/outcomes-backfill.mjs, cli/lib/outcomes-history.mjs):
// синтетические транскрипты в каталоге теста; живые ~/.claude/projects и ~/.ccfzf не читаются - все пути заданы.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_TMP } from './tmp.mjs';
import { HEAD, KID, KID2, PEER, transcript } from './transcript-fixtures.mjs';
import { buildHistory, listTranscripts, prFromBash, parseAddress, questionsFlags, resolveSend } from '../../cli/lib/outcomes-history.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli', 'scripts', 'outcomes-backfill.mjs');
const URL = 'https://github.com/demo/app/pull/7';
const SOCK = (pid) => `uds:/run/user/1000/cc-socks/${pid}.sock`;
const QUESTIONS = 'Отчёт.\n\n**1.** Мержим?\n- a) да (рекомендую)\n- b) нет';

function world() {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-obf-'));
  const w = {
    dir, projects: join(dir, 'projects'), children: join(dir, 'children'), heads: join(dir, 'heads'),
    prs: join(dir, 'stats', 'prs.jsonl'), messages: join(dir, 'stats', 'messages.jsonl'), worktrees: join(dir, 'worktrees.json'),
  };
  mkdirSync(w.children);
  mkdirSync(w.heads);
  w.cleanup = () => rmSync(dir, { recursive: true, force: true });
  w.child = (rec) => writeFileSync(join(w.children, `${rec.sessionId}.json`), JSON.stringify({ createdAt: Date.parse('2026-12-02T00:00:00Z') / 1000, cwd: '/work/demo', ...rec }));
  w.head = (rec) => writeFileSync(join(w.heads, `${rec.sessionId}.json`), JSON.stringify(rec));
  w.read = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  w.run = (...extra) => {
    const r = spawnSync(process.execPath, [SCRIPT, '--projects', w.projects, '--children', w.children, '--heads', w.heads,
      '--prs-file', w.prs, '--messages-file', w.messages, '--worktrees', w.worktrees, '--since', '2026-12-01', ...extra],
    { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, HOME: w.dir, TZ: 'UTC' } });
    const m = /prs added (\d+), messages added (\d+), unresolved (\d+)/.exec(r.stdout);
    return { ...r, prs: m ? Number(m[1]) : null, msgs: m ? Number(m[2]) : null, unresolved: m ? Number(m[3]) : null };
  };
  return w;
}

test('PR ребёнка, письма вверх и вниз; повторный прогон добавляет 0', () => {
  const w = world();
  try {
    w.child({ sessionId: KID, name: '.kid', head: 'demo-head', headId: HEAD });
    w.head({ sessionId: HEAD, name: 'demo-head' });
    transcript().intro('demo-head', HEAD)
      .received(SOCK(100), 'demo-head', 'Задание: сделай X')
      .prCreate(URL, { command: 'cd ../app-x && gh pr create --head feat/x --title t --body b', cwd: '/work/demo' })
      .send('demo-head', QUESTIONS)
      .send('demo-head', 'Готово, PR открыт')
      .write(w.projects, KID);
    transcript().send('.kid', 'Задание: сделай X').write(w.projects, HEAD);
    const r = w.run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([r.prs, r.msgs, r.unresolved], [1, 3, 0], r.stdout);
    const [pr] = w.read(w.prs);
    assert.equal(pr.url, URL);
    assert.equal(pr.repo, 'demo/app');
    assert.equal(pr.number, 7);
    assert.equal(pr.branch, 'feat/x');
    assert.equal(pr.branchSource, 'command');
    assert.equal(pr.sessionId, KID);
    assert.equal(pr.headId, HEAD);
    assert.equal(pr.backfill, true);
    const msgs = w.read(w.messages);
    assert.deepEqual(msgs.map((m) => [m.dir, m.fromId, m.toId, m.questions]),
      [['down', HEAD, KID, false], ['up', KID, HEAD, true], ['up', KID, HEAD, false]]);
    assert.ok(msgs.every((m) => m.backfill === true && typeof m.toolUseId === 'string' && !('message' in m)));
    const again = w.run();
    assert.deepEqual([again.prs, again.msgs], [0, 0], again.stdout);
    assert.equal(w.read(w.messages).length, 3);
  } finally { w.cleanup(); }
});

test('--dry-run журналы не трогает', () => {
  const w = world();
  try {
    w.child({ sessionId: KID, name: '.kid', headId: HEAD });
    transcript().prCreate(URL).send('.kid-head-unknown', 'x').write(w.projects, KID);
    const r = w.run('--dry-run');
    assert.equal(r.prs, 1);
    assert.ok(!existsSync(w.prs) && !existsSync(w.messages));
  } finally { w.cleanup(); }
});

test('граница форка: события до последнего вступления форка - чужие; субагенты и сбои - не в счёт', () => {
  const w = world();
  try {
    w.child({ sessionId: KID, name: '.kid', headId: HEAD });
    w.head({ sessionId: HEAD, name: 'demo-head' });
    transcript()
      .send('demo-head', 'копия истории head до форка')
      .prCreate('https://github.com/demo/app/pull/1')
      .fork()
      .send('demo-head', 'из субагента', { sidechain: true })
      .send('demo-head', 'отказано', { result: { success: false } })
      .send('demo-head', 'ошибка', { result: 'Error: no agent', isError: true })
      .prCreate('https://github.com/demo/app/pull/2', { result: { stdout: 'a pull request for branch "x" already exists:\nhttps://github.com/demo/app/pull/2\n', stderr: '' } })
      .send('demo-head', 'после форка')
      .write(w.projects, KID);
    // Каталог субагентов глубже - не читается.
    transcript().send('demo-head', 'субагент').write(join(w.projects, '-work-demo', KID), KID, 'subagents');
    const r = w.run();
    assert.deepEqual([r.prs, r.msgs], [0, 1], r.stdout);
    assert.equal(w.read(w.messages)[0].dir, 'up');
  } finally { w.cleanup(); }
});

test('uds: адресат - по письмам, пришедшим отправителю; неизвестный сокет - unresolved', () => {
  const w = world();
  try {
    w.child({ sessionId: KID, name: '.kid', headId: HEAD });
    w.head({ sessionId: HEAD, name: 'demo-head' });
    transcript()
      .received(SOCK(100), 'demo-head', 'Задание', { queued: true })
      .send(SOCK(100), 'готово, отчёт')
      .send(SOCK(999), 'кому-то')
      .write(w.projects, KID);
    transcript()
      .received(SOCK(200), '.kid', 'готово, отчёт', { at: '2026-12-03T10:10:00Z' })
      .send(SOCK(200), 'принято, доделай Y')
      .write(w.projects, HEAD);
    const r = w.run();
    assert.equal(r.unresolved, 1, r.stdout);
    assert.deepEqual(w.read(w.messages).map((m) => [m.fromId, m.dir]), [[KID, 'up'], [HEAD, 'down']]);
  } finally { w.cleanup(); }
});

test('переименованный head: ребёнок видел только новое имя - связь по тексту письма head', () => {
  const w = world();
  try {
    w.child({ sessionId: KID, name: '.kid', head: 'old-name', headId: HEAD });
    transcript().send('.kid', 'Задание по проекту Z, подробно в файле').write(w.projects, HEAD);
    transcript()
      .received(SOCK(300), 'new-name', 'Задание по проекту Z, подробно в файле', { at: '2026-12-03T10:05:00Z' })
      .send('new-name', 'Отчёт по Z')
      .write(w.projects, KID);
    const r = w.run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(w.read(w.messages).map((m) => [m.fromId, m.dir]), [[HEAD, 'down'], [KID, 'up']]);
  } finally { w.cleanup(); }
});

test('одинаковые имена двух детей - unresolved; письмо соседу - не пара', () => {
  const w = world();
  try {
    w.child({ sessionId: KID, name: '.twin', headId: HEAD });
    w.child({ sessionId: KID2, name: '.twin', headId: HEAD });
    w.child({ sessionId: PEER, name: '.peer', headId: 'aaaaaaaa-0000-4000-8000-0000000000ff' });
    transcript().send('.twin', 'кому из двух?').write(w.projects, HEAD);
    transcript().send('.peer', 'соседу').write(w.projects, KID);
    const r = w.run();
    assert.deepEqual([r.msgs, r.unresolved], [0, 1], r.stdout);
  } finally { w.cleanup(); }
});

test('живая строка хука важнее: тот же sessionId + toolUseId не дублируется', () => {
  const w = world();
  try {
    w.child({ sessionId: KID, name: '.kid', headId: HEAD });
    w.head({ sessionId: HEAD, name: 'demo-head' });
    transcript().send('demo-head', 'отчёт', { id: 'toolu_live' }).prCreate(URL).write(w.projects, KID);
    mkdirSync(dirname(w.messages), { recursive: true });
    writeFileSync(w.messages, `${JSON.stringify({ at: '2026-12-03T10:00:30.000Z', sessionId: KID, toolUseId: 'toolu_live', fromId: KID, toId: HEAD, dir: 'up', questions: false, source: 'hook' })}\n`);
    writeFileSync(w.prs, `${JSON.stringify({ at: '2026-12-03T10:05:00.000Z', sessionId: KID, url: URL, repo: 'demo/app', number: 7, source: 'hook' })}\n`);
    const r = w.run();
    assert.deepEqual([r.prs, r.msgs], [0, 0], r.stdout);
  } finally { w.cleanup(); }
});

test('проект удалённого worktree: по worktrees.json, иначе имя репо из ссылки', () => {
  const w = world();
  try {
    w.child({ sessionId: KID, name: '.kid', headId: HEAD });
    writeFileSync(w.worktrees, JSON.stringify({ '/gone/demo-x': { main: '/work/demo-main', branch: 'feat/x' } }));
    transcript()
      .prCreate('https://github.com/demo/app/pull/8', { cwd: '/gone/demo-x/sub' })
      .prCreate('https://github.com/demo/other/pull/9', { cwd: '/gone/unknown-wt' })
      .write(w.projects, KID);
    w.run();
    assert.deepEqual(w.read(w.prs).map((p) => [p.number, p.project]), [[8, 'demo-main'], [9, 'other']]);
  } finally { w.cleanup(); }
});

test('события раньше --since не берутся', () => {
  const w = world();
  try {
    w.child({ sessionId: KID, name: '.kid', headId: HEAD });
    transcript().prCreate(URL, { at: '2026-11-20T10:00:00Z' }).write(w.projects, KID);
    assert.equal(w.run().prs, 0);
  } finally { w.cleanup(); }
});

test('prFromBash: структурный gitOperation, ссылка последней строкой, отказы', () => {
  assert.equal(prFromBash('gh pr create -t t', { stdout: '', gitOperation: { pr: { url: URL, action: 'created' } } }).number, 7);
  assert.equal(prFromBash('gh pr create -t t', { stdout: `Creating\n${URL}\n` }).repo, 'demo/app');
  assert.equal(prFromBash('gh pr create -t t', { stdout: `${URL}\nhttps://github.com/o/r/pull/2\n` }), null);
  assert.equal(prFromBash('gh pr create -t a; gh pr create -t b', { stdout: `${URL}\n` }), null);
  assert.equal(prFromBash('gh pr list', { stdout: `${URL}\n` }), null);
  assert.equal(prFromBash('gh pr create -t t', { stdout: `${URL}\n`, interrupted: true }), null);
  assert.equal(prFromBash('gh pr create -t t', { stdout: '', stderr: 'already exists', gitOperation: { pr: { url: URL, action: 'created' } } }), null);
  assert.deepEqual(parseAddress('name [3fa9c1]'), { name: 'name' });
  assert.deepEqual(parseAddress(SOCK(5)), { socket: '5.sock' });
});

test('resolveSend: сокет за двумя детьми (pid переиспользован) - не первое совпадение, а нерешённое письмо', () => {
  const sock = 'uds:/run/user/1000/cc-socks/200.sock';
  const r = resolveSend({ to: sock, at: '2026-12-03T12:00:00Z' }, {
    sender: HEAD,
    received: [
      { at: '2026-12-03T10:00:00Z', from: sock, fromName: '.kid', body: 'a' },
      { at: '2026-12-03T11:00:00Z', from: sock, fromName: '.kid2', body: 'b' },
    ],
    byId: new Map([[HEAD, { sessionId: HEAD, headId: null }]]),
    kidsOf: new Map([[HEAD, [{ sessionId: KID, name: '.kid' }, { sessionId: KID2, name: '.kid2' }]]]),
    names: new Map([[KID, new Set(['.kid'])], [KID2, new Set(['.kid2'])]]),
    known: new Map([[HEAD, new Map([[KID, new Set(['200.sock'])], [KID2, new Set(['200.sock'])]])]]),
  });
  assert.deepEqual(r, { unresolved: 'ambiguous' });
});

test('prFromBash: «gh pr create» в теле PR (кавычки, heredoc) - не вторая команда; две настоящие - отказ', () => {
  const url = 'https://github.com/demo/app/pull/5';
  const body = `gh pr create --title t --body "$(cat <<'EOF'\nхук ловит gh pr create и "gh pr create"\nEOF\n)"`;
  assert.equal(prFromBash(body, { stdout: `${url}\n` })?.number, 5);
  assert.equal(prFromBash("gh pr create --title 'about gh pr create' --body x", { stdout: `${url}\n` })?.number, 5);
  assert.equal(prFromBash('gh pr create -t a && gh pr create -t b', { stdout: `${url}\n` }), null);
  assert.equal(prFromBash('cd x &&  gh  pr   create -t a', { stdout: `${url}\n` })?.number, 5);
});

test('бэкфилл: gh  pr  create с несколькими пробелами находится; сбой разбора вопросов - письма up не пишутся', () => {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-obf-'));
  try {
    const projects = join(dir, 'projects');
    transcript().intro('co-x', HEAD).prCreate('https://github.com/demo/app/pull/7', { command: 'cd w &&  gh  pr   create -t a' }).write(projects, KID);
    const h = buildHistory({ transcripts: listTranscripts(projects), children: [], heads: [], recall: {}, sinceMs: 0 });
    assert.equal(h.prs.length, 1);
    const q = questionsFlags(['**1.** a?\n- a) x\n- b) y'], { python: join(dir, 'no-python') });
    assert.equal(q.flags, null);
    assert.match(q.warning, /questions unknown/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('resolveSend: сокет из known, но ребёнок создан после письма - не он', () => {
  const sock = 'uds:/run/user/1000/cc-socks/300.sock';
  const r = resolveSend({ to: sock, at: '2026-12-03T10:00:00Z' }, {
    sender: HEAD, received: [],
    byId: new Map([[HEAD, { sessionId: HEAD, headId: null }]]),
    kidsOf: new Map([[HEAD, [{ sessionId: KID, name: '.kid', createdAt: Date.parse('2026-12-03T12:00:00Z') / 1000 }]]]),
    names: new Map([[KID, new Set(['.kid'])]]),
    known: new Map([[HEAD, new Map([[KID, new Set(['300.sock'])]])]]),
  });
  assert.notDeepEqual(r, { dir: 'down', toId: KID });
});

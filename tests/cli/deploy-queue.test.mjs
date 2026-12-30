// deploy claim|release|check|status: захват цели выкатки (ADR 0002).
// Часть 5 из 5: deploy.test.mjs, deploy-check.test.mjs, deploy-wait.test.mjs, deploy-wait-holder.test.mjs, deploy-queue.test.mjs. Общее - deploy-world.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  A, B, HEAD, KID, T, env, dep, OLD, qenv, waiter, untilQueue, selfEntry,
} from './deploy-world.mjs';
import { until } from './bus-fake.mjs';

test('ждущий из чужого пространства pid: живёт по аренде renewed, просроченная — снимается', () => {
  const x = qenv();
  try {
    mkdirSync(x.dir, { recursive: true });
    const foreign = { ...selfEntry(B, 'feat/b'), pid: 999999, pidNs: 'pid:[1]' };
    writeFileSync(x.queueFile, JSON.stringify({ target: T, queue: [foreign] }));
    const fresh = dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    assert.equal(fresh.status, 1, 'аренда свежая — ждущий живой, обычный claim уступает');
    assert.equal(dep(['status', '--target', T], x.as(A)).json.targets[0].queue.length, 1);
    const stale = new Date(Date.now() - (3 * 5000 + 31000)).toISOString();
    writeFileSync(x.queueFile, JSON.stringify({ target: T, queue: [{ ...foreign, renewed: stale }] }));
    assert.equal(dep(['status', '--target', T], x.as(A)).json.targets[0].queue.length, 0);
    const r = dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    assert.equal(r.status, 0, r.stdout);
    assert.equal(existsSync(x.queueFile), false);
  } finally { x.w.cleanup(); }
});

test('срок --wait считается от начала команды: медленный снимок живости съел срок — захвата нет', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    const slow = join(x.w.dir, 'bin', 'claude-slow');
    writeFileSync(slow, `#!/bin/sh\nsleep 0.6\ncat '${join(x.w.dir, 'agents.json')}'\n`);
    chmodSync(slow, 0o755);
    const r = await waiter(x, B, 'feat/b', ['--timeout', '0.3'], { CLAUDE_BIN: slow }).done;
    assert.equal(r.status, 4, r.stdout + r.stderr);
    assert.equal(r.json.timedOut, true);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

test('второй claim --wait той же сессии не берёт захват потомка мимо проверки двойника', { timeout: 60000 }, async () => {
  const x = qenv({ children: [{ sessionId: KID, headId: B }] });
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    // Первый ждущий замирает на своём снимке claude agents (до блокировки цели), пока закрыта заслонка: иначе
    // под нагрузкой он успевал взять захват потомка раньше, чем двойник стартовал, и двойник обновлял уже свой.
    const gate = join(x.w.dir, 'gate');
    const held = join(x.w.dir, 'held');
    const gated = join(x.w.dir, 'bin', 'claude-gated');
    writeFileSync(gated, `#!/bin/sh\nwhile [ -e '${gate}' ]; do : > '${held}'; sleep 0.05; done\ncat '${join(x.w.dir, 'agents.json')}'\n`);
    chmodSync(gated, 0o755);
    const b = waiter(x, B, 'feat/b', [], { CLAUDE_BIN: gated });
    await untilQueue(x, [B]);
    writeFileSync(gate, '');
    await until(() => existsSync(held), 15000);
    const now = new Date().toISOString();
    x.put({ sessionId: KID, name: 'kid', branch: 'feat/k', pr: null, since: now, updated: now });
    const twin = await waiter(x, B, 'feat/b').done;
    assert.equal(twin.status, 1, twin.stdout);
    assert.match(twin.json.error, /already waits in its queue/);
    assert.equal(x.record().sessionId, KID, 'двойник захват потомка не взял');
    rmSync(gate);
    const r = await b.done; // первый ждущий берёт захват потомка на своём опросе
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.json.takenFrom.sessionId, KID);
  } finally { x.w.cleanup(); }
});

test('claim --wait: SIGTERM во время первого снимка claude agents — всё равно одна JSON-строка', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    const slow = join(x.w.dir, 'bin', 'claude-slow');
    const started = join(x.w.dir, 'snapshot-started');
    writeFileSync(slow, `#!/bin/sh\n: > '${started}'\nsleep 1\ncat '${join(x.w.dir, 'agents.json')}'\n`);
    chmodSync(slow, 0o755);
    const b = waiter(x, B, 'feat/b', [], { CLAUDE_BIN: slow });
    // Сигнал - когда снимок уже идёт (обработчик к этому времени стоит): пауза в 400 мс под нагрузкой меньше старта node.
    await until(() => existsSync(started), 15000);
    b.p.kill('SIGTERM');
    const r = await b.done;
    assert.equal(r.signal, null, 'не убит сигналом');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(r.json.interrupted, 'SIGTERM');
    assert.equal(r.stdout.trim().split('\n').length, 1);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

// --- nb:streamdock-http-button: сборка без git-репо на цели, check по штампам плагинов ---
const SD = 'nb:streamdock-http-button';
const P1 = 'pro.popstas.httpbutton';
const P2 = 'pro.popstas.claude-wt';
const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const stampOf = (plugin, over = {}) => JSON.stringify({ commit: SHA, branch: 'feat/a', dirty: false, plugin, builtAt: '2026-12-07T10:00:00Z', ...over });
// Что напечатает cmd на nb: маркер, файл (null — файла нет, type молчит), пустая строка от echo., в конце ##end.
const listing = (files, { eol = '\r\n' } = {}) => [P1, P2].map((p) => `##stamp ${p} ${eol}${files[p] ?? ''}${files[p] == null ? '' : eol}${eol}`).join('') + `##end ${eol}`;
const both = (over1 = {}, over2 = {}) => listing({ [P1]: stampOf(P1, over1), [P2]: stampOf(P2, over2) });
const sdCheck = (x, out, extra = {}) => dep(['check', '--target', SD, '--branch', 'feat/a'], x.as(A, { FAKE_SSH_OUT: out, ...extra }));
function sdWorld() {
  const x = env();
  assert.equal(dep(['claim', '--target', SD, '--branch', 'feat/a'], x.as(A)).status, 0);
  return x;
}

test('цель nb:streamdock-http-button: claim, status, release, отказ чужому, захват свободной цели', () => {
  const x = env();
  try {
    const c = dep(['claim', '--target', SD, '--branch', 'feat/a', '--pr', '12'], x.as(A));
    assert.equal(c.status, 0, c.stderr);
    assert.equal(c.json.created, true);
    assert.equal(x.record(SD).branch, 'feat/a');
    const st = dep(['status', '--target', SD], x.as(B));
    assert.equal(st.json.targets[0].target, SD);
    assert.equal(st.json.targets[0].holder.name, 'alpha');
    const other = dep(['claim', '--target', SD, '--branch', 'feat/b'], x.as(B));
    assert.equal(other.status, 1);
    assert.match(other.json.error, /held by alpha/);
    assert.equal(dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B)).status, 0, 'соседняя цель свободна');
    const nr = dep(['check', '--target', SD, '--branch', 'feat/a', '--no-remote'], x.as(A));
    assert.equal(nr.status, 0);
    assert.equal(nr.json.headVerified, false);
    assert.equal(dep(['release', '--target', SD], x.as(B)).status, 1);
    assert.equal(dep(['release', '--target', SD], x.as(A)).status, 0);
    assert.equal(existsSync(join(x.dir, `${SD}.json`)), false);
    const all = dep(['status'], x.as(A));
    assert.ok(all.json.targets.some((r) => r.target === SD && r.holder === null));
  } finally { x.w.cleanup(); }
});

test('check штампов: оба плагина с веткой захвата — headVerified, штампы в ответе, ssh одним вызовом type', () => {
  const x = sdWorld();
  try {
    const r = sdCheck(x, both());
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.headVerified, true);
    assert.equal(r.json.head, 'feat/a');
    assert.equal(r.json.warnings, undefined);
    assert.deepEqual(Object.keys(r.json.stamps), [P1, P2]);
    assert.deepEqual(r.json.stamps[P1], { commit: SHA, branch: 'feat/a', dirty: false, builtAt: '2026-12-07T10:00:00Z' });
    const a = x.sshArgs();
    assert.equal(a.at(-2), 'nb.popstas.pro');
    assert.equal(a.at(-1), `echo ##stamp ${P1} & type "%APPDATA%\\opendeck\\plugins\\${P1}.sdPlugin\\deploy-stamp.json" 2>nul & echo. & echo ##stamp ${P2} & type "%APPDATA%\\opendeck\\plugins\\${P2}.sdPlugin\\deploy-stamp.json" 2>nul & echo. & echo ##end`);
    assert.deepEqual(a.slice(0, 4), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5']);
  } finally { x.w.cleanup(); }
});

test('check штампов: один плагин совпал, второй без штампа — warning, не отказ', () => {
  const x = sdWorld();
  try {
    const r = sdCheck(x, listing({ [P1]: stampOf(P1), [P2]: null }));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.headVerified, true);
    assert.deepEqual(Object.keys(r.json.stamps), [P1]);
    assert.equal(r.json.warnings.length, 1);
    assert.match(r.json.warnings[0], /pro\.popstas\.claude-wt is not stamped/);
    assert.match(r.stderr, /warning: .*not stamped/);
  } finally { x.w.cleanup(); }
});

test('check штампов: ни одного штампа — headVerified false и warning', () => {
  const x = sdWorld();
  try {
    const r = sdCheck(x, listing({ [P1]: null, [P2]: null }));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.headVerified, false);
    assert.equal(r.json.head, null);
    assert.equal(r.json.stamps, undefined);
    assert.ok(r.json.warnings.some((w) => /no plugin of nb:streamdock-http-button carries a deploy stamp/.test(w)));
  } finally { x.w.cleanup(); }
});

test('check штампов: ветка не совпала — отказ с веткой и коммитом каждого плагина', () => {
  const x = sdWorld();
  try {
    const r = sdCheck(x, both({}, { branch: 'feat/other', commit: SHA2 }));
    assert.equal(r.status, 1);
    assert.match(r.json.error, /the deployed build is from pro\.popstas\.claude-wt feat\/other \(bbbbbbbbb\), not feat\/a/);
    assert.equal(r.json.headVerified, true);
    assert.equal(r.json.head, 'feat/other');
    assert.equal(r.json.stamps[P1].branch, 'feat/a');
    assert.equal(r.json.stamps[P2].commit, SHA2);
    assert.equal(r.json.claim.sessionId, A);
    // detached: git rev-parse --abbrev-ref даёт HEAD
    const d = sdCheck(x, both({ branch: 'HEAD' }, { branch: 'HEAD' }));
    assert.equal(d.status, 1);
    assert.equal(d.json.head, 'HEAD');
    // HEAD отказ и при --branch HEAD; ветка сравнивается как есть, без обрезки пробелов
    dep(['claim', '--target', SD, '--branch', 'HEAD'], x.as(A));
    const head = dep(['check', '--target', SD, '--branch', 'HEAD'], x.as(A, { FAKE_SSH_OUT: both({ branch: 'HEAD' }, { branch: 'HEAD' }) }));
    assert.equal(head.status, 1);
    assert.match(head.json.error, /detached HEAD/);
    dep(['claim', '--target', SD, '--branch', 'feat/a'], x.as(A));
    const nbsp = sdCheck(x, both({ branch: 'feat/a\u00a0' }));
    assert.equal(nbsp.status, 1);
    // отказ не прячет предупреждения о соседях
    const warn = sdCheck(x, listing({ [P1]: stampOf(P1, { branch: 'feat/z', dirty: true }), [P2]: null }));
    assert.equal(warn.status, 1);
    assert.equal(warn.json.warnings.length, 2);
    // чужая ветка у единственного штампа — тоже отказ
    const one = sdCheck(x, listing({ [P1]: stampOf(P1, { branch: 'feat/z' }), [P2]: null }));
    assert.equal(one.status, 1);
  } finally { x.w.cleanup(); }
});

test('check штампов: dirty — warning, разные коммиты одной ветки — warning', () => {
  const x = sdWorld();
  try {
    const d = sdCheck(x, both({ dirty: true }));
    assert.equal(d.status, 0, d.stderr);
    assert.equal(d.json.headVerified, true);
    assert.match(d.json.warnings.join('\n'), /pro\.popstas\.httpbutton was built from a dirty working tree \(commit aaaaaaaaa\)/);
    const diff = sdCheck(x, both({}, { commit: SHA2 }));
    assert.equal(diff.status, 0);
    assert.match(diff.json.warnings.join('\n'), /different commits/);
  } finally { x.w.cleanup(); }
});

test('check штампов: битый штамп — warning и пропуск, не падение и не «ок» по нему', () => {
  const x = sdWorld();
  try {
    const deep = `{"commit":"${SHA}","branch":"feat/a","dirty":false,"plugin":${'['.repeat(20000)}${']'.repeat(20000)}}`;
    const broken = [deep, `\u00a0${stampOf(P1)}\u00a0`, `\uFEFF\uFEFF${stampOf(P1)}`, '{"commit": ', '[]', JSON.stringify({ branch: 'feat/a', dirty: false, plugin: P1 }), stampOf(P1, { commit: 'abc' }), stampOf(P1, { commit: 'a'.repeat(41) }), stampOf(P1, { dirty: 'no' }), 'Access is denied.'];
    for (const bad of broken) {
      const one = sdCheck(x, listing({ [P1]: bad, [P2]: stampOf(P2) }));
      assert.equal(one.status, 0, `${bad}: ${one.stderr}`);
      assert.deepEqual(Object.keys(one.json.stamps), [P2], bad);
      assert.match(one.json.warnings[0], /the stamp of pro\.popstas\.httpbutton .*skipped/, bad);
      const both2 = sdCheck(x, listing({ [P1]: bad, [P2]: bad }));
      assert.equal(both2.status, 0, bad);
      assert.equal(both2.json.headVerified, false, bad);
      assert.equal(both2.json.stamps, undefined);
    }
    // битый штамп не прячет чужую ветку соседнего
    const wrong = sdCheck(x, listing({ [P1]: '{"commit": ', [P2]: stampOf(P2, { branch: 'feat/other' }) }));
    assert.equal(wrong.status, 1);
  } finally { x.w.cleanup(); }
});

test('check штампов: BOM и CRLF, JSON в несколько строк и без перевода строки в конце файла', () => {
  const x = sdWorld();
  try {
    const bom = sdCheck(x, listing({ [P1]: `\uFEFF${stampOf(P1)}`, [P2]: stampOf(P2) }, { eol: '\r\n' }));
    assert.equal(bom.status, 0, bom.stderr);
    assert.equal(bom.json.headVerified, true);
    assert.deepEqual(Object.keys(bom.json.stamps), [P1, P2]);
    assert.equal(bom.json.warnings, undefined);
    const lf = sdCheck(x, listing({ [P1]: stampOf(P1), [P2]: stampOf(P2) }, { eol: '\n' }));
    assert.equal(lf.json.headVerified, true);
    const multi = sdCheck(x, listing({ [P1]: JSON.stringify(JSON.parse(stampOf(P1)), null, 2).replace(/\n/g, '\r\n'), [P2]: stampOf(P2) }));
    assert.equal(multi.json.headVerified, true);
    assert.deepEqual(Object.keys(multi.json.stamps), [P1, P2]);
    // BOM перед маркером первого плагина (вывод ssh начался с него)
    const lead = sdCheck(x, `\uFEFF${both()}`);
    assert.equal(lead.json.headVerified, true);
    // type не дописал перевод строки: маркер следующего плагина не слипается с JSON (echo. ставит пустую строку)
    const raw = `##stamp ${P1} \r\n${stampOf(P1)}\r\n##stamp ${P2} \r\n${stampOf(P2)}\r\n\r\n##end \r\n`;
    assert.equal(sdCheck(x, raw).json.headVerified, true);
  } finally { x.w.cleanup(); }
});

test('check штампов: один плагин на ветке, второй на master — ок с нотой; все на master при --branch X — отказ', () => {
  const x = sdWorld();
  try {
    const ok = sdCheck(x, both({}, { branch: 'master', commit: SHA2 }));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.json.headVerified, true);
    assert.equal(ok.json.head, 'feat/a');
    assert.equal(ok.json.stamps[P2].branch, 'master');
    assert.deepEqual(ok.json.warnings, [`${P2} is on master (bbbbbbbbb): not part of this branch's deploy`]);
    const main = sdCheck(x, both({ branch: 'main' }, {}));
    assert.equal(main.status, 0, 'main — тоже ветка по умолчанию');
    assert.match(main.json.warnings[0], new RegExp(`${P1} is on main`));
    // все штампы на master: ветку не выкатили
    const none = sdCheck(x, both({ branch: 'master' }, { branch: 'master' }));
    assert.equal(none.status, 1);
    assert.match(none.json.error, /branch feat\/a is not deployed: every stamped plugin is on master/);
    assert.equal(none.json.head, 'master');
    assert.equal(none.json.headVerified, true);
    // единственный штамп на master, второй не выкатывался — тоже не выкатили
    const solo = sdCheck(x, listing({ [P1]: stampOf(P1, { branch: 'master' }), [P2]: null }));
    assert.equal(solo.status, 1);
    assert.match(solo.json.error, /is not deployed/);
    assert.ok(solo.json.warnings.some((w) => /not stamped/.test(w)));
    // X + третья ветка Y — отказ, master рядом ничего не меняет
    const third = sdCheck(x, both({}, { branch: 'feat/y' }));
    assert.equal(third.status, 1);
    assert.match(third.json.error, /pro\.popstas\.claude-wt feat\/y .*, not feat\/a/);
    const thirdM = sdCheck(x, listing({ [P1]: stampOf(P1, { branch: 'master' }), [P2]: stampOf(P2, { branch: 'feat/y' }) }));
    assert.equal(thirdM.status, 1);
    assert.equal(thirdM.json.head, 'feat/y');
    // HEAD (detached) рядом с веткой — отказ
    assert.equal(sdCheck(x, both({}, { branch: 'HEAD' })).status, 1);
  } finally { x.w.cleanup(); }
});

test('check штампов: --branch master — оба на master норма без ноты; чужая ветка и main при master — отказ', () => {
  const x = env();
  try {
    assert.equal(dep(['claim', '--target', SD, '--branch', 'master'], x.as(A)).status, 0);
    const chk = (out) => dep(['check', '--target', SD, '--branch', 'master'], x.as(A, { FAKE_SSH_OUT: out }));
    const ok = chk(both({ branch: 'master' }, { branch: 'master' }));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.json.headVerified, true);
    assert.equal(ok.json.head, 'master');
    assert.equal(ok.json.warnings, undefined);
    assert.equal(chk(both({ branch: 'master' }, { branch: 'feat/a' })).status, 1, 'плагин на ветке при возврате на master');
    assert.equal(chk(both({ branch: 'master' }, { branch: 'main' })).status, 1, 'main при --branch master — другая ветка');
  } finally { x.w.cleanup(); }
});

test('check штампов: маркер внутри файла, лишний, повторный или переставленный — ответ не верим целиком', () => {
  const x = sdWorld();
  try {
    const wrongOne = stampOf(P2, { branch: 'feat/other' });
    const cases = {
      'маркер соседа внутри файла': `##stamp ${P1} \r\n{"x":1}\r\n##stamp ${P2} \r\n${stampOf(P2)}\r\n\r\n##stamp ${P2} \r\n${wrongOne}\r\n\r\n##end \r\n`,
      'лишний ##end': both() + '##end \r\n',
      'порядок': `##stamp ${P2} \r\n${stampOf(P2)}\r\n\r\n##stamp ${P1} \r\n${stampOf(P1)}\r\n\r\n##end \r\n`,
      'без ##end': both().replace(/##end.*$/s, ''),
    };
    for (const [what, out] of Object.entries(cases)) {
      const r = sdCheck(x, out);
      assert.equal(r.status, 0, what);
      assert.equal(r.json.headVerified, false, what);
      assert.match(r.json.warnings[0], /unexpected answer/, what);
    }
  } finally { x.w.cleanup(); }
});

test('check штампов: штамп чужого плагина в папке — битый; ssh недоступен или ответ оборван — headVerified false', () => {
  const x = sdWorld();
  try {
    const mixed = sdCheck(x, listing({ [P1]: stampOf(P2), [P2]: stampOf(P2) }));
    assert.equal(mixed.status, 0);
    assert.deepEqual(Object.keys(mixed.json.stamps), [P2]);
    assert.match(mixed.json.warnings[0], /pro\.popstas\.httpbutton is the stamp of "pro\.popstas\.claude-wt"/);
    const down = sdCheck(x, '', { FAKE_SSH_FAIL: '1' });
    assert.equal(down.status, 0, down.stderr);
    assert.equal(down.json.headVerified, false);
    assert.match(down.json.warnings[0], /not reachable/);
    const cut = sdCheck(x, `##stamp ${P1} \r\n${stampOf(P1)}\r\n`);
    assert.equal(cut.status, 0);
    assert.equal(cut.json.headVerified, false);
    assert.match(cut.json.warnings[0], /unexpected answer/);
    const bad = sdCheck(x, 'Microsoft Windows [Version 10.0]\r\n');
    assert.equal(bad.json.headVerified, false);
    const err = sdCheck(x, '', { FAKE_SSH_GIT_FAIL: '1' });
    assert.equal(err.json.headVerified, false);
    assert.match(err.json.warnings[0], /cannot read the deploy stamps/);
  } finally { x.w.cleanup(); }
});

test('check штампов: чужой захват — отказ до ssh', () => {
  const x = sdWorld();
  try {
    const r = dep(['check', '--target', SD, '--branch', 'feat/a'], x.as(B, { FAKE_SSH_OUT: both() }));
    assert.equal(r.status, 1);
    assert.match(r.json.error, /held by alpha/);
    assert.equal(r.json.stamps, undefined);
  } finally { x.w.cleanup(); }
});

test('agy: claim пишет agent=agy и имя из annotations, release снимает без --force', () => {
  const x = env();
  try {
    const agyDir = join(x.w.dir, 'agy');
    mkdirSync(join(agyDir, 'annotations'), { recursive: true });
    writeFileSync(join(agyDir, 'annotations', `${A}.pbtxt`), 'title:"agy-adopt"\n');
    x.proc.agy(401, A, agyDir);
    const agyEnv = { ...x.env, CCFZF_AGY_DIR: agyDir, ANTIGRAVITY_CONVERSATION_ID: A };

    const c = dep(['claim', '--target', T, '--branch', 'feat/agy'], agyEnv);
    assert.equal(c.status, 0, c.stderr);
    assert.equal(c.json.claim.agent, 'agy');
    assert.equal(c.json.claim.sessionId, A);
    assert.equal(c.json.claim.name, 'agy-adopt');

    // Чужой --session из agy — отказ
    const spoof = dep(['claim', '--target', T, '--branch', 'feat/x', '--session', B], agyEnv);
    assert.equal(spoof.status, 1);
    assert.match(spoof.json.error, /agy acts only as itself/);

    // Живой захват agy не отдаётся другой сессии
    const blocked = dep(['claim', '--target', T, '--branch', 'feat/b'], { ...x.as(B), CCFZF_AGY_DIR: agyDir });
    assert.equal(blocked.status, 1);
    assert.equal(blocked.json.holder.agent, 'agy');
    assert.equal(blocked.json.holder.alive, true);

    // Обычный release из той же agy снимает захват без --force
    const rel = dep(['release', '--target', T], agyEnv);
    assert.equal(rel.status, 0, rel.stderr);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

test('agy: умерший процесс освобождает захват, нечитаемый /proc -> aliveUnknown', () => {
  const x = env();
  try {
    const agyDir = join(x.w.dir, 'agy');
    x.proc.agy(402, A, agyDir);
    x.put({ sessionId: A, agent: 'agy', name: 'agy-one', branch: 'feat/old', pr: null, since: OLD, updated: OLD });

    // Нечитаемый /proc -> консервативно aliveUnknown (чужому отказ)
    const un = dep(['status', '--target', T], { ...x.as(B), CCFZF_AGY_DIR: agyDir, CCFZF_PROC_DIR: join(x.w.dir, 'missing-proc') });
    assert.equal(un.status, 0, un.stderr);
    assert.equal(un.json.targets[0].holder.alive, true);
    assert.equal(un.json.targets[0].holder.aliveUnknown, true);

    // Процесс agy умер -> захват освобождается и забирается сессией B
    x.proc.gone(402);
    const take = dep(['claim', '--target', T, '--branch', 'feat/b'], { ...x.as(B), CCFZF_AGY_DIR: agyDir });
    assert.equal(take.status, 0, take.stderr);
    assert.equal(take.json.claim.sessionId, B);
  } finally { x.w.cleanup(); }
});

test('agy: захват без agent у живого agy (замок presence) чужой сессии не отдаётся', () => {
  const x = env({ live: [B] });
  try {
    const agyDir = join(x.w.dir, 'agy');
    x.proc.agy(410, A, agyDir);
    x.put({ sessionId: A, name: 'agy-old', branch: 'feat/old', pr: null, since: OLD, updated: OLD });
    const r = dep(['claim', '--target', T, '--branch', 'feat/b'], { ...x.as(B), CCFZF_AGY_DIR: agyDir });
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.json.holder.sessionId, A);
    assert.equal(r.json.holder.alive, true);
    x.proc.gone(410);
    const take = dep(['claim', '--target', T, '--branch', 'feat/b'], { ...x.as(B), CCFZF_AGY_DIR: agyDir });
    assert.equal(take.status, 0, take.stdout);
  } finally { x.w.cleanup(); }
});

test('claude agents не знает сессию, а /proc не прочитать - держатель без agent живой (aliveUnknown)', () => {
  const x = env({ live: [B] });
  try {
    x.put({ sessionId: A, name: 'x', branch: 'feat/old', pr: null, since: OLD, updated: OLD });
    const r = dep(['status', '--target', T], { ...x.as(B), CCFZF_PROC_DIR: join(x.w.dir, 'missing-proc') });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([r.json.targets[0].holder.alive, r.json.targets[0].holder.aliveUnknown], [true, true]);
  } finally { x.w.cleanup(); }
});

test('захват незнакомого агента не отдаётся без --force', () => {
  const x = env({ live: [B] });
  try {
    x.put({ sessionId: A, agent: 'gemini', name: 'gem', branch: 'feat/old', pr: null, since: OLD, updated: OLD });
    const r = dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B));
    assert.equal(r.status, 1, r.stdout);
    assert.deepEqual([r.json.holder.agent, r.json.holder.alive, r.json.holder.aliveUnknown], ['gemini', true, true]);
    assert.equal(x.record().sessionId, A);
  } finally { x.w.cleanup(); }
});

test('agy с id в верхнем регистре: захват строчными, держатель жив и снимает свой', () => {
  const x = env({ live: [B] });
  try {
    const agyDir = join(x.w.dir, 'agy');
    x.proc.agy(411, A, agyDir);
    const agyEnv = { ...x.env, CCFZF_AGY_DIR: agyDir, ANTIGRAVITY_CONVERSATION_ID: A.toUpperCase() };
    const c = dep(['claim', '--target', T, '--branch', 'feat/agy'], agyEnv);
    assert.equal(c.status, 0, c.stderr);
    assert.deepEqual([c.json.claim.agent, c.json.claim.sessionId], ['agy', A]);
    const blocked = dep(['claim', '--target', T, '--branch', 'feat/b'], { ...x.as(B), CCFZF_AGY_DIR: agyDir });
    assert.equal(blocked.status, 1, blocked.stdout);
    const rel = dep(['release', '--target', T, '--session', A.toUpperCase()], agyEnv);
    assert.equal(rel.status, 0, rel.stderr);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

test('pc-virt:rust - только очередь: предок не отнимает захват потомка, check и merge отказывают', () => {
  const x = env();
  const Q = 'pc-virt:rust';
  try {
    assert.equal(dep(['claim', '--target', Q, '--branch', 'feat/k'], x.as(KID)).status, 0);
    const r = dep(['claim', '--target', Q, '--branch', 'main'], x.as(HEAD));
    assert.equal(r.status, 1);
    assert.equal(r.json.holder.sessionId, KID);
    assert.match(dep(['check', '--target', Q, '--branch', 'feat/k'], x.as(KID)).json.error, /is a queue/);
    const m = dep(['merge', '--target', Q, '--branch', 'feat/k', '--pr', '1'], x.as(KID));
    assert.equal(m.status, 1);
    assert.equal(m.json.merged, false);
    assert.equal(dep(['release', '--target', Q], x.as(KID)).status, 0);
    assert.equal(dep(['claim', '--target', Q, '--branch', 'main'], x.as(HEAD)).status, 0);
  } finally { x.w.cleanup(); }
});

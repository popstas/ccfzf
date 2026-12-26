// claude-wt why: строка → коммит → PR → сессия → промпт, и каждый обрыв этой цепочки.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CLI } from './helpers.mjs';
import { TEST_TMP } from './tmp.mjs';

const SID = '11111111-2222-4333-8444-555555555555';
const HEAD = '99999999-2222-4333-8444-555555555555';
const QUOTED = String.raw`const quoted = "say \"hi\" \\ there";`;
const SOURCE = `const greeting = 'hello';\n${QUOTED}\n}\n`;
const LINE = "const greeting = 'hello';";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const put = (file, body) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body); };
const jsonl = (rows) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
const at = (hhmm, day = 20) => `2026-12-${day}T${hhmm}:00.000Z`;

const user = (t, content, kind, extra = {}) => ({ type: 'user', timestamp: t, message: { role: 'user', content }, ...(kind && { origin: { kind } }), ...extra });
const letter = (t, body) => user(t, `Another Claude session sent a message:\n<cross-session-message from="uds:x" from-name="boss">\n${body}\n</cross-session-message>\n\nThis came from another Claude session.`, 'peer', { isMeta: true });
const queued = (t, prompt, kind = 'peer') => ({ type: 'attachment', timestamp: t, attachment: { type: 'queued_command', prompt, origin: { kind } } });
const bash = (t, command) => ({ type: 'assistant', timestamp: t, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command } }] } });
const command = (t, name, args) => user(t, `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`, 'human');
const edit = (t, text, field = 'new_string', path = '/x/a.js') => ({ type: 'assistant', timestamp: t, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: path, old_string: 'before', [field]: text } }] } });

const PR = { number: 7, title: 'feat: greeting', html_url: 'https://github.com/o/r/pull/7', merged_at: at('13:00') };
const CHAIN = [
  user(at('08:00'), 'Ты дочерняя сессия head-сессии "boss" (sessionId x). Жди.', 'human'),
  letter(at('09:00'), 'Add a greeting'),
  edit(at('10:00'), `${LINE}\n${QUOTED}\n`),
];

// Репо с origin на GitHub и одним коммитом 20.12 12:00, HOME с журналом PR и транскриптом, подставной gh.
function world({ transcript = CHAIN, sub, pulls = [PR], ghFail, ghFirst = ':', journal = true } = {}) {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-why-'));
  dirs.push(dir);
  const repo = join(dir, 'repo');
  const home = join(dir, 'home');
  const env = { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: home, LANG: 'C.UTF-8', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...env, GIT_AUTHOR_DATE: at('12:00'), GIT_COMMITTER_DATE: at('12:00') } });
  put(join(repo, 'src', 'a.js'), SOURCE);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  git('remote', 'add', 'origin', 'git@github.com:o/r.git');
  git('add', '.');
  git('commit', '-q', '-m', 'add greeting');
  const answer = ghFail ? `echo '${ghFail}' >&2\nexit 1` : `cat <<'EOF'\n${JSON.stringify(pulls)}\nEOF`;
  put(join(dir, 'bin', 'gh'), `#!/bin/sh\necho >> "$0.calls"\nif [ "$(wc -l < "$0.calls")" -eq 1 ]; then ${ghFirst}; fi\n${answer}\n`);
  chmodSync(join(dir, 'bin', 'gh'), 0o755);
  if (journal) put(join(home, '.ccfzf', 'stats', 'prs.jsonl'), jsonl([{ at: at('12:30'), sessionId: SID, headId: HEAD, repo: 'O/R', number: 7, url: PR.html_url }]));
  if (transcript) put(join(home, '.claude', 'projects', 'p', `${SID}.jsonl`), jsonl(transcript));
  if (sub) put(join(home, '.claude', 'projects', 'p', SID, 'subagents', 'agent-1.jsonl'), jsonl(sub));
  const run = (args, cwd = repo) => spawnSync(process.execPath, [CLI, 'why', ...args], { cwd, env, encoding: 'utf8', timeout: 20000 });
  const why = (target, cwd) => {
    const r = run([target, '--json'], cwd);
    return { status: r.status, ...JSON.parse(r.stdout) };
  };
  const ghCalls = () => readFileSync(join(dir, 'bin', 'gh.calls'), 'utf8').length;
  return { dir, repo, git, run, why, ghCalls };
}

test('полная цепочка', () => {
  const w = world({ transcript: [...CHAIN, { type: 'custom-title', customTitle: '.greet' }] });
  const r = w.why('src/a.js:1');
  assert.equal(r.status, 0);
  assert.equal(r.break, null);
  assert.equal(r.reason, null);
  assert.equal(r.content, LINE);
  assert.equal(r.file, 'src/a.js');
  assert.equal(r.commit.subject, 'add greeting');
  assert.equal(r.commit.date, at('12:00'));
  assert.deepEqual(r.pr, { number: 7, title: 'feat: greeting', url: PR.html_url });
  assert.deepEqual(r.session, { id: SID, name: '.greet', headId: HEAD, agent: 'claude' });
  assert.equal(r.task, 'Add a greeting');
  assert.equal(r.prompt, 'Add a greeting');
  const text = w.run(['src/a.js:1']).stdout;
  assert.ok(text.trimEnd().endsWith(`claude --resume ${SID}`), text);
  assert.equal(text.split('Add a greeting').length, 2, 'prompt = task не повторяется');
});

test('письмо посреди хода (queued_command) - промпт, строкой и блоками', () => {
  const body = '<cross-session-message from="uds:x">\nMid-turn answer\n</cross-session-message>';
  for (const prompt of [body, [{ type: 'text', text: body }]]) {
    const w = world({ transcript: [...CHAIN.slice(0, 2), queued(at('09:30'), prompt), queued(at('09:40'), '<task-notification>x</task-notification>', 'task-notification'), CHAIN[2]] });
    assert.equal(w.why('src/a.js:1').prompt, 'Mid-turn answer');
  }
  const w = world({ transcript: [...CHAIN.slice(0, 2), queued(at('09:30'), 'typed while busy', 'human'), CHAIN[2]] });
  assert.equal(w.why('src/a.js:1').prompt, 'typed while busy');
});

test('команда: с аргументами - промпт, без них - нет', () => {
  const w = world({ transcript: [command(at('09:00'), 'snoozed-task', 'fix the greeting'), command(at('09:30'), 'compact', ''), CHAIN[2]] });
  const r = w.why('src/a.js:1');
  assert.equal(r.task, '/snoozed-task fix the greeting');
  assert.equal(r.prompt, r.task);
});

test('правка - только этого файла, в том числе через Bash', () => {
  const mine = bash(at('09:30'), `python3 - <<'EOF'\nopen('src/a.js','a').write("${LINE}")\nEOF`);
  const other = [letter(at('09:40'), 'Other file'), edit(at('09:50'), LINE, 'new_string', '/x/b.js'), bash(at('09:55'), `echo "${LINE}" >> b.js`)];
  const w = world({ transcript: [...CHAIN.slice(0, 2), mine, ...other] });
  const r = w.why('src/a.js:1');
  assert.equal(r.break, null);
  assert.equal(r.prompt, 'Add a greeting');
});

test('после переименования правка ищется под именем из того коммита', () => {
  const w = world();
  w.git('mv', 'src/a.js', 'src/renamed.js');
  w.git('commit', '-q', '-m', 'rename');
  const r = w.why('src/renamed.js:1');
  assert.equal(r.file, 'src/renamed.js');
  assert.equal(r.break, null);
});

test('U+2028 и U+2029 в письме и в правке не режут запись', () => {
  const w = world({ transcript: [...CHAIN.slice(0, 2), letter(at('09:30'), 'Say\u2028hello\u2029twice'), edit(at('10:00'), `// a\u2028b\n${LINE}`)] });
  const r = w.why('src/a.js:1');
  assert.equal(r.break, null);
  assert.equal(r.prompt, 'Say\u2028hello\u2029twice');
});

test('ближайший промпт, а правка после коммита не в счёт', () => {
  const w = world({ transcript: [...CHAIN.slice(0, 2), letter(at('09:30'), `Say hello ${'x'.repeat(700)}`), CHAIN[2], letter(at('12:01'), 'Unrelated'), edit(at('12:02'), LINE)] });
  const r = w.why('src/a.js:1');
  assert.equal(r.task, 'Add a greeting');
  assert.ok(r.prompt.startsWith('Say hello'));
  assert.equal(r.prompt.length, 710, 'в полях целиком');
  assert.ok(!w.run(['src/a.js:1']).stdout.includes('x'.repeat(600)), 'в text обрезано');
});

test('служебное не промпт', () => {
  const w = world({
    transcript: [
      ...CHAIN.slice(0, 2),
      user(at('09:10'), 'Base directory for this skill: /x', undefined, { isMeta: true }),
      user(at('09:20'), '.', 'human'),
      user(at('09:30'), '<agent-message from="a">done</agent-message>', 'peer'),
      CHAIN[2],
    ],
  });
  assert.equal(w.why('src/a.js:1').prompt, 'Add a greeting');
});

test('правка субагента', () => {
  const w = world({
    transcript: [...CHAIN.slice(0, 2), letter(at('11:00'), 'Later letter')],
    sub: [user(at('09:50'), 'subagent brief', 'human'), CHAIN[2]],
  });
  const r = w.why('src/a.js:1');
  assert.equal(r.break, null);
  assert.equal(r.prompt, 'Add a greeting');
});

test('строка в old_string - не правка', () => {
  const w = world({ transcript: [...CHAIN.slice(0, 2), edit(at('10:00'), LINE, 'old_string')] });
  const r = w.why('src/a.js:1');
  assert.equal(r.status, 0);
  assert.equal(r.break, 'edit');
  assert.equal(r.task, 'Add a greeting');
  assert.equal(r.prompt, null);
});

test('обрывы цепочки', () => {
  for (const [opts, brk, reason] of [
    [{ ghFail: 'gh: not logged in' }, 'gh', /not logged in/],
    [{ pulls: [] }, 'no-pr', /no merged PR/],
    [{ pulls: [{ ...PR, merged_at: null }] }, 'no-pr', /no merged PR/],
    [{ journal: false }, 'no-session', /prs\.jsonl/],
    [{ transcript: null }, 'no-transcript', /transcript/],
  ]) {
    const w = world(opts);
    const r = w.why('src/a.js:1');
    assert.equal(r.status, 0, brk);
    assert.equal(r.break, brk);
    assert.match(r.reason, reason);
    assert.equal(r.commit.subject, 'add greeting', brk);
    assert.ok(w.run(['src/a.js:1']).stdout.trimEnd().endsWith(r.reason), brk);
  }
});

test('сбой gh: один повтор, второй подряд - обрыв', () => {
  for (const ghFirst of ["echo 'i/o timeout' >&2; exit 1", "echo '{}'; exit 0", 'exit 0']) {
    const w = world({ ghFirst });
    assert.equal(w.why('src/a.js:1').break, null, ghFirst);
    assert.equal(w.ghCalls(), 2, ghFirst);
  }
  const w = world({ ghFail: 'i/o timeout' });
  assert.equal(w.why('src/a.js:1').break, 'gh');
  assert.equal(w.ghCalls(), 2);
});

test('uncommitted: изменённая, вставленная выше и неотслеживаемая строка', () => {
  const w = world();
  put(join(w.repo, 'src', 'a.js'), `// new line\n${SOURCE}`);
  put(join(w.repo, 'new.js'), 'const fresh = 1;\n');
  for (const target of ['src/a.js:1', 'new.js:1']) {
    const r = w.why(target);
    assert.equal(r.status, 0, target);
    assert.equal(r.break, 'uncommitted', target);
    assert.equal(r.commit, null, target);
  }
  assert.equal(w.why('src/a.js:2').break, null, 'номер - по файлу на диске');
});

test('подкаталог, worktree и абсолютный путь', () => {
  const w = world();
  const tree = join(w.dir, 'tree');
  w.git('worktree', 'add', '-q', tree);
  const answers = [w.why('src/a.js:1'), w.why('a.js:1', join(w.repo, 'src')), w.why('src/a.js:1', tree), w.why(`${join(w.repo, 'src', 'a.js')}:1`, w.dir)];
  for (const r of answers) {
    assert.equal(r.commit.sha, answers[0].commit.sha);
    assert.equal(r.file, 'src/a.js');
    assert.equal(r.break, null);
  }
});

test('кавычки и слэш в строке', () => {
  const r = world().why('src/a.js:2');
  assert.equal(r.break, null);
  assert.equal(r.content, QUOTED);
});

test('короткая строка', () => {
  const r = world().why('src/a.js:3');
  assert.equal(r.break, 'edit');
});

test('кривой аргумент и не git - 1, нет файла или строки - 2', () => {
  const w = world();
  for (const args of [[], ['src/a.js'], ['src/a.js:0'], ['src/a.js:1', 'x']]) assert.equal(w.run(args).status, 1, args.join(' '));
  put(join(w.dir, 'plain.txt'), 'not in git\n');
  assert.equal(w.run(['plain.txt:1'], w.dir).status, 1);
  for (const target of ['nope.js:1', 'src/a.js:4', 'src:1']) assert.equal(w.run([target]).status, 2, target);
});

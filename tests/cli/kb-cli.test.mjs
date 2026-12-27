// Команда claude-wt kb: подкоманды на фикстуре во временном HOME, отказы, kb.jsonl.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CLI = new URL('../../cli/claude-wt.mjs', import.meta.url).pathname;
const write = (f, s) => { mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, s); };

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'kb-cli-'));
  const P = join(home, 'projects');
  const repo = join(P, 'repo');
  write(join(repo, 'AGENTS.md'), '# Правила\n## Тесты\nnode --test перед коммитом\n## Коммиты\nconventional, по-русски\n');
  write(join(repo, 'README.md'), '# Repo\n## Деплой\nдеплой скриптом deploy.sh на сервер\n');
  write(join(repo, 'docs', 'superpowers', 'plans', 'old.md'), '## План\nстарый деплой руками\n');
  mkdirSync(join(repo, '.git', 'worktrees', 'wt'), { recursive: true });
  const wt = join(P, 'repo-wt');
  write(join(wt, '.git'), `gitdir: ${repo}/.git/worktrees/wt\n`);
  writeFileSync(join(repo, '.git', 'worktrees', 'wt', 'gitdir'), `${wt}/.git\n`);
  write(join(wt, 'README.md'), '# Repo\nкопия\n');
  write(join(P, 'repo2', 'README.md'), '## Деплой второго\nдеплой через ssh\n');
  write(join(P, 'other', 'README.md'), '## Деплой чужой\nдеплой другого проекта\n');
  write(join(P, 'job', 'README.md'), '## Деплой рабочий\nдеплой рабочего проекта\n');
  const vault = join(home, 'vault');
  write(join(vault, '.obsidian', 'app.json'), '{}');
  write(join(vault, 'Notes', 'n.md'), '## Заметка\nдеплой в заметке\n');
  const list = [
    { name: 'repo', cwd: repo, type: 'home', kbGroup: 'chain' },
    { name: 'repo2', cwd: join(P, 'repo2'), type: 'home', kbGroup: 'chain' },
    { name: 'other', cwd: join(P, 'other'), type: 'home' },
    { name: 'job', cwd: join(P, 'job'), type: 'work' },
    { name: 'notes', cwd: vault, type: 'home', kbPaths: ['Notes/**'] },
  ];
  const projects = join(home, 'projects.json');
  writeFileSync(projects, JSON.stringify(list));
  const env = { PATH: process.env.PATH, HOME: home, CLAUDE_WT_KB_PROJECTS: projects, CLAUDE_CODE_SESSION_ID: 'sess-1' };
  const kb = (args, { cwd = repo, extra = {}, input } = {}) => {
    const r = spawnSync(process.execPath, [CLI, 'kb', ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8', input });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { home, repo, wt, vault, P, kb, projects, list };
}

test('search: группа текущего проекта, формат строки, без history, stderr чистый', () => {
  const { kb } = fixture();
  const r = kb(['search', 'деплой']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  const lines = r.out.trim().split('\n');
  assert.equal(lines.length, 2, r.out);
  assert.match(lines[0], /^#[0-9a-f]{10} repo2? README\.md#Деплой.* - .*деплой/);
  assert.ok(lines.some((l) => / repo2 /.test(l)) && lines.some((l) => / repo /.test(l)));
  assert.doesNotMatch(r.out, /other|рабоч|руками/);
  assert.match(kb(['search', 'деплой', '--kind', 'history']).out, /руками/);
  assert.match(kb(['search', 'деплой', '--all-kinds']).out, /руками/);
});

test('search --json, -p, -g, --scope не выходит за область, --limit', () => {
  const { kb } = fixture();
  const j = JSON.parse(kb(['search', 'деплой', '--json']).out);
  assert.equal(j.code, 0);
  assert.ok(j.results.every((x) => /^[0-9a-f]{10}$/.test(x.id) && x.project && x.path && 'score' in x && x.fragment));
  assert.match(kb(['search', 'деплой', '-p', 'other']).out, / other README\.md/);
  assert.doesNotMatch(kb(['search', 'деплой', '-p', 'repo']).out, /repo2/);
  assert.match(kb(['search', 'деплой', '-g', 'chain']).out, /repo2/);
  const all = kb(['search', 'деплой', '--scope']).out;
  assert.match(all, / other /);
  assert.match(all, / notes /);
  assert.doesNotMatch(all, / job /);
  assert.equal(kb(['search', 'деплой', '--scope', '--limit', '1']).out.trim().split('\n').length, 1);
  assert.match(kb(['search', 'деплой', '-p', 'job']).out, / job README\.md/, 'явный -p рабочего проекта - ищет в work');
});

test('отказы: cwd вне проектов, короткие слова, неизвестный проект, смешанная группа', () => {
  const { kb, home, projects, list } = fixture();
  const out = kb(['search', 'деплой'], { cwd: home });
  assert.equal(out.code, 1);
  assert.match(out.err, /not in a known project.*-p <project>/s);
  assert.match(out.err, /repo2/);
  const empty = kb(['search', '*']);
  assert.equal(empty.code, 1);
  assert.match(empty.err, /needs a query word/);
  assert.equal(kb(['search', 'x', '-p', 'nope']).code, 1);
  writeFileSync(projects, JSON.stringify([...list, { name: 'jobx', cwd: '/nowhere', type: 'work', kbGroup: 'chain' }]));
  const mixed = kb(['search', 'деплой']);
  assert.equal(mixed.code, 1);
  assert.match(mixed.err, /group chain mixes home and work: repo, repo2 \(home\); jobx \(work\)/);
});

test('add из codex подписывается тредом, а не USER и не протёкшим id Claude', () => {
  const { kb, wt } = fixture();
  for (const extra of [{ CODEX_THREAD_ID: 'thread-1' }, { CODEX_THREAD_ID: 'thread-1', CLAUDE_CODE_SESSION_ID: '', USER: 'someone' }]) {
    const r = kb(['add', 'факт из codex'], { cwd: wt, extra });
    assert.equal(r.code, 0, r.err);
    assert.match(readFileSync(join(wt, /(docs\/kb\/\S+\.md)/.exec(r.out)[1]), 'utf8'), /^by: thread-1$/m);
  }
});

test('CLAUDE_WT_KB_OFF=1 - любая команда kb отказывает одной строкой', () => {
  const { kb, home } = fixture();
  for (const args of [['search', 'деплой'], ['get', 'abc'], ['toc'], ['add', 'x'], ['index']]) {
    const r = kb(args, { extra: { CLAUDE_WT_KB_OFF: '1' } });
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.equal(r.err, 'claude-wt: kb выключена, читай доки\n');
  }
  assert.ok(!existsSync(join(home, '.ccfzf', 'kb')));
});

test('get: кусок целиком, --context соседи, неизвестный id - 2', () => {
  const { kb } = fixture();
  const [hit] = JSON.parse(kb(['search', 'коммиты', '--json']).out).results;
  const one = kb(['get', hit.id]);
  assert.equal(one.code, 0, one.err);
  assert.match(one.out, /^#[0-9a-f]{10} repo AGENTS\.md#Правила \/ Коммиты\nconventional, по-русски\n$/);
  const ctx = kb(['get', hit.id, '--context']).out;
  assert.match(ctx, /Тесты[\s\S]*Коммиты/);
  const miss = kb(['get', 'ffffffffff']);
  assert.equal(miss.code, 2);
});

test('toc: заголовки правил проекта', () => {
  const { kb } = fixture();
  const r = kb(['toc']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /AGENTS\.md#Правила \/ Тесты/);
  assert.match(r.out, /AGENTS\.md#Правила \/ Коммиты/);
  assert.doesNotMatch(r.out, /README/);
});

test('add из worktree: файл в docs/kb worktree, сразу находится из основной копии; --replace', () => {
  const { kb, wt, repo } = fixture();
  const r = kb(['add', '--tags', 'deploy,nb', '--source', 'repo#1', 'Деплой', 'идёт', 'через', 'rsync'], { cwd: wt });
  assert.equal(r.code, 0, r.err);
  const m = /^#([0-9a-f]{10}) (docs\/kb\/\d{4}-\d\d-\d\d-[^ ]+\.md)\n$/.exec(r.out);
  assert.ok(m, r.out);
  const file = join(wt, m[2]);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /^---\nkind: fact\ntags: \[deploy, nb\]\nby: sess-1\ndate: \d{4}-\d\d-\d\d\nsource: repo#1\n---\nДеплой идёт через rsync\n$/);
  assert.ok(!existsSync(join(repo, m[2])));
  const found = kb(['search', 'rsync']).out;
  assert.match(found, new RegExp(`^#${m[1]} repo ${m[2]}`));
  const rep = kb(['add', '--replace', m[1], '--stdin'], { cwd: wt, input: 'Деплой идёт через scp\n' });
  assert.equal(rep.code, 0, rep.err);
  assert.match(readFileSync(file, 'utf8'), /scp/);
  assert.doesNotMatch(kb(['search', 'rsync']).out, / - Деплой идёт через rsync/, 'тело заменено (имя файла со slug осталось)');
  assert.match(kb(['search', 'scp']).out, /docs\/kb/);
});

test('add report: в Notes/kb/<проект>/ вольта области; чужая область - отказ', () => {
  const { kb, vault } = fixture();
  const r = kb(['add', '--kind', 'report', 'итог: деплой починен, PR 5']);
  assert.equal(r.code, 0, r.err);
  const dir = join(vault, 'Notes', 'kb', 'repo');
  assert.equal(readdirSync(dir).length, 1);
  assert.match(r.out, / ~\/vault\/Notes\/kb\/repo\//);
  assert.match(kb(['search', 'починен']).out, /починен/);
  const w = kb(['add', '-p', 'job', 'рабочий факт']);
  assert.equal(w.code, 1);
  assert.match(w.err, /job is work, this session is home/);
  assert.equal(kb(['add', '--kind', 'nope', 'x']).code, 1);
  assert.equal(kb(['add']).code, 1);
});

test('index и --rebuild; строка в kb.jsonl на каждый вызов', () => {
  const { kb, home } = fixture();
  const a = kb(['index']);
  assert.equal(a.code, 0, a.err);
  assert.match(a.out, /scanned \d+, changed \d+, dropped 0/);
  assert.match(kb(['index']).out, /changed 0/);
  assert.doesNotMatch(kb(['index', '--rebuild']).out, /changed 0/);
  kb(['search', 'деплой']);
  const rows = readFileSync(join(home, '.ccfzf', 'stats', 'kb.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 4);
  const s = rows.at(-1);
  assert.equal(s.cmd, 'search');
  assert.equal(s.project, 'repo');
  assert.equal(s.scope, 'home');
  assert.equal(s.query, 'деплой');
  assert.equal(s.n, 2);
  assert.ok(s.bytes > 0 && typeof s.t === 'string');
});

test('стенд: CLAUDE_WT_KB_PROJECTS + CLAUDE_WT_KB_DIR - снимок вне репо, только AGENTS.md, каталог базы создаётся', () => {
  const { kb, wt, home } = fixture();
  const snap = join(home, 'snap');
  write(join(snap, 'AGENTS.md'), '# Ядро\n## Сборка\nподробности - kb\n');
  write(join(snap, 'docs', 'rules', 'git.md'), '## Ветки\nветка от origin/main\n');
  mkdirSync(join(snap, '.git'));
  const pj = join(home, 'bench.json');
  writeFileSync(pj, JSON.stringify([{ name: 'repo', cwd: snap, type: 'home' }, { name: 'repo-wt', cwd: wt, type: 'home' }]));
  const dir = join(home, 'bench', 'nested', 'kb');
  const extra = { CLAUDE_WT_KB_PROJECTS: pj, CLAUDE_WT_KB_DIR: dir };
  const toc = kb(['toc'], { cwd: snap, extra });
  assert.equal(toc.code, 0, toc.err);
  assert.match(toc.out, /AGENTS\.md#Ядро \/ Сборка/);
  assert.match(toc.out, /docs\/rules\/git\.md#Ветки/);
  const r = kb(['search', 'origin/main'], { cwd: snap, extra });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, / repo docs\/rules\/git\.md#Ветки/);
  assert.match(kb(['search', 'копия'], { cwd: wt, extra }).out, / repo-wt README\.md/, 'проект с cwd на worktree - сам себе проект');
  assert.ok(existsSync(join(dir, 'home.db')));
  assert.ok(!existsSync(join(home, '.ccfzf', 'kb')), 'ни базы по умолчанию, ни кеша проектов');
  assert.ok(!existsSync(join(home, '.ccfzf', 'worktrees.json')));
});

test('toc без правил - пусто, exit 0', () => {
  const { kb } = fixture();
  const r = kb(['toc', '-p', 'other']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '');
});

test('без kb другие команды не грузят node:sqlite', () => {
  const r = spawnSync(process.execPath, ['--trace-warnings', '-e', `
    const m = require('node:module');
    process.argv = [process.argv[0], ${JSON.stringify(CLI)}, '--help'];
    import(${JSON.stringify(CLI)}).then(() => setTimeout(() => console.log(process.moduleLoadList.filter((x) => /sqlite/.test(x)).length), 50));
  `], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\n0\n$/);
});

test('ревью: --replace только файла факта своего проекта; правило, чужой путь, не .md - отказ, файл цел', () => {
  const { kb, repo, home } = fixture();
  const [rule] = JSON.parse(kb(['search', 'коммиты', '--json']).out).results;
  const before = readFileSync(join(repo, 'AGENTS.md'), 'utf8');
  const r = kb(['add', '--replace', rule.id, 'затёр']);
  assert.equal(r.code, 1);
  assert.match(r.err, /not a fact file/);
  write(join(home, 'outside.txt'), 'x');
  write(join(home, 'kb', 'x.md'), 'x');
  for (const ref of ['../../outside.txt', join(home, 'kb', 'x.md'), 'AGENTS.md']) {
    assert.notEqual(kb(['add', '--replace', ref, 'затёр']).code, 0, ref);
  }
  assert.equal(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), before);
  assert.equal(readFileSync(join(home, 'outside.txt'), 'utf8'), 'x');
});

test('ревью: --replace факта worktree из основной копии - тот же id и путь от корня копии', () => {
  const { kb, wt } = fixture();
  const a = /^#(\w+) (\S+)\n$/.exec(kb(['add', 'факт про rsync'], { cwd: wt }).out);
  const r = kb(['add', '--replace', a[1], 'факт про scp']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `#${a[1]} ${a[2]}\n`);
  const r2 = kb(['add', '--replace', a[2], 'факт про ftp'], { cwd: wt });
  assert.equal(r2.out, `#${a[1]} ${a[2]}\n`);
});

test('--replace по id из worktree пишет в свою копию, основная не тронута', () => {
  const { kb, wt, repo } = fixture();
  const [, id, rel] = /^#(\w+) (\S+)\n$/.exec(kb(['add', '--tags', 'main', 'факт про rsync']).out);
  const main = readFileSync(join(repo, rel), 'utf8');
  // Файла в ветке нет (факт новее неё): появляется в worktree, шапка - из основной копии.
  const r = kb(['add', '--replace', id, 'факт про scp'], { cwd: wt });
  assert.equal(r.out, `#${id} ${rel}\n`, r.err);
  assert.match(readFileSync(join(wt, rel), 'utf8'), /tags: \[main\][\s\S]*факт про scp\n$/);
  // Файл в ветке есть: шапка - своя.
  write(join(wt, rel), main.replace('[main]', '[branch]'));
  assert.equal(kb(['add', '--replace', id, 'факт про ftp'], { cwd: wt }).code, 0);
  assert.match(readFileSync(join(wt, rel), 'utf8'), /tags: \[branch\][\s\S]*факт про ftp\n$/);
  assert.equal(readFileSync(join(repo, rel), 'utf8'), main);
});

test('ревью: CLAUDE_WT_KB_OFF - голый kb и неизвестная подкоманда тоже одной строкой', () => {
  const { kb } = fixture();
  for (const args of [[], ['nope']]) {
    const r = kb(args, { extra: { CLAUDE_WT_KB_OFF: '1' } });
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.equal(r.err, 'claude-wt: kb выключена, читай доки\n');
  }
});

test('ревью: с CLAUDE_WT_KB_DIR журнал kb.jsonl - там же, не в ~/.ccfzf/stats', () => {
  const { kb, home } = fixture();
  const dir = join(home, 'bench-kb');
  kb(['search', 'деплой'], { extra: { CLAUDE_WT_KB_DIR: dir } });
  assert.ok(existsSync(join(dir, 'kb.jsonl')));
  assert.ok(!existsSync(join(home, '.ccfzf', 'stats', 'kb.jsonl')));
});

test('ревью: перевод строки в --source и --tags не ломает frontmatter', () => {
  const { kb, repo } = fixture();
  const r = kb(['add', '--source', 'a\nkind: report', '--tags', 'x\ny', 'факт']);
  assert.equal(r.code, 0, r.err);
  const f = join(repo, /^#\w+ (\S+)/.exec(r.out)[1]);
  const text = readFileSync(f, 'utf8');
  assert.match(text, /^---\nkind: fact\ntags: \[x y\]\n/);
  assert.match(text, /\nsource: a kind: report\n/);
});

test('короткие слова: по границе слова, выше остальных; без находки выдача по длинным не пустеет', () => {
  const { kb, repo } = fixture();
  write(join(repo, 'docs', 'hosts.md'), '## Build\nquiet build, деплой не тут\n## Ноутбук\ndeploy на NB вручную\n');
  const lines = kb(['search', 'деплой deploy nb']).out.trim().split('\n');
  assert.match(lines[0], /hosts\.md#Ноутбук/, lines.join('\n'));
  assert.ok(lines.length > 1, 'куски без nb остаются ниже');
  assert.match(kb(['search', 'деплой zz']).out, /README\.md#Деплой/);
  const only = kb(['search', 'nb']);
  assert.equal(only.code, 0, only.err);
  assert.match(only.out, /hosts\.md#Ноутбук/);
  assert.equal(only.out.trim().split('\n').length, 1);
  assert.equal(kb(['search', 'ui']).out, '', 'ui внутри build и quiet - не слово');
  assert.equal(kb(['search', 'на', '--kind', 'history']).out, '');
});

test('-g чужой области: пишет и читает только базу группы', () => {
  const { kb, home, P } = fixture();
  const dir = join(home, '.ccfzf', 'kb');
  assert.match(kb(['search', 'деплой', '-g', 'job']).out, / job README\.md/);
  assert.equal(kb(['index', '-g', 'job', '--rebuild']).code, 0);
  assert.ok(existsSync(join(dir, 'work.db')));
  assert.ok(!existsSync(join(dir, 'home.db')), 'work-группа из home не трогает home.db');
  const back = fixture();
  assert.match(back.kb(['search', 'деплой', '-g', 'chain'], { cwd: join(back.P, 'job') }).out, /repo2/);
  assert.ok(!existsSync(join(back.home, '.ccfzf', 'kb', 'work.db')), 'home-группа из work не трогает work.db');
  assert.match(kb(['search', 'деплой', '-g', 'job', '--scope'], { cwd: join(P, 'repo') }).out, / job /);
  assert.ok(!existsSync(join(dir, 'home.db')));
});

test('отчёт из второго проекта группы - в папке нот владельца, в выдаче один раз и после sync', () => {
  const { kb, home, projects, list } = fixture();
  const notes = join(home, 'group-notes');
  writeFileSync(projects, JSON.stringify(list.map((p) => (p.name === 'repo' ? { ...p, kbPaths: [`${notes}/**/*.md`] } : p))));
  const cwd = join(home, 'projects', 'repo2');
  const r = kb(['add', '--kind', 'report', 'итог: шлюз починен'], { cwd });
  assert.equal(r.code, 0, r.err);
  assert.equal(readdirSync(join(notes, 'kb')).length, 1);
  assert.match(r.out, / ~\/group-notes\/kb\//);
  for (const args of [['search', 'шлюз'], ['search', 'шлюз'], ['index', '--rebuild'], ['search', 'шлюз']]) {
    const s = kb(args, { cwd });
    if (args[0] === 'search') assert.match(s.out, /^#\w+ repo ~\/group-notes\/kb\/[^\n]+\n$/, args.join(' '));
  }
  const id = /^#(\w+)/.exec(r.out)[1];
  const rep = kb(['add', '--replace', id, 'итог: шлюз заменён'], { cwd });
  assert.equal(rep.code, 0, rep.err);
  assert.equal(rep.out.split(' ')[0], `#${id}`);
});

test('база не писаемая: search и add работают с предупреждением, index отказывает', { skip: process.getuid() === 0 }, () => {
  const { kb, home, repo } = fixture();
  kb(['index']);
  const db = join(home, '.ccfzf', 'kb', 'home.db');
  chmodSync(db, 0o400);
  write(join(repo, 'README.md'), '# Repo\n## Новое\nкалибровка\n');
  const s = kb(['search', 'деплой']);
  assert.equal(s.code, 0, s.err);
  assert.match(s.err, /индекс не обновлялся/);
  assert.equal(s.err.trim().split('\n').length, 1);
  assert.equal(kb(['search', 'калибровка']).out, '', 'догона нет');
  assert.equal(kb(['toc']).code, 0);
  const a = kb(['add', 'факт из песочницы']);
  assert.equal(a.code, 0, a.err);
  assert.match(a.err, /индекс не обновлялся/);
  assert.ok(existsSync(join(repo, /^#\w+ (\S+)/.exec(a.out)[1])));
  const i = kb(['index']);
  assert.equal(i.code, 1);
  assert.match(i.err, /not writable/);
});

test('index --rebuild ужимает базу, index без него - нет', () => {
  const { kb, repo, home } = fixture();
  const big = join(repo, 'docs', 'big.md');
  write(big, `## Большое\n${'длинный абзац\n\n'.repeat(4000)}`);
  kb(['index']);
  rmSync(big);
  const free = () => {
    const db = new DatabaseSync(join(home, '.ccfzf', 'kb', 'home.db'));
    try { return db.prepare('pragma freelist_count').get().freelist_count; } finally { db.close(); }
  };
  assert.equal(kb(['index']).code, 0);
  assert.ok(free() > 0);
  const r = kb(['index', '--rebuild']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  assert.equal(free(), 0);
});

test('search: фрагмент строки - вокруг слова, найденного по основе', () => {
  const { kb, repo } = fixture();
  write(join(repo, 'docs', 'ship.md'), `## Порядок\n${'посторонний текст '.repeat(20)}выкатка скриптом\n`);
  assert.match(kb(['search', 'выкатку']).out, /ship\.md#Порядок - ….*выкатка/);
});

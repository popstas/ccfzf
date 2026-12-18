// claude-wt review: разовое ревью ветки через `codex exec --sandbox read-only`. Промпт - по codex-review.md из
// cc-thingz (формат `SEVERITY: file:line - description`, маркер NO ISSUES FOUND), вердикт - по stdout codex.
// Свои коды выхода: 0 чисто (и только MINOR), 1 есть CRITICAL/MAJOR, 2 сбой ревьюера или ошибка аргументов,
// 127 codex не найден. Поэтому команда идёт мимо общего разбора и вывода claude-wt (там 1 - отказ) и сама
// печатает результат. Грабли (docs/claude-wt.md, "review"): stdin codex - /dev/null; промпт - одним аргументом
// argv после `--`, без шелла; stderr codex - в файл, находки только из stdout; свой потолок времени; база в промпте -
// полным SHA. С `--plan <файл>` - ревью плана до раздачи задач: codex читает план и код рабочей копии, база и
// diff не нужны, свой промпт, те же severity и коды выхода. Перед запуском - остаток квоты codex (codex-limit.mjs).
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { closeSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { codexLimit } from '../codex-limit.mjs';
import { appendReview, branchOf, codeOfFindings, isLoggedOutcome, limitInStderr, readReviews, reviewRow, reviewsFile } from '../review-log.mjs';

export const DEFAULTS = { model: 'gpt-6.2-sol', effort: 'high', timeoutMin: 15 };
const CODE = { CLEAN: 0, ISSUES: 1, ERROR: 2, NOT_FOUND: 127 };
const VALUE_FLAGS = new Set(['--base', '--model', '--effort', '--prompt-file', '--context-file', '--rejected', '--timeout', '--plan']);
// Метки, с которыми codex SessionStart-хук ставит codex в шину (cli/lib/bus/adapters/codex*.mjs). Ревьюер не
// член шины: унаследуй он их от `claude-wt agent codex`, встал бы в шину под именем той сессии.
const BUS_ENV = ['CLAUDE_WT_AGENT', 'CLAUDE_WT_AGENT_NAME', 'CLAUDE_WT_SPAWN_ID', 'CLAUDE_WT_AGENT_FLAGS'];
const MAX_TIMER_MS = 2 ** 31 - 1;
const KILL_GRACE_MS = 5000; // SIGTERM -> SIGKILL
const PIPE_GRACE_MS = 2000; // codex вышел, а stdout держит внук

function parseArgs(argv) {
  const o = { json: argv.includes('--json') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') continue;
    if (a === '-h' || a === '--help') { o.help = true; continue; }
    if (a === '--ignore-limit') { o.ignoreLimit = true; continue; }
    const eq = a.indexOf('=');
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    if (!VALUE_FLAGS.has(flag)) {
      return { ...o, error: a.startsWith('-') ? `unknown option: ${a}` : `review takes no arguments, got: ${a}` };
    }
    let v;
    if (flag !== a) v = a.slice(eq + 1);
    else {
      v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) return { ...o, error: `${a} needs a value` };
      i++;
    }
    if (v === '') return { ...o, error: `${flag} needs a value` };
    o[flag.slice(2)] = v;
  }
  return o;
}

// ---- разбор вывода codex

// Тег - в начале строки (допускаются маркер списка и разметка: `- **MAJOR**:`), слово в прозе - не находка.
const TAG = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?[*_`]*(CRITICAL|MAJOR|MINOR)[*_`]*\s*:[*_`]*\s*(.*)$/;
// `file:line[-end][:col]` и разделитель перед описанием (` - `, ` — `, `: ` или пробел).
const LOC = /^`?([^`]+?):(\d+)(?:[-–]\d+)?(?::\d+)?`?(?::\s*|\s+(?:[-–—]+\s+)?)(.*)$/;
// Путь с пробелом - только похожий на путь (есть / или расширение), иначе «the retry at step:3» стал бы файлом.
const looksLikePath = (f) => !/\s/.test(f) || f.includes('/') || /\.\w+$/.test(f);
export const MARKER = 'NO ISSUES FOUND';
const REPEAT = /\[REPEAT\]/;
// Маркер - только отдельной строкой (разметка вокруг и точка в конце - внутри или снаружи разметки - допустимы):
// «could not report NO ISSUES FOUND» в прозе - не вердикт.
const isMarker = (line) => line.replace(/^[\s*_`]+|[\s*_`.]+$/g, '') === MARKER;

export function parseFindings(text) {
  const findings = [];
  const counts = { critical: 0, major: 0, minor: 0 };
  let repeats = 0;
  const lines = String(text ?? '').split('\n');
  for (const raw of lines) {
    const m = TAG.exec(raw.trimEnd());
    if (!m) continue;
    const severity = m[1];
    const rest = m[2].trim();
    const m2 = LOC.exec(rest);
    const l = m2 && looksLikePath(m2[1]) ? m2 : null;
    // Не разобрался file:line - находка всё равно считается: иначе MAJOR выпал бы из гейта.
    const f = l
      ? { severity, file: l[1], line: Number(l[2]), description: l[3].trim() }
      : { severity, file: null, line: null, description: rest };
    // [REPEAT] - codex повторяет замечание, которое автор отклонил (--rejected), и говорит, что изменилось. На code
    // не влияет; считаются повторы только CRITICAL/MAJOR.
    if (REPEAT.test(f.description)) {
      f.repeat = true;
      if (severity !== 'MINOR') repeats++;
    }
    findings.push(f);
    counts[severity.toLowerCase()]++;
  }
  return { findings, counts, marker: lines.some(isMarker), repeats };
}

// ---- git

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function gitOk(args, cwd) {
  try { git(args, cwd); return true; } catch { return false; }
}

// Ветка по умолчанию origin: origin/HEAD, иначе origin/main, origin/master.
function defaultBase(top) {
  try {
    const head = git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], top);
    if (head) return head;
  } catch { /* origin/HEAD не задан */ }
  for (const b of ['origin/main', 'origin/master']) {
    if (gitOk(['rev-parse', '--verify', '--quiet', `${b}^{commit}`], top)) return b;
  }
  return null;
}

// ---- промпт

// Блок --rejected: отклонённые автором замечания и причины - файлом (путь, не текст: argv ограничен 128 KiB).
export function rejectedBlock(rejectedFile) {
  return rejectedFile
    ? `The author has already rejected some earlier findings of this change, each with a reason: read ${rejectedFile}. Do not repeat a finding listed there while its reason still holds. If you think the reason is wrong, or the code has changed since, report the finding again with the tag [REPEAT] at the start of its description (\`SEVERITY: file:line - [REPEAT] description\`) and say what changed. `
    : '';
}

export function defaultPrompt({ base, head, contextFile, rejectedFile, dirty = false }) {
  const intent = contextFile
    ? `Read the intent at ${contextFile} (a PR description or a plan) before evaluating findings — this lets you distinguish intentional design decisions from real defects. `
    : '';
  return `First read these project guidance files if present: AGENTS.md, CLAUDE.md, docs/adr/. They hold the project's rules and the decisions already taken.

Review code changes of commit ${head}. Run \`git diff ${base}...${head}\` to see changes. Read source files for context; where the working copy may differ from ${head}, read the file as committed: \`git show ${head}:<file>\`. ${intent}${rejectedBlock(rejectedFile)}${dirty ? `The working copy has uncommitted changes or untracked files: they are not part of the change under review. Judge the committed code of ${head}, and do not let the uncommitted edits or untracked files hide or excuse a defect of the commit. ` : ''}Check for: bugs, security issues, race conditions, error handling, code quality. Run the project's tests if that is possible in this read-only sandbox; a test that fails only because the sandbox forbids writing files, sockets or network is not a finding. Do not modify any file.

Tag each finding with severity:
- CRITICAL: bugs causing crashes, data loss, security holes, race conditions
- MAJOR: real correctness issues — incorrect behavior, missing error handling, broken contracts
- MINOR: style, documentation drift, doc/code inconsistencies, nits, optional improvements

Format each finding on its own single line as: \`SEVERITY: file:line - description\`. For each finding propose a concrete fix at the end of its description, on the same line: \`... Fix: <what to change>\`.

If nothing found: ${MARKER}.
`;
}

// Промпт ревью плана. План и намерение - абсолютными путями, не текстом: один аргумент argv в Linux - не больше
// 128 KiB, а планы в docs/superpowers/plans бывают по 110 KB.
export function planPrompt({ plan, contextFile, rejectedFile }) {
  const intent = contextFile
    ? `Read the intent at ${contextFile} (the task or spec this plan implements) before evaluating findings — a step the intent asks for is not a defect, a requirement of the intent the plan misses is. `
    : '';
  return `First read these project guidance files if present: AGENTS.md, CLAUDE.md, docs/adr/. They hold the project's rules and the decisions already taken.

Review the implementation plan at ${plan} before any of it is implemented. Read the plan in full, then read the source files, tests and docs it touches in this working copy (the code as it is now, before the plan) to check the plan against the real code. ${intent}${rejectedBlock(rejectedFile)}Check for:
- wrong assumptions about the code: files, functions, flags, fields, formats or behavior the plan relies on that do not exist or work differently;
- missing steps and dependencies: a wrong order, a caller or reader of a changed thing left out, docs, tests or config that must change together with the code;
- data and race risks: data loss or corruption, concurrent writers, partial writes, programs that read the output and would break;
- no verification: a step whose result nothing checks (no test, no command, no expected output);
- contradictions with AGENTS.md, CLAUDE.md or docs/adr/.
Do not implement the plan and do not modify any file. If you cannot read the plan file, say so and do not print ${MARKER}.

Tag each finding with severity:
- CRITICAL: the plan as written would lose or corrupt data, break a main path, or rests on a wrong assumption that invalidates it
- MAJOR: the result would be wrong or incomplete — a wrong assumption, a missing step or dependency, a risky step with no verification, a contradiction with AGENTS.md or an ADR
- MINOR: unclear wording, doc nits, optional improvements

Format each finding on its own single line as: \`SEVERITY: file:line - description\`, where file:line is the plan line (${plan}:<line>) or the code location the finding is about. For each finding propose a concrete fix of the plan at the end of its description, on the same line: \`... Fix: <what to change in the plan>\`.

If nothing found: ${MARKER}.
`;
}

// ---- запуск codex

function runCodex({ bin, args, cwd, env, timeoutMs, stderrFile }) {
  return new Promise((done) => {
    const errFd = openSync(stderrFile, 'w');
    let child;
    try {
      // stdin 'ignore' - это /dev/null: codex exec читает stdin и с промптом в argv, а унаследованный открытый
      // канал держал бы его вечно. detached - своя группа процессов, чтобы по таймауту убить и внуков.
      child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', errFd], detached: true });
    } catch (e) {
      closeSync(errFd);
      done({ spawnError: e, stdout: '' });
      return;
    }
    closeSync(errFd);
    const chunks = [];
    const r = { stdout: '', exitCode: null, signal: null, timedOut: false, interrupted: null, spawnError: null };
    let exited = false;
    let ended = false;
    let finished = false;
    const timers = [];
    const killGroup = (sig) => {
      try { process.kill(-child.pid, sig); } catch { /* группы уже нет */ }
    };
    const stop = () => {
      killGroup('SIGTERM');
      timers.push(setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS));
    };
    const onSignal = (sig) => { r.interrupted = sig; stop(); };
    const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const s of SIGNALS) process.on(s, onSignal);
    const finish = () => {
      if (finished) return;
      finished = true;
      for (const t of timers) clearTimeout(t);
      for (const s of SIGNALS) process.off(s, onSignal);
      if (r.timedOut || r.interrupted) killGroup('SIGKILL');
      child.stdout?.destroy();
      r.stdout = Buffer.concat(chunks).toString('utf8');
      done(r);
    };
    timers.push(setTimeout(() => { r.timedOut = true; stop(); }, timeoutMs));
    child.on('error', (e) => { r.spawnError = e; finish(); });
    child.stdout.on('data', (d) => chunks.push(d));
    child.stdout.on('end', () => { ended = true; if (exited) finish(); });
    child.on('exit', (code, signal) => {
      exited = true;
      r.exitCode = code;
      r.signal = signal;
      if (ended) finish();
      else timers.push(setTimeout(finish, PIPE_GRACE_MS));
    });
  });
}

// ---- вердикт и вывод

// reason - почему code 2 (журнал ревью, docs/claude-wt.md «review»): limit | timeout | empty-diff | failed; у ошибки
// аргументов и сбоев до запуска codex его нет, у 0/1 - null. 127 - reason not-found.
const fail = (error, reason) => ({ code: CODE.ERROR, verdict: 'error', error, ...(reason && { reason }) });

export function judge(run) {
  if (run.spawnError?.code === 'ENOENT') return { code: CODE.NOT_FOUND, verdict: 'not-found', reason: 'not-found', error: 'codex not found in PATH (or CODEX_BIN)' };
  if (run.spawnError) return fail(`codex did not start: ${run.spawnError.message}`, 'failed');
  if (run.timedOut) return fail(`timeout: codex killed after ${run.timeoutMin} min`, 'timeout');
  if (run.interrupted) return fail(`interrupted by ${run.interrupted}: codex killed`, 'failed');
  // Лимит - только на пути сбоя (ненулевой выход или пустой stdout): вердикт 0/1 им не заменить.
  const limit = limitInStderr(run.stderrTail);
  if (run.exitCode !== 0) return fail(limit ? `codex stopped: usage limit hit (exit ${run.exitCode ?? `signal ${run.signal}`})` : `codex exited with ${run.exitCode ?? `signal ${run.signal}`}`, limit ? 'limit' : 'failed');
  if (!run.stdout.trim()) return fail(limit ? 'codex stopped: usage limit hit (empty stdout)' : 'codex printed nothing: empty stdout', limit ? 'limit' : 'failed');
  const p = parseFindings(run.stdout);
  const out = { counts: p.counts, findings: p.findings, marker: p.marker, repeats: p.repeats };
  const code = codeOfFindings(p);
  if (code === CODE.ISSUES) return { code, verdict: 'issues', reason: null, ...out };
  if (code === CODE.CLEAN) return { code, verdict: 'clean', reason: null, ...out };
  return { ...fail(`codex output has neither findings nor ${MARKER}`, 'failed'), ...out };
}

const EMPTY = { counts: { critical: 0, major: 0, minor: 0 }, findings: [], marker: false, repeats: 0 };

function emit(res, { json, stdout = '' }) {
  const r = { ...EMPTY, stderrFile: null, seconds: 0, ...res };
  if (json) {
    const { code, verdict, counts, findings, stderrFile, seconds, error, ...rest } = r;
    process.stdout.write(`${JSON.stringify({ verdict, code, counts, findings, stderrFile, seconds, ...(error && { error }), ...rest })}\n`);
  } else if (stdout) {
    process.stdout.write(stdout.endsWith('\n') ? stdout : `${stdout}\n`);
  }
  for (const w of r.warnings ?? []) process.stderr.write(`claude-wt review: warning: ${w}\n`);
  if (r.error) process.stderr.write(`claude-wt review: ${r.error}\n`);
  if (r.stderrFile) {
    const c = r.counts;
    process.stderr.write(`claude-wt review: ${r.verdict} - critical ${c.critical}, major ${c.major}, minor ${c.minor} in ${r.seconds} s; codex stderr: ${r.stderrFile}\n`);
  }
  return r.code;
}


// Хвост файла (до max байт) как текст: stderr codex бывает большим из-за эха промпта, а нужны заголовок и конец.
// Заголовок (session id) - в начале, поэтому берём и начало: первые 8 KiB + последние max.
function readTail(file, max) {
  try {
    const fd = openSync(file, 'r');
    try {
      const size = fstatSync(fd).size;
      const read = (pos, len) => { const b = Buffer.alloc(len); const n = readSync(fd, b, 0, len, pos); return b.toString('utf8', 0, n); };
      if (size <= max + 8192) return read(0, size);
      return `${read(0, 8192)}\n${read(size - max, max)}`;
    } finally { closeSync(fd); }
  } catch { return ''; }
}

function headOf(top) {
  try { return git(['rev-parse', '--verify', 'HEAD^{commit}'], top); } catch { return null; }
}

function readContextFile(o, cwd) {
  if (!o['context-file']) return { path: null };
  const path = resolve(cwd, o['context-file']);
  try {
    if (!statSync(path).isFile()) return { error: `--context-file is not a file: ${path}` };
  } catch (e) { return { error: `--context-file: ${e.message}` }; }
  return { path };
}

// --rejected: список отклонённых находок с причинами. Нет файла, не файл или пусто - ошибка аргументов (как
// --context-file). count - число пунктов: маркированные и нумерованные строки, иначе абзацы без заголовков.
export function countRejected(text) {
  const bullets = String(text).split('\n').filter((l) => /^ {0,3}(?:[-*+]|\d+[.)])\s+\S/.test(l)).length;
  if (bullets) return bullets;
  return String(text).split(/\n\s*\n/).filter((b) => b.trim() && !/^\s*#/.test(b)).length || 1;
}

function readRejectedFile(o, cwd) {
  if (!o.rejected) return { path: null, count: 0 };
  const path = resolve(cwd, o.rejected);
  let text;
  try {
    if (!statSync(path).isFile()) return { error: `--rejected is not a file: ${path}` };
    text = readFileSync(path, 'utf8');
  } catch (e) { return { error: `--rejected: ${e.message}` }; }
  if (!text.trim()) return { error: `--rejected is empty: ${path}` };
  return { path, count: countRejected(text) };
}

// Ревью ветки: база, diff <база>...HEAD, предупреждение о грязном дереве - и промпт по ним.
function branchTarget(o, top, cwd, rejected) {
  const base = o.base ?? defaultBase(top);
  if (!base) return { error: 'no default branch of origin (origin/HEAD, origin/main, origin/master); pass --base <ref>' };
  // В промпт - полный SHA, не имя: имя ref может нести `$` и обратные кавычки, а codex выполнит строку шеллом.
  let baseSha;
  try {
    if (base.startsWith('-')) throw new Error('starts with -');
    baseSha = git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], top);
  } catch { return { error: `base not found: ${base}` }; }
  // HEAD - тоже SHA, снятый до запуска: коммит или checkout во время ревью не подменят ревизию в промпте.
  const headSha = git(['rev-parse', '--verify', 'HEAD^{commit}'], top);
  // Ветка - в тот же момент, что и SHA: журнал пишет их парой (checkout во время ревью её не сменит).
  const branch = branchOf(top);
  // diff --quiet: 1 - есть изменения, 0 - нечего ревьюить, прочее - git не смог (нет merge base в shallow clone):
  // тогда и codex не получит diff.
  const d = spawnSync('git', ['diff', '--quiet', `${baseSha}...${headSha}`], { cwd: top, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
  if (d.status === 0) return { error: `nothing to review: no changes between ${base} and HEAD`, reason: 'empty-diff', headSha, branch, fields: { base, baseSha } };
  if (d.status !== 1) return { error: `git diff ${base}...HEAD failed (${d.status ?? d.signal}): ${(d.stderr || d.error?.message || '').trim()}` };
  const warnings = [];
  // Неотслеживаемые (не игнорируемые) файлы - тоже грязь: неотслеживаемый модуль закроет импорт, которого нет в коммите.
  const dirty = Boolean(git(['status', '--porcelain'], top));
  if (dirty) warnings.push('uncommitted changes and untracked files are not reviewed: only commits up to HEAD');

  let prompt;
  if (o['prompt-file']) {
    try { prompt = readFileSync(resolve(cwd, o['prompt-file']), 'utf8'); } catch (e) { return { error: `--prompt-file: ${e.message}` }; }
    if (!prompt.trim()) return { error: `--prompt-file is empty: ${o['prompt-file']}` };
  } else {
    const ctx = readContextFile(o, cwd);
    if (ctx.error) return ctx;
    prompt = defaultPrompt({ base: baseSha, head: headSha, contextFile: ctx.path, rejectedFile: rejected.path, dirty });
  }
  return { prompt, headSha, branch, warnings, fields: { base, baseSha } };
}

// Ревью плана: ни базы, ни diff (пустой diff - не ошибка), ни предупреждения о грязном дереве - codex читает
// рабочую копию как есть, а сам план обычно не закоммичен.
function planTarget(o, top, cwd, rejected) {
  if (o['prompt-file']) return { error: '--plan uses its own prompt; with --prompt-file name the plan in your own prompt' };
  if (o.base !== undefined) return { error: '--base has no meaning with --plan: a plan review reads no diff' };
  const plan = resolve(cwd, o.plan);
  let text;
  try {
    if (!statSync(plan).isFile()) return { error: `--plan is not a file: ${plan}` };
    text = readFileSync(plan, 'utf8');
  } catch (e) { return { error: `--plan: ${e.message}` }; }
  if (!text.trim()) return { error: `--plan is empty: ${plan}` };
  const ctx = readContextFile(o, cwd);
  if (ctx.error) return ctx;
  return { prompt: planPrompt({ plan, contextFile: ctx.path, rejectedFile: rejected.path }), headSha: headOf(top), branch: branchOf(top), warnings: [], fields: { plan } };
}

async function review(o, env) {
  const cwd = process.cwd();
  let top;
  try { top = git(['rev-parse', '--show-toplevel'], cwd); } catch { return fail(`not a git repository: ${cwd}`); }

  const timeoutMin = o.timeout === undefined ? DEFAULTS.timeoutMin : Number(o.timeout);
  if (!Number.isFinite(timeoutMin) || timeoutMin <= 0) return fail(`--timeout must be minutes above 0, got: ${o.timeout}`);
  // setTimeout берёт не больше 2^31-1 мс (~24.8 суток), больше - срабатывает через 1 мс и убил бы codex сразу.
  if (timeoutMin * 60000 > MAX_TIMER_MS) return fail(`--timeout must be at most ${Math.floor(MAX_TIMER_MS / 60000)} minutes, got: ${o.timeout}`);
  if (o['prompt-file'] && o['context-file']) {
    return fail('--context-file goes into the default prompt; with --prompt-file name the file in your own prompt');
  }
  if (o['prompt-file'] && o.rejected) {
    return fail('--rejected goes into the default prompt; with --prompt-file name the file in your own prompt');
  }
  const rejected = readRejectedFile(o, cwd);
  if (rejected.error) return fail(rejected.error);

  const mode = o.plan === undefined ? 'branch' : 'plan';
  const target = mode === 'branch' ? branchTarget(o, top, cwd, rejected) : planTarget(o, top, cwd, rejected);
  // Исход без запуска codex, который всё же пишется в журнал (пустой diff, лимит квоты).
  const notRun = (error, reason) => {
    const now = Date.now();
    return { ...fail(error, reason), ...target.fields, headSha: target.headSha, journal: { top, mode, branch: target.branch, rejectedGiven: rejected.count, startMs: now, endMs: now, stderrText: '' } };
  };
  // Прочие сбои до запуска в журнал не идут.
  if (target.error) return target.reason === 'empty-diff' ? notRun(target.error, 'empty-diff') : fail(target.error);
  const { prompt, headSha, warnings, fields } = target;
  if (!o.ignoreLimit) {
    const limit = await codexLimit(env);
    if (limit.refuse) return notRun(limit.refuse, 'limit');
    if (limit.warning) warnings.push(limit.warning);
  }

  const model = o.model ?? (env.CODEX_MODEL || DEFAULTS.model);
  const effort = o.effort ?? (env.CODEX_EFFORT || DEFAULTS.effort);
  const args = [
    'exec', '--sandbox', 'read-only',
    '-m', model,
    '-c', `model_reasoning_effort=${effort}`,
    // `-c stream_idle_timeout_ms=...` из cc-thingz не ставим: codex 0.172 корневой ключ не знает (`--strict-config`:
    // unknown configuration field) и молча игнорирует, а у встроенного провайдера openai его не переопределить
    // (model_providers.openai - reserved). Потолок времени - свой --timeout.
    '--', prompt,
  ];
  const childEnv = { ...env };
  for (const k of BUS_ENV) delete childEnv[k];

  const dir = mkdtempSync(join(tmpdir(), 'claude-wt-review-'));
  writeFileSync(join(dir, 'prompt.md'), prompt);
  const stderrFile = join(dir, 'codex.stderr');
  const t0 = Date.now();
  const run = await runCodex({ bin: env.CODEX_BIN || 'codex', args, cwd: top, env: childEnv, timeoutMs: timeoutMin * 60000, stderrFile });
  const t1 = Date.now();
  const seconds = Math.round((t1 - t0) / 100) / 10;
  if (run.stdout) writeFileSync(join(dir, 'codex.stdout'), run.stdout);
  const stderrText = readTail(stderrFile, 65536);
  const verdict = judge({ ...run, timeoutMin, stderrTail: stderrText });
  // HEAD пропал - тоже сдвиг.
  const headNow = headOf(top);
  if (headNow !== headSha) warnings.push(`HEAD moved during the review: the verdict is about ${headSha ?? 'no commit'}, HEAD is now ${headNow ?? 'unknown'}`);
  return { ...verdict, stderrFile, seconds, ...fields, headSha, model, effort, warnings, stdout: run.stdout, journal: { top, mode, branch: target.branch, rejectedGiven: rejected.count, startMs: t0, endMs: t1, stderrText } };
}

export default async function run(argv, env, { usage = '' } = {}) {
  const o = parseArgs(argv);
  if (o.help && !o.error) {
    process.stdout.write(usage);
    return CODE.CLEAN;
  }
  let res;
  try {
    res = o.error ? fail(o.error) : await review(o, env);
  } catch (e) {
    res = fail(e.message);
  }
  const { stdout, journal, ...rest } = res;
  // Строка журнала: после вердикта, до вывода (предупреждение о журнале - в тот же вывод). Сбой журнала код не меняет.
  // Пустой CCFZF_REVIEWS_LOG - журнал выключен, без предупреждения.
  if (journal && isLoggedOutcome(rest) && reviewsFile(env)) {
    try {
      let existing = [];
      try { existing = readReviews(reviewsFile(env)).rows; } catch { /* журнал не читается: прогон считается первым */ }
      const w = await appendReview(env, reviewRow({ env, ctx: { ...journal, existing }, res: rest }));
      if (!w.ok) (rest.warnings ??= []).push(`reviews journal: ${w.warning}`);
    } catch (e) {
      (rest.warnings ??= []).push(`reviews journal: ${e.message}`);
    }
  }
  return emit(rest, { json: o.json, stdout });
}

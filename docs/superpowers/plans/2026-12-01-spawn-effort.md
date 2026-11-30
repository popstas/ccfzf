# `session spawn --effort` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `claude-wt session spawn --effort <level>` запускает ребёнка на заданном effort или отказывает с причиной, но никогда не запускает молча на другом.

**Architecture:** Как у `--model`: CLI кладёт рядом с промптом файл `<sessionId>.effort`, `claude-wt-new` читает его и передаёт `--effort`. Тело запроса к менеджеру окон не меняется. Отличие от `--model`: неверный файл останавливает запуск (exit 2).

**Tech Stack:** bash (`claude-wt-new`), Node ESM без зависимостей (`cli/`), `node --test`, Python-тесты без pytest (файл запускается сам).

**Spec:** `docs/superpowers/specs/2026-12-01-spawn-effort-design.md`

## Global Constraints

- Уровни: `low`, `medium`, `high`, `xhigh`, `max`. Только в нижнем регистре, ничего не исправляется и не обрезается, кроме переводов строки в конце файла.
- Файл: `~/.ccfzf/prompts/<sessionId>.effort`, права 0600, содержимое `<уровень>\n`.
- Порядок argv: `… [--permission-mode <m>] [--model <name>] [--effort <level>] [--mcp-config <file>] [--dangerously-load-development-channels …] [-- <prompt>]`.
- Без файла и флага argv и тело `session-new` прежние. Семь аргументов `claude-wt-new` не меняются.
- `CLAUDE_EFFORT` родителя по-прежнему сбрасывается. `--model` ведёт себя как раньше.
- Тексты ошибок, справка и документация в `docs/` на английском. Комментарии, тесты и коммиты на русском (conventional commits).
- Репозиторий публичный: в коде, тестах, коммитах и PR нет имён машин, людей, настоящих сессий и проектов, id и домашних путей.
- Работать только в worktree ветки `feat/spawn-effort`. Основной checkout не трогать: на него указывают симлинки живых команд. Не добавлять в коммиты чужие файлы.
- Skills, мерж и выкатка в план не входят, на них нужно отдельное разрешение.

## Review Focus

- Вместо уровня следующий флаг (`--effort --model sonnet`): отказ с `--effort` в тексте, ничего не записано и не отправлено. Тест в Task 2.
- `Medium` или ` medium`: отказ, а не исправление. Тесты в Task 1 и Task 2.
- Файл с CRLF (`medium\r\n`): exit 2, ребёнок не запущен. Тест в Task 1.
- Рядом лежит `.effort` другой сессии: флаг не добавляется. Тест в Task 1.
- Исход неизвестен (таймаут): `.effort` остаётся, окно могло открыться и ещё не прочитать файл. Тест в Task 2.

---

### Task 1: `claude-wt-new` читает `<sessionId>.effort`

**Files:**
- Modify: `claude-wt-new` (шапка; чтение боковых файлов после `.model`; сборка `args`)
- Modify: `docs/children.md` (раздел «Files next to the prompt»; п. 2 раздела «What happens next»)
- Test: `tests/test_claude_wt_new.py`

**Interfaces:**
- Produces: в тексте `claude-wt-new` есть буквальная строка `$sid.effort` (`f=$side_dir/$sid.effort`): по ней Task 2 узнаёт, что обёртка поддерживает флаг. Файл: одно слово уровня и переводы строки в конце.

- [x] **Step 1: Написать падающие тесты**

В `side()` добавить параметр `effort=None` и запись в `<sid>.effort` по образцу `model`. В `test_a_side_file_that_is_not_a_file_starts_nothing` добавить `"effort"` в список. В `test_no_side_files_no_flags` передать `effort="medium\n"` в оба вызова `side` для чужой сессии. Новые тесты после тестов модели:

```python
def test_an_effort_file_is_passed_as_effort():
    for text, want in (("low\n", "low"), ("medium\n", "medium"), ("high", "high"),
                       ("xhigh\n", "xhigh"), ("max\n\n", "max")):
        e = Env()
        f = side(e, mcp="{}", model="sonnet\n", effort=text)
        r = e.run(*e.good(mode="plan"))
        assert r.returncode == 0, (text, r.stderr)
        assert e.called()["argv"] == [
            "-n", "t", "--session-id", SID, "--permission-mode", "plan",
            "--model", "sonnet", "--effort", want,
            "--mcp-config", str(f["mcp"].resolve()), "--", "скажи ок"], (text, e.called())


def test_effort_with_a_fork_and_without_a_prompt():
    e = Env()
    head_transcript(e)
    side(e, fork="", effort="medium\n")
    assert e.run(*e.good()).returncode == 0
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID, *FORK,
                                  "--effort", "medium", "--", "скажи ок"], e.called()
    e = Env()
    side(e, effort="medium\n", where=e.root / ".ccfzf" / "prompts")
    assert e.run(*e.good(prompt="-")).returncode == 0
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID,
                                  "--effort", "medium"], e.called()


def test_a_bad_effort_starts_nothing():
    """В отличие от модели effort - условие запуска: на другом уровне ребёнок не стартует."""
    bad = {"empty": "", "only newlines": "\n\n", "upper case": "Medium\n",
           "unknown": "ultra\n", "leading space": " medium\n", "trailing space": "medium \n",
           "carriage return": "medium\r\n", "two lines": "medium\nhigh\n",
           "option": "--dangerously-skip-permissions\n", "injection": "medium; id\n"}
    for label, text in bad.items():
        e = Env()
        side(e, effort=text)
        r = e.run(*e.good())
        assert r.returncode == 2, (label, r.returncode, r.stderr)
        assert "claude-wt-new:" in r.stderr and "effort" in r.stderr, (label, r.stderr)
        e.nothing_happened(label)


def test_an_effort_file_that_cannot_be_read_starts_nothing():
    e = Env()
    (e.prompt.parent / (SID + ".effort")).symlink_to(e.root / "missing")
    r = e.run(*e.good())
    assert r.returncode == 2, (r.returncode, r.stderr)
    e.nothing_happened("broken symlink")
    if os.geteuid() != 0:  # root читает и файл без прав
        e = Env()
        side(e, effort="medium\n")["effort"].chmod(0)
        r = e.run(*e.good())
        assert r.returncode == 2, (r.returncode, r.stderr)
        e.nothing_happened("no permission")
```

- [x] **Step 2: Убедиться, что тесты падают**

Run: `python3 tests/test_claude_wt_new.py`
Expected: FAIL (AssertionError). Файл останавливается на первой ошибке, поэтому новые тесты запустить ещё и по одному: `python3 -c "import sys; sys.path.insert(0,'tests'); import test_claude_wt_new as t; t.<имя теста>()"`. Падают все четыре новых и `test_a_side_file_that_is_not_a_file_starts_nothing`; `test_no_side_files_no_flags` проходит и до правки.

- [x] **Step 3: Прочитать файл и передать флаг в `claude-wt-new`**

После блока `.model`: если `$side_dir/$sid.effort` существует или это ссылка (`-e || -L`), а обычным читаемым файлом не является, то `die "cannot read effort file: …"`. Содержимое, прочитанное через `$(<"$f")`, сверить в `case` с `low|medium|high|xhigh|max`, иначе `die "bad effort in …: '…'"`. Если чтение не удалось, тоже `die`. В `args` добавить `--effort` сразу после `--model`. В шапке описать файл, причину отличия от `.model` и обновить строку запуска claude.

- [x] **Step 4: Убедиться, что тесты проходят**

Run: `python3 tests/test_claude_wt_new.py && python3 tests/test_fork_child.py`
Expected: у каждого теста `ok <имя>`, код выхода 0.

- [x] **Step 5: Обновить `docs/children.md`**

Добавить пункт про `<sessionId>.effort`: пять уровней, переводы строки в конце отбрасываются, файл пишет `claude-wt session spawn --effort`, неверный или нечитаемый даёт exit 2. Абзац про исключение `.model` остаётся верным: исключение только модель, effort - условие запуска. В команду запуска добавить `[--effort <level>]` после `[--model <name>]`, в пояснении под ней `--effort` тоже отнести к флагам из боковых файлов. Отдельно: флаг действует только на этот запуск, после закрытия и `claude --resume` effort может вернуться к умолчанию.

- [x] **Step 6: Commit**

```bash
git add claude-wt-new docs/children.md tests/test_claude_wt_new.py
git commit -m "feat(spawn): claude-wt-new передаёт --effort из файла рядом с промптом"
```

### Task 2: `session spawn --effort` и уборка файла

**Files:**
- Modify: `cli/lib/commands/session-spawn.mjs` (шапка, `sideArgs`, проверка обёртки рядом с `requireModelSupport`, `spawnChild`)
- Modify: `cli/lib/commands/session-close.mjs` (шапка и список удаляемых файлов, около строки 82)
- Modify: `cli/claude-wt.mjs:48` (справка)
- Modify: `docs/claude-wt.md` (строка `session spawn`; в строке или описании `session close` - только если там перечислены файлы)
- Test: `tests/cli/session-spawn.test.mjs`, `tests/cli/session-close.test.mjs`, `tests/cli/help.test.mjs`

**Interfaces:**
- Consumes: `$sid.effort` в тексте `claude-wt-new` и формат файла из Task 1.
- Produces: флаг `--effort <level>`; поля `effort` и `effortFile` (абсолютный путь) в ответе, `--dry-run` и `ok: 'unknown'`. Без флага этих полей нет.

- [x] **Step 1: Написать падающие тесты**

`wtNew` в `session-spawn.test.mjs` получает третий параметр `effort = true` и строку `'f=$side_dir/$sid.effort'`. В начале нового раздела: `const spawnArgs = (url, ...extra) => ['--task', 't', '--prompt-file', promptFile, '--url', url, '--session-id', SID, ...extra];`

```js
test('effort: same body, effort file 600, in the output', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const plain = await runAsync(SPAWN, spawnArgs(m.url), e.env);
    assert.equal(plain.code, 0, plain.stdout);
    assert.ok(!('effort' in plain.json) && !('effortFile' in plain.json));
    rmSync(join(e.home, '.ccfzf/prompts'), { recursive: true, force: true });
    const r = await runAsync(SPAWN, spawnArgs(m.url, '--effort', 'medium'), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(m.bodies[1], m.bodies[0], 'тело session-new от --effort не меняется');
    assert.deepEqual(prompts(), [`${SID}.effort`, `${SID}.md`, `${SID}.task.md`]);
    assert.equal(mode(`.ccfzf/prompts/${SID}.effort`), 0o600);
    assert.equal(readFileSync(join(e.home, `.ccfzf/prompts/${SID}.effort`), 'utf8'), 'medium\n');
    assert.equal(r.json.effort, 'medium');
    assert.equal(r.json.effortFile, join(e.home, `.ccfzf/prompts/${SID}.effort`));
  } finally { m.close(); }
});

test('effort: every level passes, dry-run shows it and writes nothing', () => {
  wtNew();
  for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
    const r = dry('--session-id', SID, '--effort', level);
    assert.equal(r.code, 0, `${level}: ${r.stdout}`);
    assert.equal(r.json.effort, level);
    assert.equal(r.json.effortFile, join(e.home, `.ccfzf/prompts/${SID}.effort`));
    assert.ok(!('effort' in r.json.body));
  }
  assert.deepEqual(prompts(), []);
  const plain = dry('--session-id', SID);
  assert.ok(!('effort' in plain.json) && !('effortFile' in plain.json));
});

test('effort: bad or missing value fails before any write or request', async () => {
  wtNew();
  const m = await mockManager();
  try {
    for (const extra of [['--effort'], ['--effort', ''], ['--effort', '--model', 'sonnet'], ['--effort', 'Medium'],
      ['--effort', ' medium'], ['--effort', 'ultra'], ['--effort', 'medium\n'], ['--effort', 'medium; id']]) {
      const r = await runAsync(SPAWN, spawnArgs(m.url, ...extra), e.env);
      assert.equal(r.code, 1, `${JSON.stringify(extra)}: ${r.stdout}`);
      assert.match(r.json.error, /--effort/);
    }
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
});

test('effort: an older or missing claude-wt-new is refused before any write or request', async () => {
  wtNew(true, true, false);
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, spawnArgs(m.url, '--effort', 'medium'), e.env);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.json.error, /--effort.*claude-wt-new/);
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
    assert.equal(dry('--effort', 'medium').code, 1, 'dry-run тоже отказывает');
    assert.equal(dry('--model', 'sonnet').code, 0, 'модель от проверки effort не зависит');
    assert.equal(dry().code, 0, 'без --effort проверки нет');
  } finally { m.close(); }
  rmSync(join(e.home, 'bin/claude-wt-new'));
  const r = run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--dry-run', '--effort', 'medium'],
    { ...e.env, PATH: join(e.home, 'bin') + ':/usr/bin:/bin' });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /--effort.*PATH/);
});

test('effort file removed on refusal and when the manager is unreachable', async () => {
  wtNew();
  const m = await mockManager(403);
  try {
    assert.equal((await runAsync(SPAWN, spawnArgs(m.url, '--effort', 'medium'), e.env)).code, 1);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
  const gone = await mockManager();
  gone.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await runAsync(SPAWN, spawnArgs(gone.url, '--effort', 'medium'), e.env)).code, 1);
  assert.deepEqual(prompts(), []);
});

test('effort with model and fork: all three files', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, spawnArgs(m.url, '--fork', '--model', 'sonnet', '--effort', 'medium'), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(prompts(), [`${SID}.effort`, `${SID}.fork`, `${SID}.md`, `${SID}.model`, `${SID}.task.md`]);
  } finally { m.close(); }
});
```

Если `e.home` в этом файле общий для всех тестов, то после `rmSync(… 'bin/claude-wt-new')` вернуть обёртку вызовом `wtNew()`.

Остальные тесты:
- `таймаут менеджера: код 3, …`: отдельный такой же тест `effort: таймаут оставляет файл и показывает его в ответе` с `--effort medium` и `wtNew()`. Проверки: код 3, `r.json.ok === 'unknown'`, `r.json.effort === 'medium'`, файл `<r.json.sessionId>.effort` есть. Старый тест не менять.
- `session-close.test.mjs`: добавить `'effort'` в список расширений теста «close удаляет копии промпта и файлы канала».
- `help.test.mjs`: добавить `assert.match(r.stdout, /session spawn .*\[--effort <level>\]/);`. Проверку `--model` не менять.

- [x] **Step 2: Убедиться, что тесты падают**

Run: `node --test tests/cli/session-spawn.test.mjs tests/cli/session-close.test.mjs tests/cli/help.test.mjs`
Expected: FAIL у новых тестов effort и у изменённых тестов `close` и справки, остальные проходят.

- [x] **Step 3: Реализовать флаг**

В `session-spawn.mjs`:
- `const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];`. `sideArgs` возвращает ещё и `effort` (строка или `undefined`). Если значение не строка или его нет в `EFFORTS`, то `fail` с `--effort` и списком уровней.
- `requireEffortSupport(env)` по образцу `requireModelSupport`: ищет `$sid.effort` через `wrapperText(env, '--effort')`. Сообщения: `--effort: claude-wt-new is not in PATH, cannot check that it passes the effort on` и `--effort: this claude-wt-new does not pass an effort on, the child would start on the default one`. Вызывать рядом с `requireModelSupport`, до `requireHead`.
- `effortFile` добавить в `sideOut`, запись (`0o600`, `${side.effort}\n`) и `dropCopies`. В `body` его не добавлять.
- В шапке описать флаг.

В `session-close.mjs` добавить `${sessionId}.effort` в список и `.effort` в шапку. В справке после `[--model <name>]` добавить `[--effort <level>]`.

- [x] **Step 4: Убедиться, что все тесты проходят**

Run: `node --test tests/cli/*.test.mjs && for f in tests/test_*.py; do python3 "$f" >/dev/null || { echo "FAIL $f"; break; }; done; git diff --check`
Expected: CLI `fail 0`, пропущено 7, как до правки (было 302 прошедших из 309, теперь на 7 больше); строк `FAIL` нет; `git diff --check` ничего не выводит.

- [x] **Step 5: Обновить `docs/claude-wt.md`**

В строке `session spawn` после `--model`: `--effort <low|medium|high|xhigh|max>` уходит в `~/.ccfzf/prompts/<sid>.effort`, дальше как `--effort` в claude; тело запроса прежнее; `claude-wt-new` без поддержки отклоняется до записи; при неверном файле ребёнок не запускается; после закрытия и повторного открытия сессии уровень может вернуться к умолчанию.

- [x] **Step 6: Commit**

```bash
git add cli/claude-wt.mjs cli/lib/commands/session-spawn.mjs cli/lib/commands/session-close.mjs docs/claude-wt.md tests/cli/session-spawn.test.mjs tests/cli/session-close.test.mjs tests/cli/help.test.mjs
git commit -m "feat(spawn): session spawn --effort"
```

### Task 3: Проверка на настоящем Claude и PR

**Files:** не меняются. Нашлась ошибка - вернуться к нужной задаче, сначала добавить падающий тест.

**Interfaces:**
- Consumes: `claude-wt-new` из ветки.
- Produces: проверенный PR в `main`, без мержа.

- [x] **Step 1: Запустить двух детей обёрткой из ветки**

Через менеджер нельзя: он запускает обёртку из основного checkout. Поэтому обёртка запускается напрямую, записи о детях идут во временный каталог. Head - сессия с живой меткой, её id исполнитель берёт из своего вступления. В scratchpad создать два каталога, `medium` и `plain`, в каждом `prompt.md` с текстом `Ответь одним словом: ок`. Для каждого взять новый uuid. В `medium` положить `<uuid>.effort` с `medium\n`. Запускать по одному, в псевдотерминале:

```bash
CCFZF_CHILDREN_DIR="$TMP/children" timeout 90 script -qfc \
  "$WT/claude-wt-new $WT effort-probe $UUID $TMP/$CASE/prompt.md plan - $HEAD_ID" /dev/null
```

`$WT` - worktree, `$TMP` - каталог в scratchpad. Модель не задаётся, проверяется модель по умолчанию. Пути без пробелов. Код 124 от `timeout` ожидаем: ребёнок интерактивный и сам не закрывается. Если Claude спрашивает о доверии к каталогу или не отвечает, настройки и разрешения не менять: остановиться и сообщить.

- [x] **Step 2: Сверить уровень по транскриптам**

Для обоих uuid вывести `effort` и `message.model` у последней записи `assistant` в `~/.claude/projects/*/<uuid>.jsonl`.
Expected: `medium` и `claude-opus-5-5` у первого, у второго модель та же, а `effort` равен умолчанию из `~/.claude/settings.json` (сейчас `high`). Другая модель, другое значение или нет поля - проверка не пройдена, PR не открывать, сообщить.

- [x] **Step 3: Убедиться, что после проверки ничего не осталось**

Процессов с этими uuid нет (`pgrep -af <uuid>`; если остались, остановить только их, SIGTERM). В `~/.ccfzf/children` и `~/.ccfzf/prompts` нет файлов с этими uuid. Временные каталоги удалить. Транскрипты остаются как доказательство.

- [ ] **Step 4: Открыть PR**

Проверить диффы, тексты коммитов и описание PR на приватное (Global Constraints). `git fetch`, и если `origin/main` ушёл вперёд, влить его в ветку и повторить Step 4 из Task 2. `git push -u origin feat/spawn-effort`, PR в `main`. В описании: что изменилось, отличие от `.model`, ограничение при повторном открытии, тесты и живая проверка. Не мержить и не выкатывать.

Expected: PR открыт, в нём спецификация, план и два коммита с кодом (и мерж `main`, если он понадобился).

## После мержа (вне плана, только с разрешения)

1. Обновить основной checkout ccfzf: это и есть выкатка.
2. Запустить через менеджер одного ребёнка с `--effort medium` и сверить `effort` по транскрипту.
3. Только потом head меняет скиллы head-session и session-spawn по разделу «Скиллы» спецификации.

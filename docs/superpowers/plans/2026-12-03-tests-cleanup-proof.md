# Чистка тестов, волна 3: доказательства удалений

Приложение к плану `2026-12-03-tests-cleanup.md`. Здесь: полный список удалённых тестов, вывод скрипта сигнатур, мутанты и их итог до и после, команды для перепроверки.

Счёт сверяется по именам: `node --test --test-reporter=tap` по каждому файлу `tests/cli/*.test.mjs`, имя с префиксом файла. До - 1812 имён (коммит 868b040), после - список из PR. Новых имён нет, исчезли ровно перечисленные ниже.

## bus-proc: формы поломки /proc, по одной на класс ответа procOf

**Довод.** Выше `cli/lib/bus/proc.mjs` шина видит процесс только через `bus.procOf` (ответ `procOf`) и функции `processState`/`sameProcess` (`grep -n "procOf" cli/lib/bus/*.mjs`). Формы поломки с одинаковой сигнатурой (ответ `procOf` целиком и вердикты `processState`/`sameProcess` для сломанного pid, живого соседа, закрытого pid и своего процесса, с записями «тот же», «другое время запуска», «другая загрузка», «обрезанная загрузка») для верхних слоёв неразличимы. В верхних циклах остаётся по одной форме на класс (`FORM_CLASSES`, `ROOT_CLASS` в `tests/cli/bus-proc-world.mjs`). Каждую форму по отдельности держат нижние циклы `bus-proc.test.mjs` «форма → ответ procOf и processState» (`STAT_BREAKS`, `DOUBTFUL`, `BOOT_BREAKS`, `ROOT_BREAKS`): они не тронуты. Ветки тестов по имени формы (`how in GLOBAL`, `how in BOOT_BREAKS`) внутри класса не расходятся.

**Замена для каждой удалённой ячейки** - ячейка того же теста с представителем её класса (таблица классов ниже) плюс нижняя ячейка своей формы в `bus-proc.test.mjs`.

| файл | цикл (тест) | было форм | осталось | удалено тестов |
|---|---|---|---|---|
| bus-proc.test.mjs | `prune, не узнали процесс (…)` по `FORMS` | 27 | 5: классы 2-6 | 22 |
| bus-proc.test.mjs | `prune, <корень>` по `ROOT_BREAKS` | 4 | 1: класс 7 | 3 |
| bus-proc.test.mjs | `push (…)` и `waiter (…)` по `NOT_ALIVE` | 29 | 5: классы 1, 2, 3, 6, 7 | 48 (24 + 24) |
| bus-proc-names.test.mjs | `P3`, `поиск по имени … ambiguous`, `полный id и префикс` по `ANY` | 31 | 6: классы 2-7 | 75 |
| bus-proc-names.test.mjs | 4 теста по `ONE` (двое непрочитанных, через movedTo, выбор имени, несколько адресов) | 21 | 4: классы 2-5 | 68 |
| bus-proc-names.test.mjs | `P9, C на самом деле закрыт/жив` | 4 + 17 | 1 + 1: класс 2 | 19 |
| **итого** | | | | **235** (из них 34 - формы с chmod, которых под root нет и до правки) |

Внутренние ячейки (число тестов не меняют):

| файл | тест | было форм | осталось |
|---|---|---|---|
| bus-proc-names.test.mjs | `регистрация другого участника, пока процесс не узнали` (× 5 причин) | 31 | 6: классы 2-7 (тот же `ANY`) |
| bus-proc.test.mjs | `уборка внутри register/send` (× 3 отметки) | 4: EISDIR, stat пуст, boot_id пуст, подставная | 2: `stat - каталог (EISDIR)` (класс 2), `boot_id пуст` (класс 6) |
| bus-proc-register.test.mjs | все тесты по `REG_BREAKS` | 5: три формы boot_id, две формы stat | 2: `boot_id - каталог (EISDIR)` (класс 6), `stat - каталог (EISDIR)` (класс 2) |

### Вывод скрипта сигнатур

Порядок полей: `state=` и `same=` для записей «тот же / другое время запуска / другая загрузка / обрезанная загрузка». `self` - свой процесс (pid меняется между запусками). Представитель класса в тестах - первая форма, работающая и под root: класс 1 `подставная procOf: null`, 2 `stat - каталог (EISDIR)`, 3 `stat обрезан внутри времени запуска`, 4 `stat обрезан сразу после времени запуска`, 5 `время запуска в stat отрицательное`, 6 `boot_id - каталог (EISDIR)` (во внутренних циклах ещё `boot_id пуст`), 7 `корня /proc нет`.

```
класс 1 (1): 10: procOf={started:1010,boot:"boot-1"} state=alive/gone/gone/gone same=1000; 40: procOf=null state=gone/gone/gone/gone same=0000; broken: procOf=null state=gone/gone/gone/gone same=0000; self: procOf={started:<pid+1000>,boot:"boot-1"} state=alive/gone/gone/gone same=1000
  - подставная procOf: null
класс 2 (21): 10: procOf={started:1010,boot:"boot-1"} state=alive/gone/gone/gone same=1000; 40: procOf=null state=gone/gone/gone/gone same=0000; broken: procOf=UNKNOWN state=unknown/unknown/gone/gone same=0000; self: procOf={started:<pid+1000>,boot:"boot-1"} state=alive/gone/gone/gone same=1000
  - stat - каталог (EISDIR)
  - stat с правами 000 (EACCES)
  - каталог процесса закрыт (EACCES)
  - чтение stat: EACCES (подмена)
  - чтение stat: EPERM (подмена)
  - чтение stat: EIO (подмена)
  - чтение stat: EMFILE (подмена)
  - чтение stat: ENFILE (подмена)
  - чтение stat: ENOMEM (подмена)
  - чтение stat: ENOTDIR (подмена)
  - stat пуст
  - stat обрезан в имени
  - stat обрезан до времени запуска
  - в stat нет скобок
  - скобки в stat наоборот
  - время запуска в stat - не число
  - подставная procOf: PROC_UNKNOWN
  - P9 закрыт: чтение stat: EMFILE (подмена)
  - P9 закрыт: чтение stat: EIO (подмена)
  - P9 закрыт: чтение stat: ENOMEM (подмена)
  - P9 закрыт: подставная procOf: PROC_UNKNOWN
класс 3 (1): 10: procOf={started:1010,boot:"boot-1"} state=alive/gone/gone/gone same=1000; 40: procOf=null state=gone/gone/gone/gone same=0000; broken: procOf={started:10,boot:"boot-1"} state=unknown/unknown/gone/gone same=0000; self: procOf={started:<pid+1000>,boot:"boot-1"} state=alive/gone/gone/gone same=1000
  - stat обрезан внутри времени запуска
класс 4 (2): 10: procOf={started:1010,boot:"boot-1"} state=alive/gone/gone/gone same=1000; 40: procOf=null state=gone/gone/gone/gone same=0000; broken: procOf={started:1020,boot:"boot-1"} state=unknown/unknown/gone/gone same=1000; self: procOf={started:<pid+1000>,boot:"boot-1"} state=alive/gone/gone/gone same=1000
  - stat обрезан сразу после времени запуска
  - stat обрезан после времени запуска
класс 5 (1): 10: procOf={started:1010,boot:"boot-1"} state=alive/gone/gone/gone same=1000; 40: procOf=null state=gone/gone/gone/gone same=0000; broken: procOf={started:-5,boot:"boot-1"} state=unknown/unknown/gone/gone same=0000; self: procOf={started:<pid+1000>,boot:"boot-1"} state=alive/gone/gone/gone same=1000
  - время запуска в stat отрицательное
класс 6 (6): 10: procOf={started:1010,boot:""} state=unknown/gone/unknown/unknown same=0000; 40: procOf=null state=gone/gone/gone/gone same=0000; broken: procOf={started:1020,boot:""} state=unknown/gone/unknown/unknown same=0000; self: procOf={started:<pid+1000>,boot:""} state=unknown/gone/unknown/unknown same=0000
  - boot_id - каталог (EISDIR)
  - boot_id нет (ENOENT)
  - boot_id с правами 000 (EACCES)
  - чтение boot_id: EMFILE (подмена)
  - boot_id пуст
  - в boot_id только перевод строки
класс 7 (4): 10: procOf=UNKNOWN state=unknown/unknown/unknown/unknown same=0000; 40: procOf=UNKNOWN state=unknown/unknown/unknown/unknown same=0000; broken: procOf=UNKNOWN state=unknown/unknown/unknown/unknown same=0000; self: procOf=UNKNOWN state=unknown/unknown/unknown/unknown same=0000
  - корня /proc нет
  - корень /proc пуст (не смонтирован)
  - корень /proc - файл
  - корень /proc с правами 000
```

<details><summary>Скрипт сигнатур (разовый, в tests/ не входит)</summary>

```js
// Разовый скрипт: сигнатура каждой формы поломки /proc глазами верхних слоёв шины.
// Выше proc.mjs код видит процесс только через bus.procOf (ответ procOf) и processState/sameProcess.
// Запуск из корня worktree: node <путь>/signatures.mjs <корень worktree>
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
const root = process.argv[2];
const imp = (rel) => import(pathToFileURL(join(root, rel)).href);
const W = await imp('tests/cli/bus-proc-world.mjs');
const { processState, sameProcess, PROC_UNKNOWN } = await imp('cli/lib/bus/proc.mjs');
const { failRead } = await imp('tests/cli/bus-fake.mjs');
const { rmSync } = await import('node:fs');

const ME = process.pid;
const ans = (x) => (x === null ? 'null' : x === PROC_UNKNOWN ? 'UNKNOWN' : JSON.stringify(x));
// broken - pid, который ломает форма; соседи: живой 10, закрытый 40, свой процесс.
function signature(spoil, broken) {
  const p = W.procRoot(10, 20, 30, ME);
  const procs = new Map();
  const of = (pid) => (procs.has(pid) ? procs.get(pid) : p.of(pid));
  const restore = spoil(p, broken, procs);
  try {
    const sig = {};
    for (const pid of [broken, 10, 40, ME]) {
      const recs = {
        same: W.recordOf(pid), otherStart: W.recordOf(pid, { pidStarted: 5 }),
        otherBoot: W.recordOf(pid, { boot: 'boot-2' }), shortBoot: W.recordOf(pid, { boot: W.BOOT.slice(0, 4) }),
      };
      sig[pid === broken ? 'broken' : pid === ME ? 'self' : String(pid)] = {
        procOf: ans(of(pid)),
        state: Object.fromEntries(Object.entries(recs).map(([k, r]) => [k, processState(r, of)])),
        same: Object.fromEntries(Object.entries(recs).map(([k, r]) => [k, sameProcess(r, of)])),
      };
    }
    return JSON.stringify(sig);
  } finally { restore(); }
}

const NOT_ALIVE_NULL = (p, pid) => { p.gone(pid); return () => p.add(pid); };
const P9_CLOSED = {
  ...Object.fromEntries(['EMFILE', 'EIO', 'ENOMEM'].map((code) => [`P9 закрыт: чтение stat: ${code} (подмена)`, (p, pid) => {
    rmSync(p.at(pid, 'stat'));
    return failRead(p.at(pid, 'stat'), code);
  }])),
  'P9 закрыт: подставная procOf: PROC_UNKNOWN': (p, pid, procs) => { p.gone(pid); procs.set(pid, PROC_UNKNOWN); return () => procs.delete(pid); },
};
const forms = {
  'подставная procOf: null': NOT_ALIVE_NULL,
  ...W.FORMS, ...W.ROOT_BREAKS, ...P9_CLOSED,
};
const classes = new Map();
for (const [how, spoil] of Object.entries(forms)) {
  const s = signature(spoil, 20);
  if (!classes.has(s)) classes.set(s, []);
  classes.get(s).push(how);
}
let n = 0;
for (const [s, list] of classes) {
  n += 1;
  const sig = JSON.parse(s);
  const brief = Object.entries(sig).map(([k, v]) => `${k}: procOf=${v.procOf.startsWith('{') ? `{started:${JSON.parse(v.procOf).started},boot:${JSON.stringify(JSON.parse(v.procOf).boot)}}` : v.procOf} state=${Object.values(v.state).join('/')} same=${Object.values(v.same).map(Number).join('')}`).join('; ');
  console.log(`класс ${n} (${list.length}): ${brief}`);
  for (const how of list) console.log(`  - ${how}`);
}
```

Запуск из корня worktree: `node signatures.mjs "$PWD"`.

</details>

### Мутанты bus-proc

Набор: `bus-proc.test.mjs`, `bus-proc-names.test.mjs`, `bus-proc-register.test.mjs`. До - файлы из 8e70586 (копии кладутся в `tests/cli/zz-before-*.test.mjs` на время прогона), после - текущие. Перед мутантами контрольный прогон без мутации: оба набора зелёные (`control before=fail 0 after=fail 0`). Убит - хоть одно падение. Множество убитых до и после совпадает: 21 из 24 убиты в обоих, 3 выжили в обоих (M4, C1, C2: эти три файла их не ловят, причину не разбирал; C1 эквивалентен - `isAlive` отдаёт boolean). P10-P12 различают формы внутри класса: их ловят оставленные нижние циклы.

| id | файл | мутация | до | после |
|---|---|---|---|---|
| P1 | proc.mjs | `if (p === PROC_UNKNOWN \|\| doubtful.has(p)) {` → `if (p === PROC_UNKNOWN) {` | KILLED (ℹ fail 21) | KILLED (ℹ fail 20) |
| P2 | proc.mjs | `return otherBoot((p \|\| of(process.pid))?.boot) ? 'gone' : 'unknown';` → `return 'gone';` | KILLED (ℹ fail 214) | KILLED (ℹ fail 67) |
| P3 | proc.mjs | `return otherBoot((p \|\| of(process.pid))?.boot) ? 'gone' : 'unknown';` → `return otherBoot(p?.boot) ? 'gone' : 'unknown';` | KILLED (ℹ fail 19) | KILLED (ℹ fail 19) |
| P4 | proc.mjs | `return p.boot === member.boot ? 'alive' : 'unknown';` → `return 'alive';` | KILLED (ℹ fail 19) | KILLED (ℹ fail 14) |
| P5 | proc.mjs | `const otherBoot = (boot) => typeof boot === 'string' && !member.boot.startsWith(boot);` → `const otherBoot = (boot) => typeof boot === 'string' && boot !== member.boot;` | KILLED (ℹ fail 52) | KILLED (ℹ fail 37) |
| P6 | proc.mjs | `return Boolean(p) && p.started === member.pidStarted && p.boot === member.boot;` → `return Boolean(p) && p.started === member.pidStarted;` | KILLED (ℹ fail 20) | KILLED (ℹ fail 10) |
| P7 | proc.mjs | `if (!stat.endsWith('\n') \|\| !/^\d+$/.test(rest[19])) doubtful.add(proc);` → `(удалено)` | KILLED (ℹ fail 21) | KILLED (ℹ fail 20) |
| P8 | proc.mjs | `const gone = (e.code === 'ENOENT' \|\| e.code === 'ESRCH') && existsSync(join(root, 'self'));` → `const gone = e.code !== 'EISDIR';` | KILLED (ℹ fail 102) | KILLED (ℹ fail 18) |
| P9 | proc.mjs | `if (open < 0 \|\| close < open) return PROC_UNKNOWN;` → `if (open < 0 \|\| close < open) return null;` | KILLED (ℹ fail 47) | KILLED (ℹ fail 4) |
| M1 | members.mjs | `const mayBeAlive = (bus, m) => processState(m, bus.procOf) !== 'gone';` → `const mayBeAlive = (bus, m) => processState(m, bus.procOf) === 'alive';` | KILLED (ℹ fail 159) | KILLED (ℹ fail 30) |
| M2 | members.mjs | `const mayBeAlive = (bus, m) => processState(m, bus.procOf) !== 'gone';` → `const mayBeAlive = (bus, m) => isAlive(bus, m);` | KILLED (ℹ fail 147) | KILLED (ℹ fail 24) |
| M3 | members.mjs | `  return sameProcess(m, bus.procOf);` → `  return processState(m, bus.procOf) !== 'gone';` | KILLED (ℹ fail 144) | KILLED (ℹ fail 21) |
| M4 | members.mjs | `if (existing.pid == null \|\| processState(existing, bus.procOf) === 'gone') return enroll(args.name);` → `if (existing.pid == null \|\| processState(existing, bus.procOf) !== 'alive') return enroll(args.name);` | alive (ℹ fail 0) | alive (ℹ fail 0) |
| M5 | members.mjs | `return [m, end ? processState(end, bus.procOf) : 'gone'];` → `return [m, end ? processState(end, (pid) => bus.procOf(pid) \|\| null) : 'gone'];` | KILLED (ℹ fail 90) | KILLED (ℹ fail 14) |
| M6 | members.mjs | `    if (state === 'unknown') continue;` → `    if (state === 'unknown' && m.movedTo == null) continue;` | KILLED (ℹ fail 35) | KILLED (ℹ fail 10) |
| M7 | members.mjs | `  if (!isFullBoot(proc?.boot)) throw new Error('process unreadable');` → `  if (proc === false) throw new Error('process unreadable');` | KILLED (ℹ fail 9) | KILLED (ℹ fail 9) |
| M8 | members.mjs | `  if (live && (live.error \|\| isAlive(bus, live.member))) return live;` → `  if (live) return live;` | KILLED (ℹ fail 21) | KILLED (ℹ fail 2) |
| M9 | members.mjs | `    .filter((m) => m.id !== id && !giving.has(m.id) && mayBeAlive(bus, m))` → `    .filter((m) => m.id !== id && !giving.has(m.id) && isAlive(bus, m))` | KILLED (ℹ fail 49) | KILLED (ℹ fail 9) |
| C1 | core.mjs | `  return { status: 'stored', reason: isAlive(bus, member) ? 'no receiver' : 'process gone' };` → `  return { status: 'stored', reason: isAlive(bus, member) !== false ? 'no receiver' : 'process gone' };` | alive (ℹ fail 0) | alive (ℹ fail 0) |
| C2 | core.mjs | `  const same = sameProcess(m, (pid) => { proc = bus.procOf(pid); return proc; });` → `  const same = sameProcess(m, (pid) => { proc = bus.procOf(pid); return proc; }) \|\| proc === false;` | alive (ℹ fail 0) | alive (ℹ fail 0) |
| C3 | core.mjs | `  return sameProcess(readJson(waiterFile(bus, member.id)), bus.procOf);` → `  return Boolean(readJson(waiterFile(bus, member.id)));` | KILLED (ℹ fail 29) | KILLED (ℹ fail 5) |
| P10 | proc.mjs | `return gone ? null : PROC_UNKNOWN;` → `return gone \|\| e.code === 'ENOMEM' ? null : PROC_UNKNOWN;` | KILLED (ℹ fail 11) | KILLED (ℹ fail 1) |
| P11 | proc.mjs | `if (!stat.endsWith('\n') \|\| !/^\d+$/.test(rest[19])) doubtful.add(proc);` → `if (!/^\d+$/.test(rest[19])) doubtful.add(proc);` | KILLED (ℹ fail 13) | KILLED (ℹ fail 12) |
| P12 | proc.mjs | `const boot = (read(join(root, 'sys', 'kernel', 'random', 'boot_id')) \|\| '').trim();` → `const boot = (read(join(root, 'sys', 'kernel', 'random', 'boot_id')) ?? 'none').trim();` | KILLED (ℹ fail 27) | KILLED (ℹ fail 18) |

<details><summary>Раннер мутантов</summary>

```python
#!/usr/bin/env python3
"""Мутанты против двух наборов тестов: before (копии из коммита до чистки) и after (текущие).
usage: run_mutants.py <worktree> <mutants.json> <before-dir> <file1.test.mjs> [...]
Копии before кладутся в tests/cli/zz-before-*.test.mjs на время прогона и удаляются."""
import json, os, shutil, subprocess, sys
wt, mfile, bdir, files = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
os.chdir(wt)
muts = json.load(open(mfile))
copies = []
for f in files:
    dst = f"tests/cli/zz-before-{f}"
    shutil.copy(os.path.join(bdir, f), dst); copies.append(dst)
# Старые помощники (world-файлы), на которые копии ссылаются как ./zz-before-*.mjs.
for f in os.listdir(bdir):
    if f.startswith("zz-before-") and f.endswith(".mjs"):
        shutil.copy(os.path.join(bdir, f), f"tests/cli/{f}"); copies.append(f"tests/cli/{f}")
def run(paths):
    r = subprocess.run(["node", "--test", *paths], capture_output=True, text=True, timeout=900)
    fails = [l for l in r.stdout.splitlines() if l.startswith("ℹ fail")]
    return r.returncode != 0, fails[-1] if fails else "?"
try:
    assert subprocess.run(["git", "diff", "--quiet", "--", "cli"]).returncode == 0, "cli/ dirty"
    # Контроль: без мутанта оба набора зелёные, иначе «убит» ничего не значит.
    kb, fb = run([f"tests/cli/zz-before-{f}" for f in files])
    ka, fa = run([f"tests/cli/{f}" for f in files])
    print(f"control\tbefore={fb}\tafter={fa}", flush=True)
    assert not kb and not ka, "control run failed"
    for mid, path, old, new in muts:
        src = open(path).read()
        assert src.count(old) == 1, (mid, src.count(old))
        open(path, "w").write(src.replace(old, new))
        try:
            kb, fb = run([f"tests/cli/zz-before-{f}" for f in files])
            ka, fa = run([f"tests/cli/{f}" for f in files])
        finally:
            subprocess.run(["git", "checkout", "--", path], check=True)
        print(f"{mid}\tbefore={'KILLED' if kb else 'alive'} ({fb})\tafter={'KILLED' if ka else 'alive'} ({fa})\t{'OK' if kb == ka else 'MISMATCH'}", flush=True)
finally:
    for c in copies: os.remove(c)
    assert subprocess.run(["git", "diff", "--quiet", "--", "cli"]).returncode == 0
```

Мутанты - JSON-список `[id, файл, было, стало]`; было должно встречаться в файле ровно один раз. Пример:

```sh
mkdir -p /tmp/before && for f in bus-proc bus-proc-names bus-proc-register; do git show 8e70586:tests/cli/$f.test.mjs > /tmp/before/$f.test.mjs; done
python3 run_mutants.py "$PWD" mutants.json /tmp/before bus-proc.test.mjs bus-proc-names.test.mjs bus-proc-register.test.mjs
```

Один мутант руками: правка в `cli/lib/bus/…`, затем `node --test tests/cli/bus-proc*.test.mjs`, откат `git checkout -- cli/`.

</details>

<details><summary>Удалённые тесты bus-proc (235)</summary>

```
bus-proc-names.test.mjs :: P3 (boot_id нет (ENOENT)): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (boot_id пуст): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (boot_id с правами 000 (EACCES)): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (stat обрезан в имени): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (stat обрезан до времени запуска): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (stat обрезан после времени запуска): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (stat пуст): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (stat с правами 000 (EACCES)): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (в boot_id только перевод строки): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (в stat нет скобок): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (время запуска в stat - не число): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (каталог процесса закрыт (EACCES)): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (корень /proc - файл): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (корень /proc пуст (не смонтирован)): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (корень /proc с правами 000): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (подставная procOf: PROC_UNKNOWN): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (скобки в stat наоборот): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (чтение boot_id: EMFILE (подмена)): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (чтение stat: EACCES (подмена)): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (чтение stat: EIO (подмена)): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (чтение stat: EMFILE (подмена)): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (чтение stat: ENFILE (подмена)): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (чтение stat: ENOMEM (подмена)): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (чтение stat: ENOTDIR (подмена)): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P3 (чтение stat: EPERM (подмена)): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз
bus-proc-names.test.mjs :: P9, C на самом деле жив (stat обрезан в имени): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (stat обрезан до времени запуска): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (stat пуст): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (stat с правами 000 (EACCES)): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (в stat нет скобок): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (время запуска в stat - не число): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (каталог процесса закрыт (EACCES)): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (подставная procOf: PROC_UNKNOWN): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (скобки в stat наоборот): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (чтение stat: EACCES (подмена)): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (чтение stat: EIO (подмена)): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (чтение stat: EMFILE (подмена)): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (чтение stat: ENFILE (подмена)): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (чтение stat: ENOMEM (подмена)): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (чтение stat: ENOTDIR (подмена)): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле жив (чтение stat: EPERM (подмена)): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле закрыт (чтение stat: EIO (подмена)): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле закрыт (чтение stat: EMFILE (подмена)): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: P9, C на самом деле закрыт (чтение stat: ENOMEM (подмена)): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего
bus-proc-names.test.mjs :: выбор имени (stat обрезан в имени): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (stat обрезан до времени запуска): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (stat обрезан после времени запуска): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (stat пуст): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (stat с правами 000 (EACCES)): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (в stat нет скобок): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (время запуска в stat - не число): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (каталог процесса закрыт (EACCES)): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (подставная procOf: PROC_UNKNOWN): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (скобки в stat наоборот): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (чтение stat: EACCES (подмена)): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (чтение stat: EIO (подмена)): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (чтение stat: EMFILE (подмена)): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (чтение stat: ENFILE (подмена)): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (чтение stat: ENOMEM (подмена)): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (чтение stat: ENOTDIR (подмена)): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: выбор имени (чтение stat: EPERM (подмена)): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат
bus-proc-names.test.mjs :: несколько адресов (stat обрезан в имени): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (stat обрезан до времени запуска): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (stat обрезан после времени запуска): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (stat пуст): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (stat с правами 000 (EACCES)): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (в stat нет скобок): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (время запуска в stat - не число): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (каталог процесса закрыт (EACCES)): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (подставная procOf: PROC_UNKNOWN): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (скобки в stat наоборот): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (чтение stat: EACCES (подмена)): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (чтение stat: EIO (подмена)): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (чтение stat: EMFILE (подмена)): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (чтение stat: ENFILE (подмена)): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (чтение stat: ENOMEM (подмена)): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (чтение stat: ENOTDIR (подмена)): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: несколько адресов (чтение stat: EPERM (подмена)): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено
bus-proc-names.test.mjs :: поиск по имени (boot_id нет (ENOENT)): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (boot_id пуст): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (boot_id с правами 000 (EACCES)): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (stat обрезан в имени): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (stat обрезан в имени): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (stat обрезан до времени запуска): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (stat обрезан до времени запуска): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (stat обрезан после времени запуска): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (stat обрезан после времени запуска): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (stat пуст): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (stat пуст): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (stat с правами 000 (EACCES)): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (stat с правами 000 (EACCES)): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (в boot_id только перевод строки): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (в stat нет скобок): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (в stat нет скобок): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (время запуска в stat - не число): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (время запуска в stat - не число): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (каталог процесса закрыт (EACCES)): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (каталог процесса закрыт (EACCES)): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (корень /proc - файл): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (корень /proc пуст (не смонтирован)): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (корень /proc с правами 000): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (подставная procOf: PROC_UNKNOWN): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (подставная procOf: PROC_UNKNOWN): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (скобки в stat наоборот): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (скобки в stat наоборот): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (чтение boot_id: EMFILE (подмена)): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (чтение stat: EACCES (подмена)): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (чтение stat: EACCES (подмена)): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (чтение stat: EIO (подмена)): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (чтение stat: EIO (подмена)): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (чтение stat: EMFILE (подмена)): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (чтение stat: EMFILE (подмена)): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (чтение stat: ENFILE (подмена)): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (чтение stat: ENFILE (подмена)): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (чтение stat: ENOMEM (подмена)): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (чтение stat: ENOMEM (подмена)): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (чтение stat: ENOTDIR (подмена)): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (чтение stat: ENOTDIR (подмена)): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени (чтение stat: EPERM (подмена)): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса
bus-proc-names.test.mjs :: поиск по имени (чтение stat: EPERM (подмена)): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено
bus-proc-names.test.mjs :: поиск по имени через movedTo (stat обрезан в имени): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (stat обрезан до времени запуска): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (stat обрезан после времени запуска): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (stat пуст): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (stat с правами 000 (EACCES)): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (в stat нет скобок): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (время запуска в stat - не число): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (каталог процесса закрыт (EACCES)): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (подставная procOf: PROC_UNKNOWN): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (скобки в stat наоборот): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (чтение stat: EACCES (подмена)): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (чтение stat: EIO (подмена)): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (чтение stat: EMFILE (подмена)): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (чтение stat: ENFILE (подмена)): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (чтение stat: ENOMEM (подмена)): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (чтение stat: ENOTDIR (подмена)): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: поиск по имени через movedTo (чтение stat: EPERM (подмена)): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет
bus-proc-names.test.mjs :: полный id и префикс (boot_id нет (ENOENT)): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (boot_id пуст): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (boot_id с правами 000 (EACCES)): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (stat обрезан в имени): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (stat обрезан до времени запуска): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (stat обрезан после времени запуска): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (stat пуст): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (stat с правами 000 (EACCES)): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (в boot_id только перевод строки): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (в stat нет скобок): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (время запуска в stat - не число): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (каталог процесса закрыт (EACCES)): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (корень /proc - файл): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (корень /proc пуст (не смонтирован)): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (корень /proc с правами 000): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (подставная procOf: PROC_UNKNOWN): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (скобки в stat наоборот): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (чтение boot_id: EMFILE (подмена)): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (чтение stat: EACCES (подмена)): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (чтение stat: EIO (подмена)): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (чтение stat: EMFILE (подмена)): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (чтение stat: ENFILE (подмена)): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (чтение stat: ENOMEM (подмена)): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (чтение stat: ENOTDIR (подмена)): тот же ответ, что и при чтении, для себя и для других
bus-proc-names.test.mjs :: полный id и префикс (чтение stat: EPERM (подмена)): тот же ответ, что и при чтении, для себя и для других
bus-proc.test.mjs :: prune, корень /proc - файл: на диске ничего не изменилось, ни у живых, ни у закрытых; корень вернулся - обычные правила
bus-proc.test.mjs :: prune, корень /proc пуст (не смонтирован): на диске ничего не изменилось, ни у живых, ни у закрытых; корень вернулся - обычные правила
bus-proc.test.mjs :: prune, корень /proc с правами 000: на диске ничего не изменилось, ни у живых, ни у закрытых; корень вернулся - обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (boot_id нет (ENOENT)): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (boot_id пуст): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (boot_id с правами 000 (EACCES)): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (stat обрезан в имени): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (stat обрезан до времени запуска): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (stat обрезан после времени запуска): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (stat пуст): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (stat с правами 000 (EACCES)): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (в boot_id только перевод строки): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (в stat нет скобок): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (время запуска в stat - не число): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (каталог процесса закрыт (EACCES)): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (подставная procOf: PROC_UNKNOWN): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (скобки в stat наоборот): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (чтение boot_id: EMFILE (подмена)): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (чтение stat: EACCES (подмена)): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (чтение stat: EIO (подмена)): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (чтение stat: EMFILE (подмена)): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (чтение stat: ENFILE (подмена)): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (чтение stat: ENOMEM (подмена)): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (чтение stat: ENOTDIR (подмена)): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: prune, не узнали процесс (чтение stat: EPERM (подмена)): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила
bus-proc.test.mjs :: push (boot_id нет (ENOENT)): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (boot_id пуст): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (boot_id с правами 000 (EACCES)): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (stat обрезан в имени): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (stat обрезан до времени запуска): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (stat пуст): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (stat с правами 000 (EACCES)): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (в boot_id только перевод строки): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (в stat нет скобок): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (время запуска в stat - не число): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (каталог процесса закрыт (EACCES)): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (корень /proc - файл): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (корень /proc пуст (не смонтирован)): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (корень /proc с правами 000): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (подставная procOf: PROC_UNKNOWN): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (скобки в stat наоборот): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (чтение boot_id: EMFILE (подмена)): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (чтение stat: EACCES (подмена)): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (чтение stat: EIO (подмена)): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (чтение stat: EMFILE (подмена)): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (чтение stat: ENFILE (подмена)): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (чтение stat: ENOMEM (подмена)): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (чтение stat: ENOTDIR (подмена)): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: push (чтение stat: EPERM (подмена)): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз
bus-proc.test.mjs :: waiter (boot_id нет (ENOENT)): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (boot_id пуст): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (boot_id с правами 000 (EACCES)): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (stat обрезан в имени): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (stat обрезан до времени запуска): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (stat пуст): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (stat с правами 000 (EACCES)): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (в boot_id только перевод строки): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (в stat нет скобок): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (время запуска в stat - не число): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (каталог процесса закрыт (EACCES)): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (корень /proc - файл): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (корень /proc пуст (не смонтирован)): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (корень /proc с правами 000): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (подставная procOf: PROC_UNKNOWN): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (скобки в stat наоборот): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (чтение boot_id: EMFILE (подмена)): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (чтение stat: EACCES (подмена)): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (чтение stat: EIO (подмена)): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (чтение stat: EMFILE (подмена)): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (чтение stat: ENFILE (подмена)): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (чтение stat: ENOMEM (подмена)): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (чтение stat: ENOTDIR (подмена)): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
bus-proc.test.mjs :: waiter (чтение stat: EPERM (подмена)): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте
```

</details>

## bus-stop: вид поломки посторонней записи, два представителя

**Довод.** Посторонняя запись U ни с кем не связана: шина её только читает. На любой вид поломки `readMember` бросает одну и ту же ошибку `member record unreadable` (разная только причина в тексте), а все места, где шина её ловит, отвечают `members unreadable` или `stopped`, не глядя на причину. Соответствие «вид поломки → ошибка» держат тесты нижнего слоя в `bus-members.test.mjs`: «запись не прочитать (dir/mode)» (`:904`) и цикл BROKEN (`:1135`, 17 вариантов содержимого). Для U остаются два вида: `dir` (каталог на месте записи, работает и под root) и `битый JSON` (испорченное содержимое: `breakFile` бросит при починке, если шина его заменила или удалила). Уходят `mode`, `не та форма`, `чужой id` - только для U. Поломки списка (`LIST_STOPS`) и записей участников, которых шина может писать (получатель, отправитель, конец цепочки), не тронуты: у них вид поломки влияет на запись и на ветку `own` (сбой confirm).

Код: `STRANGER_BREAKS`, `STRANGER_STOPS` и фильтр в `each` (`tests/cli/bus-stop-world.mjs`), условие у теста B2 (`bus-stop-checks.test.mjs`). Удалённые ячейки - только посторонней записи: в каждом имени `посторонняя` или цикл, который ломает только U (`stop(bus, U)`).

**Замена для каждой удалённой ячейки** - та же ячейка с видом `dir` и с видом `битый JSON` (остались) плюс нижние тесты вида в `bus-members.test.mjs`.

| файл | цикл (тест) | удалено тестов |
|---|---|---|
| bus-stop.test.mjs | `send, нечитаемо (посторонняя, …)` | 3 |
| bus-stop.test.mjs | `адрес, нечитаема посторонняя запись или список (…)` | 3 |
| bus-stop.test.mjs | `deliver, нечитаемо до первого письма (посторонняя, …)` | 3 |
| bus-stop.test.mjs | `deliver, нечитаемо во время вызова (посторонняя, …)` (× clear) | 6 |
| bus-stop-status.test.mjs | `нечитаемо, пока идёт вызов другого получателя (push/waiter/none; посторонняя, …)` | 9 |
| bus-stop-status.test.mjs | `нечитаемо во время вызова следующего получателя (посторонняя, …)` (× принял/отказал) | 6 |
| bus-stop-status.test.mjs | 6 тестов по `STOPS` (`своего вызова`, `сразу после сохранения`, три «… и нечитаемо», `доставка занята`) | 18 |
| bus-stop-checks.test.mjs | `нечитаема посторонняя запись или список (…)` | 3 |
| bus-stop-checks.test.mjs | `B2 (…)` | 3 |
| **итого** | 18 на каждый из трёх видов (`mode` - только не под root) | **54** |

Ось «цель» (какая из записей сломана: получатель, отправитель, конец цепочки) не трогал: у этих записей вид поломки влияет на запись, и доказывать надо по каждой ячейке.

### Мутанты bus-stop

Набор: `bus-stop.test.mjs`, `bus-stop-status.test.mjs`, `bus-stop-checks.test.mjs`. До - файлы из 8e70586 вместе со старым `bus-stop-world.mjs` (копия `zz-before-bus-stop-world.mjs`, импорты в копиях перенаправлены на неё), после - текущие. Контроль без мутации: оба набора зелёные. Множество убитых совпадает: 15 из 16 убиты в обоих, S7 выжил в обоих (эти три файла его не ловят, причину не разбирал). S2-S4 и S14-S16 различают виды поломки: «пишем или удаляем сквозь нечитаемую запись» (S14, S15) и отказ только по одному виду (S2, S16).

| id | файл | мутация | до | после |
|---|---|---|---|---|
| S1 | members.mjs | `  try { listMembers(bus); return false; } catch { return true; }` → `  return false;` | KILLED (ℹ fail 171) | KILLED (ℹ fail 126) |
| S2 | members.mjs | `    if (e.code === 'ENOENT') return null; ⏎     throw unreadable(id, e.code ?? 'unknown');` → `    if (e.code === 'ENOENT' \|\| e.code === 'EACCES') return null; ⏎     throw unreadable(id, e.code ?? 'unknown');` | KILLED (ℹ fail 54) | KILLED (ℹ fail 36) |
| S3 | members.mjs | `  if (m.id !== id) throw unreadable(id, 'other id');` → `(удалено)` | KILLED (ℹ fail 43) | KILLED (ℹ fail 25) |
| S4 | members.mjs | `  if (typeof m?.id !== 'string' \|\| typeof m.tool !== 'string') throw unreadable(id, 'wrong shape');` → `  if (typeof m?.id !== 'string') throw unreadable(id, 'wrong shape');` | KILLED (ℹ fail 43) | KILLED (ℹ fail 25) |
| S5 | members.mjs | `  return scanMembers(bus, { stopOnBroken: true }).members;` → `  return scanMembers(bus).members;` | KILLED (ℹ fail 208) | KILLED (ℹ fail 154) |
| S6 | members.mjs | `  const records = listMembers(bus); ⏎   // Решения принимаем по снимку до удаления` → `  const records = scanMembers(bus).members; ⏎   // Решения принимаем по снимку до удаления` | KILLED (ℹ fail 7) | KILLED (ℹ fail 4) |
| S7 | members.mjs | `  try { records = listMembers(bus); } catch { return { refused: 'stopped' }; }` → `  records = scanMembers(bus).members;` | alive (ℹ fail 0) | alive (ℹ fail 0) |
| S8 | members.mjs | `  readMember(bus, id); ⏎   listMembers(bus); ⏎   await removeOwned(bus, id);` → `  readMember(bus, id); ⏎   await removeOwned(bus, id);` | KILLED (ℹ fail 7) | KILLED (ℹ fail 4) |
| S9 | members.mjs | `  try { all = listMembers(bus); } catch { return { error: MEMBERS_UNREADABLE }; }` → `  all = scanMembers(bus).members;` | KILLED (ℹ fail 9) | KILLED (ℹ fail 6) |
| S10 | core.mjs | `  if (busStopped(bus)) return null;` → `(удалено)` | KILLED (ℹ fail 1) | KILLED (ℹ fail 1) |
| S11 | core.mjs | `  if (busStopped(bus)) return { reason: MEMBERS_UNREADABLE };` → `(удалено)` | KILLED (ℹ fail 117) | KILLED (ℹ fail 90) |
| S12 | core.mjs | `      return busStopped(bus) ? STOPPED : decide();` → `      return decide();` | KILLED (ℹ fail 88) | KILLED (ℹ fail 58) |
| S13 | core.mjs | `    return { status: 'stored', reason: served \|\| reason === MEMBERS_UNREADABLE ? reason : 'process gone' };` → `    return { status: 'stored', reason: served ? reason : 'process gone' };` | KILLED (ℹ fail 1) | KILLED (ℹ fail 1) |
| S14 | members.mjs | `    ? (id) => ({ m: readMember(bus, id) })` → `    ? (id) => { try { return { m: readMember(bus, id) }; } catch (e) { try { rmSync(memberFile(bus, id)); } catch {} throw e; } }` | KILLED (ℹ fail 180) | KILLED (ℹ fail 126) |
| S15 | members.mjs | `    ? (id) => ({ m: readMember(bus, id) })` → `    ? (id) => { try { return { m: readMember(bus, id) }; } catch (e) { try { writeJson(memberFile(bus, id), { id, tool: 'fake' }); } catch {} throw e; } }` | KILLED (ℹ fail 173) | KILLED (ℹ fail 121) |
| S16 | members.mjs | `  try { all = listMembers(bus); } catch { return { error: MEMBERS_UNREADABLE }; }` → `  try { all = listMembers(bus); } catch (e) { if (e.id && e.reason === 'bad json') all = scanMembers(bus).members; else return { error: MEMBERS_UNREADABLE }; }` | KILLED (ℹ fail 1) | KILLED (ℹ fail 1) |

Повтор: как для bus-proc, плюс копия старого world-файла.

```sh
mkdir -p /tmp/before && for f in bus-stop bus-stop-status bus-stop-checks; do git show 8e70586:tests/cli/$f.test.mjs | sed "s#from './bus-stop-world.mjs'#from './zz-before-bus-stop-world.mjs'#" > /tmp/before/$f.test.mjs; done
git show 8e70586:tests/cli/bus-stop-world.mjs > /tmp/before/zz-before-bus-stop-world.mjs
python3 run_mutants.py "$PWD" mutants.json /tmp/before bus-stop.test.mjs bus-stop-status.test.mjs bus-stop-checks.test.mjs
```

<details><summary>Удалённые тесты bus-stop (54)</summary>

```
bus-stop-checks.test.mjs :: B2 (mode): посторонняя запись не читается, clear не прошёл - письмо на старый id отклонено, вызова нет
bus-stop-checks.test.mjs :: B2 (не та форма): посторонняя запись не читается, clear не прошёл - письмо на старый id отклонено, вызова нет
bus-stop-checks.test.mjs :: B2 (чужой id): посторонняя запись не читается, clear не прошёл - письмо на старый id отклонено, вызова нет
bus-stop-checks.test.mjs :: нечитаема посторонняя запись или список (запись: mode): register, prune, removeMember, servedBy и listMembers - ошибка, на диске ничего не изменилось; после починки работают
bus-stop-checks.test.mjs :: нечитаема посторонняя запись или список (запись: не та форма): register, prune, removeMember, servedBy и listMembers - ошибка, на диске ничего не изменилось; после починки работают
bus-stop-checks.test.mjs :: нечитаема посторонняя запись или список (запись: чужой id): register, prune, removeMember, servedBy и listMembers - ошибка, на диске ничего не изменилось; после починки работают
bus-stop-status.test.mjs :: доставка занята, и нечитаемо (запись: mode): причина members unreadable, а не delivery busy
bus-stop-status.test.mjs :: доставка занята, и нечитаемо (запись: не та форма): причина members unreadable, а не delivery busy
bus-stop-status.test.mjs :: доставка занята, и нечитаемо (запись: чужой id): причина members unreadable, а не delivery busy
bus-stop-status.test.mjs :: нечитаемо во время вызова следующего получателя, первому уже отдано (посторонняя, запись: mode, второй отказал): первый handed, после починки каждое ждавшее письмо уходит один раз
bus-stop-status.test.mjs :: нечитаемо во время вызова следующего получателя, первому уже отдано (посторонняя, запись: mode, второй принял): первый handed, после починки каждое ждавшее письмо уходит один раз
bus-stop-status.test.mjs :: нечитаемо во время вызова следующего получателя, первому уже отдано (посторонняя, запись: не та форма, второй отказал): первый handed, после починки каждое ждавшее письмо уходит один раз
bus-stop-status.test.mjs :: нечитаемо во время вызова следующего получателя, первому уже отдано (посторонняя, запись: не та форма, второй принял): первый handed, после починки каждое ждавшее письмо уходит один раз
bus-stop-status.test.mjs :: нечитаемо во время вызова следующего получателя, первому уже отдано (посторонняя, запись: чужой id, второй отказал): первый handed, после починки каждое ждавшее письмо уходит один раз
bus-stop-status.test.mjs :: нечитаемо во время вызова следующего получателя, первому уже отдано (посторонняя, запись: чужой id, второй принял): первый handed, после починки каждое ждавшее письмо уходит один раз
bus-stop-status.test.mjs :: нечитаемо во время своего вызова (запись: mode): принято - handed и второй раз не уходит, отказ адаптера - stored/members unreadable
bus-stop-status.test.mjs :: нечитаемо во время своего вызова (запись: не та форма): принято - handed и второй раз не уходит, отказ адаптера - stored/members unreadable
bus-stop-status.test.mjs :: нечитаемо во время своего вызова (запись: чужой id): принято - handed и второй раз не уходит, отказ адаптера - stored/members unreadable
bus-stop-status.test.mjs :: нечитаемо сразу после сохранения (запись: mode): у каждого получателя свой результат stored/members unreadable, вызовов нет, письма на месте
bus-stop-status.test.mjs :: нечитаемо сразу после сохранения (запись: не та форма): у каждого получателя свой результат stored/members unreadable, вызовов нет, письма на месте
bus-stop-status.test.mjs :: нечитаемо сразу после сохранения (запись: чужой id): у каждого получателя свой результат stored/members unreadable, вызовов нет, письма на месте
bus-stop-status.test.mjs :: нечитаемо, пока идёт вызов другого получателя (none; посторонняя, запись: mode): stored/members unreadable, отданное - handed; после починки письма уходят по разу
bus-stop-status.test.mjs :: нечитаемо, пока идёт вызов другого получателя (none; посторонняя, запись: не та форма): stored/members unreadable, отданное - handed; после починки письма уходят по разу
bus-stop-status.test.mjs :: нечитаемо, пока идёт вызов другого получателя (none; посторонняя, запись: чужой id): stored/members unreadable, отданное - handed; после починки письма уходят по разу
bus-stop-status.test.mjs :: нечитаемо, пока идёт вызов другого получателя (push; посторонняя, запись: mode): stored/members unreadable, отданное - handed; после починки письма уходят по разу
bus-stop-status.test.mjs :: нечитаемо, пока идёт вызов другого получателя (push; посторонняя, запись: не та форма): stored/members unreadable, отданное - handed; после починки письма уходят по разу
bus-stop-status.test.mjs :: нечитаемо, пока идёт вызов другого получателя (push; посторонняя, запись: чужой id): stored/members unreadable, отданное - handed; после починки письма уходят по разу
bus-stop-status.test.mjs :: нечитаемо, пока идёт вызов другого получателя (waiter; посторонняя, запись: mode): stored/members unreadable, отданное - handed; после починки письма уходят по разу
bus-stop-status.test.mjs :: нечитаемо, пока идёт вызов другого получателя (waiter; посторонняя, запись: не та форма): stored/members unreadable, отданное - handed; после починки письма уходят по разу
bus-stop-status.test.mjs :: нечитаемо, пока идёт вызов другого получателя (waiter; посторонняя, запись: чужой id): stored/members unreadable, отданное - handed; после починки письма уходят по разу
bus-stop-status.test.mjs :: письмо забрал другой процесс, и нечитаемо (запись: mode): stored/members unreadable для push, waiter и none; без поломки - прежний ответ
bus-stop-status.test.mjs :: письмо забрал другой процесс, и нечитаемо (запись: не та форма): stored/members unreadable для push, waiter и none; без поломки - прежний ответ
bus-stop-status.test.mjs :: письмо забрал другой процесс, и нечитаемо (запись: чужой id): stored/members unreadable для push, waiter и none; без поломки - прежний ответ
bus-stop-status.test.mjs :: получателя удалили, и нечитаемо (запись: mode): stored/members unreadable для push, waiter и none; без поломки - прежний ответ
bus-stop-status.test.mjs :: получателя удалили, и нечитаемо (запись: не та форма): stored/members unreadable для push, waiter и none; без поломки - прежний ответ
bus-stop-status.test.mjs :: получателя удалили, и нечитаемо (запись: чужой id): stored/members unreadable для push, waiter и none; без поломки - прежний ответ
bus-stop-status.test.mjs :: процесс получателя закрыт, и нечитаемо (запись: mode): stored/members unreadable для push, waiter и none; без поломки - прежний ответ
bus-stop-status.test.mjs :: процесс получателя закрыт, и нечитаемо (запись: не та форма): stored/members unreadable для push, waiter и none; без поломки - прежний ответ
bus-stop-status.test.mjs :: процесс получателя закрыт, и нечитаемо (запись: чужой id): stored/members unreadable для push, waiter и none; без поломки - прежний ответ
bus-stop.test.mjs :: deliver, нечитаемо во время вызова (посторонняя, запись: mode): отданное подтверждено и больше не уходит, очередь стоит; после починки второе уходит один раз
bus-stop.test.mjs :: deliver, нечитаемо во время вызова (посторонняя, запись: mode, после clear в том же вызове): отданное подтверждено и больше не уходит, очередь стоит; после починки второе уходит один раз
bus-stop.test.mjs :: deliver, нечитаемо во время вызова (посторонняя, запись: не та форма): отданное подтверждено и больше не уходит, очередь стоит; после починки второе уходит один раз
bus-stop.test.mjs :: deliver, нечитаемо во время вызова (посторонняя, запись: не та форма, после clear в том же вызове): отданное подтверждено и больше не уходит, очередь стоит; после починки второе уходит один раз
bus-stop.test.mjs :: deliver, нечитаемо во время вызова (посторонняя, запись: чужой id): отданное подтверждено и больше не уходит, очередь стоит; после починки второе уходит один раз
bus-stop.test.mjs :: deliver, нечитаемо во время вызова (посторонняя, запись: чужой id, после clear в том же вызове): отданное подтверждено и больше не уходит, очередь стоит; после починки второе уходит один раз
bus-stop.test.mjs :: deliver, нечитаемо до первого письма (посторонняя, запись: mode): вызова нет, ящик не перенесён и ничего не отмечено; после починки письма уходят по разу
bus-stop.test.mjs :: deliver, нечитаемо до первого письма (посторонняя, запись: не та форма): вызова нет, ящик не перенесён и ничего не отмечено; после починки письма уходят по разу
bus-stop.test.mjs :: deliver, нечитаемо до первого письма (посторонняя, запись: чужой id): вызова нет, ящик не перенесён и ничего не отмечено; после починки письма уходят по разу
bus-stop.test.mjs :: send, нечитаемо (посторонняя, запись: mode): всем rejected/members unreadable, код 1, на диске ничего не изменилось; после починки тот же send работает
bus-stop.test.mjs :: send, нечитаемо (посторонняя, запись: не та форма): всем rejected/members unreadable, код 1, на диске ничего не изменилось; после починки тот же send работает
bus-stop.test.mjs :: send, нечитаемо (посторонняя, запись: чужой id): всем rejected/members unreadable, код 1, на диске ничего не изменилось; после починки тот же send работает
bus-stop.test.mjs :: адрес, нечитаема посторонняя запись или список (запись: mode): любому адресу members unreadable; после починки прежний ответ
bus-stop.test.mjs :: адрес, нечитаема посторонняя запись или список (запись: не та форма): любому адресу members unreadable; после починки прежний ответ
bus-stop.test.mjs :: адрес, нечитаема посторонняя запись или список (запись: чужой id): любому адресу members unreadable; после починки прежний ответ
```

</details>

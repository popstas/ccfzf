"""`ccfzf --skills`: список скиллов и команд проекта для окна ask пикера.

cwd приходит строкой на stdin, ответ — `{"skills": [{name, description,
scope}], "mentions": [{after, items}]}`. Гоняется весь скрипт, а не блок: коды
выхода и чтение stdin — часть контракта. Имена скиллов, проектов и людей здесь
выдуманные.
"""
import json
import os
import pathlib
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness


class Stand:
    def __init__(self, tmp):
        self.home = pathlib.Path(tmp) / "home"
        self.cwd = pathlib.Path(tmp) / "project"
        self.dock = pathlib.Path(tmp) / "dock-skills.json"
        self.suggest = self.home / ".config" / "claude-wt-suggest.json"
        self.env = {}
        self.home.mkdir()
        self.cwd.mkdir()

    def skill(self, root, name, front=""):
        p = root / ".claude" / "skills" / name / "SKILL.md"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(front.encode() if isinstance(front, str) else front)

    def command(self, root, rel, text="x"):
        p = root / ".claude" / "commands" / (rel + ".md")
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)

    def run(self, cwd=None, *args):
        return subprocess.run(
            ["bash", str(harness.SRC), "--skills", *args],
            input="%s\n" % (self.cwd if cwd is None else cwd),
            capture_output=True, encoding="utf-8",
            env={"PATH": os.environ["PATH"], "HOME": str(self.home),
                 "CCFZF_DOCK_SKILLS_FILE": str(self.dock), **self.env})

    def config(self, value, path=None):
        path = path or self.suggest
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value if isinstance(value, str) else json.dumps(value))

    def names_file(self, text, name="names.txt"):
        """Файл логинов в домашнем каталоге стенда; путь — через `~`."""
        data = text.encode() if isinstance(text, str) else text
        (self.home / name).write_bytes(data)
        return "~/" + name

    def vault(self, root, text, tasks="tasks.md"):
        """Вольт с задачами и секция о нём в vaults-config стенда."""
        root.mkdir(parents=True, exist_ok=True)
        if text is not None:
            (root / tasks).write_bytes(text.encode() if isinstance(text, str) else text)
        with open(self.home / "vaults.md", "a", encoding="utf-8") as fh:
            fh.write("## %s\n- `vault`: `%s`\n- `tasks`: `%s`\n\n" % (root.name, root, tasks))
        self.env["CCFZF_VAULTS_CONFIG"] = str(self.home / "vaults.md")

    def tasks(self, cwd=None):
        """(элементы задач из `mentions` или None без записи, stderr)."""
        r = self.run(cwd)
        assert r.returncode == 0, r.stderr
        got = json.loads(r.stdout)["mentions"]
        assert len(got) <= 1, got
        return (got[0]["items"] if got else None), r.stderr

    def mentions(self):
        """(`mentions` ответа, stderr); скиллы и код выхода проверены тут же."""
        r = self.run()
        assert r.returncode == 0, r.stderr
        out = json.loads(r.stdout)
        assert [x["name"] for x in out["skills"] if x["scope"] != "builtin"] == ["kb"]
        return out["mentions"], r.stderr

    def plugin(self, key, skills=(), commands=(), scope="user", project=None, front=""):
        """Установка плагина `имя@маркет` и запись о ней в installed_plugins."""
        root = self.home.parent / "cache" / key / scope
        for name in skills:
            p = root / "skills" / name / "SKILL.md"
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(front)
        for name in commands:
            p = root / "commands" / (name + ".md")
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(front)
        path = self.home / ".claude" / "plugins" / "installed_plugins.json"
        data = json.loads(path.read_text()) if path.exists() else {"version": 2, "plugins": {}}
        inst = {"scope": scope, "installPath": str(root)}
        if project is not None:
            inst["projectPath"] = str(project)
        data["plugins"].setdefault(key, []).append(inst)
        self.config(data, path)

    def enable(self, root, value, name="settings.json"):
        self.config({"enabledPlugins": value}, root / ".claude" / name)

    def skills(self, cwd=None, builtins=False):
        r = self.run(cwd)
        assert r.returncode == 0, r.stderr
        got = json.loads(r.stdout)["skills"]
        # Встроенные есть в каждом ответе: тесты про остальное их не видят.
        return got if builtins else [x for x in got if x["scope"] != "builtin"]

    def by_name(self, cwd=None, builtins=False):
        return {s["name"]: s for s in self.skills(cwd, builtins)}


def stand(fn):
    def test():
        with tempfile.TemporaryDirectory() as tmp:
            fn(Stand(tmp))
    test.__name__ = fn.__name__
    return test


@stand
def test_project_and_user(s):
    s.skill(s.cwd, "deploy")
    s.skill(s.home, "kb")
    s.command(s.home, "x/push")
    assert [(x["name"], x["scope"]) for x in s.skills()] == [
        ("deploy", "project"), ("kb", "user"), ("push", "user")]


@stand
def test_project_wins(s):
    s.skill(s.home, "deploy", "---\ndescription: общий\n---\n")
    s.skill(s.cwd, "deploy", "---\ndescription: свой\n---\n")
    assert s.skills() == [{"name": "deploy", "description": "свой", "scope": "project"}]


@stand
def test_learned_first(s):
    for name in ("alpha", "zeta"):
        s.skill(s.cwd, name)
    s.dock.write_text(json.dumps({"version": 1, "projects": {str(s.cwd): {"start": [
        {"text": "/gone", "label": "gone"}, {"text": "/zeta", "label": "zeta"}], "done": []}}}))
    assert [x["name"] for x in s.skills()] == ["zeta", "alpha"]
    # Хвостовой `/` у cwd — тот же проект.
    assert [x["name"] for x in s.skills("%s/" % s.cwd)] == ["zeta", "alpha"]
    # Порченый файл доски — просто алфавит.
    s.dock.write_text('{"projects": [1]}')
    assert [x["name"] for x in s.skills()] == ["alpha", "zeta"]


@stand
def test_description(s):
    front = {
        "plain": "description: Поднять  контекст <b>\"x\"&\n",
        "quoted": 'description: "Сказать \\"да\\": сразу"\n',
        "single": "description: 'it''s done'\n",
        "block": "description: >-\n  первая\n  вторая\n\n  третья\nname: block\n",
        "wrapped": "description: начало\n  и конец\n",
        "long": "description: %s\n" % ("а" * 200),
        "empty": "description:\nname: empty\n",
    }
    for name, body in front.items():
        s.skill(s.cwd, name, "---\n%s---\nтекст\n" % body)
    s.skill(s.cwd, "bare", "# Заголовок\n\ndescription: не из frontmatter\n")
    s.command(s.cwd, "cmd", "---\ndescription: команда\n---\n")
    got = {n: x["description"] for n, x in s.by_name().items()}
    assert got == {
        "plain": "Поднять контекст <b>\"x\"&",
        "quoted": 'Сказать "да": сразу',
        "single": "it's done",
        "block": "первая вторая третья",
        "wrapped": "начало и конец",
        "long": "а" * 119 + "…",
        "empty": "",
        "bare": "",
        "cmd": "команда",
    }


@stand
def test_hidden(s):
    s.skill(s.home, "inner", "---\nuser-invocable: false\n---\n")
    s.skill(s.cwd, "open", "---\nuser-invocable: true\n---\n")
    assert list(s.by_name()) == ["open"]


@stand
def test_broken_file(s):
    s.skill(s.cwd, "bad", b"---\ndescription: \xff\xfe\n---\n")
    s.skill(s.cwd, "good", "---\ndescription: ок\n---\n")
    got = s.by_name()
    assert got["good"]["description"] == "ок"
    assert got["bad"]["description"] == "��"


@stand
def test_symlinked_skills_dir(s):
    real = s.cwd / "skills" / "vault-skill"
    real.mkdir(parents=True)
    (real / "SKILL.md").write_text("x")
    (s.cwd / ".claude").mkdir()
    (s.cwd / ".claude" / "skills").symlink_to("../skills")
    assert list(s.by_name()) == ["vault-skill"]


@stand
def test_bad_cwd(s):
    s.skill(s.home, "kb")
    for cwd in ("", "foo"):
        r = s.run(cwd)
        assert (r.returncode, r.stdout) == (2, ""), (cwd, r.stderr)
    assert [(x["name"], x["scope"]) for x in s.skills("/no/such")] == [("kb", "user")]


@stand
def test_no_other_modes(s):
    for extra in ("--state", "--dump", "--search", "--print", "webapp"):
        r = s.run(None, extra)
        assert (r.returncode, r.stdout) == (2, ""), (extra, r.stderr)


@stand
def test_plugins_enabled_only(s):
    s.plugin("power@market", skills=["brainstorming"], commands=["plan"],
             front="---\ndescription: из плагина\n---\n")
    s.plugin("off@market", skills=["lazy"])
    s.plugin("unlisted@market", skills=["ghost"])
    s.enable(s.home, {"power@market": True, "off@market": False, "absent@market": True})
    assert s.skills() == [
        {"name": "power:brainstorming", "description": "из плагина", "scope": "plugin"},
        {"name": "power:plan", "description": "из плагина", "scope": "plugin"}]


@stand
def test_plugin_hidden(s):
    s.plugin("codex@market", skills=["runtime"], front="---\nuser-invocable: false\n---\n")
    s.enable(s.home, {"codex@market": True})
    assert s.skills() == []


@stand
def test_plugin_enabled_override(s):
    for name in ("a", "b", "c"):
        s.plugin("%s@m" % name, skills=["s"])
    s.enable(s.home, {"a@m": True, "b@m": False, "c@m": True})
    s.enable(s.cwd, {"a@m": False, "b@m": True, "c@m": False})
    s.enable(s.cwd, {"c@m": True}, "settings.local.json")
    assert list(s.by_name()) == ["b:s", "c:s"]
    # Чужой проект видит только общие настройки.
    assert list(s.by_name("/no/such")) == ["a:s", "c:s"]


@stand
def test_plugin_project_scope(s):
    project = s.cwd / "app"
    s.plugin("dev@m", skills=["run"], scope="project", project=project)
    s.plugin("loc@m", skills=["try"], scope="local", project=project)
    s.enable(s.home, {"dev@m": True, "loc@m": True})
    (project / "sub").mkdir(parents=True)
    (s.cwd / "app-2").mkdir()
    link = s.cwd / "link"
    link.symlink_to("app")
    for cwd in (project, "%s/" % project, project / "sub", link):
        assert list(s.by_name(cwd)) == ["dev:run", "loc:try"], cwd
    for cwd in (s.cwd, s.cwd / "app-2"):
        assert s.skills(cwd) == [], cwd


@stand
def test_builtins(s):
    got = s.by_name(builtins=True)
    assert sorted(got) == ["claude-api", "code-review", "simplify"]
    assert all(x["scope"] == "builtin" and x["description"] for x in got.values())
    # Свой скилл или команда с тем же именем главнее.
    s.skill(s.home, "simplify", "---\ndescription: свой\n---\n")
    s.command(s.cwd, "code-review", "---\ndescription: команда\n---\n")
    got = s.by_name(builtins=True)
    assert (got["simplify"]["scope"], got["simplify"]["description"]) == ("user", "свой")
    assert (got["code-review"]["scope"], got["code-review"]["description"]) == ("project", "команда")
    assert len(got) == 3


@stand
def test_learned_plugin_first(s):
    s.skill(s.cwd, "alpha")
    s.plugin("power@m", skills=["brainstorming"])
    s.enable(s.home, {"power@m": True})
    s.dock.write_text(json.dumps({"version": 1, "projects": {str(s.cwd): {"start": [
        {"text": "/power:brainstorming"}], "done": []}}}))
    assert [x["name"] for x in s.skills()] == ["power:brainstorming", "alpha"]


@stand
def test_plugins_broken_json(s):
    s.skill(s.home, "kb")
    s.plugin("p@m", skills=["s"])
    s.enable(s.home, {"p@m": True})
    # Битый или не тот по форме файл настроек не перекрывает ранние.
    for name, text in (("settings.json", "{"), ("settings.local.json", "[1]")):
        s.config(text, s.cwd / ".claude" / name)
        assert list(s.by_name()) == ["kb", "p:s"], name
    s.config({"enabledPlugins": ["p@m"]}, s.cwd / ".claude" / "settings.json")
    assert list(s.by_name()) == ["kb", "p:s"]
    installed = s.home / ".claude" / "plugins" / "installed_plugins.json"
    for text in ("{", "[1]", '{"plugins": [1]}', '{"plugins": {"p@m": 1}}',
                 '{"plugins": {"p@m": [1, {"scope": "user"}, {"scope": "project",'
                 ' "installPath": "/x"}]}}'):
        s.config(text, installed)
        assert list(s.by_name()) == ["kb"], text
    installed.unlink()
    (s.home / ".claude" / "settings.json").unlink()
    assert list(s.by_name()) == ["kb"]


@stand
def test_mentions_absent(s):
    s.skill(s.home, "kb")
    assert s.mentions() == ([], "")


@stand
def test_mentions_file(s):
    s.skill(s.home, "kb")
    path = s.names_file(
        "# комментарий\n"
        "@petr_demo Пётр Примеров\n"
        "\n"
        "Ivan_Test  Иван  Тестов\n"
        "ivan_test повтор\n"
        "anna_sample\n")
    s.config([{"after": ["telegram-connect", "telegram-download-chat"], "file": path}])
    assert s.mentions() == ([{
        "after": ["telegram-connect", "telegram-download-chat"],
        "items": [
            {"name": "petr_demo", "description": "Пётр Примеров"},
            {"name": "Ivan_Test", "description": "Иван Тестов"},
            {"name": "anna_sample", "description": ""},
        ],
    }], "")


@stand
def test_mentions_after_slash(s):
    s.skill(s.home, "kb")
    other = s.home / "other.json"
    s.config([{"after": ["/telegram-connect"], "file": s.names_file("ivan_test")}], other)
    s.env["CCFZF_SUGGEST_CONFIG"] = str(other)
    assert s.mentions()[0][0]["after"] == ["telegram-connect"]
    # Пустая переменная выключает подсказки молча.
    s.config("{")
    s.env["CCFZF_SUGGEST_CONFIG"] = ""
    assert s.mentions() == ([], "")


@stand
def test_mentions_broken_config(s):
    s.skill(s.home, "kb")
    for config in ("{", '[1, {"after": "x"}]', '{"after": ["x"]}',
                   '[{"after": "x", "file": "~/names.txt"}]', '[{"after": ["x"]}]'):
        s.names_file("ivan_test")
        s.config(config)
        mentions, err = s.mentions()
        assert (mentions, "mentions" in err) == ([], True), (config, err)


@stand
def test_mentions_missing_file(s):
    s.skill(s.home, "kb")
    s.config([{"after": ["a"], "file": "~/no-such.txt"},
              {"after": ["b"], "file": s.names_file("ivan_test")}])
    mentions, err = s.mentions()
    assert [x["after"] for x in mentions] == [["b"]]
    assert "no-such.txt" in err


@stand
def test_mentions_bad_bytes(s):
    s.skill(s.home, "kb")
    s.config([{"after": ["a"], "file": s.names_file(b"ivan_test \xff\xfe\n")}])
    mentions, err = s.mentions()
    assert (mentions[0]["items"], err) == (
        [{"name": "ivan_test", "description": "\ufffd\ufffd"}], "")


TASKS_ENTRY = [{"after": ["/do-task", "close-task"], "tasks": True}]


def item(text, section):
    return {"name": text, "description": section, "insert": text}


@stand
def test_tasks(s):
    s.config(TASKS_ENTRY)
    s.vault(s.cwd,
        "---\ntags: [x]\n---\n"
        "- [ ] до первого заголовка\n"
        "# Week:\n"
        "- [ ] Починить [[Чайник#Крышка|крышку]] по [инструкции](https://example.com/a) и `make tea`  ➕ 2026-01-02 ⏫\n"
        "    - [ ] подзадача\n"
        "\t- [ ] подзадача табом\n"
        "- [x] сделана ✅ 2026-01-03\n"
        "- [-] отменена\n"
        "- обычный пункт\n"
        "## Waiting\n"
        "- [ ] 🔼 Дождаться  доставки 📅 2026-02-01 ⏳2026-01-20\n"
        "- [ ] ➕ 2026-01-02\n"
        "# Week+\n"
        "- [ ] %s\n" % ("длинная задача " * 20).strip())
    r = s.run()
    assert r.returncode == 0, r.stderr
    assert json.loads(r.stdout)["mentions"] == [{"after": ["do-task", "close-task"], "items": [
        item("до первого заголовка", ""),
        item("Починить [[Чайник#Крышка|крышку]] по [инструкции](https://example.com/a) и `make tea`", "Week:"),
        item("Дождаться доставки", "Waiting"),
        item(("длинная задача " * 20).strip(), "Week+"),
    ]}]
    assert r.stderr == ""


@stand
def test_tasks_vault_of_cwd(s):
    s.config(TASKS_ENTRY)
    outer = s.cwd / "vault"
    s.vault(outer, "- [ ] внешняя\n")
    s.vault(outer / "inner", "- [ ] вложенная\n")
    s.vault(s.cwd / "vault-2", "- [ ] соседняя\n")
    for rel, want in (("vault", "внешняя"), ("vault/Notes/deep", "внешняя"), ("vault/", "внешняя"),
                      ("vault/inner", "вложенная"), ("vault/inner/x", "вложенная"),
                      ("vault-2", "соседняя")):
        (s.cwd / rel).mkdir(parents=True, exist_ok=True)
        items, err = s.tasks("%s/%s" % (s.cwd, rel))
        assert ([x["name"] for x in items], err) == ([want], ""), rel
    for rel in ("", "vault-3"):
        assert s.tasks("%s/%s" % (s.cwd, rel)) == (None, ""), rel


@stand
def test_tasks_symlinked_vault(s):
    s.config(TASKS_ENTRY)
    s.vault(s.cwd / "vault", "- [ ] задача\n")
    (s.cwd / "vault" / "sub").mkdir()
    link = s.cwd / "link"
    link.symlink_to("vault")
    assert s.tasks("%s/sub" % link)[0] == [item("задача", "")]
    # И наоборот: в настройке вольтов — симлинк, cwd настоящий.
    (s.home / "vaults.md").write_text("## v\n- `vault`: `%s`\n- `tasks`: `tasks.md`\n" % link)
    assert s.tasks("%s/vault/sub" % s.cwd)[0] == [item("задача", "")]


@stand
def test_tasks_unreadable(s):
    s.skill(s.home, "kb")
    s.config(TASKS_ENTRY + [{"after": ["a"], "file": s.names_file("ivan_test")}])
    # Без вольтов на машине — записи нет и жаловаться не на что.
    s.env["CCFZF_VAULTS_CONFIG"] = str(s.home / "no-such.md")
    mentions, err = s.mentions()
    assert ([x["after"] for x in mentions], err) == ([["a"]], "")
    s.vault(s.cwd, None)
    mentions, err = s.mentions()
    assert [x["after"] for x in mentions] == [["a"]]
    assert "tasks.md" in err
    # Пустая переменная выключает чтение вольтов.
    (s.cwd / "tasks.md").write_text("- [ ] задача\n")
    s.env["CCFZF_VAULTS_CONFIG"] = ""
    assert [x["after"] for x in s.mentions()[0]] == [["a"]]


@stand
def test_tasks_bad_bytes(s):
    s.config(TASKS_ENTRY)
    # BOM, битый байт и суррогат в UTF-8: ответ остаётся разбираемым.
    s.vault(s.cwd, b"\xef\xbb\xbf# Week:\r\n- [ ] a\xff b \xed\xa0\x80\r\n")
    items, err = s.tasks()
    assert (items, err) == ([item("a\ufffd b \ufffd\ufffd\ufffd", "Week:")], "")


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)

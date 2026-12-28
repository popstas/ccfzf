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

    def mentions(self):
        """(`mentions` ответа, stderr); скиллы и код выхода проверены тут же."""
        r = self.run()
        assert r.returncode == 0, r.stderr
        out = json.loads(r.stdout)
        assert [x["name"] for x in out["skills"]] == ["kb"]
        return out["mentions"], r.stderr

    def skills(self, cwd=None):
        r = self.run(cwd)
        assert r.returncode == 0, r.stderr
        return json.loads(r.stdout)["skills"]

    def by_name(self):
        return {s["name"]: s for s in self.skills()}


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


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)

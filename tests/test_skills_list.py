"""`ccfzf --skills`: список скиллов и команд проекта для окна ask пикера.

cwd приходит строкой на stdin, ответ — `{"skills": [{name, description,
scope}]}`. Гоняется весь скрипт, а не блок: коды выхода и чтение stdin — часть
контракта. Имена скиллов и проектов здесь выдуманные.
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
                 "CCFZF_DOCK_SKILLS_FILE": str(self.dock)})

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


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)

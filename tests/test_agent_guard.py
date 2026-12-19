"""Сторож: сравнения со словами агентов в python-блоке - только через AGENTS.

Новое сравнение `== "codex"` обходит таблицу: четвёртый агент молча пошёл бы по
чужой ветке. Значения на проводе, имена процессов и режимов - в списке
разрешённых, с причиной. Разбор - по дереву, а не по строкам: комментарии и
докстринги не в счёт.
"""
import ast
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

WORDS = {"claude", "codex", "agy", "codex-target", "agy-target"}
OPS = (ast.Eq, ast.NotEq, ast.In, ast.NotIn)

# (выражение, почему это не решение по агенту). Мёртвая запись роняет тест.
ALLOWED = [
    ("os.path.basename(exe) == 'claude'", "имя бинаря claude у живого процесса"),
    ("comm != 'agy'", "имя процесса agy в /proc"),
    ("os.path.basename(argv[0]) == 'agy'", "имя бинаря agy"),
    ("bin_name == 'codex'", "имя бинаря codex у дочерних shell-процессов"),
    ("mode == 'codex-target'", "имя режима, протокол bash↔python"),
    ("mode == 'agy-target'", "имя режима, протокол bash↔python"),
]


def _words(node):
    """Слова агентов в операнде сравнения: сам литерал или набор литералов."""
    if isinstance(node, (ast.Tuple, ast.List, ast.Set)):
        return [w for e in node.elts for w in _words(e)]
    if isinstance(node, ast.Constant) and isinstance(node.value, str) and node.value in WORDS:
        return [node.value]
    return []


def hits(source):
    """Тексты сравнений и case со словом агента, без самой таблицы."""
    tree = ast.parse(source)
    tree.body = [n for n in tree.body
                 if not (isinstance(n, ast.Assign) and ast.unparse(n.targets[0]) == "AGENTS")]
    out = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Compare):
            sides = [node.left, *node.comparators]
            if any(isinstance(op, OPS) for op in node.ops) and any(_words(s) for s in sides):
                out.append(ast.unparse(node))
        elif isinstance(node, ast.MatchValue) and _words(node.value):
            out.append("case " + ast.unparse(node.value))
    return out


def test_no_agent_literals_outside_the_table():
    allowed = {expr for expr, _ in ALLOWED}
    loose = [h for h in hits(harness.block()) if h not in allowed]
    assert loose == [], "сравнения мимо AGENTS:\n" + "\n".join(loose)


def test_the_allow_list_has_no_dead_entries():
    found = set(hits(harness.block()))
    assert [e for e, _ in ALLOWED if e not in found] == []


def test_the_guard_sees_each_form():
    for line in ('a == "codex"', "'agy' != kind", 'v in ("codex", "agy")', 'v not in ["agy", "codex"]',
                 '"claude" in entry', 'match x:\n    case "agy":\n        pass'):
        assert hits(line), line
    for line in ('r = {"vendor": "codex"}', 'f(["agent", "codex"])', 'rows_safe("agy", x)',
                 '# a == "codex"', 'AGENTS = {"x": a == "codex"}', '"""так: a == "codex" нельзя"""'):
        assert not hits(line), line

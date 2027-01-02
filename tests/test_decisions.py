"""hooks/decisions.py: разбор ответа head в прозе и проект по cwd.

Хуковые сценарии — test_decisions_hook.py; здесь чистые функции. project_of —
порт projectOf из cli/lib/stats.mjs: на тех же каталогах оба дают одно имя.
"""
import json
import pathlib
import subprocess
import sys

HOOKS = pathlib.Path(__file__).resolve().parent.parent / "hooks"
CLI = pathlib.Path(__file__).resolve().parent.parent / "cli"
sys.path.insert(0, str(HOOKS))
sys.dont_write_bytecode = True
from decisions import VETO, Tree, find_answers, project_of  # noqa: E402

QS = {1: {"n": 1, "options": {"a": "x", "b": "y"}},
      2: {"n": 2, "options": {"a": "x", "b": "y", "c": "z"}},
      3: {"n": 3, "options": {"a": "x", "b": "y"}}}


def test_answers_in_prose():
    assert find_answers("head: 1a - так. Решения: 2c и 3b", QS) == {1: ("a", False), 2: ("c", False), 3: ("b", False)}
    assert find_answers("Ответ: 3a, 2b.", QS) == {3: ("a", False), 2: ("b", False)}
    assert find_answers("вопрос 2 - c, а на вопрос 1 (решение head): вариант b)", QS) == {
        2: ("c", False), 1: ("b", False)}


def test_three_digit_numbers():
    qs = {n: {"n": n, "options": {"a": "x", "b": "y"}} for n in (101, 102, 103, 104, 120, 300)}
    assert find_answers("head: 101a, 102b. вопрос 103 - a, а по 104: b", qs) == {
        101: ("a", False), 102: ("b", False), 103: ("a", False), 104: ("b", False)}
    # Секунды и «тысячи» из прозы: букв s/m/k у этих вопросов нет.
    assert find_answers("ждал 120s, лимит 500k, это 300m", qs) == {}
    assert find_answers("1000a, 2026a", {1000: qs[101], 2026: qs[101]}) == {}


def test_not_answers():
    # хеш, путь, якорь, буква вне вариантов, номер вне вопросов, слово
    assert find_answers("коммит 4df3a67, файл docs/1a.md, #2b, 3d, 7a, 1abc", QS) == {}
    assert find_answers("Вопрос 2 (a/b) я переслала head.", QS) == {}
    assert find_answers("смотри 1a.json и 2b/x.md", QS) == {}
    assert find_answers("Решение: 1a.", QS) == {1: ("a", False)}


def test_one_letter_per_question():
    assert find_answers("1a. Ещё раз: 1a", QS) == {1: ("a", False)}
    # разные буквы одного номера — перечисление вариантов, не ответ
    assert find_answers("Варианты 1a и 1b, жду. 2c", QS) == {2: ("c", False)}


def test_escalation_is_not_answer():
    assert find_answers("Переслал Стасу варианты 1a, жду его ответа. 3b - сам", QS) == {3: ("b", False)}


def test_relay_heading_carries():
    got = find_answers("Решение Стаса:\n- 1a\n- 2b\n\nСам: 3a", QS)
    assert got == {1: ("a", True), 2: ("b", True), 3: ("a", False)}


def test_relay_before_the_answer():
    got = find_answers("Решение Стаса 02.12: 1a.\nОк Стаса на 2b\nСам: 3a", QS)
    assert got == {1: ("a", True), 2: ("b", True), 3: ("a", False)}
    assert find_answers("co-x: Стас глянул пикер 05.12 («1a»)", QS) == {1: ("a", True)}


def test_not_relay():
    # Стас после ответа, «Стасу» (эскалация), «по решениям Стаса», «ок» внутри слова
    assert find_answers("Ответ head: 3a - решил сам. 1, 2 ушли Стасу, это его выборы", QS) == {3: ("a", False)}
    assert find_answers("Решил head по решениям Стаса 03.12 (1a 2b), Стаса не спрашивал", QS) == {
        1: ("a", False), 2: ("b", False)}
    assert find_answers("Срок Стаса не трогаем; блок 2c", QS) == {2: ("c", False)}


def test_preposition_answer():
    assert find_answers("head: на 1 — a, решаю сам. По 3: b", QS) == {1: ("a", False), 3: ("b", False)}


def test_veto_regex():
    assert VETO.match("вето 0005").group(1) == "0005"
    assert VETO.match("ВЕТО\nпочему").group(1) is None
    assert VETO.match("ветошь") is None and VETO.match("вето0005") is None


def node_project(cwd):
    code = ("import('%s').then((m) => process.stdout.write(m.projectOf(process.argv[1])))"
            % (CLI / "lib" / "stats.mjs").as_uri())
    return subprocess.run(["node", "-e", code, str(cwd)], capture_output=True, text=True, check=True).stdout


def test_project_matches_node(tmp_path):
    main = tmp_path / "repo"
    (main / ".git" / "worktrees" / "wt").mkdir(parents=True)
    (main / ".git" / "HEAD").write_text("ref: refs/heads/main\n")
    (main / ".git" / "worktrees" / "wt" / "commondir").write_text("../..\n")
    wt = tmp_path / "repo-wt"
    (wt / "sub").mkdir(parents=True)
    (wt / ".git").write_text("gitdir: %s\n" % (main / ".git" / "worktrees" / "wt"))
    plain = tmp_path / "plain" / "deep"
    plain.mkdir(parents=True)
    for cwd in (main, wt / "sub", plain, tmp_path / "gone"):
        assert project_of(str(cwd)) == node_project(cwd), cwd
    assert project_of(str(wt / "sub")) == "repo"


def test_auto_mark_does_not_hide_answer():
    """Метка Стаса `!` в пересланном ответе: буква читается, как без неё."""
    assert find_answers("head: 1a!, 2c!+ и 3b+!", QS) == {1: ("a", False), 2: ("c", False), 3: ("b", False)}
    assert find_answers("Решение Стаса: 1a! 2b", QS) == {1: ("a", True), 2: ("b", True)}
    assert find_answers("вопрос 2 - c!, а по 1: b!", QS) == {2: ("c", False), 1: ("b", False)}


def test_tree_indexes_agent_id_and_deduplicates_kids(tmp_path):
    """Ребёнок agy/codex в children/<spawnId>.json находится по agentId, kids_of не двоит."""
    children = tmp_path / "children"
    heads = tmp_path / "heads"
    sessions = tmp_path / "sessions"
    children.mkdir()
    heads.mkdir()
    sessions.mkdir()
    head_id = "11111111-2222-4333-8444-555555555555"
    coord_spawn = "22222222-2222-4333-8444-555555555555"
    coord_agent = "33333333-2222-4333-8444-555555555555"
    exec_spawn = "44444444-2222-4333-8444-555555555555"
    exec_agent = "55555555-2222-4333-8444-555555555555"

    (children / f"{coord_spawn}.json").write_text(json.dumps({
        "sessionId": coord_spawn, "headId": head_id, "agent": "agy",
        "agentId": coord_agent, "name": "co-parity",
    }))
    (children / f"{exec_spawn}.json").write_text(json.dumps({
        "sessionId": exec_spawn, "headId": coord_agent, "agent": "codex",
        "agentId": exec_agent, "name": "impl-1",
    }))
    tree = Tree(str(children), str(heads), str(sessions))
    assert tree.head_of(coord_agent) == head_id
    assert tree.head_of(coord_spawn) == head_id
    assert tree.head_of(exec_agent) == coord_agent
    assert tree.root_of(exec_agent) == head_id
    assert tree.role_of(coord_agent) == "coord"
    assert tree.name_of(coord_agent) == "co-parity"
    assert tree.kids_of(head_id) == [coord_agent]
    assert tree.kids_of(coord_agent) == [exec_agent]
    assert tree.child_address(head_id, "co-parity") == coord_agent
    assert tree.row(coord_agent, "/tmp/p", "veto", 1)["headId"] == head_id

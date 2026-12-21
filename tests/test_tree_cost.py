"""Стоимость дерева head: tree_cost, `treeCostUsd` в --state и режим --tree-cost.

Сумма — сама сессия плюс потомки по записям claude-wt-new, закрытые тоже,
пока жив их status.json. Точное поле `costUsdExact`, иначе целый `costUsd`.
"""
import json
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_state_mode import A, B, SRC, build_home, run_state, _facts_env

CC = harness.load()
tree_cost = CC["tree_cost"]
child_edges = CC["child_edges"]
created_sec = CC["created_sec"]

HEAD = "11111111-0000-0000-0000-000000000001"
COORD = "11111111-0000-0000-0000-000000000002"
EX1 = "11111111-0000-0000-0000-000000000003"
EX2 = "11111111-0000-0000-0000-000000000004"
CODEX = "11111111-0000-0000-0000-000000000005"
CODEX_THREAD = "11111111-0000-0000-0000-000000000006"
AGY_CONVERSATION = "11111111-0000-0000-0000-000000000007"


def child(d, sid, head_id, name, created=1000, **extra):
    os.makedirs(d, exist_ok=True)
    rec = dict({"sessionId": sid, "name": name, "head": "h", "headId": head_id,
                "createdAt": created}, **extra)
    with open(os.path.join(d, sid + ".json"), "w", encoding="utf-8") as fh:
        json.dump(rec, fh)


def status(d, sid, **fields):
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, sid + ".status.json"), "w", encoding="utf-8") as fh:
        json.dump(dict({"sessionId": sid}, **fields), fh)


class World:
    """Каталог детей и каталог status.json; STATUS_DIR блока подменён."""

    def __init__(self, tmp):
        self.kids = os.path.join(tmp, "children")
        self.status = os.path.join(tmp, "claude-wt")
        os.makedirs(self.kids, exist_ok=True)
        os.makedirs(self.status, exist_ok=True)
        CC["STATUS_DIR"] = self.status

    def cost(self, root, since=None):
        return tree_cost(root, child_edges(self.kids), since)


def three_levels(w):
    """head → coord → два исполнителя; EX2 закрыт (только status.json)."""
    child(w.kids, COORD, HEAD, "co-x", 1000)
    child(w.kids, EX1, COORD, ".ex1", 2000)
    child(w.kids, EX2, COORD, ".ex2", 3000)
    status(w.status, HEAD, costUsd=6, costUsdExact=6.1)
    status(w.status, COORD, costUsd=4, costUsdExact=4.2)
    status(w.status, EX1, costUsd=12, costUsdExact=12.0)
    status(w.status, EX2, costUsd=2, costUsdExact=2.35)


def test_three_levels_sum_and_closed_executor_counts():
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        three_levels(w)
        t = w.cost(HEAD)
        assert t["totalCents"] == 2465, t
        assert t["totalUsd"] == 24.65
        assert not t["lowerBound"] and t["missing"] == []
        assert t["heads"] == [HEAD, COORD]
        by = {n["id"]: n for n in t["nodes"]}
        assert by[EX2]["depth"] == 2 and by[EX2]["parentId"] == COORD
        assert by[EX2]["usd"] == 2.35 and by[EX2]["exact"] is True
        assert by[COORD]["name"] == "co-x"
        # Поддерево coord считается так же — от него.
        assert w.cost(COORD)["totalCents"] == 1855


def test_cents_are_not_lost():
    """Десять сессий по $0.4: целые доллары дали бы $0."""
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        status(w.status, HEAD, costUsd=0, costUsdExact=0.4)
        for i in range(9):
            sid = "22222222-0000-0000-0000-%012d" % i
            child(w.kids, sid, HEAD, ".e%d" % i)
            status(w.status, sid, costUsd=0, costUsdExact=0.4)
        t = w.cost(HEAD)
        assert t["totalCents"] == 400 and t["totalUsd"] == 4.0, t


def test_old_status_without_exact_field_falls_back_to_whole_dollars():
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        child(w.kids, EX1, HEAD, ".old")
        status(w.status, HEAD, costUsd=3, costUsdExact=3.5)
        status(w.status, EX1, costUsd=7, contextPct=10)
        t = w.cost(HEAD)
        assert t["totalCents"] == 1050 and not t["lowerBound"], t
        old = [n for n in t["nodes"] if n["id"] == EX1][0]
        assert old["usd"] == 7 and old["exact"] is False


def test_a_cycle_is_walked_once():
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        child(w.kids, COORD, HEAD, "co-x")
        child(w.kids, HEAD, COORD, "head-loop")
        child(w.kids, EX1, EX1, "self")  # сам себе head — не ребро
        status(w.status, HEAD, costUsdExact=1.0)
        status(w.status, COORD, costUsdExact=2.0)
        t = w.cost(HEAD)
        assert t["totalCents"] == 300, t
        assert [n["id"] for n in t["nodes"]] == [HEAD, COORD]
        assert w.cost(COORD)["totalCents"] == 300
        assert EX1 not in child_edges(w.kids)


def test_missing_cost_makes_a_lower_bound():
    """status.json вычищен, у codex его нет вовсе — сумма помечается."""
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        child(w.kids, EX1, HEAD, ".pruned")
        child(w.kids, CODEX, HEAD, "cx", agent="codex", agentId=CODEX_THREAD)
        child(w.kids, EX2, HEAD, ".ok")
        status(w.status, HEAD, costUsdExact=5.0)
        status(w.status, EX2, costUsdExact=1.25)
        t = w.cost(HEAD)
        assert t["totalCents"] == 625 and t["lowerBound"], t
        assert sorted(t["missing"]) == sorted([EX1, CODEX])
        assert [n.get("agent") for n in t["nodes"] if n["id"] == CODEX] == ["codex"]
        # Стоимость codex ищется и под id треда.
        status(w.status, CODEX_THREAD, costUsdExact=0.75)
        t = w.cost(HEAD)
        assert t["missing"] == [EX1] and t["totalCents"] == 700, t


def test_root_without_data_is_a_lower_bound_too():
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        child(w.kids, EX1, HEAD, ".e")
        status(w.status, EX1, costUsdExact=1.0)
        t = w.cost(HEAD)
        assert t["lowerBound"] and t["missing"] == [HEAD] and t["totalCents"] == 100


def test_since_counts_only_newer_descendants_and_keeps_walking():
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        three_levels(w)
        # coord создан раньше --since, его исполнители — позже и до.
        t = w.cost(HEAD, since=2500)
        by = {n["id"]: n for n in t["nodes"]}
        assert by[HEAD]["counted"], "корень — всегда и целиком"
        assert not by[COORD]["counted"] and by[COORD]["reason"] == "before-since"
        assert not by[EX1]["counted"]
        assert by[EX2]["counted"], "обход идёт и через старого coord"
        assert t["totalCents"] == 610 + 235, t
        # Без данных, но не вошедший в сумму, нижней границей её не делает.
        os.remove(os.path.join(w.status, EX1 + ".status.json"))
        assert not w.cost(HEAD, since=2500)["lowerBound"]


def test_undated_child_is_not_counted_under_since():
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        child(w.kids, EX1, HEAD, ".e", created=None)
        status(w.status, HEAD, costUsdExact=1.0)
        status(w.status, EX1, costUsdExact=2.0)
        t = w.cost(HEAD, since=10)
        assert t["totalCents"] == 100
        assert [n.get("reason") for n in t["nodes"]] == [None, "undated"]
        assert w.cost(HEAD)["totalCents"] == 300


def test_created_at_forms():
    assert created_sec(1796521402) == 1796521402
    assert created_sec(1796521402123) == 1796521402
    assert created_sec("1796521402") == 1796521402
    assert created_sec("2026-12-06T00:00:00Z") == 1796515200
    assert created_sec(None) == 0 and created_sec("junk") == 0 and created_sec(True) == 0


def test_edges_memo_survives_in_facts():
    """Памятка рёбер кладётся в facts и при попадании — иначе facts != cache."""
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        three_levels(w)
        facts = {}
        edges = child_edges(w.kids, {}, facts)
        cache = json.loads(json.dumps(facts))
        facts2 = {}
        assert child_edges(w.kids, cache, facts2) == edges
        assert facts2 == cache
        assert sorted(cache["parent-ids"]["ids"]) == sorted([HEAD, COORD])


# ── --state и --tree-cost сквозным прогоном ─────────────────────────────────

def _home(tmp):
    build_home(tmp, [A, B])
    kids = os.path.join(tmp, ".ccfzf", "children")
    st = os.path.join(tmp, ".claude", "claude-wt")
    child(kids, B, A, ".b")
    child(kids, EX1, B, ".grand")
    status(st, A, costUsd=1, costUsdExact=0.6)
    status(st, B, costUsd=0, costUsdExact=0.4)
    status(st, EX1, costUsd=0, costUsdExact=0.45)
    return st


def test_state_rows_carry_the_tree_cost():
    with tempfile.TemporaryDirectory() as tmp:
        _home(tmp)
        got = {s["id"]: s for s in run_state(tmp, "")["sessions"]}
        assert got[A]["treeCostUsd"] == 1.45, got[A]
        assert got[B]["treeCostUsd"] == 0.85, got[B]
        assert "treeCostLowerBound" not in got[A]
        # Своё `costUsd` осталось целым.
        assert got[A]["agent"]["costUsd"] == 1


def test_state_lower_bound_and_fingerprint():
    with tempfile.TemporaryDirectory() as tmp:
        st = _home(tmp)
        before = run_state(tmp, "")
        os.remove(os.path.join(st, EX1 + ".status.json"))
        after = run_state(tmp, "")
        got = {s["id"]: s for s in after["sessions"]}
        assert got[A]["treeCostUsd"] == 1.0 and got[A]["treeCostLowerBound"] is True, got[A]
        assert got[B]["treeCostLowerBound"] is True
        # Читатель видит поле — отпечаток обязан смениться.
        assert after["fingerprint"] != before["fingerprint"]
        # И стоимость потомка сдвигает отпечаток головы.
        status(st, EX1, costUsd=0, costUsdExact=0.45)
        again = run_state(tmp, "", "--if-changed", after["fingerprint"])
        assert not again.get("unchanged"), again


def test_state_row_without_children_has_no_field():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        status(os.path.join(tmp, ".claude", "claude-wt"), A, costUsd=3, costUsdExact=3.2)
        for s in run_state(tmp, "")["sessions"]:
            assert "treeCostUsd" not in s and "treeCostLowerBound" not in s, s


def test_tree_cost_mode():
    with tempfile.TemporaryDirectory() as tmp:
        _home(tmp)
        env = dict(os.environ)
        env.update(_facts_env(tmp, ""))
        r = subprocess.run(["bash", SRC, "--tree-cost", A], capture_output=True, text=True, env=env)
        assert r.returncode == 0, r.stderr
        t = json.loads(r.stdout)
        assert t["totalUsd"] == 1.45 and [n["depth"] for n in t["nodes"]] == [0, 1, 2]
        r = subprocess.run(["bash", SRC, "--tree-cost", A, "--since", "1500"],
                           capture_output=True, text=True, env=env)
        assert json.loads(r.stdout)["totalUsd"] == 0.6
        for bad in (["--tree-cost", "x"], ["--since", "5"], ["--tree-cost", A, "--since", "x"],
                    ["--tree-cost", A, "--state"]):
            r = subprocess.run(["bash", SRC, *bad], capture_output=True, text=True, env=env)
            assert r.returncode == 2, (bad, r.returncode, r.stdout, r.stderr)


def test_a_child_is_tagged_with_its_own_agent():
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        child(w.kids, EX1, HEAD, ".cx", agent="codex", agentId=CODEX_THREAD)
        child(w.kids, EX2, HEAD, ".ag", agent="agy", agentId=AGY_CONVERSATION)
        child(w.kids, COORD, HEAD, ".new", agent="gemini", agentId=CODEX)
        by = {n["id"]: n for n in w.cost(HEAD)["nodes"]}
        assert by[EX1]["agent"] == "codex" and by[EX2]["agent"] == "agy", by
        assert "agent" not in by[COORD] and "agent" not in by[HEAD], by
        # Ребро - по-прежнему четыре элемента: памятку читает и прошлая версия ccfzf.
        edges = sorted(child_edges(w.kids)[HEAD])
        assert [e[3] for e in edges] == ["", CODEX_THREAD, "agy:" + AGY_CONVERSATION], edges


def test_an_agy_child_cost_is_not_looked_up_under_its_conversation():
    """Хуки agy пишут costUsd: 0 - ответ `--state` от этого числа не меняется."""
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        child(w.kids, EX2, HEAD, ".ag", agent="agy", agentId=AGY_CONVERSATION)
        status(w.status, HEAD, costUsdExact=6.1)
        status(w.status, AGY_CONVERSATION, costUsd=0)
        rows = [{"id": HEAD}]
        CC["put_tree_cost"](rows, child_edges(w.kids))
        assert rows == [{"id": HEAD, "treeCostUsd": 6.1, "treeCostLowerBound": True}], rows
        t = w.cost(HEAD)
        assert t["missing"] == [EX2] and t["totalCents"] == 610, t

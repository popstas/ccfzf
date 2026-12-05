"""Захваты целей выкатки: поле `deploy` в строке --state и в дампе.

Источник — файлы `claude-wt deploy claim` (ADR 0002) в `~/.ccfzf/deploy`.
Поле есть только у живой сессии-держателя.
"""
import json
import os
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_state_mode import A, B, build_home, run_dump, run_state

CC = harness.load()


def write_claim(d, target, sid, **rec):
    os.makedirs(d, exist_ok=True)
    body = dict({"target": target, "sessionId": sid, "name": "t", "branch": "feat/x",
                 "pr": 12, "since": "2026-12-05T10:00:00.000Z",
                 "updated": "2026-12-05T10:00:00.000Z"}, **rec)
    with open(os.path.join(d, target + ".json"), "w", encoding="utf-8") as fh:
        json.dump(body, fh)


def make_live(tmp, *sids):
    """Живая — по окну в трекере: процесса у подставной сессии нет."""
    wdir = os.path.join(tmp, ".ccfzf", "windows")
    os.makedirs(wdir, exist_ok=True)
    now = time.time()
    with open(os.path.join(wdir, "host.json"), "w", encoding="utf-8") as fh:
        json.dump({"generated": now, "host": "host", "pid": 1,
                   "windows": {s: {"title": "t", "lastSeen": now} for s in sids}}, fh)


def deploy_dir(tmp):
    return os.path.join(tmp, ".ccfzf", "deploy")


def dump_rows(path):
    with open(path, encoding="utf-8") as fh:
        return {s["id"]: s for s in json.load(fh)["sessions"]}


def both(tmp, env_extra=None):
    """Строки --state и дамп от обоих писателей: (state, dump-by-state, dump-by-dump)."""
    path = os.path.join(tmp, "dump.json")
    env = dict({"CCFZF_STATE_DUMP_MAX_AGE": "0"}, **(env_extra or {}))
    state = {s["id"]: s for s in run_state(tmp, path, env_extra=env)["sessions"]}
    by_state = dump_rows(path)
    run_dump(tmp, path, env_extra=env)
    return state, by_state, dump_rows(path)


def test_a_live_holder_carries_its_claim_everywhere():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        make_live(tmp, A, B)
        write_claim(deploy_dir(tmp), "pc-virt:ccfzf", A)
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            assert rows[A]["deploy"] == [{
                "target": "pc-virt:ccfzf", "branch": "feat/x", "pr": 12,
                "since": "2026-12-05T10:00:00.000Z"}], (who, rows[A])
            # Живая, но без захвата — без ключа.
            assert "deploy" not in rows[B], (who, rows[B])


def test_two_targets_are_a_list_by_target():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        make_live(tmp, A)
        write_claim(deploy_dir(tmp), "nb:ccfzf-picker", A, pr=None)
        write_claim(deploy_dir(tmp), "mac:ccfzf-picker", A)
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            got = rows[A]["deploy"]
            assert [c["target"] for c in got] == ["mac:ccfzf-picker", "nb:ccfzf-picker"], (who, got)
            assert got[1]["pr"] is None, (who, got)


def test_a_closed_holder_has_no_field():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        make_live(tmp, B)
        write_claim(deploy_dir(tmp), "pc-virt:ccfzf", A)
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            assert rows[A]["live"] is False, (who, rows[A])
            assert "deploy" not in rows[A], (who, rows[A])


def test_a_manual_holder_gives_no_field():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        make_live(tmp, A)
        write_claim(deploy_dir(tmp), "pc-virt:ccfzf", "manual", name="manual")
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            assert "deploy" not in rows[A], (who, rows[A])


def test_no_directory_no_key():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        make_live(tmp, A)
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            assert "deploy" not in rows[A], (who, rows[A])


def test_temp_files_locks_and_junk_are_skipped():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        make_live(tmp, A)
        d = deploy_dir(tmp)
        write_claim(d, "pc-virt:ccfzf", A)
        # Запись на полпути — dot-файл того же содержания.
        with open(os.path.join(d, ".nb:ccfzf-picker.4242.tmp"), "w") as fh:
            json.dump({"target": "nb:ccfzf-picker", "sessionId": A}, fh)
        with open(os.path.join(d, ".nb:ccfzf-picker.json"), "w") as fh:
            json.dump({"target": "nb:ccfzf-picker", "sessionId": A}, fh)
        # Каталог блокировок — и в нём что-то похожее на запись.
        os.makedirs(os.path.join(d, "locks"))
        with open(os.path.join(d, "locks", "mac:ccfzf-picker.json"), "w") as fh:
            json.dump({"target": "mac:ccfzf-picker", "sessionId": A}, fh)
        # Битый JSON, не объект, чужая цель внутри.
        with open(os.path.join(d, "mac:ccfzf-picker.json"), "w") as fh:
            fh.write("{not json")
        with open(os.path.join(d, "nb:windows11-manager.json"), "w") as fh:
            fh.write("[]")
        with open(os.path.join(d, "mac:macos-windows-manager.json"), "w") as fh:
            json.dump({"target": "pc-virt:other", "sessionId": A}, fh)
        # Очередь `claim --wait` (ADR 0003): `<цель>.queue.json` — не захват, ждущий его не держит.
        with open(os.path.join(d, "nb:ccfzf-picker.queue.json"), "w") as fh:
            json.dump({"target": "nb:ccfzf-picker", "queue": [{"sessionId": A, "pid": 1}]}, fh)
        with open(os.path.join(d, ".nb:ccfzf-picker.queue.4242.tmp"), "w") as fh:
            json.dump({"target": "nb:ccfzf-picker", "sessionId": A}, fh)
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            assert [c["target"] for c in rows[A]["deploy"]] == ["pc-virt:ccfzf"], (who, rows[A])


def test_the_directory_is_configurable_and_empty_means_default():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        make_live(tmp, A)
        other = os.path.join(tmp, "elsewhere")
        write_claim(other, "pc-virt:ccfzf", A)
        state, by_state, by_dump = both(tmp, {"CCFZF_DEPLOY_DIR": other})
        for who, rows in (("state", state), ("dump/state", by_state), ("dump/dump", by_dump)):
            assert rows[A]["deploy"][0]["target"] == "pc-virt:ccfzf", (who, rows[A])
        # Пустая переменная — умолчание, как у `claude-wt deploy` (`||`).
        write_claim(deploy_dir(tmp), "nb:ccfzf-picker", A)
        state, _, _ = both(tmp, {"CCFZF_DEPLOY_DIR": ""})
        assert [c["target"] for c in state[A]["deploy"]] == ["nb:ccfzf-picker"], state[A]


def test_read_deploy_whitelists_fields():
    with tempfile.TemporaryDirectory() as d:
        write_claim(d, "pc-virt:ccfzf", A, pr=True, branch=["x"], since=5, extra="no")
        write_claim(d, "nb:ccfzf-picker", A, pr=7)
        write_claim(d, "mac:ccfzf-picker", "не uuid")
        got = CC["read_deploy"](d)
        assert got == {A: [
            {"target": "nb:ccfzf-picker", "branch": "feat/x", "pr": 7,
             "since": "2026-12-05T10:00:00.000Z"},
            {"target": "pc-virt:ccfzf", "branch": None, "pr": None, "since": None},
        ]}, got
        assert CC["read_deploy"](os.path.join(d, "нет")) == {}


def test_codex_claim_follows_moved_to_after_clear():
    """codex после /clear: захват под старым id треда, строка окна — под новым."""
    old, new = "019ae000-0000-7000-8000-0000000000c1", "019ae000-0000-7000-8000-0000000001c1"
    with tempfile.TemporaryDirectory() as tmp:
        d, bus = os.path.join(tmp, "deploy"), os.path.join(tmp, "bus")
        os.makedirs(os.path.join(bus, "members"))
        for rec in ({"id": old, "tool": "codex", "movedTo": new}, {"id": new, "tool": "codex"}):
            with open(os.path.join(bus, "members", rec["id"] + ".json"), "w", encoding="utf-8") as fh:
                json.dump(rec, fh)
        write_claim(d, "mac:ccfzf-picker", old, agent="codex")
        write_claim(d, "nb:ccfzf-picker", new, agent="codex")
        write_claim(d, "pc-virt:ccfzf", A)
        got = CC["read_deploy"](d, bus)
        assert sorted(got) == sorted([new, A]), got
        assert [c["target"] for c in got[new]] == ["mac:ccfzf-picker", "nb:ccfzf-picker"]


def test_put_deploy_only_on_live_rows():
    claims = {A: [{"target": "t", "branch": None, "pr": None, "since": None}]}
    rows = [{"id": A, "live": False}, {"id": B, "live": True}]
    CC["put_deploy"](rows, claims)
    assert rows == [{"id": A, "live": False}, {"id": B, "live": True}]
    rows = [{"id": A, "live": True}]
    CC["put_deploy"](rows, claims)
    assert rows[0]["deploy"] == claims[A]


def test_a_claim_changes_the_fingerprint():
    """Пикер опрашивает с --if-changed: метка обязана появиться и уйти сразу."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        make_live(tmp, A)
        path = os.path.join(tmp, "dump.json")
        fp = run_state(tmp, path)["fingerprint"]
        assert run_state(tmp, path, "--if-changed", fp).get("unchanged") is True
        write_claim(deploy_dir(tmp), "pc-virt:ccfzf", A)
        got = run_state(tmp, path, "--if-changed", fp)
        assert not got.get("unchanged") and got["fingerprint"] != fp, got
        os.remove(os.path.join(deploy_dir(tmp), "pc-virt:ccfzf.json"))
        assert run_state(tmp, path, "--if-changed", got["fingerprint"]).get("unchanged") is not True

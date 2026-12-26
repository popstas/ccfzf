"""--state и дамп с живыми codex и agy рядом с Claude - против снимка.

Снимок снят с кода до слияния пар codex/agy: правки таблицы агентов не должны
менять ни одного поля. Заново снять (только под одобренное изменение вывода):
`CCFZF_SNAPSHOT_WRITE=1 pytest tests/test_agent_state_stable.py`.
"""
import json
import os
import pathlib
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_agy_sessions import SID_CLOSED, SID_LIVE, setup_world
from test_codex_sessions import World, complete_ev, started_ev, tokens_ev, v7
from test_state_mode import A, run_dump, run_state

SNAPSHOT = pathlib.Path(__file__).resolve().parent / "fixtures" / "agent_state_snapshot.json"
# Постоянные id и времена: снимок сравнивается целиком.
CODEX = v7(1796500000000, "00000000000a")
CODEX_SPAWN = "aaaaaaaa-1111-4111-8111-111111111111"
AGY_SPAWN = "bbbbbbbb-2222-4222-8222-222222222222"
AT = 1796500100


def child(w, spawn, agent, agent_id):
    os.makedirs(w.children, exist_ok=True)
    with open(os.path.join(w.children, spawn + ".json"), "w", encoding="utf-8") as fh:
        json.dump({"sessionId": spawn, "agent": agent, "agentId": agent_id,
                   "head": "t0", "headId": A, "createdAt": AT}, fh)


def build(w):
    agy = setup_world(
        pathlib.Path(w.tmp) / "agyw",
        rows=[
            {"id": SID_LIVE, "title": "agy-live", "uris": ["file://%s" % w.cwd]},
            {"id": SID_CLOSED, "title": "agy-closed", "uris": ["file://%s" % w.cwd]},
        ],
        live_locks={4242: SID_LIVE},
    )
    state_dir = os.path.join(w.tmp, ".claude", "claude-wt")
    os.makedirs(state_dir, exist_ok=True)
    with open(os.path.join(state_dir, SID_LIVE + ".state.json"), "w", encoding="utf-8") as fh:
        json.dump({"sessionId": SID_LIVE, "source": "agy", "state": "review", "updated": AT,
                   "turnAt": AT - 5, "contextPct": 12}, fh)
    w.journal(CODEX, at=AT * 1000)
    w.member(CODEX, joinedAt=AT * 1000, registeredAt=AT * 1000, updatedAt=AT * 1000)
    w.rollout(CODEX, [started_ev(AT), tokens_ev(), complete_ev(at=AT)], mtime=AT)
    child(w, CODEX_SPAWN, "codex", CODEX)
    child(w, AGY_SPAWN, "agy", SID_LIVE)
    bins = os.path.join(w.tmp, "agyw", "bin")
    return {
        **w.env(),
        "CCFZF_AGY_DIR": str(agy["agy_dir"]),
        "CCFZF_PROC_DIR": os.path.join(w.tmp, "agyw", "proc"),
        "PATH": "%s:%s" % (bins, os.environ.get("PATH", "")),
        "STUB_LOG": os.path.join(w.tmp, "agyw", "stub.log"),
    }


def steady(value, tmp, pids):
    """Убрать то, что меняется от прогона к прогону: пути, pid, возраст,
    отпечаток (в нём pid), zellij (серверы настоящей машины) и follow (только на Linux)."""
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            if k in ("zellij", "follow"):
                continue
            if k in ("generated", "age", "fingerprint"):
                v = "*"
            elif k == "pid" and v in pids:
                v = "<pid>"
            out[k] = steady(v, tmp, pids)
        return out
    if isinstance(value, list):
        return [steady(v, tmp, pids) for v in value]
    if isinstance(value, str):
        return value.replace(tmp, "<tmp>").replace(tmp.replace("/", "-"), "<tmp-dashed>")
    return value


def read(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def test_state_and_dump_match_the_snapshot():
    # Снимок снят с миром внутри /tmp: такие проекты ccfzf скрывает (`in_tmp`), а TMPDIR бывает и в /dev/shm.
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        w = World(tmp)
        try:
            env = build(w)
            state_dump = os.path.join(tmp, "state-dump.json")
            only_dump = os.path.join(tmp, "only-dump.json")
            state = run_state(tmp, state_dump, env_extra=env)
            written = read(state_dump)
            run_dump(tmp, only_dump, env_extra=env)
            pids = {p.pid for p in w.procs}
            got = steady({"state": state, "stateDump": written, "dump": read(only_dump)}, tmp, pids)
        finally:
            w.close()
    # Фикстура обязана нести все три вида строк, иначе снимок ничего не держит.
    rows = {s["id"]: s for s in got["state"]["sessions"]}
    assert rows[CODEX]["vendor"] == "codex" and rows[CODEX]["live"] and rows[CODEX]["headId"] == A
    assert rows[SID_LIVE]["vendor"] == "agy" and rows[SID_LIVE]["live"] and rows[SID_LIVE]["headId"] == A
    assert "vendor" not in rows[A]
    if os.environ.get("CCFZF_SNAPSHOT_WRITE"):
        SNAPSHOT.parent.mkdir(exist_ok=True)
        SNAPSHOT.write_text(json.dumps(got, ensure_ascii=False, indent=1, sort_keys=True) + "\n",
                            encoding="utf-8")
    assert got == json.loads(SNAPSHOT.read_text(encoding="utf-8"))

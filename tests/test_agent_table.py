"""Таблицы агентов python-блока ccfzf и claude-wt-new и их сверка с cli/lib/agents.mjs."""
import ast
import json
import os
import pathlib
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

CC = harness.load()
LIB = pathlib.Path(__file__).resolve().parent.parent / "cli" / "lib"
AGENTS_MJS = LIB / "agents.mjs"
AGY_MJS = LIB / "bus" / "adapters" / "agy.mjs"


def js_table():
    script = (
        "import(%s).then((m) => console.log(JSON.stringify(Object.fromEntries("
        "Object.entries(m.AGENTS).map(([k, v]) => [k, {label: v.label, wire: v.wire, "
        "efforts: v.efforts, liveFrom: v.liveFrom, sandbox: v.sandbox, spawnable: v.spawnable, "
        "refusesClaudeAliases: v.refusesClaudeAliases, suffix: v.modelEffortSuffix !== null}])))))"
        % json.dumps(AGENTS_MJS.as_uri())
    )
    out = subprocess.run(["node", "--input-type=module", "-e", script],
                         capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


def test_records_same_fields():
    agents = CC["AGENTS"]
    assert list(agents) == ["claude", "codex", "agy", "unknown"]
    assert CC["KNOWN_AGENTS"] == ("claude", "codex", "agy")
    fields = set(agents["claude"])
    for key, rec in agents.items():
        assert set(rec) == fields, key
        assert rec["key"] == key


def test_unknown_no_capability():
    rec = CC["AGENTS"]["unknown"]
    for name, value in rec.items():
        if isinstance(value, bool):
            assert value is False, name
    for name in ("label", "vendor", "bus_tool", "heads_cache_key", "edge_prefix"):
        assert rec[name] is None, name
    # Незнакомый vendor не теряет поля агента в дампе.
    assert rec["dump_agent"] == "full"


def test_agent_rec():
    for word in ("", None):
        assert CC["agent_rec"](word) is CC["AGENTS"]["claude"]
    assert CC["agent_rec"]("codex") is CC["AGENTS"]["codex"]
    rec = CC["agent_rec"]("gemini")
    assert (rec["key"], rec["word"]) == ("unknown", "gemini")
    assert "word" not in CC["AGENTS"]["unknown"]


def test_matches_js_table():
    js = js_table()
    agents = CC["AGENTS"]
    assert sorted(agents) == sorted(js)
    for key, rec in agents.items():
        assert rec["label"] == js[key]["label"], key
        assert rec["vendor"] == js[key]["wire"], key


def test_bash_matches_js():
    js = js_table()
    del js["unknown"]
    block = harness.wrapper_table()
    pattern = re.search(r"^agent_known\(\) \{ case \$1 in (.*?)\)", block, re.M)
    assert [w.strip() for w in pattern.group(1).split("|")] == ["''", *js]
    for key, rec in js.items():
        assert harness.table_call("agent_known", key) == (0, ""), key
        assert harness.table_call("agent_label", key) == (0, rec["label"]), key
        assert harness.table_call("agent_efforts", key)[1].split() == rec["efforts"], key
        flags = {"agent_sandbox": rec["sandbox"], "agent_model_strict": rec["refusesClaudeAliases"],
                 "agent_effort_suffix": rec["suffix"], "agent_claude_side": key == "claude"}
        for function, on in flags.items():
            assert harness.table_call(function, key)[0] == (0 if on else 1), (function, key)
        assert harness.table_call("agent_launch", key) == ((0, key) if rec["spawnable"] else (1, "")), key


def test_bash_refuses_unknown_words():
    functions = re.findall(r"^(agent_\w+)\(\)", harness.wrapper_table(), re.M)
    assert len(functions) == 8
    for word in ("unknown", "gemini"):
        for function in functions:
            assert harness.table_call(function, word) == (1, ""), (function, word)


def test_head_check_labels_match_js():
    # Головы на шине: у каждой своя метка, открывают они только детей своего вида.
    found = re.search(r"^LABELS = (\{.*\})$", harness.WRAPPER.read_text(encoding="utf-8"), re.M)
    assert ast.literal_eval(found.group(1)) == {
        k: v["label"] for k, v in js_table().items() if v["liveFrom"] == "bus"}


def js_set(name):
    """Слова `const <name> = new Set([...])` из agy.mjs (наружу набор не отдаётся)."""
    found = re.search(r"^const %s = new Set\(\[(.*?)\]\);" % name, AGY_MJS.read_text(encoding="utf-8"), re.M | re.S)
    assert found, "в agy.mjs нет набора %s" % name
    return set(re.findall(r"'([^']*)'", found.group(1)))


def test_agy_window_rule_lists_match_the_js_adapter():
    # windowKind скопирован в ccfzf: новое слово в одной копии делает `agy <слово>`
    # живым разговором в одном читателе и не живым в другом.
    for py, js in (("AGY_NOT_WINDOW", "NOT_WINDOW"), ("AGY_PRINT_FLAGS", "PRINT_FLAGS"),
                   ("AGY_VALUE_FLAGS", "VALUE_FLAGS")):
        assert set(CC[py]) == js_set(js), (py, js)

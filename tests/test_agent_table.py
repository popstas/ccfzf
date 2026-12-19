"""Таблица агентов python-блока ccfzf и её сверка с cli/lib/agents.mjs."""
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
        "Object.entries(m.AGENTS).map(([k, v]) => [k, {label: v.label, wire: v.wire}])))))"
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

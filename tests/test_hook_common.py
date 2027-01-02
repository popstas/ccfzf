"""Тесты hooks/hook_common.py: head_of с agentId, is_top_autopilot_head, snoozed_now, гейты и журналы."""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
HOOKS = ROOT / "hooks"
sys.path.insert(0, str(HOOKS))

SID_HEAD = "11111111-2222-4333-8444-555555555555"
SID_COORD_SPAWN = "22222222-2222-4333-8444-555555555555"
SID_COORD_AGENT = "33333333-2222-4333-8444-555555555555"
SID_EXEC_SPAWN = "44444444-2222-4333-8444-555555555555"
SID_EXEC_AGENT = "55555555-2222-4333-8444-555555555555"

ASK = "Готово.\n\n**1.** Какой вариант выбрать?\n- a) Первый (рекомендую)\n- b) Второй\n"


def _write_json(path: Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def test_head_of_and_top_autopilot_head_with_agent_id(tmp_path):
    import hook_common

    cdir = tmp_path / "children"
    hdir = tmp_path / "heads"
    # Прямая запись (Claude) и запись вендора с agentId (coord и executor)
    _write_json(cdir / f"{SID_COORD_SPAWN}.json", {
        "sessionId": SID_COORD_SPAWN, "headId": SID_HEAD, "agent": "agy",
        "agentId": SID_COORD_AGENT, "name": "co-parity",
    })
    _write_json(cdir / f"{SID_EXEC_SPAWN}.json", {
        "sessionId": SID_EXEC_SPAWN, "headId": SID_COORD_AGENT, "agent": "codex",
        "agentId": SID_EXEC_AGENT, "name": "exec-1",
    })
    _write_json(hdir / f"{SID_HEAD}.json", {"sessionId": SID_HEAD, "autopilot": True})
    # У координатора тоже может быть метка head с autopilot: true — но он НЕ верхний head!
    _write_json(hdir / f"{SID_COORD_AGENT}.json", {"sessionId": SID_COORD_AGENT, "autopilot": True})

    assert hook_common.head_of(SID_HEAD, cdir) is None
    assert hook_common.head_of(SID_COORD_SPAWN, cdir) == SID_HEAD
    assert hook_common.head_of(SID_COORD_AGENT, cdir) == SID_HEAD
    assert hook_common.head_of(SID_EXEC_AGENT, cdir) == SID_COORD_AGENT

    assert hook_common.is_top_autopilot_head(SID_HEAD, hdir, cdir) is True
    assert hook_common.is_top_autopilot_head(SID_COORD_AGENT, hdir, cdir) is False
    assert hook_common.is_top_autopilot_head(SID_EXEC_AGENT, hdir, cdir) is False


def test_snoozed_now(tmp_path):
    import hook_common

    p = tmp_path / "s.snooze.json"
    now = 1700000500
    assert hook_common.snoozed_now(p, 1700000100, now) is False
    _write_json(p, {"until": now + 600, "at": 1700000100})
    assert hook_common.snoozed_now(p, 1700000100.7, now) is True
    assert hook_common.snoozed_now(p, 1700000200, now) is False
    _write_json(p, {"until": now - 1, "at": 1700000100})
    assert hook_common.snoozed_now(p, 1700000100, now) is False
    _write_json(p, {"until": now + 600, "at": 1700000100, "turnOver": True})
    assert hook_common.snoozed_now(p, 1700000100, now) is False


def test_cli_path_points_to_claude_wt():
    import hook_common

    p = hook_common.cli_path()
    assert p.name == "claude-wt.mjs"
    assert p.is_file()


def test_run_stop_gates_consult_and_turn_key_no_loop(tmp_path, monkeypatch):
    import hook_common

    home = tmp_path / "home"
    state_dir = tmp_path / "state"
    state_dir.mkdir()
    monkeypatch.setenv("HOME", str(home))
    _write_json(home / ".ccfzf" / "heads" / f"{SID_HEAD}.json", {"sessionId": SID_HEAD, "autopilot": True})
    (home / ".ccfzf" / "consult-gate").write_text("on\n", encoding="utf-8")

    # 1-й Stop: consult возвращает block и записывает turn_key
    gate1 = hook_common.run_stop_gates(SID_HEAD, state_dir, ASK, again=False, agent="codex", turn_key="t-1")
    assert gate1 and gate1["decision"] == "block" and "Автопилот" in gate1["reason"]
    saved = json.loads((state_dir / f"{SID_HEAD}.consult.json").read_text())
    assert saved["open"] is True and saved["turn"] == "t-1"

    # 2-й Stop ТОГО ЖЕ хода БЕЗ stop_hook_active (again=False), но с тем же turn_key -> не зацикливается!
    gate2 = hook_common.run_stop_gates(SID_HEAD, state_dir, ASK, again=False, agent="codex", turn_key="t-1")
    assert gate2 is None
    saved2 = json.loads((state_dir / f"{SID_HEAD}.consult.json").read_text())
    assert saved2["open"] is False

    # Координатор по agentId не попадает под consult-gate
    _write_json(home / ".ccfzf" / "heads" / f"{SID_COORD_AGENT}.json", {"sessionId": SID_COORD_AGENT, "autopilot": True})
    _write_json(home / ".ccfzf" / "children" / f"{SID_COORD_SPAWN}.json", {
        "sessionId": SID_COORD_SPAWN, "headId": SID_HEAD, "agent": "agy", "agentId": SID_COORD_AGENT, "name": "co-x",
    })
    assert hook_common.run_stop_gates(SID_COORD_AGENT, state_dir, ASK, again=False, agent="agy") is None


def test_run_prompt_journals_divergence_and_veto(tmp_path, monkeypatch):
    import hook_common

    home = tmp_path / "home"
    state_dir = tmp_path / "state"
    state_dir.mkdir()
    monkeypatch.setenv("HOME", str(home))
    div_log = home / ".ccfzf" / "decisions" / "divergence.jsonl"
    dec_log = home / ".ccfzf" / "decisions" / "decisions.jsonl"
    monkeypatch.setenv("CCFZF_DIVERGENCE_LOG", str(div_log))
    monkeypatch.setenv("CCFZF_DECISIONS_LOG", str(dec_log))

    asked = state_dir / f"{SID_HEAD}.asked.json"
    _write_json(asked, {
        "id": "ask1",
        "questions": [{"n": 1, "text": "Выбор?", "options": {"a": "A", "b": "B"}, "recommended": "a"}],
    })

    # Не-человек не пишет журналы
    hook_common.run_prompt_journals(SID_HEAD, "/tmp/proj", "1b", state_dir=state_dir, asked_path=asked, is_human=False)
    assert not div_log.exists() and asked.exists()

    # Ответ человека пишет divergence (многострочный ответ с сохранением переносов)
    hook_common.run_prompt_journals(SID_HEAD, "/tmp/proj", "1b\n1 - свой комментарий\nвторая строка",
                                    state_dir=state_dir, asked_path=asked, is_human=True)
    assert div_log.exists()
    row = json.loads(div_log.read_text().splitlines()[0])
    assert row["chosen"] == "b" and row["plus"] is True and "вторая строка" in row["comment"]

    # Вето человека пишет decisions.jsonl
    hook_common.run_prompt_journals(SID_HEAD, "/tmp/proj", "Вето K2 не так",
                                    state_dir=state_dir, asked_path=asked, is_human=True)
    assert dec_log.exists()
    vrow = json.loads(dec_log.read_text().splitlines()[0])
    assert vrow["kind"] == "veto" and vrow["of"] == "consultant" and vrow["k"] == 2


def test_run_task_status_auto_why_and_attention_poll(tmp_path, monkeypatch):
    import hook_common

    home = tmp_path / "home"
    state_dir = tmp_path / "state"
    state_dir.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("CLAUDE_WT_STATE_DIR", str(state_dir))
    conf = home / ".config" / "claude-wt-statuses.json"

    # Без atTurnEnd ничего не запускает и возвращает False
    assert hook_common.run_task_status_auto(SID_HEAD, state_dir, "Готово.", 100.5, asked_exists=False, why="") is False
    assert not (state_dir / f"{SID_HEAD}.attention.json").exists()

    _write_json(conf, {"settings": {"atTurnEnd": True}})
    # Подставной node пишет attention.json
    fake_bin = tmp_path / "bin"
    fake_bin.mkdir()
    node = fake_bin / "node"
    node.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "from pathlib import Path\n"
        "body = json.loads(sys.stdin.read())\n"
        "sid = sys.argv[sys.argv.index('--session-id') + 1]\n"
        "sd = Path(os.environ['CLAUDE_WT_STATE_DIR'])\n"
        "(sd / f\"node_called_{body['at']}.json\").write_text(json.dumps(body))\n"
        "if body.get('attention'):\n"
        "    (sd / f'{sid}.attention.json').write_text(json.dumps({'at': body['at'], 'quiet': True}))\n",
        encoding="utf-8",
    )
    node.chmod(0o755)
    monkeypatch.setenv("PATH", f"{fake_bin}:{os.environ.get('PATH', '')}")

    # С why -> сразу пишет attention.json с why, возвращает False
    res_why = hook_common.run_task_status_auto(SID_HEAD, state_dir, "Готово.", 100.5, asked_exists=False, why="code")
    assert res_why is False
    att = json.loads((state_dir / f"{SID_HEAD}.attention.json").read_text())
    assert att == {"at": 100.5, "why": "code"}

    # Без why -> ждёт attention.json и возвращает True при quiet: True и совпадении at (и для строки turnId тоже)
    res_q = hook_common.run_task_status_auto(SID_HEAD, state_dir, "Жду сборку.", "turn-uuid-1", asked_exists=False, why="")
    assert res_q is True
    called = json.loads((state_dir / "node_called_turn-uuid-1.json").read_text())
    assert called["at"] == "turn-uuid-1" and called["attention"] is True

    # Проверка изолированного запуска python3 -I -B
    r = subprocess.run([sys.executable, "-I", "-B", "-c",
                        f"import sys; sys.path.insert(0, {str(HOOKS)!r}); import hook_common; assert hook_common.cli_path().is_file()"],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr

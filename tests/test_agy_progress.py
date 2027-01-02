"""Тесты полного паритета hooks/agy-progress.py: consult, away, journals, askedAt, humanFirst, mailin, task-status."""
import datetime
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
HOOK = ROOT / "hooks" / "agy-progress.py"

SID = "79f7a294-9a12-41cb-8a0c-cdf78582e273"
HEAD_SID = "11111111-2222-4333-8444-555555555555"
COORD_SPAWN = "22222222-2222-4333-8444-555555555555"

ASK = "Проверка готова.\n\n**1.** Какой вариант выбрать?\n- a) Первый (рекомендую)\n- b) Второй\n"
WAKE = "Проверь входящие письма шины."


def _wjson(path: Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def run_agy(payload, env_extra=None):
    env = {k: v for k, v in os.environ.items()
           if not k.startswith("ANTIGRAVITY_") and not k.startswith("CCFZF_")}
    env.update(env_extra or {})
    r = subprocess.run(
        [sys.executable, "-I", "-B", str(HOOK)],
        input=json.dumps(payload, ensure_ascii=False),
        text=True,
        capture_output=True,
        env=env,
    )
    assert r.returncode == 0 and r.stderr == "", (r.returncode, r.stderr)
    return json.loads(r.stdout)


def base_env(tmp_path: Path):
    home = tmp_path / "home"
    state_dir = tmp_path / "state"
    agy_dir = tmp_path / "agy"
    state_dir.mkdir(parents=True, exist_ok=True)
    agy_dir.mkdir(parents=True, exist_ok=True)
    return home, state_dir, {
        "HOME": str(home),
        "CLAUDE_WT_STATE_DIR": str(state_dir),
        "CCFZF_AGY_DIR": str(agy_dir),
    }


def test_consult_gate_continue_and_coord_by_agent_id_skipped(tmp_path):
    home, state_dir, env = base_env(tmp_path)
    _wjson(home / ".ccfzf" / "heads" / f"{SID}.json", {"sessionId": SID, "autopilot": True})
    (home / ".ccfzf" / "consult-gate").write_text("on\n", encoding="utf-8")

    # 1-й Stop: возврат continue, файлы state/asked/answer не пишутся, mailturn сохраняется
    (state_dir / f"{SID}.mailin").write_text("", encoding="utf-8")
    out1 = run_agy({
        "conversationId": SID, "hookEventName": "Stop", "cwd": "/tmp/p",
        "lastAssistantMessage": ASK,
    }, env)
    assert out1.get("decision") == "continue" and "Автопилот" in out1.get("reason", "")
    assert not (state_dir / f"{SID}.state.json").exists()
    assert not (state_dir / f"{SID}.asked.json").exists()
    assert (state_dir / f"{SID}.mailturn").exists() and not (state_dir / f"{SID}.mailin").exists()

    # 2-й Stop с continuationActive=True -> пропускает, пишет state и asked, чистит mailturn
    out2 = run_agy({
        "conversationId": SID, "hookEventName": "Stop", "cwd": "/tmp/p",
        "lastAssistantMessage": ASK, "continuationActive": True,
    }, env)
    assert out2 == {}
    st = json.loads((state_dir / f"{SID}.state.json").read_text())
    assert st["state"] == "review" and st["choices"] is not None
    assert not (state_dir / f"{SID}.mailturn").exists()

    # Координатор (указан в children/<spawn>.json по agentId) не попадает под consult-gate
    coord_id = "33333333-2222-4333-8444-555555555555"
    _wjson(home / ".ccfzf" / "heads" / f"{coord_id}.json", {"sessionId": coord_id, "autopilot": True})
    _wjson(home / ".ccfzf" / "children" / f"{COORD_SPAWN}.json", {
        "sessionId": COORD_SPAWN, "headId": HEAD_SID, "agent": "agy",
        "agentId": coord_id, "name": "co-parity",
    })
    out_coord = run_agy({
        "conversationId": coord_id, "hookEventName": "Stop", "cwd": "/tmp/p",
        "lastAssistantMessage": ASK,
    }, env)
    assert out_coord == {}
    assert (state_dir / f"{coord_id}.state.json").exists()


def test_away_gate_returns_continue_and_logs_agent_agy(tmp_path):
    home, state_dir, env = base_env(tmp_path)
    now = int(time.time())
    # Стас отошёл 45 минут назад, у этой сессии уже есть ответ в divergence.jsonl
    _wjson(home / ".ccfzf" / "windows" / "box.json", {"lastInputAt": now - 45 * 60, "windows": {}})
    div_log = home / ".ccfzf" / "decisions" / "divergence.jsonl"
    div_log.parent.mkdir(parents=True, exist_ok=True)
    ts = datetime.datetime.fromtimestamp(now - 3600).astimezone().isoformat(timespec="seconds")
    div_log.write_text(json.dumps({
        "ts": ts, "session": SID, "askedId": "q0", "n": 1, "askedAt": now - 3660, "chosen": "a", "kind": "match",
    }) + "\n", encoding="utf-8")

    out1 = run_agy({
        "conversationId": SID, "hookEventName": "Stop", "cwd": "/tmp/p",
        "lastAssistantMessage": ASK,
    }, env)
    assert out1.get("decision") == "continue" and "Стас ответит не скоро" in out1.get("reason", "")
    assert not (state_dir / f"{SID}.state.json").exists()
    hints = [json.loads(l) for l in (home / ".ccfzf" / "stats" / "hints.jsonl").read_text().splitlines()]
    assert hints[-1]["agent"] == "agy" and hints[-1]["level"] == "gone"

    # Повторный Stop с continuationActive=True проходит
    out2 = run_agy({
        "conversationId": SID, "hookEventName": "Stop", "cwd": "/tmp/p",
        "lastAssistantMessage": ASK, "continuationActive": True,
    }, env)
    assert out2 == {}
    assert (state_dir / f"{SID}.state.json").exists()


def test_prompt_journals_raw_multiline_divergence_and_veto_and_human_first(tmp_path):
    home, state_dir, env = base_env(tmp_path)
    # SessionStart -> askedAt: 0, humanFirst: False
    run_agy({"conversationId": SID, "hookEventName": "SessionStart", "cwd": "/tmp/p"}, env)
    st0 = json.loads((state_dir / f"{SID}.state.json").read_text())
    assert st0["askedAt"] == 0 and st0["humanFirst"] is False

    # 1-й промпт человека -> humanFirst: True
    run_agy({
        "conversationId": SID, "hookEventName": "PreInvocation", "invocationNum": 0,
        "cwd": "/tmp/p", "lastUserInput": "Начни задачу",
    }, env)
    st1 = json.loads((state_dir / f"{SID}.state.json").read_text())
    assert st1["humanFirst"] is True and st1["humanAt"] > 0

    # Stop с вопросом -> askedAt > 0 и asked.json создан
    run_agy({
        "conversationId": SID, "hookEventName": "Stop", "cwd": "/tmp/p",
        "lastAssistantMessage": ASK,
    }, env)
    st_ask = json.loads((state_dir / f"{SID}.state.json").read_text())
    assert st_ask["askedAt"] > 0 and (state_dir / f"{SID}.asked.json").exists()

    # Пробуждение шины (WAKE_TRIGGER) не пишет divergence и не трогает asked.json и askedAt
    run_agy({
        "conversationId": SID, "hookEventName": "PreInvocation", "invocationNum": 0,
        "cwd": "/tmp/p", "lastUserInput": WAKE,
    }, env)
    assert (state_dir / f"{SID}.asked.json").exists()
    assert not (home / ".ccfzf" / "decisions" / "divergence.jsonl").exists()

    # Stop на ходе шины без новых вопросов -> carry: askedAt сохранён прежним (не обновлён)
    prev_asked_at = st_ask["askedAt"] - 50
    st_bus = json.loads((state_dir / f"{SID}.state.json").read_text())
    st_bus["askedAt"] = prev_asked_at
    (state_dir / f"{SID}.state.json").write_text(json.dumps(st_bus))
    run_agy({
        "conversationId": SID, "hookEventName": "Stop", "cwd": "/tmp/p",
        "lastAssistantMessage": "Принял отчёт, жду ваших ответов выше.",
    }, env)
    st_carry = json.loads((state_dir / f"{SID}.state.json").read_text())
    assert st_carry["askedAt"] == prev_asked_at and st_carry["choices"] is not None

    # 2-й промпт человека: многострочный ответ `1b\n1 - пояснение\nвторая строка` -> humanFirst: False, divergence записан до удаления asked.json
    long_reply = "1b\n1 - " + ("подробное пояснение " * 15) + "\nвторая строка"
    run_agy({
        "conversationId": SID, "hookEventName": "PreInvocation", "invocationNum": 0,
        "cwd": "/tmp/p", "lastUserInput": long_reply,
    }, env)
    st2 = json.loads((state_dir / f"{SID}.state.json").read_text())
    assert st2["humanFirst"] is False
    assert not (state_dir / f"{SID}.asked.json").exists()
    div_rows = [json.loads(l) for l in (home / ".ccfzf" / "decisions" / "divergence.jsonl").read_text().splitlines()]
    assert len(div_rows) == 1
    assert div_rows[0]["chosen"] == "b" and div_rows[0]["plus"] is True
    assert "вторая строка" in div_rows[0]["comment"]

    # Вето человека
    run_agy({
        "conversationId": SID, "hookEventName": "PreInvocation", "invocationNum": 0,
        "cwd": "/tmp/p", "lastUserInput": "вето 0007 не согласен",
    }, env)
    dec_rows = [json.loads(l) for l in (home / ".ccfzf" / "decisions" / "decisions.jsonl").read_text().splitlines()]
    assert len(dec_rows) == 1 and dec_rows[0]["kind"] == "veto" and dec_rows[0]["adr"] == "0007"


def test_mailin_loud_beats_external_wait_and_jev_attention_quiet(tmp_path):
    home, state_dir, env = base_env(tmp_path)
    _wjson(home / ".config" / "claude-wt-statuses.json", {"settings": {"atTurnEnd": True}})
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
        "if body.get('attention'):\n"
        "    (sd / f'{sid}.attention.json').write_text(json.dumps({'at': body['at'], 'quiet': True}))\n",
        encoding="utf-8",
    )
    node.chmod(0o755)
    env["PATH"] = f"{fake_bin}:{os.environ.get('PATH', '')}"

    # 1) Обычный ход без wait/code/question -> Jev возвращает quiet: True -> ход становится тихим
    run_agy({"conversationId": SID, "hookEventName": "PreInvocation", "invocationNum": 0,
             "cwd": "/tmp/p", "lastUserInput": "Проверь сборку"}, env)
    run_agy({"conversationId": SID, "hookEventName": "Stop", "cwd": "/tmp/p",
             "lastAssistantMessage": "Жду окончания сборки."}, env)
    st_jev = json.loads((state_dir / f"{SID}.state.json").read_text())
    assert st_jev["quiet"] is True and st_jev["loudAt"] == 0

    # 2) Ответ с блоком кода -> why="code" в attention.json, Jev не спрашивается, ход громкий
    run_agy({"conversationId": SID, "hookEventName": "PreInvocation", "invocationNum": 0,
             "cwd": "/tmp/p", "lastUserInput": "Покажи патч"}, env)
    run_agy({"conversationId": SID, "hookEventName": "Stop", "cwd": "/tmp/p",
             "lastAssistantMessage": "Вот патч:\n```sh\necho hi\n```"}, env)
    st_code = json.loads((state_dir / f"{SID}.state.json").read_text())
    assert st_code["quiet"] is False and st_code["loudAt"] > 0
    att_code = json.loads((state_dir / f"{SID}.attention.json").read_text())
    assert att_code["why"] == "code"

    # 3) mailin бьёт external wait И не даёт Jev сделать ход тихим
    run_agy({"conversationId": SID, "hookEventName": "PreInvocation", "invocationNum": 0,
             "cwd": "/tmp/p", "lastUserInput": WAKE}, env)
    _wjson(state_dir / f"{SID}.wait.json", {"sessionId": SID, "kind": "external", "ask": "жду", "setAt": int(time.time())})
    (state_dir / f"{SID}.mailin").write_text("", encoding="utf-8")
    run_agy({"conversationId": SID, "hookEventName": "Stop", "cwd": "/tmp/p",
             "lastAssistantMessage": "Получил внешнее письмо, ответил."}, env)
    st_mail = json.loads((state_dir / f"{SID}.state.json").read_text())
    assert st_mail["quiet"] is False and st_mail["loudAt"] == st_mail["updated"]
    assert not (state_dir / f"{SID}.mailin").exists() and not (state_dir / f"{SID}.mailturn").exists()


def test_plan_mode_prefix_is_not_part_of_the_prompt(tmp_path):
    """agy с `agentMode: plan` приписывает `/plan ` к каждому вводу, включая пробуждение шины."""
    home, state_dir, env = base_env(tmp_path)

    def prompt(text):
        run_agy({
            "conversationId": SID, "hookEventName": "PreInvocation", "invocationNum": 0,
            "cwd": "/tmp/p", "lastUserInput": text,
        }, env)
        return json.loads((state_dir / f"{SID}.state.json").read_text())

    def stop():
        run_agy({"conversationId": SID, "hookEventName": "Stop", "cwd": "/tmp/p",
                 "lastAssistantMessage": ASK}, env)

    prompt("/plan Начни задачу")
    stop()

    st = prompt("/plan " + WAKE)
    assert st["turnFrom"] == "bus"
    assert (state_dir / f"{SID}.asked.json").exists()
    stop()

    st = prompt("/plan 1a")
    assert st["turnFrom"] == "human" and st["prompt"] == "1a"
    div_rows = (home / ".ccfzf" / "decisions" / "divergence.jsonl").read_text().splitlines()
    assert [json.loads(r)["chosen"] for r in div_rows] == ["a"]

    prompt("/plan вето 0007 не согласен")
    dec_rows = (home / ".ccfzf" / "decisions" / "decisions.jsonl").read_text().splitlines()
    assert [json.loads(r)["kind"] for r in dec_rows] == ["veto"]

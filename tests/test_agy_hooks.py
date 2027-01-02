"""Тесты хуков agy: agy_common, agy-progress.py и agy-title.py."""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOOKS = ROOT / "hooks"
sys.path.insert(0, str(HOOKS))

SID = "79f7a294-9a12-41cb-8a0c-cdf78582e273"
SUB_SID = "11111111-2222-4333-8444-555555555555"


def make_agy_dir(tmp: Path, rows=(), pbtxt=None):
    agy = tmp / "agy"
    (agy / "annotations").mkdir(parents=True)
    (agy / "brain").mkdir(parents=True)
    db = agy / "conversation_summaries.db"
    conn = sqlite3.connect(db)
    conn.execute(
        "CREATE TABLE conversation_summaries ("
        "conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', "
        "preview TEXT NOT NULL DEFAULT '', step_count INTEGER NOT NULL DEFAULT 0, "
        "last_modified_time DATETIME NOT NULL, workspace_uris TEXT NOT NULL, "
        "status TEXT NOT NULL DEFAULT '', parent_conversation_id TEXT NOT NULL DEFAULT '')"
    )
    for r in rows:
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                r["id"], r.get("title", ""), r.get("preview", ""), r.get("steps", 1),
                r.get("mtime", "2026-12-13 16:00:00+00:00"),
                json.dumps(r.get("uris", ["file:///home/user/proj"])),
                r.get("status", "CASCADE_RUN_STATUS_IDLE"),
                r.get("parent", ""),
            ),
        )
    conn.commit()
    conn.close()
    for sid, content in (pbtxt or {}).items():
        (agy / "annotations" / f"{sid}.pbtxt").write_text(content, encoding="utf-8")
    return agy


def run_hook(script: str, payload, env_extra=None):
    env = {k: v for k, v in os.environ.items()
           if not k.startswith("ANTIGRAVITY_") and not k.startswith("CCFZF_AGY")}
    env.update(env_extra or {})
    if "HOME" not in (env_extra or {}) and env.get("CLAUDE_WT_STATE_DIR"):
        env["HOME"] = str(Path(env["CLAUDE_WT_STATE_DIR"]).parent / "_home")
    raw = payload if isinstance(payload, str) else json.dumps(payload)
    return subprocess.run(
        [sys.executable, str(HOOKS / script)],
        input=raw, text=True, capture_output=True, env=env,
    )


def test_parse_pbtxt_title_and_resolve_title_priority():
    import agy_common

    assert agy_common.parse_pbtxt_title('title:"agy-adopt"\n') == "agy-adopt"
    assert agy_common.parse_pbtxt_title('title:"fix \\"quoted\\"\\x07"\n') == 'fix "quoted"'
    assert agy_common.parse_pbtxt_title("plan_execute:true") == ""

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        agy = make_agy_dir(
            tmp,
            rows=[
                {"id": SID, "title": "db-title"},
                {"id": SUB_SID, "title": ""},
            ],
            pbtxt={SID: 'title:"pbtxt-title"\n', SUB_SID: "plan_execute:true"},
        )
        # pbtxt главнее БД и payload
        assert agy_common.resolve_title(SID, "/home/u/proj", agy, payload_title="payload-title") == "pbtxt-title"
        # без title в pbtxt берётся payload_title, затем БД, затем fallback_name, затем <dir>
        assert agy_common.resolve_title(SUB_SID, "/home/u/proj", agy, payload_title="from-payload") == "from-payload"
        assert agy_common.resolve_title(SID, "/home/u/proj", tmp / "missing", fallback_name="env-name") == "env-name"
        assert agy_common.resolve_title(SUB_SID, "/home/u/my-proj", agy) == "my-proj"
        # только БД (pbtxt отсутствует)
        agy_db_only = make_agy_dir(tmp / "d2", rows=[{"id": SID, "title": "db-only"}])
        assert agy_common.resolve_title(SID, "/home/u/proj", agy_db_only) == "db-only"


def test_agy_progress_lifecycle_and_transcript_summary():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        agy = make_agy_dir(tmp)
        tr = tmp / "transcript.jsonl"
        tr.write_text(
            "\n".join([
                json.dumps({"step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT",
                            "content": "Сделай задачу"}),
                json.dumps({"step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE",
                            "model": "gemini-4-neon-high", "input_tokens": 10000,
                            "cache_read_tokens": 200000, "output_tokens": 500,
                            "content": "\n\nГотово: всё собрано и проверено.\nВторая строка."}),
                json.dumps({"step_index": 2, "source": "MODEL", "type": "GENERIC",
                            "content": "Created At: 2026-12-13T17:40:00+01:00\nCommand exited with code 0."}),
            ]) + "\n",
            encoding="utf-8",
        )
        env = {"CLAUDE_WT_STATE_DIR": str(state_dir), "CCFZF_AGY_DIR": str(agy)}
        base = {
            "conversationId": SID, "cwd": "/home/u/proj",
            "transcriptPath": str(tr), "modelName": "gemini-4-neon-high",
            "lastUserInput": "Сделай задачу",
        }

        # SessionStart -> idle + fresh
        r = run_hook("agy-progress.py", {**base, "hookEventName": "SessionStart"}, env)
        assert r.returncode == 0 and r.stdout.strip() == "{}"
        st = json.loads((state_dir / f"{SID}.state.json").read_text())
        assert st["state"] == "idle" and st["fresh"] is True and st["source"] == "agy"

        # PreInvocation (invocationNum 0) -> active, turnAt и prompt поставлены
        r = run_hook("agy-progress.py", {**base, "hookEventName": "PreInvocation", "invocationNum": 0}, env)
        assert r.returncode == 0 and r.stdout.strip() == "{}"
        st0 = json.loads((state_dir / f"{SID}.state.json").read_text())
        assert st0["state"] == "active" and st0["fresh"] is False
        assert st0["prompt"] == "Сделай задачу" and st0["turnAt"] > 0 and st0["summary"] == ""

        # PreInvocation (invocationNum 2) -> сохраняет прежние turnAt и prompt
        r = run_hook("agy-progress.py", {**base, "hookEventName": "PreInvocation",
                                         "invocationNum": 2, "lastUserInput": ""}, env)
        assert r.returncode == 0
        st2 = json.loads((state_dir / f"{SID}.state.json").read_text())
        assert st2["turnAt"] == st0["turnAt"] and st2["prompt"] == "Сделай задачу"

        # PreToolUse сбрасывает question
        st2["question"] = "Разрешить?"
        (state_dir / f"{SID}.state.json").write_text(json.dumps(st2))
        r = run_hook("agy-progress.py", {**base, "hookEventName": "PreToolUse"}, env)
        assert r.returncode == 0
        st3 = json.loads((state_dir / f"{SID}.state.json").read_text())
        assert st3["state"] == "active" and st3["question"] == ""

        # Stop -> review, summary из транскрипта, contextPct из токенов (210500 / 1048576 ≈ 20%)
        r = run_hook("agy-progress.py", {**base, "hookEventName": "Stop", "terminationReason": "NO_TOOL_CALL"}, env)
        assert r.returncode == 0 and r.stdout.strip() == "{}"
        st4 = json.loads((state_dir / f"{SID}.state.json").read_text())
        assert st4["state"] == "review"
        assert st4["summary"] == "Готово: всё собрано и проверено."
        assert st4["lastSummary"] == st4["summary"]
        assert st4["loudAt"] == st4["updated"]
        assert st4["apiError"] is False
        assert 19 <= st4["contextPct"] <= 21

        # Stop с ERROR -> apiError: true
        r = run_hook("agy-progress.py", {**base, "hookEventName": "Stop", "terminationReason": "ERROR"}, env)
        assert r.returncode == 0
        st5 = json.loads((state_dir / f"{SID}.state.json").read_text())
        assert st5["apiError"] is True


def test_agy_progress_ignores_subagents_and_fails_open():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        agy = make_agy_dir(tmp, rows=[{"id": SUB_SID, "parent": SID}])
        env = {
            "CLAUDE_WT_STATE_DIR": str(state_dir),
            "CCFZF_AGY_DIR": str(agy),
            "ANTIGRAVITY_ROOT_CONVERSATION_ID": SID,
            "ANTIGRAVITY_CONVERSATION_ID": SUB_SID,
        }
        r = run_hook("agy-progress.py", {"conversationId": SUB_SID, "hookEventName": "Stop", "cwd": "/home/u/p"}, env)
        assert r.returncode == 0 and r.stdout.strip() == "{}"
        assert not (state_dir / f"{SUB_SID}.state.json").exists()

        # Битый JSON на stdin не роняет хук
        r_bad = run_hook("agy-progress.py", "{not json", env)
        assert r_bad.returncode == 0 and r_bad.stdout.strip() == "{}"


def test_agy_title_outputs_clean_title_writes_status_and_syncs_question():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        state_dir.mkdir()
        agy = make_agy_dir(tmp, pbtxt={SID: 'title:"agy-adopt"\n'})
        env = {"CLAUDE_WT_STATE_DIR": str(state_dir), "CCFZF_AGY_DIR": str(agy)}

        # Сначала есть активное состояние от хука
        (state_dir / f"{SID}.state.json").write_text(json.dumps({
            "sessionId": SID, "state": "active", "source": "agy", "updated": 100,
        }))

        # tool_confirmation_pending: true -> question + запись status.json
        payload = {
            "conversation_id": SID,
            "conversation_title": "Ignored By Pbtxt",
            "cwd": "/home/u/proj",
            "agent_state": "waiting",
            "tool_confirmation_pending": True,
            "model": {"id": "Gemini 4 Neon (High)"},
            "context_window": {"used_percentage": 24.6, "context_window_size": 1048576},
        }
        r = run_hook("agy-title.py", payload, env)
        assert r.returncode == 0
        assert r.stdout.strip() == "agy-adopt"
        st = json.loads((state_dir / f"{SID}.state.json").read_text())
        assert st["state"] == "question" and st["turnAsked"] is True
        status = json.loads((state_dir / f"{SID}.status.json").read_text())
        assert status["contextPct"] == 25 and status["model"] == "Gemini 4 Neon (High)" and status["costUsd"] == 0

        # tool_confirmation_pending: false при running -> возврат в active
        payload["tool_confirmation_pending"] = False
        payload["agent_state"] = "working"
        r2 = run_hook("agy-title.py", payload, env)
        assert r2.returncode == 0 and r2.stdout.strip() == "agy-adopt"
        st2 = json.loads((state_dir / f"{SID}.state.json").read_text())
        assert st2["state"] == "active"

        # Свежая сессия без conversation_id -> берёт CCFZF_AGY_NAME или <dir>
        r3 = run_hook("agy-title.py", {"conversation_id": "", "cwd": "/home/u/vault"},
                      {**env, "CCFZF_AGY_NAME": "vault-custom"})
        assert r3.returncode == 0 and r3.stdout.strip() == "vault-custom"
        r4 = run_hook("agy-title.py", {"conversation_id": "", "cwd": "/home/u/vault"}, env)
        assert r4.returncode == 0 and r4.stdout.strip() == "vault"


def test_agy_progress_wait_external_quiet_stop_and_prompt_clear():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        state_dir.mkdir()
        agy = make_agy_dir(tmp)
        env = {"CLAUDE_WT_STATE_DIR": str(state_dir), "CCFZF_AGY_DIR": str(agy)}
        base = {"conversationId": SID, "cwd": "/home/u/proj"}

        # Предыдущее состояние с известным loudAt и объявленное external-ожидание.
        (state_dir / f"{SID}.state.json").write_text(json.dumps({
            "sessionId": SID, "source": "agy", "state": "active", "loudAt": 12345, "updated": 12345,
        }))
        wait_path = state_dir / f"{SID}.wait.json"
        wait_path.write_text(json.dumps({
            "sessionId": SID, "kind": "external", "ask": "жду ребёнка", "setAt": 12346,
        }))

        # 1. Stop при kind == "external" -> quiet: True, loudAt сохранён (не сдвинут!).
        r_stop = run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env)
        assert r_stop.returncode == 0
        st = json.loads((state_dir / f"{SID}.state.json").read_text())
        assert st["state"] == "review"
        assert st["quiet"] is True
        assert st["loudAt"] == 12345

        # 2. PreInvocation с триггером побудки шины НЕ удаляет wait.json!
        r_wake = run_hook(
            "agy-progress.py",
            {**base, "hookEventName": "PreInvocation", "invocationNum": 0,
             "lastUserInput": "Проверь входящие письма шины."},
            env,
        )
        assert r_wake.returncode == 0
        assert wait_path.exists()

        # 3. PreInvocation с обычным промптом человека удаляет wait.json.
        r_human = run_hook(
            "agy-progress.py",
            {**base, "hookEventName": "PreInvocation", "invocationNum": 0,
             "lastUserInput": "Расскажи статус"},
            env,
        )
        assert r_human.returncode == 0
        assert not wait_path.exists()

        # 4. Stop после снятия wait.json -> quiet: False, loudAt обновлён.
        r_stop2 = run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env)
        assert r_stop2.returncode == 0
        st2 = json.loads((state_dir / f"{SID}.state.json").read_text())
        assert st2["quiet"] is False
        assert st2["loudAt"] == st2["updated"] and st2["loudAt"] > 12345


USAGE = {"input_tokens": 3057, "cache_read_input_tokens": 236357,
         "cache_creation_input_tokens": 0, "output_tokens": 3247}


def test_agy_title_writes_context_tokens_and_keeps_them_on_the_start_frame():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        state_dir.mkdir()
        agy = make_agy_dir(tmp)
        env = {"CLAUDE_WT_STATE_DIR": str(state_dir), "CCFZF_AGY_DIR": str(agy)}
        status_path = state_dir / f"{SID}.status.json"
        frame = {"conversation_id": SID, "cwd": "/home/u/proj", "model": {"id": "m"},
                 "context_window": {"context_window_size": 1048576, "used_percentage": 52.1,
                                    "current_usage": USAGE, "total_output_tokens": 999999}}
        assert run_hook("agy-title.py", frame, env).returncode == 0
        st = json.loads(status_path.read_text())
        # total_output_tokens накопительный - в токены контекста не входит
        assert st["contextTokens"] == 242661 and st["compactPct"] == 52 and st["contextPct"] == 52, st
        # стартовый кадр: current_usage null, used_percentage 0 - прошлое не затирается
        frame["context_window"] = {"context_window_size": 1048576, "used_percentage": 0,
                                   "current_usage": None}
        assert run_hook("agy-title.py", frame, env).returncode == 0
        st = json.loads(status_path.read_text())
        assert st["contextTokens"] == 242661 and st["compactPct"] == 52, st
        # мусор вместо чисел читается как «нет»
        frame["context_window"] = {"used_percentage": "x", "current_usage": {"input_tokens": "5", "output_tokens": -1}}
        assert run_hook("agy-title.py", frame, env).returncode == 0
        st = json.loads(status_path.read_text())
        assert st["contextTokens"] == 242661 and st["compactPct"] == 52, st


def test_agy_progress_carries_tokens_from_status_or_transcript():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        state_dir.mkdir()
        agy = make_agy_dir(tmp)
        tr = tmp / "transcript.jsonl"
        tr.write_text(json.dumps({"type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high",
                                  "input_tokens": 10000, "cache_read_tokens": 200000,
                                  "output_tokens": 500, "content": "Готово"}) + "\n", encoding="utf-8")
        env = {"CLAUDE_WT_STATE_DIR": str(state_dir), "CCFZF_AGY_DIR": str(agy)}
        base = {"conversationId": SID, "cwd": "/home/u/proj", "transcriptPath": str(tr),
                "hookEventName": "Stop", "terminationReason": "NO_TOOL_CALL"}
        state_path = state_dir / f"{SID}.state.json"
        # status.json нет: токены из транскрипта, доли до автокомпакта нет
        assert run_hook("agy-progress.py", base, env).returncode == 0
        st = json.loads(state_path.read_text())
        assert st["contextTokens"] == 210500 and st["compactPct"] == 0, st
        # status.json есть: берутся его числа, и они переживают следующее событие
        (state_dir / f"{SID}.status.json").write_text(json.dumps(
            {"contextPct": 30, "contextTokens": 242661, "compactPct": 52, "model": "m", "updated": 1}))
        assert run_hook("agy-progress.py", {**base, "hookEventName": "PreToolUse"}, env).returncode == 0
        st = json.loads(state_path.read_text())
        assert st["contextTokens"] == 242661 and st["compactPct"] == 52, st


CHOICES_REPLY = (
    "Сделал разбор задачи и подготовил два варианта дальнейшего шага.\n\n"
    "1. Какой вариант внедрения выбираем?\n"
    "a) Быстрый вариант с минимальными правками (рекомендую)\n"
    "b) Полный рефакторинг модуля\n\n"
    "2. Нужен ли отдельный прогон на стенде?\n"
    "a) Да, сразу проверить на стенде\n"
    "b) Нет, хватит автотестов\n"
)


def test_agy_progress_stop_extracts_choices_asked_and_answer():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        agy = make_agy_dir(tmp)
        tr = tmp / "transcript.jsonl"
        tr.write_text(
            "\n".join([
                json.dumps({"step_index": 0, "type": "USER_INPUT", "content": "Сделай план"}),
                json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "content": CHOICES_REPLY}),
            ]) + "\n",
            encoding="utf-8",
        )
        env = {"CLAUDE_WT_STATE_DIR": str(state_dir), "CCFZF_AGY_DIR": str(agy)}
        base = {"conversationId": SID, "cwd": "/home/u/proj", "transcriptPath": str(tr)}

        assert run_hook("agy-progress.py", {**base, "hookEventName": "PreInvocation", "invocationNum": 0,
                                            "lastUserInput": "Сделай план"}, env).returncode == 0
        assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop",
                                            "terminationReason": "NO_TOOL_CALL"}, env).returncode == 0

        st = json.loads((state_dir / f"{SID}.state.json").read_text(encoding="utf-8"))
        assert st["state"] == "review"
        assert st["freeQuestion"] is False
        assert isinstance(st.get("turnId"), str) and len(st["turnId"]) == 32
        assert isinstance(st.get("choices"), dict)
        assert st["choices"]["id"] == st["turnId"]
        assert st["choices"]["questions"] == [
            {"n": 1, "options": ["a", "b"]},
            {"n": 2, "options": ["a", "b"]},
        ]

        asked_path = state_dir / f"{SID}.asked.json"
        answer_path = state_dir / f"{SID}.answer.json"
        assert asked_path.is_file()
        assert answer_path.is_file()

        asked = json.loads(asked_path.read_text(encoding="utf-8"))
        assert asked["source"] == "agy"
        assert asked["id"] == st["turnId"]
        assert asked["turnId"] == st["turnId"]
        assert asked["questions"][0]["recommended"] == "a"
        assert "подготовил два варианта" in asked.get("message", "")
        assert "Быстрый вариант" not in asked.get("message", "")

        ans = json.loads(answer_path.read_text(encoding="utf-8"))
        assert ans["source"] == "agy"
        assert ans["turnId"] == st["turnId"]
        assert ans["at"] >= st["turnAt"]
        assert "Полный рефакторинг модуля" in ans["text"]

        # Промпт человека на PreInvocation очищает choices, turnId, asked.json и answer.json.
        assert run_hook("agy-progress.py", {**base, "hookEventName": "PreInvocation", "invocationNum": 0,
                                            "lastUserInput": "1a 2a"}, env).returncode == 0
        st2 = json.loads((state_dir / f"{SID}.state.json").read_text(encoding="utf-8"))
        assert st2["choices"] is None
        assert st2["freeQuestion"] is False
        assert st2.get("turnId", "") == ""
        assert not asked_path.exists()
        assert not answer_path.exists()


def test_agy_progress_stop_free_question_plain_answer_and_session_start_clear():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        state_dir.mkdir()
        agy = make_agy_dir(tmp)
        tr = tmp / "transcript.jsonl"
        env = {"CLAUDE_WT_STATE_DIR": str(state_dir), "CCFZF_AGY_DIR": str(agy)}
        base = {"conversationId": SID, "cwd": "/home/u/proj", "transcriptPath": str(tr)}

        # Старый asked.json от прошлого хода должен удалиться при свободном вопросе.
        asked_path = state_dir / f"{SID}.asked.json"
        answer_path = state_dir / f"{SID}.answer.json"
        asked_path.write_text(json.dumps({"id": "old", "source": "agy", "questions": []}), encoding="utf-8")

        tr.write_text(
            "\n".join([
                json.dumps({"step_index": 0, "type": "USER_INPUT", "content": "Проверь ветку"}),
                json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE",
                            "content": "Все тесты зелёные.\n\nВыкатываем ветку на nb сейчас?"}),
            ]) + "\n",
            encoding="utf-8",
        )
        assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env).returncode == 0
        st = json.loads((state_dir / f"{SID}.state.json").read_text(encoding="utf-8"))
        assert st["choices"] is None
        assert st["freeQuestion"] is True
        assert isinstance(st.get("turnId"), str) and len(st["turnId"]) == 32
        assert not asked_path.exists()
        ans = json.loads(answer_path.read_text(encoding="utf-8"))
        assert ans["source"] == "agy" and ans["turnId"] == st["turnId"]
        assert "Выкатываем ветку на nb сейчас?" in ans["text"]

        # Обычный ответ без вопросов -> freeQuestion: false, новый turnId и обновлённый answer.json.
        tr.write_text(
            "\n".join([
                json.dumps({"step_index": 2, "type": "USER_INPUT", "content": "да"}),
                json.dumps({"step_index": 3, "type": "PLANNER_RESPONSE",
                            "content": "Готово, ветка выкачена и проверена."}),
            ]) + "\n",
            encoding="utf-8",
        )
        assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env).returncode == 0
        st2 = json.loads((state_dir / f"{SID}.state.json").read_text(encoding="utf-8"))
        assert st2["choices"] is None
        assert st2["freeQuestion"] is False
        assert st2["turnId"] != st["turnId"]
        ans2 = json.loads(answer_path.read_text(encoding="utf-8"))
        assert ans2["turnId"] == st2["turnId"]
        assert ans2["text"] == "Готово, ветка выкачена и проверена."

        # SessionStart очищает всё.
        assert run_hook("agy-progress.py", {**base, "hookEventName": "SessionStart"}, env).returncode == 0
        st3 = json.loads((state_dir / f"{SID}.state.json").read_text(encoding="utf-8"))
        assert st3["choices"] is None and st3["freeQuestion"] is False and st3.get("turnId", "") == ""
        assert not answer_path.exists()


def test_agy_progress_reads_truncated_content_from_transcript_full():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        agy = make_agy_dir(tmp)
        tr = tmp / "transcript.jsonl"
        tr_full = tmp / "transcript_full.jsonl"
        tr.write_text(
            "\n".join([
                json.dumps({"step_index": 4, "type": "USER_INPUT", "content": "Разбери"}),
                json.dumps({
                    "step_index": 5, "type": "PLANNER_RESPONSE",
                    "content": "Сделал разбор задачи... [truncated]",
                    "truncated_fields": ["content"],
                }),
            ]) + "\n",
            encoding="utf-8",
        )
        tr_full.write_text(
            "\n".join([
                json.dumps({"step_index": 4, "type": "USER_INPUT", "content": "Разбери"}),
                json.dumps({"step_index": 5, "type": "PLANNER_RESPONSE", "content": CHOICES_REPLY}),
            ]) + "\n",
            encoding="utf-8",
        )
        env = {"CLAUDE_WT_STATE_DIR": str(state_dir), "CCFZF_AGY_DIR": str(agy)}
        base = {"conversationId": SID, "cwd": "/home/u/proj", "transcriptPath": str(tr)}

        assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env).returncode == 0
        st = json.loads((state_dir / f"{SID}.state.json").read_text(encoding="utf-8"))
        assert st["choices"] is not None
        assert len(st["choices"]["questions"]) == 2
        ans = json.loads((state_dir / f"{SID}.answer.json").read_text(encoding="utf-8"))
        assert "Полный рефакторинг модуля" in ans["text"]


def test_agy_progress_user_input_boundary_and_error_stop_do_not_leak_old_choices():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        state_dir.mkdir()
        agy = make_agy_dir(tmp)
        tr = tmp / "transcript.jsonl"
        # Старый ход с вопросами, затем новый USER_INPUT без PLANNER_RESPONSE (обрыв/ошибка).
        tr.write_text(
            "\n".join([
                json.dumps({"step_index": 0, "type": "USER_INPUT", "content": "Первый ход"}),
                json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "content": CHOICES_REPLY,
                            "model": "gemini-4-neon-high", "input_tokens": 100000}),
                json.dumps({"step_index": 2, "type": "USER_INPUT", "content": "Второй ход"}),
                json.dumps({"step_index": 3, "type": "GENERIC", "content": "Error"}),
            ]) + "\n",
            encoding="utf-8",
        )
        asked_path = state_dir / f"{SID}.asked.json"
        answer_path = state_dir / f"{SID}.answer.json"
        asked_path.write_text(json.dumps({"id": "old", "source": "agy", "questions": []}), encoding="utf-8")
        answer_path.write_text(json.dumps({"text": "old", "at": 1, "source": "agy"}), encoding="utf-8")

        env = {"CLAUDE_WT_STATE_DIR": str(state_dir), "CCFZF_AGY_DIR": str(agy)}
        base = {"conversationId": SID, "cwd": "/home/u/proj", "transcriptPath": str(tr)}

        assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop",
                                            "terminationReason": "ERROR"}, env).returncode == 0
        st = json.loads((state_dir / f"{SID}.state.json").read_text(encoding="utf-8"))
        assert st["apiError"] is True
        assert st["choices"] is None
        assert st["freeQuestion"] is False
        assert st.get("turnId", "") == ""
        assert st["model"] == "gemini-4-neon-high"
        assert not asked_path.exists()
        assert not answer_path.exists()


def test_agy_progress_bus_turn_carry_and_quiet_external_clear():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        agy = make_agy_dir(tmp)
        tr = tmp / "transcript.jsonl"
        env = {"CLAUDE_WT_STATE_DIR": str(state_dir), "CCFZF_AGY_DIR": str(agy)}
        base = {"conversationId": SID, "cwd": "/home/u/proj", "transcriptPath": str(tr)}
        asked_path = state_dir / f"{SID}.asked.json"
        wait_path = state_dir / f"{SID}.wait.json"

        # 1. Ход человека -> Stop с вопросами 1a/2b.
        tr.write_text(
            "\n".join([
                json.dumps({"step_index": 0, "type": "USER_INPUT", "content": "Сделай план"}),
                json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "content": CHOICES_REPLY}),
            ]) + "\n",
            encoding="utf-8",
        )
        assert run_hook("agy-progress.py", {**base, "hookEventName": "PreInvocation", "invocationNum": 0,
                                            "lastUserInput": "Сделай план"}, env).returncode == 0
        assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env).returncode == 0
        st0 = json.loads((state_dir / f"{SID}.state.json").read_text(encoding="utf-8"))
        orig_choices = st0["choices"]
        orig_turn_id = st0["turnId"]
        assert orig_choices is not None and asked_path.is_file()

        # 2. Не тихий ход от шины (WAKE_TRIGGER) без новых вопросов переносит choices и asked.json.
        assert run_hook("agy-progress.py", {**base, "hookEventName": "PreInvocation", "invocationNum": 0,
                                            "lastUserInput": "Проверь входящие письма шины."}, env).returncode == 0
        st_bus = json.loads((state_dir / f"{SID}.state.json").read_text(encoding="utf-8"))
        assert st_bus["choices"] == orig_choices and st_bus["turnId"] == orig_turn_id
        assert asked_path.is_file()

        tr.write_text(
            "\n".join([
                json.dumps({"step_index": 2, "type": "USER_INPUT", "content": "Проверь входящие письма шины."}),
                json.dumps({"step_index": 3, "type": "PLANNER_RESPONSE", "content": "Принял отчёт, жду ваших ответов выше."}),
            ]) + "\n",
            encoding="utf-8",
        )
        assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env).returncode == 0
        st_carry = json.loads((state_dir / f"{SID}.state.json").read_text(encoding="utf-8"))
        assert st_carry["choices"] == orig_choices
        assert st_carry["turnId"] == orig_turn_id
        assert asked_path.is_file()

        # 3. Тихий ход извне с wait.json ask == "-" — исключение: переносит choices и asked.json.
        wait_path.write_text(json.dumps({"sessionId": SID, "kind": "external", "ask": "-", "setAt": 1}), encoding="utf-8")
        assert run_hook("agy-progress.py", {**base, "hookEventName": "PreInvocation", "invocationNum": 0,
                                            "lastUserInput": "Проверь входящие письма шины."}, env).returncode == 0
        assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env).returncode == 0
        st_dash = json.loads((state_dir / f"{SID}.state.json").read_text(encoding="utf-8"))
        assert st_dash["quiet"] is True
        assert st_dash["choices"] == orig_choices
        assert asked_path.is_file()

        # 4. Обычный тихий ход извне (wait.json external, ask != "-") без новых вопросов стирает choices и asked.json.
        wait_path.write_text(json.dumps({"sessionId": SID, "kind": "external", "ask": "жду ребёнка", "setAt": 2}), encoding="utf-8")
        assert run_hook("agy-progress.py", {**base, "hookEventName": "PreInvocation", "invocationNum": 0,
                                            "lastUserInput": "Проверь входящие письма шины."}, env).returncode == 0
        assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env).returncode == 0
        st_quiet = json.loads((state_dir / f"{SID}.state.json").read_text(encoding="utf-8"))
        assert st_quiet["quiet"] is True
        assert st_quiet["choices"] is None
        assert st_quiet["freeQuestion"] is False
        assert not asked_path.exists()


def test_agy_progress_human_at_and_mark_json_lifecycle():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        state_dir.mkdir()
        agy = make_agy_dir(tmp)
        tr = tmp / "transcript.jsonl"
        env = {"CLAUDE_WT_STATE_DIR": str(state_dir), "CCFZF_AGY_DIR": str(agy)}
        base = {"conversationId": SID, "cwd": "/home/u/proj", "transcriptPath": str(tr)}
        state_path = state_dir / f"{SID}.state.json"
        mark_path = state_dir / f"{SID}.mark.json"
        answers_path = state_dir / f"{SID}.answers.json"

        # 1. Промпт человека на invocationNum=0 двигает humanAt и стирает старый mark.json.
        mark_path.write_text(json.dumps({"at": 1000}), encoding="utf-8")
        assert run_hook("agy-progress.py", {
            **base, "hookEventName": "PreInvocation", "invocationNum": 0, "lastUserInput": "Начни",
        }, env).returncode == 0
        st1 = json.loads(state_path.read_text(encoding="utf-8"))
        assert st1["humanAt"] > 0
        assert not mark_path.exists()

        # 2. Побудка шины (WAKE_TRIGGER) сохраняет прежний humanAt и НЕ трогает mark.json.
        st1["humanAt"] = 123456
        state_path.write_text(json.dumps(st1), encoding="utf-8")
        mark_path.write_text(json.dumps({"at": int(st1["turnAt"]) + 1}), encoding="utf-8")
        assert run_hook("agy-progress.py", {
            **base, "hookEventName": "PreInvocation", "invocationNum": 0,
            "lastUserInput": "Проверь входящие письма шины.",
        }, env).returncode == 0
        st_wake = json.loads(state_path.read_text(encoding="utf-8"))
        assert st_wake["humanAt"] == 123456
        assert mark_path.exists()

        # 3. Stop с актуальным mark.json (at >= int(turnAt)) забирает mark.json и пишет marked в answers.json.
        tr.write_text(json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "content": "Важный итог работы."}) + "\n", encoding="utf-8")
        mark_path.write_text(json.dumps({"at": int(st_wake["turnAt"])}), encoding="utf-8")
        assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env).returncode == 0
        assert not mark_path.exists()
        st_stop = json.loads(state_path.read_text(encoding="utf-8"))
        assert st_stop["humanAt"] == 123456
        items = json.loads(answers_path.read_text(encoding="utf-8"))["items"]
        assert len(items) == 1
        assert items[0]["kind"] == "marked"
        assert items[0]["text"] == "Важный итог работы."
        assert items[0]["at"] > 0 and isinstance(items[0]["id"], str)

        # 4. Устаревший mark.json (at < int(turnAt)) забирается без записи нового marked.
        assert run_hook("agy-progress.py", {
            **base, "hookEventName": "PreInvocation", "invocationNum": 0, "lastUserInput": "Дальше",
        }, env).returncode == 0
        st_new = json.loads(state_path.read_text(encoding="utf-8"))
        mark_path.write_text(json.dumps({"at": int(st_new["turnAt"]) - 10}), encoding="utf-8")
        tr.write_text(json.dumps({"step_index": 2, "type": "PLANNER_RESPONSE", "content": "Обычный ответ"}) + "\n", encoding="utf-8")
        assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env).returncode == 0
        assert not mark_path.exists()
        assert len(json.loads(answers_path.read_text(encoding="utf-8"))["items"]) == 1


def test_agy_progress_answers_questions_no_dup_repeated_stop_and_cap_10():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        state_dir.mkdir()
        agy = make_agy_dir(tmp)
        tr = tmp / "transcript.jsonl"
        env = {"CLAUDE_WT_STATE_DIR": str(state_dir), "CCFZF_AGY_DIR": str(agy)}
        base = {"conversationId": SID, "cwd": "/home/u/proj", "transcriptPath": str(tr)}
        state_path = state_dir / f"{SID}.state.json"
        mark_path = state_dir / f"{SID}.mark.json"
        answers_path = state_dir / f"{SID}.answers.json"

        # 1. Вопросы + mark.json: пишется один пункт questions с id == turnId, без дубля marked.
        assert run_hook("agy-progress.py", {
            **base, "hookEventName": "PreInvocation", "invocationNum": 0, "lastUserInput": "Спроси",
        }, env).returncode == 0
        st0 = json.loads(state_path.read_text(encoding="utf-8"))
        st0["turnAt"] = st0["turnAt"] - 5
        state_path.write_text(json.dumps(st0), encoding="utf-8")
        mark_path.write_text(json.dumps({"at": int(st0["turnAt"]) + 1}), encoding="utf-8")
        tr.write_text(json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "content": CHOICES_REPLY}) + "\n", encoding="utf-8")
        assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env).returncode == 0
        st_q = json.loads(state_path.read_text(encoding="utf-8"))
        items = json.loads(answers_path.read_text(encoding="utf-8"))["items"]
        assert len(items) == 1
        assert items[0]["kind"] == "questions"
        assert items[0]["id"] == st_q["turnId"]
        assert len(items[0]["questions"]) == 2
        assert not mark_path.exists()

        # 2. Повторный Stop того же хода (turnAt = now - 5) заменяет пункт того же kind.
        assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env).returncode == 0
        st_q2 = json.loads(state_path.read_text(encoding="utf-8"))
        items2 = json.loads(answers_path.read_text(encoding="utf-8"))["items"]
        assert len(items2) == 1
        assert items2[0]["id"] == st_q2["turnId"] and st_q2["turnId"] != st_q["turnId"]

        # 3. Лимит 10 пунктов (храним последние 10 от старых к новым).
        answers_path.unlink()
        for n in range(12):
            assert run_hook("agy-progress.py", {
                **base, "hookEventName": "PreInvocation", "invocationNum": 0, "lastUserInput": f"Ход {n}",
            }, env).returncode == 0
            st_n = json.loads(state_path.read_text(encoding="utf-8"))
            mark_path.write_text(json.dumps({"at": int(st_n["turnAt"]) + 1}), encoding="utf-8")
            tr.write_text(json.dumps({"step_index": n, "type": "PLANNER_RESPONSE", "content": f"Итог {n}"}) + "\n", encoding="utf-8")
            assert run_hook("agy-progress.py", {**base, "hookEventName": "Stop"}, env).returncode == 0
        final_items = json.loads(answers_path.read_text(encoding="utf-8"))["items"]
        assert [i["text"] for i in final_items] == [f"Итог {n}" for n in range(2, 12)]


def test_agy_progress_snooze_request_quiets_its_turn_and_a_human_prompt_drops_it():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        agy = make_agy_dir(tmp)
        state_dir = tmp / "claude-wt"
        env = {"CLAUDE_WT_STATE_DIR": str(state_dir), "CCFZF_AGY_DIR": str(agy)}
        base = {"conversationId": SID, "cwd": "/home/u/p"}
        request = state_dir / f"{SID}.snooze.json"
        answer = "Отложил сессию, напомню в срок."

        def hook(event, **extra):
            r = run_hook("agy-progress.py", {**base, "hookEventName": event, **extra}, env)
            assert r.returncode == 0, r.stderr
            return json.loads((state_dir / f"{SID}.state.json").read_text(encoding="utf-8"))

        def turn(text=answer, until=2400, age=0, prompt="напомни через 40 минут", **stop):
            hook("PreInvocation", invocationNum=0, lastUserInput=prompt)
            now = int(time.time())
            request.write_text(json.dumps({"sessionId": SID, "until": now + until, "at": now - age}))
            return hook("Stop", lastAssistantMessage=text, **stop)

        s = turn()
        assert s["quiet"] is True and s["loudAt"] == 0, s
        assert turn("Отложил. Напомнить ещё и про отчёт?")["quiet"] is False
        asked = "Отложил сессию до срока, но сначала вопрос.\n\n**1.** Мержить?\n- a) Да (рекомендую)\n- b) Нет"
        assert turn(asked)["quiet"] is False
        assert turn(until=-1)["quiet"] is False
        assert turn(age=100)["quiet"] is False, "просьба прошлого хода"
        assert turn(terminationReason="ERROR")["quiet"] is False

        # Пробуждение шины - не человек: просьба остаётся; промпт человека её стирает.
        turn()
        hook("PreInvocation", invocationNum=0, lastUserInput="Проверь входящие письма шины.")
        assert request.exists()
        hook("PreInvocation", invocationNum=0, lastUserInput="привет")
        assert not request.exists()

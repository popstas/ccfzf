"""Субагенты живой сессии Claude Code: список, статус, видимость текущего хода.

Источник — `<sid>/subagents/agent-<id>.meta.json` и `.jsonl` рядом с
транскриптом родителя; статус — `finished` в meta, `<task-notification>` и
`toolUseResult` в транскрипте родителя. Сети нет, разбор с памяткой в facts.
"""
import json
import os
import socket
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

CC = harness.load()
SID = "e193c9d2-8b25-444b-b937-cf31edd57aad"
OPUS = "claude-opus-5-5"
T = 1797410000


def reply(mid, inp=1000, model=OPUS, at=None):
    r = {"type": "assistant", "message": {"id": mid, "model": model,
                                         "usage": {"input_tokens": inp, "output_tokens": 0}}}
    if at:
        r["timestamp"] = harness.stamp(at)
    return r


def first(at):
    return {"type": "user", "timestamp": harness.stamp(at), "message": {"role": "user", "content": "задание"}}


def make_session(tmp, subs, parent=()):
    """Родитель `<tmp>/proj/<sid>.jsonl` и субагенты в `<sid>/subagents/`.

    subs: {id: {"at": время первой строки, "replies": [...], "meta": {...}}};
    meta по образцу живых: agentType, description, toolUseId, spawnDepth,
    requestShape, model, finished.
    """
    proj = os.path.join(tmp, "proj")
    sub_dir = os.path.join(proj, SID, "subagents")
    os.makedirs(sub_dir)
    transcript = os.path.join(proj, SID + ".jsonl")
    harness.write_jsonl(transcript, [harness.human(T - 1000)] + list(parent))
    for aid, spec in subs.items():
        meta = {"agentType": "general-purpose", "description": "задача " + aid,
                "toolUseId": "toolu_" + aid, "spawnDepth": 1, "requestShape": "background",
                "model": OPUS}
        meta.update(spec.get("meta", {}))
        with open(os.path.join(sub_dir, "agent-%s.meta.json" % aid), "w", encoding="utf-8") as fh:
            json.dump(meta, fh)
        harness.write_jsonl(os.path.join(sub_dir, "agent-%s.jsonl" % aid),
                            [first(spec.get("at", T + 10))] + spec.get("replies", [reply("m-" + aid)]))
    return transcript


def subs(transcript, anchor=T, parent_model=OPUS, cache=None, facts=None):
    facts = {} if facts is None else facts
    return CC["subagents_of"](transcript, anchor, parent_model, cache or {}, facts)


def notification(aid, status="completed", tool="toolu_x"):
    return ("<task-notification>\n<task-id>%s</task-id>\n<tool-use-id>%s</tool-use-id>\n"
            "<output-file>/tmp/x</output-file>\n<status>%s</status>\n<summary>s</summary>\n"
            "</task-notification>" % (aid, tool, status))


def test_meta_finished_means_done():
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a1": {"meta": {"finished": True}}, "a2": {}})
        got = {s["id"]: s for s in subs(tr)}
        assert got["a1"]["state"] == "done"
        assert got["a1"]["endedAt"] > 0
        assert got["a2"]["state"] == "active"
        assert "endedAt" not in got["a2"]


def test_a_task_notification_ends_a_background_subagent():
    parent = [
        {"type": "user", "timestamp": harness.stamp(T + 50),
         "message": {"role": "user", "content": notification("a1")}},
        {"type": "attachment", "attachment": {"type": "queued_command", "prompt": notification("a2", "failed")}},
    ]
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a1": {}, "a2": {}, "a3": {}}, parent)
        got = {s["id"]: s for s in subs(tr)}
        assert got["a1"]["state"] == "done" and "status" not in got["a1"]
        assert got["a2"]["state"] == "done" and got["a2"]["status"] == "failed"
        assert got["a3"]["state"] == "active"


def test_a_tool_result_ends_a_foreground_subagent():
    parent = [
        {"type": "user", "toolUseResult": {"status": "completed", "agentId": "a1"},
         "message": {"role": "user", "content": [{"type": "tool_result", "content": "отчёт"}]}},
        {"type": "user", "toolUseResult": {"status": "async_launched", "agentId": "a2", "isAsync": True},
         "message": {"role": "user", "content": [{"type": "tool_result", "content": "Async agent launched"}]}},
    ]
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a1": {}, "a2": {}}, parent)
        got = {s["id"]: s for s in subs(tr)}
        assert got["a1"]["state"] == "done"
        assert got["a2"]["state"] == "active"


def test_only_the_current_turn_is_visible():
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"old": {"at": T - 100}, "b": {"at": T + 20}, "a": {"at": T}})
        assert [s["id"] for s in subs(tr)] == ["a", "b"]
        assert subs(tr)[0]["startedAt"] == T


def test_without_an_anchor_only_active_are_visible():
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"old": {"at": T - 100, "meta": {"finished": True}}, "run": {"at": T - 200}})
        assert [s["id"] for s in subs(tr, anchor=0)] == ["run"]


def test_the_transcript_model_wins_and_inherit_takes_the_parent():
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {
            "s": {"meta": {"model": "opus"}, "replies": [reply("m1", model="claude-sonnet-5-5")]},
            "i": {"meta": {"model": "inherit"}, "replies": []},
        })
        got = {s["id"]: s for s in subs(tr, parent_model="claude-fable-5-2")}
        assert got["s"]["model"] == "claude-sonnet-5-5"
        assert got["i"]["model"] == "claude-fable-5-2"


def test_cost_is_in_dollars_with_cents():
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a": {"replies": [reply("m1", inp=1_120_000)]}})
        assert subs(tr)[0]["costUsd"] == 4.48


def test_an_unknown_model_keeps_the_row_without_cost():
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a": {"replies": [reply("m1", model="claude-nova-9")]}})
        got = subs(tr)
        assert [s["id"] for s in got] == ["a"]
        assert "costUsd" not in got[0]
        assert got[0]["model"] == "claude-nova-9"


def test_broken_meta_or_missing_transcript_costs_only_that_subagent():
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"ok": {}, "broken": {}, "nofile": {}, "empty": {}, "list": {}})
        sub_dir = os.path.join(d, "proj", SID, "subagents")
        with open(os.path.join(sub_dir, "agent-broken.meta.json"), "w") as fh:
            fh.write("{не json")
        with open(os.path.join(sub_dir, "agent-list.meta.json"), "w") as fh:
            fh.write("[1, 2]")
        os.remove(os.path.join(sub_dir, "agent-nofile.jsonl"))
        open(os.path.join(sub_dir, "agent-empty.jsonl"), "w").close()
        assert [s["id"] for s in subs(tr)] == ["ok"]


def test_no_subagents_dir_gives_an_empty_list():
    with tempfile.TemporaryDirectory() as d:
        tr = os.path.join(d, SID + ".jsonl")
        harness.write_jsonl(tr, [harness.human(T)])
        assert subs(tr) == []


def test_a_finished_subagent_is_frozen():
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a": {"meta": {"finished": True}}})
        facts = {}
        before = subs(tr, facts=facts)
        calls = []
        orig = CC["subagent_cost"]

        def counting(*a):
            calls.append(a)
            return orig(*a)

        CC["subagent_cost"] = counting
        try:
            assert subs(tr, cache=facts) == before
            assert calls == []
        finally:
            CC["subagent_cost"] = orig


def test_parent_ends_are_read_incrementally():
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a": {}})
        facts = {}
        assert subs(tr, facts=facts)[0]["state"] == "active"
        memo = facts["subagent-ends"][tr]
        assert memo["size"] == os.path.getsize(tr)
        with open(tr, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "user", "message": {"role": "user", "content": notification("a")}}) + "\n")
        assert subs(tr, cache=facts)[0]["state"] == "done"


def test_no_network_is_touched(monkeypatch):
    def boom(*a, **k):
        raise AssertionError("сеть в пути --state")

    monkeypatch.setattr(socket.socket, "connect", boom)
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a": {}})
        assert [s["id"] for s in subs(tr)] == ["a"]


def test_memo_goes_to_facts_and_invisible_ones_keep_only_meta():
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"old": {"at": T - 100}, "new": {"at": T + 10}})
        facts = {}
        subs(tr, facts=facts)
        memo = facts["subagents"]
        sub_dir = os.path.join(d, "proj", SID, "subagents")
        old = memo[os.path.join(sub_dir, "agent-old.jsonl")]
        new = memo[os.path.join(sub_dir, "agent-new.jsonl")]
        assert "micros" not in old and old["startedAt"] == T - 100
        assert "micros" in new


def test_started_at_is_the_first_user_record_not_an_inherited_attachment():
    # Первой строкой бывает вложение родителя (queued_command прошлого хода)
    # со временем раньше старта: по нему субагент выпал бы из текущего хода.
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a": {"at": T + 30}})
        path = os.path.join(d, "proj", SID, "subagents", "agent-a.jsonl")
        with open(path, encoding="utf-8") as fh:
            body = fh.read()
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "attachment", "timestamp": harness.stamp(T - 300),
                                 "attachment": {"type": "queued_command"}}) + "\n" + body)
        got = subs(tr)
        assert [s["id"] for s in got] == ["a"]
        assert got[0]["startedAt"] == T + 30


def test_a_meta_finished_subagent_still_gets_its_failed_status():
    # Статус есть только в транскрипте родителя: концы читаются и тогда, когда
    # все видимые законченны по meta.
    parent = [{"type": "user", "message": {"role": "user", "content": notification("a1", "failed")}}]
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a1": {"meta": {"finished": True}}, "a2": {"meta": {"finished": True}}}, parent)
        got = {s["id"]: s for s in subs(tr)}
        assert got["a1"]["status"] == "failed"
        assert "status" not in got["a2"]


def test_without_an_anchor_a_notified_subagent_is_hidden_too():
    parent = [{"type": "user", "message": {"role": "user", "content": notification("a1")}}]
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a1": {}, "a2": {}}, parent)
        assert [s["id"] for s in subs(tr, anchor=0)] == ["a2"]


def test_a_fallback_start_is_not_remembered():
    # Промпт субагента ещё не дописан: время берётся с вложения, но в памятку
    # не ложится — следующий опрос возьмёт настоящее.
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a": {"at": T + 30}})
        path = os.path.join(d, "proj", SID, "subagents", "agent-a.jsonl")
        harness.write_jsonl(path, [{"type": "attachment", "timestamp": harness.stamp(T + 5),
                                    "attachment": {"type": "queued_command"}}])
        facts = {}
        assert subs(tr, facts=facts)[0]["startedAt"] == T + 5
        assert "startedAt" not in facts["subagents"][path]
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(first(T + 30)) + "\n")
        assert subs(tr, cache=facts)[0]["startedAt"] == T + 30


def resumed(aid, at=None, tool="toolu_r"):
    """Ответ SendMessage субагенту, у которого не было задачи: Claude Code
    продолжает его из транскрипта (`toolUseResult.resumedAgentId`, живой
    случай 17.12). meta переписывается без `finished`, транскрипт дописывается."""
    r = {"type": "user", "toolUseResult": {"success": True, "message": "Resuming agent " + aid,
                                           "resumedAgentId": aid},
         "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": tool,
                                                  "content": "{}"}]}}
    if at:
        r["timestamp"] = harness.stamp(at)
    return r


def test_a_subagent_resumed_by_send_message_is_active_again():
    parent = [{"type": "user", "message": {"role": "user", "content": notification("a1")}},
              resumed("a1", T + 60)]
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a1": {}}, parent)
        got = subs(tr)[0]
        assert got["state"] == "active"
        assert "endedAt" not in got


def test_a_resumed_subagent_ends_again_on_its_next_notification():
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a1": {}}, [{"type": "user", "message": {"role": "user", "content": notification("a1")}}])
        facts = {}
        assert subs(tr, facts=facts)[0]["state"] == "done"
        with open(tr, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(resumed("a1", T + 60)) + "\n")
        facts = {"subagent-ends": facts["subagent-ends"], "subagents": facts["subagents"]}
        assert subs(tr, cache=facts, facts=facts)[0]["state"] == "active"
        with open(tr, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "queue-operation", "operation": "enqueue",
                                 "content": notification("a1", "failed", "toolu_r")}) + "\n")
        got = subs(tr, cache=facts)[0]
        assert got["state"] == "done" and got["status"] == "failed"


def test_a_subagent_resumed_in_this_turn_is_visible_from_its_resume():
    # Продолжение = новый запуск (head 17.12, 1a): начат в прошлом ходе,
    # продолжен после промпта — виден, startedAt — время продолжения.
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a1": {"at": T - 500, "replies": [reply("m1", 10 ** 6)]}},
                          [{"type": "user", "message": {"role": "user", "content": notification("a1")}},
                           resumed("a1", T + 60)])
        facts = {}
        got = subs(tr, facts=facts)
        assert [(s["id"], s["state"], s["startedAt"]) for s in got] == [("a1", "active", T + 60)]
        assert got[0]["costUsd"] > 0  # деньги — по всему транскрипту
        with open(tr, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "user", "message": {"role": "user",
                                                             "content": notification("a1", tool="toolu_r")}}) + "\n")
        got = subs(tr, cache=facts)
        assert [(s["id"], s["state"], s["startedAt"]) for s in got] == [("a1", "done", T + 60)]


def test_a_subagent_resumed_in_a_past_turn_stays_hidden():
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a1": {"at": T - 500}, "b": {"at": T + 5}},
                          [resumed("a1", T - 100),
                           {"type": "user", "message": {"role": "user", "content": notification("a1")}}])
        assert [s["id"] for s in subs(tr)] == ["b"]


def test_an_old_ends_memo_without_resumes_is_read_again():
    # Памятка концов прошлой версии не знает о продолжениях: читается заново.
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a1": {"at": T - 500}}, [resumed("a1", T + 60)])
        old = {"subagent-ends": {tr: {"size": os.path.getsize(tr), "offset": os.path.getsize(tr),
                                      "ends": {"a1": "completed"}}}}
        assert [(s["id"], s["state"]) for s in subs(tr, cache=old)] == [("a1", "active")]


def test_a_late_copy_of_the_previous_notification_does_not_end_a_resumed_subagent():
    # Уведомление о первом конце лежит в транскрипте родителя несколькими
    # копиями (queue-operation, вложение queued_command, user), и поздние
    # пишутся, когда родитель разбирает очередь, — бывает и после продолжения.
    # Конец продолженного — только уведомление с tool-use-id продолжения.
    parent = [{"type": "queue-operation", "operation": "enqueue", "content": notification("a1")},
              resumed("a1", T + 60),
              {"type": "attachment", "attachment": {"type": "queued_command", "prompt": notification("a1")}},
              {"type": "user", "message": {"role": "user", "content": notification("a1")}}]
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"a1": {}}, parent)
        assert subs(tr)[0]["state"] == "active"


def test_a_subagent_untouched_since_an_earlier_turn_skips_the_parent_transcript():
    # Ворота первого отбора: начат и с meta, не менявшейся с прошлого хода, —
    # невидим, и транскрипт родителя ради него не читается.
    with tempfile.TemporaryDirectory() as d:
        tr = make_session(d, {"old": {"at": T - 500}})
        meta = os.path.join(d, "proj", SID, "subagents", "agent-old.meta.json")
        os.utime(meta, (T - 400, T - 400))
        facts = {}
        assert subs(tr, facts=facts) == []
        assert tr not in facts.get("subagent-ends", {})

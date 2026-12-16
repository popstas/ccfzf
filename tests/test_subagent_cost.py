"""Деньги субагента по токенам его транскрипта и таблице цен (без сети).

Опорные цифры — транскрипты субагентов сессии e193c9d2 (16.12.2026) и суммы
Loki по их agent_id: opus (с advisor) и всё вместе с haiku-вызовами WebFetch.
"""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

CC = harness.load()
OPUS = "claude-opus-5-5"

# agentId: ((input, output, кеш 5m, кеш 1h, чтение кеша), (advisor input, output) | None,
#           сумма Loki по opus, сумма Loki по агенту вместе с haiku)
REF = {
    "a5210e11e47914834": ((130, 30509, 159978, 0, 6528797), (144303, 7928), 4.19, 4.47),
    "a99b2f47579889e85": ((156, 38323, 160983, 0, 7781427), (145106, 9487), 4.67, 4.82),
    "aaf06bb6c8114725d": ((112, 21459, 117896, 0, 4372396), None, 1.89, 2.09),
}


def usage(inp=0, out=0, c5=0, c1=0, read=0, split=True, **extra):
    u = {"input_tokens": inp, "output_tokens": out,
         "cache_creation_input_tokens": c5 + c1, "cache_read_input_tokens": read}
    if split:
        u["cache_creation"] = {"ephemeral_5m_input_tokens": c5, "ephemeral_1h_input_tokens": c1}
    u.update(extra)
    return u


def advisor(inp, out):
    return {"input_tokens": inp, "output_tokens": out, "cache_read_input_tokens": 0,
            "cache_creation_input_tokens": 0, "type": "advisor_message", "model": "claude-fable-5-2"}


def reply(mid, u, model=OPUS):
    return {"type": "assistant", "message": {"id": mid, "model": model, "usage": u}}


def cost(path, old=None):
    return CC["subagent_cost"](path, old or {}, os.path.getsize(path))


def usd(memo):
    return (memo["micros"] + memo["pendingMicros"]) / 1e6


def test_cost_matches_the_loki_reference():
    total = 0.0
    with tempfile.TemporaryDirectory() as d:
        for aid, (tokens, adv, opus_loki, all_loki) in REF.items():
            inp, out, c5, c1, read = tokens
            u = usage(inp, out, c5, c1, read)
            if adv:
                u["iterations"] = [{"type": "message", "input_tokens": inp}, advisor(*adv)]
            path = os.path.join(d, aid + ".jsonl")
            harness.write_jsonl(path, [{"type": "user", "message": {"content": "x"}}, reply("m1", u)])
            got = usd(cost(path))
            assert abs(got - opus_loki) < 0.02, (aid, got)
            assert abs(got - all_loki) <= 1.0, (aid, got)
            total += got
    assert total <= 13.71


def test_each_message_id_counts_once_and_the_longest_iterations_win():
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "a.jsonl")
        u = usage(1000, 100)
        with_adv = dict(u, iterations=[{"type": "message"}, advisor(1000, 100)])
        harness.write_jsonl(path, [reply("m1", u), reply("m1", u), reply("m1", with_adv)])
        one = CC["message_micros"](reply("m1", with_adv)["message"])
        assert one == 1000 * 4 + 100 * 20 + 1000 * 8 + 100 * 40
        assert cost(path)["micros"] + cost(path)["pendingMicros"] == one


def test_cache_creation_without_the_split_is_priced_as_5m():
    assert CC["usage_micros"](usage(c5=1000, split=False), OPUS) == 1000 * 5
    assert CC["usage_micros"](usage(c1=1000), OPUS) == 1000 * 8


def test_haiku_over_100k_context_costs_five_times():
    h = "claude-haiku-5-5"
    # контекст = input + запись кеша + чтение кеша
    assert CC["usage_micros"](usage(inp=10, read=99_991, out=10), h) == 5030   # 100_001: (1+999.91+5)×5
    assert CC["usage_micros"](usage(inp=10, read=99_989, out=10), h) == 1006   # 99_999: 1+999.89+5


def test_web_search_costs_a_cent():
    u = usage(server_tool_use={"web_search_requests": 3})
    assert CC["usage_micros"](u, OPUS) == 30_000


def test_the_1m_suffix_is_ignored():
    assert CC["usage_micros"](usage(inp=1000), OPUS + "[1m]") == 4000


def test_an_unknown_model_sets_unknown():
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "a.jsonl")
        harness.write_jsonl(path, [reply("m1", usage(1000)), reply("m2", usage(1000), model="claude-nova-9"),
                                   reply("m3", usage(1000))])
        memo = cost(path)
        assert memo["unknown"] is True
        assert usd(memo) * 1e6 == 8000
        assert CC["usage_micros"](usage(1000), "claude-nova-9") is None


def test_garbage_fields_count_as_zero():
    u = {"input_tokens": "много", "output_tokens": None, "cache_creation": "x",
         "server_tool_use": [], "cache_read_input_tokens": -5}
    assert CC["usage_micros"](u, OPUS) == 0
    assert CC["message_micros"]({"model": OPUS, "usage": "x"}) == 0


def test_parsing_resumes_from_the_offset():
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "a.jsonl")
        harness.write_jsonl(path, [reply("m1", usage(1000))])
        first = cost(path)
        calls = []
        orig = CC["_read_span"]

        def counting(p, offset, size):
            calls.append(offset)
            return orig(p, offset, size)

        CC["_read_span"] = counting
        try:
            again = cost(path, first)
            assert again == first and calls == []
            with open(path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(reply("m2", usage(2000))) + "\n")
            more = cost(path, first)
            assert calls == [first["offset"]]
            assert usd(more) * 1e6 == 12000
        finally:
            CC["_read_span"] = orig


def test_a_half_written_line_waits_for_its_newline():
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "a.jsonl")
        harness.write_jsonl(path, [reply("m1", usage(1000))])
        whole = os.path.getsize(path)
        tail = json.dumps(reply("m2", usage(2000)))
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(tail[:40])
        memo = cost(path)
        assert memo["offset"] == whole
        assert usd(memo) * 1e6 == 4000
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(tail[40:] + "\n")
        memo = cost(path, memo)
        assert usd(memo) * 1e6 == 12000
        assert cost(path, memo) == memo


def test_a_shrunk_file_is_parsed_from_the_start():
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "a.jsonl")
        harness.write_jsonl(path, [reply("m1", usage(1000)), reply("m2", usage(1000))])
        memo = cost(path)
        assert usd(memo) * 1e6 == 8000
        harness.write_jsonl(path, [reply("m3", usage(500))])
        memo = cost(path, memo)
        assert usd(memo) * 1e6 == 2000
        assert memo["model"] == OPUS


def test_a_synthetic_reply_is_free_and_not_unknown():
    # Ошибку API и прерывание Claude Code пишет ответом с model "<synthetic>".
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "a.jsonl")
        harness.write_jsonl(path, [reply("m1", usage(1000)), reply("m2", usage(1000), model="<synthetic>")])
        memo = cost(path)
        assert memo["unknown"] is False
        assert usd(memo) * 1e6 == 4000
        assert memo["model"] == OPUS

"""Тесты записи агента."""
import datetime
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

CC = harness.load()
UUID_A = "aaaaaaaa-1111-2222-3333-444444444444"
NOW, TURN, START = 1785958293, 1785958000, 1785950000


def _write(d, sid, suffix, obj):
    with open(os.path.join(d, sid + suffix), "w", encoding="utf-8") as fh:
        json.dump(obj, fh)


def _transcript(d, at):
    """Транскрипт, чья последняя запись со временем — `at`.

    Хвост дописан служебными записями без `timestamp`: Claude Code кладёт их
    спустя дни после разговора, и именно из-за них mtime тут не годится.
    """
    path = os.path.join(d, UUID_A + ".jsonl")
    stamp = datetime.datetime.fromtimestamp(
        at, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"type": "assistant", "timestamp": stamp}) + "\n")
        fh.write(json.dumps({"type": "last-prompt", "lastPrompt": "/do"}) + "\n")
    return path


def _agent_of(d, sid, transcript="", turn_at=0):
    """agent_of читает каталог из глобального STATUS_DIR, его и подменяем.

    Память meta_all ключуется каталогом, поэтому временный каталог каждого
    теста свой и в чужой ответ не попадает.
    """
    CC["STATUS_DIR"] = d
    return CC["agent_of"](sid, transcript, turn_at)


def test_agent_of_passes_turn_from_and_quiet():
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json", {"state": "review", "updated": NOW,
                                          "turnFrom": "child", "quiet": True, "loudAt": TURN})
        got = _agent_of(d, UUID_A)
        assert got["loudAt"] == TURN, got
        assert got["turnFrom"] == "child", got
        assert got["quiet"] is True, got
        assert CC["state_agent"](got)["quiet"] is True


def test_agent_of_drops_a_false_or_bogus_quiet():
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json", {"state": "review", "updated": NOW,
                                          "turnFrom": 5, "quiet": "true"})
        got = _agent_of(d, UUID_A)
        assert got["turnFrom"] == "" and got["quiet"] is False, got
        out = CC["state_agent"](got)
        assert "quiet" not in out and "turnFrom" not in out, out


def test_agent_of_passes_the_four_fields_from_their_own_files():
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json", {
            "state": "question", "updated": NOW, "turnAt": TURN,
            "question": "Какой вариант?",
            "message": "Claude needs your permission to use Bash",
        })
        _write(d, UUID_A, ".meta.json", {"started": START})
        got = _agent_of(d, UUID_A)
        assert got["turnAt"] == TURN, got["turnAt"]
        assert got["started"] == START, got["started"]
        assert got["question"] == "Какой вариант?", got["question"]
        assert got["message"] == "Claude needs your permission to use Bash", got["message"]


def test_agent_of_defaults_the_four_fields_when_the_hook_is_older():
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json", {"state": "idle", "updated": NOW})
        got = _agent_of(d, UUID_A)
        assert got["turnAt"] == 0, got["turnAt"]
        assert got["started"] == 0, got["started"]
        assert got["question"] == "", got["question"]
        assert got["message"] == "", got["message"]


def test_agent_of_zeroes_a_spoiled_turn_stamp():
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json",
               {"state": "active", "updated": NOW, "turnAt": "90"})
        assert _agent_of(d, UUID_A)["turnAt"] == 0
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json",
               {"state": "active", "updated": NOW, "turnAt": -1})
        assert _agent_of(d, UUID_A)["turnAt"] == 0


def test_agent_of_does_not_let_meta_alone_create_a_record():
    # «Запись агента есть» значит «хук хоть раз сработал». Одна отметка старта
    # — это не она: читатель по наличию записи решает, есть ли что сказать.
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".meta.json", {"started": START})
        assert _agent_of(d, UUID_A) is None


def test_meta_all_reads_a_directory_once_and_skips_junk():
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".meta.json", {"started": START})
        with open(os.path.join(d, "not-a-uuid.meta.json"), "w") as fh:
            fh.write('{"started": 1}')
        with open(os.path.join(d, UUID_A + ".state.json"), "w") as fh:
            fh.write("{}")
        # Не-словарь и битый JSON — тоже junk, и оба под настоящими id: имя тут
        # не при чём, дело в содержимом. isinstance(meta, dict) в meta_all —
        # единственная строка, которая держит краш всего ответа --state: до неё
        # pid_owners звала meta.get("pid") над чем угодно, и список вместо
        # словаря в одном файле ронял бы ответ целиком.
        _write(d, "cccccccc-1111-2222-3333-444444444444", ".meta.json", [1, 2])
        with open(os.path.join(d, "dddddddd-1111-2222-3333-444444444444.meta.json"), "w") as fh:
            fh.write("{not json")
        got = CC["meta_all"](d)
        assert list(got) == [UUID_A], list(got)
        assert got[UUID_A]["started"] == START
        # Второй вызов отдаёт то же, не перечитывая: дописанный файл не виден.
        _write(d, "bbbbbbbb-1111-2222-3333-444444444444", ".meta.json", {"started": 2})
        assert list(CC["meta_all"](d)) == [UUID_A]
    assert CC["meta_all"]("/nonexistent-dir-for-tests") == {}


def test_meta_all_keeps_directories_apart():
    # Память общая на процесс, ключ — каталог. Без ключа ответ первого теста
    # достался бы второму, и все проверки выше стали бы проверять кэш.
    with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
        _write(a, UUID_A, ".meta.json", {"started": 111})
        assert CC["meta_all"](a)[UUID_A]["started"] == 111
        assert CC["meta_all"](b) == {}


def test_agent_of_does_not_let_the_statusline_move_last_activity():
    # Сессия спит шесть часов, но её терминал открыт, и статуслайн по таймеру
    # переписывает status.json каждые несколько секунд. `updated` обязан
    # остаться тем, что в state.json: через max() у любой живой сессии
    # «последняя активность» вечно оказывалась секундной давности.
    idle = NOW - 6 * 3600
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json", {"state": "idle", "updated": idle})
        _write(d, UUID_A, ".status.json",
               {"costUsd": 3, "contextPct": 40, "updated": NOW})
        got = _agent_of(d, UUID_A)
        assert got["updated"] == idle, got["updated"]
        # Деньги и проценты, наоборот, у статуслайна: он пишется чаще.
        assert got["costUsd"] == 3, got["costUsd"]
        assert got["contextPct"] == 40, got["contextPct"]


def test_agent_of_dates_a_stateless_session_by_its_last_message():
    # Сессия открыта двенадцатый день и всё это время молчит. state.json у неё
    # съела чистка (prune_state роняет файл, которого неделю не касались), а
    # status.json жив: статуслайн переписывает его по таймеру, пока открыт
    # терминал. Отката на этот пульс быть не должно — сессия всплывала бы
    # наверх сортировки `recent` вечно, отвечая «активность секунду назад» про
    # разговор двенадцатидневной давности.
    quiet = NOW - 12 * 24 * 3600
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".status.json", {"costUsd": 1, "updated": NOW})
        got = _agent_of(d, UUID_A, _transcript(d, quiet))
        assert got["updated"] == quiet, got["updated"]
        # Деньги статуслайн по-прежнему знает лучше всех: обнулять их незачем.
        assert got["costUsd"] == 1, got["costUsd"]


def test_agent_of_leaves_last_activity_unknown_without_a_transcript():
    # Транскрипта нет (сессию стёрли, а файлы состояния остались) — честный
    # ответ «не знаем», ноль. Читатель топит такие строки вниз сам.
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".status.json", {"costUsd": 1, "updated": NOW})
        assert _agent_of(d, UUID_A)["updated"] == 0


def test_agent_of_dates_a_spoiled_stamp_by_the_transcript_too():
    quiet = NOW - 3 * 24 * 3600
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json", {"state": "idle", "updated": "nope"})
        _write(d, UUID_A, ".status.json", {"updated": NOW})
        assert _agent_of(d, UUID_A, _transcript(d, quiet))["updated"] == quiet


# ── Залипшая `active`: хук перестал писать посреди хода ─────────────────────

def _stale(d, state, age, **extra):
    _write(d, UUID_A, ".state.json", dict({"state": state, "updated": NOW - age}, **extra))
    CC["STATUS_DIR"] = d
    return CC["agent_of"](UUID_A, now=NOW)


def test_an_active_record_silent_longer_than_the_threshold_is_idle():
    # Хук молчит сутки, а строка утверждает «работает». Честный вызов
    # инструмента столько не длится — см. STALE_ACTIVE_AGE.
    with tempfile.TemporaryDirectory() as d:
        got = _stale(d, "active", 86400, event="tool-start", turnAt=NOW - 86400)
        assert got["state"] == "idle", got
        # Время и событие остаются как были: «когда агент последний раз что-то
        # сделал» не меняется оттого, что мы перестали ему верить.
        assert got["updated"] == NOW - 86400, got
        assert got["event"] == "tool-start", got


def test_an_active_record_within_the_threshold_stays_active():
    with tempfile.TemporaryDirectory() as d:
        age = CC["STALE_ACTIVE_AGE"] - 60
        assert _stale(d, "active", age)["state"] == "active"


def test_a_question_is_never_stale():
    # Вопрос ждёт человека, и ждать он может часами — это не залипание.
    with tempfile.TemporaryDirectory() as d:
        assert _stale(d, "question", 86400)["state"] == "question"


def test_an_active_record_of_unknown_age_is_left_alone():
    # updated == 0 — «не знаем когда», а не «давно»: доказательства залипания нет.
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json", {"state": "active"})
        CC["STATUS_DIR"] = d
        assert CC["agent_of"](UUID_A, now=NOW)["state"] == "active"


def test_an_active_state_from_the_tail_goes_stale_too():
    # Без хука запись собирает хвост транскрипта, датирует её mtime файла.
    # Процесс убит посреди хода — хвост навсегда кончается незакрытым вызовом.
    with tempfile.TemporaryDirectory() as d:
        CC["STATUS_DIR"] = d
        got = CC["agent_of"](UUID_A, "", 0, {"state": "active"}, NOW - 86400, now=NOW)
        assert got["state"] == "idle", got
        fresh = CC["agent_of"](UUID_A, "", 0, {"state": "active"}, NOW - 60, now=NOW)
        assert fresh["state"] == "active", fresh


# ── Начало хода считается по транскрипту, а не по отметке хука ─────────────


def test_turn_from_the_transcript_beats_a_hook_that_went_silent():
    # Ровно та поломка, ради которой правило и заведено: хук перестал писать,
    # `turnAt` в state.json застыл сутки назад, а человек написал минуту назад.
    # Показывать сутки — значит утверждать, что сессия думает над репликой
    # сутки, и это выглядит поломкой пикера, а не молчанием хука.
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json",
               {"state": "active", "updated": NOW, "turnAt": TURN - 86400})
        assert _agent_of(d, UUID_A, turn_at=TURN)["turnAt"] == TURN


def test_a_spoiled_transcript_stamp_falls_back_to_the_hook():
    # num() просеивает вход, а приезжает он из разбора чужого файла: мусор не
    # должен ни ронять запись, ни выдавать себя за ход.
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json",
               {"state": "active", "updated": NOW, "turnAt": TURN})
        assert _agent_of(d, UUID_A, turn_at="позавчера")["turnAt"] == TURN
        assert _agent_of(d, UUID_A, turn_at=-5)["turnAt"] == TURN


def test_agent_of_reads_human_at():
    # humanAt — начало хода для строк субагентов; источник только хук.
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json",
               {"state": "active", "updated": NOW, "turnAt": TURN, "humanAt": 1797410000})
        assert _agent_of(d, UUID_A)["humanAt"] == 1797410000
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json", {"state": "active", "updated": NOW, "turnAt": TURN})
        assert _agent_of(d, UUID_A)["humanAt"] == 0


def test_global_extend_clock():
    with tempfile.TemporaryDirectory() as d:
        CC["STATUS_DIR"] = d

        def read(at):
            return CC["state_agent"](CC["agent_of"](UUID_A, now=at))

        _write(d, UUID_A, ".state.json", {"state": "idle", "humanAt": NOW})
        assert read(NOW)["userInputAt"] == 0
        _write(d, UUID_A, ".extend.json", {"startedAt": NOW, "notified": True})
        assert read(NOW)["extendStartedAt"] == NOW
        assert read(NOW)["extendNotified"]
        assert read(NOW + 43199)["extendExpired"] is False
        assert read(NOW + 43200)["extendExpired"] is True
        _write(d, UUID_A, ".state.json", {"state": "idle", "userInputAt": NOW + 1})
        assert read(NOW + 43201)["extendStartedAt"] == 0
        assert not read(NOW + 43201)["extendExpired"]


def test_global_extend_only_for_claude():
    with tempfile.TemporaryDirectory() as d:
        for source in ("agy", "codex", "unknown-agent"):
            _write(d, UUID_A, ".state.json", {"source": source, "state": "idle"})
            assert "extendStartedAt" not in _agent_of(d, UUID_A)

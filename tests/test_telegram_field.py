"""Поле `telegram` строки `--state`: чат, подключённый `claude-wt telegram connect` (ADR 0009).

Источник - файлы `subs/<id>.json` и `state/<id>.json` папки обмена; где папка, говорит только настройка.
Поле есть только у открытой сессии. Имена и названия выдуманы.
"""
import json
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_state_mode import A, B, SRC, _facts_env, build_home, run_state

from test_deploy_field import both, make_live  # noqa: E402

CHAT = "@anna_test"


def put(folder, part, sid, body):
    d = os.path.join(folder, part)
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, sid + ".json"), "w", encoding="utf-8") as fh:
        fh.write(body if isinstance(body, str) else json.dumps(body))


def connect(folder, sid=A, sub=(), state=()):
    put(folder, "subs", sid, dict({"v": 1, "sessionId": sid, "chat": CHAT, "topic": None, "requestId": "r1"},
                                  **dict(sub)))
    put(folder, "state", sid, dict({"v": 1, "requestId": "r1", "ok": True, "title": "Анна Тестова",
                                    "topic": None}, **dict(state)))


def world(tmp):
    build_home(tmp, [A, B])
    make_live(tmp, A)
    folder = os.path.join(tmp, "tg")
    return folder, {"CLAUDE_WT_TELEGRAM_DIR": folder}


def rows(tmp, env):
    return {s["id"]: s for s in run_state(tmp, "", env_extra=env)["sessions"]}


def test_an_open_connected_session_carries_the_chat():
    with tempfile.TemporaryDirectory() as tmp:
        folder, env = world(tmp)
        connect(folder)
        got = rows(tmp, env)
        assert got[A]["telegram"] == {"title": "Анна Тестова", "chat": CHAT}, got[A]
        assert "telegram" not in got[B], got[B]


def test_the_topic_comes_from_the_answer_then_from_the_subscription():
    with tempfile.TemporaryDirectory() as tmp:
        folder, env = world(tmp)
        for sub, state, want in ((5, 12, 12), (5, None, 5), (None, None, None), (True, "7", None)):
            connect(folder, sub={"topic": sub}, state={"topic": state})
            assert rows(tmp, env)[A]["telegram"].get("topic") == want, (sub, state)


def test_without_a_title_the_chat_is_the_title():
    with tempfile.TemporaryDirectory() as tmp:
        folder, env = world(tmp)
        for title in ("", " \n ", None, 7):
            connect(folder, state={"title": title})
            assert rows(tmp, env)[A]["telegram"] == {"title": CHAT, "chat": CHAT}, title


def test_no_field_without_a_confirmed_connection():
    with tempfile.TemporaryDirectory() as tmp:
        folder, env = world(tmp)
        connect(folder, sid=B)  # закрытая сессия
        assert "telegram" not in rows(tmp, env)[B]
        # Проба: у открытой с теми же файлами поле есть.
        connect(folder)
        assert "telegram" in rows(tmp, env)[A]
        for part, body in (("state", {"requestId": "r1", "ok": False, "title": "x"}),
                           ("state", {"requestId": "r0", "ok": True, "title": "x"}),
                           ("state", "{"), ("state", "[]"), ("state", "[" * 100000), ("subs", "{"),
                           ("subs", "null"), ("subs", {"requestId": "r1"}), ("subs", {"chat": CHAT})):
            connect(folder)
            put(folder, part, A, body)
            assert "telegram" not in rows(tmp, env)[A], (part, str(body)[:40])
        connect(folder)
        os.remove(os.path.join(folder, "state", A + ".json"))
        assert "telegram" not in rows(tmp, env)[A]
        for other in ({"CLAUDE_WT_TELEGRAM_DIR": os.path.join(tmp, "none")}, {},
                      {"CLAUDE_WT_TELEGRAM_CONFIG": tmp}):  # нет папки, нет настройки, файл не читается
            connect(folder)
            assert "telegram" not in rows(tmp, other)[A], other


def test_the_folder_comes_from_the_config_file():
    with tempfile.TemporaryDirectory() as tmp:
        folder, _ = world(tmp)
        connect(folder)
        os.makedirs(os.path.join(tmp, ".config"))
        conf = os.path.join(tmp, ".config", "claude-wt-telegram.env")
        with open(conf, "w", encoding="utf-8") as fh:
            fh.write('# пример\nexport CLAUDE_WT_TELEGRAM_DIR="~/tg"  \n')
        own = {"CLAUDE_WT_TELEGRAM_CONFIG": conf}
        assert rows(tmp, own)[A]["telegram"]["chat"] == CHAT
        # Путь файла по умолчанию - $HOME/.config.
        assert rows(tmp, {"CLAUDE_WT_TELEGRAM_CONFIG": ""})[A]["telegram"]["chat"] == CHAT
        # Окружение главнее файла, пустое - не значение.
        other = dict(own, CLAUDE_WT_TELEGRAM_DIR=os.path.join(tmp, "none"))
        assert "telegram" not in rows(tmp, other)[A]
        assert "telegram" in rows(tmp, dict(own, CLAUDE_WT_TELEGRAM_DIR=""))[A]


def test_a_foreign_title_cannot_break_the_answer():
    with tempfile.TemporaryDirectory() as tmp:
        folder, env = world(tmp)
        connect(folder, state={"title": "Чат\nвторой\t" + "ц" * 200})
        assert rows(tmp, env)[A]["telegram"]["title"] == ("Чат второй " + "ц" * 200)[:120]
        # Пикер разбирает ответ serde_json: одинокий суррогат в нём роняет весь список.
        connect(folder, sub={"chat": "@a\ud800"}, state={"title": "Чат \udc00 <b>"})
        full = dict(os.environ, **_facts_env(tmp, ""), **env)
        r = subprocess.run(["bash", SRC, "--state"], capture_output=True, env=full)
        assert r.returncode == 0, r.stderr
        text = r.stdout.decode("utf-8")  # строго: сырой суррогат сюда не пройдёт
        assert "\\ud" not in text.lower(), text
        got = {s["id"]: s for s in json.loads(text)["sessions"]}[A]["telegram"]
        assert got == {"title": "Чат ? <b>", "chat": "@a?"}, got


def test_the_dump_does_not_carry_telegram():
    with tempfile.TemporaryDirectory() as tmp:
        folder, env = world(tmp)
        connect(folder)
        state, by_state, by_dump = both(tmp, env_extra=env)
        assert "telegram" in state[A]
        for dump in (by_state, by_dump):
            assert "telegram" not in dump[A], dump


def test_another_chat_changes_the_fingerprint():
    with tempfile.TemporaryDirectory() as tmp:
        folder, env = world(tmp)
        prints = []
        for title in ("Первый", "Второй"):
            connect(folder, state={"title": title})
            prints.append(run_state(tmp, "", env_extra=env)["fingerprint"])
        assert prints[0] != prints[1], prints


def test_the_numeric_chat_id_of_the_answer():
    """`chatId` - адресат `claude-wt telegram send`: число из ответа resender, а не строка подписки (`last`)."""
    with tempfile.TemporaryDirectory() as tmp:
        folder, env = world(tmp)
        for chat_id, want in ((-1001234567890, -1001234567890), (456, 456), (0, None), ("-100", None),
                              (True, None), (1.5, None), (None, None)):
            connect(folder, sub={"chat": "last"}, state={"chatId": chat_id})
            assert rows(tmp, env)[A]["telegram"].get("chatId") == want, chat_id

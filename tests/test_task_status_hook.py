"""wt-progress.sh stop: определение статуса задачи отвязанным процессом
(`claude-wt task status --detect --auto`), только при `settings.atTurnEnd`.

Всё на временном HOME, Jev - локальный сервер: в сеть тест не ходит.
"""
import json
import os
import shutil
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import Home, PATH, SID, SUPPORTED, transcript

NODE = shutil.which("node")
try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED or not NODE, reason="hooks need Linux with jq and node")
except ImportError:
    pytest = None

ANSWER = "Приватный ответ агента: всё сделано."
QUESTION = ("Отчёт: проверки прошли, ветка готова к выкатке на эту машину.\n\n"
            "1. Выкатываем исправление сегодня или ждём завтрашнего утра?\n"
            "- a) выкатываем сегодня же\n- b) ждём до завтрашнего утра")


class Jev:
    def __init__(self, delay=0, label=None):
        self.asked = []
        self.label = label  # (choice, p) - ответ на вопрос attention, если его задали
        jev = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                jev.asked.append(json.loads(self.rfile.read(int(self.headers["content-length"]))))
                time.sleep(delay)
                answers = {"status": {"choice": "run", "probabilities": {"run": 0.9}}}
                if jev.label and "attention" in jev.asked[-1]["questions"]:
                    answers["attention"] = {"choice": jev.label[0], "probabilities": {jev.label[0]: jev.label[1]}}
                body = json.dumps({"answers": answers}).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = "http://127.0.0.1:%d/" % self.server.server_address[1]

    def close(self):
        self.server.shutdown()


class World(Home):
    def __init__(self, at_turn_end=True, delay=0, key=True, fake_node=False, label=None):
        super().__init__()
        self.jev = Jev(delay, label)
        projects = self.home / ".claude" / "projects" / "-p"
        projects.mkdir(parents=True)
        self.transcript = projects / (SID + ".jsonl")
        transcript(self.transcript, "запрос", ANSWER)
        config = self.home / ".config"
        config.mkdir()
        if key:
            (config / "claude-wt-jev.env").write_text("TYPESAFE_API_KEY=test-key-0123456789\n")
        if at_turn_end is not None:
            settings = {"atTurnEnd": at_turn_end, "onlyLinked": False, "skipQuestions": True,
                        "autoWrite": False, "minConfidence": 0.6}
            statuses = [{"id": "decide", "name": "Решить", "turn": "you", "when": "a"},
                        {"id": "run", "name": "Можно запускать", "turn": "agent", "when": "b"},
                        {"id": "done", "name": "Готово", "turn": "done", "when": "c"}]
            (config / "claude-wt-statuses.json").write_text(
                json.dumps({"statuses": statuses, "settings": settings}, ensure_ascii=False, indent=2))
        self.vault = self.root / "vault"
        self.vault.mkdir()
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        self.node_ran = self.root / "node-ran"
        node = bin_dir / "node"
        if fake_node:
            node.write_text("#!/bin/sh\n: >%s\n" % self.node_ran)
            node.chmod(0o755)
        else:
            node.symlink_to(NODE)
        claude = bin_dir / "claude"
        claude.write_text("#!/bin/sh\necho '[]'\n")  # `claude agents` для поиска сессии
        claude.chmod(0o755)
        self.env = {"PATH": "%s:%s" % (bin_dir, PATH), "CLAUDE_WT_JEV_URL": self.jev.url,
                    "CCFZF_VAULT_DIR": str(self.vault)}
        self.saved = self.state_dir / (SID + ".task-status.json")
        self.log = self.home / ".ccfzf" / "task-status.log"

    def stop(self, answer=ANSWER, env=None, **extra):
        res = self.run("wt-progress.sh", "stop",
                       stdin=self.stdin(hook_event_name="Stop", last_assistant_message=answer, **extra),
                       env={**self.env, **(env or {})})
        assert res.returncode == 0, res.stderr
        return res

    def close(self):
        self.jev.close()
        super().close()


def wait_for(check, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        if check():
            return True
        time.sleep(0.05)
    return False


def started(env=None, answer=ANSWER, **kwargs):
    """Запустил ли stop node. Ждать отсутствия нечем, кроме паузы."""
    extra = kwargs.pop("stdin", {})
    w = World(fake_node=True, **kwargs)
    try:
        w.stop(answer, env=env, **extra)
        return wait_for(w.node_ran.exists, timeout=1.5)
    finally:
        w.close()


def test_node_runs_only_when_enabled():
    assert started(at_turn_end=True) is True
    assert started(at_turn_end=False) is False
    assert started(at_turn_end=None) is False


def test_print_mode_subagent_empty_and_ping_answers_are_skipped():
    assert started(env={"CLAUDE_CODE_ENTRYPOINT": "sdk-cli"}) is False
    assert started(stdin={"agent_id": "a1"}) is False
    assert started(answer="") is False
    assert started(answer=" . ") is False


def test_the_turn_ends_before_a_silent_server_answers():
    w = World(delay=5)
    try:
        t0 = time.time()
        res = w.stop()
        assert time.time() - t0 < 3
        assert "task" not in res.stderr
        assert wait_for(w.saved.exists)
        saved = json.loads(w.saved.read_text(encoding="utf-8"))
        answer = json.loads((w.state_dir / (SID + ".answer.json")).read_text(encoding="utf-8"))
        assert (saved["id"], saved["answer"], saved["manual"]) == ("run", answer["at"], False)
        assert w.jev.asked[0]["state"] == ANSWER
        assert w.state()["state"] == "review"
    finally:
        w.close()


def test_questions_give_decide_without_a_request():
    w = World()
    try:
        w.stop(QUESTION)
        assert wait_for(w.saved.exists)
        assert json.loads(w.saved.read_text(encoding="utf-8"))["id"] == "decide"
        assert w.jev.asked == []
    finally:
        w.close()


def test_a_failure_goes_to_the_log_only():
    w = World(key=False)
    try:
        res = w.stop()
        assert "no-key" not in res.stdout + res.stderr
        assert wait_for(lambda: w.log.exists() and "no-key" in w.log.read_text(encoding="utf-8"))
        assert not w.saved.exists()
    finally:
        w.close()


def test_an_answer_replaced_before_the_detached_read_is_not_judged():
    """Вопросы и текст берутся у одного ответа: подмена answer.json до чтения - пропуск."""
    w = World()
    try:
        setsid = w.root / "bin" / "setsid"
        answer = w.state_dir / (SID + ".answer.json")
        setsid.write_text("#!/bin/sh\nprintf '{\"text\":\"другой\",\"at\":1}' >'%s'\nexec /usr/bin/setsid \"$@\"\n" % answer)
        setsid.chmod(0o755)
        w.stop()
        assert not wait_for(lambda: w.saved.exists() or w.jev.asked, timeout=2)
    finally:
        w.close()


def test_the_setting_may_be_written_with_spaces_around_the_colon():
    w = World(fake_node=True)
    try:
        conf = w.home / ".config" / "claude-wt-statuses.json"
        conf.write_text(conf.read_text(encoding="utf-8").replace('"atTurnEnd": true', '"atTurnEnd" : true'))
        w.stop()
        assert wait_for(w.node_ran.exists, timeout=3)
    finally:
        w.close()

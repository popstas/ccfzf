"""Служба состояния `ccfzf --serve`: отвечает клиентам по unix-сокету движком из engine.py.

Один поток: запросы, дамп по таймеру и проходы идут по очереди. Пришедшие во время прохода ждут в
очереди сокета и получают его результат. Протокол - docs/state.md, раздел State service.

Запуск - из обёртки: `service.py <n> <n аргументов py state> <аргументы py dump>`.
"""
import json
import os
import re
import select
import socket
import sys
import time

import client

STAMP = client.stamp(client.script_path())  # до импорта движка: правка между ними не должна потеряться
import engine  # noqa: E402

DUMP_EVERY = 30  # с: дамп без запросов - не чаще и только если входы менялись
IO_TIMEOUT = 1   # с на чтение запроса: молчащий клиент не должен держать очередь
SEND_TIMEOUT = 3  # с: после этого клиент всё равно считает сам


def log(text):
    print("ccfzf --serve: " + text, file=sys.stderr, flush=True)


def listen(path):
    """Сокет службы с правами 0600. Оставшийся от упавшей службы файл заменяется, живой - нет."""
    with socket.socket(socket.AF_UNIX) as probe:
        probe.settimeout(1)
        try:
            probe.connect(path)
            busy = True
        except (FileNotFoundError, ConnectionRefusedError):
            busy = False
        except OSError:
            busy = True
    if busy:
        raise SystemExit("ccfzf --serve: another process listens on %s" % path)
    if os.path.exists(path):
        os.unlink(path)
    s = socket.socket(socket.AF_UNIX)
    old = os.umask(0o177)
    try:
        s.bind(path)
    finally:
        os.umask(old)
    s.listen(64)
    s.setblocking(False)
    return s


class Service:
    """`restart` - перезапустить процесс с кодом с диска; не возвращается."""

    def __init__(self, eng, listener, script, state_argv, dump_argv, env, home, stamp, restart):
        self.eng, self.listener, self.restart = eng, listener, restart
        self.script, self.stamp, self.home, self.env = script, stamp, home, env
        state_argv = list(state_argv)
        state_argv[8] = ""  # отпечаток клиента едет отдельно
        self.argv = {"state": state_argv, "dump": list(dump_argv)}
        self.next_dump = 0.0
        self.said = None
        self.text = ""   # полный ответ state последнего запроса - для ждавших тот же проход

    def run(self):
        while True:
            self.step()

    def step(self, cap=None):
        """Дождаться запроса или срока дампа (не дольше `cap`) и обслужить."""
        wait = max(0.0, self.next_dump - time.monotonic())
        if select.select([self.listener], [], [], wait if cap is None else min(wait, cap))[0]:
            queue, shared = self._accept(), False
            while queue:
                if self._serve(queue.pop(0), shared) and not shared:
                    shared = True
                    queue += self._accept()  # пришли, пока шёл проход, - им тот же результат
        if time.monotonic() >= self.next_dump:
            self._tick()

    def _accept(self):
        conns = []
        while True:
            try:
                conns.append(self.listener.accept()[0])
            except BlockingIOError:
                return conns

    def _serve(self, conn, shared):
        """Ответить одному клиенту. True - ответ state посчитан и годится ждущим."""
        why, counted = None, False
        with conn:
            try:
                conn.settimeout(IO_TIMEOUT)
                req = json.loads(conn.makefile("rb").readline(1 << 20))
                why = self._refusal(req)
                if why:
                    reply = b"refused %s\n" % why.encode()
                else:
                    body = self._body(req, shared)
                    counted = req["op"] == "state"
                    reply = b"ok %d\n%s" % (len(body), body)
                conn.settimeout(SEND_TIMEOUT)
                conn.sendall(reply)
            except OSError as e:
                if not isinstance(e, (BrokenPipeError, ConnectionResetError, socket.timeout)):
                    self._fail(conn, e)
            except (Exception, SystemExit) as e:  # ошибка прохода не роняет службу: клиент посчитает сам
                self._fail(conn, e)
        if why == "stale":
            log("code on disk is newer, restarting")
            self.restart()
        return counted

    def _fail(self, conn, e):
        log("request failed: %r" % e)
        try:
            conn.sendall(b"refused error\n")
        except OSError:
            pass

    def _refusal(self, req):
        if req["script"] != self.script:
            return "script"  # другая копия репозитория: её код этой службе не указ
        if req["scriptMtime"] > self.stamp:
            return "stale"  # раньше прочих сверок: в новом коде argv и env могли смениться
        differs = [k for k in sorted(self.env.keys() | req["env"].keys()) if self.env.get(k) != req["env"].get(k)]
        if req["argv"] != self.argv.get(req["op"]):
            differs.append("argv")
        if req["home"] != self.home:
            differs.append("home")
        if not differs:
            return None
        if differs != self.said:  # одна строка на причину, а не на каждый опрос
            self.said = differs
            log("refused env: " + " ".join(differs))
        return "env"

    def _body(self, req, shared):
        if req["op"] == "dump":
            self._dump()
            return b""
        if req["fresh"]:
            self._dump()
        if req["fresh"] or not shared:
            self.text = self.eng.state()
        return _for_reader(self.text, req["ifChanged"]).encode()

    def _dump(self):
        self.next_dump = time.monotonic() + DUMP_EVERY
        self.eng.dump()

    def _tick(self):
        self.next_dump = time.monotonic() + DUMP_EVERY
        try:
            if client.stamp(self.script) > self.stamp:
                log("code on disk is newer, restarting")
                self.restart()
            elif self.eng.dirty("dump"):
                self.eng.dump()
        except (Exception, SystemExit) as e:  # посреди git pull файла может не быть; следующий тик повторит
            log("dump failed: %r" % e)


def _for_reader(text, if_changed):
    """Полный ответ или короткий `--if-changed` - как Engine.state(), но из уже посчитанного: второй
    вызов движка сверил бы входы заново и сделал бы второй проход."""
    fp = re.search(r'"fingerprint":"([0-9a-f]+)"\}$', text).group(1)
    if if_changed != fp:
        return text
    return json.dumps({"unchanged": True, "fingerprint": fp, "generated": time.time()}, separators=(",", ":"))


def restart():
    os.execv(sys.executable, [sys.executable, os.path.abspath(__file__)] + sys.argv[1:])


def main(args):
    n = int(args[0])
    state_argv, dump_argv = args[1:n + 1], args[n + 1:]
    listener = listen(client.socket_path())
    env = {k: v for k, v in os.environ.items() if k.startswith("CCFZF_") and k not in client.SKIP}
    script = client.script_path()
    eng = engine.Engine(script, state_argv, dump_argv, env)
    Service(eng, listener, script, state_argv, dump_argv, client.request_env(), os.path.expanduser("~"),
            STAMP, restart).run()


if __name__ == "__main__":
    main(sys.argv[1:])

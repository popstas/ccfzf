"""Тонкий клиент службы состояния: `client.py state|dump <argv, что ушёл бы в py>`.

Код 0 - ответ службы напечатан целиком. Код 4 - stdout не принял ответ. Любой другой - службы нет,
она отказала или ответ не дошёл, stdout пуст: обёртка считает сама.

`client.py follow <секунды> state <argv>` - `ccfzf --follow`: по строке ответа на интервал, пока есть читатель
(код 0); службы нет или отказ - код 3, самим не считать.

Здесь же всё, что служба обязана видеть так же, как клиент: путь сокета, окружение запроса и mtime кода.
"""
import json
import os
import select
import socket
import sys
import time

CONNECT_TIMEOUT = 0.3
ANSWER_TIMEOUT = 3
SILENCE = 30  # с: --follow без единого байта в stdin - читателя нет (сон машины соединения не закрывает)
# Не CCFZF_*, от которых зависит ответ блока: расхождение у службы и клиента - отказ.
OUTSIDE = ("XDG_CACHE_HOME", "CODEX_HOME", "CLAUDE_WT_TYPED_LOG", "TZ", "TMUX_TMPDIR",
           "CLAUDE_WT_TELEGRAM_DIR", "CLAUDE_WT_TELEGRAM_CONFIG")
# Не окружение прохода: первая для службы - только «переписать сейчас» (признак `fresh`), вторая и так
# привела к службе.
SKIP = ("CCFZF_STATE_DUMP_MAX_AGE", "CCFZF_STATE_SOCKET")


def socket_path():
    """То же правило, что в обёртке `ccfzf`."""
    path = os.environ.get("CCFZF_STATE_SOCKET")
    if path is None:
        path = "%s/ccfzf-state.sock" % (os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid())
    return path


def stamp(script):
    """Самый новый mtime кода: ccfzf и serve/*.py - git pull может сменить и один движок."""
    with os.scandir(os.path.join(os.path.dirname(script), "serve")) as it:
        times = [e.stat().st_mtime for e in it if e.name.endswith(".py")]
    return max(times + [os.stat(script).st_mtime])


def request_env():
    env = {k: v for k, v in os.environ.items() if k.startswith("CCFZF_") and k not in SKIP}
    # Свой срок дампа служба не умеет: с ним запрос расходится с ней, и обёртка считает сама.
    age = os.environ.get("CCFZF_STATE_DUMP_MAX_AGE")
    if age is not None and not _fresh():
        env["CCFZF_STATE_DUMP_MAX_AGE"] = age
    env.update((k, os.environ[k]) for k in OUTSIDE if k in os.environ)
    # Блок зовёт `tmux` по PATH; сам PATH у ssh и systemd разный всегда.
    found = (os.path.join(d, "tmux") for d in os.environ.get("PATH", "").split(os.pathsep))
    env["tmux"] = next((p for p in found if os.access(p, os.X_OK)), "")
    return env


def script_path():
    return os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "ccfzf")


def _fresh():
    try:
        return int(os.environ.get("CCFZF_STATE_DUMP_MAX_AGE", "")) <= 0
    except ValueError:
        return False


def ask(argv):
    """Тело ответа службы; None - отказ или неполный ответ."""
    op, argv = argv[0], list(argv)
    if_changed = ""
    if op == "state":
        if_changed, argv[8] = argv[8], ""
    env = request_env()
    # Относительный путь у службы и клиента из разных каталогов - разные файлы: считаем сами.
    limit = {"state": 4, "dump": 5}.get(op)
    paths = [a for i, a in enumerate(argv) if i not in (0, limit)]
    paths += [v for k, v in env.items() if k.endswith(("_FILE", "DIR", "_CONFIG", "_HOME", "_LOG"))]
    if any(p and not os.path.isabs(p) for p in paths):
        return None
    script = script_path()
    req = {"op": op, "script": script, "argv": argv, "env": env, "home": os.path.expanduser("~"),
           "scriptMtime": stamp(script), "ifChanged": if_changed, "fresh": _fresh()}
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(CONNECT_TIMEOUT)
        s.connect(socket_path())
        deadline = time.monotonic() + ANSWER_TIMEOUT
        s.settimeout(ANSWER_TIMEOUT)
        s.sendall(json.dumps(req).encode() + b"\n")
        data = bytearray()
        while True:
            # Срок на весь ответ, а не на каждый кусок.
            left = deadline - time.monotonic()
            if left <= 0:
                return None
            s.settimeout(left)
            part = s.recv(1 << 20)
            if not part:
                break
            data += part
    head, newline, body = bytes(data).partition(b"\n")
    if newline and head.startswith(b"ok ") and head[3:].isdigit() and int(head[3:]) == len(body):
        return body
    return None


def _watch_reader():
    """Отдельный поток: запись строки в канал, который никто не читает, стоит сколько угодно."""
    try:
        while select.select([0], [], [], SILENCE)[0] and os.read(0, 4096):
            pass
    finally:
        os._exit(0)


def follow(interval, argv):
    """Отказ и сбой - сразу код 3: после git pull читатель поднимет поток уже новой обёрткой."""
    import threading  # разовому --state не нужен
    threading.Thread(target=_watch_reader, daemon=True).start()
    while True:
        at = time.monotonic()
        try:
            body = ask(argv)
        except Exception:
            return 3
        if body is None:
            return 3
        argv[8] = body.rpartition(b'"fingerprint":"')[2].partition(b'"')[0].decode()
        line = memoryview(body + b"\n")
        try:
            while line:
                line = line[os.write(1, line):]
        except OSError:
            return 0
        time.sleep(max(0.0, at + interval - time.monotonic()))


def main(argv):
    if argv[0] == "follow":
        return follow(float(argv[1]), argv[2:])
    try:
        body = ask(argv)
    except Exception:  # любой сбой - повод посчитать самим, а не оставить читателя без ответа
        return 3
    if body is None:
        return 3
    try:
        sys.stdout.buffer.write(body)
        sys.stdout.buffer.flush()
    except OSError:
        # Иначе python при выходе допишет буфер ещё раз и сменит код на 120.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        return 4
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

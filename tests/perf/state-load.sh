#!/usr/bin/env bash
# tests/perf/state-load.sh [--requests N] [--if-changed]: цена опроса `ccfzf --state` раз в секунду.
#
# Печатает одну строку JSON:
#   requests         сколько запросов сделано
#   cpuPerRequestS   user+sys процессов `ccfzf --state` на запрос, без ssh; × 100 = % ядра
#   wallPerRequestS  время ответа
#   servicePid       служба состояния (serve/service.py) с тем же CCFZF_STATE_SOCKET, null - её нет
#   serviceCpuS      сколько процессора служба взяла за окно, 0 - её нет
#   windowS          длина окна
#   loadavg          загрузка машины за минуту, [до, после]
#   liveSessions     живых сессий в ответе
#   changedSessions  у скольких сессий за окно сменилась строка (кроме age)
#
# Зовёт ccfzf своего checkout: вариант «до» меряется этим же скриптом из другого worktree.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd -P)
exec python3 - "$root/ccfzf" "$@" <<'EOF'
import argparse, json, os, resource, subprocess, sys, time

ap = argparse.ArgumentParser(prog="state-load.sh")
ap.add_argument("script")
ap.add_argument("--requests", type=int, default=30)
ap.add_argument("--if-changed", action="store_true")
args = ap.parse_args()


def sock(env):
    return env.get("CCFZF_STATE_SOCKET") or "%s/ccfzf-state.sock" % (
        env.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid())


def service_pid():
    # По сокету, а не по каталогу: на pc-virt служб две (вторая - стенд minipc) из одного файла.
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open("/proc/%s/cmdline" % pid, "rb") as fh:
                argv = fh.read().decode("utf-8", "replace").split("\0")
            if not any(a.endswith("/serve/service.py") for a in argv[1:3]):
                continue
            with open("/proc/%s/environ" % pid, "rb") as fh:
                env = dict(p.split("=", 1) for p in fh.read().decode("utf-8", "replace").split("\0") if "=" in p)
        except OSError:
            continue
        if sock(env) == sock(os.environ):
            return int(pid)
    return None


def service_cpu(pid):
    if pid is None:
        return 0.0
    with open("/proc/%d/stat" % pid) as fh:
        f = fh.read().rsplit(")", 1)[1].split()
    return (int(f[11]) + int(f[12])) / os.sysconf("SC_CLK_TCK")


def ask(fp=""):
    cmd = [args.script, "--state"] + (["--if-changed", fp] if fp else [])
    return json.loads(subprocess.run(cmd, stdout=subprocess.PIPE, check=True).stdout)


def children_cpu():
    r = resource.getrusage(resource.RUSAGE_CHILDREN)
    return r.ru_utime + r.ru_stime


def rows(doc):
    return {s["id"]: {k: v for k, v in s.items() if k != "age"} for s in doc["sessions"]}


before = ask()
pid = service_pid()
load = [os.getloadavg()[0]]
fp = before["fingerprint"] if args.if_changed else ""
start, cpu, svc, wall = time.monotonic(), children_cpu(), service_cpu(pid), 0.0
for i in range(args.requests):
    # Такт пикера: у службы проверка зависит от времени, и запросы подряд показали бы не то.
    time.sleep(max(0, start + i - time.monotonic()))
    t = time.monotonic()
    doc = ask(fp)
    wall += time.monotonic() - t
    if args.if_changed:
        fp = doc.get("fingerprint") or fp
time.sleep(max(0, start + args.requests - time.monotonic()))
window, cpu, svc = time.monotonic() - start, children_cpu() - cpu, service_cpu(pid) - svc
load.append(os.getloadavg()[0])
after = ask()
old, new = rows(before), rows(after)
print(json.dumps({
    "requests": args.requests,
    "cpuPerRequestS": round(cpu / args.requests, 4),
    "wallPerRequestS": round(wall / args.requests, 4),
    "servicePid": pid,
    "serviceCpuS": round(svc, 3),
    "windowS": round(window, 1),
    "loadavg": [round(x, 2) for x in load],
    "liveSessions": sum(1 for s in after["sessions"] if s.get("live")),
    "changedSessions": sum(1 for k in old.keys() | new.keys() if old.get(k) != new.get(k)),
}))
EOF

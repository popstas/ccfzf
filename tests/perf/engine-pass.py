#!/usr/bin/env python3
"""tests/perf/engine-pass.py [--passes N] [--poll] [--profile]: цена прохода движка на живых данных и
его сверка с `ccfzf --state`.

Печатает одну строку JSON: процессор первого и тёплых проходов, цена проверки «ничего не менялось» и
проверки процессов, отличия от `ccfzf --state` (id сессий и верхние поля, где ответы разошлись).
Проход идёт раз в секунду, даже если входы не менялись: так цена не зависит от того, пишут ли агенты.
Ответы сравниваются дважды: сессия, что пишет прямо сейчас, меняется между двумя запросами сама.
`--poll` вместо этого зовёт `state()` раз в секунду, как служба под открытым списком: сколько проходов
понадобилось и какой процент ядра это стоило (без сокета и клиентов).
`--state` и движок пишут одни и те же файлы (дамп, памятку фактов).
"""
import argparse
import json
import os
import pathlib
import statistics
import subprocess
import sys
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(ROOT / "serve"))
from engine import Engine

# argv обёртки и свежий ответ для сверки - мимо службы состояния.
os.environ["CCFZF_STATE_SOCKET"] = ""


def wrapper_argv(flag):
    """argv, с которым обёртка зовёт блок: вместо python3 ей подставлен печатающий его скрипт."""
    with tempfile.TemporaryDirectory() as tmp:
        fake = pathlib.Path(tmp, "python3")
        fake.write_text('#!/bin/sh\ncat >/dev/null\nshift\nfor a; do printf "%s\\0" "$a"; done\n')
        fake.chmod(0o755)
        env = {**os.environ, "PATH": tmp + ":" + os.environ["PATH"]}
        out = subprocess.run([ROOT / "ccfzf", flag], env=env, stdout=subprocess.PIPE, check=True).stdout
    return out.decode().split("\0")[:-1]


def cpu(fn):
    at = time.process_time()
    fn()
    return time.process_time() - at


def diff(a, b):
    rows = [{s["id"]: s for s in o.pop("sessions")} for o in (a, b)]
    out = {k for k in rows[0].keys() | rows[1].keys() if rows[0].get(k) != rows[1].get(k)}
    # Отпечаток и время разойдутся всегда, когда разошлось хоть что-то.
    return out | {k for k in a.keys() | b.keys() if k not in ("generated", "fingerprint") and a.get(k) != b.get(k)}


ap = argparse.ArgumentParser()
ap.add_argument("--passes", type=int, default=30)
ap.add_argument("--poll", action="store_true")
ap.add_argument("--profile", action="store_true")
args = ap.parse_args()
eng = Engine(ROOT / "ccfzf", wrapper_argv("--state"), wrapper_argv("--dump"),
             {k: v for k, v in os.environ.items() if k.startswith("CCFZF_")})
load = [os.getloadavg()[0]]
cold = cpu(eng.state)


if args.poll:
    at, begin, done = time.process_time(), time.monotonic(), eng.passes
    fp = ""
    for i in range(args.passes):
        time.sleep(max(0, begin + i + 1 - time.monotonic()))
        fp = json.loads(eng.state(fp))["fingerprint"]
    print(json.dumps({
        "requests": args.passes, "passes": eng.passes - done,
        "corePct": round((time.process_time() - at) / (time.monotonic() - begin) * 100, 1),
        "loadavg": [round(x, 2) for x in (load[0], os.getloadavg()[0])]}))
    sys.exit()


def step():
    eng.dirty()
    eng.text = eng._pass("state")


warm, dirty, quiet, procs, differs = [], 0, [], [], []
for i in range(args.passes):
    time.sleep(1)
    dirty += eng.dirty()
    warm.append(cpu(step))
    quiet.append(cpu(eng.dirty))
    procs.append(cpu(eng._procs_changed))
    if i % 10 == 9:
        got = []
        for _ in range(2):
            mine = json.loads(eng.state())
            got.append(diff(mine, json.loads(subprocess.run([ROOT / "ccfzf", "--state"], stdout=subprocess.PIPE,
                                                           check=True).stdout)))
        differs += sorted(got[0] & got[1])
load.append(os.getloadavg()[0])
warm.sort()
print(json.dumps({
    "passes": len(warm), "coldS": round(cold, 3), "warmMeanS": round(statistics.mean(warm), 4),
    "warmMedianS": round(statistics.median(warm), 4), "warmMaxS": round(warm[-1], 4),
    "passesWithChanges": dirty, "dirtyMeanS": round(statistics.mean(quiet), 5),
    "procsMeanS": round(statistics.mean(procs), 4), "differs": differs,
    "watches": len(eng.files.wds), "loadavg": [round(x, 2) for x in load],
}))
if args.profile:
    import cProfile
    import pstats
    prof = cProfile.Profile()
    prof.runcall(step)
    pstats.Stats(prof).sort_stats("tottime").print_stats(25)

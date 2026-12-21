#!/usr/bin/env python3
"""Точность оценки контекста сразу после сжатия (context_estimate в
hooks/claude-wt-statusline.sh) на реальных транскриптах.

Для каждой границы сжатия (compact_boundary) с postTokens в транскриптах
~/.claude/projects/*/*.jsonl за --days дней «правда» — счёт первого запроса
основной ветки после границы (input + cache_creation + cache_read). С ней
сравниваются:
  - варианты постоянной части, посчитанные здесь же на Python (разбор);
  - НАСТОЯЩАЯ shell-функция context_estimate из hooks/claude-wt-statusline.sh
    на транскрипте, обрезанном по границе (до строки границы включительно), —
    из этого checkout и, с --old REF, из git-ревизии REF (до и после).

    .venv/bin/python cli/scripts/compact-estimate-eval.py --old origin/main

Запрос — ответ основной ветки с usage; строки с одним message.id — один запрос;
синтетические ответы Claude Code (model "<synthetic>", usage из нулей) — не
запросы.
"""
import argparse
import glob
import json
import os
import pathlib
import statistics as st
import subprocess
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parents[2]
HOOK = "hooks/claude-wt-statusline.sh"
RUN = ('source <(sed -n "/^context_estimate() {/,/^}/p" "$0"); '
       'context_estimate "$1" boundary')


def toks(u):
    return ((u.get('input_tokens') or 0) + (u.get('cache_creation_input_tokens') or 0)
            + (u.get('cache_read_input_tokens') or 0))


def is_req(x):
    m = x.get('message') or {}
    return (x.get('type') == 'assistant' and not x.get('isSidechain')
            and isinstance(m.get('usage'), dict) and m.get('model') != '<synthetic>')


def shell_estimate(script, path):
    out = subprocess.run(['bash', '-c', RUN, script, path], capture_output=True,
                         text=True, timeout=60).stdout.strip()
    return int(out) if out else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--days', type=int, default=30)
    ap.add_argument('--old', metavar='REF', help='git-ревизия старой функции для сравнения')
    ap.add_argument('--no-shell', action='store_true', help='только варианты на Python')
    ap.add_argument('--diff', action='store_true',
                    help='границы, где shell new расходится с py prev|min2')
    a = ap.parse_args()

    tmp = tempfile.TemporaryDirectory()
    scripts = {}
    if not a.no_shell:
        if a.old:
            old = pathlib.Path(tmp.name) / 'old.sh'
            old.write_bytes(subprocess.run(['git', '-C', str(ROOT), 'show', f'{a.old}:{HOOK}'],
                                           capture_output=True, check=True).stdout)
            scripts[f'shell {a.old}'] = str(old)
        scripts['shell new'] = str(ROOT / HOOK)
    cut = time.time() - a.days * 86400
    prefix = pathlib.Path(tmp.name) / 'prefix.jsonl'

    seen = set(); rows = []; firsts = {}; synth_last = 0; files = 0
    for f in glob.glob(os.path.expanduser('~/.claude/projects/*/*.jsonl')):
        if os.path.getmtime(f) < cut:
            continue
        L = []  # (запись, байт конца строки)
        pos = 0
        with open(f, 'rb') as fh:
            for raw in fh:
                pos += len(raw)
                try:
                    x = json.loads(raw)
                except Exception:
                    continue
                if isinstance(x, dict):
                    L.append((x, pos))
        files += 1
        # синтетический ответ последним — ветка «точное число» дала бы 0
        tail = [x for x, _ in L if (x.get('type') == 'assistant' and not x.get('isSidechain')
                and isinstance((x.get('message') or {}).get('usage'), dict))
                or (x.get('type') == 'system' and x.get('subtype') == 'compact_boundary')]
        if tail and (tail[-1].get('message') or {}).get('model') == '<synthetic>':
            synth_last += 1
        reqs = []; ids = set()
        for i, (x, _) in enumerate(L):
            if is_req(x):
                mid = x['message'].get('id')
                if mid is not None and mid in ids:
                    continue
                ids.add(mid); reqs.append((i, toks(x['message']['usage'])))
        if not reqs:
            continue
        first = reqs[0][1]
        mins = {n: min(t for _, t in reqs[:n]) for n in (2, 3, 5, 10)}
        firsts[f] = [t for _, t in reqs[:6]]
        prev = None; written = 0
        if scripts:
            prefix.write_bytes(b'')
        for i, (x, end) in enumerate(L):
            if not (x.get('type') == 'system' and x.get('subtype') == 'compact_boundary'):
                continue
            pt = (x.get('compactMetadata') or {}).get('postTokens')
            nxt = next((t for j, t in reqs if j > i), None)
            u = x.get('uuid')
            if isinstance(pt, (int, float)) and nxt and u not in seen:
                seen.add(u)
                r = dict(f=f, pt=pt, actual=nxt, first=first, prev=prev,
                         **{f'min{n}': v for n, v in mins.items()})
                if scripts:  # обрезанный транскрипт — префикс, дописывается по ходу
                    with open(f, 'rb') as src, open(prefix, 'ab') as dst:
                        src.seek(written); dst.write(src.read(end - written))
                    written = end
                    for name, s in scripts.items():
                        t0 = time.time()
                        r[name] = shell_estimate(s, str(prefix))
                        r[name + ' time'] = time.time() - t0
                rows.append(r)
            if isinstance(pt, (int, float)) and nxt and nxt - pt > 0:
                prev = nxt - pt

    print(f'{files} transcripts for {a.days} days, {len(rows)} unique compacts, '
          f'last reply synthetic: {synth_last}')
    print('| estimate | n | median | p10 | p90 | >25% | >10% |\n|---|---|---|---|---|---|---|')

    def rep(name, fn):
        e = sorted((fn(r) - r['actual']) / r['actual'] * 100 for r in rows if fn(r) is not None)
        if not e:
            return
        q = lambda p: e[int(p * (len(e) - 1))]
        print(f"| {name} | {len(e)} | {st.median(e):+.1f}% | {q(.1):+.1f}% | {q(.9):+.1f}% "
              f"| {sum(abs(v) > 25 for v in e)} | {sum(abs(v) > 10 for v in e)} |")

    rep('py first', lambda r: r['pt'] + r['first'])
    for n in (2, 3, 5, 10):
        rep(f'py min{n}', lambda r, n=n: r['pt'] + r[f'min{n}'])
    rep('py prev', lambda r: r['pt'] + r['prev'] if r['prev'] else None)
    rep('py prev|min2', lambda r: r['pt'] + (r['prev'] or r['min2']))
    rep('py prev|min3', lambda r: r['pt'] + (r['prev'] or r['min3']))
    for name in scripts:
        rep(name, lambda r, name=name: r[name])
    for name in scripts:
        ts = sorted((r[name + ' time'], r['f']) for r in rows)
        if ts:
            print(f'{name}: no estimate {sum(r[name] is None for r in rows)}, '
                  f'time median {st.median(t for t, _ in ts):.3f}s max {ts[-1][0]:.3f}s '
                  f'({os.path.basename(ts[-1][1])})')
    if a.diff and 'shell new' in scripts:
        for r in rows:
            py = r['pt'] + (r['prev'] or r['min2'])
            if r['shell new'] != py:
                print(f"diff {os.path.basename(r['f'])} pt={r['pt']} shell={r['shell new']} "
                      f"py={py} prev={r['prev']} min2={r['min2']} actual={r['actual']}")
    infl = [v for v in firsts.values() if len(v) > 1 and v[0] > v[1] * 1.2]
    print('files with first > 1.2*second:', len(infl), 'of', sum(len(v) > 1 for v in firsts.values()))


if __name__ == '__main__':
    main()

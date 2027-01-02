"""Хуки состояния сессии из hooks/: синтаксис и запись файлов на фикстуре stdin.

Каждый хук гоняется подпроцессом в подставном HOME и с урезанным PATH
(/usr/bin:/bin): так тест не зависит ни от каталога состояний живой машины, ни
от того, что стоит у неё в ~/bin. Транскрипт — маленький jsonl во временном
каталоге; финальный ответ в нём помечен `end_turn`, иначе stop выстаивал бы
всё ожидание дописи (STOP_WAIT_MS).
"""
import concurrent.futures
import contextlib
import json
import os
import pathlib
import signal
import subprocess
import sys
import tempfile
import time

try:
    import pytest
except ImportError:
    pytest = None

ROOT = pathlib.Path(__file__).resolve().parent.parent
HOOKS = ROOT / "hooks"
SID = "11111111-2222-4333-8444-555555555555"
PATH = "/usr/bin:/bin"


def transcript(path, prompt, answer, stop_reason="end_turn"):
    """Транскрипт из одного запроса человека и одного ответа агента."""
    rows = [
        {"type": "user", "message": {"role": "user", "content": prompt}},
        {"type": "assistant", "message": {
            "role": "assistant", "stop_reason": stop_reason,
            "content": [{"type": "text", "text": answer}]}},
    ]
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows),
                    encoding="utf-8")


class Home:
    """Временный HOME с каталогом проекта и транскриптом сессии."""

    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.cwd = self.root / "proj"
        self.cwd.mkdir()
        self.transcript = self.root / (SID + ".jsonl")
        self.state_dir = self.home / ".claude" / "claude-wt"

    def close(self):
        self.tmp.cleanup()

    def stdin(self, **extra):
        data = {"session_id": SID, "transcript_path": str(self.transcript),
                "cwd": str(self.cwd)}
        data.update(extra)
        return json.dumps(data, ensure_ascii=False)

    def run(self, script, *args, stdin="", env=None, timeout=10):
        full = {"HOME": str(self.home), "PATH": PATH, "LANG": "C.UTF-8"}
        full.update(env or {})
        return subprocess.run(["bash", str(HOOKS / script)] + list(args),
                              input=stdin, capture_output=True, text=True,
                              env=full, cwd=str(self.cwd), timeout=timeout)

    def state(self):
        return json.loads((self.state_dir / (SID + ".state.json")).read_text(encoding="utf-8"))


# Хуки — линуксовые: jq, GNU stat -c, /proc. Вне Linux или без jq их прогон
# не про этот репозиторий, а про машину.
SUPPORTED = sys.platform == "linux" and os.path.exists("/usr/bin/jq")
if pytest is not None:
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")


def test_start_writes_active_state_with_prompt():
    """UserPromptSubmit: active, запрос человека из stdin, отметка начала хода."""
    h = Home()
    try:
        transcript(h.transcript, "старый запрос", "Старый ответ агента целиком")
        res = h.run("wt-progress.sh", "start",
                    stdin=h.stdin(hook_event_name="UserPromptSubmit",
                                  prompt="Почини падающий тест"))
        assert res.returncode == 0, res.stderr
        out = json.loads(res.stdout)
        assert out["suppressOutput"] is True
        assert "\x1b]9;4;1;100" in out["terminalSequence"], "работа — залитый бар"
        st = h.state()
        assert st["state"] == "active"
        assert st["event"] == "start"
        assert st["prompt"] == "Почини падающий тест"
        assert st["turnAt"] > 0
        assert st["summary"] == "", "у работающей сессии текущей сводки нет"
        assert st["cwd"] == str(h.cwd)
    finally:
        h.close()


def test_stop_writes_review_with_summary():
    """Stop: review и сводка — первая содержательная строка ответа."""
    h = Home()
    try:
        transcript(h.transcript, "почини тест",
                   "Готово.\nТест починен, причина была в кодировке\n\nПодробности ниже.")
        t0 = time.time()
        res = h.run("wt-progress.sh", "stop", stdin=h.stdin(hook_event_name="Stop"))
        took = time.time() - t0
        assert res.returncode == 0, res.stderr
        st = h.state()
        assert st["state"] == "review"
        assert st["summary"] == "Готово. Тест починен, причина была в кодировке"
        assert st["lastSummary"] == st["summary"]
        assert st["prompt"] == "почини тест"
        assert took < 1.4, "end_turn в хвосте — ждать дописи незачем (%.2f с)" % took
    finally:
        h.close()


def test_stop_takes_summary_from_the_final_message():
    """Финальный ответ ещё не дописан: в хвосте `end_turn` прошлого хода, а он сам — в stdin."""
    h = Home()
    try:
        transcript(h.transcript, "прошлый запрос", "Прошлый ответ агента целиком")
        with h.transcript.open("a", encoding="utf-8") as f:
            for row in (
                    {"type": "user", "message": {"role": "user", "content": "почини"}},
                    {"type": "assistant", "message": {"role": "assistant", "stop_reason": "tool_use",
                     "content": [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {}}]}},
                    {"type": "user", "message": {"role": "user", "content": [
                        {"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]}}):
                f.write(json.dumps(row, ensure_ascii=False) + "\n")
        res = h.run("wt-progress.sh", "stop", stdin=h.stdin(
            hook_event_name="Stop",
            last_assistant_message="**Тест починен**, причина была в кодировке\n\nПодробности ниже."))
        assert res.returncode == 0, res.stderr
        st = h.state()
        assert st["summary"] == "Тест починен, причина была в кодировке"
        assert st["lastSummary"] == st["summary"]
    finally:
        h.close()


def test_ask_user_question_sets_question():
    """PreToolUse AskUserQuestion кладёт вопрос, PostToolUse той же команды снимает."""
    h = Home()
    try:
        transcript(h.transcript, "спроси", "Сейчас спрошу у человека")
        ask = {"questions": [{"question": "Какую ветку взять?", "header": "Ветка",
                              "options": []}]}
        res = h.run("wt-progress.sh", "tool-start",
                    stdin=h.stdin(hook_event_name="PreToolUse",
                                  tool_name="AskUserQuestion", tool_input=ask))
        assert res.returncode == 0, res.stderr
        assert h.state()["question"] == "Какую ветку взять?"
        res = h.run("wt-progress.sh", "tool-done",
                    stdin=h.stdin(hook_event_name="PostToolUse",
                                  tool_name="AskUserQuestion", tool_input=ask))
        assert res.returncode == 0, res.stderr
        assert h.state()["question"] == ""
    finally:
        h.close()


def _pr_stop(h, sid, branch, answer, answer_in_stdin=None, no_transcript=False):
    """Stop сессии sid с ответом answer в репозитории o/r на ветке branch; вернуть её pr_url."""
    git = ["git", "-C", str(h.cwd), "-c", "user.name=t", "-c", "user.email=t@example.com"]
    env = {"HOME": str(h.home), "PATH": PATH}
    if not (h.cwd / ".git").exists():
        for cmd in (["init", "-q"], ["remote", "add", "origin", "git@github.com:o/r.git"],
                    ["commit", "-qm", "init", "--allow-empty"]):
            subprocess.run(git + cmd, check=True, env=env)
    subprocess.run(git + ["checkout", "-q", "-B", branch], check=True, env=env)
    path = h.root / (sid + ".jsonl")
    if not no_transcript:
        transcript(path, "сделай", answer)
    extra = {"last_assistant_message": answer_in_stdin} if answer_in_stdin else {}
    res = h.run("wt-progress.sh", "stop", stdin=h.stdin(
        hook_event_name="Stop", session_id=sid, transcript_path=str(path), **extra))
    assert res.returncode == 0, res.stderr
    return json.loads((h.state_dir / (sid + ".state.json")).read_text(encoding="utf-8"))["pr_url"]


def test_pr_link_of_a_not_yet_written_answer_is_seen():
    """Ссылка на PR есть только в ответе из stdin: до транскрипта он ещё не дошёл."""
    h = Home()
    try:
        url = "https://github.com/o/r/pull/7"
        assert _pr_stop(h, SID, "feat/x", "сделано, PR открою", answer_in_stdin="Готово: " + url) == url
    finally:
        h.close()


def test_pr_link_of_the_answer_is_seen_without_a_transcript():
    h = Home()
    try:
        url = "https://github.com/o/r/pull/9"
        assert _pr_stop(h, SID, "feat/x", "не пишется", answer_in_stdin="Готово: " + url, no_transcript=True) == url
    finally:
        h.close()


def test_pr_map_is_not_used_on_the_main_branch():
    """main и master общие: PR из карты чужой, а свой держится из прошлой записи сессии."""
    for branch in ("main", "master"):
        h = Home()
        try:
            foreign, own = "https://github.com/o/r/pull/1", "https://github.com/o/r/pull/2"
            h.state_dir.mkdir(parents=True)
            pr_map = h.state_dir / "prs.json"
            pr_map.write_text(json.dumps({"%s#%s" % (h.cwd, branch): {"url": foreign, "updated": 1}}))
            before = pr_map.read_text()
            assert _pr_stop(h, SID, branch, "Без ссылки") == ""
            assert _pr_stop(h, SID, branch, "Открыл " + own) == own
            assert _pr_stop(h, SID, branch, "Ссылка уже ушла из хвоста") == own
            assert pr_map.read_text() == before, "карта на главной ветке не пишется"
        finally:
            h.close()


def test_pr_map_still_shares_the_pr_of_a_feature_branch():
    h = Home()
    try:
        url = "https://github.com/o/r/pull/3"
        assert _pr_stop(h, SID, "feat/x", "Открыл " + url) == url
        assert _pr_stop(h, "99999999-2222-4333-8444-555555555555", "feat/x", "Продолжаю") == url
    finally:
        h.close()


def test_subagent_does_not_hide_the_permission_request_of_the_main_thread():
    """Главный поток стоит на запросе разрешения, фоновый субагент работает: question остаётся.

    Без него менеджер не возвращал кнопку скрытой сессии. Разрешение, спрошенное самим субагентом,
    снимает он же: у главного потока тогда нет незакрытого вызова.
    """
    h = Home()
    try:
        transcript(h.transcript, "q", "Ответ агента подлиннее")

        def hook(event, name, **extra):
            res = h.run("wt-progress.sh", event, stdin=h.stdin(hook_event_name=name, **extra))
            assert res.returncode == 0, res.stderr
            return h.state()["state"]

        def pre(tool, **extra):
            return hook("tool-start", "PreToolUse", tool_name=tool, **extra)

        def post(tool, **extra):
            return hook("tool-done", "PostToolUse", tool_name=tool, **extra)

        def ask():
            return hook("attention", "Notification", message="Claude needs your permission")

        sub = {"agent_id": "a1"}
        hook("start", "UserPromptSubmit", prompt="запусти")
        pre("Agent"), post("Agent"), pre("Bash")
        pre("Read", **sub)
        assert ask() == "question"
        assert post("Read", **sub) == "question"
        assert pre("Read", **sub) == "question"
        assert post("Bash") == "active", "разрешили - вызов главного потока снимает вопрос"
        # Субагент спрашивает сам, у главного потока незакрытых вызовов нет.
        pre("Bash", **sub)
        assert ask() == "question"
        assert post("Bash", **sub) == "active"
        # Foreground-субагент: вызов Agent открыт, но ждут не его.
        pre("Agent"), pre("Bash", **sub)
        assert ask() == "question"
        assert post("Bash", **sub) == "active"
        # Отказ прерывает ход без PostToolUse: следующий промпт всё снимает.
        post("Agent"), pre("Bash"), ask()
        assert hook("start", "UserPromptSubmit", prompt="дальше") == "active"
        pre("Read", **sub)
        assert ask() == "question"
        assert post("Read", **sub) == "active"
        # Упавший вызов PostToolUse не присылает - только tool_result в транскрипте.
        pre("Bash", tool_use_id="toolu_fail"), pre("Agent"), post("Agent")
        with open(str(h.transcript), "a") as f:
            f.write('{"type":"tool_result","tool_use_id":"toolu_fail","is_error":true}\n')
        pre("Bash", **sub)
        assert ask() == "question"
        assert post("Bash", **sub) == "active"
        # Предел (docs/hooks.md): спрашивает фоновый субагент, а главный поток работает - его
        # события без agent_id пишут поверх.
        pre("Bash", **sub)
        assert ask() == "question"
        assert pre("Read") == "active"
    finally:
        h.close()


def test_start_prunes_old_toolpending_marks():
    h = Home()
    try:
        d = h.state_dir
        d.mkdir(parents=True, exist_ok=True)
        old, fresh = d / "dead.toolpending", d / "live.toolpending"
        old.touch(), fresh.touch()
        week = time.time() - 9 * 86400
        os.utime(str(old), (week, week))
        res = h.run("wt-progress.sh", "start", stdin=h.stdin(hook_event_name="UserPromptSubmit", prompt="x"))
        assert res.returncode == 0, res.stderr
        assert not old.exists() and fresh.exists()
    finally:
        h.close()


def test_start_prunes_old_temp_files_of_killed_writers():
    """Хук убит между записью временного файла и `mv`: `<id>.*.json.<pid>` убрать больше некому."""
    h = Home()
    try:
        d = h.state_dir
        d.mkdir(parents=True, exist_ok=True)
        old, fresh = d / "dead.status.json.123", d / "live.status.json.456"
        old.touch(), fresh.touch()
        week = time.time() - 9 * 86400
        os.utime(str(old), (week, week))
        res = h.run("wt-progress.sh", "start", stdin=h.stdin(hook_event_name="UserPromptSubmit", prompt="x"))
        assert res.returncode == 0, res.stderr
        assert not old.exists() and fresh.exists()
    finally:
        h.close()


def test_statusline_keeps_cents_apart_from_the_whole_dollars():
    """$0.4049 — целый `costUsd` 0 (как прежде), `costUsdExact` с центами."""
    h = Home()
    try:
        stub = h.root / "bin"
        stub.mkdir()
        (stub / "ccstatusline").write_text("#!/bin/sh\ncat >/dev/null\n")
        (stub / "ccstatusline").chmod(0o755)
        res = h.run("claude-wt-statusline.sh", stdin=h.stdin(cost={"total_cost_usd": 0.4049}),
                    env={"PATH": "%s:%s" % (stub, PATH)})
        assert res.returncode == 0, res.stderr
        status = json.loads((h.state_dir / (SID + ".status.json")).read_text())
        assert status["costUsd"] == 0 and status["costUsdExact"] == 0.4, status
    finally:
        h.close()


def test_statusline_numbers_reach_state():
    """Статуслайн кладёт деньги и контекст рядом, wt-progress переносит их в state.json."""
    h = Home()
    try:
        transcript(h.transcript, "q", "Ответ агента подлиннее")
        status_in = h.stdin(cost={"total_cost_usd": 3.6},
                            context_window={"context_window_size": 200000,
                                            "total_input_tokens": 90000,
                                            "total_output_tokens": 10000})
        # Режим statusLine: вход уходит подставному ccstatusline, его вывод — наружу.
        stub = h.root / "bin"
        stub.mkdir()
        (stub / "ccstatusline").write_text("#!/bin/sh\ncat >/dev/null\necho STATUS-LINE\n")
        (stub / "ccstatusline").chmod(0o755)
        res = h.run("claude-wt-statusline.sh", stdin=status_in,
                    env={"PATH": "%s:%s" % (stub, PATH)})
        assert res.returncode == 0, res.stderr
        assert res.stdout.strip() == "STATUS-LINE"
        status = json.loads((h.state_dir / (SID + ".status.json")).read_text())
        assert status["costUsd"] == 4
        assert status["costUsdExact"] == 3.6
        assert status["contextPct"] == 50
        res = h.run("wt-progress.sh", "start",
                    stdin=h.stdin(hook_event_name="UserPromptSubmit", prompt="дальше"))
        assert res.returncode == 0, res.stderr
        st = h.state()
        assert st["costUsd"] == 4
        assert st["contextPct"] == 50
        # Точное поле — только в status.json: валидатор state.json обнулил бы дробное.
        assert "costUsdExact" not in st
    finally:
        h.close()


def test_statusline_hook_mode_keeps_numbers():
    """--hook со входом хука (без cost и context_window) не обнуляет status.json."""
    h = Home()
    try:
        h.state_dir.mkdir(parents=True)
        status = h.state_dir / (SID + ".status.json")
        status.write_text(json.dumps({"sessionId": SID, "costUsd": 7, "contextPct": 42,
                                      "updated": 1}))
        old = time.time() - 60
        os.utime(str(status), (old, old))
        res = h.run("claude-wt-statusline.sh", "--hook",
                    stdin=h.stdin(hook_event_name="UserPromptSubmit", prompt="дальше"))
        assert res.returncode == 0, res.stderr
        assert res.stdout == "", "в --hook stdout уходит в контекст модели"
        kept = json.loads(status.read_text())
        assert kept["costUsd"] == 7 and kept["contextPct"] == 42, kept
    finally:
        h.close()

def compacted_transcript(path, tail="boundary"):
    """Транскрипт: первый ответ 50k (постоянная часть, меньший из двух), ответ 180k, затем
    граница сжатия с postTokens 30k — либо, при tail="reply", ещё ответ 70k
    после неё (возобновлённая сессия)."""
    def reply(total, **extra):
        return dict({"type": "assistant", "message": {"role": "assistant", "usage": {
            "input_tokens": 10, "cache_creation_input_tokens": 0,
            "cache_read_input_tokens": total - 10, "output_tokens": 0}}}, **extra)
    rows = [{"type": "user", "message": {"role": "user", "content": "q"}},
            reply(50000), reply(999999, isSidechain=True), reply(180000),
            {"type": "system", "subtype": "compact_boundary",
             "compactMetadata": {"trigger": "manual", "preTokens": 180000, "postTokens": 30000}},
            {"type": "user", "isCompactSummary": True, "message": {"role": "user", "content": "s"}}]
    if tail == "reply":
        rows.append(reply(70000))
    path.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")


def cost_statusline(h, cost, pid=None, age=60):
    """Перерисовка статуслайна процессом `pid` со счётчиком `cost`; `age` — сколько
    секунд назад писан прошлый status.json (MIN_AGE = 5)."""
    stub = h.root / "bin"
    stub.mkdir(exist_ok=True)
    (stub / "ccstatusline").write_text("#!/bin/sh\ncat >/dev/null\n")
    (stub / "ccstatusline").chmod(0o755)
    status = h.state_dir / (SID + ".status.json")
    if status.exists():
        old = time.time() - age
        os.utime(str(status), (old, old))
    env = {"PATH": "%s:%s" % (stub, PATH)}
    if pid is not None:
        env["CLAUDE_PID"] = str(pid)
    extra = {} if cost is None else {"cost": {"total_cost_usd": cost}}
    res = h.run("claude-wt-statusline.sh", env=env, stdin=h.stdin(**extra))
    assert res.returncode == 0 and res.stderr == "", res.stderr
    return json.loads(status.read_text())


@contextlib.contextmanager
def claude_processes(count):
    """`count` живых процессов: статуслайн берёт из /proc время старта."""
    procs = [subprocess.Popen(["sleep", "60"]) for _ in range(count)]
    try:
        yield [p.pid for p in procs]
    finally:
        for p in procs:
            p.kill()
            p.wait()


def costs(h, pid, *readings):
    return [cost_statusline(h, r, pid)["costUsdExact"] for r in readings]


def test_statusline_cost_survives_a_killed_process():
    """kill -9: счётчик откатывается к последнему чистому выходу (5.61), а не в
    ноль. Переносится только потерянное — без второго счёта восстановленного."""
    h = Home()
    try:
        with claude_processes(2) as (first, second):
            assert costs(h, first, 5.61, 6.61) == [5.61, 6.61]
            assert costs(h, second, 5.61, 5.70) == [6.61, 6.70]
            assert cost_statusline(h, 5.70, second)["costUsd"] == 7, "целый — тоже сумма"
    finally:
        h.close()


def test_statusline_cost_survives_two_kills_without_a_clean_exit():
    """Чистого выхода не было: новый процесс считает с нуля, 0 решает сразу."""
    h = Home()
    try:
        with claude_processes(3) as (first, second, third):
            assert costs(h, first, 10) == [10]
            assert costs(h, second, 0, 3) == [10, 13]
            assert costs(h, third, 0, 2) == [13, 15]
    finally:
        h.close()


def test_statusline_cost_is_not_doubled_by_a_clean_resume():
    h = Home()
    try:
        with claude_processes(2) as (first, second):
            assert costs(h, first, 4.0) == [4.0]
            assert costs(h, second, 4.0, 5.0) == [4.0, 5.0]
    finally:
        h.close()


def test_statusline_clean_resume_after_a_kill_keeps_the_carry():
    """Процесс с переносом вышел чисто, потратив после последней записи: восстановленный
    счётчик (3) больше виденного (2), но перенос 5 остаётся."""
    h = Home()
    try:
        with claude_processes(3) as (first, second, third):
            assert costs(h, first, 5.0) == [5.0]
            assert costs(h, second, 0, 2.0) == [5.0, 7.0]
            os.kill(second, signal.SIGKILL)
            os.waitpid(second, 0)  # зомби ещё числится в /proc
            st = cost_statusline(h, 3.0, third)
            assert (st["costUsdExact"], st["costCarry"]) == (8.0, 5.0), st
    finally:
        h.close()


def test_statusline_clean_resume_carries_no_rounding():
    """Прежняя сумма хранится в центах, счётчик точнее: хвост округления не
    перенос, иначе он копился бы с каждым перезапуском."""
    h = Home()
    try:
        with claude_processes(3) as (first, second, third):
            costs(h, first, 0.00707)
            assert cost_statusline(h, 0.00707, second)["costCarry"] == 0
            assert cost_statusline(h, 0.00707, third)["costCarry"] == 0
    finally:
        h.close()


def test_statusline_late_smaller_reading_is_not_a_restart():
    """Тот же процесс, меньшее число (поздняя запись): перенос не меняется."""
    h = Home()
    try:
        with claude_processes(2) as (first, second):
            assert costs(h, first, 5.0, 4.9, 5.0) == [5.0, 4.9, 5.0]
            assert costs(h, second, 0, 2.0, 1.9, 2.0) == [5.0, 7.0, 6.9, 7.0]
    finally:
        h.close()


def test_statusline_cost_of_an_old_status_file():
    """Файл без признака процесса (сессии в минуту выкатки) — смена процесса:
    у того же счётчика перенос 0, у откатившегося — разница."""
    h = Home()
    try:
        h.state_dir.mkdir(parents=True)
        status = h.state_dir / (SID + ".status.json")
        with claude_processes(1) as (pid,):
            for old, reading, want in (({"costUsdExact": 3.0}, 3.2, 3.2),
                                       ({"costUsdExact": 3.0}, 1.0, 3.0),
                                       ({"costUsd": 3}, 1.0, 3.0)):
                status.write_text(json.dumps(old))
                assert cost_statusline(h, reading, pid)["costUsdExact"] == want, old
    finally:
        h.close()


def test_statusline_cost_without_a_usable_status_file():
    """Нет файла, битый файл, чужие типы — показание как есть."""
    h = Home()
    try:
        with claude_processes(1) as (pid,):
            assert costs(h, pid, 1.5) == [1.5], "файла не было"
            status = h.state_dir / (SID + ".status.json")
            for broken in ("{oops", "[1]", '{"costUsdExact":"7","costCarry":"x"}'):
                status.write_text(broken)
                assert costs(h, pid, 1.5) == [1.5], broken
    finally:
        h.close()


def test_statusline_cost_keeps_the_carry_when_the_process_is_unknown():
    """Нет CLAUDE_PID, /proc не читается или во входе нет cost — перенос и признак
    процесса остаются прежними."""
    h = Home()
    try:
        with claude_processes(2) as (first, second):
            costs(h, first, 10)
            before = cost_statusline(h, 0, second)
            for pid in (None, 999999999):
                st = cost_statusline(h, 1.0, pid)
                assert st["costUsdExact"] == 11.0, pid
                assert st["costProc"] == before["costProc"], pid
            st = cost_statusline(h, None, first)
            assert st["costCarry"] == 10 and st["costProc"] == before["costProc"]
            assert costs(h, second, 2.0) == [12.0]
    finally:
        h.close()


def test_statusline_process_change_skips_the_throttle():
    """Первое показание нового процесса пишется и в MIN_AGE: к следующей
    перерисовке в нём уже был бы новый расход, и он ушёл бы из переноса."""
    h = Home()
    try:
        with claude_processes(2) as (first, second):
            costs(h, first, 5.0)
            assert cost_statusline(h, 1.0, second, age=0)["costCarry"] == 4.0
            assert cost_statusline(h, 2.0, second, age=0)["costUsdExact"] == 5.0, "тот же — троттлинг"
    finally:
        h.close()


def test_statusline_parallel_calls_after_a_restart_carry_once():
    """Перенос не накапливается, а выводится из прежней суммы: второй вызов даёт то
    же, прочитал он старый файл или уже новый."""
    h = Home()
    try:
        with claude_processes(2) as (first, second):
            status = h.state_dir / (SID + ".status.json")
            for _ in range(5):
                status.unlink(missing_ok=True)
                costs(h, first, 6.61)
                with concurrent.futures.ThreadPoolExecutor(4) as pool:
                    list(pool.map(lambda _: cost_statusline(h, 5.61, second, age=0), range(4)))
                st = json.loads(status.read_text())
                assert st["costUsdExact"] == 6.61 and st["costCarry"] == 1.0, st
    finally:
        h.close()


def test_statusline_compact_keeps_the_carry():
    h = Home()
    try:
        compacted_transcript(h.transcript)
        h.state_dir.mkdir(parents=True)
        status = h.state_dir / (SID + ".status.json")
        status.write_text(json.dumps({"sessionId": SID, "costUsd": 7, "costUsdExact": 6.61,
                                      "costCarry": 1.0, "costProc": "1:2",
                                      "contextSize": 1000000, "updated": 1}))
        res = h.run("claude-wt-statusline.sh", "--compact", SID, str(h.transcript))
        assert res.returncode == 0, res.stderr
        st = json.loads(status.read_text())
        assert st["contextPct"] == 8, st
        assert (st["costUsdExact"], st["costCarry"], st["costProc"]) == (6.61, 1.0, "1:2")
    finally:
        h.close()


def statusline(h, **context_window):
    stub = h.root / "bin"
    stub.mkdir(exist_ok=True)
    (stub / "ccstatusline").write_text("#!/bin/sh\ncat >/dev/null\necho STATUS-LINE\n")
    (stub / "ccstatusline").chmod(0o755)
    status = h.state_dir / (SID + ".status.json")
    if status.exists():  # MIN_AGE: свежий файл статуслайн не переписывает
        old = time.time() - 60
        os.utime(str(status), (old, old))
    res = h.run("claude-wt-statusline.sh", env={"PATH": "%s:%s" % (stub, PATH)},
                stdin=h.stdin(cost={"total_cost_usd": 2}, context_window=context_window))
    assert res.returncode == 0, res.stderr
    return json.loads(status.read_text())


def test_statusline_estimates_context_after_compact():
    """Нули после /compact: процент по транскрипту — postTokens + меньший из первых двух запросов."""
    h = Home()
    try:
        compacted_transcript(h.transcript)
        st = statusline(h, context_window_size=1000000, total_input_tokens=0,
                        total_output_tokens=0, used_percentage=0)
        assert st["contextPct"] == 8 and st["contextSize"] == 1000000, st  # 30k + 50k
        compacted_transcript(h.transcript, tail="reply")
        assert statusline(h, context_window_size=1000000, total_input_tokens=0,
                          total_output_tokens=0)["contextPct"] == 7  # 70k, как есть
        st = statusline(h, context_window_size=1000000, total_input_tokens=108900,
                        total_output_tokens=0, used_percentage=27)
        assert st["contextPct"] == 11, "от окна, а не от окна автосжатия"
        h.transcript.write_text("", encoding="utf-8")
        assert statusline(h, context_window_size=1000000, total_input_tokens=0,
                          total_output_tokens=0)["contextPct"] == 0, "новая сессия"
    finally:
        h.close()


def test_postcompact_puts_estimate_into_state():
    """PostCompact пересчитывает status.json, и state.json не держит процент до сжатия."""
    h = Home()
    try:
        compacted_transcript(h.transcript)
        h.state_dir.mkdir(parents=True)
        status = h.state_dir / (SID + ".status.json")
        status.write_text(json.dumps({"sessionId": SID, "costUsd": 5, "contextPct": 18,
                                      "contextSize": 1000000, "updated": 1}))
        for hook in ("PreCompact", "PostCompact"):
            res = h.run("wt-progress.sh", "compact",
                        stdin=h.stdin(hook_event_name=hook, trigger="manual"))
            assert res.returncode == 0 and res.stderr == "", res.stderr
        assert json.loads(status.read_text())["contextPct"] == 8
        st = h.state()
        assert st["contextPct"] == 8 and st["costUsd"] == 5, st
    finally:
        h.close()


def test_postcompact_without_boundary_keeps_status():
    """Границы сжатия в хвосте нет (или окно неизвестно) — status.json не трогается."""
    h = Home()
    try:
        compacted_transcript(h.transcript, tail="reply")
        h.state_dir.mkdir(parents=True)
        status = h.state_dir / (SID + ".status.json")
        before = json.dumps({"sessionId": SID, "costUsd": 5, "contextPct": 18,
                             "contextSize": 1000000, "updated": 1})
        status.write_text(before)
        res = h.run("wt-progress.sh", "compact",
                    stdin=h.stdin(hook_event_name="PostCompact", trigger="auto"))
        assert res.returncode == 0, res.stderr
        assert status.read_text() == before
        compacted_transcript(h.transcript)
        old = json.dumps({"sessionId": SID, "costUsd": 5, "contextPct": 18, "updated": 1})
        status.write_text(old)
        res = h.run("wt-progress.sh", "compact",
                    stdin=h.stdin(hook_event_name="PostCompact", trigger="auto"))
        assert res.returncode == 0, res.stderr
        assert status.read_text() == old, "без contextSize процент не посчитать"
    finally:
        h.close()


def statusline_model(h, model, age=60):
    """Перерисовка статуслайна с model.id; `age` — сколько секунд назад писан
    прошлый status.json (MIN_AGE = 5)."""
    stub = h.root / "bin"
    stub.mkdir(exist_ok=True)
    (stub / "ccstatusline").write_text("#!/bin/sh\ncat >/dev/null\necho STATUS-LINE\n")
    (stub / "ccstatusline").chmod(0o755)
    status = h.state_dir / (SID + ".status.json")
    if status.exists():
        old = time.time() - age
        os.utime(str(status), (old, old))
    extra = {"model": {"id": model, "display_name": "X"}} if model is not None else {}
    res = h.run("claude-wt-statusline.sh", env={"PATH": "%s:%s" % (stub, PATH)},
                stdin=h.stdin(cost={"total_cost_usd": 2},
                              context_window={"context_window_size": 200000,
                                              "total_input_tokens": 20000}, **extra))
    assert res.returncode == 0, res.stderr
    assert res.stdout.strip() == "STATUS-LINE"
    return json.loads(status.read_text())


def test_statusline_writes_the_model():
    """model.id едет в status.json как есть; нет его — нет и поля."""
    h = Home()
    try:
        assert statusline_model(h, "claude-opus-5-5[1m]")["model"] == "claude-opus-5-5[1m]"
        assert "model" not in statusline_model(h, None)
        assert "model" not in statusline_model(h, "")
    finally:
        h.close()


def test_statusline_model_change_skips_the_throttle():
    """/model перерисовывает строку один раз: смена модели пишется и в MIN_AGE,
    а та же модель в MIN_AGE файл не трогает."""
    h = Home()
    try:
        statusline_model(h, "claude-sonnet-5-5")
        status = h.state_dir / (SID + ".status.json")
        before = status.read_text()
        statusline_model(h, "claude-sonnet-5-5", age=0)
        assert status.read_text() == before, "та же модель — троттлинг как был"
        assert statusline_model(h, "claude-opus-5-5[1m]", age=0)["model"] == "claude-opus-5-5[1m]"
        # Без модели во входе свежий файл не трогается.
        before = status.read_text()
        statusline_model(h, None, age=0)
        assert status.read_text() == before
    finally:
        h.close()


def test_hook_and_compact_keep_the_model():
    """--hook (вход хука без модели) и --compact (пересчёт процента) модель не стирают."""
    h = Home()
    try:
        compacted_transcript(h.transcript)
        h.state_dir.mkdir(parents=True)
        status = h.state_dir / (SID + ".status.json")
        status.write_text(json.dumps({"sessionId": SID, "costUsd": 5, "contextPct": 18,
                                      "contextSize": 1000000, "model": "claude-fable-5-2",
                                      "updated": 1}))
        old = time.time() - 60
        os.utime(str(status), (old, old))
        res = h.run("claude-wt-statusline.sh", "--hook",
                    stdin=h.stdin(hook_event_name="UserPromptSubmit", prompt="дальше"))
        assert res.returncode == 0, res.stderr
        assert json.loads(status.read_text())["model"] == "claude-fable-5-2"
        res = h.run("wt-progress.sh", "compact",
                    stdin=h.stdin(hook_event_name="PostCompact", trigger="manual"))
        assert res.returncode == 0, res.stderr
        kept = json.loads(status.read_text())
        assert kept["contextPct"] == 8 and kept["model"] == "claude-fable-5-2", kept
        st = h.state()
        assert st["model"] == "claude-fable-5-2" and st["modelFamily"] == "fable", st
    finally:
        h.close()


# Та же таблица, что в test_exec_model.FAMILIES: разбор в jq обязан совпадать с
# model_family в ccfzf.
MODEL_FAMILIES = [
    ("claude-opus-5-5[1m]", "opus"),
    ("claude-sonnet-5-5", "sonnet"),
    ("claude-haiku-5-5", "haiku"),
    ("claude-fable-5-2", "fable"),
    ("claude-Mythos-1", "mythos"),
    ("claude-3-5-sonnet-20241022", None),
    ("claude-haiku", None),
    ("gpt-5.2", None),
]


def test_model_and_family_reach_state():
    h = Home()
    try:
        transcript(h.transcript, "q", "Ответ")
        h.state_dir.mkdir(parents=True)
        status = h.state_dir / (SID + ".status.json")
        for model, fam in MODEL_FAMILIES:
            status.write_text(json.dumps({"sessionId": SID, "costUsd": 1, "contextPct": 3,
                                          "model": model, "updated": 1}))
            res = h.run("wt-progress.sh", "tool-start",
                        stdin=h.stdin(hook_event_name="PreToolUse", tool_name="Bash"))
            assert res.returncode == 0, res.stderr
            st = h.state()
            assert st["model"] == model, (model, st)
            assert st.get("modelFamily") == fam, (model, st)
    finally:
        h.close()


def test_state_keeps_the_model_when_status_has_none():
    """status.json без модели (статуслайн старой версии) — модель прошлой записи остаётся;
    нет её нигде — полей нет."""
    h = Home()
    try:
        transcript(h.transcript, "q", "Ответ")
        h.state_dir.mkdir(parents=True)
        status = h.state_dir / (SID + ".status.json")
        status.write_text(json.dumps({"sessionId": SID, "costUsd": 1, "contextPct": 3, "updated": 1}))
        res = h.run("wt-progress.sh", "start",
                    stdin=h.stdin(hook_event_name="UserPromptSubmit", prompt="дальше"))
        assert res.returncode == 0, res.stderr
        st = h.state()
        assert "model" not in st and "modelFamily" not in st, st
        status.write_text(json.dumps({"sessionId": SID, "model": "claude-haiku-5-5", "updated": 1}))
        h.run("wt-progress.sh", "tool-start",
              stdin=h.stdin(hook_event_name="PreToolUse", tool_name="Bash"))
        status.write_text(json.dumps({"sessionId": SID, "costUsd": 1, "updated": 1}))
        h.run("wt-progress.sh", "tool-done",
              stdin=h.stdin(hook_event_name="PostToolUse", tool_name="Bash"))
        st = h.state()
        assert st["model"] == "claude-haiku-5-5" and st["modelFamily"] == "haiku", st
        status.unlink()
        h.run("wt-progress.sh", "tool-start",
              stdin=h.stdin(hook_event_name="PreToolUse", tool_name="Bash"))
        assert h.state()["model"] == "claude-haiku-5-5"
    finally:
        h.close()


def test_agent_state_writes_meta():
    """SessionStart: meta.json с id, каталогом, транскриптом и источником."""
    h = Home()
    try:
        res = h.run("claude-wt-agent-state.sh", "session",
                    stdin=h.stdin(hook_event_name="SessionStart", source="startup"))
        assert res.returncode == 0, res.stderr
        assert res.stdout == ""
        meta = json.loads((h.state_dir / (SID + ".meta.json")).read_text())
        assert meta["sessionId"] == SID
        assert meta["cwd"] == str(h.cwd)
        assert meta["transcript"] == str(h.transcript)
        assert meta["source"] == "startup"
        assert meta["started"] > 0
    finally:
        h.close()


def test_agent_state_compact_source():
    """PostCompact без .source пишет source=compact, а не пустую строку."""
    h = Home()
    try:
        res = h.run("claude-wt-agent-state.sh", "session",
                    stdin=h.stdin(hook_event_name="PostCompact", trigger="auto"))
        assert res.returncode == 0, res.stderr
        meta = json.loads((h.state_dir / (SID + ".meta.json")).read_text())
        assert meta["source"] == "compact"
    finally:
        h.close()


# Подставной ccfzf: медленный, чтобы было видно, что хук его не ждёт, и
# пишущий свой argv в файл, чтобы было видно, что он вообще вызван.
FAKE_CCFZF = """#!/bin/sh
sleep "${FAKE_SLEEP:-0}"
printf '%s\\n' "$*" > "$FAKE_OUT"
"""


def fake_clone(root):
    """Клон в миниатюре: hooks/ccfzf-dump.sh и подставной ccfzf рядом."""
    clone = root / "clone"
    (clone / "hooks").mkdir(parents=True)
    (clone / "hooks" / "ccfzf-dump.sh").write_bytes((HOOKS / "ccfzf-dump.sh").read_bytes())
    fake = clone / "ccfzf"
    fake.write_text(FAKE_CCFZF)
    fake.chmod(0o755)
    return clone


def wait_for(path, seconds=5):
    deadline = time.time() + seconds
    while time.time() < deadline:
        if path.exists() and path.read_text():
            return path.read_text()
        time.sleep(0.05)
    raise AssertionError("%s так и не появился" % path)


def test_dump_hook_runs_sibling_ccfzf_in_background():
    """Через симлинк в ~/.claude/hooks хук находит ccfzf своего клона и не ждёт его."""
    h = Home()
    try:
        clone = fake_clone(h.root)
        link_dir = h.home / ".claude" / "hooks"
        link_dir.mkdir(parents=True)
        link = link_dir / "ccfzf-dump.sh"
        link.symlink_to(clone / "hooks" / "ccfzf-dump.sh")
        out = h.root / "argv.txt"
        t0 = time.time()
        res = subprocess.run(["bash", str(link)], input=h.stdin(hook_event_name="SessionStart"),
                             capture_output=True, text=True, timeout=10,
                             env={"HOME": str(h.home), "PATH": PATH,
                                  "FAKE_SLEEP": "2", "FAKE_OUT": str(out)})
        took = time.time() - t0
        assert res.returncode == 0, res.stderr
        assert res.stdout == "", "вывод SessionStart уходит в контекст модели"
        assert took < 1.0, "хук ждал ccfzf или держал его пайп (%.2f с)" % took
        assert wait_for(out).strip() == "--dump"
    finally:
        h.close()


def test_dump_hook_env_override():
    """CCFZF_BIN перебивает ccfzf клона."""
    h = Home()
    try:
        fake = h.root / "my-ccfzf"
        fake.write_text(FAKE_CCFZF)
        fake.chmod(0o755)
        out = h.root / "argv.txt"
        res = h.run("ccfzf-dump.sh", stdin=h.stdin(),
                    env={"CCFZF_BIN": str(fake), "FAKE_OUT": str(out)})
        assert res.returncode == 0, res.stderr
        assert wait_for(out).strip() == "--dump"
    finally:
        h.close()


def test_dump_hook_without_ccfzf_is_quiet():
    """ccfzf не нашёлся нигде — хук молча выходит с нулём."""
    h = Home()
    try:
        clone = h.root / "bare" / "hooks"
        clone.mkdir(parents=True)
        script = clone / "ccfzf-dump.sh"
        script.write_bytes((HOOKS / "ccfzf-dump.sh").read_bytes())
        res = subprocess.run(["bash", str(script)], input="{}", capture_output=True,
                             text=True, timeout=10,
                             env={"HOME": str(h.home), "PATH": PATH})
        assert res.returncode == 0
        assert res.stdout == "" and res.stderr == ""
    finally:
        h.close()


# ---- choices: вопросы последнего ответа (hooks/choices.py) ----

ASK = "1. Выкатываем сегодня или ждём завтра?\n- a) да\n- b) нет"
IDLE = "Claude is waiting for your input"


def hook(h, event, env=None, script="wt-progress.sh", **stdin):
    """Событие wt-progress.sh; возвращает записанное состояние."""
    res = h.run(script, event, stdin=h.stdin(**stdin), env=env)
    assert res.returncode == 0, res.stderr
    return h.state()


def ask_stop(h, env=None, **extra):
    """Конец хода с вопросами в ответе."""
    return hook(h, "stop", env=env, hook_event_name="Stop", last_assistant_message=ASK, **extra)


def test_stop_writes_choices():
    h = Home()
    try:
        transcript(h.transcript, "что дальше?", ASK)
        first = ask_stop(h)["choices"]
        assert first["questions"] == [{"n": 1, "options": ["a", "b"]}]
        assert first["id"] and first["marks"] == ["1Выкатываемсегодняилиждёмзавтра"]
        second = ask_stop(h)["choices"]
        assert second["questions"] == first["questions"]
        assert second["id"] != first["id"], "каждый stop — новый ответ"
    finally:
        h.close()


def test_choices_survive_idle_and_compact():
    h = Home()
    try:
        transcript(h.transcript, "что дальше?", ASK)
        want = ask_stop(h)["choices"]
        assert want
        st = hook(h, "attention", hook_event_name="Notification", message=IDLE)
        assert st["state"] == "idle" and st["choices"] == want, st
        st = hook(h, "compact", hook_event_name="PreCompact", trigger="auto")
        assert st["choices"] == want, st
        st = hook(h, "compact", hook_event_name="PostCompact", trigger="auto")
        assert st["state"] == "idle" and st["choices"] == want, st
    finally:
        h.close()


def test_stop_without_message_drops_old_choices():
    """Поля нет во входе: вопросы не берутся ни из прошлой записи, ни из транскрипта."""
    h = Home()
    try:
        transcript(h.transcript, "что дальше?", ASK)
        for message in ({}, {"last_assistant_message": None}, {"last_assistant_message": ""},
                        {"last_assistant_message": ["1. Как?"]},
                        {"last_assistant_message": "Готово, вопросов к тебе больше нет"}):
            assert ask_stop(h)["choices"]
            st = hook(h, "stop", hook_event_name="Stop", **message)
            assert "choices" in st and st["choices"] is None, (message, st)
    finally:
        h.close()


def test_broken_choices_keep_state():
    h = Home()
    try:
        transcript(h.transcript, "что дальше?", "Ответ агента целиком готов")
        scripts = {
            "не JSON": "print('не JSON')",
            "два значения": "print('{}'); print('{}')",
            "не объект": "print('[1]')",
            "упал после вывода": "print('{'); raise SystemExit(1)",
            "упал после объекта": "print('{}', flush=True); raise SystemExit(1)",
            "завис после объекта": "print('{}', flush=True); import time; time.sleep(60)",
            "слишком длинный": "print('{\"id\": \"' + 'x' * 200000 + '\"}')",
        }
        paths = {"нет файла": "/nonexistent"}
        for i, (name, body) in enumerate(scripts.items()):
            path = h.root / ("broken%d.py" % i)
            path.write_text(body, encoding="utf-8")
            paths[name] = str(path)
        for name, path in paths.items():
            assert ask_stop(h)["choices"]
            t0 = time.time()
            st = ask_stop(h, env={"CHOICES_PY": path})
            assert time.time() - t0 < 5, "%s: хук ждёт разбор не дольше 2 с" % name
            assert "choices" in st and st["choices"] is None, (name, st)
            assert st["state"] == "review", (name, st)
            # Сводка — из ответа в stdin (ASK), а не из транскрипта.
            assert st["summary"] == "Выкатываем сегодня или ждём завтра?", (name, st)
    finally:
        h.close()


def test_broken_choices_in_the_old_state_do_not_lose_the_record():
    h = Home()
    try:
        transcript(h.transcript, "что дальше?", ASK)
        ask_stop(h)
        path = h.state_dir / (SID + ".state.json")
        st = h.state()
        st["choices"] = "не объект"
        path.write_text(json.dumps(st), encoding="utf-8")
        st = hook(h, "tool-start", hook_event_name="PreToolUse", tool_name="Bash")
        assert st["state"] == "active" and st["choices"] is None, st
    finally:
        h.close()


def test_choices_are_parsed_on_stop_only():
    h = Home()
    try:
        transcript(h.transcript, "что дальше?", ASK)
        called = h.root / "called"
        spy = h.root / "spy.py"
        spy.write_text("open(%r, 'w').close()" % str(called), encoding="utf-8")
        env = {"CHOICES_PY": str(spy)}
        want = ask_stop(h)["choices"]
        for event in ("tool-start", "tool-done", "attention", "compact", "fail", "start"):
            st = hook(h, event, env=env, message="Claude needs your permission",
                      last_assistant_message=ASK, prompt="1a")
            assert st["choices"] == (None if event in ("fail", "start") else want), (event, st)
            assert not called.exists(), event
        ask_stop(h, env=env)
        assert called.exists(), "шпион на месте: на stop разбор запускается"
    finally:
        h.close()


def test_choices_through_symlink():
    """Живой хук — симлинк в ~/.claude/hooks, а choices.py лежит рядом с настоящим."""
    h = Home()
    try:
        transcript(h.transcript, "что дальше?", ASK)
        links = h.root / "links"
        links.mkdir()
        (links / "wt-progress.sh").symlink_to(HOOKS / "wt-progress.sh")
        st = ask_stop(h, script=links / "wt-progress.sh")
        assert st["choices"]["questions"] == [{"n": 1, "options": ["a", "b"]}], st
    finally:
        h.close()


# --- установщик ------------------------------------------------------------

HOOK_FILES = ["wt-progress.sh", "claude-wt-statusline.sh",
              "claude-wt-agent-state.sh", "ccfzf-dump.sh", "claude-wt-neighbors.sh",
              "claude-wt-hints.sh"]


def plain_clone(root):
    """Копия клона без git: так ставят из архива, и проверки worktree там нет."""
    clone = root / "clone"
    (clone / "hooks").mkdir(parents=True)
    for f in HOOK_FILES + ["install.sh"]:
        (clone / "hooks" / f).write_bytes((HOOKS / f).read_bytes())
    copy_cli(clone)
    return clone


def copy_cli(clone):
    """CLI claude-wt ставится тем же установщиком: его точка входа нужна в копии."""
    (clone / "cli").mkdir(parents=True, exist_ok=True)
    (clone / "cli" / "claude-wt.mjs").write_bytes((ROOT / "cli" / "claude-wt.mjs").read_bytes())


def install(h, clone, *args):
    return subprocess.run(["bash", str(clone / "hooks" / "install.sh")] + list(args),
                          capture_output=True, text=True, timeout=20,
                          env={"HOME": str(h.home), "PATH": PATH, "LANG": "C.UTF-8"})


def test_install_links_every_hook():
    """Пустой ~/.claude: симлинк на каждый хук клона и фрагмент настроек в stdout."""
    h = Home()
    try:
        clone = plain_clone(h.root)
        res = install(h, clone)
        assert res.returncode == 0, res.stderr
        for f in HOOK_FILES:
            link = h.home / ".claude" / "hooks" / f
            assert link.is_symlink(), f
            assert os.path.realpath(link) == str((clone / "hooks" / f).resolve())
        fragment = printed_fragment(res.stdout)
        commands = json.dumps(fragment)
        for f in HOOK_FILES:
            assert f in commands, "%s нет во фрагменте настроек" % f
        assert fragment["statusLine"]["command"] == "bash ~/.claude/hooks/claude-wt-statusline.sh"
        dump = [c["command"] for g in fragment["hooks"]["SessionStart"] for c in g["hooks"]]
        assert "bash ~/.claude/hooks/ccfzf-dump.sh" in dump
        assert not (h.home / ".claude" / "settings.json").exists(), "settings.json не трогаем"
    finally:
        h.close()


def test_install_is_idempotent_and_keeps_settings():
    """Повторный запуск ничего не меняет и бэкапов не плодит; settings.json цел."""
    h = Home()
    try:
        clone = plain_clone(h.root)
        settings = h.home / ".claude" / "settings.json"
        settings.parent.mkdir(parents=True)
        settings.write_text('{"model": "x"}\n')
        assert install(h, clone).returncode == 0
        res = install(h, clone)
        assert res.returncode == 0, res.stderr
        hooks_dir = h.home / ".claude" / "hooks"
        assert sorted(p.name for p in hooks_dir.iterdir()) == sorted(HOOK_FILES)
        assert settings.read_text() == '{"model": "x"}\n'
    finally:
        h.close()


def test_install_backs_up_a_different_file():
    """Свой файл на месте хука уходит в .bak-<дата>, одинаковый — заменяется молча."""
    h = Home()
    try:
        clone = plain_clone(h.root)
        hooks_dir = h.home / ".claude" / "hooks"
        hooks_dir.mkdir(parents=True)
        (hooks_dir / "wt-progress.sh").write_text("# старая версия\n")
        (hooks_dir / "ccfzf-dump.sh").write_bytes((HOOKS / "ccfzf-dump.sh").read_bytes())
        res = install(h, clone)
        assert res.returncode == 0, res.stderr
        # Дату ставит `date` установщика в своём поясе (env без TZ) и может смениться до проверки.
        [bak] = hooks_dir.glob("wt-progress.sh.bak-????-??-??")
        assert bak.read_text() == "# старая версия\n"
        assert (hooks_dir / "wt-progress.sh").is_symlink()
        assert (hooks_dir / "ccfzf-dump.sh").is_symlink()
        assert not list(hooks_dir.glob("ccfzf-dump.sh.bak*")), "одинаковый файл без бэкапа"
        # Второй чужой файл в тот же день не затирает первый бэкап.
        (hooks_dir / "wt-progress.sh").unlink()
        (hooks_dir / "wt-progress.sh").write_text("# ещё одна версия\n")
        assert install(h, clone).returncode == 0
        assert bak.read_text() == "# старая версия\n"
        baks = sorted(p.read_text() for p in hooks_dir.glob("wt-progress.sh.bak-*"))
        assert baks == ["# ещё одна версия\n", "# старая версия\n"]
    finally:
        h.close()


def test_install_links_claude_wt_cli():
    """~/bin/claude-wt — симлинк на cli/claude-wt.mjs клона; повтор — без изменений."""
    h = Home()
    try:
        clone = plain_clone(h.root)
        res = install(h, clone)
        assert res.returncode == 0, res.stderr
        link = h.home / "bin" / "claude-wt"
        assert link.is_symlink()
        assert os.path.realpath(link) == str((clone / "cli" / "claude-wt.mjs").resolve())
        res = install(h, clone)
        assert res.returncode == 0, res.stderr
        assert "ok       %s" % link in res.stdout
        assert sorted(p.name for p in (h.home / "bin").iterdir()) == ["claude-wt"]
    finally:
        h.close()


def test_install_backs_up_a_different_claude_wt():
    """Чужой ~/bin/claude-wt уходит в .bak-<дата>, на его место — симлинк."""
    h = Home()
    try:
        clone = plain_clone(h.root)
        bindir = h.home / "bin"
        bindir.mkdir(parents=True)
        (bindir / "claude-wt").write_text("#!/bin/sh\necho old\n")
        assert install(h, clone).returncode == 0
        [bak] = bindir.glob("claude-wt.bak-????-??-??")
        assert bak.read_text() == "#!/bin/sh\necho old\n"
        assert (bindir / "claude-wt").is_symlink()
    finally:
        h.close()


def test_install_dry_run_changes_nothing():
    """--dry-run говорит, что сделал бы, и ничего не создаёт."""
    h = Home()
    try:
        clone = plain_clone(h.root)
        res = install(h, clone, "--dry-run")
        assert res.returncode == 0, res.stderr
        assert "wt-progress.sh" in res.stdout
        assert "claude-wt" in res.stdout
        assert not (h.home / ".claude").exists()
        assert not (h.home / "bin").exists()
    finally:
        h.close()


def test_install_refuses_from_a_worktree():
    """Из git worktree не ставит: симлинки смотрели бы в каталог, который удалят."""
    h = Home()
    try:
        main = h.root / "main"
        main.mkdir()
        git = ["git", "-c", "user.name=t", "-c", "user.email=t@example.com"]
        env = {"HOME": str(h.home), "PATH": PATH}
        subprocess.run(git + ["init", "-q", str(main)], check=True, env=env)
        (main / "hooks").mkdir()
        for f in HOOK_FILES + ["install.sh"]:
            (main / "hooks" / f).write_bytes((HOOKS / f).read_bytes())
        copy_cli(main)
        subprocess.run(git + ["-C", str(main), "add", "."], check=True, env=env)
        subprocess.run(git + ["-C", str(main), "commit", "-qm", "init"], check=True, env=env)
        wt = h.root / "wt"
        subprocess.run(git + ["-C", str(main), "worktree", "add", "-q", str(wt)],
                       check=True, env=env)
        res = install(h, wt)
        assert res.returncode != 0
        assert "worktree" in res.stderr
        assert str(main) in res.stderr, "в отказе назван основной клон"
        assert not (h.home / ".claude" / "hooks").exists()
        assert not (h.home / "bin" / "claude-wt").exists(), "и CLI из worktree не ставит"
        assert install(h, main).returncode == 0, "из основного клона ставит"
    finally:
        h.close()


BUS_CLAUDE = "~/bin/claude-wt msg hook claude"
BUS_CODEX = "~/bin/claude-wt msg hook codex"


def printed_fragment(stdout):
    """Фрагмент settings.json из вывода установщика: первый объект JSON; дальше - фрагменты codex и agy."""
    return json.JSONDecoder().raw_decode(stdout, stdout.index("{"))[0]


def test_install_prints_bus_hooks():
    """Хуки шины: Claude на SessionStart и Stop с asyncRewake, codex отдельным фрагментом TOML."""
    import tomllib
    h = Home()
    try:
        res = install(h, plain_clone(h.root), "--dry-run")
        assert res.returncode == 0, res.stderr
        fragment = printed_fragment(res.stdout)
        for event in ("SessionStart", "Stop"):
            bus = [c for g in fragment["hooks"][event] for c in g["hooks"]
                   if c["command"] == BUS_CLAUDE]
            assert bus == [{"type": "command", "command": BUS_CLAUDE, "asyncRewake": True,
                            "rewakeSummary": "mail received", "timeout": 2000000}], event
        others = [e for e, groups in fragment["hooks"].items() if e not in ("SessionStart", "Stop")
                  and any(c["command"] == BUS_CLAUDE for g in groups for c in g["hooks"])]
        assert others == [], "хук шины только на SessionStart и Stop"
        # TOML codex - после JSON: строки [[hooks.SessionStart]] до конца вывода.
        tail = res.stdout[res.stdout.rindex("}") + 1:]
        toml = tail[tail.index("[[hooks.SessionStart]]"):]
        assert tomllib.loads(toml) == {"hooks": {"SessionStart": [{"hooks": [
            {"type": "command", "command": BUS_CODEX, "timeout": 30}]}]}}
    finally:
        h.close()


def test_install_prints_limit_hint_for_codex_and_agy():
    """Подсказка о лимите: у claude два события в settings.json, у codex и agy свои фрагменты hooks.json."""
    h = Home()
    try:
        out = install(h, plain_clone(h.root), "--dry-run").stdout
        claude = printed_fragment(out)["hooks"]
        with_hint = sorted(e for e, groups in claude.items()
                           if any("claude-wt-hints.sh claude" in c["command"] for g in groups for c in g["hooks"]))
        assert with_hint == ["PostToolUse", "UserPromptSubmit"]

        def fragment(header):
            return json.JSONDecoder().raw_decode(out, out.index("{", out.index(header)))[0]

        script = "bash %s/.claude/hooks/claude-wt-hints.sh" % h.home
        neigh = "bash %s/.claude/hooks/claude-wt-neighbors.sh" % h.home
        codex = fragment("codex, ~/.codex/hooks.json")["hooks"]
        assert sorted(codex) == ["PostToolUse", "UserPromptSubmit"]
        for groups in codex.values():
            assert groups == [{"hooks": [
                {"type": "command", "command": neigh + " codex", "timeout": 15},
                {"type": "command", "command": script + " codex", "timeout": 5},
            ]}]
        assert fragment("agy, ~/.gemini/config/hooks.json") == {
            "claude-wt-neighbors": {
                "SessionStart": [{"type": "command", "command": neigh + " agy", "timeout": 15}],
                "PreInvocation": [{"type": "command", "command": neigh + " agy", "timeout": 15}],
            },
            "claude-wt-hints": {
                "PreInvocation": [{"type": "command", "command": script + " agy", "timeout": 5}],
            },
        }
    finally:
        h.close()


def snapshot(root):
    """Всё под каталогом: путь -> содержимое файла, цель симлинка или None у каталога."""
    out = {}
    for dirpath, dirnames, filenames in os.walk(root):
        for name in dirnames + filenames:
            p = pathlib.Path(dirpath) / name
            rel = str(p.relative_to(root))
            if p.is_symlink():
                out[rel] = "-> " + os.readlink(p)
            elif p.is_dir():
                out[rel] = None
            else:
                out[rel] = p.read_bytes()
    return out


def test_install_does_not_write_settings_or_codex_config():
    """Установщик печатает хуки шины, но не пишет ни settings.json, ни config.toml, ни hooks.json."""
    h = Home()
    try:
        clone = plain_clone(h.root)
        # Без настроек: ни ~/.codex, ни settings.json не появляются.
        assert install(h, clone).returncode == 0
        assert not (h.home / ".codex").exists()
        assert not (h.home / ".claude" / "settings.json").exists()
        # С настройками: байты те же; меняются только симлинки установщика.
        files = {
            ".claude/settings.json": b'{"hooks": {"Stop": []}}\n',
            ".codex/config.toml": b'model = "x"\n',
            ".codex/hooks.json": b'{"hooks": {}}\n',
        }
        for rel, data in files.items():
            (h.home / rel).parent.mkdir(parents=True, exist_ok=True)
            (h.home / rel).write_bytes(data)
        for f in HOOK_FILES:
            (h.home / ".claude" / "hooks" / f).unlink()
        before = snapshot(h.root)
        res = install(h, clone)
        assert res.returncode == 0, res.stderr
        after = snapshot(h.root)
        for rel, data in files.items():
            assert (h.home / rel).read_bytes() == data, rel
        changed = sorted(k for k in set(before) | set(after) if before.get(k) != after.get(k))
        assert changed == sorted("home/.claude/hooks/" + f for f in HOOK_FILES), changed
    finally:
        h.close()


def test_docs_fragment_matches_installer():
    """Фрагмент settings.json в docs/hooks.md — тот же, что печатает установщик."""
    h = Home()
    try:
        res = install(h, plain_clone(h.root), "--dry-run")
        printed = printed_fragment(res.stdout)
        doc = (ROOT / "docs" / "hooks.md").read_text(encoding="utf-8")
        block = doc.split("```json\n", 1)[1].split("```", 1)[0]
        assert json.loads(block) == printed
    finally:
        h.close()


def test_statusline_writes_context_tokens_and_compact_pct():
    """Токены — вход плюс выход, compactPct — used_percentage; contextPct прежний."""
    h = Home()
    try:
        st = statusline(h, context_window_size=1000000, total_input_tokens=54312,
                        total_output_tokens=4, used_percentage=14)
        assert st["contextTokens"] == 54316 and st["compactPct"] == 14, st
        assert st["contextPct"] == 5, st
    finally:
        h.close()


def test_statusline_zero_frame_rescales_compact_pct_from_previous():
    """После /compact used_percentage пуст: доля — по прошлым токенам и доле."""
    h = Home()
    try:
        compacted_transcript(h.transcript, tail="reply")  # оценка из транскрипта: 70k
        h.state_dir.mkdir(parents=True)
        status = h.state_dir / (SID + ".status.json")
        status.write_text(json.dumps({"sessionId": SID, "contextTokens": 280000,
                                      "compactPct": 70, "contextPct": 28,
                                      "contextSize": 1000000, "updated": 1}))
        st = statusline(h, context_window_size=1000000, total_input_tokens=0,
                        total_output_tokens=0, used_percentage=None)
        assert st["contextTokens"] == 70000 and st["compactPct"] == 18, st  # 70k*70/280k=17.5
        for junk in (0, "x", -5):  # мусор в used_percentage читается как «нет»
            st = statusline(h, context_window_size=1000000, total_input_tokens=0,
                            total_output_tokens=0, used_percentage=junk)
            assert st["compactPct"] in (18, 17), st
        # прошлой записи нет — доли взять неоткуда
        status.unlink()
        st = statusline(h, context_window_size=1000000, total_input_tokens=0,
                        total_output_tokens=0, used_percentage=None)
        assert st["contextTokens"] == 70000 and st["compactPct"] == 0, st
    finally:
        h.close()


def test_compact_recomputes_tokens_and_both_pct():
    """--compact: токены из границы сжатия, доля по прошлому отношению."""
    h = Home()
    try:
        compacted_transcript(h.transcript)  # граница: 30k + меньший из первых двух запросов 50k = 80k
        h.state_dir.mkdir(parents=True)
        status = h.state_dir / (SID + ".status.json")
        status.write_text(json.dumps({"sessionId": SID, "costUsd": 5, "contextPct": 18,
                                      "contextTokens": 160000, "compactPct": 40,
                                      "contextSize": 1000000, "updated": 1}))
        res = h.run("wt-progress.sh", "compact",
                    stdin=h.stdin(hook_event_name="PostCompact", trigger="manual"))
        assert res.returncode == 0 and res.stderr == "", res.stderr
        st = json.loads(status.read_text())
        assert st["contextPct"] == 8 and st["contextTokens"] == 80000 and st["compactPct"] == 20, st
        # в прошлой записи токенов нет — доля неизвестна
        status.write_text(json.dumps({"sessionId": SID, "costUsd": 5, "contextPct": 18,
                                      "contextTokens": 0, "compactPct": 40,
                                      "contextSize": 1000000, "updated": 1}))
        res = h.run("wt-progress.sh", "compact",
                    stdin=h.stdin(hook_event_name="PostCompact", trigger="manual"))
        assert res.returncode == 0, res.stderr
        st = json.loads(status.read_text())
        assert st["contextTokens"] == 80000 and st["compactPct"] == 0, st
    finally:
        h.close()


def _req(total, mid=None, **extra):
    """Ответ основной ветки с usage на total токенов контекста."""
    msg = {"role": "assistant", "model": "claude-opus-5-5", "usage": {
        "input_tokens": 10, "cache_creation_input_tokens": 0,
        "cache_read_input_tokens": total - 10, "output_tokens": 5}}
    if mid:
        msg["id"] = mid
    return dict({"type": "assistant", "message": msg}, **extra)


def _synthetic():
    """Синтетический ответ Claude Code (прерывание, ошибка API): usage из нулей."""
    return {"type": "assistant", "message": {"role": "assistant", "model": "<synthetic>",
            "usage": {"input_tokens": 0, "cache_creation_input_tokens": 0,
                      "cache_read_input_tokens": 0, "output_tokens": 0}}}


def _boundary(post):
    return {"type": "system", "subtype": "compact_boundary",
            "compactMetadata": {"trigger": "auto", "preTokens": 900000, "postTokens": post}}


def _filler(mb):
    """Строки без usage и границ: отодвигают начало файла за окно в мегабайт."""
    line = json.dumps({"type": "user", "message": {"role": "user", "content": "x" * 1000}})
    return [json.loads(line)] * (mb * 1024)


def estimate(h, rows, mode=""):
    """Сама context_estimate из хука, без остального скрипта."""
    h.transcript.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
    script = ('source <(sed -n "/^context_estimate() {/,/^}/p" "$0"); '
              'context_estimate "$1" "$2"')
    res = subprocess.run(["bash", "-c", script, str(HOOKS / "claude-wt-statusline.sh"),
                          str(h.transcript), mode], capture_output=True, text=True,
                         env={"PATH": PATH, "LANG": "C.UTF-8"}, timeout=10)
    assert res.returncode == 0 and res.stderr == "", res.stderr
    out = res.stdout.strip()
    return int(out) if out else None


Q = {"type": "user", "message": {"role": "user", "content": "q"}}


def test_estimate_inflated_first_request_takes_smaller_of_two():
    """Первый запрос раздут (инструменты до подключения MCP): берётся меньший из двух."""
    h = Home()
    try:
        rows = [Q, _req(90000), _req(50000), _req(300000), _boundary(30000)]
        assert estimate(h, rows, "boundary") == 80000
        assert estimate(h, rows) == 80000, "без boundary граница в хвосте - та же оценка"
    finally:
        h.close()


def test_estimate_previous_boundary_gives_constant_part():
    """Прошлая граница и ответ после неё: постоянная часть = ответ - её postTokens.
    Прошлая граница дальше первого и последнего мегабайта - файл читается весь."""
    h = Home()
    try:
        rows = ([Q, _req(90000), _req(80000)] + _filler(2) + [_boundary(20000), Q,
                _req(65000), _req(70000)] + _filler(2) + [_boundary(30000)])
        assert estimate(h, rows, "boundary") == 30000 + 45000
        # берётся самая поздняя прошлая граница
        rows = [Q, _req(90000), _boundary(10000), _req(60000), _boundary(20000),
                _req(68000), _boundary(30000)]
        assert estimate(h, rows, "boundary") == 30000 + 48000
    finally:
        h.close()


def test_estimate_reads_past_invalid_utf8():
    """Байт не из UTF-8 в строке с usage: grep без -a выбрасывает эту строку
    («binary file matches»), и за ответ после прошлой границы шёл следующий."""
    h = Home()
    try:
        rows = [Q, _req(90000), _req(80000), _boundary(20000), _req(65000), _req(90000),
                _boundary(30000)]
        lines = [json.dumps(r).encode() for r in rows]
        lines[4] = lines[4].replace(b'"role": "assistant"', b'"role": "assistant", "x": "\xff"')
        h.transcript.write_bytes(b"\n".join(lines) + b"\n")
        script = ('source <(sed -n "/^context_estimate() {/,/^}/p" "$0"); '
                  'context_estimate "$1" boundary')
        res = subprocess.run(["bash", "-c", script, str(HOOKS / "claude-wt-statusline.sh"),
                              str(h.transcript)], capture_output=True, text=True,
                             env={"PATH": PATH, "LANG": "C.UTF-8"}, timeout=10)
        assert res.stdout.strip() == str(30000 + 45000), res
    finally:
        h.close()


def test_estimate_skips_previous_boundary_without_positive_constant():
    """Ответ после прошлой границы не больше её postTokens или ответа нет вовсе -
    граница пропускается: берётся более ранняя, а нет её - меньший из первых двух."""
    h = Home()
    try:
        rows = [Q, _req(90000), _req(50000), _boundary(10000), _req(52000),
                _boundary(70000), _req(60000), _boundary(20000), _boundary(30000)]
        assert estimate(h, rows, "boundary") == 30000 + 42000
        rows = [Q, _req(90000), _req(50000), _boundary(70000), _req(60000),
                _boundary(30000)]
        assert estimate(h, rows, "boundary") == 30000 + 50000
    finally:
        h.close()


def test_estimate_same_message_id_is_one_request():
    """Строки одного ответа (thinking, text, tool_use) - один запрос."""
    h = Home()
    try:
        rows = [Q, _req(90000, "msg_a"), _req(90000, "msg_a"), _req(50000, "msg_b"),
                _boundary(30000)]
        assert estimate(h, rows, "boundary") == 80000
    finally:
        h.close()


def test_estimate_ignores_synthetic_and_sidechain_replies():
    """Синтетический ответ с нулевым usage и ответ ветки не запросы: иначе
    меньший из двух был бы нулём, а постоянная часть после границы - минусом."""
    h = Home()
    try:
        rows = [Q, _req(90000), _synthetic(), _req(5000, isSidechain=True), _req(60000),
                _boundary(30000)]
        assert estimate(h, rows, "boundary") == 90000
        rows = [Q, _req(90000), _req(60000), _boundary(20000), _synthetic(),
                _req(1000, isSidechain=True), _req(65000), _boundary(30000)]
        assert estimate(h, rows, "boundary") == 30000 + 45000
    finally:
        h.close()


def test_estimate_reply_in_tail_is_exact_and_not_for_boundary_mode():
    """Последнее в хвосте - ответ: его счёт как есть; режиму boundary он не годится."""
    h = Home()
    try:
        rows = [Q, _req(90000), _req(50000), _boundary(30000), Q, _req(70000)]
        assert estimate(h, rows) == 70005
        assert estimate(h, rows, "boundary") is None
        assert estimate(h, [Q, _req(90000)], "boundary") is None
        assert estimate(h, [Q]) is None
    finally:
        h.close()


def test_inflated_first_request_through_statusline_and_postcompact():
    """Обе дороги - нули статуслайна и PostCompact - берут новую оценку."""
    h = Home()
    try:
        rows = [Q, _req(150000), _req(50000), _req(300000), _boundary(30000)]
        h.transcript.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
        st = statusline(h, context_window_size=1000000, total_input_tokens=0,
                        total_output_tokens=0)
        assert st["contextTokens"] == 80000 and st["contextPct"] == 8, st
        status = h.state_dir / (SID + ".status.json")
        status.write_text(json.dumps({"sessionId": SID, "contextTokens": 300000,
                                      "compactPct": 75, "contextSize": 1000000,
                                      "updated": 1}))
        res = h.run("wt-progress.sh", "compact",
                    stdin=h.stdin(hook_event_name="PostCompact", trigger="auto"))
        assert res.returncode == 0 and res.stderr == "", res.stderr
        st = json.loads(status.read_text())
        assert st["contextTokens"] == 80000 and st["compactPct"] == 20, st
    finally:
        h.close()


def test_context_tokens_and_compact_pct_reach_state():
    h = Home()
    try:
        transcript(h.transcript, "q", "Ответ агента подлиннее")
        statusline(h, context_window_size=1000000, total_input_tokens=54312,
                   total_output_tokens=4, used_percentage=14)
        res = h.run("wt-progress.sh", "start",
                    stdin=h.stdin(hook_event_name="UserPromptSubmit", prompt="дальше"))
        assert res.returncode == 0, res.stderr
        st = h.state()
        assert st["contextTokens"] == 54316 and st["compactPct"] == 14, st
    finally:
        h.close()


def test_state_survives_junk_in_context_tokens():
    """Мусор в status.json (строка, отрицательное, null) читается как 0."""
    h = Home()
    try:
        transcript(h.transcript, "q", "Ответ агента подлиннее")
        h.state_dir.mkdir(parents=True)
        (h.state_dir / (SID + ".status.json")).write_text(json.dumps(
            {"sessionId": SID, "contextTokens": "abc", "compactPct": -3, "updated": 1}))
        res = h.run("wt-progress.sh", "start",
                    stdin=h.stdin(hook_event_name="UserPromptSubmit", prompt="дальше"))
        assert res.returncode == 0, res.stderr
        st = h.state()
        assert st["contextTokens"] == 0 and st["compactPct"] == 0, st
    finally:
        h.close()

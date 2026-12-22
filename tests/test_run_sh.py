"""tests/run.sh: где идут тесты, код выхода, что уходит на ту машину.

ssh, node и python - заглушки, «та машина» - каталог рядом; rsync, flock и setsid настоящие.
"""

import fcntl
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(not sys.platform.startswith("linux"), reason="run.sh: flock и setsid")

RUN_SH = Path(__file__).with_name("run.sh")

# Заглушка набора: строка в журнал, код из переменной; LINGER - оставить живой процесс.
SUITE = """#!/bin/sh
echo "$SUITE_NAME cwd=$PWD tmp=$TMPDIR self=$0 $*" >> "$STUB_LOG"
echo "output of $SUITE_NAME"
if [ -n "$LINGER" ]; then setsid sleep 30 > /dev/null 2>&1 & echo $! >> "$LINGER"; fi
exit "${CODE:-0}"
"""
NODE = SUITE.replace("$SUITE_NAME", "node").replace("${CODE:-0}", "${NODE_CODE:-0}")
PYTHON = SUITE.replace("$SUITE_NAME", "py").replace("${CODE:-0}", "${PY_CODE:-0}")
SSH = """#!/bin/sh
[ -n "$SSH_DOWN" ] && exit 255
while :; do case $1 in -o) shift 2;; -*) shift;; *) break;; esac; done
shift
case "$*" in *"bash -s"*)
  text=$(cat)
  case $text in *remote_run*)
    [ -n "$SSH_LOST" ] && { echo partial; exit 255; }
    [ -n "$SSH_HANG" ] && { : > "$SSH_HANG"; trap 'exit 255' INT; sleep 30; };;
  esac
  printf '%s\n' "$text" | sh -c "$*"
  exit;;
esac
exec sh -c "$*"
"""


def script(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    path.chmod(0o755)


class Box:
    def __init__(self, tmp):
        self.tree = tmp / "tree"
        self.home = tmp / "home"
        self.remote = tmp / "remote"
        self.log = tmp / "stub.log"
        script(self.tree / "tests" / "run.sh", RUN_SH.read_text())
        script(self.tree / ".venv" / "bin" / "python", PYTHON)
        script(self.remote / ".venv" / "bin" / "python", PYTHON)
        script(tmp / "bin" / "node", NODE)
        script(tmp / "bin" / "ssh", SSH)
        self.home.mkdir()
        self.env = {"HOME": str(self.home), "PATH": f"{tmp}/bin:/usr/bin:/bin", "STUB_LOG": str(self.log)}

    def configure(self):
        (self.home / ".ccfzf").mkdir(exist_ok=True)
        (self.home / ".ccfzf" / "test-host").write_text(f"HOST=box\nWRAP=\nDIR={self.remote}\n")

    def run(self, *args, tree=None, **env):
        self.log.write_text("")
        return subprocess.run(["bash", str((tree or self.tree) / "tests" / "run.sh"), *args],
                              env={**self.env, **env}, capture_output=True, text=True, timeout=60)

    def ran(self):
        return {line.split()[0]: line for line in self.log.read_text().splitlines()}

    def work(self):
        (run,) = (self.remote / "runs").iterdir()
        return run / "work"


@pytest.fixture
def box(tmp_path):
    return Box(tmp_path)


def first(r):
    return r.stderr.splitlines()[0]


def test_without_config_runs_locally(box):
    r = box.run()
    assert (r.returncode, first(r)) == (0, "tests: local (no ~/.ccfzf/test-host)"), r.stderr
    assert set(box.ran()) == {"node", "py"}
    assert "tests/cli/**/*.test.mjs" in box.ran()["node"]
    assert "--dist worksteal tests" in box.ran()["py"]


def test_one_suite(box):
    box.run("cli")
    assert set(box.ran()) == {"node"}
    box.run("py")
    assert set(box.ran()) == {"py"}


def test_remote_run_reports_host_and_exit_code(box):
    box.configure()
    r = box.run()
    assert (r.returncode, first(r)) == (0, "tests: box"), r.stderr
    assert "output of node" in r.stdout and "output of py" in r.stdout
    assert "ccfzf-tests-" not in r.stdout
    for line in box.ran().values():
        assert f"cwd={box.work()} " in line
        tmp = line.split("tmp=")[1].split()[0]
        assert tmp.startswith("/dev/shm/") and not os.path.exists(tmp)
    r = box.run(NODE_CODE="1")
    assert (r.returncode, first(r)) == (1, "tests: box"), r.stderr
    assert set(box.ran()) == {"node", "py"}


def test_remote_env_sh_and_repo_commands_in_path(box):
    box.configure()
    # claude-wt-new тестам --agent нужен в PATH, а work/ у каждой копии свой - в env.sh его не прописать.
    script(box.tree / "claude-wt-new", "#!/bin/sh\n")
    script(box.tree / "tests" / "cmd.sh", "#!/bin/sh\ncommand -v claude-wt-new\n")
    (box.remote / "env.sh").write_text("export PY_CODE=7\n")
    script(box.remote / ".venv" / "bin" / "python", "#!/bin/sh\ntests/cmd.sh\nexit $PY_CODE\n")
    r = box.run("py")
    assert (r.returncode, first(r)) == (7, "tests: box"), r.stderr
    assert r.stdout.strip() == str(box.work() / "claude-wt-new")


def test_remote_suites_run_one_after_another(box, tmp_path):
    # Параллельно они мешают друг другу: тесты bell-mail с дедлайнами падают под нагрузкой pytest.
    box.configure()
    script(tmp_path / "bin" / "node", '#!/bin/sh\nsleep 0.5\necho node-done >> "$STUB_LOG"\nexit 1\n')
    r = box.run()
    assert r.returncode == 1, r.stderr
    assert [line.split()[0] for line in box.log.read_text().splitlines()] == ["node-done", "py"]


def test_unreachable_host_falls_back(box):
    box.configure()
    r = box.run(SSH_DOWN="1", PY_CODE="3")
    assert (r.returncode, first(r)) == (3, "tests: local (box unreachable)"), r.stderr
    assert f"cwd={box.tree} " in box.ran()["node"]


def test_busy_host_falls_back(box):
    box.configure()
    box.remote.mkdir(exist_ok=True)
    with open(box.remote / "run.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        r = box.run(CCFZF_TEST_WAIT="1", PY_CODE="3")
    assert (r.returncode, first(r)) == (3, "tests: local (box busy)"), r.stderr
    assert f"cwd={box.tree} " in box.ran()["py"]


def test_lost_connection_falls_back(box):
    box.configure()
    r = box.run(SSH_LOST="1", PY_CODE="3")
    assert (r.returncode, first(r)) == (3, "tests: local (connection to box lost)"), r.stderr
    assert "partial" not in r.stdout
    assert set(box.ran()) == {"node", "py"}


def test_suite_killed_without_final_newline_is_not_a_lost_connection(box):
    box.configure()
    # Так выглядит лог pytest, снятого по таймауту: точки без перевода строки и код 124.
    script(box.remote / ".venv" / "bin" / "python", "#!/bin/sh\nprintf ....\nexit 124\n")
    r = box.run("py")
    assert (r.returncode, first(r)) == (124, "tests: box"), r.stderr
    assert "py: killed after 5 min" in r.stdout
    assert box.ran() == {}


def test_interrupt_stops_instead_of_running_locally(box, tmp_path):
    box.configure()
    hung = tmp_path / "hung"
    box.log.write_text("")
    p = subprocess.Popen(["bash", str(box.tree / "tests" / "run.sh")], env={**box.env, "SSH_HANG": str(hung)},
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
    for _ in range(500):
        if hung.exists():
            break
        time.sleep(0.02)
    os.killpg(p.pid, signal.SIGINT)
    out, err = p.communicate(timeout=60)
    assert p.returncode == 130, err
    assert "tests: local" not in err and box.ran() == {}


def test_held_copy_lock_does_not_hang(box):
    box.configure()
    box.run("py")
    with open(box.work().parent / "src.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        r = box.run("py", CCFZF_TEST_WAIT="1")
    assert first(r) == "tests: local (connection to box lost)", r.stderr


def test_config_errors_are_visible(box):
    (box.home / ".ccfzf").mkdir()
    conf = box.home / ".ccfzf" / "test-host"
    conf.write_text("HOST=box\nDIR=relative\n")
    r = box.run()
    assert r.returncode == 2 and "absolute" in r.stderr and box.ran() == {}
    conf.write_text(f"HOST=box\nWRAP=no-such-wrapper\nDIR={box.remote}\n")
    r = box.run("py")
    assert first(r) == "tests: local (box unreachable)" and "no-such-wrapper" in r.stderr, r.stderr


def test_sends_no_ignored_files_and_drops_deleted(box):
    box.configure()
    (box.tree / ".gitignore").write_text("secret.txt\n")
    (box.tree / "secret.txt").write_text("x")
    (box.tree / "gone.txt").write_text("x")
    box.run()
    assert (box.work() / "gone.txt").exists()
    assert not (box.work() / "secret.txt").exists()
    (box.tree / "gone.txt").unlink()
    box.run()
    assert not (box.work() / "gone.txt").exists()


def test_process_left_by_tests_does_not_hold_the_lock(box, tmp_path):
    box.configure()
    pids = tmp_path / "pids"
    try:
        box.run(LINGER=str(pids))
        r = box.run(CCFZF_TEST_WAIT="1")
        assert first(r) == "tests: box", r.stderr
    finally:
        for pid in pids.read_text().split():
            os.kill(int(pid), signal.SIGKILL)


def test_worktree_without_venv_uses_main_checkout(box, tmp_path):
    git = ["git", "-C", str(box.tree), "-c", "user.name=t", "-c", "user.email=t@t"]
    (box.tree / ".gitignore").write_text(".venv/\n")
    for cmd in (["init", "-q"], ["add", "."], ["commit", "-qm", "t"], ["worktree", "add", "-q", str(tmp_path / "wt")]):
        subprocess.run(git + cmd, check=True, env=box.env)
    r = box.run("py", tree=tmp_path / "wt")
    assert r.returncode == 0, r.stderr
    assert f"cwd={tmp_path / 'wt'} " in box.ran()["py"]
    assert f"self={box.tree}/.venv/bin/python " in box.ran()["py"]
    shutil.rmtree(box.tree / ".venv")
    r = box.run("py", tree=tmp_path / "wt")
    assert r.returncode != 0 and "pip install pytest pytest-xdist" in r.stderr, r.stderr


def test_unknown_argument(box):
    r = box.run("rust")
    assert r.returncode == 2 and "cli|py|all" in r.stderr
    assert box.ran() == {}

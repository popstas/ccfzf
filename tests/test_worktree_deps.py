"""hooks/worktree-deps.sh как post-checkout: новый worktree получает gitignored зависимости."""
import os
import pathlib
import subprocess

import pytest

HOOK = pathlib.Path(__file__).resolve().parent.parent / "hooks" / "worktree-deps.sh"
NWM = "vendor/node-window-manager"
COPIED = ["node_modules", NWM + "/node_modules", NWM + "/dist", NWM + "/build"]
LINKED = [".venv", "data/private-patterns.txt"]
# Слэш у `.venv/` нарочно: симлинк такой шаблон не ловит.
IGNORE = "node_modules/\ndist/\nbuild/\n.venv/\ndata/\n"


class Repo:
    def __init__(self, tmp, ignore=IGNORE, deps=COPIED + LINKED):
        self.tmp = tmp
        self.main = tmp / "main copy"
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env.update(HOME=str(tmp), GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        self.main.mkdir()
        self.git("init", "-q", "-b", "main")
        self.write(".gitignore", ignore)
        self.write(NWM + "/index.js", "tracked")
        self.git("add", "-A")
        self.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init")
        for p in deps:
            self.write(p if p.endswith(".txt") else p + "/pkg/file", p)
        (self.main / ".git" / "hooks").mkdir(exist_ok=True)
        (self.main / ".git" / "hooks" / "post-checkout").symlink_to(HOOK)

    def write(self, rel, text, root=None):
        path = (root or self.main) / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def git(self, *args, cwd=None, env=None):
        res = subprocess.run(["git", *args], cwd=cwd or self.main, env=env or self.env,
                             capture_output=True, text=True)
        assert res.returncode == 0, res.stderr
        return res

    def add(self, name="work tree", env=None):
        wt = self.tmp / name
        res = self.git("worktree", "add", "-q", "-b", name.replace(" ", "-"), str(wt), env=env)
        return wt, res.stderr

    def exclude(self):
        path = self.main / ".git" / "info" / "exclude"
        return path.read_text().splitlines() if path.exists() else []


@pytest.fixture
def repo(tmp_path):
    return Repo(tmp_path)


def test_hardlinks_and_symlinks(repo):
    wt, err = repo.add()
    assert err == ""
    for p in COPIED:
        assert (wt / p).is_dir() and not (wt / p).is_symlink(), p
        linked = (wt / p / "pkg/file").stat().st_ino == (repo.main / p / "pkg/file").stat().st_ino
        assert linked == (p == "node_modules"), p
    for p in LINKED:
        assert os.readlink(wt / p) == str(repo.main.resolve() / p), p
    (wt / "node_modules/pkg/file").unlink()
    (wt / "node_modules/pkg").rmdir()
    assert (repo.main / "node_modules/pkg/file").read_text() == "node_modules"


def test_vendor_write_in_place_stays_in_worktree(repo):
    wt, _ = repo.add()
    for p in COPIED[1:]:
        (wt / p / "pkg/file").write_text("rebuilt")  # tsc пишет так: тот же inode, новое содержимое
        assert (repo.main / p / "pkg/file").read_text() == p


def test_worktree_stays_clean_and_removable(repo):
    wt, _ = repo.add()
    assert (wt / ".venv").is_symlink() and (wt / "node_modules").is_dir()
    assert repo.git("status", "--short", cwd=wt).stdout == ""
    repo.git("worktree", "remove", str(wt))
    assert not wt.exists()
    assert (repo.main / ".venv/pkg/file").read_text() == ".venv"


def test_exclude_line_once_and_last_line_kept(repo):
    path = repo.main / ".git" / "info" / "exclude"
    path.parent.mkdir(exist_ok=True)
    path.write_text("*.log")  # без перевода строки в конце
    repo.add("one")
    repo.add("two")
    assert repo.exclude() == ["*.log", "/.venv"]


def test_plain_checkout_does_nothing(repo):
    wt, _ = repo.add()
    (wt / ".venv").unlink()
    repo.git("checkout", "-q", "-b", "in-worktree", cwd=wt)
    assert not (wt / ".venv").is_symlink()
    before = repo.exclude()
    repo.git("checkout", "-q", "-b", "in-main")
    # Основная копия с нулевым старым HEAD - это git clone.
    res = subprocess.run([str(HOOK), "0" * 40, "HEAD", "1"], cwd=repo.main, env=repo.env,
                         capture_output=True, text=True)
    assert (res.returncode, res.stderr) == (0, "")
    assert repo.exclude() == before
    assert not (repo.main / ".venv").is_symlink()


def test_no_deps_in_main(tmp_path):
    repo = Repo(tmp_path, deps=[])
    wt, err = repo.add()
    assert err == ""
    assert sorted(p.name for p in wt.iterdir()) == [".git", ".gitignore", "vendor"]


def test_failed_cp_leaves_nothing(repo):
    fake = repo.tmp / "bin"
    fake.mkdir()
    (fake / "cp").write_text('#!/bin/sh\nfor d; do :; done\nmkdir -p "$d/half"\n'
                             "echo boom >&2\necho boom >&2\nexit 1\n")
    (fake / "cp").chmod(0o755)
    wt, err = repo.add(env={**repo.env, "PATH": str(fake) + os.pathsep + repo.env["PATH"]})
    for p in COPIED:
        assert not (wt / p).exists(), p
    lines = err.splitlines()
    assert len(lines) == len(COPIED) and all("boom" in line for line in lines), err
    assert (wt / ".venv").is_symlink()


def test_in_place_files_dropped_from_copy_only(repo):
    # Кеши и скрытый lockfile npm: их пишут по месту.
    files = [".vite/x", ".vitest-cache/x", ".cache/x", ".package-lock.json"]
    for name in files:
        repo.write("node_modules/" + name, name)
    wt, _ = repo.add()
    assert (wt / "node_modules/pkg/file").exists()
    for name in files:
        assert not (wt / "node_modules" / name.split("/")[0]).exists(), name
        assert (repo.main / "node_modules" / name).read_text() == name


def test_unignored_tracked_and_symlinked_paths_left_alone(tmp_path):
    repo = Repo(tmp_path, ignore="node_modules\nbuild/\n", deps=[".venv", NWM + "/build"])
    repo.write(NWM + "/dist/tracked.js", "tracked")
    repo.git("add", NWM + "/dist")
    repo.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "dist")
    # node_modules основной копии сам симлинк: его копия увела бы npm ci в общий каталог.
    repo.write("shared/file", "x", root=tmp_path)
    (repo.main / "node_modules").symlink_to(tmp_path / "shared")
    wt, err = repo.add()
    assert err == ""
    assert not os.path.lexists(wt / ".venv")
    assert not os.path.lexists(wt / "node_modules")
    assert (wt / NWM / "dist/tracked.js").stat().st_ino != \
        (repo.main / NWM / "dist/tracked.js").stat().st_ino
    assert (wt / NWM / "build/pkg/file").exists()
    assert repo.exclude().count("/.venv") == 0

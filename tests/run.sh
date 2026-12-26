#!/usr/bin/env bash
# tests/run.sh [cli|py|all]: тесты ccfzf на машине из ~/.ccfzf/test-host, без неё или при отказе - здесь.
# Формат test-host и что нужно на той машине - README, раздел Tests.

case ${1:-all} in
  cli|py) suites=("$1") ;;
  all) suites=(cli py) ;;
  *) echo "usage: tests/run.sh [cli|py|all]" >&2; exit 2 ;;
esac
# Ctrl-C во время удалённого прогона: ssh выходит с 255, и без trap начался бы локальный.
trap 'exit 130' INT
trap 'exit 143' TERM
root=$(cd "$(dirname "$0")/.." && pwd -P)
# Настоящая обёртка из тестов не ходит в живую службу состояния (python - ещё и tests/conftest.py).
export CCFZF_STATE_SOCKET=

run_local() { # <почему не на той машине> [что она успела сказать]
  local s py code=0
  echo "tests: local ($1)" >&2
  [ -z "${2-}" ] || printf '%s\n' "$2" >&2
  cd "$root" || exit 1
  for s in "${suites[@]}"; do
    case $s in
      cli) node --test 'tests/cli/**/*.test.mjs' || code=$? ;;
      py)
        py=$root/.venv/bin/python
        # В свежем worktree своей .venv нет.
        [ -x "$py" ] || py=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/.venv/bin/python
        if [ -x "$py" ]; then
          "$py" -m pytest -n auto --dist worksteal tests || code=$?
        else
          echo "no .venv: python3 -m venv .venv && .venv/bin/pip install pytest pytest-xdist" >&2
          code=1
        fi ;;
    esac
  done
  exit "$code"
}

# Выполняется на той машине: уходит туда через `bash -s`, отсюда ничего не видит.
# Последняя строка вывода - метка; без неё связь считается потерянной.
remote_run() { # <DIR> <каталог прогона> <ждать, с> <набор>...
  local dir=$1 run=$2 wait=$3 tmp s set_cmd code=0 rc
  shift 3
  exec 9> "$dir/run.lock"
  flock -w "$wait" 9 || { echo ccfzf-tests-busy; return; }
  [ -f "$dir/env.sh" ] && . "$dir/env.sh"
  export CCFZF_STATE_SOCKET=
  find "$dir/runs" -mindepth 1 -maxdepth 1 -mtime +7 -exec rm -rf {} +
  # Из src в work под замком rsync: следующий прогон этой копии не меняет файлы под идущим.
  flock -w "$wait" "$run/src.lock" rsync -a --delete "$run/src/" "$run/work/" || return
  ln -sfn "$dir/.venv" "$run/work/.venv"
  cd "$run/work" || return
  export PATH=$run/work:$PATH # claude-wt-new из этой копии
  tmp=$(mktemp -d /dev/shm/ccfzf-tests-XXXXXX) || return
  export TMPDIR=$tmp CCFZF_TEST_TMP=$tmp
  # Наборы по очереди: параллельно тесты с дедлайнами (bell-mail) падают под нагрузкой соседнего набора.
  for s; do
    case $s in
      cli) set_cmd=(node --test 'tests/cli/**/*.test.mjs') ;;
      py) set_cmd=(.venv/bin/python -m pytest -n auto --dist worksteal tests) ;;
    esac
    # setsid: без него тесты в WSL встают на терминале. 9>&-: брошенный тестом процесс не держит замок.
    setsid -w timeout -k 5 300 "${set_cmd[@]}" < /dev/null > "$run/$s.log" 2>&1 9>&- && continue
    rc=$? code=$rc
    # Снятый набор обрывает лог на полуслове и сам не объясняется.
    case $rc in 124|137) printf '\n%s: killed after 5 min\n' "$s" >> "$run/$s.log" ;; esac
  done
  chmod -R u+rwx "$tmp"
  rm -rf "$tmp"
  for s; do cat "$run/$s.log"; done
  # Перевод строки впереди: лог снятого набора кончается без него, и метка прилипла бы к нему.
  printf '\nccfzf-tests-exit=%s\n' "$code"
}

conf=$HOME/.ccfzf/test-host
[ -f "$conf" ] || run_local "no ~/.ccfzf/test-host"
HOST= WRAP= DIR=
. "$conf"
# Относительный DIR rsync в WSL кладёт на диск C:, а пустой - в корень.
[[ $DIR == /* ]] || { echo "tests: DIR in ~/.ccfzf/test-host must be an absolute path" >&2; exit 2; }

run=$DIR/runs/$(printf %s "$root" | cksum | cut -d' ' -f1)
out=$(mktemp) || exit 1
trap 'rm -f "$out"' EXIT
ssh_opts=(-o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=15)
# Всё, что говорят ssh и rsync, - в $out: первой строкой stderr идёт `tests: ...`.
# touch - сразу, а не под замком: иначе чужая недельная уборка сносит каталог, пока эта копия ждёт очереди.
printf 'mkdir -p %q && touch %q\n' "$run/src" "$run" |
  timeout 10 ssh "${ssh_opts[@]}" "$HOST" "$WRAP bash -s" > "$out" 2>&1 ||
  run_local "$HOST unreachable" "$(tail -n 20 "$out")"
rsync -az --delete --exclude=.git --exclude=.venv --exclude=__pycache__ --filter=':- .gitignore' \
  -e "ssh ${ssh_opts[*]}" --rsync-path="$WRAP flock -w ${CCFZF_TEST_WAIT:-120} $run/src.lock rsync" "$root/" "$HOST:$run/src/" > "$out" 2>&1 ||
  run_local "connection to $HOST lost" "$(tail -n 20 "$out")"
{
  declare -f remote_run
  echo "$(printf '%q ' remote_run "$DIR" "$run" "${CCFZF_TEST_WAIT:-120}" "${suites[@]}"); exit"
} | ssh "${ssh_opts[@]}" "$HOST" "$WRAP bash -s" > "$out" 2>&1
last=$(tail -n 1 "$out")
case $last in
  ccfzf-tests-exit=*)
    echo "tests: $HOST" >&2
    sed '$d' "$out"
    exit "${last#*=}" ;;
  ccfzf-tests-busy) run_local "$HOST busy" ;;
  *) run_local "connection to $HOST lost" "$(tail -n 20 "$out")" ;;
esac

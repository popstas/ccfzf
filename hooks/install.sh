#!/usr/bin/env bash
# Поставить хуки claude-wt симлинками: ~/.claude/hooks/<файл> → <клон>/hooks/<файл>,
# и CLI агента: ~/bin/claude-wt → <клон>/cli/claude-wt.mjs.
#
# Симлинк, а не копия, по той же причине, что и ~/bin/ccfzf: `git pull` в
# клоне обновляет хуки сразу, и разъехаться живой копии с репозиторием нечем.
#
# Идемпотентен. Правильный симлинк не трогает; файл с тем же содержимым
# заменяет молча; другой файл или чужой симлинк сначала уводит в
# <файл>.bak-<дата> (второй за день — .bak-<дата>-2 и дальше, прежний бэкап не
# затирается).
#
# settings.json не правит: печатает фрагмент, который туда надо влить руками.
# Слить его с чужими хуками и statusLine надёжно может только человек.
# Подсказка о лимите (claude-wt-hints.sh) у codex и agy - свои фрагменты hooks.json.
# Хуки шины писем (claude-wt msg hook) - в том же фрагменте; для codex отдельный
# фрагмент TOML, ~/.codex/config.toml и hooks.json установщик тоже не трогает.
#
# Из git worktree ставить отказывается: worktree удаляют после мержа, и
# симлинки повисли бы. Ставить надо из основного клона.
#
#   hooks/install.sh             поставить
#   hooks/install.sh --dry-run   только сказать, что сделал бы

set -euo pipefail

dry=0
case "${1:-}" in
  "") ;;
  --dry-run|-n) dry=1 ;;
  -h|--help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "install.sh: unknown argument: $1" >&2; exit 2 ;;
esac

FILES="wt-progress.sh claude-wt-statusline.sh claude-wt-agent-state.sh ccfzf-dump.sh claude-wt-neighbors.sh claude-wt-hints.sh"

self="$(readlink -f "${BASH_SOURCE[0]}")"
src_dir="$(dirname "$self")"
root="$(dirname "$src_dir")"

if command -v git >/dev/null 2>&1 \
    && git_dir="$(git -C "$root" rev-parse --path-format=absolute --git-dir 2>/dev/null)" \
    && common="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" \
    && [ "$git_dir" != "$common" ]; then
  main="$(dirname "$common")"
  echo "install.sh: $root is a git worktree; the links would dangle once it is removed." >&2
  echo "install.sh: run it from the main clone instead: $main/hooks/install.sh" >&2
  exit 1
fi

dst_dir="$HOME/.claude/hooks"
say() { printf '%s\n' "$*"; }
run() { [ "$dry" = 1 ] || "$@"; }

backup_name() {
  local base="$1.bak-$(date +%Y-%m-%d)" name n=2
  name="$base"
  while [ -e "$name" ] || [ -L "$name" ]; do
    name="$base-$n"
    n=$((n + 1))
  done
  printf '%s' "$name"
}

# Симлинк dst → src: правильный не трогает, одинаковый файл заменяет молча,
# остальное уводит в бэкап.
link_one() {
  local src="$1" dst="$2" bak
  [ -f "$src" ] || { echo "install.sh: missing $src" >&2; exit 1; }
  if [ -L "$dst" ] && [ "$(readlink -f "$dst")" = "$src" ]; then
    say "ok       $dst"
    return
  fi
  if [ -L "$dst" ] || [ -e "$dst" ]; then
    if [ ! -L "$dst" ] && [ -f "$dst" ] && cmp -s "$dst" "$src"; then
      say "replace  $dst (same content)"
      run rm -f -- "$dst"
    else
      bak="$(backup_name "$dst")"
      say "backup   $dst -> $bak"
      run mv -- "$dst" "$bak"
    fi
  fi
  say "link     $dst -> $src"
  run ln -s -- "$src" "$dst"
}

run mkdir -p "$dst_dir"
for f in $FILES; do
  link_one "$src_dir/$f" "$dst_dir/$f"
done

run mkdir -p "$HOME/bin"
link_one "$root/cli/claude-wt.mjs" "$HOME/bin/claude-wt"

cat <<'EOF'

settings.json is not edited. Merge this into ~/.claude/settings.json by hand
(keep your own hooks; claude-wt-statusline.sh runs ccstatusline itself, so it
replaces an existing ccstatusline statusLine). The "claude-wt msg hook claude"
entries on SessionStart and Stop are the bus mail hooks; leave them out if you
don't use bus mail:

{
  "statusLine": {
    "type": "command",
    "command": "bash ~/.claude/hooks/claude-wt-statusline.sh",
    "padding": 0,
    "refreshInterval": 30
  },
  "hooks": {
    "SessionStart": [
      { "hooks": [
        { "type": "command", "command": "bash ~/.claude/hooks/claude-wt-agent-state.sh session" },
        { "type": "command", "command": "bash ~/.claude/hooks/ccfzf-dump.sh" },
        { "type": "command", "command": "bash ~/.claude/hooks/claude-wt-neighbors.sh", "timeout": 15 }
      ] },
      { "hooks": [
        { "type": "command", "command": "~/bin/claude-wt msg hook claude", "asyncRewake": true, "rewakeSummary": "mail received", "timeout": 2000000 }
      ] }
    ],
    "UserPromptSubmit": [
      { "hooks": [
        { "type": "command", "command": "bash ~/.claude/hooks/wt-progress.sh start" },
        { "type": "command", "command": "bash ~/.claude/hooks/claude-wt-statusline.sh --hook" },
        { "type": "command", "command": "bash ~/.claude/hooks/claude-wt-neighbors.sh", "timeout": 15 },
        { "type": "command", "command": "bash ~/.claude/hooks/claude-wt-hints.sh claude", "timeout": 5 }
      ] }
    ],
    "PreToolUse": [
      { "hooks": [
        { "type": "command", "command": "bash ~/.claude/hooks/wt-progress.sh tool-start" }
      ] },
      { "matcher": "Skill", "hooks": [
        { "type": "command", "command": "bash ~/.claude/hooks/claude-wt-statusline.sh --hook" }
      ] }
    ],
    "PostToolUse": [
      { "hooks": [ { "type": "command", "command": "bash ~/.claude/hooks/wt-progress.sh tool-done" } ] },
      { "hooks": [ { "type": "command", "command": "bash ~/.claude/hooks/claude-wt-neighbors.sh", "timeout": 15 } ] },
      { "hooks": [ { "type": "command", "command": "bash ~/.claude/hooks/claude-wt-hints.sh claude", "timeout": 5 } ] }
    ],
    "Notification": [
      { "hooks": [ { "type": "command", "command": "bash ~/.claude/hooks/wt-progress.sh attention" } ] }
    ],
    "Stop": [
      { "hooks": [ { "type": "command", "command": "bash ~/.claude/hooks/wt-progress.sh stop" } ] },
      { "hooks": [
        { "type": "command", "command": "~/bin/claude-wt msg hook claude", "asyncRewake": true, "rewakeSummary": "mail received", "timeout": 2000000 }
      ] }
    ],
    "StopFailure": [
      { "hooks": [ { "type": "command", "command": "bash ~/.claude/hooks/wt-progress.sh fail" } ] }
    ],
    "PreCompact": [
      { "hooks": [ { "type": "command", "command": "bash ~/.claude/hooks/wt-progress.sh compact" } ] }
    ],
    "PostCompact": [
      { "hooks": [
        { "type": "command", "command": "bash ~/.claude/hooks/wt-progress.sh compact" },
        { "type": "command", "command": "bash ~/.claude/hooks/claude-wt-agent-state.sh session" }
      ] }
    ]
  }
}
EOF

cat <<EOF

limit hint and neighbors note for codex and agy: the installer edits neither
file. Back each up and add the entries by hand next to your own hooks.

codex, ~/.codex/hooks.json (then trust the hooks in codex with /hooks):

{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [
        { "type": "command", "command": "bash $dst_dir/claude-wt-neighbors.sh codex", "timeout": 15 },
        { "type": "command", "command": "bash $dst_dir/claude-wt-hints.sh codex", "timeout": 5 }
      ] }
    ],
    "PostToolUse": [
      { "hooks": [
        { "type": "command", "command": "bash $dst_dir/claude-wt-neighbors.sh codex", "timeout": 15 },
        { "type": "command", "command": "bash $dst_dir/claude-wt-hints.sh codex", "timeout": 5 }
      ] }
    ]
  }
}

agy, ~/.gemini/config/hooks.json:

{
  "claude-wt-neighbors": {
    "SessionStart": [
      { "type": "command", "command": "bash $dst_dir/claude-wt-neighbors.sh agy", "timeout": 15 }
    ],
    "PreInvocation": [
      { "type": "command", "command": "bash $dst_dir/claude-wt-neighbors.sh agy", "timeout": 15 }
    ]
  },
  "claude-wt-hints": {
    "PreInvocation": [
      { "type": "command", "command": "bash $dst_dir/claude-wt-hints.sh agy", "timeout": 5 }
    ]
  }
}
EOF

cat <<'EOF'

codex bus hook: ~/.codex/config.toml and ~/.codex/hooks.json are not edited
either. Only for bus mail with codex: back up config.toml, add this to it by
hand (keep your own hooks), then trust the hook in codex with /hooks. It acts
only in a codex started by "claude-wt agent codex". To roll back, remove the
block, or restore the backup:

[[hooks.SessionStart]]

[[hooks.SessionStart.hooks]]
type = "command"
command = "~/bin/claude-wt msg hook codex"
timeout = 30
EOF

# ccfzf

Pick a Claude Code project and session with `fzf`, then resume it — or start something else in that directory.

> The recommended interface is [ccfzf-picker](https://github.com/popstas/ccfzf-picker).

Two pickers. First the projects, sorted by how recently you touched them:

```
★ webapp                14   1●  12m  ~/projects/js/webapp
★ scraper               23       3d   ~/projects/python/scraper
  sandbox               46       9d   ~/tmp/sandbox
★ blog                  -             ~/projects/site/blog
```

Then the sessions of the one you picked, newest first:

```
[+] new session
[>] codex     ctrl-s
[$] shell     ctrl-d
 ●  12m  Add a session picker · I need a command that takes a project path…
    3d   Fix flaky retry test · the CI job fails once every few runs, look into it
```

`★` marks a project from [fzf-marks](https://github.com/urbainvaes/fzf-marks). `●` marks a session that is running right now. The cyan part of a session row is its title (`/rename` or the generated one), the dim part is the first prompt; the preview pane below shows both in full.

## Features

- **Fast enough to bind to a key** — the project list is up in 0.05 s, with no cache to go stale and no truncation window.
- **Two pickers, one flow** — projects, then that project's sessions, with `esc` walking back up.
- **Running sessions are marked** — `●`, from process state and the agent's own hooks rather than from guesswork.
- **Kiosk mode** — stay inside ccfzf: quit a session and land back on the row you came from.
- **Your own commands** — up to three per project, on `ctrl-s` / `ctrl-f` / `ctrl-g`, plus a shell on `ctrl-d`.
- **zsh widget and completion** — `ctrl-t` from anywhere, and completion for the `-k`, `--print` and `-h` flags and for marks.
- **Machine-readable dumps** — every run leaves a JSON list of sessions and projects for whatever else you script.
- **`--state` for remote readers** — one JSON answer a picker on another machine can live on.

## Install

```sh
git clone https://github.com/popstas/ccfzf.git
ln -s "$PWD/ccfzf/ccfzf" ~/bin/ccfzf   # anywhere on your PATH
```

### zsh key binding

[`ccfzf.zsh`](ccfzf.zsh) defines two widgets and binds `ctrl-t` to the first one:

```sh
source /path/to/ccfzf/ccfzf.zsh
```

| Widget | What it does | Bound to |
|---|---|---|
| `ccfzf-kiosk-widget` | runs `ccfzf --kiosk` — you stay inside ccfzf until you `esc` out | `$CCFZF_KEY`, default `ctrl-t` |
| `ccfzf-widget` | runs `ccfzf --print` — the real command lands in your shell history and the shell stays in the project directory afterwards | `$CCFZF_PRINT_KEY`, unbound by default |

Set `CCFZF_KEY` before sourcing to move the binding, or bind `ccfzf-widget` to `ctrl-t` instead if you prefer the second behaviour.

### zsh completion

[`_ccfzf`](_ccfzf) completes only the flags `-k`/`--kiosk`, `--print` and `-h`/`--help` (the machine flags such as `--state` and `--dump` are not completed), the marks from `~/.fzf-marks` and directories. Put the repository on your `fpath` **before** `compinit` runs:

```sh
fpath=(/path/to/ccfzf $fpath)
autoload -Uz compinit && compinit
```

If something else already ran `compinit` for you — oh-my-zsh, antigen, a framework — register it afterwards instead:

```sh
fpath=(/path/to/ccfzf $fpath)
autoload -Uz _ccfzf && compdef _ccfzf ccfzf
```

### Dependencies in a new git worktree

A new worktree starts without the gitignored dependencies. [`hooks/worktree-deps.sh`](hooks/worktree-deps.sh) is a git `post-checkout` hook that takes them from the main checkout when `git worktree add` creates it. Install it in any repository, pointing at your main ccfzf clone:

```sh
ln -s /path/to/ccfzf/hooks/worktree-deps.sh /path/to/repo/.git/hooks/post-checkout
```

| Path | How it arrives |
|---|---|
| `node_modules` | hard links (`cp -al`), without `.vite`, `.vitest-cache`, `.cache` and `.package-lock.json` |
| `vendor/node-window-manager/{node_modules,dist,build}` | a real copy (`cp -a`) |
| `.venv`, `data/private-patterns.txt` | a symlink to the main checkout |

A path is taken only when the main checkout has it, the worktree doesn't and git ignores it. A plain checkout and `git clone` do nothing, and the hook always exits 0. If a `.venv/` rule doesn't match the symlink, the hook adds `/.venv` to `.git/info/exclude`.

What is still shared with the main checkout: a file inside `node_modules` edited in place changes there too, and `pip install` in a worktree installs into the main `.venv`.

## Usage

```
ccfzf                       pick a project, then a session
ccfzf webapp                go straight to a project (mark, path or substring)
ccfzf ~/projects/js/webapp  the same, by path
ccfzf webapp --model opus   trailing arguments are passed on to claude
ccfzf --kiosk               run everything inside, return to the list on exit
ccfzf --print               print the command instead of running it
ccfzf --session <id|name>   go straight into a session by id or name, no picker
ccfzf --codex-new <dir>     open a new codex (claude-wt agent codex) in <dir>
ccfzf --agy-new <dir>       open a new Antigravity CLI (agy) in <dir>
  --name <name>             with --codex-new or --agy-new: the session name
  --prompt-b64 <base64>     with them: its first message, as base64 of UTF-8
  --spawn-id <uuid>         with them: window launch ID for the session dump
ccfzf --limit <n>           how many newest sessions to look at at all (500)
ccfzf --tree-cost <id> [--since <unix>]
                            cost of a session's tree (itself and every descendant), json
ccfzf --search              search the text of Claude sessions, query on stdin, json
ccfzf --answers <sessionId> past answers of a Claude session, from its transcript, json
ccfzf --skills              skills and commands of a project, its directory on stdin, json
ccfzf --session-name [head] a name for a new session from its task on stdin, json
```

`--session` is for scripts, not people: a missing or unknown id is a hard error (message on stderr, exit 1) rather than a fall back to the picker, which would hang with nobody at the keyboard. It composes with `--kiosk` (runs the session as a child and exits with it — a window opened for one session closes with it, and an exit by HUP, INT or TERM is code 0, so a terminal that keeps windows open on failure lets it go) and with `--print` (prints the command instead of running it).

Instead of an id, `--session` takes a session's name — its title, the one `/rename` sets (or the generated one), matched exactly. That is how notes link to sessions (`- Сессия nginx-cve-1811`), so the name is looked up in every transcript, not only the newest `--limit`: first the facts cache, then the tails of the rest (about half a second for 2700 transcripts). When several sessions share the name, a running one wins, then the most recently active.

A session that is still running is joined, not resumed a second time:

| the session is | `--session` does |
|---|---|
| running inside tmux or zellij | `tmux attach -t <pane>` (`switch-client` from inside tmux) / `zellij attach <name>` |
| running with no multiplexer — its window was closed, but the process survived on a pty nobody reads (sshd keeping a dead connection) | takes it over with `reptyr -T <pid>`; if that fails, says so and falls back to `claude --resume` |
| not running | `claude --resume <id>`, as always |

**codex sessions.** A codex that joined the [claude-wt bus](docs/claude-wt.md#bus-mail-between-agents) (started by `claude-wt agent codex` or `session spawn --agent codex`) is a session of its own here: `--state` and the dump list it with `vendor: "codex"` ([codex in ccfzf](docs/claude-wt.md#codex-in-ccfzf)). `--session` takes its id, any id of its `/clear` chain, or the spawn id of a codex child, and resumes it in its cwd with `claude-wt agent codex --resume <id> --name <name> -- <launch flags>` — the flags it was last started with, from the codex journal (`~/.ccfzf/codex-sessions.jsonl`, outside the bus directory a sandboxed child can write to), so a sandboxed child comes back sandboxed. There is no attach or takeover for codex: a codex whose process is still alive is refused (`codex <name> уже запущен, второй процесс не поднимаю`) after up to 3 s of waiting for it to exit (a codex losing its ssh connection dies of SIGHUP, but not at once), and a codex with no saved flags is refused rather than resumed with the rights of the codex config. `--codex-new <dir>` opens a new codex there (no permission flags: the codex config's rights); both compose with `--kiosk` and `--print`. `--codex-new` and `--agy-new` also take `--name <name>` and `--prompt-b64 <base64>`: the session starts under that name with that text as its first message (`claude-wt agent … --name … --prompt-file …`, the file is left in `~/.ccfzf/prompts`).

A running session that has not had a single prompt yet has no transcript; its directory comes from the agent's own registry (`~/.claude/sessions/<pid>.json`), so it opens rather than failing with "not found".

`reptyr` needs no root, but it needs file capabilities once: `sudo setcap 'cap_sys_ptrace,cap_dac_read_search+ep' "$(command -v reptyr)"`. Not `sudo reptyr`: sudo 1.9.14+ gives the command a pty of its own, and the session would move there instead of into your terminal. Moving the same session again from yet another terminal works too: the second half of the command (`reptyr <pid of the first reptyr>`) carries the first reptyr over, and the session with it.

In the session list:

| Key | Action |
|---|---|
| `enter` | resume the session (or run the highlighted entry) |
| `ctrl-s` / `ctrl-f` / `ctrl-g` | project commands 1 / 2 / 3 |
| `ctrl-d` | drop into a shell there |
| `esc` | back to the project list, cursor on the project you left |

Hotkeys act on the directory of the highlighted row, so `ctrl-d` on a session started in a subdirectory takes you to that subdirectory.

Note that `--expect` takes these keys away from fzf itself: `ctrl-f` no longer moves the cursor in the query and `ctrl-g` no longer aborts (`esc` still does).

**Kiosk mode** (`--kiosk`, or `ctrl-t`) keeps ccfzf on screen instead of replacing itself with what you picked: quit a session and you are back on the row you came from; `esc` walks out. Not compatible with `--print`.

→ New-session behaviour, the terminal title, and why picked commands run in an interactive shell: [docs/kiosk.md](docs/kiosk.md).

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `CCFZF_PROJECT_COMMAND` | `codex` | command 1, run in the project directory |
| `CCFZF_PROJECT_COMMAND2` | — | command 2 |
| `CCFZF_PROJECT_COMMAND3` | — | command 3 |
| `CCFZF_PROJECT_COMMAND_NAME[2,3]` | first word of the command | label shown in the list |
| `CCFZF_CLAUDE_COMMAND` | `claude` | the claude binary itself — a wrapper or extra flags |
| `CCFZF_CLAUDE_WT_COMMAND` | `claude-wt` | `claude-wt`, for `--session` of a codex and `--codex-new` |
| `CCFZF_AGY_PTY_STASH_RESTORE` | `1` | stash and restore a clean single-line draft across bus mail wake in `agy-pty.py` (`0` disables stash/restore) |
| `CCFZF_AGY_PTY_RESTORE_WAIT_MS` | `2500` | how long `agy-pty.py` waits (ms) after wake Enter for `turnAt` / `active` in `state.json` before safely aborting draft restore |
| `CCFZF_AGY_PTY_HANGUP_GRACE_MS` | `5000` | how long `agy-pty.py` waits (ms) after `SIGHUP` / outer TTY hangup before escalating to `SIGTERM` |
| `CCFZF_AGY_PTY_TERM_GRACE_MS` | `5000` | how long `agy-pty.py` waits (ms) after `SIGTERM` during hangup shutdown before escalating to `SIGKILL` |
| `CCFZF_SESSIONS_FILE` | `~/.ccfzf.sessions.json` | dump for a window tracker on another machine, `--limit` newest sessions; empty turns it off |
| `CCFZF_FACTS_FILE` | `$XDG_CACHE_HOME/ccfzf/facts.json` | memo of per-transcript facts, so a fresh `--state` process does not recompute them; empty turns it off |
| `CCFZF_HIDDEN_FILE` | `$XDG_CACHE_HOME/ccfzf/hidden.json` | memo of session titles for `ccfzf --hidden` (every transcript, keyed by path, mtime and size), so the `claude-wt stats` commands do not re-read them; empty turns it off |
| `CCFZF_PROJECTS_FILE` | `~/.ccfzf.projects.json` | dump of the project list; empty turns it off |
| `CCFZF_STATE_SOCKET` | `$XDG_RUNTIME_DIR/ccfzf-state.sock` | unix socket of the [state service](docs/state.md#state-service); empty means `--state` and `--dump` never ask it, and `--follow` exits 3 |
| `CCFZF_SENDQ_FILE` | `$XDG_CACHE_HOME/ccfzf/sendq.json` | last send-queue sample of each ssh socket, so two neighbouring `--state` calls can tell a broken link (`disconnected`); empty turns the flag off |
| `CCFZF_LOST_FILE` | `$XDG_CACHE_HOME/ccfzf/lost.json` | since when each session with an open window has had no agent process; after a minute `--state` and `--dump` mark it `lost`; empty turns the flag off |
| `CCFZF_WINDOWS_FILE` | `~/.ccfzf.sessions.claude-wt.json` | file *written by someone else*, read by `--state` and `--dump`; empty turns it off |
| `CCFZF_WORKTREES_FILE` | `~/.ccfzf/worktrees.json` | memory of git worktrees seen (worktree → main repo, branch), so the sessions of a removed worktree stay under the main project; empty turns writing it off |
| `CCFZF_AUTOCOMPACT_FILE` | `~/.ccfzf.autocompact.json` | sessions whose auto-compact in the picker is turned off (`ccfzf --auto-compact <id> on\|off [host]`), shown as `autoCompact: false` in `--state`; empty turns it off |
| `CCFZF_CHILDREN_DIR` | `~/.ccfzf/children` | records of sessions started by `claude-wt-new`, read by `--state` and `--dump`; empty turns it off |
| `CCFZF_HEADS_DIR` | `~/.ccfzf/heads` | head marks of `claude-wt head mark`: a marked session is not a `leaf` in `--state` and `--dump` while it has no child record at all (a fresh head); once it has records and none is live it is a leaf again, the mark stays, and `claude-wt-new` opens a child only for a running session marked here; empty means the default |
| `CCFZF_DEV_CHANNELS_CONFIRM_SEC` | `30` | how long after the launch `claude-wt-new` confirms the development channels dialog of a `server:telegram-delegate` child; `0` turns it off ([docs/children.md](docs/children.md)) |
| `CCFZF_INBOX_LOG` | `~/log/inbox.log` | the log file of `claude-wt inbox open` ([ADR 0004](docs/adr/0004-inbox-open.md)); beats `log` of the spec, used by tests to keep the live log untouched |
| `CCFZF_DEPLOY_DIR` | `~/.ccfzf/deploy` | deploy target claims of `claude-wt deploy` ([ADR 0002](docs/adr/0002-deploy-claim.md)), shown as `deploy` on the live holder's row in `--state` and `--dump`; empty means the default, as in the CLI. The queue of `deploy claim --wait` ([ADR 0003](docs/adr/0003-deploy-queue.md)) is `<target>.queue.json` next to the claims |
| `CCFZF_DEPLOY_LOG` | `~/.ccfzf/stats/deploy-queue.jsonl` | journal of queues and claims of `claude-wt deploy`; read by `claude-wt stats deploy`, `stats durations` (`queue_s`) and `task summary`; empty turns writing off ([docs/claude-wt.md](docs/claude-wt.md#deploy-who-holds-a-deploy-target)) |
| `CCFZF_DEPLOY_POLL_MS` | `5000` | how often `claude-wt deploy claim --wait` polls a held target (whole milliseconds above 0) |
| `CCFZF_VAULTS_CONFIG` | `~/.claude/vaults-config.md` | Obsidian vaults whose `tasks.md` gives a session its `task` in `--state` and the sessions dump (a `- Сессия <name>` sub-item under the task); missing file — no vault task, empty turns it off (a link saved by `stats durations` still fills `task` in `--state`, see [docs/state.md](docs/state.md)); `claude-wt stats durations` reads the same vaults for task labels, `stats tasks` counts closed tasks in them; `ccfzf --skills` offers their open tasks under `@` (`CCFZF_SUGGEST_CONFIG`) |
| `CCFZF_DOCK_SKILLS_FILE` | `~/.claude/claude-wt/dock-skills.json` | the board's learned skill lists, written by `ccfzf --dock-skills` ([hooks.md](docs/hooks.md#learned-skill-lists)) and read by `ccfzf --skills` for its order; empty turns it off |
| `CCFZF_SUGGEST_CONFIG` | `~/.config/claude-wt-suggest.json` | what `ccfzf --skills` offers for `@` after which command (`mentions`, see [Machine-readable output](#machine-readable-output)); empty turns it off |
| `CCFZF_DOCK_SKILLS_LOG` | `~/.ccfzf/dock-skills.jsonl` | journal of slash commands, appended by `wt-progress.sh` on each human prompt; empty turns logging off |
| `CCFZF_LIMITS_DIR` | `~/.ccfzf/limits` | the five-hour limit levels written by `claude-wt bot` and the sessions waiting for a reset ([hooks.md](docs/hooks.md#limit-hint)) |
| `CCFZF_HINTS_DIR` | `~/.ccfzf/hints` | what each session was already told and `snoozed.json` ([hooks.md](docs/hooks.md#limit-hint)) |
| `CCFZF_USAGE_DIR` | `~/log` | where `claude-wt bot` reads what is left of the limits: `claude-usage.json`, `codex-usage.json`, `agy-usage/agy-gemini-usage.json` |
| `CCFZF_HINTS_CONF` | `~/.ccfzf/hints.conf` | `limits=on`, `away=on`: the [limit hint](docs/hooks.md#limit-hint) and the [reply hint](docs/hooks.md#reply-hint); any other value is off |
| `CCFZF_DIVERGENCE_LOG` | `~/.ccfzf/decisions/divergence.jsonl` | the human's answers to numbered questions against the recommended option, appended by `wt-progress.sh` ([hooks.md](docs/hooks.md#divergence-log)); empty turns logging off |
| `CCFZF_LOKI_URL` | `http://127.0.0.1:33100` | Loki of the claude-otel stack: where `claude-wt stats cost`, `stats spend` and `stats outcomes` read Claude's money (`api_request` events, `cost_usd`); down — `stats cost` falls back to `status.json` (an open period) or shows `?`, `stats spend` shows `?`, exit 0 |
| `CCFZF_DECISIONS_LOG` | `~/.ccfzf/decisions/decisions.jsonl` | journal of decisions: questions up, heads' answers, vetoes (`wt-progress.sh`), ADRs (`claude-wt notify`), `claude-wt decision count`; read by `claude-wt stats decisions` ([hooks.md](docs/hooks.md#decisions-journal)); empty turns writing off |
| `CCFZF_REVIEWS_LOG` | `~/.ccfzf/stats/reviews.jsonl` | journal of `claude-wt review` runs: outcome, counters, branch, run number, codex session (no prompts, no findings); read by `claude-wt stats review`; empty turns writing off ([docs/claude-wt.md](docs/claude-wt.md#review-a-code-review-of-the-branch-by-codex)) |
| `CCFZF_PRS_LOG` | `~/.ccfzf/stats/prs.jsonl` | journal of the PRs a session created with `gh pr create`, appended by `wt-progress.sh` ([hooks.md](docs/hooks.md#outcomes-journals)); read by `claude-wt why` ([docs/claude-wt.md](docs/claude-wt.md#why-where-a-line-came-from)), `claude-wt stats outcomes`, the fix-PR line of `stats review` and the span of `stats durations`; empty turns writing off |
| `CCFZF_MESSAGES_LOG` | `~/.ccfzf/stats/messages.jsonl` | journal of `SendMessage` letters between a head and its child (direction, numbered questions or not, no text), appended by `wt-progress.sh`; read by `claude-wt stats outcomes` (rounds); empty turns writing off |
| `CCFZF_NOTICE_GATE` | `on` | idle notices with no news are not given to a head: `on`, `shadow` (log only) or `off`; the first line of `~/.ccfzf/notice-gate` wins ([hooks.md](docs/hooks.md#idle-notice-gate)) |
| `CCFZF_NOTICES_LOG` | `~/.ccfzf/stats/notices.jsonl` | journal of the decisions of the idle notice gate, one line per notice; empty turns writing off |
| `CCFZF_GH_CACHE_DIR` | `~/.ccfzf/stats/cache` | `gh` answers for merged PRs (and fix-PR lists of closed 7-day windows) cached by `claude-wt stats outcomes` and `stats durations` |
| `CCFZF_SLEEP_LOG` | `~/.local/state/morning-time/sleep.jsonl` | sleep windows (`{at, event: on\|off}`) that `claude-wt stats durations` takes out of the waits for Stas ([docs/claude-wt.md](docs/claude-wt.md#stats-durations-time-per-task)) |
| `CCFZF_VAULT_DIR` | unset | set — the only vault where `claude-wt stats tasks` counts closed tasks and `stats durations` finds a task's label (`Сессия <name>` in `tasks.md`, `projects.md`, `Log/`); unset — the vaults of `CCFZF_VAULTS_CONFIG`, else `~/projects/text/obsidian/home` |
| `CCFZF_DOCK_SKILLS_SEED` | `~/.ccfzf/dock-skills-seed.jsonl` | the same journal seeded from history by `ccfzf --dock-skills-seed` |
| `CCFZF_DOCK_SKILLS_CONFIG` | `~/.ccfzf/dock-skills-config.json` | `{"ignore": [...], "inbox": [...]}`, command names that override the defaults per key |
| `CCFZF_HIDE_CONFIG` | `~/.ccfzf/hide-config.json` | `{"names": [...]}`, glob patterns of session names left out of `--state`, the sessions dump and the stats ([hidden sessions](docs/state.md#hidden-sessions)); empty hides nothing |
| `CLAUDE_WT_TELEGRAM_DIR` | — | the file exchange folder with telegram-resender, for `claude-wt telegram` and the `telegram` field of `--state`; also read from `~/.config/claude-wt-telegram.env` ([example](deploy/claude-wt-telegram.env.example), `CLAUDE_WT_TELEGRAM_CONFIG` names another file); unset turns both off |
| `CCFZF_SEARCH_DB` | `~/.ccfzf/search.db` | the index of `ccfzf --search` ([search](docs/search.md)) |
| `CCFZF_MESSAGES_DB` | `~/.ccfzf/messages.db` | the letters of `ccfzf --messages` ([messages](docs/messages.md)) |
| `FZF_MARKS_FILE` | `~/.fzf-marks` | where the marks live |

An empty command drops both its list entry and its hotkey. A command may carry arguments (`CCFZF_PROJECT_COMMAND2="codex --yolo"`). Every command value is a shell fragment, so quoting works as usual (`CCFZF_CLAUDE_COMMAND='"/opt/my tools/claude"'`).

Border, height and layout are left to your `FZF_DEFAULT_OPTS`.

## Machine-readable output

Every run also writes down what it saw, so whatever else you script around Claude Code can read it without paying for its own scan — a sessions dump and a projects dump, both replaced on every launch, both written atomically. `ccfzf --dump` rewrites them without opening the picker.

`ccfzf --state` is the richer output: one JSON answer on stdout — sessions, projects, snapshots, window information and the default model — for a picker on another machine. The window half is the one thing this side cannot derive, since it sees processes and not windows, so `CCFZF_WINDOWS_FILE` is *read* rather than written, dropped next to the dumps by whoever tracks the windows.

A picker that polls can be served by `ccfzf --serve`, a user service that recounts only when something changed; `--state` and `--dump` then just ask it, and count themselves when it is not there. → [State service](docs/state.md#state-service).

With the service running, `ccfzf --follow [--interval <sec>]` streams the same answer over one connection, a line per interval, for as long as the reader keeps writing to its stdin — no new `ssh` every second. → [`--follow`](docs/state.md#--follow-the-answer-as-a-stream).

A picker polling once a second passes back the answer's `fingerprint` with `--if-changed <fp>`, and while nothing it shows has changed it gets a one-line `{"unchanged":true,...}` instead of the whole answer.

`ccfzf --search` finds a session by the words of its conversation, across all Claude transcripts of the machine: the query goes on stdin, the answer is JSON. → [docs/search.md](docs/search.md).

`ccfzf --messages` returns the letters agent sessions sent each other (Claude `SendMessage` and accepted peer letters of the `claude-wt msg` bus) in the last 14 days, grouped by pairs of sessions: who wrote to whom, when, and the text. The request is a JSON object on stdin. → [docs/messages.md](docs/messages.md).

`ccfzf --answers <sessionId>` returns up to 50 past answers of a Claude Code session, read from its transcript, so a picker can page back through them. → [docs/hooks.md](docs/hooks.md#past-answers-from-the-transcript-ccfzf---answers).

`ccfzf --skills` lists what can be typed as `/name` in a project, for the `/` suggestions of a picker's ask window. The project's absolute directory goes on stdin, the answer is `{"skills": [{"name", "description", "scope"}], "mentions": [...]}`. `skills` holds the skills and commands of `<dir>/.claude` (`scope: "project"`) and of `~/.claude` (`"user"`), a name present in both once, as `project`; those of the enabled plugins as `plugin:skill` (`"plugin"`); and the built-in `code-review`, `claude-api` and `simplify` (`"builtin"`), each unless an own skill or command has the name. A plugin is enabled by `enabledPlugins` of `~/.claude/settings.json`, then `<dir>/.claude/settings.json` and `settings.local.json`, the later winning; one installed in project or local scope counts only when `<dir>` is inside its project. First come the ones the project usually starts with (`start` of `CCFZF_DOCK_SKILLS_FILE`), the rest by name. `description` is one line of up to 120 characters, or empty; skills with `user-invocable: false`, skills of disabled plugins and Claude's other built-in commands are not listed. A missing or broken settings or plugins file is skipped. An empty or relative directory is exit 2; a missing one gives no `project` entries.

`mentions` is what the picker suggests for `@` after certain commands: `[{"after": ["telegram-connect"], "items": [{"name", "description", "insert"}]}]` (`insert` is in task items only). It is built from `CCFZF_SUGGEST_CONFIG`:

```json
[{"after": ["telegram-connect", "telegram-download-chat"], "file": "~/.claude/tg-usernames.txt"},
 {"after": ["do-task", "close-task", "prepare-task"], "tasks": true}]
```

An entry takes its items from a `file` or, with `"tasks": true`, from the vault's `tasks.md` (below). Each line of `file` is a login, then the person's name (`ivan_test Ivan Testov`); the order is kept. A leading `@` is dropped, empty lines and lines starting with `#` are skipped, of logins differing only in case the first one wins, and `description` is empty when there is no name. A leading `/` of a command in `after` is dropped, `~` in `file` is expanded. `mentions` is always there: without the config it is `[]`. A broken config or entry and a missing file leave that part out, with the reason on stderr, and the exit status stays 0.

`"tasks": true` offers the open tasks of the vault (`CCFZF_VAULTS_CONFIG`) that the project directory is in, symlinks resolved; of nested vaults the closest one. The items are the unindented `- [ ]` lines of its `tasks.md`, all sections, in the order of the file; sub-items and checked ones are not listed. `description` is the heading of the task's section without `#`, empty before the first one. `name` and `insert` — what the picker types instead of `@word` — are the line without the checkbox, the Tasks plugin's dates and priority marks, and with spaces collapsed; links and code stay as they are, and the text is not shortened, so the task can be found by how it starts. Outside every vault there is no such entry in `mentions`; an unreadable `tasks.md` leaves it out too, with the reason on stderr.

`ccfzf --session-name [head]` names a session before it starts, so a picker's ask window opens it as `picker-snooze` rather than by its directory. The task goes on stdin (the first 2000 characters are used), the answer is `{"name": "..."}`: 2-3 English words in kebab-case, at most 40 characters, with `-head` added when `head` is given. A small model of the Anthropic API writes it — the key and the model are in `~/.config/claude-wt-name.env` (`ANTHROPIC_API_KEY`, `CLAUDE_WT_NAME_MODEL`, see [the example](deploy/claude-wt-name.env.example)), and **the task text is sent to that API**. No file, no key, no answer within 3 seconds or an answer that is not such a name is exit 1 with the reason on stderr.

→ File formats, fields and the facts memo: [docs/dumps.md](docs/dumps.md).

→ The `--state` answer and the windows file it reads: [docs/state.md](docs/state.md).

`claude-wt-new` sits next to `ccfzf`: it starts a new session with a fixed id and name for a session that opens others and writes to them, and `--state` then names that head on the new session's row. → [docs/children.md](docs/children.md).

### Session state hooks

The `agent` field of `--state` — what each agent is doing, its last answer, the question it waits on, cost and context — is filled by Claude Code hooks shipped in [`hooks/`](hooks). A fourth hook rewrites the dump on SessionStart, so a session started by hand in a terminal shows up without waiting for the next poll.

```sh
ccfzf/hooks/install.sh   # symlinks into ~/.claude/hooks/ and ~/bin/claude-wt, prints the settings.json fragment (and the codex bus hook)
```

The installer never edits `~/.claude/settings.json` or `~/.codex/config.toml`; merge the printed fragments by hand. The hooks are Linux-only: on Windows and macOS there is no `~/.claude/claude-wt/`, and `ccfzf` reads the agent's state from the transcript tail instead (`tail_facts`), without cost and context.

The `Stop` hook also returns a turn once when a session that talks to you names a scratchpad screenshot or report as the thing to look at ([docs/hooks.md](docs/hooks.md#scratchpad-files)). The same goes for a head on autopilot that asks you a question its consultant has not seen; by default this is only logged ([docs/hooks.md](docs/hooks.md#consultant-gate)).

→ What each hook writes, install details, requirements: [docs/hooks.md](docs/hooks.md).

### `claude-wt`: windows for agents

`claude-wt` lets a Claude Code session read the whole picture in one call and act on the windows of its own sessions — itself and its descendants — and nothing else:

```sh
claude-wt tree --json                   # sessions, windows, heads and children, snapshots
claude-wt steps set '30 Parser' '70 Deploy' --forecast 40  # execution steps of your session, shown by the picker
claude-wt steps done 1                  # mark a step, print plan vs fact; steps forecast 55 changes the whole-task minutes
claude-wt steps types                   # step types and their colours; a step is typed by 'N code: name' or by its words
claude-wt neighbors                     # other live sessions with their directory, branch and task; a head also gets it by hook
claude-wt window focus <session>        # raise an existing window; never opens one
claude-wt window layout <head>          # lay out the head's group
claude-wt window place <session> --zone 3:1  # move an existing window into a FancyZones zone (Windows)
claude-wt snapshot restore last         # restore the newest snapshot of your own sessions
claude-wt session extend <uuid> --global --min-idle 52  # Claude only, shared 12-hour limit
claude-wt session extend <uuid> --global --notify-only  # check the 3-hour reminder without typing
claude-wt session open <session>        # open a window for your session that has none
claude-wt session false-call --session-id <id>  # the human marked a needless call (picker Shift+Q); stdin {kind, text}
claude-wt session rewrite-message --session-id <id>  # picker only: rewrite a draft message by an instruction; stdin {text, quote, ask}
claude-wt notify-desktop "Testing once you are idle"  # a toast on the desktop of nb, stays until OK
claude-wt notify-card "nb is needed for 1 min" --type alert  # a card on the board and desktop of nb, 30 min by default (--for 30s, --clear)
claude-wt login demo-admin --reason "check prices"  # sign in on a site: a person confirms in ccfzf-picker, the picker types the password (--list: services)
claude-wt telegram connect @chat        # replies from a Telegram chat come into this session (ADR 0009; needs CLAUDE_WT_TELEGRAM_DIR)
claude-wt telegram resolve --session-id <id>  # who the picker's message cards are addressed to, by Telegram (ADR 0016; stdin JSON)
claude-wt telegram send --session-id <id>  # picker only: send a proofread message to that chat or addressee (ADR 0015, 0016; stdin JSON; --check)
claude-wt task status --session-id <id> --detect --write  # the session's task in tasks.md: whose move it is, by its last answer (stdin {text}; TypeSafe Jev)
claude-wt task summary --session-id <id>  # totals of a session's task for the picker's card: steps, time, money, PRs, decisions, models (read-only)
claude-wt task statuses --table        # the list of task statuses (task jev-key --save: the TypeSafe key)
claude-wt mark important                # keep this turn's report in the Answer window, end the turn loud (Claude, agy, Codex)
claude-wt deploy claim --target nb:windows11-manager --branch <b>  # hold a deploy target until merge
claude-wt deploy claim --target nb:windows11-manager --branch <b> --wait  # queue for a held one (run in background)
claude-wt deploy claim --stand ccfzf-picker --branch <b>  # the first free test stand (minipc, popstas-pc, nb)
claude-wt deploy merge --target nb:windows11-manager --branch <b> --pr 12  # gh pr merge, only if deploy check passes
claude-wt inbox open --spec <base64>    # one inbox file -> processed/ + claude session (run by windows11-manager, ADR 0004)
claude-wt review --context-file pr.md   # code review of the branch by codex exec --sandbox read-only
claude-wt review --plan plan.md         # review a plan by codex before handing its tasks out
claude-wt review --rejected rejected.md   # findings already rejected, with reasons: codex does not repeat them ([REPEAT] if the reason is wrong)
claude-wt stats cost <head> --since 2026-12-06T00:00  # cost of a head's whole tree, with cents, per session (from Loki)
claude-wt stats spend --since 2026-11-25 --by role  # Claude's money by day, project, model or role (from Loki)
claude-wt stats decisions --by tree     # who decided how much: Stas, autopilot, heads, coords, consultant
claude-wt stats codex --since 2026-12-01 --until 2026-12-08  # codex runs by kind: tokens, quota, time (rollout files)
claude-wt stats review               # codex review runs: clean / issues / failed, findings of a branch's first run, runs 2+
claude-wt stats outcomes --by model  # merged PRs: cost, time, rounds, review, fix-PR, escalation per model
claude-wt stats durations --by type  # time per task: work ∪ and Σ, waits for Stas by kind, idle, span (transcripts)
claude-wt stats deploy --by holder     # deploy queues: waits, time lost, how long each target was held and by whom
claude-wt stats tasks --by day         # Stas's decisions and oks, agents' time, waiting and money per closed task
claude-wt stats calls --by caller      # which claude-wt commands are called, by day or by caller, and which never
claude-wt decision count --self 3 --up 1  # a report's decisions with no event, as journal lines (--consultant N: the consultant's answers)
claude-wt kb search deploy             # ranked chunks of the project's docs and facts instead of reading them whole (pc-virt)
claude-wt kb add --tags deploy "Deploy goes through deploy.sh"  # a fact for the next agent: docs/kb/<date>-<slug>.md, indexed at once
```

It also carries the session commands of the `session-*` and `head-session` skills — `session find`, `session rename`, `session close`, `session spawn`, `head mark`, `head adopt` — with the same arguments, JSON and exit codes as those skill scripts. `claude-wt head autopilot on|off` sets the autopilot flag of a head session, which `--state` reports as `autopilot`.

Codex children default to `danger-full-access`, including when Codex is inherited.
Use `--agent codex --sandbox workspace-write` to restrict writes to the workspace and bus.

Codex children accept independent, optional model and effort flags, for example
`claude-wt session spawn --task terra --agent codex --model gpt-6.1-terra --effort high`
or `--model gpt-6.2-sol --effort high` for Sol. A Codex or `agy` head defaults
to its own agent even without `--agent`, and can also open Claude children with
`--agent claude` (communicating over `claude-wt msg`). Omitted model and effort flags add no
overrides; the selected Codex flags are saved in the Codex journal and reused on
resume.

Exit codes: `0` done (or accepted, `pending`), `1` refused, `2` not found, `3` outcome unknown, `4` `deploy claim --wait` timed out; `review` has its own (`1` findings, `2` reviewer failed), `inbox open` too (`1` spec refused, `2` file gone). `hooks/install.sh` links it into `~/bin/`.

→ Commands, ownership rules, where a command goes, the session commands: [docs/claude-wt.md](docs/claude-wt.md).

### Bus mail between agents

`claude-wt msg` lets agent sessions of different tools write to each other: the first use is a codex session reviewing a Claude session's work, the two of them talking until they agree. Mail is files under `~/.ccfzf/bus/`, no service; `msg send` stores a letter and delivers it itself — to codex through `codex queue`, to an idle Claude through a waiting hook that wakes it.

```sh
claude-wt agent codex                   # the human starts codex in this terminal as a bus member
claude-wt msg members                   # who is on the bus
claude-wt msg send --to <member> --reply-within 30 --stdin   # a letter; tell me if no reply in 30 min
claude-wt msg read                      # your mailbox; then msg ack <msgId>
```

A letter is never the user's instruction: it doesn't allow a merge, a deploy, a push or a deletion, and the recipient checks its facts itself. Claude to Claude stays on `SendMessage`. The bus needs one hook in Claude and one in codex; `hooks/install.sh` only prints them, and you add them by hand (and remove them to roll back).

→ Commands, statuses, holding, storage, limitations: [docs/claude-wt.md](docs/claude-wt.md#bus-mail-between-agents). The hooks: [docs/hooks.md](docs/hooks.md#bus-mail-hooks). A review between agents step by step: [docs/agent-review.md](docs/agent-review.md).

## Why

The obvious way to build this is to shell out to a session lister and format its output. That turned out to cost 2–3 seconds per launch, because listing sessions that way reads every `~/.claude/projects/**/*.jsonl` in full — 757 MB of history in my case.

`ccfzf` reads only what it needs: `cwd` is on the first line of a session file, the title and the latest activity are in the last 256 KB, and the first prompt is found near the start under a size cap.

| | |
|---|---|
| project list (first thing you see) | **0.05 s** |
| detecting running sessions | 0.006 s |
| session list, 117 files / 101 MB | 0.24 s |

There is no cache to go stale, and no truncation window — the list is always complete.

→ How a running session is recognised, and the five pieces of evidence behind `●`: [docs/live-detection.md](docs/live-detection.md).

## Requirements

- `bash`, `python3` **3.7+** (`subprocess.run(capture_output=…)` and `datetime.fromisoformat` come from 3.7), and the usual POSIX tools
- `fzf` **0.36+** — that is where `pos()` and the `load` event came from; older builds fail loudly with `unknown action: pos`
- `claude`

Optional, degrades quietly when absent:

- `~/.fzf-marks` — gives `★`, human names, and rolls up sessions started in a project's subdirectories. Without it, projects come from `~/.claude/projects` alone and are named after their directory.
- `lsof` — on macOS only, and only for the working directory of a session started without
  arguments. Everything else about the `●` running markers comes from one `ps` call;
  on Linux they come from `/proc` and need nothing extra.
- `~/.claude/ccsessions-frozen.json` — a yellow `*` on sessions pinned with [`ccsessions`](https://github.com/ponytail-dev/ccsessions).
- `CCFZF_WINDOWS_FILE` — the `window` field in `--state`, and the fifth `live` argument in `--state` and `--dump`. Nobody writes it by default.

## How sessions map to projects

A session belongs to its own `cwd`. It additionally shows up under the nearest ancestor **mark**, so a session started in a config subrepo or a git worktree is visible from the project root. The restriction to marks is deliberate: without it, a mark on `~` would swallow the sessions of every project below it.

A session in a **git worktree** counts as the same path inside its main repo: it belongs to the main project, gets its type, and the worktree directory gets no project row of its own — unless the worktree has its own mark or tracker project, which then wins. A worktree is recognized by its `.git` file: `gitdir:` pointing to a directory with a `commondir` (a submodule's gitdir has none, so a submodule is not a worktree). Once seen, a worktree is remembered in `CCFZF_WORKTREES_FILE`, so its sessions stay with the main project after `git worktree remove`. POSIX paths only.

A project whose directory no longer exists, or is `/tmp` or inside it, is not listed unless it has a mark, a live session or an entry in the window tracker's project list. Its sessions are kept.

For `--state` a session also names one owning project, `projectCwd` (sent only when it is not the session's own `cwd`), and its `projectType` (`work`, `home`, …): the nearest ancestor among the window tracker's projects, else the nearest mark, else its own `cwd`. The type comes from the tracker's project list (`claudeWt.projects` in windows11-manager). → [docs/state.md](docs/state.md).

## Documentation

- [docs/kiosk.md](docs/kiosk.md) — kiosk mode in full
- [docs/dumps.md](docs/dumps.md) — the sessions and projects dumps, and the facts memo
- [docs/state.md](docs/state.md) — the `--state` answer and the windows file it reads
- [docs/search.md](docs/search.md) — `--search`: sessions by the text of their replies
- [docs/messages.md](docs/messages.md) — `--messages`: letters between sessions
- [docs/live-detection.md](docs/live-detection.md) — how a running session is recognised
- [docs/hooks.md](docs/hooks.md) — the session state hooks in `hooks/` and how to install them
- [docs/children.md](docs/children.md) — `claude-wt-new`: a session started with a fixed id and name, and the `head` it reports in `--state`
- [docs/claude-wt.md](docs/claude-wt.md) — `claude-wt`: the agent's command for its own session windows, and bus mail between agents
- [docs/agent-review.md](docs/agent-review.md) — a code review between agents over the bus, and repairing an unreadable member record
- [CHANGELOG.md](CHANGELOG.md) — what changed between versions

## Tests

Python tests run under pytest. pytest-xdist is an optional dev dependency, installed into the same virtualenv:

```sh
python3 -m venv .venv && .venv/bin/pip install pytest pytest-xdist
.venv/bin/python -m pytest -n auto --dist worksteal tests   # parallel
.venv/bin/python -m pytest tests                           # sequential, works without xdist
```

A single file is the same command with its path: `.venv/bin/python -m pytest tests/test_hooks.py`.

`--dist worksteal` spreads single tests over the workers. Some session tests start real stub processes, and `ccfzf` finds them by walking the live `/proc`, where tests on other workers and parallel pytest runs on the same machine see them too. So every live stub gets its own session id: a new test with a live stub must not reuse an id.

The CLI tests use `node --test 'tests/cli/**/*.test.mjs'`, see [docs/claude-wt.md](docs/claude-wt.md).

### On another machine

`tests/run.sh [cli|py|all]` (no argument: both suites) runs the tests on the machine named in `~/.ccfzf/test-host`, or here when that machine can't take them. The file is shell and stays out of git:

```sh
HOST=builder                    # ssh destination
WRAP='wsl -d SomeDistro --'     # prefix for every remote command; empty on plain Linux
DIR=/home/me/claude-wt-tests    # absolute directory on that machine
```

The first line of stderr says where the tests run: `tests: <HOST>` or `tests: local (<reason>)`, the reason being `no ~/.ccfzf/test-host`, `<HOST> unreachable`, `<HOST> busy` or `connection to <HOST> lost`. It comes with the output, once the run ends. The exit code is that of the tests; failed tests are not repeated locally. A `DIR` that is not absolute is an error (code 2).

- The working copy goes by rsync to `$DIR/runs/<checksum of its path>/`, without `.git`, `.venv`, `__pycache__` and what `.gitignore` lists. Untracked files are sent too. The copy's root is added to `PATH` there.
- That machine takes one run at a time: the next one waits `CCFZF_TEST_WAIT` seconds (120), then runs locally. The two suites run one after the other (run side by side, tests with deadlines fail under the load), the second also when the first fails; on that machine each is killed after 5 minutes.
- Temporary files are in `/dev/shm` and removed after the run; run directories unused for a week are deleted.
- A local run in a git worktree without `.venv` takes the one of the main checkout.

That machine needs bash, rsync, flock, setsid, node, jq, fzf outside `/usr/bin` (two pytest tests fail with it there), reptyr, sqlite3, tmux, and `$DIR/.venv` with pytest, pytest-xdist and num2words from `tts/requirements.txt` (without it the TTS tests are skipped). `$DIR/env.sh`, if present, is sourced before the run, for `PATH` and `TZ`.

Under WSL the tests stop on the terminal unless started with `setsid` (`run.sh` does that), and `/proc/locks` hides a lock whose taking process has exited, so tests must not rely on it.

## Related

- [ccfzf-picker](https://github.com/popstas/ccfzf-picker) — the desktop interface built on `--state`.
- [macos-windows-manager](https://github.com/popstas/macos-windows-manager) — the window tracker that writes `CCFZF_WINDOWS_FILE`.

## License

MIT

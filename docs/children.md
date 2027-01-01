# Child sessions: `claude-wt-new`

A Codex or `agy` head opens children of its own agent by default, and can also
open Claude Code children (`--agent claude`, no `.agent` side file; requires
`# CCFZF_CROSS_AGENT_SPAWN_V1` in `claude-wt-new`, and the child communicates
with its head over `claude-wt msg` instead of `SendMessage`). For Codex and
`agy` children, the spawn `sessionId` identifies the child record while
`agentId` identifies the bus member and window — wait for `agentId` in
`childRecordFile` and check that the matching bus member is alive before
sending work to it.

One Claude Code session (the *head*) sometimes opens others for a task and
then writes to them through `SendMessage`. To do that it needs to know, at the
moment it asks for the window, both the id and the name of the session it gets.
`claude-wt-new` starts such a session with both fixed in advance and leaves a
note saying who asked for it.

```sh
claude-wt-new <cwd> <name> <sessionId> <promptFile> <permissionMode|-> <head|-> <headId>
```

`-` means "not given". `promptFile` may be `-` as well: the session then starts
without a first prompt, and so does an empty file. `headId` is required (see
[Who may open a child](#who-may-open-a-child)); `head` left as `-` is taken
from the head's mark. The prompt comes from a file
because the usual caller is a terminal template sent over ssh, where free-form
text would have to survive two rounds of shell quoting.

The checks: `cwd` is a directory; `name` and `head` are one line, not empty and
not starting with `-` (claude would read it as an option); `sessionId` and
`headId` are UUIDs; the permission mode is letters only, and claude itself
checks the value — except `bypassPermissions` (in any case), which a child never
gets: it counts as a wrong argument. A wrong argument means exit 2, a message on stderr, and
nothing written or started.

## Who may open a child

Only a running head session. A child may be one as well: once it has its own
mark it opens children of its own, to any depth. Before anything is written or
started:

1. `$CCFZF_HEADS_DIR/<headId>.json` (default `~/.ccfzf/heads`) exists and
   names `headId` as its `sessionId`. The head session writes this mark —
   `{sessionId, name, cwd, createdAt}` — when it takes the lead.
2. Claude heads (a mark with no `tool`, an empty one or `claude`) must appear
   in `claude agents --json`. Marks with `tool: "codex"` or `"agy"` require a
   matching live bus member in `claude-wt msg members --json`, and may open
   children of their own agent or Claude Code children (no `.agent` file;
   checked best-effort against `claude agents --json` so a live Claude session
   is not overwritten). A mark with any other `tool` is refused,
   naming it: an unknown agent is never checked as Claude
   ([ADR 0006](adr/0006-agent-table.md)). A mark can outlive its session.
3. `sessionId` is not a running session: the new record would otherwise
   overwrite the record of a live session, such as the head itself.
4. `sessionId` is not an ancestor of the head, dead or alive: walking up
   `headId` from the head through the children directory (following both
   `sessionId` and known vendor `agentId` links) never meets it. A
   record with that id would close the chain of heads into a loop. A loop
   already in the records (they can be edited by hand) ends the walk; it does
   not hang it.

Session ids are compared without regard to case.

The caller checks the same before it asks for a window; the wrapper checks
again because a request can reach the window manager without going through the
caller at all.

A refusal — the head check or the cwd root below — is exit 3 with the reason
on stderr; nothing is written or started.
In a terminal, any failure (2 or 3) waits for Enter, up to ten minutes: the
window was opened by a request that has long had its answer, and it would
otherwise close before anyone could read why.

## Where a child may run

The window manager may let a head open a child in any directory under one root
(its `claudeWt.childCwdRoot`), not only in the projects of its own list. It runs
on Windows and compares strings, so a symlink under the root that leads out of
it would pass there. The wrapper checks again on this machine:
`CCFZF_CHILD_CWD_ROOT` set and not empty means `cwd`, after `pwd -P`, has to lie
strictly under the root, also taken after `pwd -P`. The root itself is no
place for a child.

- Outside the root: exit 3, as any refusal.
- A root that is not an absolute path to a directory, or one the wrapper
  cannot enter: exit 2, a wrong argument. The same goes for a `cwd` it cannot
  enter.

A leading `//` counts as `/` in both: bash keeps it in `pwd -P`, and on Linux
it names the same directory.
- Unset or empty: no check, as before.

The manager's launch command sets it —
`exec env CCFZF_CHILD_CWD_ROOT='{childCwdRoot}' ~/bin/claude-wt-new …` — and
leaves it empty when the directory is in its projects list: a child admitted by
exact match is not held to the root. A variable and not an eighth argument, so
that an older wrapper with a newer command, and the other way round, still
work.

## Files next to the prompt

A child that needs an MCP server or a development channel (the
`telegram-delegate` channel server, for one) gets it through files that the
caller puts next to the prompt, named after the session id. The window manager
that sends the launch over ssh passes only the seven arguments and does not
have to know about them. The files are looked up in the directory of
`promptFile`, or in `~/.ccfzf/prompts` when `promptFile` is `-`:

- `<sessionId>.mcp.json` becomes `--mcp-config <its physical path>`. The path is
  absolute because claude starts after `cd` into the child's `cwd`. The wrapper
  does not read the file; claude does.
- `<sessionId>.channels` holds one channel per line, each passed on after a
  single `--dangerously-load-development-channels`. Empty lines are skipped, and
  an empty file adds no flag. Every other line must match
  `^server:[a-z0-9][a-z0-9-]{0,40}$` (the letters are ASCII whatever the
  locale): those lines end up in claude's argv.

  claude asks a person to confirm development channels ("Loading development
  channels"), and until then the child has no name and gets no prompt. When the
  file names exactly `server:telegram-delegate` and the launch has a terminal,
  the wrapper runs claude under a small PTY proxy that presses that Enter. It
  presses it once, only when the screen shows that dialog with that one channel
  and the cursor on "I am using this for local development", and only within
  `CCFZF_DEV_CHANNELS_CONFIRM_SEC` seconds of the launch (default 30, 0 turns
  it off). Any other list of channels, another screen or a changed wording of
  the dialog is left to the person at the window
  ([ADR 0007](adr/0007-dev-channels-confirm.md)).
- `<sessionId>.model` holds the model name, passed on as `--model <name>`
  (`claude-wt session spawn --model` writes it). Trailing newlines are dropped,
  and the rest must match `^[a-z0-9][a-z0-9.[\]-]{0,60}$`: `sonnet`,
  `claude-sonnet-5-5`, `opus[1m]`.
  With Codex it must match `^[a-z0-9][a-z0-9._-]{0,60}$`, such as
  `gpt-6.1-terra` or `gpt-6.2-sol`. An invalid or unreadable Codex model
  file refuses the launch instead of falling back to a different model.
  Claude aliases `sonnet`, `opus` and `haiku` are refused for Codex.
- `<sessionId>.effort` holds the effort level, passed on as `--effort <level>`
  (`claude-wt session spawn --effort` writes it): exactly `low`, `medium`,
  `high`, `xhigh` or `max`. Trailing newlines are dropped, nothing else is
  corrected. The effort is a condition of the launch: without it the child
  would silently start on the default level, so a bad or unreadable file is
  exit 2, as below. The flag holds for this launch only: a child that is closed
  and opened again with `claude --resume` may be back on the default effort,
  because nothing reads the file then.
  For Codex, the levels are `none`, `minimal`, `low`, `medium`, `high`,
  `xhigh`, `max` and `ultra`, passed as two arguments `-c model_reasoning_effort=<level>`.
  Codex model and effort are optional and independent; both launch paths
  pass them after the `agent codex --` separator, so the existing Codex
  journal preserves them for resume. Omitting one adds no override for it.
- `<sessionId>.no-advisor` starts the child without the advisor tool
  (`claude-wt session spawn --no-advisor` writes it): claude runs with
  `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1`, exported in the launch string after the
  rc file has run, so the rc file cannot undo it, and not as a prefix
  assignment, so an alias for `claude` still expands. Only the presence counts,
  the content is not read; argv stays the same. Like the effort it is a
  condition of the launch: a directory, a broken link or an unreadable file is
  exit 2. The variable rather than `--settings '{"advisorModel":""}'`, because
  claude keeps only the last `--settings` (checked on 2.1.335) and
  `CCFZF_CLAUDE_COMMAND` or an alias may carry its own. Everything the child runs inherits the variable (a `claude -p` from
  its Bash has no advisor either); a grandchild opened through this wrapper does
  not, since the variable is unset with the rest of the parent's environment
  (below). It holds for this launch only: a child closed and opened again with
  `claude --resume` has the advisor again.
- `<sessionId>.env` gives the child environment variables, one `KEY=VAL` per
  line (`claude-wt session spawn --env KEY=VAL` writes it), exported in the
  launch string after the rc file, like the one above. Only
  `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` is accepted, with a value of 1 to 64
  characters of `[A-Za-z0-9._-]`. It is a condition of the launch: any other
  line, an empty file or an unreadable one is exit 2. A grandchild does not
  inherit the variable, and it holds for this launch only.
- `<sessionId>.agent` makes the child another agent instead of Claude Code
  (`claude-wt session spawn --agent codex` writes it): exactly `codex`,
  trailing newlines dropped. The wrapper then runs
  `claude-wt agent codex --name <name> -- --sandbox danger-full-access -a never`
  (bus dir: `CCFZF_BUS_DIR` or `~/.ccfzf/bus`, created if missing)
  (`CCFZF_CLAUDE_WT_COMMAND` replaces `claude-wt`) with
  `CLAUDE_WT_SPAWN_ID=<sessionId>` exported after the rc file, so codex joins
  the bus by itself and its hook links its id to the record. The prompt file
  goes on as `--prompt-file <its physical path>`: it is codex's first prompt
  (the spawn's intro). Its final instruction sends READY to the actual head
  exactly once with a separate command `claude-wt msg send --to <headId> READY`,
  without `--reply-to`, commentary or wrappers; READY is not repeated in the
  window. A refused command must show its error. Later reports still use
  `--reply-to <msgId>`. With `-`,
  `claude-wt agent` sets its own. The permission mode is not passed
  (`bypassPermissions` is still a wrong argument). In `workspace-write`, the
  child can write under `cwd` and the bus directory, where `claude-wt msg send`
  writes its replies. With no `.sandbox` file, the wrapper first runs the
  probe and uses `workspace-write` on success. When `codex sandbox -- true` fails in `cwd` (bubblewrap blocked, as by Ubuntu
  24.04's `kernel.apparmor_restrict_unprivileged_userns=1`: every command
  codex runs would fail, `msg send` included), codex starts with
  `--sandbox danger-full-access -a never` instead and the window says so on
  stderr. Any of Claude's side files next to it (`.mcp.json`, `.channels`,
  `.fork`, `.no-advisor`, `.env`) is a wrong argument by its mere presence.
  `.model` and `.effort` are supported independently as described above. A
  file with anything else, or one that cannot be read, is exit 2 too.
- `<sessionId>.sandbox` is written for every Codex child by `session spawn`, defaulting to `danger-full-access`. The file
  holds one line containing exactly `workspace-write` or `danger-full-access`.
  The wrapper passes that mode after `agent codex --` and skips the probe.
  `workspace-write` also passes `--add-dir <bus dir>` for replies.
  `danger-full-access` lets Codex access files outside `cwd` with the host
  account's permissions. An invalid `.sandbox` file, or any `.sandbox` file
  for a Claude Code or agy child, is exit 2 before the child record is written.
  `session close` and `session end` remove the closed child's `.sandbox` with
  its other launch files. `session spawn` refuses any existing `.sandbox`
  entry for the chosen spawn ID, including a dangling symlink, and leaves it
  in place. An explicit sandbox file is created exclusively before the other
  launch files.

A line of another shape, or a side file that is not a readable regular file, is
a wrong argument: exit 2, and nothing written or started. The Claude model file is the
exception: a model is a wish, not a condition of the launch, so a bad name or an
unreadable file is not passed on, the reason goes to stderr, and the child
starts on the default model. Without the files the
command is exactly what it was before them. Nothing here removes them; that is
for whoever wrote them.

## What happens next

In this order:

1. `$CCFZF_CHILDREN_DIR/<sessionId>.json` is written through a temporary file
   (default `~/.ccfzf/children`):
   `{sessionId, name, head, headId, cwd, createdAt}`, plus `agent: "codex"`
   for a codex child (its hook adds `agentId` later). `head` is left out when
   neither the argument nor the mark has a name, `cwd` is the physical path,
   `createdAt` is unix seconds. If claude then fails to start, the record stays: nothing cleans the
   directory up, and nothing has to, since only the ids `--state` or `--dump`
   lists are ever looked up.
2. `[export CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1 &&] claude -n <name> --session-id <id> [--permission-mode <m>] [--model <name>]
   [--effort <level>] [--mcp-config <file>]
   [--dangerously-load-development-channels <server:name>...]
   [-- <prompt>]` (the variable, `--model`, `--effort` and the two after them from
   [files next to the prompt](#files-next-to-the-prompt))
   runs in an interactive `$SHELL` after `cd` into `cwd`, the same way ccfzf
   starts its own commands, so the rc file is read and `chpwd` hooks fire. The
   `--` keeps a prompt that starts with a dash from being read as an option;
   trailing newlines are dropped from the prompt.
3. The wrapper waits for claude and ends with its exit code — except that a
   session closed by a signal (HUP, INT or TERM: 129, 130, 143) ends with 0.
   Killing a child, closing its window or losing the ssh link is a normal end,
   and a terminal that keeps the window open on a non-zero code (Windows
   Terminal's `closeOnExit: graceful`) has to close it; a crash still shows. The
   wrapper traps those signals itself, so when the whole window goes it lives
   long enough to report 0.

`CCFZF_CLAUDE_COMMAND` replaces the claude binary here too, for the launch and
for `claude agents` (the tests put a fake there).

## What `--state` makes of it

A session that has a record gets two more keys in its `--state` row:

| Key | Meaning |
|---|---|
| `head` | the name of the session that opened it: the address `SendMessage` takes |
| `headId` | that session's id |

Each key is there only when the record has it, like `todo` and `comment`. They
are not `parent`: that one belongs to background forks, where it is the id of
the session that forked them.

The [sessions dump](dumps.md) gets `headId` only, whichever of `--state` and
`--dump` writes it.

The directory is listed once per `--state` or `--dump` call, and only the files
of sessions in the answer or the dump are opened. `CCFZF_CHILDREN_DIR=""` turns
the reading off for both.

## The name that sticks

`-n` sets the name that `ListAgents` and `SendMessage` use: the `name` in
Claude Code's own `~/.claude/sessions/<pid>.json`, with `nameSource: user`. The
title ccfzf shows as `title` comes from the transcript instead, and the two can
part: a hook that answers with `sessionTitle` once wrote its own
`custom-title` into such a session while `ListAgents` went on showing the `-n`
name. A head that wants to be sure of the address can look it up by the id it
chose, in `claude agents --json` or that registry.
The `session-name-from-branch` hook leaves a session alone once it has a
record in the children directory, so a child keeps its `-n` name on a feature branch.

## The parent session's environment

Run from a shell inside another Claude Code session, claude inherits that
session's markers (`CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_CHILD_SESSION`, the
messaging socket) and does not register as a session of its own. The wrapper
unsets every `CLAUDE_CODE_*` plus `CLAUDECODE`, `CLAUDE_PID`, `CLAUDE_EFFORT`,
`CLAUDE_PLUGIN_DATA`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PROJECT_DIR` and
`CLAUDE_ENV_FILE` before starting it; whatever the rc file sets comes back,
since the shell that runs claude reads it.

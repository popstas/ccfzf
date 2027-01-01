# The dumps

Every run writes down what it saw, so whatever else you script around Claude
Code can read it without paying for its own scan. Two files, both replaced on
every launch (and again on the way back from a kiosk command, where the data has
changed underneath).

`ccfzf --dump` rewrites the same files and exits — for callers that need a fresh
dump without opening the picker.

## `CCFZF_SESSIONS_FILE`

The newest sessions across **all** projects (`--limit`, 500 by default), newest
first, plus every live session and every session with a window open, so the file
always holds whoever a window on screen might belong to. The exception is
[sessions hidden by name](state.md#hidden-sessions): they are never in the file.
A 0-byte Claude transcript with no window and no process (power was lost right
after the start) is in neither the file, `total` nor `--state`; the `sessions`
count of its project still includes it.

The reader is a window tracker on another machine, and the fields are the ones
it needs — nothing else:

```json
{
 "generated": 1785460168.138,
 "total": 860,
 "shown": 104,
 "sessions": [
  {
   "id": "c5bf2507-7381-4aa9-979d-b66242f39d7f",
   "title": "Add a session picker",
   "cwd": "/home/you/projects/js/webapp",
   "live": true,
   "mtime": 1785460166.26,
   "kind": "interactive",
   "parent": "",
   "activityAt": 1785460166,
   "shell": false
  },
  {
   "id": "0b0e9a4e-1c43-4a39-8f3e-5d2a7c9e6f10",
   "title": "Fix the parser",
   "cwd": "/home/you/projects/js/webapp.fix-parser",
   "live": true,
   "mtime": 1785460100.5,
   "kind": "interactive",
   "parent": "",
   "activityAt": 1785460100,
   "shell": false,
   "leaf": true,
   "projectCwd": "/home/you/projects/js/webapp",
   "worktree": {"path": "/home/you/projects/js/webapp.fix-parser", "branch": "fix-parser"}
  }
 ]
}
```

`total` is how many sessions exist (Claude, codex and agy rows alike, whichever mode
wrote the file), `shown` how many made it into the file.
`activityAt` is when this session's hook last wrote, in epoch seconds, or 0 if it
never did — the reader ranks same-titled candidates by it, and computing it here
saves it a network `stat` per candidate. `kind` is `interactive` or `background`,
and `parent` names the session a background agent was forked from.

`leaf` is a boolean on every row, `true` included, as in [`--state`](state.md):
the session has no live children (no record of a live child in
`CCFZF_CHILDREN_DIR` names it as `headId`; a closed child does not count) and
no head mark without a child record (a fresh head is not a leaf; a head whose
children are all closed is). windows11-manager decides by it whether to draw the
model letter on a card; the model itself is not in the dump, the manager reads
`model`/`modelFamily` from `<id>.state.json`.

The dump never carries `subagents` (the subagent rows of `--state`): they are
for the picker only, and the dump's readers would turn them into buttons and
counters.

`projectCwd`, `worktree`, `headId`, `task` and `deploy` are present only when set, exactly as in
[`--state`](state.md): `projectCwd` is the owning project when it is not `cwd`
itself (a subdirectory of a project, or a git worktree — then the main
project), so the tracker can find the icon, badges and terminal profile by it;
`worktree` is `{path, branch}` of a session in a git worktree. `headId` is the
id of the session that opened or adopted this one, taken from its record in
`CCFZF_CHILDREN_DIR` (`~/.ccfzf/children/<id>.json`, see
[children](children.md)). There is no key for a session without a parent, or
when the directory is missing or turned off. Both `--state` and `--dump` write
it. The reader is windows11-manager: it builds the tree of sessions from it, to
see whose descendants are working. The head's name (`head`) stays in `--state`.

`task` is the vault task the session was recorded under by `sess2task`, the
same `{text, done, vault, more?}` as in [`--state`](state.md), and likewise
present only when there is one. Both modes write it; `--dump` reads the vaults
from `CCFZF_VAULTS_CONFIG` (default `~/.claude/vaults-config.md`) the same way.
windows11-manager hides the board's sess2task key by it. So a task `--state`
took from the saved links (`saved: true`) is in neither mode's dump: the session
may still need `/sess2task`.

`deploy` is the list of deploy targets a live session holds
(`[{target, branch, pr, since}]`, by `target`), the same value as in
[`--state`](state.md), and likewise present only when there is one. Both
modes write it, reading `CCFZF_DEPLOY_DIR` (default `~/.ccfzf/deploy`).
windows11-manager draws the deploy mark in the context circle by it; it does
not read the claims directory itself.

`cacheAt` is the time, in whole epoch seconds, of the last response that touched
the prompt cache of a live Claude session — the same value as `agent.cacheAt` in
[`--state`](state.md), taken from the session's own transcript, never from a
background descendant. The key is absent, never `0`: on a closed session, on a
session whose transcript tail has no such response (a turn that has only just
started, a compacted session not continued yet), and on every codex and agy row.
Both modes write it from the facts memo, so it costs no extra read of the
transcript. windows11-manager marks by it the cards whose cache is about to go
cold. A new mark alone does not force a rewrite: `--state` replaces the file
only once it is older than `CCFZF_STATE_DUMP_MAX_AGE` (30 s), and when nothing
calls `--state` or `--dump`, the mark in the file does not move.

`lost` is `true` on a session whose window the tracker still shows while no
agent process has answered for it for at least 60 seconds — the same value as
in [`--state`](state.md), and like it present only when true; Claude, codex and
agy rows alike. windows11-manager closes the dead window by it before it opens
the session again. The dump has no `disconnected`. Both modes write it, and the
count behind it lives in `CCFZF_LOST_FILE`.

For codex and agy, optional `spawnId` is the launch UUID from `--spawn-id` or
`session spawn`. It lets the window manager match the new session to its
window before the final session ID is known, even without a child record.

A codex row (`vendor: "codex"`, a codex member of the claude-wt bus, see
[codex in ccfzf](claude-wt.md#codex-in-ccfzf)) and an Antigravity row
(`vendor: "agy"`) have every field above — for codex, `title` is its bus name
and `activityAt` and `mtime` are the mtime of its rollout file — plus two more:
`vendor` and `agent: {state, summary, turnAt, contextPct, contextTokens,
compactPct}`, since codex has no hook files the tracker could read its state
from. Claude rows never carry `vendor`.

A live Claude row carries `agent: {contextPct, contextTokens, compactPct,
compactAt}` — the same values as in `agent` of [`--state`](state.md): context
from the status line over `state.json`, and `compactAt` (whole epoch seconds)
only while the session is compacted and not continued since. A key is absent
when its value is missing or zero, and `agent` is absent when all four are; a
closed Claude row never has it. There is no `state`, `summary` or `updated`
here: windows11-manager reads those from the hook files itself, and takes from
the dump the context that `state.json` stops updating after a compaction, and
the mark to dim the compacted session by. Both modes write it; like `cacheAt`,
it reaches the file only as often as the file is rewritten (`--state` at most
once per `CCFZF_STATE_DUMP_MAX_AGE`).

`shell` is `true` while a live session's turn is over (`review` or `idle`) but
a background command it started is still running. For Claude Code — Bash with
`run_in_background` (and, by the agent's code, a Monitor; not observed) — this
is what Claude Code itself writes as `"status": "shell"` in
`~/.claude/sessions/<pid>.json`. It replaces only `idle` there; mid-turn the
record says `busy`, and a pending question says `waiting`, background command
or not. A Claude agent too old to write a status is judged by its processes
instead: a child shell wrapped in `~/.claude/shell-snapshots/snapshot-…` while
the hook says the turn is over. For `codex` and `agy`, `shell` is judged by the
agent process's direct children while the turn is over (`review` or `idle`): a
child shell started with `-c` (unwrapping Codex's `bwrap` / `linux-sandbox`
prefix before `--`), or a child running in its own PTY after single-command
`exec` optimization; MCP servers, `codex-code-mode-host`, and agent hooks are
ignored. The command line itself stays out of this file — from here it travels
on into MQTT and Home Assistant, and a command line can carry a token. It goes
to [`--state`](state.md) only.

## `CCFZF_PROJECTS_FILE`

The project list, in the order the first picker shows it:

```json
{
 "generated": 1785460168.138,
 "projects": [
  {"path": "/home/you/projects/js/webapp", "name": "webapp", "mark": true,
   "sessions": 14, "live": 1, "mtime": 1785460166.26, "age": "12m"}
 ]
}
```

A project whose directory is gone, or is `/tmp` or inside it, is left out, by
the same rule as in [`--state`](state.md).

## Cost and atomicity

With the [state service](state.md#state-service) running, both files are also
rewritten by it, without any picker: at most every 30 s, when the inputs changed.

Both files are written through a temporary file and renamed into place, so a
reader never sees half a list.

The dump runs as a detached child and nothing on screen waits for it — reading
`--limit` file tails costs more than the picker itself: ~0.12 s cold, ~0.08 s
once the facts memo is warm, at the default of 100. Set either variable to an
empty string to turn that half off; set both and nothing is spawned at all.

## The facts memo

`CCFZF_FACTS_FILE` caches what the last run learned about each transcript — its
title, first prompt and size — keyed by path, so the next `--state` or `--dump`
does not reread every transcript's tail just to get `title` back.

`--dump` never needs the first prompt, so its record carries no `gist`/`gistDone`
keys at all — not "looked and found nothing" but "did not look" — and a later
`--state`, even when the transcript's `mtime` still matches, sees the missing
keys and goes looking anyway rather than trusting a half-empty record.

A record is recomputed once its transcript's `mtime` moves. The cached `gist` is
separately dropped whenever the transcript's `size` has shrunk since it was last
measured — the signature of a transcript replaced outright (restored from a
backup, compacted) rather than appended to, which an `mtime` bump alone would not
catch. A stable `gist` otherwise survives any number of appends unchanged.

The stored `gist` is capped at 200 characters, matching the field it used to
feed in `--state` (the answer no longer sends it: no reader looked at it). The file carries a version number; a version it does not recognise is
read as an empty memo, so a format change costs one cold run rather than a wrong
one.

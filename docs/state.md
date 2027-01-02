# `--state`, and the one file that comes the other way

`ccfzf --state` prints the whole answer as JSON on stdout, for a reader on
another machine: `generated`, `sessions`, `projects`, `projectOwners`,
`windowHost`, `windowPid`, `snapshots` and, on Linux, [`follow`](#--follow-the-answer-as-a-stream). Searching the text of the
conversations is a separate call, [`--search`](search.md).

`defaultModel` is the `model` string of this machine's user
`~/.claude/settings.json`, as written there (`"opus"`, `"claude-opus-5-6[1m]"`):
the model a new session starts with when none is named. A project's
`.claude/settings.json` is not read. No file, no key, broken JSON or a value
that is not a non-empty string — the key is absent. A change of the model changes
`fingerprint`, so `--if-changed` answers in full.

The sessions are the same set as in [the dump](dumps.md). Each record carries
`id`, `cwd`, `title`, `mtime`, `live` and `kind` always, and beyond them only
what is set: `pid`, `tty`, `tmux`, `zellij`, `parent`, `frozen`, `prompts`,
`todo`, `comment`, `autoCompact`, `task`, `entrypoint`, `createdAt`, `spec`/`plan`, `agent`, `window`/`windows`,
`projectCwd`/`projectType`, `worktree`,
`shell`/`shellCmd`, `disconnected`, `lost` (see below), `wait` (declared by `claude-wt wait set`: `{kind, ask, clearBy?, setAt}`, see [claude-wt.md](claude-wt.md)), `snooze` (the request of `claude-wt session snooze`, from `<id>.snooze.json`: `{until, at}`, Unix seconds; `until: 0` — the request is withdrawn; no key without a readable file with whole numbers and `at` above 0; the reader applies each `at` once; on Claude, Codex and agy rows, with `humanAt`, `askedAt`, `mailAt`, `loudAt` and `quiet` overlaid from hooks and `<id>.mail.json` on all three; `--state` only, not the dumps), `steps` (execution steps set by `claude-wt steps`, read from `<id>.steps.json` in the hook state directory: `[{name, percent, done, type, color}]`, numbered by place from 1, integer percents that the command keeps at a total of 100; `type` is the id of the step type — the one stored by `claude-wt steps set 'N code: …'`, else guessed from the words of `name`, else `other` — and `color` its palette key, both from `claude-wt steps types` (`~/.config/claude-wt-step-types.json`, else [`cli/lib/step-types.json`](../cli/lib/step-types.json)) as it is at this read; neither key when the list cannot be read: a broken file, or, without a file of the user's own, the python block run on its own (the picker's local mode on Windows), which has no built-in list next to it; no key without a list, one bad entry drops the whole list; Claude, Codex and agy rows alike; `--state` only, not the dumps), `stepsTime` (the clock of that list, from the same file: `{startedAt, forecastMin?, finishedAt?, nowStartedAt?}` — Unix seconds, the forecast in minutes for the whole task from its start; whole numbers above 0; `startedAt` is always there, `forecastMin` and `finishedAt` only when set; `nowStartedAt` is when the current step began: the latest `doneAt` of the done steps, `startedAt` when none is done, absent when every step is done or a done one has no valid `doneAt`; no key without `steps` or without a valid `startedAt`, a bad `forecastMin` or `finishedAt` drops only itself; `--state` only, not the dumps), `deploy` (deploy targets the session holds, see below), `taskStatus` (see below), `leaf` (see below), `treeCostUsd`/`treeCostLowerBound` (see below), `subagents` (see below), `vendor` (`"codex"` on a codex row, absent on Claude's), `autopilot` (see below), `telegram` (see below), and the `head`/`headId` of a session started by
[`claude-wt-new`](children.md). An
empty value — `""`, `0`, `false`, `null`, `[]` — is left out rather than sent;
the reader treats a missing key exactly as it treated the empty one. Two
exceptions: a `live` session always carries a numeric `pid` (zero when only an
open window makes it live), and an `agent` record always carries `updated`.
`autoCompact` is the other way round: it is only ever `false` (the picker's
auto-compact is turned off for the session) and is sent as such; no key means
on. `leaf` is always a boolean, `true` included: a ccfzf without the field
sends no key, and the reader must tell that from an answer.
Inside `agent` the same rule applies, and `lastSummary` is left out whenever
`summary` is set, since the reader only falls back to it on an empty `summary`.

`createdAt` is when the session was created, in whole epoch seconds: the time of
the first timed record of its transcript (Claude), rollout (`codex`) or
`transcript.jsonl` (`agy`). Unlike `agent.started`, which the hook rewrites on
`/compact` and resume, it does not move. No transcript yet, or no time in its
first 40 lines — no key. A fork or a resume into a new file that copies the
history keeps the date of the original. It is not in [the dump](dumps.md).

`spec`/`plan` come from what the session itself said or passed to a tool (`user`
and `assistant` records of the transcript), not from tool output or attachments
such as the git status snapshot, which list files of other sessions. A found
value stays in the facts cache after it leaves the transcript tail. A session
that named no paper of its own gets the project's fresh one.

An `agent.state` of `active` whose `updated` is more than 30 minutes old is sent
as `idle`, with `updated` and `event` left as they were. The hook marks every
tool call, so a working agent is never silent that long; a record frozen on
`active` means the end of the turn never arrived (an interrupted turn, a killed
process). This applies to records from the hook and from the transcript tail
alike. The dump carries only the context and compaction fields of the agent
record ([dumps](dumps.md)), but its `shell` flag reads the same settled state.

`agent.asks` is `true` when the agent's last answer contains numbered questions
with lettered options. It is a fact about that answer: whether the session is
live or has an open window does not matter. The state must be `review` or
`idle` in the hook's own record, before the 30-minute rule above: a stuck
`active` sent as `idle` has no key, since its questions belong to an earlier
answer. The `choices` record must also be valid. Otherwise there is no key. The
questions themselves are not sent. A pending `AskUserQuestion` or permission
request is the `question` state and does not count. A record read from the
transcript (`source: "transcript"`) never has the key, since only the hook
parses the answer. A background agent has its own record and its own flag. The
dump does not carry it.

The state and `choices` checks are the same as in windows11-manager, but the
flag does not mean that its answer buttons are shown: those also need an open
window, which only windows11-manager checks. ccfzf-picker shows its `?` only
for a live session, with or without a window.

`shell` is `true` on a live session (Claude, `codex`, or `agy`) whose turn is
over (`review` or `idle`) while a background command still runs — the same flag
as in [the dump](dumps.md), where its rules are. `shellCmd` is the start of
that command, whitespace collapsed, cut to 80 characters, for the card; empty,
and so absent, when the command line could not be read (always on Windows,
where the registry answers for Claude but no process list does). `shellCmd` is
sent only in `--state`, never in the dump.

`lost` is `true` when a window tracker still shows a window of the session but
no agent process has answered for it for at least 60 seconds — typically the
ssh connection dropped and took the agent with it, while the window stayed.
Such a row also carries `disconnected: true`; `live` is not changed, so a
Claude row stays `live` (the window makes it so) and a Codex or agy row stays
not `live`. The minute covers a session that is still starting and the window
still bound to the old id after `/clear`. A Claude session also counts as alive
for 2 minutes after its last hook mark, so the flag can take about 3 minutes to
appear. The count lives in `CCFZF_LOST_FILE` (`$XDG_CACHE_HOME/ccfzf/lost.json`),
keyed by the windows file and windows directory of the caller, so services
that watch different trackers can share the file. `--state` and `--dump` both
set it; a reader without it should treat the row as before.

`disconnected` without `lost` is `true` on a live session whose ssh link is
gone while the agent lives on: the client side slept or lost the network, sshd still moves
the agent's output into TCP, and nobody acknowledges it. The sign is the send
queue of that ssh socket — non-empty, not shrinking between samples, and
stalled, for at least 8 seconds. Stalled means the kernel is retrying: the
retransmission timer fires (`retrnsmt` > 0 in `/proc/net/tcp`, nobody ACKs)
or zero-window probes go out (the ninth field, `icsk_probes_out`: the data
cannot leave at all). The queue alone is not enough: a healthy session that
writes all the time (a status line, a spinner) always has a packet in flight,
but its ACK comes back within a round trip and neither counter moves.
The socket is found through `SSH_CONNECTION` in `/proc/<pid>/environ` and
matched on all four of its fields against `/proc/net/tcp{,6}`, which takes
neither `ss` nor root. The two samples are two neighbouring `--state` calls,
not a sleep inside one: the previous sample lives in `CCFZF_SENDQ_FILE`
(`$XDG_CACHE_HOME/ccfzf/sendq.json`), and one older than 60 seconds is replaced
rather than compared, so a reader polling every few minutes never sees the
flag. Skipped: sessions inside tmux or zellij (their `SSH_CONNECTION` belongs to
a client that may be long gone, while the session is fine), sessions without
`SSH_CONNECTION`, and sessions whose socket is already closed. A session moved
by `reptyr -T` is judged by the connection of the reptyr that holds it, not by
the stale one in the agent's own environment. Linux only; an agent that writes
nothing leaves no trace in the queue. The dump does not carry `disconnected`.

`taskStatus` is whose move it is, judged from the session's last answer:
`{name, turn, confidence, manual, at, color?}`. `claude-wt task status` writes the
result into `<id>.task-status.json` of the hook directory (see
[claude-wt.md](claude-wt.md#task-status-the-task-status-of-a-session)); `name`
and `turn` (an `id` of the file's `turns`, by default `you`, `agent`, `other`,
`nobody`, `unclear`; or `done`) are looked up by its id in
`~/.config/claude-wt-statuses.json`, so a renamed status is shown under the new
name. `color` is that responsible's colour (a palette key, see
[claude-wt.md](claude-wt.md#task-statuses-task-jev-key-the-task-status-settings);
`green` for `done`); it is absent when the file has no `turns` section or the
section does not name a known colour for this `turn`. `confidence` is `null` for the status given to a message with
questions without asking the model, `manual` is a human's choice, `at` (ISO)
is when it was determined. The key is absent when: there is no statuses file
(the built-in list alone does not give it); the agent is working
(`agent.state: "active"`); the session has a newer answer than the one judged
(`at` of `<id>.answer.json`, for a codex turn with questions the `turnId` of
`<id>.asked.json`), or has neither file, as on a machine without the hooks;
the id is not in the list; the confidence is below `settings.minConfidence`
and the choice is not manual. The dump does not carry it.

`autopilot` is the autopilot flag of a head session: `true` or `false`, written
into its head mark (`$CCFZF_HEADS_DIR/<id>.json`) by `claude-wt head autopilot
on|off`. The key is present on a Claude, Codex or `agy` row with a head mark
whose title does not start with `co-` or `.co-` (a coordinator), so unlike the
other booleans `false` is sent: a missing key means "no such switch here". The
mark is matched by the row's own `id`, so a Codex `/clear` (`movedFrom`/`movedTo`)
does not inherit an old thread's mark. A broken mark or a value that is not a
boolean reads as `false`; a mark naming another `sessionId` gives no key. The
dump does not carry it.

`telegram` is the Telegram chat connected to the session by `claude-wt telegram
connect` ([claude-wt.md](claude-wt.md#telegram-replies-into-a-session)):
`{title, chat, chatId?, topic?}`. The key is present only on a live Claude row (`connect`
refuses codex and agy) for which
telegram-resender has confirmed the current subscription: `subs/<id>.json` and
`state/<id>.json` in the exchange folder carry the same `requestId` and `state`
says `ok: true`. `chat` is what was passed to `connect`, `title` is the chat
title (at most 120 characters, the `chat` when it is empty), `chatId` the chat's
number from `state` (a whole number; `chat` may be the word `last`), absent
without one — it is what [`telegram send`](claude-wt.md#telegram-send-a-proofread-message-to-a-person-or-a-chat)
is told to send to, `topic` is the forum
topic, from `state`, else from `subs`, absent without one. Both strings are one
line, a lone surrogate in them becomes `?`. The folder is
`CLAUDE_WT_TELEGRAM_DIR`, from the environment or
`~/.config/claude-wt-telegram.env`; without the setting there is no key. The
dump does not carry it.

`task` is the Obsidian vault task the session was recorded under:
`{text, done, vault, more?}`. The link is a `- Сессия <name>` sub-item in a
task's block of a vault's `tasks.md` (the `sess2task` skill writes it), and the
vaults are the sections of `CCFZF_VAULTS_CONFIG` (`~/.claude/vaults-config.md`)
that name both `` `vault` `` and `` `tasks` ``. The sub-item belongs to the
nearest line above with a checkbox and a smaller indent, so one under a nested
`- [ ]` belongs to that task. The name is the first word after `Сессия `,
leading junk such as `└` dropped (a leading `.` or `_` stays: child sessions of a head are named `.child`), and is matched exactly against the session's
`title` — a session renamed after it was recorded gets no task from the vault (a
saved link, below, still applies). With several
tasks under one name an open one wins over a done one, then the freshest by its
`➕` date; the rest are counted in `more`, present only when non-zero. `text` is
cleaned of Tasks plugin marks (`➕ 📅 ✅ ⏳ 🛫` with their dates, priority marks)
and link markup (`[[a|b]]` → `b`, `[t](u)` → `t`) and cut to 120 characters;
`vault` is the vault directory's name. The files are read whole on every
answer, about 2 ms for two vaults of 70 and 100 KB.

When the vaults have no task for the session — the weekly report removed it, or
the session was renamed — `task` is the link saved by `claude-wt stats durations`
in `~/.ccfzf/stats/task-labels.json` (see [claude-wt.md](claude-wt.md)), looked
up by `sessionId`: `{text, done, vault, saved: true}`. `saved` is absent on a
task read from a vault, and a vault task always wins. A record written without
`done` reads as done (the report removes only closed tasks), without `vault` as
`""`. An ancestor's task is never substituted. A missing or unreadable file gives
no key. Claude, codex and agy rows alike. The sessions dump never carries a
saved task.

`deploy` is the list of deploy targets a live session holds through
`claude-wt deploy claim` ([ADR 0002](adr/0002-deploy-claim.md)):
`[{target, branch, pr, since}]`, sorted by `target` (one session may hold
`nb:ccfzf-picker` and `mac:ccfzf-picker` at once). The claims are the files
`<target>.json` in `CCFZF_DEPLOY_DIR` (default `~/.ccfzf/deploy`, an empty
value means the default, as in the CLI); dot files (a claim being written),
the `locks` subdirectory, broken JSON, a record whose `target` is not its file
name (such as the `claim --wait` queue `<target>.queue.json`) and the `manual`
holder are skipped. `pr` and `since` are as in the
record (`pr` a number or `null`). Only the holder's own row carries it, and
only while the row is `live`: a closed session's row has no key, and neither
have its ancestors. A codex holder's claim may still carry the thread id from
before `/clear` while its row has the new one: the claim goes to the row at the
end of the bus members' `movedTo` chain. The picker draws the deploy mark in the
context circle by it; the dump carries the same field.

`leaf` is `true` when the session has no live children: no record in
`CCFZF_CHILDREN_DIR` (`~/.ccfzf/children/*.json`) names it as `headId` for a
child that is live (the same `live` as the row's own; a codex child counts
through its live row). A closed child does not hold its parent, although its
record stays (nothing prunes the directory) and still counts in
`treeCostUsd`. A head mark (`$CCFZF_HEADS_DIR/<id>.json`, default
`~/.ccfzf/heads`, set by `claude-wt head mark`, never removed) keeps the session
a non-leaf only while it has no child record at all: a head is not a leaf before
it opens its first child, and is a leaf again once all its children are closed.
Records are checked as for `headId` (file name equals `sessionId`, `headId` is
a UUID). Every record has to be read, since a head has no pointer to its
children; the result is kept in the facts memo by the directory's mtime
(writers rename into it), about 5 ms on a miss for 400 records. Codex rows get
it too. The executor cards draw the model letter (`agent.modelFamily`) on
leaves; which leaves (only children of a head, or any) is the reader's choice,
by `leaf` and `headId`. The dump carries the same field.

`treeCostUsd` is the cost of a session's whole tree in dollars with cents: the
session itself plus every descendant by the records in `CCFZF_CHILDREN_DIR`,
followed by `headId` down any depth, closed descendants included. Each cost is
read straight from `~/.claude/claude-wt/<id>.status.json` — `costUsdExact`
(cents, written by the status line; it includes what earlier processes of the
session spent, [hooks.md](hooks.md#cost-across-restarts)), else the whole-dollar `costUsd` of an
older file — not from the rows of this answer, so a closed executor outside the
`--limit` newest still counts while its `status.json` lives (pruned after a
week of silence). A codex child is also looked up by its thread id. The walk
remembers where it has been, so a cycle in the records is counted once. The
sum is in whole cents, rounded to `0.01` only on output. `treeCostLowerBound`
is `true` when some session of the tree (the root included) has no cost data:
no `status.json` (pruned, codex, agy, a session of another machine) or no cost
in it; the sum is then a lower bound and the picker shows `Σ≥$N`. Both keys are
only on rows with children (records naming the session as `headId`; a head
mark alone does not count); no children, a zero sum or a full sum gives no
key. They are not in the dump. `ccfzf --tree-cost <id> [--since <unix>]` gives
the same sum with a per-session breakdown (a codex or agy child's node carries
`agent`). `claude-wt stats cost` reads the
money from Loki instead and falls back to this sum only when Loki is down and
the period is open ([claude-wt.md](claude-wt.md#stats-cost-cost-of-a-heads-tree)). The agent's own
`costUsd` stays in whole dollars.

`agent.contextTokens` is the tokens in the context now (an integer; absent = 0 =
unknown) and `agent.compactPct` the share of the way to auto-compact, 0-100
(absent = 0 = the boundary is unknown). `contextPct` is unchanged (share of
the window). Claude: input plus output tokens of the status line, else the
transcript estimate; `compactPct` is the status line's `used_percentage`, and
when that is null or 0 (start, `--resume`, after `/compact`) it is rescaled from
the previous record: `tokens * previous compactPct / previous contextTokens`,
`0` with no previous record. Codex: `last_token_usage.total_tokens`, and
`compactPct` is tokens over `model_auto_compact_token_limit` from
`$CODEX_HOME/config.toml` (top-level key, `348_800` allowed); no file, no key
or a limit not below the window gives `0`. Agy: the sum of `current_usage`
(input, cache read, cache creation, output; never the cumulative
`total_output_tokens`), `compactPct` is `used_percentage`, and the start frame
(`current_usage: null`, `used_percentage: 0`) keeps the previous values.
A reader that gets neither key shows `contextPct` as before.

Claude hook rows include `agent.userInputAt` (Unix seconds, 0 before the first
user prompt), `agent.extendStartedAt` (Unix seconds of the first successful
global dot, 0 without a series) and `agent.extendExpired` (true from hour 12).
`agent.extendNotified` appears when the three-hour notification succeeded.
A newer user prompt resets the series. Dots, letters even from the head,
subagent hand-backs and compaction preserve it. See
[session extend](claude-wt.md#session-extend-the-pickers-cache-extension).

`agent.humanAt` is the time of the last prompt from the human or the session's
own head (hook field `humanAt`, [hooks.md](hooks.md#turn-origin-and-quiet));
unlike `agent.turnAt`, a subagent hand-back or a wrapper does not move it. It is
the start of the current turn for `subagents` below. Hook only: absent = 0 =
unknown.

`agent.askedAt` is the time of the last new question to the human (permission,
question, `AskUserQuestion`, new numbered or free questions at a turn end), and
`agent.mailAt` the arrival of the last letter from outside (`telegram-connect`,
`claude-wt msg` from outside the session's head tree), held letters included
([hooks.md](hooks.md#wake-marks)). Both are epoch seconds across Claude, Codex
(overlaid in `codex_sessions` from `codex-choices` `state.json` and
`<id>.mail.json`; a fresher rollout still wins `state`/`summary`/`updated` over
a stale hook record) and `agy`; absent = 0 = never. The picker wakes a snoozed
session by them.

`agent.model` is the raw `model.id` from the status line input
(`claude-sonnet-5-5`, `claude-opus-5-5[1m]`), and `agent.modelFamily` the word
after `claude-` in lower case: `opus`, `sonnet`, `haiku`, `fable`, or any other
word as it is. An id that does not parse (`claude-3-5-sonnet-…`, another
vendor's) has `model` and no `modelFamily`; no model known, no keys. The model
is read from `<id>.status.json` first, then from `<id>.state.json` (like
`contextPct`): the status line redraws after `/model`, the hook writes
`state.json` only on its next event. The family is derived from the chosen id,
so the pair never disagrees. The reader's letter is the first letter of
`modelFamily` in upper case (`O`, `S`, `H`, `F`); no key, no letter. There is
no fallback to the transcript: every session on this machine runs the status
line, and executors are always opened here.

`projectCwd` is the project the session belongs to, for grouping by project type:
the nearest ancestor of `cwd` (or `cwd` itself) among the window tracker's
`projects[].cwd`, matched on whole path segments (`/a/bc` is not under `/a/b`);
failing that, the nearest ancestor bookmark; failing that, `cwd` itself. It is
sent only when it differs from `cwd` — for about 4 sessions in 500; on every
row it would add 30 KB to an answer polled once a second. The top-level
`projectOwners: true` says this aggregator computes owners, so a reader seeing
the flag and no `projectCwd` takes `cwd` as the owner, and a reader seeing no
flag is talking to an older aggregator that knows no owners at all.
`projectType` is the `type` of the owning tracker project, absent when it has
none — so a session in a project's worktree gets the project's type. The reader
has only exact `cwd` matches, hence the fields.

A session in a git worktree is owned as if its `cwd` were the same path inside
the main repo, so `projectCwd` is the main project (or its tracker project) and
`projectType` is its type; the worktree directory has no row in `projects`. An
own bookmark or tracker project on the worktree (or inside it, above `cwd`)
wins over that. Such a session also carries `worktree: {path, branch}` — the
worktree root and the branch from its `HEAD`, empty when detached; the key is
absent for every other session, a submodule included. A worktree is remembered
in `~/.ccfzf/worktrees.json` (`CCFZF_WORKTREES_FILE`) as
`{"<root>": {"main", "branch", "seen"}}`, written only when something changes
and at most daily for `seen`, which is refreshed both when the worktree is seen
and when a removed one is asked about; an entry whose directory is gone and
that nobody asked about for 180 days is dropped. A removed worktree is answered from there; one
removed before this memory existed is not recognized.

What the reader never looked at is not sent at all: `file`, the per-session
`projects`, `gist`, `doing`, `age` and `activityAt` (that one is for the dump).
The answer is compact JSON, without spaces after `,` and `:`. Together this
took the answer at `--limit 300` from 644 KB to 292 KB, and at 500 from 928 KB
to 371 KB — it travels over ssh once a second while the picker is shown.

`projects` is close to what the `projects` mode shows, minus the colouring —
`{path, name, mark, sessions, live, mtime}`, no `age`, because a reader that
formats the age itself would otherwise carry two answers that drift apart — plus
an optional `hotkey` on any row a window tracker has registered a shortcut for,
an optional `icon`, and an optional `type` (`work`, `home` or another group name
from the tracker's project list).

A project with a hotkey but no sessions and no bookmark gets a synthetic row here
that the `projects` mode itself would never show, so the shortcut does not drop
out of the answer exactly when nobody has touched the project in a while. A
marked project nobody has ever opened has no transcripts to date it, so its
`mtime` is `0` — and those are precisely the rows the reader needs the list for.

A project whose directory no longer exists has no row, in all three modes
(`projects`, `--dump`, `--state`): it cannot be opened, since `cd` would fail.
A bookmark, a live session or an entry in the tracker's project list (with or
without a hotkey) keeps the row. Nothing is remembered, so the row comes back
with the directory. Its sessions are not touched: they stay in `sessions` with
the same fields. Only a path the system reports as missing, or as not a
directory, counts; one that could not be checked (no permission, a failing
network drive) keeps its row.

`/tmp` itself and everything inside it has no row either, even when the
directory exists: agents check their work there, and none of it is a project.
The same three reasons keep such a row, and its sessions are not touched. The
rule looks only at the path (`/tmp`, or `/private/tmp`, where it points on
macOS). `$TMPDIR` and the Windows temp folder do not count.

`subagents` lists the Claude Code subagents of the current turn, only on a live
Claude session (never on a closed one, a codex or agy row, and never as records
of their own: no reader but the picker should see them). Source:
`<sid>/subagents/agent-<agentId>.meta.json` next to the transcript, with
`agent-<agentId>.jsonl` beside it. Each item is
`{id, description, agentType, model, state, status, startedAt, endedAt, costUsd}`,
empty values left out, ordered by `startedAt`:

- visible: started (its prompt, the first `user` record of its transcript) at or after
  `agent.humanAt`, else `agent.turnAt`; with neither, only the running ones. A
  resume by `SendMessage` is a new start: `startedAt` is the time of the
  resuming `toolUseResult` in the parent transcript, so a subagent from an
  earlier turn resumed in this one is visible, while `costUsd` still covers its
  whole transcript;
- `state` is `done` when the meta has `"finished": true`, when the parent
  transcript has a `<task-notification>` with its `<task-id>` (background
  subagent), or a `toolUseResult` with its `agentId` and a status other than
  `async_launched` (foreground subagent); else `active`. A subagent resumed by
  `SendMessage` (a `toolUseResult` with its `resumedAgentId` in the parent
  transcript; Claude Code rewrites its meta without `finished`) is `active`
  again until its next end: a notification with the `<tool-use-id>` of that
  resume (late copies of the earlier notification do not count). `status` is that end
  status when it is not `completed` (`failed`, `killed`…); `endedAt` is the
  mtime of a done subagent's transcript;
- `model` is the last reply's `message.model`, else the meta's `model`
  (`inherit` takes the parent's `agent.model`);
- `costUsd` is an estimate (±$1): the tokens of each unique `message.id` in the
  subagent's transcript, advisor iterations included, times a built-in price
  table (`SUBAGENT_PRICES`, derived from Loki on 2026-12-16). A model missing
  from the table gives no `costUsd`. This money is already in the parent's
  `agent.costUsd` and enters no sum: not `treeCostUsd`, not `--tree-cost`, not
  `claude-wt stats cost`.

No network: transcripts are read incrementally from the last offset and
remembered in the facts file (`subagents` per subagent transcript,
`subagent-ends` per parent transcript, with ends and resume times); a done subagent whose file has not
grown is not read again. The field changes the `--if-changed` fingerprint.

## Hidden sessions

Service sessions are left out of the lists by name. The patterns are shell
globs matched case-sensitively against the whole `title`:

```json
{"names": ["srb-app-[0-9]*", "srb-app-*-check", "morning-time*"]}
```

These are the defaults; the file `~/.ccfzf/hide-config.json`
(`CCFZF_HIDE_CONFIG`) replaces the whole list, `{"names": []}` or an empty
variable hides nothing, a broken file gives the defaults. A session without a
name never matches these patterns.

A hidden session is not in `--state` and not in the sessions dump, but it keeps
its address: `--session <name|id>` opens it, and `leaf`, `treeCostUsd` and
`deploy` of other sessions are computed as if it were listed. The members of
`snapshots[].sessions` are left out too, by the same name patterns and by the id
of a hidden row; the title in a snapshot was taken when the snapshot was saved
and may differ from the session's current name, which is why the id counts as
well. A snapshot whose members are all hidden stays, with an empty list.
`projects` counts are not filtered on purpose: `sessions` counts transcript
files and `live` includes live hidden sessions, because a name can only be read
from a transcript and the project list must not read every `.jsonl`. A session you open by hand under a matching name is hidden
too: rename it.

`CCFZF_SHOW_HIDDEN=1` makes `--state` (not the dump) include hidden sessions,
marked `"hidden": true`, and the hidden members of snapshots. `claude-wt` reads the state this way, so `tree`,
`session open`/`type`, window commands and `stats cost` still find them, while
`waiting` skips them (`waiting --tree` may still name one as the head of a
waiting child). `ccfzf --hidden <id>...` prints, as a JSON array, which of the
given Claude sessions are hidden, by their transcripts (titles are memoized in
`CCFZF_HIDDEN_FILE`); `claude-wt stats spend`
asks it and does not count them; a session whose transcript is
gone has no name and is counted.

## `--if-changed <fp>`

Every full answer carries a `fingerprint`: 16 hex characters of a hash over the
answer itself, with sorted keys, minus what changes without meaning anything to
the reader — `generated` at the top and `lastSeen` in each window record. The
exclusions are named one by one rather than listing what goes in, so a field
added later is covered by the fingerprint without anyone remembering to add it.

`ccfzf --state --if-changed <fp>` builds the whole answer as usual and, when its
fingerprint is still `<fp>`, prints only

```json
{"unchanged":true,"fingerprint":"<fp>","generated":1785460168.4}
```

instead of hundreds of kilobytes. Anything else in `<fp>` — stale, mistyped,
from another `--limit` — just gets the full answer with the new fingerprint. The
dump and the transcript memo are written before that fork, so the short answer
changes nothing on disk.

A reader holding a cached answer keeps that answer's `lastSeen`: it is out of the
fingerprint precisely because it ticks every few seconds while nothing else
moves, and nothing should rely on it being fresh.

Compatibility goes both ways. A reader that never sends the key gets the full
answer as before, with one extra top-level field. A version of `ccfzf` older than
the key rejects it like any unknown argument (`--state takes no other mode
flags`, exit 2) and has no `fingerprint` in its answer — so a reader should send
back only a fingerprint it got from the same source, and drop it on any failure.
The python block run directly (the Windows road, no bash wrapper) takes
`--limit <n>` and `--if-changed <fp>` after `--state` in either order and ignores
anything it does not know.

The one file `--state` writes is the sessions dump, and only when that has gone
stale (30 s) — the picker that used to keep it fresh is the one that now calls
`--state`. With the [state service](#state-service) running, the service writes
the dumps.

## `CCFZF_WINDOWS_FILE`

Everything in the answer is derived here — except one thing, which cannot be:
whether a session has a terminal **window** open. This side sees processes, not
windows, and on a remote setup the windows are not even on this machine.

So `CCFZF_WINDOWS_FILE` is read rather than written. Whoever tracks the windows
drops it next to the dumps:

```json
{
 "host": "the-machine-with-the-screen",
 "pid": 4312,
 "generated": 1785460168,
 "lastInputAt": 1785460150,
 "windows": {
  "c5bf2507-7381-4aa9-979d-b66242f39d7f": {"title": "webapp", "desktop": 2, "lastSeen": 1785460166, "minimized": false}
 },
 "snapshots": [
  {"id": "s1", "created": 1785460100,
   "sessions": [{"id": "c5bf2507-7381-4aa9-979d-b66242f39d7f", "title": "webapp", "cwd": "/home/you/projects/js/webapp"}]}
 ],
 "projects": [
  {"cwd": "/home/you/projects/js/webapp", "name": "webapp", "hotkey": "Ctrl+F11"}
 ]
}
```

Sessions listed there gain a `window` field; `host` and `pid` come out as
`windowHost` and `windowPid`.

`host` lets the reader tell whether those windows are on the screen it is sitting
in front of. `pid` is there because Windows hands the foreground only to the
process that already owns it or caught the last input event, so a reader raising
a window must first grant that right to the tracker by pid.

`lastInputAt` is the time of the last keyboard or mouse input on that machine
(whole seconds since the epoch, by the machine's clock, like `generated`);
the key is absent when the tracker cannot tell. `--state` ignores it. The
Telegram bot reads it from every `~/.ccfzf/windows/*.json` to decide whether Stas
is at a computer ([`notify --when-away`](claude-wt.md#notify-a-message-to-stas)):
the latest value of all files counts, a missing or malformed one counts as no
data, and a value more than 5 minutes in the future (a fast clock) is ignored.

`snapshots` is saved window layouts the tracker remembers, echoed into the
answer's own `snapshots` field so a reader can offer "restore this layout"
without asking anyone. `projects` is `cwd`/`name` plus an optional `hotkey`,
`icon` and `type` for every project the tracker knows — windows11-manager sends
all of `claudeWt.projects`, and an entry with none of the three is kept too, since
it still owns the sessions in its subdirectories (`projectCwd`); only an entry
without a `cwd` is dropped. They are joined into the answer's `projects` list by
`cwd`, and a hotkey is the reason a project can show up there with no sessions
and no bookmark at all — an icon or a type alone does not add a row. `type` is
trimmed and lower-cased on read.

A window's `focusedAt` is when the human last brought that window to the front,
and `unreadAt` is when somebody explicitly marked the session unseen again
(the picker's Mark unread, `claude-wt session unread`) — both epoch seconds, `0`
when absent or junk. A reader that keeps its own "seen" mark treats the session
as unseen while `unreadAt` is newer than both its own mark and `focusedAt`.

A window's `minimized` says the window is folded into the taskbar or the Dock —
something only the tracker can see, and something a reader needs to dim that row
or leave it out of a tiling layout. Only a real `true` counts: a tracker of an
older version writes no such field, and anything else reads as an ordinary
window — a dimmed row for an open window costs more than an undimmed one for a
hidden window.

A window's `background` says the user sent it to the background and it is still
minimized (windows11-manager's `window taskbar <session> background`); the
picker offers "From background" for it. Such a window is reported with
`minimized: false`, so this field is the only sign. Same rule: only a real
`true` counts.

## `--auto-compact <id> on|off [host]`

The picker's auto-compact (it types `/compact` into a session idle for almost
the hour the prompt cache lives, via `claude-wt session compact`, see
[claude-wt.md](claude-wt.md)) can be turned off per session. The flag lives on
this machine, like the comments, so every picker reads the same one from
`--state`: `~/.ccfzf.autocompact.json` (`CCFZF_AUTOCOMPACT_FILE`, empty turns
reading and writing off), `{<sessionId>: {off: true, at, host}}`. `on` removes
the entry, `off` writes it; other entries are kept, the file is replaced
atomically. A bad id or a value other than `on`/`off` is exit 2. fzf is not
needed. The session then carries `autoCompact: false` in `--state`, and a
toggle changes the `fingerprint`. The picker's clock for the idle time is
`agent.cacheAt` (the last reply that touched the prompt cache), already in the
`agent` record.

The same flag turns off the picker's cache extension (`claude-wt session
extend`, see [claude-wt.md](claude-wt.md)): instead of `/compact` a child of a
live project gets `.` and answers `.`. That pair is not a turn for `ccfzf`.
A prompt of exactly `.` within 5 s before and 120 s after a `sending` line
with `command: "extend"`, `step: "enter"` and the session's `id` in
`~/.ccfzf/typed.jsonl` (`CLAUDE_WT_TYPED_LOG`) and everything after it up to
the end of its turn (the main chain's `end_turn` reply) or an earlier record
that starts a new turn (a human prompt, another session's message, a
notification) is skipped by the turn start (`agent.turnAt`), the
transcript state, `doing`, the prompt count and the board's skill seed. Only
`cacheAt` moves: the reply touched the cache, and the next extension counts
from it. A `.` without such a line is an ordinary prompt. The row's `mtime`
and the dump's `activityAt` still move: the session is alive.

## Degradation

The file is optional in every direction, field by field. Missing, unparseable,
missing its keys, or older than two minutes — the whole file is treated as absent
and nothing in the answer says otherwise.

A malformed `windows`, `snapshots`, or `projects` entry costs only that entry,
not the list it sits in. A stale file is treated as no file: the tracker rewrites
it at least every half minute, so silence means the machine went away, not that
the layout stopped moving.

## State service

`ccfzf --serve` is the same answer kept in one long-running process (Linux only,
[ADR 0011](adr/0011-state-service.md)). It listens on a unix socket, mode 0600,
and opens no network port. While it runs, `ccfzf --state` and `ccfzf --dump`
are thin clients: they print what the service answers. The service runs the same
python block, only when its input files changed (inotify), and one result serves
every request that waited for it. Fields that no file change announces are
rechecked on request: processes after 2 s, time-dependent fields after 10 s.

**Under a stream of changes** a pass that changed the fingerprint is not repeated
for 2 s: requests in between get its result, with a fresh `generated`. The first
change after a pass that found none is shown at once. `CCFZF_STATE_DUMP_MAX_AGE`
0 or less and `ccfzf --dump` are not held, and a change of the comments or the
auto-compact file ends the hold: the reader's own action is not rolled back.

**Enable** (on the machine that aggregates):

```bash
cp deploy/ccfzf-state.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now ccfzf-state
journalctl --user -u ccfzf-state -f
```

**Roll back**: `systemctl --user disable --now ccfzf-state` (and `-minipc`).
Nothing else changes: without the service both modes count themselves, as before.

**When a client counts itself.** There is no socket or nothing listens on it, no
connection in 300 ms, no complete answer in 3 s, or the service refuses:

| reply | why |
|---|---|
| `refused script` | the client is another checkout of `ccfzf` |
| `refused stale` | the code on disk (`ccfzf` or `serve/*.py`) is newer than what the service loaded; it restarts itself through `ccfzf --serve` |
| `refused env` | different arguments (`--limit`, any path), `HOME`, or environment: every `CCFZF_*`, `XDG_CACHE_HOME`, `CODEX_HOME`, `CLAUDE_WT_TYPED_LOG`, `CLAUDE_WT_TELEGRAM_DIR`, `CLAUDE_WT_TELEGRAM_CONFIG`, `TZ`, `TMUX_TMPDIR` and the `tmux` found on `PATH`; `CCFZF_STATE_DUMP_MAX_AGE` other than 0 or less counts too |
| `refused error` | the pass failed; the client runs it itself and shows the error |

The client does not ask at all when a configured path is relative: the two processes
may run in different directories.

A refusal is silent on the client. The service logs `refused env` with the names
of what differed, once per change. Note that `claude-wt` asks with
`CCFZF_SHOW_HIDDEN=1`, so its calls are always counted by the client.

**Dumps.** The service writes both the sessions and the projects dump: on
`ccfzf --dump`, on a request with `CCFZF_STATE_DUMP_MAX_AGE=0`, and on its own,
at most every 30 s and only if the inputs changed. So the dumps no longer depend
on an open picker.

### `--follow`: the answer as a stream

`ccfzf --follow [--interval <seconds>]` (1-9999, default 1) is a
long-lived client of the service, meant for one `ssh` that stays open while a
picker is visible. Once per interval it prints one line — what
`ccfzf --state --if-changed <fingerprint of the previous line>` would print at
that moment: the first line is the full answer, then the short `unchanged` one,
and a full one again when something changed. Every line is flushed whole; a line
without its newline is the death of the process or of the connection — drop it.
`--limit` works as with `--state`.

The reader must write to its stdin, a newline every 5 s: that is the only way to
notice a reader that vanished without closing the connection (a sleeping laptop).

| exit code | when |
|---|---|
| 0 | stdin is closed, stdin was silent for 30 s, or stdout does not accept the line |
| 3 | no service, no complete answer in 3 s, or a refusal (the table above) — nothing more on stdout |
| 2 | used together with another mode |

`--follow` never counts by itself and does not wait for the service to come back:
after a `git pull` the first request is refused as `stale`, the stream ends with
3, and the reader starts it again, with the new wrapper. Until then it polls.

A reader learns that the stream exists from `"follow": true` in a full `--state`
answer, with or without the service, and sends the flag only then: an older
`ccfzf` takes `--follow` for a project name. Only Linux says so — the service is
Linux only. The field is outside the fingerprint.

**Protocol.** One connection, one request: a JSON line
`{"op": "state"|"dump", "script", "argv", "env", "home", "scriptMtime", "ifChanged", "fresh"}`,
where `argv` is what the wrapper would hand the python block (the fingerprint
blanked). The reply is `ok <bytes>` or `refused <reason>` on the first line, then
the body: exactly the stdout of the mode (empty for `dump`). The socket is
`$CCFZF_STATE_SOCKET`, else `${XDG_RUNTIME_DIR:-/run/user/$UID}/ccfzf-state.sock`.

**A second environment** (the minipc test bench, whose ssh login replaces some
`CCFZF_*`) is a second service. Its variables live in one file,
`~/.ccfzf/minipc.env` ([example](../deploy/ccfzf-state-minipc.env.example)),
read by both `~/.zshenv` and `deploy/ccfzf-state-minipc.service`.

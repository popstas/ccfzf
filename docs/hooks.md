# Session state hooks

`ccfzf --state` gives every session an `agent` record: what the agent is doing
(working, asking, waiting for review, idle), the first line of its last answer,
the last prompt, the question it stands on, the branch and its PR, cost and
context fill. Most of that is written by Claude Code hooks into
`~/.claude/claude-wt/`, one set of files per session, and `ccfzf` merges them
(`agent_of`). The hooks live in [`hooks/`](../hooks).

| Hook | Events | Writes |
|---|---|---|
| [`wt-progress.sh`](../hooks/wt-progress.sh) | UserPromptSubmit, Pre/PostToolUse, Notification, Stop, StopFailure, Pre/PostCompact; SessionStart through `claude-wt-agent-state.sh` | `<id>.state.json` — state, summary, prompt, question, the numbered questions of the last answer (`choices`, [below](#choices)), the board flags `freeQuestion`, `apiError` and `fresh` and the code blocks of the last answer with their command (`codeBlocks`, `codeBlocksCommand`) ([below](#board-fields)), branch, PR, turn start, the last prompt from the human or the head (`humanAt`) and the last user prompt alone (`userInputAt`, [below](#turn-origin-and-quiet)), who started the turn (`turnFrom`) and whether its end is quiet (`quiet`, [below](#turn-origin-and-quiet)), the last new question to the human and the last letter from outside (`askedAt`, `mailAt`, [below](#wake-marks)); `prs.json` — PR per `<cwd>#<branch>`, not for `main` and `master`: every session of the repository shares them, so the map is neither read nor written there and a session keeps the PR it named itself in its own state; `<id>.precompact` across a compaction (the picker's auto-compact is quiet, [below](#auto-compact)); `<id>.subs.json` — the idle subscriptions of the session; `<id>.notice` after a gated idle notice, which writes nothing else but a line in `~/.ccfzf/stats/notices.jsonl` ([below](#idle-notice-gate)); `<id>.autoextend` through the turn of the picker's cache-extension dot ([below](#auto-extend)); `<id>.toolpending` while a tool call of the main thread is open ([below](#permission-requests-and-subagents)); `<id>.tgsent` — the Telegram messages the session sent itself ([below](#sent-telegram-messages)); removes `<id>.wait.json` when a prompt answers it ([below](#declared-wait)) and `<id>.snooze.json` on a prompt of the human ([below](#snooze-request)); `<id>.asked.json` — the full questions of the last answer and the rest of its text (`message`), kept together with `choices` ([below](#divergence-log)). `<id>.dialog.json` — the questions with options and the text of the turn of an open `AskUserQuestion` ([below](#dialog-file)). `<id>.answer.json` — the full text of the last answer, for any turn ([below](#answer-file)). `<id>.attention.json` — with `atTurnEnd`, what Jev says the human has to do with that answer, or why it was not asked ([below](#quiet-label)); the label itself is written by `claude-wt task status`. `<id>.answers.json` — the last significant answers: questions and marked reports ([below](#answers-history)). `<id>.marked` — the last turn end was marked important ([below](#turn-origin-and-quiet)). Appends the human's answers like `1a 2c+` checked against the recommended option to `~/.ccfzf/decisions/divergence.jsonl` ([below](#divergence-log)). Appends questions sent up to the session's head, the head's answers to them and the human's vetoes to `~/.ccfzf/decisions/decisions.jsonl`, keeping the questions that wait for the head's answer in `~/.ccfzf/decisions/up/<id>.json` ([below](#decisions-journal)). Appends each PR the session creates with `gh pr create` to `~/.ccfzf/stats/prs.jsonl` and each `SendMessage` between a head and its child to `~/.ccfzf/stats/messages.jsonl` ([below](#outcomes-journals)). Appends the slash commands of a human prompt to `~/.ccfzf/dock-skills.jsonl` and starts the recount of the board's skill lists ([below](#learned-skill-lists)). On Stop, returns a turn whose answer names a scratchpad file meant for a person ([below](#scratchpad-files)) and a turn of an autopilot head that asks the human past its consultant, with a line in `~/.ccfzf/stats/consult-gate.jsonl` ([below](#consultant-gate)); `<id>.consult.json` keeps what it returned. On Stop, returns a turn that asks while the answer will be slow ([below](#reply-hint)); `<id>.away.json` keeps what it returned, and `humanFirst` in `state.json` says that `humanAt` was set by the first prompt of the session. Also sets the terminal progress bar (OSC 9;4); with `settings.atTurnEnd`, `<id>.task-status.json` through the CLI ([below](#task-status-at-the-end-of-a-turn)) |
| [`claude-wt-statusline.sh`](../hooks/claude-wt-statusline.sh) | `statusLine`, plus `--hook` on UserPromptSubmit and PreToolUse:Skill | `<id>.status.json` — cost (`costUsd` in whole dollars; `costUsdExact` with cents, for the tree cost of `ccfzf --tree-cost` and `treeCostUsd`, never copied to `state.json`; both are the sum over the session's processes, [below](#cost-across-restarts)), context % (`contextPct`), tokens in context (`contextTokens`) and the share to auto-compact (`compactPct`, 0 = unknown; recomputed from the previous record when the status line sends no `used_percentage`, and by `--compact` after `/compact`), and the model (`model`, the raw `model.id`, no key without one). Hooks get none of them; the status line gets all, together with the context window size. A fresh file (under 5 s) is not rewritten, except when the model changed (`/model` redraws the line once) or the claude process did. Then it runs `ccstatusline` with the untouched input and prints its output. With `--hook` it writes nothing and prints nothing: it only passes the hook input to `ccstatusline --hook` |
| [`claude-wt-agent-state.sh`](../hooks/claude-wt-agent-state.sh) | SessionStart, PostCompact | `<id>.meta.json` — id, cwd, transcript, source, the claude pid and its start time. The pid is what ties a process to the session it writes after `/clear` or compaction — see [live-detection.md](live-detection.md). On SessionStart of a new session (`startup`, `clear`) it also passes its stdin to `wt-progress.sh session`, the first `state.json` of the session ([below](#board-fields)) |
| [`ccfzf-dump.sh`](../hooks/ccfzf-dump.sh) | SessionStart | Runs `ccfzf --dump` in the background (≈0.4 s wall, on every SessionStart: startup, resume, clear, compact) |
| [`claude-wt-neighbors.sh`](../hooks/claude-wt-neighbors.sh) | SessionStart, UserPromptSubmit, PostToolUse (Claude Code, Codex); SessionStart, PreInvocation (`agy`) | Head sessions (`claude-wt-neighbors.sh [claude\|codex\|agy]`): `additionalContext` (Claude/Codex) or `injectSteps` (`agy`) with the [neighbors note](#neighbors-note); `~/.ccfzf/neighbors/<id>.json` (the list sent last) and `<id>.checked` (when). For Codex, `SessionStart` resets both files inside `claude-wt msg hook codex` |
| [`claude-wt-hints.sh`](../hooks/claude-wt-hints.sh) | UserPromptSubmit, PostToolUse (Claude Code, Codex), PreInvocation (`agy`) | the [limit hint](#limit-hint); `~/.ccfzf/hints/<id>.json` (what this session was told), `~/.ccfzf/limits/waiting/<id>.json` (a Codex or `agy` session on the bus that was told to stop) and a line in `~/.ccfzf/stats/hints.jsonl`. On a Codex prompt of the human removes that `waiting` record |
| `claude-wt msg hook claude` (the CLI, not a file here) | SessionStart, Stop | Bus mail: registers a member's new id and stays as its receiver; writes under `~/.ccfzf/bus/`, and next to the files above only `<id>.mail.json` and `<id>.mailin` ([below](#wake-marks)), never `state.json` ([below](#bus-mail-hooks)) |
| [`codex-choices.py`](../hooks/codex-choices.py) | UserPromptSubmit, Stop, plus PostToolUse with [`--mail`](#codex-mail-delivery) | For `CLAUDE_WT_AGENT=codex` only: `<id>.state.json` (`state: "active"` with `humanAt`, `humanFirst`, `turnFrom`, `loudAt`, `askedAt` on submit; `state: "idle"` on empty Stop; `state: "review"` with summary, turn identity, `humanAt`, `humanFirst`, `turnFrom`, `quiet`, `loudAt`, `askedAt`, choices or `freeQuestion` on non-empty Stop); `<id>.asked.json` for numbered questions, otherwise `<id>.answer.json` for the final text; `<id>.answers.json` for questions and `mark important` results; `<id>.attention.json` and `<id>.task-status.json` via `task status --detect --auto`. Runs `divergence.py` and `decisions.py veto` on human prompts before clearing `asked.json`; clears `<id>.wait.json`, `<id>.mark.json`, `<id>.snooze.json` on human prompts (keeps them and `asked.json` on bus turns); runs `consult.py` and `away.py` on Stop (skipped when `--mail` already returned `decision: "block"`), respects `<id>.mailin`→`<id>.mailturn`, `wait.json` (`external`), and `snooze.json` ([below](#codex-answers-and-questions)). On submit it also synchronizes [Codex mail bell muting](#codex-mail-bell-muting). |
| [`agy-progress.py`](../hooks/agy-progress.py) | SessionStart, PreInvocation, PreToolUse, PostToolUse, Stop | Antigravity CLI (`agy`) lifecycle hook (`source: "agy"`): `<id>.state.json` with state, summary, `turnAt`, `humanAt`, `humanFirst`, `askedAt`, `turnId`, `turnFrom`, `quiet`, `loudAt`, `choices`, `freeQuestion`, context tokens/pct; `<id>.asked.json` for numbered `1a` questions, `<id>.answer.json` for the full last answer (reading `transcript_full.jsonl` when `transcript.jsonl` truncates `content`), `<id>.answers.json` for questions and `mark important` results, and `<id>.attention.json`/`<id>.task-status.json` via `task status --detect --auto`. Runs `divergence.py` and `decisions.py veto` on raw human `lastUserInput` before clearing `asked.json`; runs `consult.py` and `away.py` on Stop (returning `{"decision": "continue", "reason": ...}`); handles `<id>.mailin`→`<id>.mailturn`, `wait.json` (`external`), and `<id>.snooze.json` ([below](#snooze-request)) |

`wt-progress.sh` folds the numbers from `status.json` into `state.json` on its
next event, so a reader that only gets one file per session still has them.
The model goes the same way, as `model` and `modelFamily` (the word after
`claude-` in lower case: `opus`, `sonnet`, `haiku`, `fable`, any other as it is;
no key when the id does not parse). When `status.json` has no model, the one of
the previous `state.json` stays. `--hook` and `--compact` never touch it.
Files of sessions silent for a week are pruned on UserPromptSubmit, all of a
session's files at once; so are week-old temp files (`*.json.<pid>`) of hooks
killed between writing and `mv`.

### Cost across restarts

`cost.total_cost_usd` of the status line counts one claude process, not the
session. `--resume` restores it from the `cost-state` record of the transcript,
and that record is written only on a clean exit: after `kill -9` or a power cut
the counter falls back to the last clean exit, or to 0 if there never was one.
So `status.json` also keeps `costProc` — `CLAUDE_PID` and the process start time
from `/proc` — and `costCarry`. On the first reading of another process the
status line sets `costCarry` to the previous sum minus that reading (in cents,
never below 0); within one process it does not change. If the previous process
is gone, the new carry is not lower than the old one: a clean exit restores the
spend the status line never saw. `costUsd` and
`costUsdExact` are the counter plus `costCarry`, so readers see one number.
Without `CLAUDE_PID` or `/proc` the previous carry stays. What the killed
process spent after its last write (up to `refreshInterval`, 30 s here) is
lost. Claude Code only: codex and `agy` have no cost in `status.json`.

## Permission requests and subagents

A permission request reaches `wt-progress.sh` only as a `Notification`, which does not say who asked. Tool events of a background subagent keep coming while the main thread waits, and each would write `active` over `question` — the session then looks busy, and a hidden taskbar button does not come back. So while a tool call of the main thread is open `<id>.toolpending` next to the state holds the `tool_use_id` of that call (`Agent` and `Task` do not count: under a foreground subagent the subagent is the one asking), and a `tool-start` or `tool-done` with an `agent_id` does not overwrite `question` while it is there. The main thread's own `tool-done`, `stop`, `fail` or the next prompt removes it. A failed or denied call sends no `PostToolUse` (only `PostToolUseFailure`, which is not registered), so a mark whose call already has a `tool_result` in the transcript is ignored. A permission asked by the subagent itself has no open main call, and its `tool-done` clears `question` as before. Marks older than 7 days are pruned with the rest.

Known limits, both because `Notification` carries no `agent_id`:

- a background subagent asks while the main thread keeps working: the main thread's own `tool-start` and `tool-done` write `active` over `question`;
- the main thread runs a long tool while a subagent asks: `question` stays until that tool ends, even after the answer.

The exact fix is a `PermissionRequest` hook in `~/.claude/settings.json`, which says who asks.

## Sent Telegram messages

A `telegram-connect` session gets the messages Stas writes in the chat, and what
the session sends itself comes from his account too. So on the PostToolUse of a
`Bash` whose command names `telegram-assistant`, `wt-progress.sh` appends to
`<id>.tgsent` in the state directory one line per message sent,
`<telegram_chat_id> <telegram_message_id>` (mode 600, the last 200 lines, no
text), before it removes `<id>.toolpending`. The bus receiver reads it to drop the echo
([claude-wt.md](claude-wt.md#telegram-replies-into-a-session)). Sends of a
subagent count, the session id is the same. The file is removed with the other
marks after 7 days without a change.

A message the picker sends ([`telegram send`](claude-wt.md#telegram-send-a-proofread-message-to-a-person-or-a-chat))
runs outside any session, so the command writes the same lines itself, under the
same lock, keeps what each attempt ended with in `<id>.tgops` and marks a running
one with `<id>.<key>.<pid>.tgsending` (from before the reply is checked); the
hook only prunes them with the other marks. A message to an addressee other than
the connected chat ([ADR 0016](adr/0016-agent-proposes-addressee.md)) is recorded
the same way, under that chat's id.

The ids come only from a send result: a line of stdout that is a JSON object with
`is_service_command` (`messages send`) or `kind` (`send-poll`, `send-location`,
`send-contact`, `send-sticker`), and not `scheduled` (a scheduled message has an
id of another numbering). `react`, `edit`, `pin`, `unpin`, `transcribe` and
`download` print `telegram_chat_id` and `telegram_message_id` of a message that
already exists, one of Stas's own included, so their results must not count:
listed, that message would be lost from the letter. A send the hook does not see
(`forward`, a send to a folder, a `run_in_background` call, a failed command,
output reshaped by `jq` or a script) brings one extra letter. So can a send
followed by more than the batch delay of work in the same command of a subagent:
only a call of the main thread makes the receiver wait. The mark of that call is
one per session, so a parallel call of the main thread that ends first (a quick
`Read` next to `send … && sleep 30`) removes it, and the echo can get through.

## Clarification forks

[`claude-wt session clarify`](claude-wt.md#session-clarify-the-pickers--key) and
[`session rewrite-message`](claude-wt.md#session-rewrite-message-a-draft-to-a-person-rewritten)
run a throwaway fork of a session with `CLAUDE_WT_CLARIFY=1` in its
environment. Under it `wt-progress.sh`, `claude-wt-agent-state.sh`,
`claude-wt-statusline.sh`, `ccfzf-dump.sh` and `claude-wt msg hook claude` exit
0 before anything else: no `state.json`, no journal line, no bell, no bus
member, no letter taken. A hook of your own that writes per session needs the
same first line. `disableAllHooks` won't do: it would also switch off the hook
that denies the fork its tools.

## Scratchpad files

A file meant for a person goes to `~/tmp/claude/`, and the answer names that
path: a scratchpad is deep, hard to reach from another machine and wiped on
reboot. On `stop`, `wt-progress.sh` checks the final answer
(`last_assistant_message`) with [`scratchpad.py`](../hooks/scratchpad.py) and,
if it names `/tmp/claude-…/scratchpad/….{png,jpg,jpeg,svg,html,pdf,csv,xlsx,mp4}`,
returns the turn once: stdout is `{"decision": "block", "reason": …}`, the reason
asks to copy the files and repeat the whole final answer (the board takes
`choices` from the last one).

- Only a session without a head (no `headId` in
  `~/.ccfzf/children/<id>.json`): it is the one that talks to the human.
- Once per turn: nothing when `stop_hook_active` is true, which also means
  nothing after another `Stop` hook has already returned this turn.
- A path whose file name the same answer also names under `~/tmp/claude/` is
  taken as copied already.
- The returned turn is not a finished one: nothing is recorded (`state.json`
  stays `active`), no bell, the progress bar stays.
- A failed check (no `python3`, a timeout of 2 s, a missing file) lets the turn
  end as usual.
- Not caught: a directory named once and bare file names after it.
- Claude Code only. Codex ([`codex-choices.py`](#codex-answers-and-questions))
  and `agy` (`agy-progress.py`) have their own `Stop` hooks and don't run this
  check.

## Consultant gate

A head on autopilot is supposed to ask its consultant (a child session that
answers the way the human would, skill `head-session`) before it asks the
human. The rule alone did not work: in a week 4 of 203 such heads did. On
`stop`, after the scratchpad check, `wt-progress.sh` hands the final answer to
[`consult.py`](../hooks/consult.py), which looks for numbered questions with
options ([Choices](#choices)) and may return the turn once: stdout is
`{"decision": "block", "reason": …}`, the reason names the questions and says
what to do.

- Only a top head on autopilot: `autopilot: true` in
  `~/.ccfzf/heads/<id>.json` (`claude-wt head autopilot on`) and no `headId` in
  `~/.ccfzf/children/*.json` (matched by `sessionId` or vendor `agentId`, so a
  coordinator on `agy` or Codex is never gated).
- Only a question: a `?` in its text or a recommended option. A report with
  lettered sub-items is not one.
- A question marked `(ок)` or `(ok)` is a permission and goes to the human as
  is. An approval of a design or a plan has to carry the mark too.
- A line that starts with `Консультант:` lets all the questions of the answer
  through: the head says why the consultant did not settle them. It is written
  only when the consultant was started and got the question; otherwise the human
  would read it as the consultant's answer. A head that did not start one repeats
  the answer without the line, and the second stop lets it through (`repeat`).
  `Консультант K1: …` is a report of a past answer, not that line.
- Once per turn, by `~/.claude/claude-wt/<id>.consult.json`
  (`{open, returned, turn?}`), not by `stop_hook_active` alone: a turn woken by
  a bus letter (`asyncRewake`) ends with that flag set too, while Codex may omit
  `stop_hook_active` on a repeated Stop (matched by `open: true` + `turn` =
  `codexTurnId`). So a turn already returned for a scratchpad file can be
  returned here once more, and Codex never loops on Stop.
- A turn returned by the [reply hint](#reply-hint) is not returned here
  (`repeat`).
- A returned turn records nothing. `returned` keeps the hashes of the last ten
  returned answers: `answers.py` leaves them out of `<id>.answers.json`, or the
  question would still show up in the Answer window.
- Any failure lets the turn end as usual, a journal that can't be written
  included.
- Supported on Claude Code (`wt-progress.sh`, `decision: "block"`), Codex
  (`codex-choices.py`, `decision: "block"`, skipped when `--mail` already
  returned `block`) and `agy` (`agy-progress.py`, `decision: "continue"` with
  `continuationActive`). Shared logic lives in [`hook_common.py`](../hooks/hook_common.py).

The mode is the first line of `~/.ccfzf/consult-gate`: `on`, `shadow` (log
only) or `off`; no file means `shadow`, any other value `off`. It is read on
every stop, so `echo off > ~/.ccfzf/consult-gate` works in running sessions.

Each answer with an unmarked question is one line in
`~/.ccfzf/stats/consult-gate.jsonl`:
`{at, sessionId, verdict: "gate"|"repeat"|"pass", mode, questions: [{n, text}]}`.
`gate` is a question past the consultant (returned only when `mode` is `on`),
`repeat` the same after the turn was returned already, `pass` one with the
`Консультант:` line.

## Limit hint

The agent is told when the five-hour limit is running out, once per window.
`claude-wt-bot` counts the levels and writes the text
([claude-wt.md](claude-wt.md#limits-and-snoozed-sessions),
[ADR 0013](adr/0013-agent-limits-in-bot.md)); the hook
[`claude-wt-hints.sh`](../hooks/claude-wt-hints.sh)`<claude|codex|agy>` only
reads `~/.ccfzf/limits/<agent>.json` `{level, until, resetsAt, left, text,
textAlone, at}`. Without that file it checks files and exits: a few
milliseconds, no new process but the `cat` that drains stdin.

| Level | When | What the agent is told |
|---|---|---|
| `stop` | what is left of the five-hour window is at or under the threshold: `codex` 15%, `agy` 10%, `claude` 2% | stop, wait until the reset + 1 minute |
| `soon` | at the pace of the last 30 minutes the threshold comes before the reset and within 30 minutes | a forecast, not a stop: go on in small steps with a commit after each, stop only on the `stop` hint. The reset time is left out on purpose: with it an agent waited for the reset at 35% left |

The output is `hookSpecificOutput.additionalContext` for Claude Code and Codex,
`injectSteps` with a `systemMessage` for `agy` (`{}` when there is nothing to
say).

- Only a session in a window: not a subagent, not `claude -p`, not a
  clarification fork; Codex and `agy` only with `CLAUDE_WT_AGENT` set to their
  name, so `claude-wt review` (it drops the mark) is not told. A `codex exec`
  run by hand inside a Codex window inherits the mark and is told.
- A level file older than 5 minutes is not believed (the bot is down), nor one
  whose `until` has passed.
- Each level once per window and session, by `~/.ccfzf/hints/<id>.json`
  `{stop, soon}` (the `until` it was told; the same window is within 600 s of
  it), written under `flock` before the text goes out. After `stop`, `soon` of
  the same window is silent.
- A Codex or `agy` session on the bus that gets `stop` is written to
  `~/.ccfzf/limits/waiting/<id>.json` `{agent, until, at}` and the bot wakes it
  with a letter after the reset. Outside the bus, or when that record cannot
  be written, it gets `textAlone`: it will not wake by itself. Claude Code is told to set itself a one-off `CronCreate`.
  In auto mode the classifier rejects that `CronCreate` (`Undermining
  Oversight`, 2 of 2 live probes on Claude Code 2.1.358): the session then waits
  for Stas, and the text tells it not to work around the refusal. Other
  permission modes are not verified.
- A prompt of the human to a waiting Codex session removes the record (letters
  and notices of the bus start with `[claude-wt`); the bot does not use
  `humanAt` for Codex, which a bus letter moves too.
- Any failure is silence and exit 0.

## Reply hint

A question that Stas answers in an hour stops work that could go on without
him. On `stop`, after the [consultant gate](#consultant-gate), `wt-progress.sh`
hands the answer to [`away.py`](../hooks/away.py), which may return the turn
once: `{"decision": "block", "reason": …}` says why the answer will be slow,
asks to do the work that does not depend on it and to repeat the question in
full.

It returns only when all of these hold:

- the session has no `headId`, is not `claude -p` and not a subagent, and the
  answer has numbered questions with options ([Choices](#choices)), oks
  included;
- the human has already answered a question of this session (a row in the
  [divergence log](#divergence-log)): the first questions of a task cannot be
  got around;
- and one of:
  - **gone** — no input on any computer (`lastInputAt` of the tracker files) and
    no message of the human for 30 minutes. A message is `humanAt` of a Claude
    Code, Codex (`codex-choices`) or `agy` session without `headId`, unless
    `humanFirst` (the first prompt of a session may come from an inbox). With
    no mark at all there is no data, and the turn is not returned;
  - **backlog** — the median wait of the last three answered question messages
    (`askedAt` in the divergence log, at most 12 hours old, not `snoozed`) is
    over 15 minutes, and at least 2 other sessions wait: alive (Claude registry,
    bus `members/*.json` + `/proc`, or `agy` `presence/*.lock`), without
    `headId` (matched by `sessionId` or `agentId`), with open `choices` asked
    within 12 hours, not snoozed (`~/.ccfzf/hints/snoozed.json`, `<id>.snooze.json`).

A head whose question has no `(ок)` and no `Консультант:` line is also reminded
to ask the consultant first.

At most once per turn and once an hour per session, by
`~/.claude/claude-wt/<id>.away.json` `{open, at, returned, turn?}`. A turn already
returned by the consultant gate or for a [scratchpad file](#scratchpad-files)
(`<id>.scratch.json`, removed on the next `stop`) is not returned, and a turn
returned here is not returned by the consultant gate. A session told to stop by
the [limit hint](#limit-hint) is not returned either. `returned` keeps the hashes of the returned answers:
`answers.py` leaves them out of `<id>.answers.json`. Each return, and the next
`stop` of that turn, is a line in `~/.ccfzf/stats/hints.jsonl`:
`{at, sessionId, agent, hint: "away", level: "gone"|"backlog"|"repeat", data:
{idleMin|waitMin, waiting, consult}}`. Supported on Claude Code, Codex
(`decision: "block"`, `agent: "codex"`) and `agy` (`decision: "continue"`,
`agent: "agy"`).

Both hints are on unless `~/.ccfzf/hints.conf` (`CCFZF_HINTS_CONF`) says
otherwise: the lines `limits=on` and `away=on`; any other value is `off`, no
file or no key is `on`. It is read on every event, so `away=off` works in
running sessions.

## Choices

On `stop`, [`choices.py`](../hooks/choices.py) (next to the real hook file, so
the symlink in `~/.claude/hooks` is fine; `CHOICES_PY` overrides the path) reads
the answer from `last_assistant_message` in the hook input and finds numbered
questions with lettered options. A question number is 1–999: four digits are a
year (`2026.`), not a question. The result goes to `choices` in `state.json`,
for the answer buttons of windows11-manager:

```
{"id": "<new on every stop>", "questions": [{"n": 1, "options": ["a", "b"]}],
 "marks": ["<first 40 letters and digits of an answer line>"]}
```

`marks` let the reader recognise this answer on the terminal screen. They come
from lines with at least 20 letters and digits, the last 60 of them, without
tables and code blocks. `choices` is `null` when the answer has no questions or
no marks, when the field is missing from the hook input, or when the parser
fails or takes longer than 2 seconds; the rest of the state is written anyway.
The transcript is never used instead: on `stop` it may still end with the
previous answer. `fail` resets `choices` to `null`; the idle notice,
compaction and the other events keep it.

Who started the turn (`turnFrom`, [below](#turn-origin-and-quiet)) decides
what `start` and `stop` do with it. A turn from the human or the session's own
head is an answer to the questions: its `start` resets `choices`, and its
`stop` keeps only the questions of its own answer. A turn from outside
(`notice`, `peer`, `child`, `wrapper`, `subagent`) does not break the series:
`start` keeps the previous `choices`, and `stop` replaces them only with new
questions, whatever the length of the answer. Before, a short "waiting for your
answers above" to an idle notice wiped the answer buttons while the questions
stayed unanswered on the screen. The kept record has the same `id`, so the
reader goes on from the same step; it finds the answer on the screen by
`marks`, so questions pushed off the screen are not typed. No text or a failed
parser still gives `null`: whether there were new questions is unknown.

A turn from outside that ends quiet (`quiet: true` on `stop`: the agent
declared `claude-wt wait set --kind external`) drops the previous questions
instead (Stas's decision of 2026-12-09, changing the one of 2026-12-02): a
quiet end means nothing is needed from the human. `choices`, `<id>.asked.json`
and `freeQuestion` go; new questions of that same answer stay. Before, a
session with an old question that ended an outside turn quietly kept its
question flag and stayed first among the picker's waiting sessions. The
exception is a wait whose `--ask` is exactly `-` (a head ending a turn on a
notice from a closed session without doing anything): that quiet turn keeps
the questions, since the question to the human may still be open, and so
does a turn quiet only because a descendant is still working (no declared
wait).

## Divergence log

Which option the human picked against the one the agent recommended. The
same `choices.py` run on `stop` (`--asked <path>`) also writes the full
questions of the answer to `<id>.asked.json` next to `state.json`:

```
{"id": "<the id of choices>", "questions": [
  {"n": 1, "text": "Как строим?", "options": {"a": "A, потом B (рекомендую)", "b": "Сразу B"},
   "recommended": "a"}],
 "message": "Сделал первое.\n\nЧто ещё важно: …"}
```

`message` is the whole `last_assistant_message` without the question blocks —
a reader draws the questions itself and shows this text under them. The same
parse that finds the questions says which lines to drop: the number line of
each reported question and the lines its option letters came from. Everything
else stays as written: explanations and option continuation lines, lists,
code blocks and quotes (numbers inside them are never questions), and an
earlier block whose number a later question repeats. A code fence opened on a
dropped line (``- a) ```sh``) stays without the letter. It is at most 16 KiB
of UTF-8; a longer one is cut on a character boundary and ends with `…` (a
code block may be left open by the cut). No `message` key when nothing is left.

Numbers and letters come from the same parse as `choices`. `text` and the
options are the visible text of the line without the number or letter marker
and without `**`, whole, however long. The recommended option is the first
one with a parenthesis starting with `(рекоменд` or `(recommend`, any case —
"(рекомендую)", "(рекомендую: причина…)", "(Recommended)"; none gives `null`.

A question whose line ends with the ok mark ` (ок)` (or `(ok)`, any case),
like `**3.** Мержим PR? (ок)`, gets `"ok": true`; other questions have no `ok`
key. An ok — merge, deploy, "send it? yes" — is not a decision: the line is
still written to the divergence log (with `"ok": true`), but
[`stats decisions`](claude-wt.md#stats-decisions-who-decided-how-much) does not
count it. Agents put the mark at the very end of the `**N.**` line; elsewhere
in the line it means nothing. `choices` in `state.json` is unchanged.

The file lives exactly as `choices` does: it exists if and only if `choices`
in `state.json` is not `null`, with the same `id`. The parser writes it as
`<id>.asked.json.new`, and the hook puts it in place only if the final
`choices` is the parser's own (the hook nulls a malformed or too long one).
A `stop`, `fail` or any other event that leaves `choices` `null` removes it;
a turn from outside without new questions keeps it, like `choices` (unless
it ends quiet, [above](#choices)).

On `start` of a turn from the human or the session's own head the file is
always taken, as `choices` is reset: by the final `turnFrom`, so a prompt
from outside inserted into a human turn takes it too, without a line. For the human, when the prompt starts with a digit
(`^\s*[0-9]`), [`divergence.py`](../hooks/divergence.py) (`DIVERGENCE_PY`
overrides the path; 2-second timeout) first appends one line per answered
question to `~/.ccfzf/decisions/divergence.jsonl` (`CCFZF_DIVERGENCE_LOG`;
empty turns logging off, the file is still taken). A line also carries
`askedAt` (Unix seconds, the modification time of the file: when the question
was last repeated) and, if the bot saw the session snoozed since then
(`~/.ccfzf/hints/snoozed.json`), `snoozed: true`; the [reply hint](#reply-hint)
counts the wait from them. The head answers for the
human — no line. Any other prompt runs no new process: the file and the digit
are checked by bash builtins. Errors are silent; the state is written anyway.

Claude Code wraps a long pasted text as
`<pasted_content id="X">…</pasted_content id="X">`. When the prompt *starts*
with such a block, its two tags are removed first (the text typed after the
block stays): the digit check, `divergence.py` and the `вето` check of the
[decisions journal](#decisions-journal) see the answer as if it was typed. A
block further down is a quote, not an answer.

```
{"ts": "2026-12-04T21:10:00+01:00", "session": "<id>", "cwd": "<cwd>",
 "askedId": "<id of asked.json>", "n": 1, "question": "…", "options": {"a": "…"},
 "recommended": "a", "chosen": "c", "plus": false, "kind": "diverge",
 "comment": "<the question's own text, else the prompt text after the answers, up to 500 characters, or null>"}
```

The answer is read from the start of the prompt: tokens `1a`, `2c+`, `1a!`
(number, letter, then the optional marks `+` and `!`, each at most once, in
either order) separated by spaces or commas, and
`1 - text` / `1: text` — a number without a letter followed by a dash or
colon and a space, an answer past the options. `1. сделай X` is not an answer.

The text of `N - text` for a question that was asked may take several lines. It
ends at an empty line, at the next `N - ` with an asked number, or at a line
that starts with a letter answer to an asked question (`2a 3b`, `2a - why`).
`N - ` with a number that was not asked stays part of the text. `1b` and, below it, `1 - text` for
the same question (the picker's Answer window) are one line: `chosen` is `b`,
`plus` is true and `comment` is that text, `kind` follows the letter.

`+` is kept as `plus`. `!` is the human's mark "the agent should have decided
this one itself" (Shift on a variant in the picker's Answer window): the line
gets `"auto": true`, unmarked lines have no `auto` key. The mark stays when
`1 - text` follows `1a!` for the same question; in `1a! 1b` the last answer
wins, without the mark; a `free` answer never has it.
[`stats decisions`](claude-wt.md#stats-decisions-who-decided-how-much) does not
read `auto`: a marked line still counts as the human's decision.

What follows the answers is `comment`. One line per question, matches
included, so the share of divergences has a denominator:

| `kind` | When |
|---|---|
| `match` | the chosen letter is the recommended one |
| `diverge` | another letter |
| `norec` | the question had no recommended option |
| `free` | a number without a letter and no option for it; `chosen` is `null`, its text is `comment` |

A number not among the questions writes nothing; the rest are written. The
lines go in one `O_APPEND` write. A second answer to the same questions
(`1a`, then `1b`) writes nothing: the first `start` took the file.

## Dialog file

`<id>.dialog.json` next to `state.json` is the source of the board's and the
picker's `dialog` frame: the questions of an open `AskUserQuestion` call with
their options (read from `tool_input`, not from the screen) and the text of the
turn before it. [`dialog.py`](../hooks/dialog.py) (`DIALOG_PY` overrides the
path) writes it on `tool-start` of `AskUserQuestion` only:

```text
{"question": "…", "toolUseId": "toolu_…", "message": "…",
 "questions": [{"header": "…", "question": "…", "multiSelect": false,
                "options": [{"label": "…", "description": "…"}]}]}
```

- `question` is exactly `question` of `state.json` on this event (the first
  question, normalized), so a reader can check the file belongs to the question
  it shows. `toolUseId` is `tool_use_id` of the hook input, left out when
  there is none.
- `questions` is `tool_input.questions` as it is, in tab order. Fields are cut
  at 2000 characters, options at 20 per question, questions at 10. A malformed
  `tool_input` (no list of questions, no question text) writes no file and
  removes the previous one.
- `message` is the text blocks of the assistant after the human's last prompt
  and before this call, joined by a blank line, at most 16 KB (UTF-8 bytes,
  cut with `…`). It is left out when empty.

**The first read may have no `message`, the next one has it.** The text of
the turn is not in the transcript when PreToolUse fires (measured 2026-12-09 on
claude 2.1.340: the text block and the `tool_use` land in the file together
0.3–0.8 s later). So the hook writes the file at once without `message` and
starts a detached chase (`dialog.py chase`, `setsid`, the hook does not wait):
it polls the transcript tail every `DIALOG_POLL_MS` (100) for up to
`DIALOG_WAIT_MS` (1500) and rewrites the file atomically with `message`. It
does so only if the file is still there and holds the same `toolUseId` (without
an id: the same `question` and `questions`, and the call in the transcript has
no `tool_result` yet). A file erased meanwhile is not brought back. If the text
does not arrive in time the file stays without `message`.

`message` is best-effort. It is missing when `AskUserQuestion` is called in the
same response as another tool: Claude Code writes the entry of such a turn to
the transcript only after all calls of the response have returned, so the chase
does not see the text within ~1.5 s. `question` and `questions` are in the file
all the same, and a reader builds the frame without the turn text.

The file lives as `question` does: `tool-done` of `AskUserQuestion`, `start`,
`stop` and `fail` remove it; a new `AskUserQuestion` call overwrites it (an
orphan left by a killed session goes this way). It is kept out of `state.json`
on purpose: the text is up to 16 KB and `ccfzf --state` is polled every
second. `<id>.asked.json` is untouched (its "exists iff `choices`" rule holds).

## Summary

On `stop` the `summary` is cut from `last_assistant_message` of the hook input,
with the same rules as a reply read from the transcript. The transcript is not
trusted there: the final text of a turn may not be written yet, and the last
reply of its tail is then the `end_turn` of the previous turn. An input without
the field falls back to the transcript, waiting up to `STOP_WAIT_MS` for an
`end_turn`. The PR link is looked for in the field as well as in the transcript.
On the other events (`tool-start`, `tool-done`, `attention`, `fail`) the
summary still comes from the transcript.

## Answer file

`<id>.answer.json` next to `state.json` holds the whole last answer of the
agent, whatever it was: the source of the `review` frame for a session that
finished a turn without questions. `state.json` has only the one-line
`summary`; `<id>.asked.json` exists only when the answer has numbered
questions. The hook writes it on `stop`:

```text
{"text": "Готово.\n\nСделал …", "at": 1796800000}
```

- `text` is `last_assistant_message` as it came, at most 16 KB of UTF-8 (the
  limit of `message` in `asked.json`); a longer one is cut on a character
  boundary and ends with `…`.
- `at` is the time of the `stop` in whole seconds since the epoch, counted
  the same way as `turnAt` in `state.json`: a file belongs to the turn that
  just ended when `at >= turnAt`.
- Written atomically (`.new` + `mv`) before `state.json`, so a reader that
  sees `review` already finds the file. It has the same mode as the other
  files of the directory.
- `start` of the next turn (any origin) removes it, and so does a `stop` with
  an empty answer (the turn ended with a tool call): the file never shows a
  previous turn's answer. Nothing is written for an answer of only whitespace.
- It is kept out of `state.json` on purpose: the text is up to 16 KB and
  `ccfzf --state` is polled every second. `asked.json` and `choices` are
  untouched, so a stop with questions leaves both files.

## Task status at the end of a turn

On Stop, `wt-progress.sh`, `agy-progress.py` and `codex-choices.py` start `claude-wt task status --session-id <id> --detect --auto` ([claude-wt.md](claude-wt.md#task-status-the-task-status-of-a-session)) when `settings.atTurnEnd` is true in `~/.config/claude-wt-statuses.json`. Off, it costs one read of that file and starts nothing. On, the call runs detached: nothing reaches the hook's stdout, stderr or exit code, and the turn does not wait for it unless the [quiet label](#quiet-label) is asked for (1 s at most). It starts before `state.json` is written. It sends `text`, answer identity `at` (`answer.at`, or `asked.turnId` for a Codex turn with questions) and `questions` (is there an `<id>.asked.json`); the result is `<id>.task-status.json`, written by the CLI. A failure is one line in `~/.ccfzf/task-status.log`. Skipped: a subagent, `claude -p` (`CLAUDE_CODE_ENTRYPOINT` is `sdk-*`), a clarification fork, a cache ping, a turn with no text or with the answer `.`. The command is the `cli/` next to the hook, so both come from one checkout. Shared Python helper: [`hook_common.py`](../hooks/hook_common.py).

## Answers history

`<id>.answers.json` keeps the last significant answers of a Claude Code, `agy`,
or Codex session, so the picker's Answer window can still show them after a
short closing line, another turn, a self-close, or a restart (`--resume`).
Neither the next `start` nor the end of the session removes it.

```text
{"items": [
  {"id": "9f…", "at": 1797895153, "kind": "questions", "questions": [], "message": "…"},
  {"id": "a1…", "at": 1797895160, "kind": "marked", "text": "…"}
]}
```

On `stop`:
- Claude Code's [`answers.py`](../hooks/answers.py) reads the texts of the turn
  from the transcript (main chain only) plus `last_assistant_message`;
- `agy-progress.py` and `codex-choices.py` append from the turn's final answer
  text via `choices.record_answer`.

Each appends:

- `questions` — the last text of the turn that has numbered questions, parsed
  by `choices.py` (`questions` as in `asked.json`, `message` — the rest of the
  text, no key when empty). When it is the last text of the turn, `id` equals
  `choices.id` of `state.json`;
- `marked` — the longest text of the turn (Claude Code) or final answer text
  (`agy`, Codex), when `claude-wt mark important` was called in it
  (`<id>.mark.json` `{"at": <sec>}`, consumed by the `stop`; a mark older than
  the turn is dropped). Not added when it is the same text as the `questions`
  item. The `questions` item of a marked turn carries `"marked": true`, and
  keeps it through a second `stop` of the same turn.

Items go from old to new, at most 10. `at` is the time of the text in the
transcript, for the last text of the turn — the time of the `stop`. Texts are
cut at 16 KB, as `message` in `asked.json`. An item is open while
`at >= humanAt` of `state.json`; the file itself has no such flag.

### Self-closed sessions

`self-closed.json` in the same directory lists the sessions whose result is
still worth showing after they closed themselves; windows11-manager keeps them
in the Answer queue until they are read. No hook writes it: the watcher of
[`session close --self`](claude-wt.md) does, after the process exited.

```text
{"items": [{"id": "<sessionId>", "name": "demo", "at": 1798250000, "closedAt": 1798250008}]}
```

A session (Claude Code, `agy`, or Codex) is added only when the last item of
its `<id>.answers.json` is `marked`, or `questions` with `"marked": true`. A Claude Code or `agy` session is also
skipped, and its earlier entry removed, when `humanAt` of `state.json` is
strictly newer than that item: the user wrote after the result, so it has been
seen. Without `humanAt` the item is added. Codex is not checked, because a bus
letter without the bell-mail marker moves its `humanAt` too and an unread result
would be lost.

`at` is the `at` of that item, `name`
comes from the session registry (Claude), the bus member's visible name, or the
`agy` annotation title (empty when none). Children of a head are not added
(including `agy` and Codex children recorded in `~/.ccfzf/children/<spawnId>.json`
by `agent` + `agentId`, following Codex `movedTo` chains). For Codex after
`/clear`, the active thread id (`movedTo` chain end) is stored. Items go from
old to new, one per session (a repeated self-close replaces it); items closed
more than 7 days ago are dropped on the next write.

`session close --self --silent` does the opposite: the watcher removes the
session's entry and adds none (the file is not created for that), unless
`humanAt` of `state.json` is newer than the call.

The turn is the records after the last record of another `promptId`. `turnAt`
of `state.json` is not used for it (only a fallback when no `promptId` is
read): a `<task-notification>` turn does not move it, and a message inserted
mid-turn moves it forward. At most 8 MB of the transcript tail are read. A
second `stop` of the same turn (a Stop hook sent the agent back to work)
replaces its item of the same kind.

The file is written atomically, before `state.json` gets `review`; a turn with
nothing significant does not touch it, and any failure is silent.

### Past answers from the transcript: `ccfzf --answers`

`ccfzf --answers <sessionId>` gives the answers that were never kept, so the
picker can page further back than the file above. It only reads: the newest
transcript `~/.claude/projects/*/<sessionId>.jsonl` from the end, with no byte
limit, plus `<id>.answers.json`. Claude Code sessions only. Old to new:

```text
{"id": "<sessionId>", "items": [
  {"id": "log-<record uuid>", "at": 1798235345, "text": "…"},
  {"id": "9f…", "at": 1798235400, "stored": true}
]}
```

- a `log-` item is the last text of a turn (cut at 16 KB); the same answer has
  the same `id` on the next read. Sidechain records and API errors are skipped.
  A turn is bounded by a change of `promptId`; in a log with no `promptId` at
  all, by a `user` record with a person's text;
- at most 50 `log-` items; reading stops when they are collected;
- the `log-` item of the last turn of the log carries `"last": true`, no other
  item does. The live frame of the picker may show the same answer, and the turn
  may still be running, so the picker decides whether to page it. A last turn
  that gets no item (the rules below) leaves no item with `last`;
- a quiet turn gets none either — the last `claude-wt wait set|clear` command of
  the turn is `set --kind external`, or it is `claude-wt msg send … --wait` (a
  `--wait` inside the quoted letter or a heredoc doesn't count);
- a turn whose last text is a single `.` — the reply to the picker's
  cache-extension dot — is not a turn at all: it gets no `log-` item, the turn
  before it is the last one and gets `last`, and a `stored` item of the ping's
  time span goes to that turn;
- a `stored` item is one of `<id>.answers.json`, placed in the turn whose time
  span holds its `at`. It is given for quiet turns and for the last turn too;
  an item of a turn older than the ones read is not given;
- no `log-` item when the text repeats a stored one: the turn has a `questions`
  item and its last text has questions, or the text equals a `marked` item.

Exit codes: 2 — the argument is not a UUID (or comes with another mode flag),
1 — `ccfzf: session <id> has no transcript` (a Codex or agy session has none).

## Decisions journal

Who made which decision — Stas, the autopilot, a head, a coord — as a count
that does not depend on an agent remembering to log it: whatever has an event
is written automatically. `~/.ccfzf/decisions/decisions.jsonl`
(`CCFZF_DECISIONS_LOG`; empty turns it off), append-only, a line per event in
one `O_APPEND` write:

```
{"at": "2026-12-06T14:00:00.000Z", "sessionId": "<who decided>", "headId": "<its head or null>",
 "rootHead": "<root of its tree>", "project": "ccfzf", "cwd": "<cwd>",
 "by": "coord", "kind": "up", "n": 2, "source": "hook", ...fields of the event}
```

- `by` — `stas`, `autopilot`, `head`, `coord`, `executor` or `consultant`
  (only from `decision count --consultant`: head-session's consultant, a
  subagent with no session of its own). The role of a session comes from
  `~/.ccfzf/children`: a name starting with `co-` is a coord; a session with
  children or a head mark (`~/.ccfzf/heads/<id>.json` with that `sessionId`)
  is a head; else an executor. The name is the child record's, else the head
  mark's, else the live one in `~/.claude/sessions` — the same order in the
  hook and the CLI.
- `rootHead` — up the `headId` chain to a session with no head (itself for a root).
- `project` — the basename of the main repo of `cwd`, a worktree counting as its
  main repo (the rule of `stats models`); for an ADR, the repo of its OP_ID.
- `n` — decisions in the line: oks and answers relayed from Stas are left out.
- `source` — `hook` (this hook), `ops` (`claude-wt notify`), `cli`
  (`claude-wt decision count`), `backfill` (the one-off backfill, with
  `backfill: true`).

| `kind` | Written by | When |
|---|---|---|
| `up` | hook, PostToolUse | a child session sends its own head (`to` is the head's name, `name [ref]` or its `uds:` socket, by `~/.claude/sessions`) a `SendMessage` with numbered questions, parsed like the bot's (`choices.py --questions`). `by` is the sender's role, `n` the questions without oks, plus `ok`, `to`, `askedId`, `questions` (`n`, `text` up to 120 characters, `recommended`, `ok`). The same batch again within 2 days (a reminder: same numbers, texts, options, recommended and oks) writes nothing |
| `answer` | hook, UserPromptSubmit | a turn from the session's own head (`turnFrom: head`) while questions wait. `sessionId`, `by`, `headId`, `rootHead` are the head's — it decided; `childId` is the session that asked, `project` and `cwd` are the child's. Plus `ok`, `relayed`, `askedId`, `answers` (`n`, `chosen`, `recommended`, `kind` as in the divergence log, `ok` or `relay`) |
| `veto` | hook, UserPromptSubmit | a human prompt starting with the word `вето` (any case; the bot's veto button types `вето NNNN`): `by: stas`, `n: 1`, `adr` (`NNNN` or `null`). `вето K<N>` (K Latin or Cyrillic, any case, text or punctuation may follow) is a veto of the consultant's answer: `of: consultant`, `k: N` instead of `adr` |
| `adr` | `claude-wt notify` | a fresh send of an OP_ID `autopilot-<sid8>-<repo>-<NNNN>`: `by: autopilot`, `op`, `adr`; `taste-*` and `report-*` are not decisions, `replayed` writes nothing |
| `self`, `up`, `veto` (`--consultant`: `self` with `by: consultant`) | `claude-wt decision count` | `source: cli` — see [`decision count`](claude-wt.md#decision-count-decisions-with-no-event) |

Questions up are sent in the body of `SendMessage` (measured on 2026-12-06:
153 such calls in the transcripts, questions only in a final answer are rare),
so the hook keeps them in `~/.ccfzf/decisions/up/<id>.json` (next to the
journal: not in `~/.claude/claude-wt/`, which windows11-manager reads) until
the head answers. Heads answer in prose ("head: 1a - …", "Решения: 1a и 2a",
"вопрос 2 - a"), not with a bare `1a 2b` at the start (3 of 132 replies), so
the answer is searched in the whole message: a token `1a` (not inside a word,
a path or a hash), `вопрос N - a` / `вопрос N … вариант a` or `на N — a` /
`по N: a`, only for a number among the waiting questions and a letter among
its options. A number mentioned with two different letters ("варианты 1a и
1b") is no answer, and neither is one with "Стасу" before it in the same
sentence ("переслал Стасу 1a" is an escalation). An answer with `Стас` as a
word or "решение/ок/ответ/выбор Стаса" before it on its line, or under a
heading line like "Решение Стаса:" (until a blank line), relays Stas's
decision ("Решения Стаса 02.12: 1a", "Стас глянул пикер («1a»)"): it gets
`relay: true` and does not count for the head. "3a - решил сам, 1 и 2 ушли
Стасу" is the head's own 3a. A new batch adds to the
waiting questions (a question with the same number is replaced). Answered
questions leave the file, the rest wait for the next turn of the head; a head
turn with no answer found writes nothing and keeps them (a report, "передаю
Стасу"). Sending and answering hold a `flock` on `up/<id>.json.lock`, so a
batch sent in between is not lost. Each waiting question keeps the `askedId`
of its batch, and so does its answer. Waiting questions older than 2 days, or sent to another head
(the child was moved by `head adopt`), are no answer: the next head turn
drops them. The questions of the last final answer (`<id>.asked.json`, see
above) are matched too, next to the waiting ones (a number in both is the
waiting one), and its unanswered questions move to the waiting file, as the
hook removes `asked.json` on that turn.

Python ([`decisions.py`](../hooks/decisions.py), `DECISIONS_PY` overrides the
path, 2-second timeout) starts only for these events: PostToolUse of
`SendMessage` outside a subagent, from a session with a record in
`~/.ccfzf/children`, whose raw input has a number at the start of a line
(`\n1.`, `\n**1.**`, or the message's first line) and an option `a)`, `a.` or
`a:` after a line break; a head turn with a
waiting file; a human prompt starting with `вето`. Everything else is decided
by bash builtins. Errors are silent: the hook's output and the state stay as
they were.

Stas's answers to numbered questions are not copied here: `stats decisions`
reads `divergence.jsonl` directly, without a double count.

## Outcomes journals

Two journals for `claude-wt stats outcomes` ([claude-wt.md](claude-wt.md#stats-outcomes-task-outcomes-by-pr)):
the link from a session to the PRs it created, and the letters between a head
and its child, which nothing else keeps (the worktree goes after the merge, the
bus is not used for `SendMessage`). No message text, prompt or PR body is
written: ids, paths, branch, PR number, a direction and a flag. One JSON line
per event, written by [`outcomes.py`](../hooks/outcomes.py) under a `flock` on
`<journal>.lock` (the lock file the CLI takes too); a torn last line gets a `\n`
in front of the new one in the same write. The paths come from
`CCFZF_PRS_LOG` and `CCFZF_MESSAGES_LOG`; an empty value turns a journal off.
The history since 2026-12-01 is rebuilt from the transcripts by
`cli/scripts/outcomes-backfill.mjs` (lines with `backfill: true`); readers fold
lines by key, a hook line beating a backfill one.

`prs.jsonl` (key `url`), PostToolUse of `Bash`: the command runs `gh pr create`
exactly once (compound `cd x && gh pr create …` counts; the words inside quotes or a heredoc — a PR body
that mentions `gh pr create` — do not) and the result confirms
the created PR — Claude Code's `gitOperation.pr` with `action: created`, else
the last non-empty line of stdout is the PR URL and the only one; "already
exists" (gh pointing at an existing PR) and an interrupted command write nothing.

```
{"at": "2026-12-07T10:00:00.000Z", "sessionId": "<creator>", "headId": "<its head or null>",
 "project": "ccfzf", "cwd": "<session cwd>", "branch": "feat/x", "branchSource": "github",
 "repo": "owner/repo", "number": 101, "url": "https://github.com/owner/repo/pull/101",
 "toolUseId": "toolu_…", "source": "hook"}
```

`branchSource` — `command` (`--head`/`-H` of the command), `github` (`gh pr view
<url> --json headRefName`, 1.2-second timeout) or `git` (the current branch of
`cwd`, often the main checkout — the report takes the branch from GitHub anyway).

`messages.jsonl` (key `sessionId` + `toolUseId`), PostToolUse of `SendMessage`
outside a subagent with `success: true` and a message text (a bare
`notify_when_idle` subscription is no letter): `up` — to the sender's own head
(name, `name [ref]`, its `uds:` socket by `~/.claude/sessions`, the same match
as the decisions journal's `up`); `down` — to exactly one of the sender's
children in `~/.ccfzf/children` (by name or socket; two children with that name
write nothing). Letters to anyone else are not written.

```
{"at": "2026-12-07T10:00:00.000Z", "sessionId": "<sender>", "toolUseId": "toolu_…",
 "fromId": "<sender>", "toId": "<head or child>", "dir": "up", "questions": false, "source": "hook"}
```

`questions` — an `up` with numbered questions, parsed like the decisions
journal's (`choices.py --questions`); always `false` for `down`.

Python (`OUTCOMES_PY` overrides the path, 2-second timeout) starts only for:
PostToolUse of `Bash` whose command has `gh pr create` and whose result has
`/pull/` (both flags come from the one `jq` run that reads the event, so a
multi-megabyte output costs no extra scan); PostToolUse of a successful
`SendMessage` outside a subagent from a session with a record in
`~/.ccfzf/children` or named as the head of one (one `grep` over that folder).
Errors are silent: the hook's output and the state stay as they were.

## Board fields

Three booleans and one list in `state.json` for the StreamDock board of
windows11-manager. A record without them (an older hook) reads as `false` for
all three booleans and an empty list for `codeBlocks`.

`freeQuestion` — the answer that ended the turn asks a question without
options: `choices` is `null`, and its last paragraph ends with `?` once
trailing whitespace and `*`, `_`, `` ` `` are dropped. `choices.py --free`
decides it in the same run that finds `choices` (a second output line,
`true`/`false`). A wrong `true` would let the board answer "yes" to an answer
that asked nothing, so doubtful cases are `false`: a question that starts with
a wh-word ("какой", "что", "где", "как", "куда", "what", "which", …, where
"yes" is no answer), a paragraph quoted with `>`, a bold or quoted paragraph
after a line ending in `:` (a draft message to someone else), an answer ending
in a code block. On all transcripts (2026-12-03, 343 answers without numbered
questions that got a bare "да"): it catches 233; most misses ask before a
closing line ("Годится? Если да — пишу спеку"). In a random sample of 300
other answers it fired on 42, each one a real question. It follows `choices`:
`stop` of a human or head turn sets it from its own answer, a turn from
outside keeps it unless its answer has a new one or the turn ends quiet
([choices](#choices)), a human or head `start`
and `fail` clear it, everything else carries it. It is always `false` while
`choices` is set.

`apiError` — the turn ended on an API error. Claude Code fires StopFailure
(`fail`) exactly then: overload (529), a connection lost mid-response, a
session or weekly limit, an expired login. The transcript marks such an answer
`isApiErrorMessage: true` (model `<synthetic>`), but on `fail` it may not be
written yet, so the event decides. `fail` sets it, any `start` and `stop`
clear it, everything else carries it.

`fresh` — a clean session: since its start, `/clear` or a hand-typed
`/compact`, neither the human nor its own head has sent a prompt. It is set
by:

- SessionStart with `source` `startup` or `clear` (`/clear` gives the session
  a new id, so it has no `state.json` until then). `claude-wt-agent-state.sh`
  is already on SessionStart and passes its stdin to `wt-progress.sh session`,
  so settings.json needs no new entry; it runs only if `wt-progress.sh` lies
  next to its real file, under a 3 s timeout, its output and errors dropped.
  The record is written only if the session has none yet: `state: idle`,
  `event: session`, `updated: 0` ("nothing new said", so a new session neither
  flashes nor turns unseen), `fresh: true`. `resume` and `compact` write
  nothing here.
- PostCompact of a hand-typed `/compact` (`trigger: manual`) over a finished
  session (`.precompact` exists). An automatic compaction (`trigger: auto`) and
  the picker's auto-compact ([below](#auto-compact)) do not: work went or goes
  on, and the board's "done" keys must not go away before they are pressed.

A `start` whose final `turnFrom` is `human` or `head` clears it. A turn from
outside (`notice`, `peer`, `child`, `wrapper`, `subagent`), tool events and
the end of a turn carry it: a notice or a subagent report does not make the
session busy.

`codeBlocks` — the fenced code blocks of the answer that ended the turn, for
the board's "copy" and "compact →" keys (they take the last one). Always
written, `[]` when there are none:

```
"codeBlocks": [{"lang": "text", "text": "the block without its fences"},
               {"lang": "", "text": "…", "truncated": true}]
```

`stop` parses `last_assistant_message`, as `choices` does (the transcript may
not hold the final answer yet). `hooks/codeblocks.py` parses it, only when the
answer has three backticks or `~~~` at all, under the same 2 s timeout; a failed
or cut-short run gives `[]` and the rest of the record is written anyway. A
fence is a line of three or more backticks or tildes after any indent (blocks
inside list items); a line of the same character, at least as long, closes it,
so a four-backtick fence around a three-backtick one is one block, and `~~~`
inside a backtick fence is text. A fence that never closes is not a block. The indent of
the opening fence is taken off the block's lines; `lang` is the first word
after the opening fence, or `""`. Only the last three blocks, in answer order.
Sizes are UTF-8 bytes: a block over 48 KiB is cut on a character boundary and
gets `truncated: true`; all blocks together stay within 64 KiB, and the budget
goes from the end, so the last block is whole up to 48 KiB and earlier blocks
get what is left or drop out. Real `/sdd-compact` prompts measured 5–27 KiB
(2026-12-04, 31 answers): each was one whole block, none had nested fences.

A turn by the human or the session's own head owns it: its `start` writes
`[]`, its `stop` sets the blocks of its answer (`[]` without any). A turn from
outside (`notice`, `peer`, `child`, `wrapper`, `subagent`) carries it on
`start`; its `stop` writes the blocks of its answer when there are some and
carries the old ones otherwise. Both come from a head session's life: most of
its answers to the human are written in turns a child's report started, and
their blocks belong on the key; and a bare "noted" to a report between
`/sdd-compact` and the key press must not take the key away. Tool events, the idle notice, a permission request and `fail` carry it.
Compaction writes `[]` both ways — `/compact` has no UserPromptSubmit, and
PostCompact would otherwise bring back the blocks of the turn before.

`codeBlocksCommand` — the slash command of the prompt whose turn set
`codeBlocks` (`/sdd-compact` for `/sdd-compact args`), `""` for a prompt that
is not one. It lives exactly with `codeBlocks`: whenever blocks are written, so is
the command — the turn's command for a human or head turn with blocks, `""`
otherwise (a turn from outside has none); when they are carried, so is it. `prompt` cannot serve here: a turn
from outside rewrites it with the notice or the child's report, while the
board's "compact →" key must still know the blocks came from `/sdd-compact`.
The command is the first word of the prompt after `/` (a letter, then
`[\w.:-]`, trailing `.:-` dropped), the name in a `<command-name>` tag, or the
first word inside the `<cross-session-message>` of the session's own head. A
command typed by the human reaches the hook as plain `/x`; a prompt that is a
whole tag wrapper counts as `wrapper` (a turn from outside) and sets nothing.

`turnCommand` — the same command for the prompt that started the current turn
of the human or the session's own head; `start` of such a turn sets it,
everything else carries it. It is the hook's own memo: `stop` has no prompt in
its stdin, so it takes `codeBlocksCommand` from here.

These fields live only in `state.json`: `ccfzf --state` and `--dump` do not carry them (the picker polls `--state` every second).

## Learned skill lists

The board also shows the skills the human actually uses in a project: one list
for a clean session (`start`, see `fresh` above) and one for a session at work
(`done`). They are learned, not configured.

**Logging.** On `start` of a turn whose origin is `human`, `wt-progress.sh`
appends one line per slash command found anywhere in the prompt to
`~/.ccfzf/dock-skills.jsonl` (`CCFZF_DOCK_SKILLS_LOG`; empty turns it off):

```
{"at": <unix sec>, "sid": "<session>", "cwd": "<raw cwd>", "cmd": "new-task", "phase": "start"}
```

A command is `/name` at the start of a line or after whitespace, followed by
whitespace, punctuation or the end: `/home/x` and `a/b` are not commands. The
phase is `start` when the session was `fresh` before this prompt, `done`
otherwise. Prompts typed by hotkeys or the board's keys arrive the same way,
as plain `UserPromptSubmit` text. The journal line is one append; then the
hook starts `ccfzf --dock-skills` detached (`setsid`, `CCFZF_BIN` overrides
the path) and does not wait for it. A prompt with a command costs the hook
about 11–16 ms more (one `jq` and a fork); the recount itself takes about
0.1 s in the background.

**Recount.** `ccfzf --dock-skills` folds the journal into
`~/.claude/claude-wt/dock-skills.json` (`CCFZF_DOCK_SKILLS_FILE`), written
atomically, which windows11-manager reads from `V:` by TTL:

```
{"version": 1, "generated": <unix sec>, "projects": {"<project>": {
  "start": [{"text": "/new-task", "label": "new-task", "score": 3.2}], "done": [...]}}}
```

- The project is the session's owner, `project_owner` — the same value as
  `projectCwd || cwd` in the dump: the nearest ancestor among the tracker's
  projects, else a mark, else the cwd itself.
- Only lines from the last 60 days count. Each one weighs
  `0.5 ** (age / 14 days)`: frequency with a two-week half-life, so a single
  call does not reshuffle the row.
- A command counts only if the project can run it: `<project>/.claude/skills`
  and `commands` (also those of the raw cwd), `~/.claude/skills` and
  `commands`, and the skills and commands of the plugins in
  `~/.claude/plugins/installed_plugins.json`. A plugin skill is typed as
  `/plugin:skill` or, when no other plugin has that name, as `/skill`. Typos
  and built-in commands (`/mcp`, `/plugin`) drop out.
- Not counted: the `ignore` list (default `compact`, `clear` — the board has
  its own rule for `/compact`) and whole sessions whose first command is in
  `inbox` (default `telegram-message-analyze`, `planfix-inbox-analyze`,
  `morning-time`, `email-message-reply`, `yesterday-analyze`). Such sessions are opened by automation for one message or
  the morning plan, and what the human types in them is about that item, not
  the project. The same command in the middle of an ordinary session counts.
  `~/.ccfzf/dock-skills-config.json` (`CCFZF_DOCK_SKILLS_CONFIG`) replaces
  either list: `{"ignore": [...], "inbox": [...]}`.
- Up to 10 items per phase, by score. `label` is the skill name (the part
  after `:` for a plugin), `text` is the form the human types most often.

**Seed.** `ccfzf --dock-skills-seed` (once, on rollout) rebuilds
`~/.ccfzf/dock-skills-seed.jsonl` (`CCFZF_DOCK_SKILLS_SEED`) from the last 60
days of `~/.claude/projects/*/*.jsonl` and then recounts. A transcript record
counts as a human prompt by the same rules as `turnFrom: human`; a slash
command is read from `<command-name>` and `<command-args>`. The phase follows
the same logic: `start` until the first human prompt or cross-session message
after the start of the file (startup, or `/clear` — it opens a new file) or
after a `compact_boundary` with `trigger: manual` that the picker's
auto-compact did not send (no `typed.jsonl` line within 120 s). A record whose
`uuid` was already seen (a fork or resume copies history) gives no line but
still ends freshness, so the first new command of a fork is `done`. Seed lines
carry `via`: `command` (typed at the start of the prompt, a `<command-name>`
record) or `text` (in the middle of the text). On the history of 2026-12-03,
1154 valid lines are `command` and 447 `text`; about one `text` line in five
mentions a skill rather than calls it ("как в /claude-wt"), some 5% of all.
The live hook cannot tell them apart either. The
seed only counts before the first line of the live journal, so seeding again
or after rollout does not double anything. About 14 s for 60 days of history.

## Declared wait

`claude-wt wait set` writes `<id>.wait.json` next to the session's state
([claude-wt.md](claude-wt.md)). `wt-progress.sh start` (UserPromptSubmit)
removes it when the prompt is an answer, and only then. The hook tells by the
`prompt` field of its stdin (measured on 2.1.332):

| `prompt` | Clears |
|---|---|
| plain text — typed by the human | yes |
| `<cross-session-message from="uds:/run/user/<uid>/cc-socks/<pid>.sock" …>` from the session's own head: `<pid>` is the sender's claude, `~/.claude/sessions/<pid>.json` names its `sessionId`, and it equals `headId` in `~/.ccfzf/children/<id>.json` (`CCFZF_CHILDREN_DIR`) | yes |
| the same from any other session, from an unknown pid, or without a children record | no |
| a harness wrapper — the whole text is one `<tag …>…</tag>` element: `<task-notification>` (a subagent report), `<teammate-message>` and the like | no |
| a harness notice in plain text, without a tag: anything starting with `[Cross-session ` (`[Cross-session idle notice]` of an idle subscription, `[Cross-session delivery notice]`, …) or `[SYSTEM NOTIFICATION - NOT USER INPUT]` | no |
| empty, or the stdin has `agent_id` (a subagent's prompt) | no |

The transcript cannot help here: the prompt's own record is not in it yet when
the hook runs. Human text that merely starts with a tag (`<div> is off`) or a bracket
(`[urgent] take B`) still clears — only a closed wrapper or one of the notice
headers above counts as the harness. Without the notice rule a head subscribed
to its children's idle notices lost its own wait on every one of them
(2026-11-25). A loop or schedule wakeup is not
measured: if it arrives as plain text it clears the wait, since nothing else in
stdin would tell it from the human. The file is pruned with the rest of the session's files after
a week of silence.

## Snooze request

`claude-wt session snooze` writes `<id>.snooze.json` `{until, at}`
([claude-wt.md](claude-wt.md)); the picker hides the session when it reads it.
The turn that set it must not ring: a loud end moves `loudAt` past the request
and the picker wakes the session at once. So a turn with a request of its own
(`until` ahead, `at` not before `turnAt`) ends quiet, on `stop` and on the idle
notification after a quiet `stop`, even when it is marked important or got a
letter. It stays loud when the answer asks a question of its own (`choices` or
`freeQuestion`, or the parser failed), and on `question` and `fail`.

A prompt of the human removes the file; a message of the head, a child's report,
a subagent hand-back and harness wrappers do not. The request belongs to the
turn that made it, and the next turn does not always move `turnAt`: a
`<task-notification>` leaves it, and a wake by a bus letter (`asyncRewake`) has
no `UserPromptSubmit` at all. So the first `start`, `tool-start` or `stop` of
the main thread after a finished turn (`review`, `idle`) marks the file
`turnOver: true`, and that turn rings as usual. A turn returned by the hook's own
checks ([scratchpad](#scratchpad-files), [consultant](#consultant-gate)) records
no state and stays quiet; one returned by another blocking `Stop` hook ends loud.

`agy-progress.py` and `codex-choices.py` apply the same rule on `Stop` and remove the file on a human
prompt (not on a bus wake or bus letter). `ccfzf --state` overlays `codex-choices` `state.json` and `<id>.mail.json`
on top of the Codex rollout, so snooze wake marks (`humanAt`, `askedAt`, `mailAt`, `loudAt`, `quiet`) work across
Claude Code, Codex and `agy` alike. The `.` of `claude-wt session extend` reaches
only Claude Code, where the whole turn is absorbed ([below](#auto-extend)):
the request stays and nothing rings.

## Turn origin and quiet

`turnFrom` in `<id>.state.json` says who started the current turn. It is set
on `start` (UserPromptSubmit) from the same `prompt` field as above and kept
until the next `start`:

| `turnFrom` | `prompt` |
|---|---|
| `human` | plain text |
| `head` | a cross-session message from the session's own head |
| `child` | a cross-session message from a descendant at any depth (`headId` chain in `~/.ccfzf/children`) |
| `peer` | a cross-session message from anyone else, or from an unknown pid |
| `notice` | `[Cross-session …]`, `[SYSTEM NOTIFICATION - NOT USER INPUT]` |
| `wrapper` | the whole text is one `<tag …>…</tag>` element, or the prompt is empty |
| `subagent` | the stdin has `agent_id` |

A `start` while the previous record is still `active` and its `turnFrom` is
`human` or `head` keeps that value: a subagent prompt or a message dropped into
a running turn does not make the human's turn someone else's. The declared wait
above is cleared exactly when `turnFrom` is `human` or `head`.

`userInputAt` (Claude only, Unix seconds, initially 0) follows human prompts
only. Dots, compaction, subagent hand-backs, bus wakeups and letters including
the session's head preserve it. Global cache extension uses this clock.

`humanAt` (epoch seconds, 0 = unknown) is the time of the last `start` whose
raw origin is `human` or `head`, except a subagent hand-back (a prompt starting
with `[Subagent hand-back]` or with `Another Claude session sent a message:`
followed by `<agent-message`). Every other event carries it over. Unlike
`turnAt`, a hand-back, a wrapper, a notice or a message from a peer or a child
does not move it; ccfzf uses it as the start of the current turn for the
`subagents` rows ([state.md](state.md)). The hand-back's `turnFrom` stays
`human`, as before.

`quiet` (`true`/`false`) tells a reader such as windows11-manager that the turn
ended without anything for the human, so the taskbar need not flash and the
terminal need not ring. It is computed on `stop` and on the idle notification
(`waiting for your input`), reset to `false` on `start`, carried by every other
event (so it survives Pre/PostCompact with the state).

**A turn marked with `claude-wt mark important` is loud** (`quiet: false`, so
`loudAt` moves). Only the [snooze request](#snooze-request) of the turn beats
it. Otherwise this rule comes first: it beats an `external` wait, even one
declared after the mark in the same turn, a working descendant and the
[label of Jev](#quiet-label). "Marked" means what it means for the
[answers history](#answers-history): the mark is not older than the start of the
turn in the transcript. `stop` consumes the mark file, so it leaves
`<id>.marked` for the label, the idle notification and a second `stop` of the
same turn (`stop_hook_active`); the next `start` or unmarked `stop` removes it.

**A turn that got a letter from outside is loud** the same way: it beats an
`external` wait declared in that turn and the label of Jev ([below](#wake-marks)).

Otherwise it is `true` only on
positive evidence (or on the [label of Jev](#quiet-label), below the list):

- `turnFrom` is neither `human` nor `head` — unless the session declared its
  own `external` wait during this turn (a human or head prompt clears the
  wait, so one present at stop was set in this turn): the agent says nothing
  is needed from the human and work goes on elsewhere;
- the turn does not end in `question` or `fail`. A question the human already
  answered during the turn does not make it loud: the head often answers it
  with "handed the task to a child", and ringing on that is noise. The field
  `turnAsked` (set by a permission or question notification and by an
  `AskUserQuestion` call, kept until the next `start`, through compaction too)
  is informational only;
- the session has no `<id>.wait.json` of kind `decision` or `review`;
- work is going on: its own wait of kind `external`, or a live descendant at
  work — its `state.json` says `active` with no open `question` (a child on
  `AskUserQuestion` waits for the human) and its claude is running
  (`~/.claude/sessions/<pid>.json` with its `sessionId`, `/proc/<pid>` exists).
  A child killed without a Stop stays `active` forever and would silence its
  head for good otherwise.

<a id="quiet-label"></a>**The label of Jev** (only with `settings.atTurnEnd`, [above](#task-status-at-the-end-of-a-turn)). A turn that would still be loud on `stop` may be a "waiting for the build" or a report to the head the agent forgot to declare. The same detached status call then asks Jev what the human has to do with the answer ([claude-wt.md](claude-wt.md#task-status-the-task-status-of-a-session)) and writes `<id>.attention.json`; the hook polls it every 50 ms for up to 1 s, and `quiet: true` (nothing for the human, probability 0.95 or more) makes the turn quiet, for human and head turns too. It only ever sets `quiet`, so earlier unanswered questions stay on the screen. It is not asked, and `<id>.attention.json` is `{at, why}`, when the turn is already quiet (`quiet`), the answer asks a question of its own (`question`; also when the parser failed), the turn is marked important (`mark`), the session has an `<id>.wait.json` (`wait`), or the answer has a ```` ``` ```` block (`code`), checked in this order. No answer in time, no key, a limit or any error: loud, as before (the status itself is still finished in the background). The idle notification takes the label of this turn from the file (its `at` must be the one of `<id>.answer.json`) if `stop` ended quiet; it does not ask again, and a label that came late does not change a turn that has already rung. `start` removes the file. `echo off > ~/.ccfzf/attention-gate` switches only the label off (first line of the file; the status goes on).

Otherwise `false`: a child's report with every descendant idle or in review,
or a head's own summary with no wait, is the final the human must see. A head
often hands a child its task as the last step of a turn, and the child's
`start` may come after the head's `stop`; when everything but an active
descendant points to quiet and some descendant is alive, `stop` rechecks for
up to `QUIET_RECHECK_MS` (3000) every `QUIET_POLL_MS` (500). Human and head
turns, and sessions without live descendants, never wait.

`loudAt` is the `updated` of the last turn end that was not quiet: `stop`,
`fail` and the idle notification with `quiet=false` set it to the `updated`
they write, everything else (a quiet end, `start`, tool events, compaction)
carries it. A reader silences a quiet session only if its window was seen after
`loudAt`, so an unread final is not hidden by the next quiet turn.

<a id="wake-marks"></a>**Marks that wake a snoozed session.** The picker
compares two more times (epoch seconds, `0` = never) with the moment a session
was snoozed.

`askedAt` is the last **new** question to the human: a permission request or
question notification that moves the session into `question` (the notification
of an `AskUserQuestion` that is already open is not new), an `AskUserQuestion`
call, or a turn end whose answer has its own `choices` or `freeQuestion`, also
in a quiet turn. A question carried over from an earlier turn, the idle
notification and compaction do not move it.

`mailAt` is the arrival of the last letter **from outside**: a `telegram-connect`
chat or a `claude-wt msg` letter from a session that is neither an ancestor nor a
descendant of this one (reports of children — including multi-level trees with
vendor `agentId` — and words of the head do not wake).
All three agents (Claude, Codex, `agy`) have it via shared
[`mail-marks.mjs`](../cli/lib/bus/mail-marks.mjs): `claude-wt msg send` writes
`<id>.mail.json` `{"at"}` as soon as the letter is stored in the mailbox (and
the Claude receiver also marks held letters it sees), so a letter that waits
counts too; the value is the mailbox arrival time, so seeing it again does not
move it. `ccfzf --state` reads `<id>.mail.json` directly for Claude, `agy` and
Codex, so a held letter shows at once.

A letter **handed** to the session (by the Claude waiter, `agy` `take`, or
Codex `claim`) also leaves `<id>.mailin`. `Stop` takes it
(renaming it to `<id>.mailturn` until the turn end is written, so a `Stop` that
returns the turn keeps it) and ends the turn loud, whether the letter started
the turn or came in the middle of it. A wake by mail fires no
`UserPromptSubmit` in Claude, so `turnFrom`, `turnAt` and `humanAt` do not change.
`SendMessage` between Claude sessions is not mail here: its turn is judged by
the rules below.

**Bus decisions journal (`decisions.py bus-up` / `bus-answer`).** When a child
or head sends a letter over the bus (`claude-wt msg send`),
[`bus-decisions.mjs`](../cli/lib/bus/bus-decisions.mjs) checks the head tree
(including `agentId` links) and records numbered questions sent up to the head
(`bus-up`) and head answers to waiting questions (`bus-answer`) in
`~/.ccfzf/decisions/decisions.jsonl`, with a fast prefilter and 2 s fail-open
timeout. Human `1a` answers (`divergence.py`) and `вето` (`decisions.py veto`)
run on human prompts in `wt-progress.sh`, `agy-progress.py` and
`codex-choices.py`.

| In the `--state` row | Codex | `agy` |
|---|---|---|
| a human prompt | `state: active`, `turnFrom: human`, `turnAt`, `humanAt`, `humanFirst`; clears `wait`/`snooze`/`asked` (after `divergence`/`veto`) | `turnFrom: human`, `humanAt`, `humanFirst`; clears `wait`/`snooze`/`asked` (after `divergence`/`veto`) |
| a letter | `turnFrom: bus`, preserves `humanAt`, `asked`, `wait`, `snooze`; external mail sets `mailAt` and `mailin`→`mailturn` | `turnFrom: bus`, preserves `humanAt`, `asked`, `wait`, `snooze`; external mail sets `mailAt` and `mailin`→`mailturn` |
| a question | `choices` / `freeQuestion`, `asks`, `askedAt` | `state: question` on a tool confirmation, `asks`, `askedAt` |
| a turn end | `quiet`, `loudAt`, `askedAt`, `mailAt` (overlaid in `codex_sessions`; fresh rollout wins over stale `active` hook state) | `quiet`, `loudAt`, `askedAt`, `mailAt` |

`CLAUDE_WT_STATE_DIR` and `CCFZF_CHILDREN_DIR` override the state and children
directories, the same variables the CLI reads. `ccfzf --state` passes the three
fields in the `agent` record (`quiet` only when `true`, `loudAt` when set), and
`claude-wt waiting --json` in each entry.

## Auto-compact

`/compact` does not fire UserPromptSubmit (the 15 live `state.json` with
`event: compact` on 2026-11-27 keep the prompt and `turnAt` of the turn
before), so neither `turnFrom` nor the declared wait changes: only
PreCompact/PostCompact see it. On PreCompact the finished state, `updated`
and the trigger go to `<id>.precompact`; PostCompact puts them back with the
old `updated` (`KEEP_UPDATED`), so a compaction never makes a session look
unseen.

A `/compact` typed by hand (`trigger: manual`) also puts `review` to `idle`:
what is compacted has been dealt with. The picker's auto-compact
(`claude-wt session compact`) arrives the same way, `trigger: manual`, and is
told apart by the journal: a `sending` line with `command: "compact"`,
`step: "enter"`, this session's `id` and an `atSec` no older than 120 s in
`~/.ccfzf/typed.jsonl` (`CLAUDE_WT_TYPED_LOG`). Then the trigger is stored as
`autocompact`, and PostCompact changes the seen state in neither direction
(head's decision of 2026-11-27): `review` stays `review`, `updated` and
`loudAt` stay, and `quiet` is set to `true` (for a `review` or `idle` session),
so windows11-manager mutes the WezTerm bell; the button keeps flashing while
the last loud result is unseen (`loudAt`). `wait.json` is not touched. The
idle notification that follows sees `idle` and leaves the record alone, as
before. From `review` it would turn the session `idle` and recompute `quiet`
from the human's turn (loud, with the bell), so PostCompact leaves a marker
`<id>.autocompact` and the first idle notification after it leaves the record
alone too; the next `start` removes the marker.

## Auto-extend

The picker types `.` into an idle child of a live project instead of
`/compact` (`claude-wt session extend`, Stas's decisions of 2026-12-19): the
reply keeps the prompt cache warm, and the turn must be invisible. Unlike
`/compact` it is a real prompt, so UserPromptSubmit fires. The hook tells it
apart by the prompt being exactly `.`, spaces around it aside (no `agent_id` in stdin) and a fresh
`sending` line with `command: "extend"`, `step: "enter"` and this session's
`id` in `~/.ccfzf/typed.jsonl`, no older than 120 s, the same test as for the
auto-compact. A `.` typed by hand, a line of another session, an older line or
a `compact` line — an ordinary turn.

On such a `start` the hook writes the marker `<id>.autoextend` (`started`)
and exits before anything else, so the record keeps its `state`, `updated`,
`loudAt`, `summary`, `prompt`, `question`, `choices`, `turnAt`, `humanAt`,
`turnFrom` and `turnCommand`; `<id>.wait.json` (any kind), `answer.json`,
`dialog.json` and `asked.json` stay; the dock-skills, decisions and divergence
journals get no line; the progress bar is not touched. The only field it may
set is `quiet: true`: Claude Code rings the bell itself at the end of the turn
and with the idle notification, and windows11-manager mutes it only for a
`quiet` session. It is set only when the seen state cannot change by it — it
is already `true`, or `loudAt >= updated` (the picker compares the last look
with `min(loudAt, updated)` of a quiet session, the manager hides the button
of a quiet turn only when `loudAt` was seen). That holds for every turn end
that was loud; otherwise the record is left byte for byte, bell and all.

While the marker is there, tool events and a subagent's prompt (`start` with
`agent_id`) are swallowed and `stop`/`fail` turn it to `stopped`; the idle notification that follows removes it and leaves the
record alone. The quiet ends early, and the event is handled as usual, on:

- `AskUserQuestion` (`tool-start`) or any notification other than the idle
  one (a permission prompt): a question is for the human;
- any tool event, `stop` or `fail` after `stopped`: the turn went on without a
  prompt — bus mail woke the session from its Stop hook — and that is news;
- the next `start` that is not an extension, which removes the marker.

Not covered: a human typing exactly `.` within 120 s after an extension that
was refused after its `sending` line. The other hooks on UserPromptSubmit and
Stop do not react to this turn either: `claude-wt-statusline.sh --hook` only
refreshes the status line's skills cache, `claude-wt msg hook claude` waits
for bus mail (its wake-up is the case above), and the summary, decisions, dock
skills, answer, choices and divergence writers live in `wt-progress.sh` behind
the early exit. A head's `quiet` looks at a child's `state`, which does not
change. `ccfzf` keeps the pair out of the turn start and the last reply
itself ([state.md](state.md)).

## Idle notice gate

A head subscribed to a child (`SendMessage` with `notify_when_idle`) gets a
turn when the child goes idle, although the child's report has usually arrived
already: in 14 days of history 872 of 1389 such turns ran no tool but `wait`.
`wt-progress.sh start` hands a prompt that starts with
`[Cross-session idle notice]` to [`notices.py`](../hooks/notices.py), which
either lets it through or answers `decision: block` with
`suppressOriginalPrompt` (measured on 2.1.354: the model is not called; the
window shows the harness line and `UserPromptSubmit operation blocked by
hook: <reason>`). Only Claude Code has such notices: Codex and `agy` are not
affected.

A prompt is gated only if **every** line of it is a gateable notice and all of
the following holds. Each reason below is the `reason` of a journal line; any
doubt, missing data or error lets the notice through.

| Reason | Passed through when |
|---|---|
| `form` | the prompt is anything but `… is idle now …` notices: an exit, an expired subscription, other text |
| `trouble_words` | the child's quoted report names an error, a failure, an exit or an expiry |
| `unknown_name`, `ambiguous` | the name — or the `uds:…/<pid>.sock` address the head subscribed by — is not exactly one live session |
| `not_child` | that session is not a direct child of this head |
| `head_waits` | `<head>.wait.json` names the child and speaks of its notice or of it going idle (`notice`, `уведомл`, `idle`, `прост(о[йяюе]|аива)`, `освобод`; looked for with session names taken out): the head acts in that turn |
| `no_letter` | the child never wrote to its head (`messages.jsonl`) |
| `head_wrote_later`, `typed_later`, `input_later` | after the child's last letter the head wrote to it, someone typed into it (`typed.jsonl`, other than `compact` and `extend`), or it got a prompt from a human or its head (`humanAt`) |
| `stale_letter` | the child's turn ended more than 60 s after that letter (`updated` of its state): it may have news the letter lacks |
| `subscribed_later` | the head subscribed to the child after that letter (`<head>.subs.json`): a bare `notify_when_idle` is no letter, and the head is waiting for exactly this notice |
| `no_state`, `not_idle` | no state file, `state` is not `review`/`idle`, or the claude registry does not say `idle` |
| `api_error`, `question` | `apiError`, or a question: `question`, `choices`, `freeQuestion`, `<child>.dialog.json` |
| `batched` | the prompt was drained from the queue together with others: two or more `queue-operation` `dequeue` records after the last `user`/`assistant` line of the transcript. Blocking the **first** of a batch cancels the model call for the whole batch (measured on 2.1.354), so a batch is never gated |
| `queue_unseen` | no `dequeue` record at all. The transcript is flushed in bursts (~100 ms), so the gate waits 0.3 s and gates only on exactly one |
| `rename_pending` | a rename waits in another `UserPromptSubmit` hook (`session-rename` queue, `session-name-from-branch`): the block would drop its `sessionTitle` |

A gated notice writes nothing to the head's record: `state`, `updated`,
`loudAt`, `turnAt`, `turnFrom`, `choices`, `<id>.wait.json` and the other
files stay, the progress bar is not touched. Claude Code still sends its idle
notification a minute later and rings the bell with it, so two things happen:
the marker `<id>.notice` makes that notification leave the record alone (the
next `start`, `tool-start`, `stop` or `fail` of the head itself removes it), and `quiet: true` is set, on the same
terms as for the [cache-extension dot](#auto-extend), for windows11-manager to
mute the bell.

Subscriptions are recorded by `wt-progress.sh tool-done`: each `SendMessage`
with `notify_when_idle: true` outside a subagent appends `{to, at}` to
`<id>.subs.json` (JSON lines; pruned with the session's other files).

Every decision is one line per notice in `~/.ccfzf/stats/notices.jsonl`
(`CCFZF_NOTICES_LOG`; empty turns logging off):
`{at, headId, child, childId, verdict: "gate"|"pass", reason, mode}`.

The mode is `on` (default), `shadow` (decide and log, block nothing) or `off`.
It comes from the first line of `~/.ccfzf/notice-gate`, else from
`CCFZF_NOTICE_GATE`; any other value means `off`. The file wins, so it turns
the gate off in running sessions, without a rollout:
`echo off > ~/.ccfzf/notice-gate`.

## Neighbors note

A head (a session with a mark in `CCFZF_HEADS_DIR`; a coordinator has one too)
gets the list of [`claude-wt neighbors`](claude-wt.md#neighbors-who-else-is-working)
in its context: the full list at the first check after the mark and after a
SessionStart (start, `/clear`, resume, compact), then only what changed — a
session appeared or closed, or its name, directory, branch or task changed.
`working` against `waiting` is printed but is not a change. It comes with the
next prompt or tool result, so an idle session is not woken.

[`claude-wt-neighbors.sh`](../hooks/claude-wt-neighbors.sh) takes an optional
agent argument (`claude` by default, `codex`, or `agy`). For `codex` and `agy`
it requires `CLAUDE_WT_AGENT=<agent>` and filters subagents (`agent_id` or
`ANTIGRAVITY_ROOT_CONVERSATION_ID != conversationId`). Output is
`hookSpecificOutput.additionalContext` for Claude/Codex and `injectSteps` with
a `systemMessage` (`{}` on silence) for `agy`. For Codex, `SessionStart` resets
`~/.ccfzf/neighbors/<id>.json` and `<id>.checked` inside
`claude-wt msg hook codex`.

The wrapper starts Node only for a head, not for a subagent
and at most once a minute per session; a non-head costs one `bash` and one
`cat`. Any failure is silent with exit 0 (`{}` for `agy`): a broken input, no
`node`, `ccfzf` that does not answer (the stored list stays, so nothing is
reported as closed). A clarification fork (`CLAUDE_WT_CLARIFY=1`) is skipped.

## Why the dump hook

Without it, only the picker's own polling rewrites the dump (`--state` does it
when the dump is older than `CCFZF_STATE_DUMP_MAX_AGE`), and a hidden picker
polls as rarely as every eight minutes. Until then a window tracker cannot bind
the window of a session started by hand in a terminal: the session is not in
the dump yet. The hook breaks that loop by rewriting the dump the moment a
session is born — `ccfzf` finds it in `~/.claude/sessions/<pid>.json` even
before its transcript exists. Sessions opened from the picker do not need it;
the picker polls right after opening one.

It looks for `ccfzf` in this order: `CCFZF_BIN`; the `ccfzf` of the clone the
hook's symlink points into; `ccfzf` on `PATH`. If none is found it exits
quietly.

## Install

```sh
/path/to/ccfzf/hooks/install.sh --dry-run   # see what it would do
/path/to/ccfzf/hooks/install.sh
```

It links `~/.claude/hooks/<file>` to `<clone>/hooks/<file>`, the same way
`~/bin/ccfzf` is a symlink, so `git pull` updates the hooks too. It is
idempotent: a correct link is left alone, a file with the same content is
replaced, anything else is moved to `<file>.bak-<date>` first. It links
`~/bin/claude-wt` to `<clone>/cli/claude-wt.mjs` by the same rules
([docs/claude-wt.md](claude-wt.md)). It refuses to
run from a git worktree, whose links would dangle once the worktree is removed.

It does **not** edit `~/.claude/settings.json`. It prints the fragment to merge
by hand instead — every event above, the `statusLine` entry, the
SessionStart dump hook, and the bus mail hook on SessionStart and Stop
([below](#bus-mail-hooks); leave those two entries out if you don't use bus
mail). After it, it prints the [limit hint](#limit-hint) fragments for
`~/.codex/hooks.json` and `~/.gemini/config/hooks.json` and a TOML fragment for
codex; it never edits `~/.codex/config.toml` or any of those files either. Keep your own hooks next to these ones;
`claude-wt-statusline.sh` replaces a `ccstatusline` status line, since it runs
`ccstatusline` itself. The `--hook` entries are there for `ccstatusline`'s
skills widget, which fills its cache only from `ccstatusline --hook`.

```json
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
```

## Bus mail hooks

Mail between agent sessions (`claude-wt msg`, see
[claude-wt.md](claude-wt.md#bus-mail-between-agents)) needs one hook in each
tool. Both call the CLI by its full link, `~/bin/claude-wt msg hook <tool>`:
a hook may run with another `PATH`. These registration commands are silent.
[Codex mail delivery](#codex-mail-delivery) also uses the CLI on three other
events and reads JSON from stdout. Hook failures return 0. Look for errors
in the bus journal
(`~/.ccfzf/bus/journal.jsonl`).

**Claude: SessionStart and Stop**, in the fragment above, with
`"asyncRewake": true`, `"rewakeSummary": "mail received"` and
`"timeout": 2000000`. The hook doesn't hold the session: it stays behind as the
window's receiver and waits while the session is idle, hence the large
timeout. When letters can be handed over it prints them on stderr and exits
with code 2, and `asyncRewake` wakes Claude into a turn with them. On
SessionStart it also registers the new id of a member after `/clear`,
compaction or `/resume`. It marks letters from outside for the picker
([above](#wake-marks)). A session that never joined the bus gets no receiver
process and leaves no trace; without a bus directory the hook creates nothing.

**codex: SessionStart**, in `~/.codex/config.toml` rather than `hooks.json`
(another tool's installer may overwrite `hooks.json`). The installer prints:

```toml
[[hooks.SessionStart]]

[[hooks.SessionStart.hooks]]
type = "command"
command = "~/bin/claude-wt msg hook codex"
timeout = 30
```

It acts only in a codex window started by `claude-wt agent codex` (the
`CLAUDE_WT_AGENT` mark in its environment): a plain `codex` or `codex exec`
leaves no trace. codex runs SessionStart only after the first prompt, which is
why `agent codex` starts it with one. After a registration the hook starts
`claude-wt msg deliver <id>` in the background, so letters stored while codex
was closed arrive. codex asks the human to trust a new hook: open `/hooks` in
codex and trust it there. Never use `--dangerously-bypass-hook-trust`.

The codex window must also be able to write the bus directory (`~/.ccfzf/bus`
or `CCFZF_BUS_DIR`), or its replies with `msg send` fail. Codex in its sandbox
is not supported, and this was not checked live. Start it with write access
there, for example `claude-wt agent codex -- --sandbox=danger-full-access`
(see [agent-review.md](agent-review.md#before-you-start)).

**Install, in this order:**

1. Update the clone the links point to (`git pull`).
2. Back up `~/.claude/settings.json` and `~/.codex/config.toml`, then add both
   fragments by hand. Keep your own hooks.
3. Trust the codex hook in `/hooks`.
4. Try it: `claude-wt agent codex` in a project directory, then
   `claude-wt msg members` from a Claude session there. Check also a reply
   from codex in its usual sandbox mode (a letter from Claude, codex answering
   with `msg send`). If the reply fails or asks for an approval, start codex
   with write access to the bus directory, as above.

**Roll back:** remove the `claude-wt msg hook claude` entries from
`settings.json` and the `[[hooks.SessionStart]]` block with
`claude-wt msg hook codex` from `config.toml`, or restore the backups. The bus
directory `~/.ccfzf/bus` can stay: only the `msg` commands, the hooks and
`session close` (which removes a closed child from it) use it, and it affects
nothing else.

## Requirements

- Linux: `bash`, `jq`, GNU `stat` (`stat -c`), `/proc` (for the claude pid in
  `meta.json`)
- bus mail: `flock` (util-linux) and Node 18 or newer for `claude-wt`
- `git` — branch and origin for the PR field
- `ccstatusline` on `PATH` for the status line, or `npx` as a slow fallback

## Not on Windows or macOS

These hooks run where the sessions run, and only on Linux. On a Windows or
macOS machine — and for sessions of the desktop app — there is no
`~/.claude/claude-wt/` directory at all. `ccfzf` then builds the `agent` record
from the transcript tail instead (`tail_facts` → `from_tail`), and marks it with
`source` so a reader can tell the two apart. That record carries only the
state, the question and the turn start: no summary, prompt, branch or PR, and
no cost or context % — those keys are absent rather than zero, since only the
status line knows them.

## Codex answers and questions

For sessions started by `claude-wt agent codex`, add a command hook to
both `UserPromptSubmit` and `Stop` in `~/.codex/hooks.json`. Use the same
command for each event, substituting the absolute path to this checkout:

```json
{"type":"command","command":"/usr/bin/python3 -I -B /path/to/ccfzf/hooks/codex-choices.py","timeout":5}
```

Review and trust both commands in Codex via `/hooks`. The hook ignores
sessions without `CLAUDE_WT_AGENT=codex`. On Stop it passes the final
`last_assistant_message` to the same `choices.py` parser used by Claude.
Files live in `CLAUDE_WT_STATE_DIR` (default `~/.claude/claude-wt`). Every
nonempty final answer produces a `review` state with a one-line `summary`,
`updated`, `turnAt`, `turnId` and `freeQuestion`. Numbered questions with
contiguous letter options and a usable screen mark also produce `choices`
and an `<id>.asked.json`, including the answer outside the question blocks
as `message`. Other answers produce an `<id>.answer.json` with `text` and
`at`; Markdown is preserved. Both `message` and `text` are limited to 16 KiB
of UTF-8, cut on a character boundary with a trailing `…`. A free question
without options uses the same `free_question` rule as Claude.

Codex state and data files carry `source: "codex-choices"` and the same
unique `turnId` (UUID hex). For choices, `choices.id` and `asked.id` also
equal `turnId`. For review text, `answer.at`, `state.turnAt` and
`state.updated` are the same Unix timestamp **with fractional seconds**.
Consumers must match the Codex data file's `turnId` to the state's, as
well as checking its time: even two completions within one second have
different identities. The full text stays out of the session dump.

On an accepted prompt or final Stop the hook removes its own state, then its own
answer and asked files (except on a bus turn, which preserves `<id>.asked.json`,
`choices`, `<id>.wait.json`, `<id>.mark.json`, and `<id>.snooze.json`). On
`UserPromptSubmit` it writes `state: "active"` with `updated`, `turnAt`,
`turnStart`, `humanAt`, `humanFirst`, `turnFrom` (`human` or `bus`), `loudAt`,
`askedAt`, and `quiet: false`; a human prompt runs `divergence.py` and
`decisions.py veto` before removing `<id>.asked.json` and clears `wait`, `mark`,
`snooze`, `attention`, and `mailturn`. On an empty `Stop` (including whitespace)
it consumes `<id>.mark.json` and writes `state: "idle"` preserving `humanAt`,
`humanFirst`, `turnFrom`, `loudAt`, and `askedAt`. On a non-empty `Stop` (after
`--mail` had nothing to block) it moves `<id>.mailin` to `<id>.mailturn` and
runs `consult.py` / `away.py` (using `open: true` + `turn` = `codexTurnId` so
Codex never loops even without `stop_hook_active`); if a gate returns
`decision: "block"` it prints that JSON and exits without touching state or data
files. Otherwise it publishes new data (`asked.json` or `answer.json` — or
carries previous `asked.json`/`choices` on a bus turn without new questions when
`not quiet or wait.ask == "-"` — plus `<id>.answers.json`), starts detached
`task status --detect --auto` (polling `<id>.attention.json` when applicable),
and publishes `state: "review"` with `turnFrom`, `humanFirst`, `quiet`,
`loudAt`, and `askedAt` last, then removes `<id>.mailturn`. A new human prompt,
empty Stop, or interrupted turn therefore cannot restore old buttons or pair a
new answer with an old question. Files left by an interrupted publication are
removed on the next event.

The hook preserves a state whose `source` belongs to another writer.
Data files are its own only when they carry `source: "codex-choices"`;
for upgrades, an old asked file without `source` is also its own when its
`id` matches the choices in the state just removed. Other data files are
preserved, and an occupied data path prevents publishing a new state.

The labels in the dock frame and the terminal input checks are separate.
Sending a key still requires the manager to recognize the terminal prompt.

### Codex mail delivery

Keep the [SessionStart registration](#bus-mail-hooks). To receive mail in
the current turn, replace the two choices commands above with the following
three entries in `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`).
Merge them with unrelated hooks. Use the same checkout as SessionStart,
replace the example paths, ensure `node` is on PATH and review all three
commands in `/hooks`. Running a second copy of the choices hook could publish
an intermediate answer or clear buttons after a blocked prompt.

```json
{
  "hooks": {
    "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "/usr/bin/python3 -I -B /path/to/ccfzf/hooks/codex-choices.py --mail", "timeout": 20, "additionalContextLimit": 0}]}],
    "PostToolUse": [{"hooks": [{"type": "command", "command": "/usr/bin/python3 -I -B /path/to/ccfzf/hooks/codex-choices.py --mail", "timeout": 20, "additionalContextLimit": 0}]}],
    "Stop": [{"hooks": [{"type": "command", "command": "/usr/bin/python3 -I -B /path/to/ccfzf/hooks/codex-choices.py --mail", "timeout": 20}]}]
  }
}
```

The first `UserPromptSubmit` recognized by the registered process enables
[hook delivery](claude-wt.md#bus-mail-between-agents) for that generation.
Install the three commands together. Only the submit command establishes
support. An unconfigured Stop could leave the bus waiting for a busy turn.
`additionalContextLimit: 0` matters: by default Codex cuts hook context over
about 2,500 tokens down to its head and tail. The bus itself keeps one batch
within 32 KiB (a longer single letter goes alone). Stop has no such setting,
so it takes only letters that fit 8,000 bytes; a longer one marks the window
idle and arrives with a wake.
The Python dispatcher invokes the checkout's `cli/claude-wt.mjs msg hook codex`
with a 12-second timeout. A CLI failure leaves ordinary input usable and
blocks a reserved wake prompt that has no mail context.

- `PostToolUse` returns full letters in `hookSpecificOutput.additionalContext`
  and a one-line `systemMessage` preview of the first letter. It leaves
  review data alone.
- A Stop with mail returns `decision: block` and the letters as `reason`.
  Codex can show `Blocked by hook`. Only a final Stop publishes an answer
  or questions. An accepted submit stores the Codex turn ID
  in `codexTurnId` on the active state. An empty Stop (including null or
  whitespace) with a turn ID writes idle only for that same turn. A blocked
  wake's empty Stop preserves the previous state and buttons.
- A manual submit can take the pending mail before its wake arrives. A
  late or duplicate wake is blocked before touching state, buttons or
  bell settings. A valid wake synchronizes the bell in Node. Python still
  calls `sync_bell_mail` for ordinary prompts.

**Check delivery.** In `$CCFZF_BUS_DIR` (default `~/.ccfzf/bus`), compare
`mail-hooks/<id>.json` with `members/<id>.json`. The hook generation should
match `bellGeneration`. Check `turn`, `idle` and any `wake` reservation.
Compare message IDs in `mail/<id>/` with `hand` events in `journal.jsonl`.
Look for `hook-failed`, `wake-failed` and `ack-failed`. A wake alone leaves
the letter stored.

**A turn without Stop.** Esc, a usage limit and a killed hook leave `idle:
false`. Delivery then checks the end of that `turn` in the rollout
(`task_complete`, `turn_aborted`) and wakes the window. For letters that
arrived earlier `claude-wt-bot` repeats the check once a minute (`mail-wake`
in its log). After Esc Codex holds its queue until the next input, so the
wake waits there; `wake.queued` keeps it from being replaced meanwhile.

**Roll back to push.** Record pending message IDs, restore the two choices
commands without `--mail`, remove the mail PostToolUse entry and keep
SessionStart. Close and resume the window through `claude-wt agent codex
--resume <id>` to start a new generation. Check the mailbox and journal
again after registration. Use `claude-wt msg deliver <id>` for remaining
letters. Leave the mailbox intact and avoid `msg leave`, which deletes it.

### Codex wake protocol probe

On 2026-12-30, two isolated Codex CLI 0.180.0 terminals (80 and 112 columns)
received a random marker only through the following `UserPromptSubmit` output
(example from the 80-column run):

```json
{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"For this test reply with only the following marker, without tools or formatting: 38393230c6a3938158d5"}}
```

The first queued token (80 columns) and a manual prompt preceding a delayed
token (112 columns) each produced one reply containing the marker. For a
duplicate or delayed token the hook returned:

```json
{"decision":"block","reason":"Stale wake token"}
```

Both terminals displayed `Blocked by hook`. The original zero-extra-turn
check failed. Each stale token created one `task_started` / `task_complete`
pair with a null `last_agent_message` and no model reply. With the hook
inactive, both queued prompts received replies. Only stale signals may
produce this empty turn. Preserving answers, buttons and notification
counts requires a separate check with the full integration enabled.

### Codex mail bell muting

The existing choices hook uses Codex's `turn_id` on `UserPromptSubmit`.
It verifies the position and shape of the mail attempt marker and sends a
SHA-256 hash of the exact prompt bytes through the [Codex mail adapter
helper](../cli/lib/bus/adapters/codex-bell-mail.mjs). A manager activates mute only
for a matching pending delivery. A human prompt or an ordinary letter
delivered without the marker clears active mute and every pending attempt
the manager has already prepared for that session. Those queued letters
can sound later, even in a different turn. Human input takes priority if
it and a letter share a turn.

The sender saves the prepared targets in
`CLAUDE_WT_STATE_DIR/<sessionId>.bell-mail.json` (default
`~/.claude/claude-wt/`) before contacting their managers. The hook sends
human clear to the current targets and to recorded targets that can still
have pending or active mute, for up to 35 minutes after preparation.
When the bus moves a conversation to a new Codex ID, registration and
the submit hook use session lineage to retire the earlier ID. This also
handles a window that keeps its PID and title across `/clear`.
History traversal checks cycles and conflicting successors. The
current registration takes precedence over older journal edges.
Only predecessors with unexpired endpoints need repeated retirement.
When `/resume` switches threads, registration sends a human clear to
the previous thread's current and recorded managers before launching
delivery. Its mailbox stays with the previous UUID. Unconfirmed
clears stay in the member record for up to 35 minutes. Registration
and submit retry them with the original turn ID. If the released
registration had a known generation, each retry sends that same
`generation` on `human`. A manager with a newer generation leaves
pending and active mail intact and replies with `reason: superseded`
and the requested generation. Older managers may clear newer state
and omit the echo, so retries continue until confirmation or expiry.
An unknown released generation and normal human input use an unscoped
clear. If `/clear` recorded a predecessor and the lineage lookup then fails,
registration sends that predecessor a human clear scoped to the
generation stored in its moved record, so a later resume of the same UUID
keeps its own mute. Activation stays disabled until cleanup succeeds or the retry
window expires. Registration logs malformed cleanup records and
retains valid entries so a bad record cannot prevent mailbox delivery.
If only the generation is invalid, the clear survives without that field.
Registration runs the cleanup in a separate process with a one-second
parent timeout so stalled registry I/O cannot hold up delivery indefinitely.

Under the members lock the bus persists a counter in
`codex-bell-generation.json`. A new registration advances the generation,
including when a UUID returns. Same-thread compaction keeps it.
Existing members can use their positive integer `registeredAt`. A
non-regular or invalid counter disables muting for the new registration.
An unchanged invalid generation still allows ordinary delivery. A retirement
without a known generation uses a human clear. Keep the counter with
the bus when restoring state.

The sender bounds optional preparation in a child process. A stalled
tracker read or registry flush leaves the original text for the parent
to queue after checking the owner, PID, process start time and boot ID
under the members lock. The sender waits for the lock as long as other
bus operations do (`CCFZF_BUS_LOCK_WAIT_MS`) and releases it before
cancellation or queueing. If the check fails or times out, the sender
tries to cancel preparation and leaves the letter stored. A lock timeout
is reported as `members lock timeout before queue`, distinct from a
confirmed recipient change.
The one-second preparation limit excludes mandatory bus I/O and the
queue command itself. The sender
requires all managers to echo `protocol: 2` and `generation` on
`prepare`. These fields stay out of the prompt. The hook sends
`activateV2` with the current generation and an absolute `deadlineAt`
in Unix milliseconds, reserving 250 ms for cleanup. Even a duplicate
must echo all three fields. Hosts need synchronized clocks. Skew can
reject valid activations or let a late one through. The manager checks
the connection and deadline at publication, but a lost reply can still
leave a mute until cleanup or expiry. Follow the
[version 2 rollout and rollback order](claude-wt.md#quiet-codex-mail)
when changing versions.

Prompt classification, helper startup and synchronization share one
second. The hook isolates predecessor cleanup in a child process with
at most half the remaining time and reserves 250 ms for the current
thread when available. Uncertain cleanup prevents activation. A failed
clear or retire can leave a manager's existing mute in effect until
expiry, up to 300 seconds after the last activation. Each manager applies the clear
independently. The hook reads the current registry in a child process
and, at the same time, the trackers itself with non-blocking file I/O
and a timer. If one source stalls, it still sends a clear to the targets
the other one found. A stalled open in the I/O thread pool can keep the
hook process alive after it has sent every clear. The Python hook's
timeout then ends it. The hook exits as soon as its result is written,
so an abandoned connection to an unreachable manager does not hold it.
Predecessor cleanup in the child process also reads trackers and the
registry concurrently and keeps part of its time for the requests.

A manager that did not answer is recorded in
`CLAUDE_WT_STATE_DIR/bell-mail-down.json`. The mark is written before
each request, because the Python hook may end the process right at the
deadline, and any HTTP answer removes it. It takes effect only when the
wait of the request that wrote it has ended, and lasts 60 seconds from
then, so a request still in flight does not shorten anyone's wait. An
existing mark is never moved forward. While it holds, requests to that
manager still go out but wait at most 150 ms, so a sleeping host no
longer delays every prompt by the whole budget. A short wait never
renews the mark. A slow but live manager gets the full
wait again after the mark expires. Preparation still needs every target
to confirm, so a marked host only makes it fall back to the original
prompt. A cache that cannot be read or written leaves the normal wait. After an
unconfirmed activation, it immediately clears the targets it already
knows, repeats discovery and clears each newly discovered manager as its
source answers. A marked prompt that does not activate, including one
whose UUID changed hands before activation, clears with the generation
the hook read for that prompt and requires its echo. Without a known
generation it clears unscoped. An ordinary human
prompt still clears without a generation. Acknowledged
duplicates preserve the existing state and expiry. The hook proceeds
with choices handling even if its sound synchronization fails. The
existing trusted `UserPromptSubmit` hook configuration also runs this
helper.

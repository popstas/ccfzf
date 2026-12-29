# Calls of claude-wt commands per day

Design approved by Stas on 2026-12-29.

## Goal

See which claude-wt commands are used, and which are not.

## Journal

Every call of `claude-wt` (entry point `cli/claude-wt.mjs`) is a line of
`~/.ccfzf/stats/calls.jsonl`: time, command without arguments, caller.

- caller: `agent` (the environment has a session sign of Claude Code, Codex or
  agy, `envId` of `cli/lib/agents.mjs`), `terminal` (a tty without such a sign:
  Stas by hand), `script` (the rest: the picker over ssh, the bot, cron).
- Not written: automatic calls from hooks, `--help`/`-h`, unknown commands.
- A refusal of the command itself (a bad flag of a known command, a refusal
  code, an exception) is still a call.
- A failed write changes neither the command, its output nor its exit code.
  Arguments and texts never get into the journal.

## Report

`claude-wt stats calls [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--by day|caller] [--json]`:
command × day, the total, the commands with no calls in the period. The last 7
days by default. Style, day boundaries and tables as in the neighbouring
`stats` commands. No backfill from transcripts.

## Automatic calls left out

| Call | Who makes it | How it is told apart |
|---|---|---|
| `msg hook claude\|codex\|agy` | hooks of the three agents; the codex registration retry | the command: only hooks call it; it is not listed as unused either |
| `neighbors --hook` | `hooks/claude-wt-neighbors.sh` | the flag |
| `task status --detect --auto` | `hooks/wt-progress.sh`, `task_status_auto` | `--auto`; without it an ordinary call |
| `msg deliver <id>` | `cli/lib/bus/adapters/codex.mjs`, a detached process of the codex hook | `CLAUDE_WT_AUTO_CALL=1` in its environment, removed on read so it is not inherited; by hand an ordinary call |

Cron (`stats …` of the claude-otel influx scripts) and the picker over ssh are
ordinary calls with caller `script`.

## Rejected: counting from transcripts

Transcripts hold only Claude agents: no picker, no terminal, no codex; and
parsing shell commands for `claude-wt` calls is inaccurate.

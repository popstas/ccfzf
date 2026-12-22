# `ccfzf --search`: find a session by what was said in it

Answers "where was that about X": all Claude sessions of this machine, searched
by the text of their replies, not only the newest `--limit`.

Claude sessions only: codex and agy sessions are not searched.

## Call

The query comes on stdin, never as an argument: `ssh host cmd args…` joins the
arguments into a line for the remote shell.

- line 1 — the query;
- line 2, optional — the same query in the other keyboard layout. Word N then
  matches as `line1[N]` or `line2[N]`. A line with another number of words is
  ignored.

```sh
printf 'parser price\n' | ccfzf --search
```

```json
{"results":[{"id":"<uuid>","title":"price-import-head","cwd":"/home/u/p","at":1797000000,
"role":"user","snippet":"…why the \u0002parser\u0003 loses…","missing":true}],"more":false}
```

One row per session, at most 50, the freshest match first; `more` says there are
more than 50. `at`, `role` (`user` or `agent`) and `snippet` come from the newest
matching reply; `\u0002` and `\u0003` mark the start and the end of a match.
`title` is empty for a session that never got a name. `missing` is present only
when the session's directory is gone. Sessions
[hidden by name](state.md#hidden-sessions) are left out.

A query without a single letter or digit gets an empty answer. A failure is
exit 1 with the reason on stderr. fzf is not needed.

## What matches

- All words must be in one reply.
- A word matches by its beginning, case does not matter; no stemming.
- `е` and `ё` are one letter, both ways: `отчет` finds `отчёт`. A word typed
  with `е` finds spellings with up to two `ё`. The snippet keeps the text as it
  was written.
- Quotes and FTS5 operators (`OR`, `-`, `NEAR`) are plain text. Punctuation
  inside a word splits it: `claude-wt` is `claude` followed by `wt…`.

A reply is what the human typed (without `<system-reminder>` blocks; a slash
command keeps its name and arguments, a `!` command keeps the command line) or
the text of the agent's answer. Not
searched: tool output, thinking, subagents, injected and compact-summary records,
and `claude -p` / SDK sessions (`entrypoint` `sdk-*`).

## The index

SQLite FTS5 in `~/.ccfzf/search.db` (`CCFZF_SEARCH_DB`), mode 600: it holds the
text of the conversations. There is no daemon and no hook — every search first
reads what was appended to `~/.claude/projects/*/*.jsonl` since the last one.
Two searches at once take turns. An unfinished last line waits for the next
search; a removed or shortened file has its session forgotten or read again. A
file rewritten in place without getting shorter is not noticed.

The first search reads every transcript and takes minutes on a large history
(4900 files, 13 GB: 1 to 3 minutes on a loaded machine, an index of 90 MB);
later ones take well under a second. An interrupted build resumes where it
stopped. Deleting the file (with its `-wal` and `-shm`) rebuilds it.

`--state` and `--dump` never open or create the index.

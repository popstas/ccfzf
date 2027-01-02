# `ccfzf --messages`: what sessions wrote to each other

Letters agent sessions of this machine sent one another — Claude Code
`SendMessage` and accepted peer letters of the
[`claude-wt` bus](claude-wt.md#bus-mail-between-agents) (`agy`, `codex`, and
cross-vendor pairs with Claude) — over the last 14 days (`MESSAGES_DAYS` in
`ccfzf`), grouped by pairs of sessions. Read only: nothing is sent.

System bus notices (`notice: true`, `from: null`, including `telegram-connect`)
and rejected sends are not recorded.

## Call

The request is one JSON object on stdin; empty stdin is `{}`. All fields are
optional:

```sh
echo '{"related":false,"query":"","pair":["<id>","<id>"],"limit":200}' | ccfzf --messages
```

| Field | Default | What it does |
|---|---|---|
| `related` | `false` | `false` leaves out related pairs: one session is the other's ancestor (head, head of the head, …). `true` — all pairs |
| `query` | `""` | search, see below |
| `pair` | none | two session ids, in any order: `messages` are theirs |
| `limit` | `200` | how many pairs at most, 1–2000 |
| `recent` | none | whole seconds, 1–1209600 (14 days): only pairs whose last letter is not older, each with its `letters` |

```json
{"pairs":[{"a":{"id":"<uuid>","name":"alpha-head","live":true,"task":"Fix the price import"},
           "b":{"id":"<uuid>","name":".parser","live":false,"task":null},
           "count":4,"at":1797000000,"snippet":"the parser is ready, …","related":false}],
 "more":false,
 "messages":[{"id":"<msg_id>","at":1797000000,"from":"<uuid>","text":"…","hit":false}]}
```

A broken request is exit 2, a database failure exit 1, the reason on stderr.
fzf is not needed.

* `pairs` — the freshest last letter first; `more` says there are more than
  `limit`. `a` and `b` are ordered by id, so their order does not jump between
  calls. `at` is the time of the last letter, `snippet` its first 160
  characters with whitespace collapsed, `related` as above.
* `letters` — only with `recent`, without it the key is absent: up to the
  three last letters of the pair, the oldest first,
  `{"at":1797000000,"from":"<uuid>","text":"…"}`, `text` collapsed like
  `snippet` and cut to 200 characters. `recent` chooses the pairs, not their
  letters: the second and third may be older. `query` does not narrow them.
* `messages` — the last 500 letters of `pair`, the oldest first; empty without
  `pair`. They come even when the pair itself is not in `pairs` (related, or
  beyond `limit`).
* `name` — the session's present title/name: Claude transcript title →
  `bus/members/<id>.json` `name` → `agy` `annotations/<id>.pbtxt` title →
  `codex-sessions.jsonl` `name` → `children` record (`sessionId` / `agentId`) →
  saved `peer_names` (from bus `srcName` / `dstName`, kept for 14 days even
  after a member is pruned without replying) → `letters.name` → `sid[:8]`.
* `live` — a process, a terminal window, or a live bus member (`codex`, `agy`,
  `claude`) without `movedTo`, as in `--state`.
* Pairs with a session [hidden by name](state.md#hidden-sessions) are left out.

## Related sessions

Ancestors come from the `claude-wt-new` records in `~/.ccfzf/children`, at any
depth, over both `headId` and `prevHeadId`, indexed by both `sessionId` and
`agentId`, and expanded across `movedTo` / `movedFrom` chains
(`~/.ccfzf/bus/members/*.json` and `~/.ccfzf/codex-sessions.jsonl`): a child
that was handed over stays related to its previous head, and a session whose id
changed stays related to its ancestors. Siblings are not related. Once a pair
has been seen as related, it stays so, even when the record changes later.

## Task

`task` is the session's task in the vaults' `tasks.md` (the `Сессия <name>`
subitem, as in `--state`), else — the weekly report removes closed tasks from
the file — the label `claude-wt stats durations` saved in
`~/.ccfzf/stats/task-labels.json` (the store `--state` reads too, see
[claude-wt.md](claude-wt.md)), else the one an earlier version saved in
`messages.db`; that table is only read. A session with none takes its nearest
ancestor's. `null` when nobody has one.

## Search

Words separated by spaces, case does not matter, `е` and `ё` are one letter; a
word matches anywhere inside the text. A pair stays when all words are in one of
its letters, or in the two names. With matching letters, `count` and `snippet`
are of those letters only. `messages` are not narrowed: the matching ones are
marked `hit`.

## The store

`~/.ccfzf/messages.db` (`CCFZF_MESSAGES_DB`), mode 600: it holds the text of
the letters and a `peer_names` table for bus participant names. A Claude
`SendMessage` letter is joined by its `msg_id` from two transcript records —
the `SendMessage` result in the sender's session and the `origin` of kind `peer`
in the recipient's — so it appears once both are read. Subagent hand-backs have
no `msg_id` and are not letters.

An accepted peer letter of the `claude-wt` bus is appended by `msg send` to
`~/.ccfzf/bus/history/YYYY-MM-DD.jsonl` (UTC day, directory mode 0700, file
mode 0600, fail-open; files strictly older than 15 days are removed by bus
`prune`). Each line is stored whole in `letters` under the key
`bus:<msgId>:<dst>`, so multi-recipient sends (`--to A --to B`) do not collide.
`srcName` and `dstName` are saved in `peer_names`.

There is no daemon: every call first reads what was appended to
`~/.claude/projects/*/*.jsonl` and `~/.ccfzf/bus/history/*.jsonl` since the
last one. A file not modified for 14 days is not opened, and letters and
`peer_names` older than that are deleted (along with `files` entries for pruned
history files). The first call reads every recent transcript and takes about
ten seconds; later ones take under half a second. Deleting the file (with its
`-wal` and `-shm`) rebuilds it from remaining transcripts and history files,
but loses the saved relations and the tasks of earlier versions.

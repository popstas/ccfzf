# Agent table: one record per agent instead of scattered claude/codex/agy branches

Status: decisions by Stas 2026-12-19 (`1a 2a`, then `1 abcdef, 2a 3a 4b`). Sibling work: windows11-manager `docs/superpowers/specs/2026-12-19-agent-vendor-table-design.md`, ccfzf-picker `docs/superpowers/specs/2026-12-19-vendors-table-design.md`.

## Intent

Stas: "we caught bugs because these places drifted apart: over time part of the functions get built for one agent only". A fourth agent (gemini, opencode, …) may come. Today ccfzf decides per agent with literal comparisons (`tool === 'codex'`, `agent === 'agy'`, ternaries picking per-agent constants) spread over ~28 JS files, the embedded python of `ccfzf` and the bash of `claude-wt-new`. A feature added for one agent silently skips the others, and an unknown agent word silently acts as Claude (or as Codex in `claude-wt-new`).

Goal: every per-agent decision reads one record of an agent table; absent capability is an explicit `false`/`null`, so adding an agent means filling every field. Duplicated codex/agy function pairs merge into one function driven by the record. Gaps found during the inventory (list below) are fixed as separate commits.

## Goals, non-goals, anti-goals

Goals
- One data table per language: JS `cli/lib/agents.mjs`, python `AGENTS` inside `ccfzf`, bash case-functions inside `claude-wt-new`. Same keys in all three: `claude`, `codex`, `agy`, `unknown`.
- Contract tests: every record has every field; keys match across JS / python / bash; JS keys minus `unknown` equal `ADAPTERS` keys.
- Guard tests: outside the table (and the allow-list of wire sites) no comparison against `'claude'`/`'codex'`/`'agy'` literals.
- Merge the duplicated pairs (list below).
- Fix gaps A–F and the codex intro line (decisions below).
- Unknown non-empty agent word is refused explicitly, never treated as Claude or Codex.

Non-goals
- No change on the wire: field names and values of `--state`, dumps, `state.json`, children records, head marks, deploy claims, bus member files; CLI flags and subcommands (`--codex-new`, `--agy-new`, `--session <id> --kiosk`, `claude-wt agent codex|agy`); `/claude-wt/<id>-new` route contract (owned by windows11-manager).
- The bus adapters (`cli/lib/bus/adapters/*.mjs`, registry `ADAPTERS`) stay as they are: they are behavior objects of the bus, not the table.
- Hooks (`hooks/`) are per-agent files; they get no table.
- No new agent is added here.
- Permission boundaries do not widen: `own.mjs callerSessionId` keeps ignoring `CODEX_THREAD_ID` (see `2026-12-16-codex-wait-design.md`), `deploy caller()` keeps its precedence (Claude id wins).

Anti-goals (a failure even if tests pass)
- A wire field renamed, dropped or changed in value; the picker drops a whole poll on a wrong type (fields listed in Constraints).
- `deploy claim` hands a live holder's claim to someone else.
- `msg hook` / `msg-hook.mjs` fast path or the picker's project list gets slower: `agents.mjs` imports nothing from `bus/`.
- A refactor commit that changes behavior. Behavior changes live only in the gap commits.

## Constraints

- Main checkout `~/projects/shell/ccfzf` is live (`~/bin/ccfzf`, `~/bin/claude-wt`); work in worktree `../ccfzf-agent-table`, branch `refactor/agent-table` (and follow-up branches per PR).
- Node without dependencies (`node:` only); python stdlib.
- Baseline on af0d5bd: pytest 1395 passed, node 2215 passed. Each PR: no test deleted, counts not lower, all green.
- Wire values that stay literal: `vendor` `'codex'`/`'agy'` (Claude: key absent); `agent.source` / `progress.source` `'codex'`, `'codex-choices'`, `'agy'`; children `agent`; head mark `tool`; bus member `tool`; deploy claim `agent`; `spawn-models.jsonl` role; process names (`comm === 'agy'`, `codex` binary); FACTS_FILE cache keys and versions (`"codex"` v2, `"agy"` v3, `codex-heads`, `agy-heads`, `codex-rollout:`); env names (`CCFZF_CODEX_LIVE_WAIT`, `CCFZF_AGY_LIVE_WAIT`, `CCFZF_CODEX_SESSIONS_FILE`, `CLAUDE_WT_AGENT`, …).
- Picker strict fields: session `id, cwd, title` (string), `mtime` (number), `live` (boolean), `kind` (string); root `sessions` (array), `generated` (number), `projects`, `snapshots`; live Claude row also `pid` and `agent`. Everything the picker reads (agent, autoCompact, comment, deploy, … projectOwners) keeps its name.
- `claude-wt-new` text markers searched by `session-spawn.mjs` stay verbatim: `# CCFZF_CODEX_SANDBOX_V1` on its own comment line, `CCFZF_CODEX_MODEL_EFFORT_V1`, `CCFZF_AGY_MODEL_EFFORT_V1`, and the literal `side agent|sandbox|model|effort` lines (`readsSide`).
- Docs in sync: `docs/claude-wt.md` (close/rename/find behaviour), `docs/state.md`, `docs/dumps.md` (`total`), README Configuration (`CCFZF_AGY_COMMAND`), `USAGE` in `cli/claude-wt.mjs` if any text changes.

## Approaches

1. New data table `cli/lib/agents.mjs` (+ python and bash tables), bus adapters untouched. Chosen (Stas `1a`). Keeps the table import-free, so every command and the hook fast path can read it.
2. Grow `ADAPTERS` into the table. Rejected: spawn/close/stats concerns move into bus adapters, `unknown` would be iterated by bus code, and every reader would load the bus graph.
3. Only merge the duplicated pairs. Rejected: does not stop the next one-agent feature, which is the complaint.

Shape follows the picker decision ("data table with flags", "agent as an object with methods" rejected): plain data, one field per reader, no speculative fields. Functions that differ per agent (intro text, title update, history probe) stay in their modules, selected through a local map keyed by agent; a test checks the map covers every agent with the relevant capability.

Series (Stas `2a`): three PRs in order.
1. JS (`cli/`): table, merges, gaps A–E, unknown refusal, codex intro.
2. python (`ccfzf`): table, merges, gap C (python side), gap F, agy detector rules; JS↔python key test.
3. bash (`claude-wt-new`): case-function table, unknown refusal, bash in the key test.

Inside each PR: refactor commits first (behavior bit-for-bit, existing tests green), then one commit per gap with its tests. Refactor commits may update tests mechanically for renamed or moved names (imports, python `codex_*` → generic names); they do not change asserted behavior or texts. Refusal texts stay verbatim (e.g. "conflicting Codex and Antigravity session identities", "current Codex thread is not a live bus member"): they are kept in local text maps, not rebuilt from `label` (builder check, my call). The agy detector merge changes deploy and session-end behavior, so it lands in the gap A commit, not in a refactor commit.

## The JS table

`cli/lib/agents.mjs` exports `AGENTS` (`claude`, `codex`, `agy`, `unknown`) and `agentOf(word)`: empty/absent → `claude`, known key → that record, any other non-empty word → `unknown` (record carries the word for messages: `agentOf('gemini')` returns `{ ...AGENTS.unknown, word: 'gemini' }` or equivalent). No imports from `bus/` or anything that imports it.

Fields (name → claude / codex / agy / unknown → readers). Final names are the builder's call; the set is the decision.
- `label` → 'Claude' / 'Codex' / 'agy' / null → refusal texts in session-spawn, session-close, session-rename, current-head.
- `envId` → 'CLAUDE_CODE_SESSION_ID' / 'CODEX_THREAD_ID' / 'ANTIGRAVITY_CONVERSATION_ID' / null → `agentOfEnv` (below).
- `wire` → null / 'codex' / 'agy' / null → value written into children `agent`, head mark `tool`, deploy claim `agent` (null = key omitted).
- `liveFrom` → 'claude-agents' / 'bus' / 'bus' / null → session-find, session-rename, head-mark, session-spawn requireHead/takenNames/profileCwd, bot/peer, bot.mjs, session-close dispatch, session-end, tree-cost `open`.
- `agentIdInRecord` → false / true / true / false → lineage `vendorAgentId`, window-layout, spend, stats summarize, head-mark.
- `spawnable` → false / true / true / false → session-spawn `--agent` allow-list and default, `agent.mjs` dispatch. (`--agent claude` stays refused: claude children are spawned without `--agent`.)
- `modelPattern` → MODEL / CODEX_MODEL / AGY_MODEL / null; `refusesClaudeAliases` → false / true / true / false; `efforts` → EFFORTS / CODEX_EFFORTS / AGY_EFFORTS / null; `modelEffortSuffix` → null / null / AGY_MODEL_EFFORT_SUFFIX / null; `wrapperModelEffortMark` → null / 'CCFZF_CODEX_MODEL_EFFORT_V1' / 'CCFZF_AGY_MODEL_EFFORT_V1' / null → session-spawn validation and wrapper check.
- `sandbox` → false / true / false / false → session-spawn `--sandbox`.
- `folderTrust` → false / true / false / false → session-spawn codex trust + bus rule + `writeCodexConfig`.
- `busyFrom` → 'claude-agents' / 'state+rollout' / 'state' / null → session-end, session-close (gap D).
- `endSignal` → 'SIGINT' / 'SIGTERM' / 'SIGTERM' / null → session-end.
- `presenceLock` → false / false / true / false → session-end fallback, deploy liveness.
- `followsMovedTo` → false / true / false / false → wait.mjs `codexOwn`, codex-lineage, waiting re-parent, deploy member chain.
- `waitClearedByHook` → true / false / true / false → waiting hint.
- `questionMidTurn` → false / false / true / false → bot/held.
- `costInLoki` → true / false / false / false → tree-cost sum and reason.
- `hookQuietStdout` → '' / '' / '{}' / '' → msg.mjs, msg-hook.mjs.

Already held by adapters, not table fields: id from env and its lowercasing (`ADAPTERS[k].session()`), interactive process test (`matchProcess`), live name, wake, deadlines, notMember texts.

`agentOfEnv(env)` replaces `inCodex`, `inAgy`, `tree.mjs:30` and the detection part of `currentHead`: returns the record whose `envId` is set or whose key equals `CLAUDE_WT_AGENT`. Each caller keeps today's behavior on mixed identities (my call after the builder check, so refactor stays bit-for-bit): `currentHead` and paths through it fail on a conflict; `session-find`, `session-rename`, `tree`/`act` keep the agy > codex > claude precedence without failing (a Claude session opened from an agy shell carries both identities). `CLAUDE_WT_AGENT=<unknown word>` is refused only on the `currentHead` paths (vendor-head commands); elsewhere a live `CLAUDE_CODE_SESSION_ID` keeps working as Claude. `own.mjs` and `deploy caller()` keep their own precedence (non-goal).

## Merges (JS)

- `codexSessions` / `agySessions` → `busSessions(p, env, kind)` (byte-equivalent apart from the literal); `bot/peer.mjs` concatenation iterates kinds with `liveFrom === 'bus'`.
- `currentHead` agy/codex branches → one bus branch using `ADAPTERS[kind].session({env}).id` (keeps agy lowercasing, codex as is) and `label` in texts.
- `closeCodex` / `closeAgy` → `closeVendor`; differences become fields (gap D unifies busy check, name refresh, `markClosed`).
- `session-rename` agy/codex branches → one branch; per-agent persist/title functions through a local map.
- `agent.mjs` `runAgy` / inline codex → keep two launch builders (argv, env cleaning, prompt rules differ for real) behind one dispatch on `spawnable`; shared parts (resume lookup, name default, refusal text, matchProcess check) merge.
- `lineage.mjs` `codexAgentId`: no callers, delete; `vendorAgentId` reads `agentIdInRecord`.
- `deploy.mjs` local `agyDirOf` / `agyName` → the adapter's `agyDirOf` / `readAnnotationTitle`.
- agy presence detectors (`session-end findAgyPidInProc`, `deploy agyLiveness`) → one function next to the agy adapter (decision 3a below).

## Unknown agent (decision 2a)

Empty or absent `agent`/`tool`/`vendor` means Claude, as today (old records, wire). A non-empty unknown word maps to `unknown`, and every reader refuses explicitly, naming the word, instead of taking the Claude path. Sites today falling into Claude or Codex (all change in the "unknown" commit, with tests): agentOfEnv detectors, session-close dispatch, lineage, window-layout, spend, tree-cost, wait, waiting hint, stats summarize, session-end member lookup, deploy liveness, `claude-wt-new` launch (else-is-codex), `ccfzf dump_record` (unknown `vendor` dropped → Claude row).
Refusal scope (Stas 2026-12-19, `1a` after the builder check): commands that act on one session (close, rename, spawn, end, `claude-wt-new`, deploy claim of that session) refuse an unknown agent naming the word. Readers that walk many records (lineage `descendants` for deploy and window-layout, `stats summarize`, spend, tree-cost, waiting hint, python `child_edges`/`tree_cost` inside `--state`) skip or mark that one record (e.g. `reason: 'unknown:<word>'`) and go on; they never fail the whole command. Mind that `summarize` already uses the key `unknown` for `ok === 'unknown'`: do not collide with it, and keep existing output shapes.
Specific outcomes:
- `deploy` liveness of a claim with an unknown `agent` → `{ alive: true, aliveUnknown: true }`: never judged dead, the claim is not taken without `--force`.
- `ccfzf dump_record` copies an unknown `vendor` verbatim and uses the full agent projection (it does not drop `vendor`). ccfzf produces no such rows today; this is fail-safe for the future.
- `claude-wt-new` refuses an unknown `.agent` word (it already does at the side-file check; the launch block must not have an else-is-codex branch either).

## Gap fixes (decision 1 abcdef)

A. deploy claim liveness
- A claim with `agent` absent is probed as Claude first; when Claude says not alive, it is also probed as a codex bus member and as an agy presence lock before being judged dead.
- A claim written by an agy caller stores `agent: 'agy'` and the lowercased id.
- Presence-lock match is case-insensitive (via the merged detector).
- Unknown `agent` → alive-unknown (see above). ADR 0002/0003 semantics otherwise unchanged.

B. Claude head reaches vendor children
- `session find` and `session rename` from a Claude head see its codex/agy children (and a vendor head sees children of another kind): list = Claude live sessions + `busSessions` for every `liveFrom === 'bus'` kind; rename dispatches on the found session's kind. Ownership checks unchanged (`headId` of the child record).

C. agy counted as Claude
- JS: `stats summarize` skips every `spawnable` role, not only `codex` (or reports it in its own column: builder's call, keep `stats codex` output unchanged); `tree-cost` `open` for bus agents comes from bus liveness, and Loki sum excludes `costInLoki === false` with reason = agent key; `spend buildTree` copies `agent` for every `agentIdInRecord` kind.
- python (`ccfzf child_edges` / `tree_cost`): tag `node.agent` with the child's actual agent instead of always `"codex"`.

D. close of a codex child
- `closeVendor` refuses a busy child without `--force` using `busyFrom` (codex: state.json `active` or rollout tail busy, as in session-end), refreshes the name from the bus, writes `markClosed`. Update `docs/claude-wt.md` (lines saying codex has no busy flag and no `.closed.json`).

E. `profileCwd` across kinds
- The ancestor walk follows parents of any kind (Claude, codex, agy) until a cwd that is a project of the window's machine.

F. `ccfzf` small ones
- `total` in the dump written by `--state` counts agy rows like the dump mode does (`docs/dumps.md`).
- `--codex-new` works on a machine with no marks and no sessions (handled before the session scan, as `--agy-new`), both through one `launch_in_dir` helper.
- Remove the unused `AGY_CMD` / `CCFZF_AGY_COMMAND` (and from README if listed).

Codex intro (decision 4b): `codexIntro` gets the line agy has: "commit, push, PR, merge, deploy; head's ok = user's ok".

## agy presence detector (decision 3a)

One JS function next to the agy adapter, used by session-end and deploy, with all strict checks:
- `comm === 'agy'` or `basename(argv0) === 'agy'`, then `agy.matchProcess(...) === 'interactive'`;
- fd target matched case-insensitively against `/presence/<sid>.lock`;
- after a match, re-read the process and require equal `started` and `boot` (pid reuse);
- result distinguishes "found pid", "not found" and "cannot read /proc". session-end maps the last to "not found" (as today), deploy maps it to alive-unknown (as today).
Python `agy_live_pids` in `ccfzf` follows the same rules (interactive filter ported from `agy.matchProcess`, case-insensitive match, started/boot recheck); on unreadable /proc it keeps returning `{}`. Several pids on one lock: deterministic choice (builder's call; document it).

## Python table (`ccfzf`)

`AGENTS = {"claude": {...}, "codex": {...}, "agy": {...}, "unknown": {...}}`, `agent_rec(word)` → `AGENTS.get(word or "claude", AGENTS["unknown"])`. Every field in every record. Readers and parsers stay per agent (`codex_tail_facts`, `agy_transcript_facts`, rollout lookup); the table replaces literal comparisons and drives the merged pairs. Candidate fields (keep only those with a reader after the merges): `label`, `vendor`, `child_agent`, `bus_tool`, `new_flag`, `live_wait_env`, `id_lower`, `state_from_hooks`, `status_json`, `names_from_bus`, `dump_agent`, `shells`, `resume_by_name`, `resume_flags_guard`, `tree_agent_tag`, `facts_key`/`facts_v`, `heads_cache_key`.
Merges: `codex_heads_by_agent`/`agy_heads_by_agent`, `codex_spawn_agent`/`agy_spawn_agent`, `codex_rows_safe`/`agy_rows_safe`, `read_codex_members` with the inline members loop (`read_bus_members(bus, tools)`), the shared print/kiosk/exec tail of `--codex-new`/`--agy-new`/agy resume (`launch_in_dir`), the `*-target` bash↔python protocols stay two (planning decision: both are pinned by tests and differ in payload; only the shared launch tail merges). Generic helpers misnamed `codex_*` (`codex_member_alive`, `codex_bus_dir`, `CODEX_ID_RE`, `CODEX_CONTROL`) get generic names. `codex_sessions`/`agy_sessions` and `codex_target`/`agy_target` share only a skeleton: extract the skeleton only where it stays readable; builder's call.

## Bash table (`claude-wt-new`)

Inline block between `# --- agent table ---` and `# --- end agent table ---` (the script is executed, not sourced). One case-function per field; empty word means Claude; unknown word returns 1:
`agent_known`, `agent_efforts`, `agent_model_strict`, `agent_claude_side`, `agent_sandbox`, `agent_effort_suffix`, `agent_launch`, `agent_label`. The launch block switches on `agent_launch` with no else-is-codex. The embedded python `head_check` carries a small dict for label and "a X head opens only X children". Markers and `side <ext>` lines stay verbatim.

## Tests

- JS contract test: every `AGENTS` record has the same field set; `unknown` has every boolean false and every pointer null; keys minus `unknown` equal `Object.keys(ADAPTERS)`; `agents.mjs` imports nothing (static check of its source).
- Guard tests: JS — no `=== / !== 'claude'|'codex'|'agy'`, `case 'codex'`, `['codex','agy'].includes` outside `cli/lib/agents.mjs`, `cli/lib/bus/adapters/*`, and an explicit allow-list (file:pattern + reason) of wire sites (e.g. `source === 'codex-choices'`, `comm === 'agy'`, subcommand names). Python — same for `ccfzf` (`== "codex"`, `in ("codex", "agy")`) outside `AGENTS` and wire allow-list. Bash — `== codex|agy` outside the table block of `claude-wt-new`.
- Cross-language key test (pytest; PR2 JS↔python, PR3 adds bash): key sets equal; shared fields (`label`, wire values) equal; bash functions return 1 for `unknown` and a random word.
- Each gap commit has tests that fail before and pass after.

## Left to the builder

- Exact field names, file split, the form of local per-agent function maps.
- Which python skeleton merges stay readable (`*_sessions`, `*_target`).
- `stats summarize` for agy: skip vs own column (keep existing output shapes).
- Deterministic pick among several pids on one presence lock.
- Order of commits inside a PR, as long as refactor commits precede gap commits.
- Whether to also make `currentHead` a lazy import in `session-close` (the lazy bus import there is defeated by static imports since b046a71); not required.

# Agent table, PR 2 of 3 (`ccfzf`: embedded python and its bash) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the python inside `ccfzf` its own agent table, merge its codex/agy function pairs, fix gap C (python side), gap F and the agy detector rules, keep `--state` and dumps byte-compatible.

**Architecture:** `AGENTS` dict + `agent_rec(word)` near the top of the python block (after the path constants, ~line 345). Per-agent readers (`codex_tail_facts`, `agy_transcript_facts`, rollout lookup, `codex_sessions`, `agy_sessions`, `codex_target`, `agy_target`) stay separate; the table replaces literal comparisons and drives the merged pairs. A pytest checks the table against the JS table from PR 1.

**Tech Stack:** bash + embedded python3 (stdlib), pytest via `tests/harness.py` (`load()` execs the PYEOF block).

**Spec:** `docs/superpowers/specs/2026-12-19-agent-table-design.md`. Depends on PR 1 (`cli/lib/agents.mjs` exists).

## Global Constraints

- Branch: `refactor/agent-table-python`, created from the tip of `refactor/agent-table` after PR 1 (stacked PR). Worktree `~/projects/shell/ccfzf-agent-table`; never edit the live checkout.
- Python stdlib only; `.venv/bin/python` for tests. Comments and commits in Russian, conventional commits.
- `--state` / dump output byte-compatible except the two approved changes: `total` in the `--state`-written dump counts agy rows (gap F), and an unknown `vendor` is copied verbatim (never produced today). Picker strict fields: session `id, cwd, title` (str), `mtime` (number), `live` (bool), `kind` (str); root `sessions`, `generated`, `projects`, `snapshots`.
- FACTS_FILE keys/versions stay: envelope `"codex"` v2, `"agy"` v3, `codex-heads`, `agy-heads`, `codex-rollout:<sid>`. Env names stay (`CCFZF_CODEX_LIVE_WAIT`, `CCFZF_AGY_LIVE_WAIT`, `CCFZF_CODEX_SESSIONS_FILE`, `CCFZF_PROC_DIR`). Flags `--codex-new`, `--agy-new`, `--session <id> --kiosk`, internal modes `codex-target` / `agy-target` and their line protocols stay as they are (decision: the protocols are covered by tests; not unified).
- The project list path must stay fast (~0.05 s): no new reads on the picker path.
- Refactor tasks change tests only mechanically (renamed names). Baseline pytest 1395 (+ whatever PR 1 added), node unchanged.

## Review Focus

1. `--state` on a machine with live codex and agy sessions: JSON identical to before except `total` (gap F). Pin with a before/after comparison test in Task 3 using existing fixtures from `tests/test_state_mode.py` / `tests/test_dump_shape.py`.
2. `ccfzf --codex-new <dir>` on a machine with no marks and no sessions starts codex instead of exiting "no marks and no sessions found". Test in Task 5.
3. An agy process run as `agy -p …` (non-interactive) holding a presence lock does not make that conversation live. Test in Task 4.
4. A child record with `agent: "agy"` and a UUID `agentId` in `--tree-cost`: node `agent` is `"agy"`, not `"codex"`. Test in Task 6.
5. Picker poll with a row whose `vendor` is an unknown word (synthetic input to `dump_record`): row keeps `vendor` and the full agent projection. Test in Task 7.

---

### Task 1: AGENTS table in python and the cross-language test

**Files:**
- Modify: `ccfzf` (python block, after `STATUS_DIR = …` ~line 342)
- Create: `tests/test_agent_table.py`

**Interfaces:**
- Produces: `AGENTS` (dict, keys `"claude"`, `"codex"`, `"agy"`, `"unknown"`, every record the same keys), `KNOWN_AGENTS = ("claude", "codex", "agy")`, `agent_rec(word) -> dict` (`AGENTS.get(word or "claude", AGENTS["unknown"])`; for an unknown non-empty word return `dict(AGENTS["unknown"], word=word)`).
- Fields (claude / codex / agy / unknown):
  - `key`: "claude" / "codex" / "agy" / "unknown"
  - `label`: "Claude" / "Codex" / "agy" / None
  - `vendor`: None / "codex" / "agy" / None — value of row `vendor` (None = key omitted)
  - `bus_tool`: "claude" / "codex" / "agy" / None — bus member `tool`
  - `names_from_bus`: False / True / True / False
  - `agent_id_in_record`: False / True / True / False
  - `id_lower`: False / False / True / False
  - `heads_cache_key`: None / "codex-heads" / "agy-heads" / None
  - `dump_agent`: "context" / "full" / "full" / "full"
  - (`dump_agent` for unknown is "full" by decision: fail-safe projection, spec "Unknown agent".)
- [ ] **Step 1: Write failing tests** in `tests/test_agent_table.py`:
  - `test_records_same_fields` — all four records share one key set.
  - `test_unknown_no_capability` — booleans False, `label`/`vendor`/`bus_tool`/`heads_cache_key` None, `dump_agent == "full"`.
  - `test_agent_rec` — `agent_rec("")`, `agent_rec(None)` → claude; `agent_rec("gemini")["key"] == "unknown"` and `["word"] == "gemini"`.
  - `test_matches_js_table` — run `node --input-type=module -e "import('<abs path>/cli/lib/agents.mjs').then(m => console.log(JSON.stringify(Object.fromEntries(Object.entries(m.AGENTS).map(([k, v]) => [k, {label: v.label, wire: v.wire}])))))"`; assert key sets equal, and for every key `py.label == js.label` and `py.vendor == js.wire`.
- [ ] **Step 2: Run** `.venv/bin/python -m pytest tests/test_agent_table.py -q` — FAIL.
- [ ] **Step 3: Implement** the table.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `refactor(ccfzf): таблица агентов в python`.

### Task 2: Generic names for shared bus helpers

**Files:**
- Modify: `ccfzf` (python), tests that reference the old names (`tests/test_codex_sessions.py`, `tests/test_claude_wt_new.py` — grep for each old name)

**Interfaces (renames, bodies unchanged):**
- `CODEX_ID_RE` → `BUS_ID_RE`; `CODEX_CONTROL` → `CONTROL_RE`; `codex_bus_dir()` → `bus_dir()`; `codex_proc_started` → `proc_started`; `codex_member_alive` → `member_alive`; `codex_id(v)` → `bus_id(v)`.
- `read_codex_members(bus)` → `read_bus_members(bus, tools=("codex",))`: filter `rec.get("tool") in tools`; behavior for codex identical (keeps `movedTo` handling as today). The inline members loop in `live_other_vendor_names` (~3763-3791) stays a loop (it skips `movedTo` records and checks liveness inline, unlike `read_bus_members`); only its tool tuple becomes `tuple(k for k in KNOWN_AGENTS if AGENTS[k]["names_from_bus"])`.
- [ ] **Step 1: Rename** with exact-word replacement in `ccfzf` and tests; `grep -n "CODEX_ID_RE\|CODEX_CONTROL\|codex_bus_dir\|codex_proc_started\|codex_member_alive\|read_codex_members\|\bcodex_id(" ccfzf tests/*.py` returns nothing.
- [ ] **Step 2: Run** full pytest — same count, green.
- [ ] **Step 3: Commit** `refactor(ccfzf): общие помощники шины без приставки codex_`.

### Task 3: Merge the codex/agy pairs

**Files:**
- Modify: `ccfzf` python: `codex_heads_by_agent` (~3112) / `agy_heads_by_agent` (~3622), `codex_spawn_agent` (~3322) / `agy_spawn_agent` (~3650), `codex_rows_safe` (~3280) / `agy_rows_safe` (~3746), `dump_record` (~6283-6311), dump/state assembly (~7481, ~7751)
- Test: `tests/test_codex_sessions.py`, `tests/test_agy_sessions.py`, `tests/test_dump_shape.py`, `tests/test_state_mode.py`, new `tests/test_agent_state_stable.py`

**Interfaces:**
- `spawn_agent(kind, arg, children_dir)`: filter `rec.get("agent") == AGENTS[kind]["vendor"]`; id check `bus_id` for codex, lowercased UUID for agy, decided by `AGENTS[kind]["id_lower"]` (when true: lowercase file name, compare `sessionId` case-insensitively, validate with `UUID_RE` on the lowercased id). No aliases: update callers and tests to the new names (mechanical).
- `heads_by_agent(kind, children_dir, cache=None, facts=None, chains=None)`: codex path maps through `chains` (returns early when `chains` is falsy, as today); agy path maps sid → head directly. Cache key `AGENTS[kind]["heads_cache_key"]`.
- `rows_safe(fn, *args, **kw)` replaces both wrappers.
- `dump_record`: `rec = agent_rec(s.get("vendor"))`; `rec["key"] == "claude"` (vendor empty) → today's Claude projection; else copy `vendor` verbatim and use the full projection (`DUMP_CODEX_AGENT` with defaults). For codex/agy identical to today.
- Row assembly: `codex_rows + agy_rows` stays in this order (KNOWN_AGENTS order).
- [ ] **Step 1: Write** `tests/test_agent_state_stable.py`: build a world with one live codex and one live agy session (reuse fixtures/helpers from `tests/test_codex_sessions.py` and `tests/test_agy_sessions.py`), run `--state` and dump through the harness, and assert against a JSON snapshot captured from the current code (write the snapshot in this step, before refactoring; exclude volatile `generated`). Must pass now.
- [ ] **Step 2: Refactor** the pairs and `dump_record`.
- [ ] **Step 3: Run** full pytest — green, snapshot equal.
- [ ] **Step 4: Commit** `refactor(ccfzf): слить пары codex/agy в python`.

### Task 4: agy presence detector rules (decision 3a)

**Files:**
- Modify: `ccfzf` python `agy_live_pids` (~3491-3533), `AGY_LOCK_RE` (~3397)
- Test: `tests/test_agy_sessions.py` (or `tests/test_liveness.py`; follow where `agy_live_pids` is tested now — grep)

**Interfaces:**
- `agy_live_pids(proc_dir=None) -> dict[str, int]` (same signature). Same rules as JS `agyPresencePid` (PR 1 Task 8):
  - agy iff `comm == "agy"` or `basename(argv0) == "agy"`;
  - interactive only: port `agy.matchProcess` from `cli/lib/bus/adapters/agy.mjs` (read its body; copy the rule, with a comment pointing to it) — non-interactive (`agy -p`, subcommands) skipped;
  - lock path matched case-insensitively: `AGY_LOCK_RE = re.compile(r"/presence/([0-9a-f-]{36})\.lock$", re.I)`, captured id lowercased;
  - after a match re-read `/proc/<pid>/stat` start time (and boot id as `proc_started` does) and drop the pid if it changed;
  - several pids for one id → the smallest pid;
  - unreadable `proc_dir` → `{}` (as today).
- [ ] **Step 1: Write failing tests:** fake proc dir with interactive agy holding `presence/<UPPER-UUID>.lock` → `{lower-uuid: pid}`; `agy -p x` holding a lock → `{}`; two pids on one lock → smaller pid.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** full pytest — PASS.
- [ ] **Step 5: Commit** `fix(ccfzf): детектор agy - только интерактивный, без учёта регистра, сверка pid`.

### Task 5: Gap F — launch helper, `--codex-new` on an empty machine, dead variable, `total`

**Files:**
- Modify: `ccfzf` bash: `AGY_CMD` (line 96), `--agy-new` block (~266-292), codex-new block (~8213-8248), agy resume tail; python `--state` dump writer `total` (~7811); `README.md` (Configuration table, if `CCFZF_AGY_COMMAND` is listed); `docs/dumps.md` (note `total` counts every vendor row)
- Test: `tests/test_codex_session_open.py`, `tests/test_agy_session_open.py`, `tests/test_state_mode.py`

**Interfaces:**
- bash `launch_in_dir DIR CMD...`: the print / kiosk / exec tail shared by agy-new, agy resume and codex-new (move the identical lines; no behavior change for agy).
- `launch_in_dir DIR CMD` (bash function next to `kiosk_exit`, ~264): `print_mode` → `printf 'cd %q && %s\n' DIR CMD; exit 0`; `kiosk` → subshell `cd DIR && exec "$SHELL" -ic "$(in_dir DIR CMD)"`, then `kiosk_exit`; else `cd DIR; exec "$SHELL" -ic "$(in_dir DIR CMD)"`. This is exactly the tail repeated today in the `--agy-new` block (~274-291), the agy resume branch (~8140-8152) and the codex block (~8236-8248). The agy title export (`CCFZF_AGY_NAME`, OSC 0) stays in the agy blocks before the call.
- `--codex-new` moves next to `--agy-new` (before the session scan, `list_projects` and `dump_state`): `[[ -d $codex_new ]] || die-like message as today; codex_dir=$(cd "$codex_new" && pwd -P); launch_in_dir "$codex_dir" "$CLAUDE_WT_CMD agent codex"`. The command is built in bash today (no python needed). Like `--agy-new`, it no longer writes the dump first (decision: same as agy). The `--session` codex-target branch stays where it is and uses `launch_in_dir`.
- Delete `AGY_CMD="${CCFZF_AGY_COMMAND:-agy}"` and any README row for `CCFZF_AGY_COMMAND`.
- `--state` dump writer: `"total": len(files) + len(extra) + len(codex_rows) + len(agy_rows)` (match dump mode).
- [ ] **Step 1: Write failing tests:** `--codex-new <tmpdir>` with empty `HOME` fixtures and a stub `claude-wt` on PATH (see how `tests/test_codex_session_open.py` stubs it) prints/execs the codex command instead of "no marks and no sessions found"; `--state` dump `total` includes an agy row.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** full pytest — PASS.
- [ ] **Step 5: Commit** `fix(ccfzf): --codex-new на пустой машине, total с agy, лишняя CCFZF_AGY_COMMAND`.

### Task 6: Gap C (python) — tree-cost tags the child's real agent

**Files:**
- Modify: `ccfzf` python `child_edges` (~2170-2210), `tree_cost` (~2241-2295)
- Test: `tests/test_tree_cost.py`

**Interfaces:**
- Cache constraint: edges live in FACTS_FILE under `parent-ids` as 4-element lists `[sid, created, name, agent_id]`, shared with the previous ccfzf version, which unpacks exactly 4 items (`for kid, kid_created, kid_name, kid_agent in kids`, ~2303). Keep the key and 4 elements.
- Encoding of the 4th element: codex → bare thread id (as today); other kinds with `agent_id_in_record` → `"<kind>:<agentId>"` (agy: `"agy:<uuid>"`); none → `""`. Old ccfzf reading the new cache looks up a status file named `agy:<uuid>` (absent → same cost as today) and tags the node codex during the overlap only.
- Helper `edge_agent(v) -> (kind, cost_id)`: `""` → `("", "")`; contains `:` → `(prefix, "")` (cost is NOT looked up under the agy id: agy hooks write `costUsd: 0`, and `treeCostUsd` in `--state` must not change); else → `("codex", v)`.
- `tree_cost` and the `--state` sum (~2303) use `edge_agent`: `cost(sid, cost_id)`; `node["agent"] = kind` when kind. Unknown agent → `""` (no tag, many-record reader skips, spec 1a).
- Add to `tests/test_tree_cost.py`: `treeCostUsd` of a head with an agy child is identical before and after (status file for the agy agentId with `costUsd: 0` present).
- `cli/lib/tree-cost.mjs` (PR 1 Task 10) already treats `agent: 'agy'` as not-in-Loki; no JS change here.
- [ ] **Step 1: Write failing test:** children dir with an agy child (`agent: "agy"`, UUID `agentId`) → `--tree-cost` node has `"agent": "agy"`; codex child still `"codex"`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** full pytest and `node --test tests/cli/stats-cost.test.mjs` — PASS.
- [ ] **Step 5: Commit** `fix(ccfzf): tree-cost помечает agy-ребёнка как agy`.

### Task 7: Unknown vendor and the python guard test

**Files:**
- Modify: `ccfzf` python (remaining literal comparisons)
- Create: `tests/test_agent_guard.py`

**Interfaces:**
- Guard: in the python block (from `harness.block()`), flag lines (not starting with `#`) matching `==\s*["'](claude|codex|agy)["']`, `!=\s*["'](claude|codex|agy)["']`, `in\s*\(\s*["'](codex|agy)["']\s*,\s*["'](codex|agy)["']\s*\)`, `not in\s*\(\s*["'](codex|agy)` outside the `AGENTS = {` … `}` definition. Allow-list `(pattern, why)` for wire values: process names (`comm == "agy"`, `bin_name == "codex"`), progress/state `source` values, FACTS_FILE envelope keys, mode names `"codex-target"`/`"agy-target"`. Stale allow-list entries fail the test.
- Fix every other hit through `AGENTS` / `agent_rec` with identical behavior; `dump_record` unknown vendor behavior is Task 3's.
- [ ] **Step 1: Write the guard test and a `dump_record` unknown-vendor test** (Review Focus 5: `dump_record({"vendor": "gemini", …})` keeps `vendor: "gemini"` and the full agent keys). Run — guard lists hits.
- [ ] **Step 2: Fix hits.** **Step 3: Run** full pytest and node suite — PASS.
- [ ] **Step 4: Commit** `test(ccfzf): сторож литералов агентов в python`.

### Finish

- [ ] Full pytest and node suites green; counts ≥ before the PR.
- [ ] `git push` the branch (no PR; head opens it).

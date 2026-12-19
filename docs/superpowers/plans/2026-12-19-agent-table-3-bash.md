# Agent table, PR 3 of 3 (`claude-wt-new`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the `$agent == codex|agy` branches in `claude-wt-new` with an inline table of case-functions, remove the else-is-codex launch fallthrough, and add bash to the cross-language table test.

**Architecture:** One block of small bash functions between `# --- agent table ---` and `# --- end agent table ---`, placed right after the helper functions and before side-file parsing. Empty word = Claude; an unknown word makes every function return 1. The embedded python `head_check` gets a 2-entry dict. Literal side-file lines and version markers stay where `session-spawn.mjs` finds them.

**Tech Stack:** bash, embedded python3, pytest (`tests/test_claude_wt_new.py`), node (`tests/cli/session-spawn.test.mjs` reads the wrapper text).

**Spec:** `docs/superpowers/specs/2026-12-19-agent-table-design.md`. Depends on PR 1 (JS table) and PR 2 (`tests/test_agent_table.py`).

## Global Constraints

- Worktree `~/projects/shell/ccfzf-agent-table`, branch `refactor/agent-table-bash` from the tip of `refactor/agent-table-python` (stacked PR); never edit the live checkout. Comments in `claude-wt-new` are English (existing style of the file), commits in Russian, conventional.
- `claude-wt-new` is executed, never sourced; the table is inline.
- Must stay verbatim and findable by `cli/lib/commands/session-spawn.mjs`: the line `# CCFZF_CODEX_SANDBOX_V1` alone on its line (regex `^[ \t]*#[ \t]*CCFZF_CODEX_SANDBOX_V1[ \t]*\r?$`); the strings `CCFZF_CODEX_MODEL_EFFORT_V1` and `CCFZF_AGY_MODEL_EFFORT_V1`; the `side agent`, `side sandbox`, `side model`, `side effort` calls (`readsSide`).
- Behavior for claude, codex and agy children unchanged (same argv, same refusals and exit codes); only an unknown word changes: refused before launch (it already is at the `.agent` check — keep that, and make the launch block unable to fall into codex).
- Baseline: pytest and node counts after PR 2; both suites green after each task.

## Review Focus

1. A `.agent` file with `codex` and a `.sandbox` file → same codex command line as before (sandbox branch untouched). Existing tests; must stay green.
2. A `.agent` file with `agy` plus `.model gemini-4-neon-high` and `.effort low` → refused "conflicts" exactly as today. Existing test or add in Task 2.
3. A `.effort` of `ultra` for agy → refused (codex-only word). Add in Task 2 if missing.
4. A Claude child (no `.agent`) with a `.model opus[1m]` → still accepted (lenient Claude rule). Existing test.
5. Running `session spawn --agent codex --model x` against this wrapper still passes the wrapper-capability check (markers found). Node test `session-spawn.test.mjs`.

---

### Task 1: The table block

**Files:**
- Modify: `claude-wt-new` (insert block before the side-file parsing, ~line 210)
- Test: `tests/test_claude_wt_new.py` (new tests at the end)

**Interfaces:**
- Functions (argument: the agent word; empty = Claude; unknown → `return 1` with no output):
  - `agent_known W` — 0 for `''|claude|codex|agy`.
  - `agent_label W` — prints `Claude` / `Codex` / `agy`.
  - `agent_efforts W` — prints space-separated: `low medium high xhigh max` / `none minimal low medium high xhigh max ultra` / `none low medium high xhigh max` (same lists as `AGENTS[*].efforts` in `cli/lib/agents.mjs`).
  - `agent_model_strict W` — 0 for `codex|agy`, 1 otherwise (Claude uses the lenient rule).
  - `agent_claude_side W` — 0 for `''|claude`.
  - `agent_sandbox W` — 0 for `codex`.
  - `agent_effort_suffix W` — 0 for `agy`.
  - `agent_launch W` — prints `codex` / `agy`; returns 1 for `''|claude` and unknown.
- [ ] **Step 1: Write failing test** `test_agent_table_block`: extract the text between `# --- agent table ---` and `# --- end agent table ---` from `claude-wt-new`, run `bash -c "<block>; <calls>"` for words `'' claude codex agy gemini` and every function; assert outputs/exit codes above (gemini: exit 1, empty output, for every function).
- [ ] **Step 2: Run** `.venv/bin/python -m pytest tests/test_claude_wt_new.py -q -k agent_table` — FAIL.
- [ ] **Step 3: Implement** the block.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `refactor(claude-wt-new): таблица агентов case-функциями`.

### Task 2: Side-file checks and the launch read the table

**Files:**
- Modify: `claude-wt-new` lines ~228-238 (`.agent` and Claude side files), ~240-252 (sandbox), ~273-292 (model), ~293-305 (effort), ~306-310 (model/effort suffix), ~506-547 (launch), embedded python `head_check` ~383-400
- Test: `tests/test_claude_wt_new.py`

**Interfaces:**
- `.agent`: `agent_known "$line" && [[ -n $line && $line != claude ]] && agent=$line || die "bad agent in $f: '$line'"` — same die text. (`claude` in `.agent` stays refused, as today.)
- Claude side files loop: run it when `! agent_claude_side "$agent"`.
- Sandbox: `agent_sandbox "$agent" || die "sandbox file requires a Codex child: $f"` — keep `# CCFZF_CODEX_SANDBOX_V1` comment line and `if side sandbox; then` as they are.
- Model: `if agent_model_strict "$agent"; then …strict… else …lenient… fi`; the Claude-alias die text keeps `bad $agent model in $f: Claude alias '$line'`.
- Effort: whole-word match, not a substring: `ok=; for w in $(agent_efforts "$agent"); do [[ $line == "$w" ]] && ok=1; done; [[ -n $ok ]] || die "bad effort in $f: '$line'"` — so `low medium` or ` low` stays refused, as with today's `case`. Accepted words per agent identical to today. Add a test: `.effort` containing `low medium` → refused (exit 2).
- Suffix: `if agent_effort_suffix "$agent" && [[ -n $model && -n $effort ]]; then …` (same regex and die text).
- Launch: `case $(agent_launch "$agent") in agy) …agy branch… ;; codex) …codex branch… ;; *) die "bad agent: '$agent'" ;; esac` inside the existing `if [[ -n $agent ]]` (without the `*)` branch `cmd` would keep the Claude command set at ~488); the `CCFZF_CODEX_MODEL_EFFORT_V1` and `CCFZF_AGY_MODEL_EFFORT_V1` comments stay in their branches. No `else` falls into codex.
- `head_check` python: `LABELS = {"codex": "Codex", "agy": "agy"}`; `tool = rec.get("tool")`; `if tool in LABELS:` … `label = LABELS[tool]` (same texts). Allow-list this dict in the guard (Task 3).
- [ ] **Step 1: Add tests** for Review Focus 2 and 3 if not present (run once against current code: must pass now).
- [ ] **Step 2: Refactor.**
- [ ] **Step 3: Run** full pytest and `node --test tests/cli/session-spawn.test.mjs` — green, counts unchanged + new tests.
- [ ] **Step 4: Commit** `refactor(claude-wt-new): проверки спутников и запуск по таблице агентов`.

### Task 3: Bash guard and cross-language check; docs in the header

**Files:**
- Modify: `tests/test_agent_table.py` (from PR 2), `claude-wt-new` header comments (~22-23, ~72-77, ~102-127)
- Create: `tests/test_claude_wt_new_guard.py` (or add to `tests/test_agent_guard.py`)

**Interfaces:**
- Guard: in `claude-wt-new` outside the table block, no line (ignoring comments) matches `\$agent\s*==\s*(codex|agy|claude)` or `case \$agent in`; the python `head_check` may contain only the `LABELS` dict with these literals.
- Cross-language: `test_bash_matches_js` — for each JS key, `agent_label` equals `AGENTS[k].label` (claude → `Claude`), and `agent_efforts` (split) equals `AGENTS[k].efforts`; `unknown` and `gemini` → exit 1 everywhere.
- Header docs: the `.agent` comment says `codex` or `agy`; the effort comment lists the agy words (`none` plus the Claude words) next to the codex ones; the top comment mentions agy marks next to Codex.
- [ ] **Step 1: Write tests** — run, expect PASS for cross-language (table matches) and PASS for guard after Task 2; if any hit remains, fix it through the table.
- [ ] **Step 2: Update header comments.**
- [ ] **Step 3: Run** full pytest and node suites — green.
- [ ] **Step 4: Commit** `test(claude-wt-new): сторож литералов и сверка таблицы с JS`.

### Finish

- [ ] Full suites green; counts ≥ before.
- [ ] `git push` the branch (no PR; head opens it).

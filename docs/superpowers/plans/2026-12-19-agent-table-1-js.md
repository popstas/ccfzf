# Agent table, PR 1 of 3 (JS `cli/`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the claude/codex/agy branches in `cli/` with one data table `cli/lib/agents.mjs`, merge the duplicated codex/agy pairs, and fix gaps A, B, C (JS side), D, E, the unknown-agent refusal and the codex intro line.

**Architecture:** `agents.mjs` is plain data (no imports) keyed `claude`, `codex`, `agy`, `unknown`, plus pure helpers `agentOf(word)`, `busKinds()`, `perAgent(map, need)` and (Task 7) `agentOfEnv(env)`. Bus behavior stays in `cli/lib/bus/adapters/*` (`ADAPTERS`); readers pick the adapter by the same key. Refactor tasks (1–6) keep behavior bit-for-bit; behavior changes are tasks 7–13, one commit each.

**Tech Stack:** Node ≥ 20, `node:` modules only, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-19-agent-table-design.md` (read it first: Constraints, Non-goals and the field list are binding).

## Global Constraints

- Work in worktree `~/projects/shell/ccfzf-agent-table`, branch `refactor/agent-table` (PR 1; it already holds the spec and the three plans). PR 2 branches `refactor/agent-table-python` from the tip of PR 1, PR 3 branches `refactor/agent-table-bash` from the tip of PR 2 (stacked). Never edit `~/projects/shell/ccfzf` (live checkout).
- No dependencies, no `package.json`; only `node:` imports. Comments and commit messages in Russian, conventional commits (`refactor(cli): …`, `fix(deploy): …`), each ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` (or the executor's model line).
- `cli/lib/agents.mjs` imports nothing. Nothing it would import may pull `cli/lib/bus/**` (msg-hook fast path and `session-close` rely on it).
- Wire unchanged: children `agent`, head mark `tool`, bus member `tool`, deploy claim `agent`, `spawn-models.jsonl` `role`, state.json `source` (`'codex'`, `'codex-choices'`, `'agy'`), `vendor` in `--state`, all JSON output keys of every command.
- Refusal texts stay byte-identical (tests compare them): e.g. `conflicting Codex and Antigravity session identities`, `current Codex thread is not a live bus member`, `current Antigravity session is not a live bus member`, `expected yourself or a live agy child`, `expected yourself or a live Codex child`, `Codex bus renames are immediate`, `agy bus renames are immediate`. Keep them in local text maps keyed by agent, not built from `label`.
- Every per-agent map outside `agents.mjs` (functions or texts keyed `codex:`/`agy:`/`claude:`) is declared as `const X = perAgent({ … }, need)`; `perAgent` throws at module load when a key of `KINDS` passing `need(record)` is missing. Task 6 guards this.
- Markers `CCFZF_CODEX_MODEL_EFFORT_V1`, `CCFZF_AGY_MODEL_EFFORT_V1`, `CCFZF_CODEX_SANDBOX_V1` stay as literal strings (they become table values / stay in session-spawn).
- Empty or absent agent word means Claude. A non-empty unknown word maps to `unknown`.
- Unknown-agent scope (spec, Stas `1a`): commands acting on one session refuse naming the word; readers walking many records skip or mark that record and go on.
- Baseline: `node --test 'tests/cli/**/*.test.mjs'` 2215 pass; `.venv/bin/python -m pytest -n auto --dist loadfile tests` 1395 pass. After every task: node suite green, count ≥ before; run pytest at least after tasks 6 and 13.
- Refactor tasks may update tests only mechanically (import paths, renamed functions). They do not change asserted values.

## Review Focus

1. A Claude session opened from an agy shell (both `CLAUDE_CODE_SESSION_ID` and `ANTIGRAVITY_CONVERSATION_ID` set): `tree`, `session find`, `session rename` keep working as today (agy precedence, no failure); only `currentHead` paths fail. Test in Task 2.
2. A children record with `agent: 'gemini'` among good ones: `deploy` descendants, window-layout, `stats`, `spend`, `tree-cost` still answer for the others. Test in Task 7.
3. A deploy claim by a live agy whose id arrives uppercase (`ANTIGRAVITY_CONVERSATION_ID` in caps) or whose claim has no `agent`: never judged dead while the agy process holds its presence lock. Test in Task 8.
4. `msg hook agy` with no bus dir still prints `{}` and exits 0 without loading bus modules. Test in Task 5.
5. Spawning `--agent codex --model sonnet` still refuses with the Claude-alias message mentioning `Codex`. Test exists; Task 3 must keep it green.

---

### Task 1: The table and its contract test

**Files:**
- Create: `cli/lib/agents.mjs`
- Test: `tests/cli/agents.test.mjs`

**Interfaces:**
- Produces: `export const AGENTS` (frozen object, keys `claude`, `codex`, `agy`, `unknown`), `export function agentOf(word: string|undefined|null): Record` (empty/absent → `AGENTS.claude`; known key → record; other non-empty string → `{ ...AGENTS.unknown, word }`), `export const KINDS = ['claude','codex','agy']` (known keys, table order), `export const busKinds = () => KINDS.filter(k => AGENTS[k].liveFrom === 'bus')`. Also `export function perAgent(map, need = () => true)`: for each `k` of `KINDS` with `need(AGENTS[k])` and `!(k in map)` → `throw new Error(`per-agent map lacks ${k}`)`; returns `map`.
- Record fields (exact names, every record has all; `unknown`: booleans false, everything else null except `key: 'unknown'`):
  - `key`: 'claude' | 'codex' | 'agy' | 'unknown'
  - `label`: 'Claude' | 'Codex' | 'agy' | null
  - `envId`: 'CLAUDE_CODE_SESSION_ID' | 'CODEX_THREAD_ID' | 'ANTIGRAVITY_CONVERSATION_ID' | null
  - `wire`: null | 'codex' | 'agy' | null
  - `liveFrom`: 'claude-agents' | 'bus' | 'bus' | null
  - `agentIdInRecord`: false | true | true | false
  - `spawnable`: false | true | true | false
  - `modelPattern`: `/^[a-z0-9][a-z0-9.[\]-]{0,60}$/` | `/^[a-z0-9][a-z0-9._-]{0,60}$/` | same as codex | null
  - `refusesClaudeAliases`: false | true | true | false
  - `efforts`: `['low','medium','high','xhigh','max']` | `['none','minimal','low','medium','high','xhigh','max','ultra']` | `['none','low','medium','high','xhigh','max']` | null
  - `modelEffortSuffix`: null | null | `/-(none|low|medium|high|xhigh|max)$/` | null
  - `wrapperModelEffortMark`: null | 'CCFZF_CODEX_MODEL_EFFORT_V1' | 'CCFZF_AGY_MODEL_EFFORT_V1' | null
  - `sandbox`: false | true | false | false
  - `folderTrust`: false | true | false | false
  - `busyFrom`: 'claude-agents' | 'state+rollout' | 'state' | null
  - `endSignal`: 'SIGINT' | 'SIGTERM' | 'SIGTERM' | null
  - `presenceLock`: false | false | true | false
  - `followsMovedTo`: false | true | false | false
  - `waitClearedByHook`: true | false | true | false
  - `questionMidTurn`: false | false | true | false
  - `costInLoki`: true | false | false | false
  - `hookQuietStdout`: '' | '' | '{}' | null (readers treat null as '')

- [ ] **Step 1: Write the failing tests** in `tests/cli/agents.test.mjs`:
  - `every record has the same field set` — `Object.keys(AGENTS[k]).sort()` equal for all four keys.
  - `unknown has no capability` — every boolean field false, every other field null except `key === 'unknown'`.
  - `known keys equal ADAPTERS keys` — `KINDS` deep-equals `Object.keys(ADAPTERS)` (import from `../../cli/lib/bus/adapters/index.mjs`).
  - `agentOf` — `agentOf('')`, `agentOf(undefined)`, `agentOf(null)` are `AGENTS.claude`; `agentOf('agy')` is `AGENTS.agy`; `agentOf('gemini')` has `key === 'unknown'` and `word === 'gemini'`.
  - `agents.mjs imports nothing` — source text of `cli/lib/agents.mjs` has no `import ` statement (regex `/^\s*import\s/m`).
  - `values pinned` — `AGENTS.codex.efforts` equals the codex list above; `AGENTS.agy.wrapperModelEffortMark === 'CCFZF_AGY_MODEL_EFFORT_V1'`; `AGENTS.claude.endSignal === 'SIGINT'`.
  - `perAgent` — `perAgent({ codex: 1 }, r => r.liveFrom === 'bus')` throws (agy missing); `perAgent({ codex: 1, agy: 2 }, r => r.liveFrom === 'bus')` returns the map.
- [ ] **Step 2: Run** `node --test tests/cli/agents.test.mjs` — expect FAIL (module not found).
- [ ] **Step 3: Implement** `cli/lib/agents.mjs` with the values above; freeze records (`Object.freeze`).
- [ ] **Step 4: Run** `node --test tests/cli/agents.test.mjs` — PASS.
- [ ] **Step 5: Commit** `refactor(cli): таблица агентов cli/lib/agents.mjs`.

### Task 2: Caller detection and bus session list

**Files:**
- Modify: `cli/lib/codex-sessions.mjs`, `cli/lib/agy-sessions.mjs`, `cli/lib/current-head.mjs`, `cli/lib/commands/tree.mjs:30`, `cli/lib/bot/peer.mjs:12`, every other importer of `codexSessions`/`agySessions` (grep). `inCodex`/`inAgy` callers keep calling them.
- Create: `cli/lib/bus-sessions.mjs`
- Test: `tests/cli/agents.test.mjs`, existing suites.

**Interfaces:**
- `agentOfEnv` is NOT added here (no reader in a refactor task); Task 7 adds it.
- Produces: `busSessions(p, env, kind: 'codex'|'agy'): Session[]` in `cli/lib/bus-sessions.mjs` — the body of today's `codexSessions` with `kind` instead of the literal (`kind` in the row). `codexSessions = (p, env) => busSessions(p, env, 'codex')` and `agySessions` stay exported as one-line wrappers (title functions in `agy-sessions.mjs` stay there). `inCodex = env => Boolean(env[AGENTS.codex.envId] || env.CLAUDE_WT_AGENT === AGENTS.codex.key)`, `inAgy` likewise with `AGENTS.agy` (same truth table as today: both can be true at once).
- Produces: `currentHead(env)` unchanged signature and outputs; internally one bus branch: detect `isCodex`/`isAgy` with `inCodex`/`inAgy`, fail on both (same text), then for the chosen kind read `raw = env[AGENTS[kind].envId]` and normalize with `ID_CASE = perAgent({ codex: (s) => s, agy: (s) => s.toLowerCase() }, (r) => r.liveFrom === 'bus')` (explicit read, not the adapter's `session()`); texts from `HEAD_TEXTS = perAgent({ codex: { missing: 'CODEX_THREAD_ID missing', notLive: 'current Codex thread is not a live bus member', noName: 'Codex bus member has no name or cwd', conflict: 'conflicting Codex and Claude session identities' }, agy: { missing: 'ANTIGRAVITY_CONVERSATION_ID missing', notLive: 'current Antigravity session is not a live bus member', noName: 'Antigravity bus member has no name or cwd', conflict: 'conflicting Antigravity and Claude session identities' } }, (r) => r.liveFrom === 'bus')` — copy each text from today's code and check byte equality.

- [ ] **Step 1: Write tests that pass now** (Review Focus 1): in `tests/cli/tree.test.mjs` (or the suite covering `tree`), a Claude session env plus `ANTIGRAVITY_CONVERSATION_ID` keeps today's `tree` output; in `tests/cli/session-find.test.mjs`, the same mixed env keeps today's `session find --list` source. Run them against current code — PASS.
- [ ] **Step 2: Note** the full node suite count.
- [ ] **Step 3: Implement** `bus-sessions.mjs`, wrappers, `inCodex`/`inAgy` via the table, `currentHead` merge; replace `tree.mjs:30` inline predicate with `inAgy`; `bot/peer.mjs` concatenation becomes `busKinds().flatMap(k => busSessions(p, env, k))` (KINDS order claude, codex, agy → codex rows then agy rows, as today).
- [ ] **Step 4: Run** full node suite — 2215+ pass, no other test changed except mechanical imports.
- [ ] **Step 5: Commit** `refactor(cli): busSessions и currentHead вместо пар codex/agy`.

### Task 3: session-spawn and `claude-wt agent` read the table

**Files:**
- Modify: `cli/lib/commands/session-spawn.mjs:76-94,266,296-336,433-444,633,680,723-725,783`, `cli/lib/commands/agent.mjs:77-160`
- Test: `tests/cli/session-spawn.test.mjs`, `tests/cli/agent-agy.test.mjs`, `tests/cli/msg-codex.test.mjs` (existing)

**Interfaces:**
- Consumes: `AGENTS`, `agentOf`, `KINDS` (Task 1).
- Produces: no new exports. `AGENTS` const in session-spawn (`['codex','agy']`) becomes `KINDS.filter(k => AGENTS[k].spawnable)`; `MODEL`, `EFFORTS`, `AGY_*`, `CODEX_MODEL`, `CODEX_EFFORTS` constants are deleted and read from the record (`modelPattern`, `efforts`, `modelEffortSuffix`, `refusesClaudeAliases`, `sandbox`, `wrapperModelEffortMark`, `folderTrust`, `label`). `CODEX_SANDBOXES` stays local (single reader, codex-only values).
- `intro` selection: `INTROS = perAgent({ claude: intro, codex: codexIntro, agy: agyIntro }, (r) => r.key === 'claude' || r.spawnable)` (no export needed: `perAgent` throws at import if one is missing).
- The two wrapper-mark checks (433-444) become one loop over the record of `side.agent`; error texts stay byte-identical (`this claude-wt-new does not support Codex model and effort` / `… agy model and effort`, built from `label`, which gives exactly these strings).
- `agent.mjs`: dispatch `if (!AGENTS[tool]?.spawnable) refused('unknown agent tool: ${tool} (only codex, agy)')` (same text); keep two launch builders (`runAgy`, codex) — merge only the shared prelude (resume id lookup and its error, default name = the key, refusal text) into one function `prelude(tool, flags, env)`; argv, env cleaning and prompt rules stay per agent.

- [ ] **Step 1: Run** `node --test tests/cli/session-spawn.test.mjs tests/cli/agent-agy.test.mjs` — record pass counts (baseline for the task).
- [ ] **Step 2: Refactor** as above.
- [ ] **Step 3: Run** the same files — identical pass counts, zero test edits.
- [ ] **Step 4: Commit** `refactor(spawn): проверки модели, effort и sandbox из таблицы агентов`.

### Task 4: session-end, lineage, wait, waiting, held, head-mark, window-layout read the table

**Files:**
- Modify: `cli/lib/commands/session-end.mjs:77-93,226,233,278`, `cli/lib/lineage.mjs:34-35`, `cli/lib/commands/wait.mjs:32`, `cli/lib/codex-lineage.mjs:5`, `cli/lib/commands/waiting.mjs:33,283`, `cli/lib/bot/held.mjs:28`, `cli/lib/commands/head-mark.mjs:19-29`, `cli/lib/commands/window-layout.mjs:25`, `cli/lib/commands/bot.mjs:77,82`, `cli/lib/act.mjs:26`
- Test: existing suites (`session-end`, `lineage`, `wait`, `waiting`, `bot-held`, `head-mark`, `window-layout`)

**Interfaces:**
- Consumes: `AGENTS`, `agentOf`, `busSessions`.
- Changes (behavior identical):
  - `lineage.mjs`: delete `codexAgentId` (no callers; confirm with grep in `cli/` and `tests/`); `vendorAgentId = c => agentOf(c?.agent).agentIdInRecord && typeof c.agentId === 'string' && UUID.test(c.agentId) ? c.agentId : null`.
  - `wait.mjs:32`: `agentOf(child.agent).followsMovedTo ? currentId(child.agentId) : child.agentId`.
  - `codex-lineage.mjs`: keep name `codexThreadIds(bus, members)`; filter `m => AGENTS[m.tool]?.followsMovedTo`.
  - `waiting.mjs:283`: condition `state.sessions?.some(s => AGENTS[s.vendor]?.followsMovedTo)`; `:33` hint: `AGENTS[vendor]?.waitClearedByHook === false` → `CODEX_DECLARED_HINTS` (claude: vendor undefined → `AGENTS[undefined]` undefined → DECLARED_HINTS; agy true → DECLARED_HINTS; an unknown vendor → DECLARED_HINTS, as today). In refactor tasks look records up with `AGENTS[x]?.field` (an unknown word gives `undefined`, like today's failed comparison); `agentOf(x)` only where `x` empty must mean Claude and the result for unknown is false/null anyway (lineage, wait).
  - `held.mjs:28`: `AGENTS[rec.tool]?.questionMidTurn && state.state === 'question'`.
  - `session-end.mjs`: member branch `AGENTS[member.tool]?.liveFrom === 'bus'`; `findAgyPidInProc` fallback gated on the record `presenceLock` of agy (still only agy); extra busy probe `target.tool`'s `busyFrom === 'state+rollout'`; signal from `endSignal`.
  - `head-mark.mjs`: own child record lookup by `AGENTS[reg.tool]?.liveFrom === 'bus'` → `busSessions(p, env, reg.tool)`; `tool` written when `AGENTS[reg.tool]?.wire`.
  - `bot.mjs`, `act.mjs`: read `liveFrom` instead of literals/truthiness where they decide on kind.
- [ ] **Step 1: Run** the listed suites — record counts.
- [ ] **Step 2: Refactor.**
- [ ] **Step 3: Run** the listed suites, then the full node suite — identical counts.
- [ ] **Step 4: Commit** `refactor(cli): развилки по агенту в end/wait/waiting/lineage читают таблицу`.

### Task 5: msg hook quiet output and session-rename merge

**Files:**
- Modify: `cli/lib/commands/msg.mjs:320-343`, `cli/lib/commands/msg-hook.mjs:45-46`, `cli/lib/commands/session-rename.mjs:36-85`
- Test: `tests/cli/msg-hook-claude.test.mjs`, `tests/cli/msg.test.mjs`, `tests/cli/session-rename.test.mjs`

**Interfaces:**
- `msg-hook.mjs` may import `cli/lib/agents.mjs` (no bus imports). Quiet text = `(rest.length === 1 ? AGENTS[rest[0]]?.hookQuietStdout : null) ?? ''` — `{}` only for exactly `agy`, `''` otherwise, as today. Same in `msg.mjs:321,343`.
- `session-rename`: the agy and codex branches become one `renameBus(kind, …)` using `RENAME = perAgent({ codex: { persist: (env, bus, id, to) => renameCodexSession(bus, id, to), title: (member, to) => updateCodexTitle(member, to), notChild: 'expected yourself or a live Codex child' }, agy: { persist: (env, bus, id, to) => persistAgyTitle(env, id, to), title: (member, to, bus) => updateAgyTitle(member, to, { bus }), notChild: 'expected yourself or a live agy child' } }, (r) => r.liveFrom === 'bus')` and `CANCEL_REFUSED = perAgent({ codex: 'Codex bus renames are immediate', agy: 'agy bus renames are immediate' }, (r) => r.liveFrom === 'bus')`. Output object identical.
- [ ] **Step 1: Write test** (Review Focus 4) in `tests/cli/msg-hook-claude.test.mjs` or a sibling: `msg hook agy` with `CCFZF_BUS_DIR` pointing to a missing dir prints `{}`, exit 0. Must pass before and after.
- [ ] **Step 2: Refactor.**
- [ ] **Step 3: Run** the three suites and the full node suite — green, counts ≥ before.
- [ ] **Step 4: Commit** `refactor(cli): тихий ответ хука и переименование codex/agy через таблицу`.

### Task 6: Guard test for agent literals (JS)

**Files:**
- Create: `tests/cli/agents-guard.test.mjs`

**Interfaces:**
- Scans every `cli/**/*.mjs` except `cli/lib/agents.mjs` and `cli/lib/bus/adapters/**`. Flags, per line (ignoring `//` comment lines):
  - `/[!=]==?\s*['"](claude|codex|agy)['"]/` and `/['"](claude|codex|agy)['"]\s*[!=]==?/`
  - `/case\s+['"](claude|codex|agy)['"]/`
  - `/\[\s*['"](codex|agy)['"]\s*,\s*['"](codex|agy)['"]\s*\]\.includes/`
- Per-agent maps: every line matching `/^\s*(claude|codex|agy)\s*:/` must sit inside an object whose opening line (nearest preceding line ending with `{` or `({`, scanning upward) contains `perAgent(`. `cli/lib/agents.mjs` is exempt.
- Allow-list: an array of `{ file, pattern, why }` inside the test; a flagged line passes only if its file matches and the line matches `pattern`. Expected entries (wire values, not agent branching): `session-end.mjs` `source === 'agy'` / `'codex' || … 'codex-choices'` (state.json source), `comm === 'agy'` process-name checks (until Task 8 merges them), `stats.mjs`/`spend.mjs` role literals that Task 10 removes (list them now, delete entries in Task 10), `claude-wt.mjs` subcommand `'stats codex'`, binaries `CODEX_BIN || 'codex'`, `CLAUDE_BIN || 'claude'`, `deploy.mjs` constants `CODEX`/`AGY` (claim `agent` values). Each entry has a one-line `why`. The test also fails on an allow-list entry that matches no line (stale entry).
- [ ] **Step 1: Write the test** and run it: it lists remaining violations.
- [ ] **Step 2: Fix each violation** by reading the table (same behavior), or add an allow-list entry only for wire values. If a violation is a gap fixed in Tasks 7–12, allow-list it with `why: 'removed in Task N'`.
- [ ] **Step 3: Run** full node suite and pytest — green.
- [ ] **Step 4: Commit** `test(cli): сторож литералов агентов вне таблицы`.

### Task 7: Unknown agent word is refused or skipped (behavior change, spec "Unknown agent")

**Files:**
- Modify: `cli/lib/commands/session-close.mjs:66-67`, `cli/lib/commands/session-end.mjs:77-93`, `cli/lib/current-head.mjs`, `cli/lib/lineage.mjs`, `cli/lib/commands/window-layout.mjs`, `cli/lib/spend.mjs`, `cli/lib/tree-cost.mjs`, `cli/lib/stats.mjs:summarize`, `cli/lib/commands/waiting.mjs`
- Test: `tests/cli/agents-unknown.test.mjs` (new)

**Interfaces:**
- Produces: `agentOfEnv(env): Record|null` in `agents.mjs` — `env.CLAUDE_WT_AGENT` non-empty → `agentOf(it)` (unknown word → unknown record); else agy if `env[AGENTS.agy.envId]`, else codex if `env[AGENTS.codex.envId]`, else claude if `env.CLAUDE_CODE_SESSION_ID`, else `null`. Only reader: `currentHead` (before its own detection): `agentOfEnv(env)?.key === 'unknown'` → `fail('unknown agent: <word>')`. Tests in `tests/cli/agents.test.mjs`: `{CLAUDE_WT_AGENT:'gemini', CLAUDE_CODE_SESSION_ID:'x'}` → unknown with word; `{ANTIGRAVITY_CONVERSATION_ID:'x'}` → agy; `{CODEX_THREAD_ID:'x'}` → codex; `{CLAUDE_CODE_SESSION_ID:'x'}` → claude; `{}` → null.
- One-session commands refuse with `unknown agent: <word>` in `error`/`why` (exit code as the command's other refusals):
  - `session close <id>` whose children record has `agent: 'gemini'` → `{ closed: false, why: 'unknown agent: gemini' }`, side files kept.
  - `session end` of a bus member with `tool: 'gemini'` → refuse, no /proc agy scan.
  - `currentHead` with `CLAUDE_WT_AGENT=gemini` → `fail('unknown agent: gemini')` (other commands with a live `CLAUDE_CODE_SESSION_ID` keep working — they do not call `agentOfEnv` for a decision).
- Many-record readers skip or mark:
  - `lineage.descendants` / `vendorAgentId`: record with unknown agent contributes its `sessionId` edge as today but no `agentId` edge (unknown `agentIdInRecord` is false) — i.e. treated like a record without agentId, never throws.
  - `stats summarize`: row whose `role` is a non-empty word that is neither `coord`, `executor`, nor a known key → count in new field `s.unknownAgent` and `continue` (not an executor). Do not touch `s.unknown` (outcome).
  - `spend` / `tree-cost`: node with unknown agent → `counted: false`, `reason: 'unknown:<word>'`, `open: null`.
  - `waiting` hint for unknown vendor → generic `DECLARED_HINTS`.
- [ ] **Step 1: Write failing tests** for each bullet above (Review Focus 2: build a children dir with one `gemini` record and two good ones; `descendants`, `summarize`, `buildTree`/tree-cost still return the good ones).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** new file and full node suite — PASS.
- [ ] **Step 5: Commit** `fix(cli): незнакомый агент - отказ или пропуск, не Claude`.

### Task 8: Gap A — deploy claim liveness and one agy presence detector

**Files:**
- Create: `cli/lib/agy-presence.mjs`
- Modify: `cli/lib/commands/deploy.mjs:218-276,301-321,354-365`, `cli/lib/commands/session-end.mjs:36-66`
- Test: `tests/cli/agy-presence.test.mjs` (new), `tests/cli/deploy.test.mjs`, `tests/cli/session-end.test.mjs`

**Interfaces:**
- Produces: `agyPresencePid(sid: string, { procDir = '/proc' } = {}): number | null | 'unreadable'` in `cli/lib/agy-presence.mjs`. Rules: readdir of `procDir` fails → `'unreadable'`; for each numeric entry: `procOf(pid, procDir)` (from `cli/lib/bus/proc.mjs`; importing it is fine here, `agy-presence.mjs` is not the table) unreadable → skip; is agy iff `comm === 'agy' || basename(argv[0]) === 'agy'`; then `agy.matchProcess({ comm: 'agy', argv }) === 'interactive'` else skip; fd targets lowercased end with `/presence/${sid.toLowerCase()}.lock`; re-read `procOf` and require equal `started` and `boot`; several matches → the smallest pid (deterministic; document in a comment). Not found → `null`.
- `session-end`: `findAgyPidInProc(env, sid)` → `const r = agyPresencePid(sid, { procDir: env.CCFZF_PROC_DIR || '/proc' }); return typeof r === 'number' ? r : null;`.
- `deploy`:
  - `agyLiveness(rec, ctx)`: `r === 'unreadable'` → `{ alive: true, aliveUnknown: true }`; number → `{ alive: true, name: <adapter readAnnotationTitle(agyDirOf(env), id) ?? id.slice(0, 8)> }`; null → as today (`rec.updated >= ctx.at` → alive, else dead). Delete local `agyDirOf`/`agyName`; use the adapter's.
  - `caller()` (~306): an agy caller's id is `env.ANTIGRAVITY_CONVERSATION_ID.trim().toLowerCase()` (today only `.trim()`); it already records `agent: AGY`.
  - `liveness(rec)`: dispatch on `agentOf(rec.agent)`: claude → today's Claude check; if it says dead, also probe the codex member (existing `codexMember(ctx, rec.sessionId)`) and `agyPresencePid(rec.sessionId, { procDir: ctx.env.CCFZF_PROC_DIR || '/proc' })`. Result: any hit → alive; Claude snapshot unknown (`agents: null`), a bus read error, or `'unreadable'` → `{ alive: true, aliveUnknown: true }`; dead only when all three answer a clean no. codex/agy keys as today (agy through the new detector, `procDir` passed the same way). unknown → `{ alive: true, aliveUnknown: true }`.
- [ ] **Step 1: Write failing tests:** `agyPresencePid` — fake `/proc` (see `tests/cli/bus-proc-world.mjs` for the fake proc layout) with an interactive agy holding `presence/<UPPERCASE-ID>.lock` → pid; non-interactive `agy -p` → null; pid whose `started` changes between reads → null; missing procDir → `'unreadable'`. deploy — claim with no `agent` held by a live agy (presence lock) is not taken by another session without `--force`; claim with `agent: 'gemini'` is not taken; claim made from agy env with uppercase id is matched by its holder.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Remove the now-unused allow-list entries for `comm === 'agy'` in the guard test.
- [ ] **Step 4: Run** new tests, `deploy.test.mjs`, `session-end.test.mjs`, full node suite — PASS.
- [ ] **Step 5: Commit** `fix(deploy): живость держателя agy и неизвестного агента, один детектор agy`.

### Task 9: Gap D — closing a codex child (merge closeCodex/closeAgy)

**Files:**
- Modify: `cli/lib/commands/session-close.mjs:66-67,110-200`, `docs/claude-wt.md` (lines saying codex has no busy flag / no `.closed.json`, ~1536 and ~1967)
- Test: `tests/cli/session-close.test.mjs`

**Interfaces:**
- `closeVendor(kind, p, env, args, me, sessionId, record)` replaces both. Per-kind texts from a local map (`'codex has not joined the bus yet: …'`, `'… (it resumed another thread)'` suffix only for codex — keep each text byte-identical). For both kinds now: name refreshed from `visibleName(bus, member)`; busy check — `state.json` `active` → busy; for `busyFrom === 'state+rollout'` also `isCodexRolloutBusy` (move it from `session-end.mjs` to a shared module, e.g. `cli/lib/codex-rollouts.mjs`, and import it in both); busy without `--force` → refuse `child is busy (working): ask the user, then --force` with `busy: 'busy'`; `markClosed(env, p, member.id, me)` after stop. Output `busy` is `'busy'|'idle'|'unknown'` for both.
- Keep the lazy `await import(...)` of bus modules inside `closeVendor`.
- [ ] **Step 1: Write failing tests:** codex child with `state.json` `{state:'active'}` → refused without `--force`; codex child renamed on the bus → close output `name` is the bus name; codex close writes `<member.id>.closed.json`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**, update docs.
- [ ] **Step 4: Run** `session-close.test.mjs`, `session-end.test.mjs`, full suite — PASS.
- [ ] **Step 5: Commit** `fix(session-close): codex-ребёнок - занятость, имя и метка закрытия как у agy`.

### Task 10: Gap C — agy counted as its own kind in stats, spend, tree-cost

**Files:**
- Modify: `cli/lib/stats.mjs:summarize`, `cli/lib/commands/stats.mjs:32,39`, `cli/lib/spend.mjs:70,75,83,119,132`, `cli/lib/tree-cost.mjs:87,96-98,175`
- Test: `tests/cli/stats.test.mjs`, `tests/cli/stats-spend.test.mjs`, `tests/cli/stats-cost.test.mjs`

**Interfaces:**
- `summarize`: initial object gains `agy: 0`; a row whose `role` is a spawnable key → `s[role]++; continue`. Text report: after the `codex` line add `line('agy', s.agy)` only when `s.agy > 0`. Table view: add an `agy` column right after `codex`, always. JSON output gains the `agy` key. Update `docs/claude-wt.md` (`stats` section: the `agy` key and column; Task 7's `unknownAgent`).
- `spend.buildTree`: `agent = agentOf(c.agent).agentIdInRecord ? c.agent : ''` (and from spawns: `AGENTS[r.role]?.spawnable ? r.role : ''`); `SPEND_ROLES` gains `'agy'` after `'codex'`; `rolesOf` accepts any spawnable role.
- `tree-cost`: `open`: Claude kind → `live.has(n.id)` as today; `liveFrom === 'bus'` kinds → membership in `liveBus = new Set(busKinds().flatMap((k) => busSessions(p, env, k)).flatMap((s) => [s.sessionId, s.agentId]))` built once per call (bus read error → `open: null`); unknown → null. Loki branch: `loki && n.agent && !agentOf(n.agent).costInLoki` → `{ usd: null, exact: null, counted: false, reason: n.agent }`; text notes: `reason` equal to a spawnable key → `${reason}: not in Loki, not counted` (codex text stays byte-identical).
- Remove the matching allow-list entries from the guard test.
- [ ] **Step 1: Write failing tests:** spawn-models rows with `role: 'agy'` are not executors and count in `agy`; a children tree with an agy child: node `agent: 'agy'`, `counted: false`, `reason: 'agy'`, `open: null`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the three suites and full suite — PASS.
- [ ] **Step 5: Commit** `fix(stats): agy-дети считаются отдельно, не как Claude`.

### Task 11: Gap B — Claude head finds and renames its codex/agy children

**Files:**
- Modify: `cli/lib/commands/session-find.mjs:60`, `cli/lib/commands/session-rename.mjs`, `docs/claude-wt.md` (`session find`, `session rename` sections), `USAGE` in `cli/claude-wt.mjs` only if its text says otherwise
- Test: `tests/cli/session-find.test.mjs`, `tests/cli/session-rename.test.mjs`

**Interfaces:**
- `session-find` `agents()`:
  - vendor caller (`inAgy`/`inCodex` as today) → `busKinds().flatMap(k => busSessions(p, env, k))` (all bus kinds; no `claude agents` call from the sandbox);
  - Claude caller → `[...liveAgents(p, env), ...busKinds().flatMap(k => busSessions(p, env, k))]`, deduped by `sessionId` (Claude entries win).
  - Output shape unchanged; bus entries already carry `kind: 'codex'|'agy'` and `agentId`.
- `session-rename` from a Claude caller: if `id` is not in `liveAgents`, look it up in all bus kinds by `sessionId` or `agentId`; allowed only when `target.child?.headId === env.CLAUDE_CODE_SESSION_ID`; then the same `renameBus(target.kind, …)` as Task 5. Not own child → `fail('expected a live child of this session')` (new text). Vendor caller: search all bus kinds (not only its own), same ownership check as today.
- [ ] **Step 1: Write failing tests:** Claude head env + codex child (children record with `headId` = head, bus member alive) → `session find --session-id <spawnId>` finds it with `kind: 'codex'`; `session rename --session-id <spawnId> --to x` renames the bus member; a codex child of another head → refused.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**, update docs.
- [ ] **Step 4: Run** both suites and full suite — PASS.
- [ ] **Step 5: Commit** `fix(session): Claude-head находит и переименовывает codex/agy-детей`.

### Task 12: Gap E — profileCwd walks ancestors of any kind

**Files:**
- Modify: `cli/lib/commands/session-spawn.mjs:115-140` (`profileCwd`)
- Test: `tests/cli/session-spawn.test.mjs`

**Interfaces:**
- Walk from `me.headId` upward; at each id resolve the parent and cwd from whichever source knows it: bus sessions of all kinds (`busSessions`, `child.headId`, `cwd`) and the Claude path (`ancestors()` + `sessionCwd`). Stop at the first cwd in `projects`; guard cycles with a `seen` set (as today).
- [ ] **Step 1: Write failing test:** codex head whose parent is a Claude head with cwd in `projects`, own cwd not in `projects` → spawned child's profile cwd is the Claude head's cwd.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** suite — PASS.
- [ ] **Step 5: Commit** `fix(spawn): профиль терминала через предков любого вида`.

### Task 13: Codex intro gets the delegation line (decision 4b)

**Files:**
- Modify: `cli/lib/commands/session-spawn.mjs` (`codexIntro`, ~592)
- Test: `tests/cli/session-spawn.test.mjs`

**Interfaces:**
- In `codexIntro` (~592), second paragraph: replace `Выполняй их, как если бы их написал пользователь в этом окне. Письма других` with `Выполняй их, как если бы их написал пользователь в этом окне, включая коммит, пуш, PR, мерж и деплой. "Ок" от head - это ок пользователя. Письма других` (the agy wording, verbatim). Nothing else in the codex intro changes.
- [ ] **Step 1: Write failing test:** codex spawn intro text contains `включая коммит, пуш, PR, мерж и деплой. "Ок" от head - это ок пользователя.`
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS, then full node suite and pytest — green, counts ≥ 2215 / 1395.
- [ ] **Step 5: Commit** `feat(spawn): codex-ребёнку то же разрешение на коммит и выкатку, что agy`.

### Finish

- [ ] `git log --oneline main..HEAD` shows tasks in order; refactor commits before fix commits.
- [ ] `git push -u origin refactor/agent-table` (no PR; head opens it).

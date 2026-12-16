# Codex Wait Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make wait set/show/clear work for Codex head and coord using CODEX_THREAD_ID, with correct aggregation and unchanged permissions of unrelated actions.

**Architecture:** Resolve Codex identities locally in wait through currentHead(env), then bind the actual caller through the existing bus whoAmI/asSelf machinery. Pass the validated caller to picture/ownTarget, resolving moved descendants locally through codexSessions; authorization and file operations share the existing members lock. Preserve default callers and the wait schema.

**Tech Stack:** Node ESM and node:test; Python pytest through .venv; no new dependencies.

**Spec:** docs/superpowers/specs/2026-12-16-codex-wait-design.md

## Global Constraints

- Scope is wait set/show/clear; preserve the permissions and default caller resolution of other commands.
- Validate Codex through the existing currentHead(env) live-bus identity check. Conflicting, missing, foreign or gone identities are refused before file changes.
- Do not set or synthesize CLAUDE_CODE_SESSION_ID.
- Preserve existing Claude Code and Antigravity behavior.
- Keep the existing wait file format and aggregation format; add no dependencies.
- Explicit clearing is in scope. Automatic clearing on UserPromptSubmit, quiet/bell behavior, notification CLI support and other Codex adaptations are out of scope.
- Code changes happen in an isolated worktree; the main checkout is live. Python commands use .venv.

## Review Focus

- Conflicting Codex/Claude/agy env must never write or remove another session's wait: Task 1 refusal tests.
- A coord's spawn ID differs from its thread ID: Task 1 file and setBy assertions, Task 2 aggregation tests.
- Missing thread ID with CLAUDE_WT_AGENT=codex must not fall back to inherited Claude identity: Task 1 tests.
- A pure Codex caller must gain no unrelated action permissions: Task 1 context/tree regression tests.
- Setting/replacing/clearing waits must change the aggregate fingerprint: Task 2 tests.

## Execution ownership

Stas selected head-session ap: head owns the design, plan, project note and acceptance. Coord gpt-6.1-terra/high uses head-session no-coord and delegates code/tests to one gpt-6.2-sol/high executor in this repository's worktree. Verify both models/efforts in turn_context before assignments. Do not merge, deploy, change live checkout branches or close windows without the applicable approval.

**Approved exception, Stas 2026-12-16 `2a 3a`:** This plan is approved. Executor makes source/test/document edits and runs tests without Git mutations; coord reviews; head independently verifies and performs the plan's add/commit/push/PR steps with existing access, scoped to the named files. Interpret every commit/PR step below with this ownership. No sandbox/configuration changes are authorized. Merge and deployment still need separate approval.

**Execution ruling after environment preflight:** The executor's unchanged baseline cannot run synchronous piped subprocesses (EPERM), and its pip cannot resolve DNS; neither is a feature RED. Head's prescribed independent checks on the same worktree pass (25 Node, 73 Python). Executor first authors regression tests using normal source-file writes; head runs those tests and returns actual RED evidence before authorizing production edits. Head then runs the required GREEN suites independently. Python head checks use the existing `/home/popstas/projects/shell/ccfzf/.venv/bin/python` with cwd set to this worktree (pytest rootdir must be the worktree). No harness edits, sandbox changes, new rights, or dependency installation are required. Ledger distinguishes executor environment failures from head's actual test evidence.

### Task 1: Codex wait identity and authorization

**Files:**
- Modify: cli/lib/commands/wait.mjs
- Modify: cli/lib/commands/tree.mjs
- Test: tests/cli/wait.test.mjs
- Test: tests/cli/tree.test.mjs
- Modify: docs/claude-wt.md
- Leave unchanged: cli/lib/own.mjs and cli/lib/act.mjs

**Interfaces:**
- Consumes currentHead(env): Promise<{tool, headId, name, cwd}> and existing ownTarget(arg, pic).
- Extend picture(env, {callerId = callerSessionId(env)} = {}) without changing its result structure or default behavior.
- Local withTarget(args, env, run) invokes run(id, callerId) after validation or returns the existing refusal result. Codex validation and operation execute within asSelf's members-lock callback; setBy is the validated callerId. Local codexPicture follows moved descendant threads without changing default ownership.

- [x] Write failing CLI tests using the live synthetic Codex member pattern in tests/cli/legacy-world.mjs::codexHead. Give head and coord distinct thread and spawn IDs. For each kind decision/review/external assert set/show/clear success without Claude env, correct wait file/sessionId/setBy, replacement, and idempotent clear. Explicit self and head→coord succeed; coord→head and strangers fail without changing files. Add missing, mixed, non-Codex member and dead-process refusals.
- [x] Add regression assertions that picture(env) and context(env) retain their pre-change Codex behavior without an explicit callerId, and Claude/agy waits retain their existing behavior. Existing descendants tests already cover both child IDs; reuse those helpers.
- [x] Run `node --test tests/cli/wait.test.mjs tests/cli/tree.test.mjs`; new positive Codex tests must fail for the original missing-caller reason.
- [x] Implement the local Codex branch and optional picture callerId. Reuse currentHead validation and ownTarget; preserve non-Codex path and output/error conventions. currentHead throws LegacyExit, which has out.error instead of message: catch that type locally in wait and convert its code/out.error into the existing fail result; rethrow other exceptions. Do not change the shared dispatcher. For missing, mixed and dead identities assert exit 1, the specific nonempty reason in JSON error and stderr, and no stack trace or file mutation.
- [x] Run `node --test tests/cli/own.test.mjs tests/cli/tree.test.mjs tests/cli/wait.test.mjs tests/cli/waiting.test.mjs tests/cli/head-mark.test.mjs`; expect zero failures.
- [x] Update docs/claude-wt.md to distinguish Codex support in wait from unrelated commands, show CODEX_THREAD_ID ownership, and state that automatic clearing is not implemented for Codex. Commit only the named code/test/doc files with a Russian conventional commit message.

### Task 2: Aggregate and lifecycle acceptance

**Files:**
- Test: tests/test_codex_sessions.py
- Test if needed: tests/cli/waiting.test.mjs
- No ccfzf production change expected: current extra_rows already attaches waits by row ID.

**Interfaces:**
- Consumes Task 1 wait files in the existing stateDir and the existing Codex World fixture.
- Produces evidence that ccfzf --state carries the wait under the thread ID and waiting --tree places head/coord correctly.

- [x] Add tests to the existing Codex World fixture: head/coord waits appear under their thread IDs, are isolated, and adding/replacing/removing a wait updates the fingerprint. Assert clearing one leaves the other's wait intact. Add a waiting --tree fixture with Codex head/coord and distinct spawn IDs; assert correct hierarchy and kinds.
- [x] Run `.venv/bin/python -m pytest -n auto --dist loadfile tests/test_codex_sessions.py tests/test_wait.py tests/test_wait_hook.py tests/test_codex_choices.py`. Use a worktree .venv, created with venv if needed; do not install into system Python. Expect zero failures. Run focused waiting tests and commit only the named test files.
- [x] Run the full CLI suite once: `node --test 'tests/cli/**/*.test.mjs'`. Broaden further only for an observed failure or changed code. Include original baseline: 25 focused tests passed before changes.
- [ ] Coord checks the diff and runs live lifecycle checks with head and coord thread IDs through the worktree CLI: set→show→ccfzf --state→waiting --tree→clear. Check all three kinds, no leftover waits, no writes under spawn IDs, and unchanged CLI from PATH. Ask head to exercise commands whose authorization does not allow coord to target head. Report exact commands/results and limitations.
- [ ] Executor commits named files, pushes this feature branch and opens a PR. No merge/deploy. Report commits, tests, live checks, pending work and decision counts to head with correct reply-to. Head independently repeats visible acceptance before requesting deployment approval.

**Preflight constraint (coord review):** No git add/commit operation was attempted or rejected. Read-only inspection shows that Git metadata/index lives outside the current coord's writable roots in `/home/popstas/projects/shell/ccfzf/.git/worktrees/ccfzf-codex-wait-cli/`, with common-dir `/home/popstas/projects/shell/ccfzf/.git`; approval policy is never and git add/commit have no preapproved rules. Do not assume executor commit access. Proposed workflow exception, requiring Stas's explicit approval: executor edits/tests only; coord reviews; head independently reviews and performs Git add/commit/push/PR for the exact task paths with its existing authorized access. No permission/configuration changes, alternate indexes, or attempts to bypass a rejected operation. Until that approval or another permitted method is established, do not launch the executor. This worktree also needs a local .venv with pytest/pytest-xdist before Python tests; preparing it belongs to implementation after plan approval.

### Task 3: Деплой на Windows / release acceptance

**Files:** None expected on Windows; this change is ccfzf-only on pc-virt.

**Interfaces:** Consumes a reviewed PR, green tests and explicit approval to deploy/merge.

- [ ] After Stas's approval, coord follows the pc-virt:ccfzf deploy claim/check/release protocol and safe checkout rules in the claude-wt skill. Inspect foreign untracked files and active session cwd before switching the live checkout; do not remove or overwrite them. Deploy the branch before merge.
- [ ] Verify `claude-wt` from PATH for real Codex head and coord: set/show/aggregate/tree/clear and file isolation. Record the live revision. No Windows binary is changed; aggregation consumers receive the existing wait field.
- [ ] Run deploy check, merge the approved PR, return the live checkout to updated main, and release the target. Verify PATH again only if the revision changed. Report any unavailable visual board check as a limitation; do not claim a screenshot or physical observation that was not made.

## Recorded verification

Head observed feature RED: 17 expected Node failures before production changes. GREEN: 52 focused Node tests, 74 Python tests, then full CLI suite 2146 passed. Head live checks passed all three wait kinds for self and for the real coord as a descendant target, including show, state aggregation, waiting tree hierarchy, clear and file isolation. No waits remain from acceptance.

Coord self-check in its workspace-write environment is NOT verified: currentHead refused it as not a live bus member, while head can verify both processes as alive. This is an acceptance limitation, not a passing live check. Independent review is pending. No deployment or merge has occurred.

## Independent review follow-up

The first review found two actual defects: a live CODEX_THREAD_ID was not bound to the calling process, and a stale child agentId rejected the current descendant after Codex /clear. Head reproduced both with new regression tests: 24 wait tests, 22 passed and 2 expected failures. Implementation now reuses whoAmI/asSelf, keeps identity/ownership/file operations under the existing members lock, and resolves moved descendants locally with codexSessions. Scope also includes the CLI help text to distinguish Claude automatic clearing from explicit Codex clear, and documentation of process visibility. No general action permissions or sandbox configuration changed. Follow-up GREEN/review results are recorded separately when complete.

The second review exposed parent aliases after head /clear and slow selector lookups under the members lock. Head reproduced four failures (37/41 passed) including waiting-tree grouping and Codex clear hints. The fix resolves selectors outside the lock, then rechecks fresh identity/current target/ownership and operates under asSelf. The small cli/lib/codex-lineage.mjs helper shares canonical movedTo IDs between wait and waiting. Two regression files cover the changes; global caller/default tree permissions stay unchanged. The unchanged shared TTL pruning policy is deferred as pre-existing, with an isolated main-vs-branch reproduction and a reason supplied to the final reviewer.

Latest head verification after these fixes: 58 focused Node tests passed; 74 Python tests passed; full CLI suite 2152 passed, zero failures. Live head-self and head-to-coord lifecycle passed all three kinds, aggregation/tree, clearing and isolation; maximum wait command time was 1531 ms while the full suite ran. The barrier test proves slow selector lookup permits an independent bus read under the members lock. Coord-self remains unverified pending separately approved PATH rules/deployment. Final independent review and PR publication follow; deployment/merge remain gated on Stas's approval.
